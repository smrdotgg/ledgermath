// Which tables of the documentation sort (scripts/docs.ts writes their heads as buttons, and the
// documentation's shell, ./Page.tsx, orders their rows), and which do not, each kind for its
// reason. A table of figures that compares things (machines, builds, levels) sorts by any column,
// as every data table of the site does; a reference table (the parameters, the keys of the
// output, its exit codes, the phases of a request in their order) or a table of prose does not:
// its rows are in the order a reader needs them, and nothing in a column ranks them.
// scripts/check-figures.ts holds every table of every documentation page to this, and its tests
// hold every kind below to match a table the documentation has. Plain TypeScript, so the build,
// the checks and the tests import it.

/** A kind of documentation table that does not sort: what it is, why, and which tables it is (by their column heads, as the page shows them, and their count of rows). */
export type UnsortedDocsTable = { kind: string; why: string; matches: (heads: readonly string[], rows: number) => boolean };

const first = (heads: readonly string[]) => heads[0] ?? "";
/** The heads of a column of prose beside a parameter set: what it measures, and where it is scheduled. */
const PROSE_HEADS: readonly string[] = ["What it measures", "Scheduled on"];

export const UNSORTED_DOCS_TABLES: readonly UnsortedDocsTable[] = [
	{ kind: "one row", why: "a single row has no order to change", matches: (_, rows) => rows < 2 },
	{ kind: "parameters (Variable, ...)", why: "one row per variable, in the order a reader sets them; its defaults and meanings rank nothing", matches: (h) => first(h) === "Variable" },
	{ kind: "keys, fields and events of the output (Key, Field, Event, ...)", why: "a glossary, in the order the binary writes them", matches: (h) => ["Key", "Field", "Event"].includes(first(h)) },
	{ kind: "exit codes (Code, When)", why: "in the order of the codes", matches: (h) => first(h) === "Code" },
	{ kind: "phases of a request (Phase, ...)", why: "in the order a request passes through them, which is what the table shows", matches: (h) => first(h) === "Phase" },
	{ kind: "a parameter's choices (algorithm, call)", why: "each choice and what it does, in prose", matches: (h) => ["algorithm", "call"].includes(first(h)) },
	{
		kind: "parameter sets, each described in prose (Parameter set, What it measures, Scheduled on)",
		why: "words only, in the schedule's order; a table of parameter sets with a column of measurements (one per instance type) sorts",
		matches: (h) => first(h).startsWith("Parameter set") && h.length > 1 && h.slice(1).every((x) => PROSE_HEADS.includes(x)),
	},
	{ kind: "S3's answers to bad credentials (Credentials, ...)", why: "prose: what S3 says to each", matches: (h) => first(h) === "Credentials" },
	{ kind: "the API's files and rules (Where, Rule, Product, Percentile)", why: "a reference, in the order the files and the price rules are read", matches: (h) => ["Where", "Rule", "Product", "Percentile"].includes(first(h)) },
];

/** Why a documentation table with these column HEADS and ROWS body rows does not sort; null when it sorts. A table with no head row (a list of facts, its first column naming each) has no heads to click and never sorts. */
export function docsTableUnsorted(heads: readonly string[], rows: number): string | null {
	if (heads.length === 0) return "no head row: a list of facts, one per row";
	const kind = UNSORTED_DOCS_TABLES.find((k) => k.matches(heads, rows));
	return kind ? `${kind.kind}: ${kind.why}` : null;
}
