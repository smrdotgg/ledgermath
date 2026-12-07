/**
 * Writes the sample price files:
 * - repository/prices/2026/11/11/aws.json: the excerpts in sources/ cut with
 *   CURRENT_RULES, the tests' measured inputs and fetch time.
 * - repository/prices/2026/11/10/aws.json: the same excerpts cut with
 *   RULE_SETS.get(1), so tests/prices.test.ts can verify check-prices.ts still
 *   validates historical version 1 price files.
 *
 * tests/prices.test.ts requires the cuts to give these bytes, so run this again
 * only when the rules or the file's shape change on purpose, and read the diff.
 *
 *     bun tests/samples/prices/make-sample.ts
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { CURRENT_RULES, RULE_SETS } from "../../../scripts/lib/price-rules";
import { cutPrices, serializePriceFile } from "../../../scripts/lib/prices";
import { FETCHED_AT, FETCHED_AT_V1, MEASURED, SAMPLE_FILE, SAMPLE_V1_FILE, SAMPLE_V2_FILE, sampleSources } from "../../prices-fixtures";

const current = cutPrices({ fetchedAt: FETCHED_AT, measured: MEASURED, rules: CURRENT_RULES, sources: sampleSources() });
mkdirSync(dirname(SAMPLE_FILE), { recursive: true });
writeFileSync(SAMPLE_FILE, serializePriceFile(current));
console.log(`wrote ${SAMPLE_FILE}`);

const rulesV1 = RULE_SETS.get(1);
if (rulesV1 === undefined) throw new Error("RULE_SETS is missing version 1");
const historicalV1 = cutPrices({ fetchedAt: FETCHED_AT_V1, measured: MEASURED, rules: rulesV1, sources: sampleSources() });
mkdirSync(dirname(SAMPLE_V1_FILE), { recursive: true });
writeFileSync(SAMPLE_V1_FILE, serializePriceFile(historicalV1));
console.log(`wrote ${SAMPLE_V1_FILE}`);

const rulesV2 = RULE_SETS.get(2);
if (rulesV2 === undefined) throw new Error("RULE_SETS is missing version 2");
const historicalV2 = cutPrices({ fetchedAt: FETCHED_AT, measured: MEASURED, rules: rulesV2, sources: sampleSources() });
mkdirSync(dirname(SAMPLE_V2_FILE), { recursive: true });
writeFileSync(SAMPLE_V2_FILE, serializePriceFile(historicalV2));
console.log(`wrote ${SAMPLE_V2_FILE}`);
