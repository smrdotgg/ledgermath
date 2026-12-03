/**
 * Before the publish job uploads the data API's tree: asks the public edge
 * for one file of each kind the tree holds, and one Run file, boot summary
 * and blob it links, at the tree's own address, each with Origin:
 * https://ledgermath.com and Priority: u=1, i, as Chromium's fetch() asks
 * (PROBE_HEADERS), and stops when the edge refuses a kind, or serves a
 * file without Access-Control-Allow-Origin (scripts/lib/api-edge.ts):
 *
 *     bun scripts/check-api-edge.ts --tree DIR [--edge URL]
 *
 * (--edge: a stand-in for the edge, asked in place of the tree's address; the
 * tests use it.)
 *
 * Exits 1, naming each kind refused, when the edge answers with its own 404,
 * so that a tree linking a kind of file the deployed edge does not serve yet
 * is never uploaded: production-runs is to be deployed first (README,
 * "Deploy", "A new kind of file in the data API"); and, naming each address,
 * when an answer that serves a file lacks Access-Control-Allow-Origin, so
 * that no page of another origin is left unable to read what the tree links.
 * Exits 0 on any other answer, the edge being down or unreachable included,
 * and when the tree is not served publicly, asking nothing. Writes the
 * outcome, and which prefixes were seen answering with CORS, to the step's
 * summary ($GITHUB_STEP_SUMMARY) when there is one.
 */

import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { CORS_PREFIXES, PROBE_HEADERS, PROBE_ORIGIN, probeEdge } from "./lib/api-edge";

const USAGE = "usage: bun scripts/check-api-edge.ts --tree DIR [--edge URL]";

async function main(): Promise<void> {
	const { values } = parseArgs({ options: { tree: { type: "string" }, edge: { type: "string" } } });
	if (!values.tree) {
		console.error(USAGE);
		process.exit(2);
	}
	const probe = await probeEdge(values.tree, values.edge === undefined ? {} : { edge: values.edge });
	const corsWords = (answer: (typeof probe.answers)[number]): string =>
		answer.cors === "allowed" ? `, Access-Control-Allow-Origin ${answer.allowOrigin}` : answer.cors === "missing" ? ", without Access-Control-Allow-Origin" : "";
	const lines = probe.answers.map(
		(answer) => `- ${answer.kind}: ${answer.url} answered ${answer.detail}${corsWords(answer)}${answer.verdict === "unknown" ? " (the upload goes on: an edge that is down or slow never stops a publish)" : ""}`,
	);
	const unseen = CORS_PREFIXES.filter((prefix) => !probe.corsSeen.includes(prefix));
	const cors = `Every question said Origin: ${PROBE_ORIGIN} and Priority: ${PROBE_HEADERS.priority}, as Chromium's fetch() does; Access-Control-Allow-Origin was seen on a file served under ${probe.corsSeen.length === 0 ? "no prefix" : probe.corsSeen.join(", ")}${unseen.length === 0 ? "" : ` (not under ${unseen.join(", ")}: no file of it was served, or the tree links none)`}.`;
	const refusedWords = `the public edge refuses ${probe.refused.map((answer) => answer.kind).join(", ")} with its own 404, so a reader would find no such file where the tree links it. Deploy production-runs from main first, so that the edge serves every kind of file the build writes (README, "Deploy", "A new kind of file in the data API"); then run this job again.`;
	const corsMissingWords = `the public edge served ${probe.corsMissing.map((answer) => answer.url).join(", ")} without Access-Control-Allow-Origin, so a page of another origin could not read it. Find why (the tree's viewer-response function for v1/, the evidence's for runs/, boots/ and blobs/sha256/; the managed response-headers policy alone does not give it to a request carrying Priority) and deploy production-runs again; then run this job again.`;
	const outcome = !probe.asked
		? `The edge was not asked: ${probe.why}.`
		: probe.refused.length === 0 && probe.corsMissing.length === 0
			? `Asked the public edge for ${probe.answers.length} addresses (one file of each kind in the tree, every schema, and one Run file, boot summary and blob the tree links): the edge itself refused none of them, and each it served carried Access-Control-Allow-Origin, so the upload goes on. ${cors} This asks one address of each kind, from one place: it does not show that every address is served, nor that every edge location has the deploy.`
			: `Not uploaded: ${[...(probe.refused.length > 0 ? [refusedWords] : []), ...(probe.corsMissing.length > 0 ? [corsMissingWords] : [])].join(" And ")}`;
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### The public edge against the tree's kinds of file\n\n${outcome}\n${lines.length === 0 ? "" : `\n${lines.join("\n")}\n`}`);
	if (probe.refused.length > 0 || probe.corsMissing.length > 0) {
		for (const line of lines) console.error(line);
		console.error(outcome);
		process.exit(1);
	}
	for (const line of lines) console.log(line);
	console.log(outcome);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
