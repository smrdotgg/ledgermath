// Where a Run's evidence is, from its id alone (/runs/<id>, src/runs/Page.tsx). Plain TypeScript
// with no JSX, so the tests and the scripts import it without the build.
//
// A Run file is served at runs/<yyyy>/<mm>/<dd>/<id>.json (infra/runs/public-blobs.ts, RUN_KEY), the
// day the Run started, in UTC. Its id is a version 7 UUID minted on the box when the binary is
// launched (schemas/run.schema.json), whose first 48 bits are that moment in Unix milliseconds: so
// the id names its day, but for a Run launched within a moment of midnight, whose start may be read
// on the other side of it. The page asks for the id's day first, then the day after and the day
// before (candidateDays). A boot summary is dated by the boot's start (glossary, "boot summary"),
// which is the Run's day or earlier (bootDays).

/** The data API, where every Run file, boot summary and blob is served. */
export const API = "https://api.ledgermath.com";

/** A Run's id: a version 7 UUID, the Run schema's pattern, unanchored (infra/runs/public-blobs.ts's RUN_ID). */
export const RUN_ID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
export const RUN_ID = new RegExp(`^${RUN_ID_SOURCE}$`);

/** A blob's name, as a Run gives it: sha256: and 64 hex digits. */
export const BLOB_NAME = /^sha256:([0-9a-f]{64})$/;

/** The SHA-256 of no bytes: a Run's stderr when the binary printed nothing there. */
export const EMPTY_BLOB = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** The inspector's own address, and a Run's on it. */
export const RUNS_PATH = "/runs";
export const runPath = (id: string): string => `${RUNS_PATH}/${id}`;

/**
 * The Run an address of the inspector names: /runs/<id> (decoded, lower case), or null on /runs and
 * on /runs/index.html, the page's own file, which the host serves as the lookup too.
 */
export function idOfPath(pathname: string): string | null {
	const m = /^\/runs\/([^/]+)\/?$/.exec(pathname);
	if (!m || m[1] === "index.html") return null;
	try {
		return decodeURIComponent(m[1]!).toLowerCase();
	} catch {
		return m[1]!.toLowerCase();
	}
}

/** A day of the calendar as the evidence's keys write it: yyyy/mm/dd. */
export type Day = string;
const DAY = /^(\d{4})\/(\d{2})\/(\d{2})$/;

/** The UTC day of a moment in Unix milliseconds, as yyyy/mm/dd. */
export function dayOf(ms: number): Day {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`;
}

/** Whether TEXT is a real day of the calendar, written yyyy/mm/dd. */
export function isDay(text: string): text is Day {
	const m = DAY.exec(text);
	if (!m) return false;
	const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
	return dayOf(ms) === text;
}

/** DAY moved by N days. */
export function shiftDay(day: Day, n: number): Day {
	const m = DAY.exec(day)!;
	return dayOf(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n));
}

/** The moment, in Unix milliseconds, a version 7 UUID was minted: its first 48 bits. */
export function uuidMilliseconds(id: string): number {
	return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/** The last moment the evidence's keys can date: their years have four digits, so the end of 9999, UTC. */
const LAST_DATABLE_MS = Date.UTC(10000, 0, 1) - 1;

/**
 * The UTC day a version 7 UUID names, or null when its timestamp falls outside the years the
 * evidence's keys can write (1970 to 9999): 48 bits of milliseconds reach the year 10889.
 */
export function idDay(id: string): Day | null {
	const ms = uuidMilliseconds(id);
	return Number.isFinite(ms) && ms >= 0 && ms <= LAST_DATABLE_MS ? dayOf(ms) : null;
}

/**
 * The days to ask for a Run file on, in order: GIVEN alone when the address names one (?date=), else
 * the id's own day, then the day after and the day before (each a day the keys can write); none
 * when the id names no such day (idDay).
 */
export function candidateDays(id: string, given?: string | null): Day[] {
	if (given && isDay(given)) return [given];
	const day = idDay(id);
	if (day === null) return [];
	return [day, shiftDay(day, 1), shiftDay(day, -1)].filter(isDay);
}

/** The days to ask for a boot summary on: the Run's day, then the two before (a boot outlasts midnight). */
export const bootDays = (runDay: Day): Day[] => [runDay, shiftDay(runDay, -1), shiftDay(runDay, -2)];

export const runFileUrl = (day: Day, id: string): string => `${API}/runs/${day}/${id}.json`;
export const bootUrl = (day: Day, boot: string): string => `${API}/boots/${day}/${boot}.json`;

/** A blob's address, or null when NAME is not a blob's name. */
export function blobUrl(name: unknown): string | null {
	const m = typeof name === "string" ? BLOB_NAME.exec(name) : null;
	return m ? `${API}/blobs/sha256/${m[1]}` : null;
}

/** The UTC day a Run's started_at names. */
export const dayOfMoment = (moment: string): Day | null => {
	const m = /^(\d{4})-(\d{2})-(\d{2})T/.exec(moment);
	return m ? `${m[1]}/${m[2]}/${m[3]}` : null;
};

/** What a reader pasted into the lookup: a Run, possibly with its day; or why it names none. */
export type Lookup = { id: string; day: Day | null } | { problem: string };

/**
 * Reads what a reader pasted: a Run's id, its file's address (https://api.ledgermath.com/runs/yyyy/
 * mm/dd/<id>.json, or the path alone), or its address here (/runs/<id>, with ?date= or not).
 */
export function readLookup(input: string): Lookup {
	const text = input.trim().toLowerCase();
	if (!text) return { problem: "Paste a Run ID or a Run file's address." };
	const file = new RegExp(`(?:^|/)runs/(\\d{4}/\\d{2}/\\d{2})/(${RUN_ID_SOURCE})\\.json(?:[?#].*)?$`).exec(text);
	if (file) return isDay(file[1]!) ? { id: file[2]!, day: file[1]! } : { problem: `${file[1]} is not a day of the calendar.` };
	const page = new RegExp(`(?:^|/)runs/(${RUN_ID_SOURCE})/?(?:\\?(?:.*&)?date=(\\d{4}/\\d{2}/\\d{2}))?`).exec(text);
	if (page) return { id: page[1]!, day: page[2] && isDay(page[2]) ? page[2] : null };
	if (RUN_ID.test(text)) return { id: text, day: null };
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(text)) return { problem: "That is a UUID, but not a version 7 one: a Run's ID has a 7 where its third group starts." };
	return { problem: "That is neither a Run ID (a version 7 UUID) nor a Run file's address." };
}
