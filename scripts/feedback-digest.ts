#!/usr/bin/env bun
/**
 * Daily/scheduled Telegram digest for new LedgerMath feedback messages
 * (ADR-0042). Runs as the last step of the first job in
 * .github/workflows/runs.yml.
 *
 * Reads GET /admin/messages?state=new&limit=200&order=asc from the feedback Worker.
 *   - If total is 0: prints one line and exits 0, sending nothing.
 *   - Otherwise sends ONE plain-text Telegram message with the count (and a
 *     strictly validated oldest received timestamp, if present), in fixed
 *     words only. Feedback text is untrusted input written by strangers and
 *     never appears in the Telegram message, stdout, stderr, annotations or
 *     GITHUB_STEP_SUMMARY (ADR-0033 decision 3).
 *   - Only when Telegram confirms "sent" does it call POST /admin/notified
 *     for the fetched ids (at most 200; any remainder is counted by the next
 *     run). If Telegram did not confirm, nothing is marked.
 *   - Never fails the job: every path exits 0. Missing secrets produce a
 *     ::notice and make no request; failures produce a ::warning and a
 *     GITHUB_STEP_SUMMARY line in fixed words.
 *
 * Test-only flags (never passed by the workflow):
 *   --feedback-url URL         stand-in feedback server (https: or loopback http:)
 *   --telegram-endpoint URL    stand-in Telegram Bot API server
 *   --budget-ms MS             shorter per-request budget (1..15000)
 */

import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import {
	DEFAULT_FEEDBACK_URL,
	FEEDBACK_SECRET_VARIABLE,
	FEEDBACK_URL_VARIABLE,
	type FeedbackApi,
	FeedbackClient,
	feedbackFromEnvironment,
	feedbackOutcomeWords,
	type FeedbackSetup,
	MAX_LIST_LIMIT,
	REQUEST_BUDGET_MS,
} from "./lib/feedback-client";
import {
	MAX_MESSAGE_CHARS,
	outcomeWords,
	SEND_BUDGET_MS,
	type SendOutcome,
	TelegramBot,
	type TelegramSetup,
	telegramFromEnvironment,
} from "./lib/telegram";

/** Maximum per-request budget: the production limit shared by feedback and Telegram calls. */
export const DIGEST_BUDGET_MS = Math.min(REQUEST_BUDGET_MS, SEND_BUDGET_MS);
/** Backstop past a Messenger's own budget so a stalled fake or client never hangs the step. */
export const DIGEST_BACKSTOP_MS = 1_000;

/** Strict ISO 8601 timestamp with explicit UTC or numeric offset. */
const ISO_DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Validates an ISO 8601 date-time string strictly (rejecting calendar rollovers
 * like Feb 30 or out-of-range offsets) and re-formats it from the parsed epoch
 * milliseconds as UTC ISO 8601 so no raw server characters pass through.
 * Returns null if the string is absent or not a real ISO date.
 */
export function parseRealIsoDate(raw: string | null | undefined): string | null {
	if (typeof raw !== "string") return null;
	const match = ISO_DATE_SHAPE.exec(raw);
	if (match === null) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6]);
	const fraction = match[7] ?? "";
	const tz = match[8] as string;
	if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
	// Verify calendar date did not roll over (e.g. 2026-02-30 -> 2026-03-02).
	const checkDate = new Date(Date.UTC(year, month - 1, day));
	if (checkDate.getUTCFullYear() !== year || checkDate.getUTCMonth() !== month - 1 || checkDate.getUTCDate() !== day) return null;
	let offsetMs = 0;
	if (tz !== "Z") {
		const sign = match[9] === "+" ? 1 : -1;
		const offHour = Number(match[10]);
		const offMin = Number(match[11]);
		if (offHour > 23 || offMin > 59) return null;
		offsetMs = sign * (offHour * 60 + offMin) * 60_000;
	}
	const millis = fraction === "" ? 0 : Number(fraction.slice(0, 3).padEnd(3, "0"));
	const epochMs = Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMs;
	if (!Number.isFinite(epochMs)) return null;
	return new Date(epochMs).toISOString().replace(/\.000Z$/, "Z");
}

export interface DigestFacts {
	/** Number of messages fetched in this batch (0..MAX_LIST_LIMIT). */
	fetched: number;
	/** Total number of unnotified messages reported by the Worker. */
	total: number;
	/** Raw received_at of the oldest fetched message, if any; validated strictly before inclusion. */
	oldestReceivedAt: string | null;
}

/**
 * Formats the one plain-text Telegram message from counts and a strictly
 * validated oldest timestamp. Fixed words only; never contains feedback text.
 * Returns null when total <= 0.
 */
export function digestText(facts: DigestFacts): string | null {
	if (!Number.isSafeInteger(facts.total) || facts.total <= 0) return null;
	const total = facts.total;
	const fetched = Number.isSafeInteger(facts.fetched) && facts.fetched >= 0 ? facts.fetched : 0;
	const oldest = parseRealIsoDate(facts.oldestReceivedAt);
	const readPrompt =
		total === 1 ? "Read it: bun scripts/read-feedback.ts --all" : "Read them: bun scripts/read-feedback.ts --all";

	if (fetched > 0 && total > fetched) {
		const detail =
			oldest === null
				? "the rest will be counted on the next run"
				: `oldest received ${oldest}; the rest will be counted on the next run`;
		return `LedgerMath feedback: ${fetched} of ${total} new messages (${detail}). ${readPrompt}`;
	}
	const noun = total === 1 ? "new message" : "new messages";
	const when = oldest === null ? "" : ` (oldest received ${oldest})`;
	return `LedgerMath feedback: ${total} ${noun}${when}. ${readPrompt}`;
}

/** Where the digest writes its log lines, annotations and step summary. */
export interface DigestReport {
	print(line: string): void;
	summary(text: string): Promise<void> | void;
}

/** Outcome of one digest pass. Every outcome exits 0 in the CLI. */
export type DigestResult = "skipped" | "none" | "sent" | "failed";

/** A GitHub workflow annotation in fixed words, escaped as workflow commands require. */
function annotation(level: "notice" | "warning", words: string): string {
	return `::${level} title=Feedback digest::${words.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;
}

/**
 * Appends to GITHUB_STEP_SUMMARY with a 2-second cap so a blocked summary file
 * can never hang the workflow step.
 */
export async function toStepSummary(text: string, path = process.env.GITHUB_STEP_SUMMARY): Promise<void> {
	if (!path) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const waited = new Promise<string>((resolve) => {
		timer = setTimeout(() => resolve("not written within 2 s"), 2_000);
	});
	const outcome = await Promise.race([
		appendFile(path, text).then(
			() => "",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		),
		waited,
	]);
	clearTimeout(timer);
	if (outcome !== "") console.warn(`feedback: could not write to the step summary (${outcome}); carrying on`);
}

function defaultReport(summaryPath?: string): DigestReport {
	return {
		print: (line) => console.log(line),
		summary: (text) => toStepSummary(text, summaryPath),
	};
}

/**
 * Runs one digest pass given pre-built setups (or fakes in tests). Never throws.
 */
export async function runDigestPass(
	feedbackSetup: FeedbackSetup | { kind: "ready"; client: FeedbackApi },
	telegramSetup: TelegramSetup,
	report: DigestReport = defaultReport(),
	budgetMs = DIGEST_BUDGET_MS,
): Promise<DigestResult> {
	const say = async (level: "notice" | "warning", words: string, result: DigestResult): Promise<DigestResult> => {
		report.print(annotation(level, words));
		await report.summary(`### Feedback digest\n\n${words}\n`);
		return result;
	};

	try {
		// Check missing secrets first so a fork or unconfigured repo makes zero HTTP requests.
		const missing: string[] = [];
		if (feedbackSetup.kind === "absent") missing.push(FEEDBACK_SECRET_VARIABLE);
		if (telegramSetup.kind === "absent") missing.push(...telegramSetup.missing);
		if (missing.length > 0) {
			const list = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}`;
			const verb = missing.length === 1 ? "is" : "are";
			return await say(
				"notice",
				`No feedback digest: ${list} ${verb} not set (a fork, or the secrets were never set). No request was made.`,
				"skipped",
			);
		}

		if (feedbackSetup.kind === "bad-secret") {
			return await say("warning", `Feedback digest skipped: ${feedbackOutcomeWords({ kind: "bad-secret" })}.`, "failed");
		}
		if (feedbackSetup.kind === "bad-url") {
			return await say("warning", `Feedback digest skipped: ${feedbackOutcomeWords({ kind: "bad-url" })}.`, "failed");
		}
		if (telegramSetup.kind === "bad-token") {
			return await say("warning", "Feedback digest skipped: TELEGRAM_BOT_TOKEN is not shaped like a bot token.", "failed");
		}
		if (feedbackSetup.kind !== "ready" || telegramSetup.kind !== "ready") {
			return "skipped";
		}

		const client = feedbackSetup.client;
		const messenger = telegramSetup.messenger;
		const listed = await client.listMessages({ state: "new", order: "asc", limit: MAX_LIST_LIMIT });
		if (listed.kind !== "ok") {
			const allowed = client instanceof FeedbackClient ? client.budgetMs : budgetMs;
			return await say(
				"warning",
				`Feedback digest could not read new messages: ${feedbackOutcomeWords(listed, allowed)}.`,
				"failed",
			);
		}

		if (listed.total === 0) {
			report.print("feedback: no new messages");
			return "none";
		}

		const text = digestText({
			fetched: listed.messages.length,
			total: listed.total,
			oldestReceivedAt: listed.messages[0]?.received_at ?? null,
		});
		if (text === null) {
			report.print("feedback: no new messages");
			return "none";
		}
		if (text.length > MAX_MESSAGE_CHARS) {
			return await say(
				"warning",
				`Feedback digest Telegram message was not sent: it was over Telegram's limit of ${MAX_MESSAGE_CHARS} characters.`,
				"failed",
			);
		}

		const sendBudget = budgetMs + DIGEST_BACKSTOP_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<SendOutcome>((resolve) => {
			timer = setTimeout(() => resolve({ kind: "timeout" }), sendBudget);
		});
		const sent = await Promise.race([
			messenger.send(text).catch((): SendOutcome => ({ kind: "no-answer" })),
			late,
		]);
		clearTimeout(timer);

		if (sent.kind !== "sent") {
			const allowed = messenger instanceof TelegramBot ? messenger.budgetMs : sendBudget;
			return await say(
				"warning",
				`Feedback digest Telegram message was not sent: ${outcomeWords(sent, allowed)}. Nothing was marked notified.`,
				"failed",
			);
		}

		const ids = listed.messages.slice(0, MAX_LIST_LIMIT).map((item) => item.id);
		if (ids.length === 0) {
			report.print(`feedback: ${listed.total} new messages reported; Telegram sent, no ids to mark`);
			await report.summary(`### Feedback digest\n\nSent one Telegram message for ${listed.total} new feedback messages (no message ids returned to mark).\n`);
			return "sent";
		}

		const marked = await client.markNotified(ids);
		if (marked.kind !== "ok") {
			const allowed = client instanceof FeedbackClient ? client.budgetMs : budgetMs;
			return await say(
				"warning",
				`Feedback digest Telegram message was sent, but marking ${ids.length} ${ids.length === 1 ? "message" : "messages"} notified failed: ${feedbackOutcomeWords(marked, allowed)}. They may be counted again on the next run.`,
				"failed",
			);
		}

		const noun = listed.total === 1 ? "new message" : "new messages";
		report.print(`feedback: ${listed.total} ${noun}; Telegram sent, ${marked.marked} marked notified`);
		await report.summary(
			`### Feedback digest\n\nSent one Telegram message for ${listed.total} new feedback ${listed.total === 1 ? "message" : "messages"} (${marked.marked} marked notified).\n`,
		);
		return "sent";
	} catch {
		try {
			report.print(annotation("warning", "Feedback digest failed unexpectedly. Nothing else changes."));
		} catch {
			// Never throw out of runDigestPass.
		}
		return "failed";
	}
}

/**
 * CLI runner: parses test-only flags, reads secrets from `env`, runs one
 * digest pass, and never throws or exits non-zero.
 */
export async function runFeedbackDigestCli(
	argv: string[],
	env: Record<string, string | undefined>,
	report: DigestReport = defaultReport(env.GITHUB_STEP_SUMMARY),
): Promise<DigestResult> {
	const warn = async (words: string): Promise<DigestResult> => {
		try {
			report.print(annotation("warning", words));
			await report.summary(`### Feedback digest\n\n${words}\n`);
		} catch {
			// Best effort only.
		}
		return "failed";
	};

	let values: {
		"feedback-url"?: string;
		"telegram-endpoint"?: string;
		"budget-ms"?: string;
	};
	try {
		({ values } = parseArgs({
			args: argv,
			options: {
				"feedback-url": { type: "string" },
				"telegram-endpoint": { type: "string" },
				"budget-ms": { type: "string" },
			},
			allowPositionals: false,
		}));
	} catch {
		return await warn("Feedback digest could not parse its command-line arguments. No request was made.");
	}

	const budgetText = values["budget-ms"];
	const budgetMs = budgetText === undefined ? DIGEST_BUDGET_MS : Number(budgetText);
	if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > DIGEST_BUDGET_MS) {
		return await warn(
			`Feedback digest refused --budget-ms: it must be a whole number of milliseconds from 1 to ${DIGEST_BUDGET_MS}. No request was made.`,
		);
	}

	const baseUrl = values["feedback-url"] !== undefined ? values["feedback-url"] : env[FEEDBACK_URL_VARIABLE] || DEFAULT_FEEDBACK_URL;
	const feedbackSetup = feedbackFromEnvironment(env, { baseUrl, budgetMs });
	const telegramEndpoint = values["telegram-endpoint"];
	const telegramSetup = telegramFromEnvironment(env, {
		budgetMs,
		...(telegramEndpoint === undefined ? {} : { apiBase: telegramEndpoint }),
	});

	return await runDigestPass(feedbackSetup, telegramSetup, report, budgetMs);
}

if (import.meta.main) {
	// Always exit 0 so a feedback outage or misconfiguration can never fail the runs job.
	runFeedbackDigestCli(process.argv.slice(2), process.env).then(
		() => process.exit(0),
		() => {
			try {
				console.log(annotation("warning", "Feedback digest failed unexpectedly. Nothing else changes."));
			} catch {
				// Nothing else to do.
			}
			process.exit(0);
		},
	);
}
