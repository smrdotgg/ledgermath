#!/usr/bin/env bun
/**
 * Lint all human-readable prose published in the Data API JSON (`v1/*.json`)
 * and JSON Schemas (`schemas/**\/*.schema.json`) with Vale using `.vale.ini`.
 *
 * Usage:
 *   bun scripts/lint-api-prose.ts [--vale <path>] [--config <path>] [--list] [--warnings]
 *
 * Respects `VALE_BIN` when `--vale` is omitted (defaults to `vale` on PATH).
 * Exits 1 when Vale reports any error, 0 otherwise (matching `vale site/content/docs/ README.md`).
 */

import { extractAllSchemaProse, extractBuiltApiProse, runValeOnEntries } from "./lib/api-prose";

interface CliOptions {
	valeBin?: string;
	configPath?: string;
	list: boolean;
	showWarnings: boolean;
}

function parseArgs(argv: readonly string[]): CliOptions {
	const options: CliOptions = { list: false, showWarnings: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--vale" && argv[i + 1] !== undefined) {
			options.valeBin = argv[++i];
		} else if (arg === "--config" && argv[i + 1] !== undefined) {
			options.configPath = argv[++i];
		} else if (arg === "--list") {
			options.list = true;
		} else if (arg === "--warnings") {
			options.showWarnings = true;
		} else if (arg === "--help" || arg === "-h") {
			console.log("Usage: bun scripts/lint-api-prose.ts [--vale <path>] [--config <path>] [--list] [--warnings]");
			process.exit(0);
		} else {
			console.error(`Unknown argument: ${arg}`);
			process.exit(2);
		}
	}
	return options;
}

const options = parseArgs(process.argv.slice(2));
const schemaEntries = extractAllSchemaProse();
const apiEntries = await extractBuiltApiProse();
const allEntries = [...schemaEntries, ...apiEntries];

if (options.list) {
	for (const entry of allEntries) {
		console.log(`${entry.file} ${entry.pointer}`);
	}
	process.exit(0);
}

const result = runValeOnEntries(allEntries, {
	valeBin: options.valeBin,
	configPath: options.configPath,
});

for (const alert of result.alerts) {
	if (alert.severity !== "error" && !options.showWarnings) continue;
	console.error(`${alert.file} ${alert.pointer}: [${alert.severity}] ${alert.check}: ${alert.message} (match: ${JSON.stringify(alert.match)})`);
}

console.log(
	`${result.errors === 0 ? "✔" : "✖"} ${result.errors} errors, ${result.warnings} warnings and ${result.suggestions} suggestions across ${result.entries} prose entries in ${result.files} files.`,
);

process.exit(result.errors > 0 ? 1 : 0);
