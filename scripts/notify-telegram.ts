#!/usr/bin/env bun
/**
 * Sends one plain-text failure notification to the maintainer on Telegram using
 * the same Bot API helper as scripts/alarm.ts (scripts/lib/telegram.ts).
 *
 * Usage:
 *   NOTIFY_MESSAGE="..." [NOTIFY_URL="https://..."] bun scripts/notify-telegram.ts
 *     [--message TEXT] [--url URL] [--telegram-endpoint URL] [--telegram-budget-ms MS]
 *
 * Reads TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID from the environment. Never
 * prints or leaks the token, never throws on Telegram errors, and exits 0 even
 * when Telegram is unconfigured or unreachable (printing a GitHub warning) so
 * the workflow's original failure remains the cause.
 */

import { parseArgs } from "node:util";
import { MAX_MESSAGE_CHARS, outcomeWords, SEND_BUDGET_MS, telegramFromEnvironment } from "./lib/telegram";

const PING_BACKSTOP_MS = 2_000;

export function formatNotification(message: string, url?: string): string {
	const clean = message.trim();
	const link = url?.trim() ?? "";
	const combined = link ? `${clean}\n${link}` : clean;
	if (combined.length <= MAX_MESSAGE_CHARS) return combined;
	if (!link || link.length + 4 >= MAX_MESSAGE_CHARS) return `${combined.slice(0, MAX_MESSAGE_CHARS - 1)}…`;
	const room = MAX_MESSAGE_CHARS - link.length - 2; // "\n" + "…"
	return `${clean.slice(0, room)}…\n${link}`;
}

export async function runNotify(
	argv: string[],
	env: Record<string, string | undefined>,
	log: { out(line: string): void; warn(line: string): void } = {
		out: (line) => console.log(line),
		warn: (line) => console.log(`::warning::${line}`),
	},
): Promise<void> {
	const { values } = parseArgs({
		args: argv,
		options: {
			message: { type: "string" },
			url: { type: "string" },
			"telegram-endpoint": { type: "string" },
			"telegram-budget-ms": { type: "string" },
		},
		allowPositionals: false,
	});

	const message = (values.message ?? env.NOTIFY_MESSAGE ?? "").trim();
	if (!message) {
		log.warn("Telegram notification skipped: no message was given.");
		return;
	}

	const budgetText = values["telegram-budget-ms"];
	const budgetMs = budgetText === undefined ? SEND_BUDGET_MS : Number(budgetText);
	if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > SEND_BUDGET_MS) {
		throw new Error(`--telegram-budget-ms ${JSON.stringify(budgetText)} is not a whole number of milliseconds from 1 to ${SEND_BUDGET_MS}`);
	}

	const apiBase = values["telegram-endpoint"];
	const setup = telegramFromEnvironment(env, { budgetMs, ...(apiBase === undefined ? {} : { apiBase }) });
	if (setup.kind === "absent") {
		log.out(`telegram: not configured (${setup.missing.join(", ")} unset); no message sent`);
		return;
	}
	if (setup.kind === "bad-token") {
		log.warn("The Telegram notification was not sent: TELEGRAM_BOT_TOKEN is not shaped like a bot token.");
		return;
	}

	const githubRunUrl =
		env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
			? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
			: undefined;
	const text = formatNotification(message, values.url ?? env.NOTIFY_URL ?? githubRunUrl);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const outcome = await Promise.race([
		setup.messenger.send(text),
		new Promise<{ kind: "timeout" }>((resolve) => {
			timer = setTimeout(() => resolve({ kind: "timeout" }), budgetMs + PING_BACKSTOP_MS);
		}),
	]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});

	if (outcome.kind === "sent") {
		log.out("telegram: one message sent");
		return;
	}
	log.warn(`The Telegram notification was not sent: ${outcomeWords(outcome, budgetMs)}.`);
}

if (import.meta.main) {
	await runNotify(process.argv.slice(2), process.env);
}
