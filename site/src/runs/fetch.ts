// The inspector's requests to the data API (src/runs/Page.tsx): each with CORS and no credentials,
// as every request of the site to it. A body is read no further than a cap, so that a huge blob
// (a stream of millions of lines, a dump section of every package) never holds the page up: the
// reader is told it was cut, and given the whole blob's address.

/** Why a request gave nothing: the status the API answered, or none when the network failed. */
export class FetchProblem extends Error {
	constructor(
		readonly url: string,
		readonly status: number | null,
		message: string,
	) {
		super(message);
	}
	/** Whether the API says there is no such file: it answers 403 (a private bucket's own word) or 404. */
	get missing(): boolean {
		return this.status === 403 || this.status === 404;
	}
}

const ask = async (url: string, signal?: AbortSignal): Promise<Response> => {
	let response: Response;
	try {
		response = await fetch(url, { mode: "cors", credentials: "omit", signal });
	} catch (error) {
		if (signal?.aborted) throw error;
		throw new FetchProblem(url, null, `the request failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!response.ok) throw new FetchProblem(url, response.status, `the API answered ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`);
	return response;
};

/** A body read up to a cap: its text (UTF-8), the bytes read, and whether there was more. */
export type Capped = { text: string; bytes: number; cut: boolean };

/** Fetches URL and reads at most CAP bytes of its body. */
export async function fetchCapped(url: string, cap: number, signal?: AbortSignal): Promise<Capped> {
	const response = await ask(url, signal);
	const declared = Number(response.headers.get("content-length"));
	if (!response.body) {
		const text = await response.text();
		return { text: text.slice(0, cap), bytes: Math.min(text.length, cap), cut: text.length > cap };
	}
	const reader = response.body.getReader();
	const parts: Uint8Array[] = [];
	let bytes = 0;
	let cut = false;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (bytes + value.byteLength > cap) {
			parts.push(value.subarray(0, cap - bytes));
			bytes = cap;
			cut = true;
			await reader.cancel().catch(() => {});
			break;
		}
		parts.push(value);
		bytes += value.byteLength;
	}
	if (!cut && Number.isFinite(declared) && declared > bytes) cut = true;
	const all = new Uint8Array(bytes);
	let at = 0;
	for (const part of parts) {
		all.set(part, at);
		at += part.byteLength;
	}
	return { text: new TextDecoder("utf-8", { fatal: false }).decode(all), bytes, cut };
}

/** Fetches URL as JSON, refusing a body over CAP bytes. */
export async function fetchJson(url: string, cap: number, signal?: AbortSignal): Promise<unknown> {
	const body = await fetchCapped(url, cap, signal);
	if (body.cut) throw new FetchProblem(url, null, `the file is over ${cap.toLocaleString("en")} bytes, more than the page reads`);
	try {
		return JSON.parse(body.text);
	} catch (error) {
		throw new FetchProblem(url, null, `the file is not JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * The first of URLS that the API has, as JSON, with its address; each asked in turn while the API
 * says the one before does not exist. Any other problem stops at once.
 */
export async function firstFound(urls: readonly string[], cap: number, signal?: AbortSignal): Promise<{ url: string; json: unknown }> {
	let last: FetchProblem | null = null;
	for (const url of urls) {
		try {
			return { url, json: await fetchJson(url, cap, signal) };
		} catch (error) {
			if (error instanceof FetchProblem && error.missing) {
				last = error;
				continue;
			}
			throw error;
		}
	}
	throw last ?? new FetchProblem("", 404, "nothing to ask for");
}
