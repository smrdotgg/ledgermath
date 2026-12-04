import { describe, expect, test } from "bun:test";
import { MAX_MESSAGE_CHARS } from "../scripts/lib/telegram";
import { formatNotification, runNotify } from "../scripts/notify-telegram";

const TOKEN = "123456789:ABCdef_ghi-JKL123456";
const CHAT = "987654321";

function startStandin(handler: (req: Request, body: URLSearchParams) => Response | Promise<Response>) {
	const received: Array<{ path: string; chatId: string | null; text: string | null }> = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const url = new URL(req.url);
			const params = new URLSearchParams(await req.text());
			received.push({ path: url.pathname, chatId: params.get("chat_id"), text: params.get("text") });
			return handler(req, params);
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, received, stop: () => server.stop(true) };
}

describe("scripts/notify-telegram.ts", () => {
	test("sends the message and URL via the Bot API using env vars", async () => {
		const standin = startStandin(() => Response.json({ ok: true, result: { message_id: 1 } }));
		const out: string[] = [];
		const warn: string[] = [];
		try {
			await runNotify(
				["--telegram-endpoint", standin.url, "--telegram-budget-ms", "2000"],
				{
					NOTIFY_MESSAGE: "LedgerMath site rebuild failed.",
					NOTIFY_URL: "https://github.com/smrdotgg/ledgermath/actions/runs/42",
					TELEGRAM_BOT_TOKEN: TOKEN,
					TELEGRAM_CHAT_ID: CHAT,
				},
				{ out: (line) => out.push(line), warn: (line) => warn.push(line) },
			);
			expect(out).toEqual(["telegram: one message sent"]);
			expect(warn).toEqual([]);
			expect(standin.received).toEqual([
				{
					path: `/bot${TOKEN}/sendMessage`,
					chatId: CHAT,
					text: "LedgerMath site rebuild failed.\nhttps://github.com/smrdotgg/ledgermath/actions/runs/42",
				},
			]);
		} finally {
			standin.stop();
		}
	});

	test("skips cleanly when secrets are unset and warns without leaking token on bad token or HTTP error", async () => {
		const out: string[] = [];
		const warn: string[] = [];
		await runNotify([], { NOTIFY_MESSAGE: "Site failed" }, { out: (line) => out.push(line), warn: (line) => warn.push(line) });
		expect(out).toEqual(["telegram: not configured (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID unset); no message sent"]);
		expect(warn).toEqual([]);

		warn.length = 0;
		await runNotify(
			[],
			{ NOTIFY_MESSAGE: "Site failed", TELEGRAM_BOT_TOKEN: "not-a-token", TELEGRAM_CHAT_ID: CHAT },
			{ out: (line) => out.push(line), warn: (line) => warn.push(line) },
		);
		expect(warn).toEqual(["The Telegram notification was not sent: TELEGRAM_BOT_TOKEN is not shaped like a bot token."]);

		const standin = startStandin(() => new Response("nope", { status: 401 }));
		warn.length = 0;
		try {
			await runNotify(
				["--telegram-endpoint", standin.url, "--telegram-budget-ms", "2000"],
				{ NOTIFY_MESSAGE: "Site failed", TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT },
				{ out: (line) => out.push(line), warn: (line) => warn.push(line) },
			);
			expect(warn).toEqual(["The Telegram notification was not sent: Telegram answered HTTP 401."]);
			expect(warn.join("\n")).not.toContain(TOKEN);
		} finally {
			standin.stop();
		}
	});

	test("derives the GitHub Actions run URL automatically from GITHUB_* env vars when NOTIFY_URL is omitted", async () => {
		const standin = startStandin(() => Response.json({ ok: true, result: { message_id: 2 } }));
		try {
			await runNotify(
				["--telegram-endpoint", standin.url, "--telegram-budget-ms", "2000"],
				{
					NOTIFY_MESSAGE: "Site workflow failed on main.",
					GITHUB_SERVER_URL: "https://github.com",
					GITHUB_REPOSITORY: "smrdotgg/ledgermath",
					GITHUB_RUN_ID: "47280763765",
					TELEGRAM_BOT_TOKEN: TOKEN,
					TELEGRAM_CHAT_ID: CHAT,
				},
				{ out: () => {}, warn: () => {} },
			);
			expect(standin.received[0]?.text).toBe(
				"Site workflow failed on main.\nhttps://github.com/smrdotgg/ledgermath/actions/runs/47280763765",
			);
		} finally {
			standin.stop();
		}
	});

	test("formatNotification keeps long messages within Telegram's 4096-char limit while preserving the run URL", () => {
		const url = "https://github.com/smrdotgg/ledgermath/actions/runs/999";
		const formatted = formatNotification("x".repeat(5_000), url);
		expect(formatted.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
		expect(formatted.endsWith(`\n${url}`)).toBe(true);
	});
});
