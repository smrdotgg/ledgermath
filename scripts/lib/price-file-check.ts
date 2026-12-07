/**
 * Whether a price file is well formed: it validates against
 * schemas/prices.schema.json, and it holds together in the ways a schema
 * cannot say. Used by the fetch before it writes (scripts/fetch-prices.ts),
 * by the recompute check (scripts/check-prices.ts) and by the tests.
 *
 * Holding together means: the file is under the date it was fetched; each
 * source's URL is a versioned URL of the measured Region whose offer and
 * version are the source's, and the header the file copied agrees; every SKU
 * a selection lists is a product, every product was selected, and every
 * product has its On-Demand terms and nothing else does; each term is filed
 * under <sku>.<offerTermCode> and each price dimension under its rate code,
 * <sku>.<offerTermCode>.<code>. That is what makes "the file, the SKU and
 * the rate code" a citation that finds exactly one price.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";

import { expectedSources, type Product, remoteOffersOf, RULE_SET_NAME, RULE_SETS } from "./price-rules";
import { PRICE_FILE_PATH, type PriceFile, parseVersionedUrl, priceFilePath } from "./prices";

const ROOT = resolve(import.meta.dir, "..", "..");

let validator: ValidateFunction<PriceFile> | null = null;

/** schemas/prices.schema.json, compiled once. */
export function pricesValidator(): ValidateFunction<PriceFile> {
	if (validator === null) {
		const ajv = new Ajv2020({ strict: true, allErrors: true });
		validator = ajv.compile<PriceFile>(JSON.parse(readFileSync(join(ROOT, "schemas", "prices.schema.json"), "utf8")) as object);
	}
	return validator;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Every way file fails the schema or does not hold together; empty when it is
 * well formed. path, when given, is the file's path in the Runs repository.
 */
export function checkPriceFile(file: unknown, path?: string): string[] {
	const validate = pricesValidator();
	if (!validate(file)) {
		return (validate.errors ?? []).map((error) => `schema: ${error.instancePath || "/"} ${error.message ?? "is invalid"}`);
	}
	const problems: string[] = [];
	if (path !== undefined) {
		if (!PRICE_FILE_PATH.test(path)) problems.push(`${path} is not shaped prices/<yyyy>/<mm>/<dd>/aws.json`);
		else if (priceFilePath(new Date(file.fetched_at)) !== path) problems.push(`${path} is not under the UTC date it was fetched, ${file.fetched_at}`);
	}
	const types = file.measured.instance_types;
	if (types.some((type, i) => i > 0 && (types[i - 1] as string) >= type)) problems.push("measured.instance_types is not sorted and unique");

	const measuredByRegion = new Map<string, string[]>([[file.measured.region, file.measured.instance_types]]);
	const remotes = file.measured.remote_regions;
	if (remotes !== undefined) {
		if (remotes.some((remote, i) => i > 0 && (remotes[i - 1] as { region: string }).region >= remote.region)) {
			problems.push("measured.remote_regions is not sorted and unique by region");
		}
		remotes.forEach((remote, i) => {
			if (remote.region === file.measured.region) {
				problems.push(`measured.remote_regions[${i}] repeats primary Region ${remote.region}`);
			} else if (!measuredByRegion.has(remote.region)) {
				measuredByRegion.set(remote.region, remote.instance_types);
			}
			if (remote.instance_types.some((type, j) => j > 0 && (remote.instance_types[j - 1] as string) >= type)) {
				problems.push(`measured.remote_regions[${i}].instance_types (${remote.region}) is not sorted and unique`);
			}
		});
	}

	const ruleSet = file.rules.name === RULE_SET_NAME ? RULE_SETS.get(file.rules.version) : undefined;
	if (ruleSet !== undefined && remotes !== undefined && remotes.length > 0 && remoteOffersOf(ruleSet).length === 0) {
		problems.push(`rule set v${ruleSet.version} defines no remote-Region rules, so measured.remote_regions cannot be present`);
	}
	const expectedMap = ruleSet !== undefined ? new Map(expectedSources(ruleSet, file.measured).map((exp) => [`${exp.offerCode}:${exp.region}`, exp])) : null;

	const seenSources = new Set<string>();
	const seenRules = new Set<string>();
	const seenRateCodes = new Map<string, string>();
	const ec2Regions = new Set<string>();
	for (const source of file.sources) {
		const url = parseVersionedUrl(source.url);
		const sourceRegion = url?.region ?? file.measured.region;
		const where = url !== null && url.region !== file.measured.region ? `source ${source.offer_code} (${url.region})` : `source ${source.offer_code}`;
		const sourceKey = `${source.offer_code}:${url?.region ?? ""}`;
		if (seenSources.has(sourceKey)) problems.push(`${where} appears twice`);
		seenSources.add(sourceKey);
		const expectedSource = expectedMap !== null && url !== null ? expectedMap.get(sourceKey) : undefined;
		if (url === null) problems.push(`${where}: ${source.url} is not a versioned offer file's URL`);
		else {
			if (url.offerCode !== source.offer_code) problems.push(`${where}: its URL is of the offer ${url.offerCode}`);
			if (url.version !== source.version) problems.push(`${where}: its URL is of version ${url.version}, not ${source.version}`);
			if (!measuredByRegion.has(url.region)) {
				if (remotes === undefined) {
					problems.push(`${where}: its URL is of the Region ${url.region}, not ${file.measured.region}`);
				} else {
					problems.push(`${where}: its URL is of the Region ${url.region}, which is not among the measured Regions (${[...measuredByRegion.keys()].join(", ")})`);
				}
			} else if (expectedMap !== null && expectedSource === undefined) {
				problems.push(`${where}: rule set v${ruleSet!.version} does not read ${source.offer_code} in ${url.region}`);
			}
		}
		if (source.header.offerCode !== source.offer_code) problems.push(`${where}: its header's offerCode is ${JSON.stringify(source.header.offerCode)}`);
		if (source.header.version !== source.version) problems.push(`${where}: its header's version is ${JSON.stringify(source.header.version)}`);
		if (source.header.publicationDate !== source.publication_date) {
			problems.push(`${where}: its header's publicationDate is ${JSON.stringify(source.header.publicationDate)}`);
		}

		const expectedRulesByName = expectedSource !== undefined ? new Map(expectedSource.rules.map((r) => [r.name, r])) : null;
		const seenSourceRules = new Set<string>();
		const selected = new Set<string>();
		for (const selection of source.selections) {
			const ruleKey = `${sourceRegion}:${selection.rule}`;
			if (seenRules.has(ruleKey)) problems.push(`${where}: rule ${selection.rule} appears twice`);
			seenRules.add(ruleKey);
			seenSourceRules.add(selection.rule);
			const ruleDef = expectedRulesByName?.get(selection.rule);
			if (expectedRulesByName !== null && ruleDef === undefined) {
				problems.push(`${where}: rule ${selection.rule} is not a rule of v${ruleSet!.version} for ${source.offer_code} in ${sourceRegion}`);
			}
			const matchedProducts: Product[] = [];
			for (const sku of selection.skus) {
				selected.add(sku);
				if (!Object.hasOwn(source.products, sku)) {
					problems.push(`${where}: rule ${selection.rule} selected ${sku}, which is not among the products`);
				} else if (ruleDef !== undefined && expectedSource !== undefined) {
					const prod = source.products[sku] as Product;
					matchedProducts.push(prod);
					if (isObject(prod) && isObject(prod.attributes) && !ruleDef.matches(prod, expectedSource.target)) {
						problems.push(`${where}: rule ${selection.rule} selected ${sku}, which does not match rule ${selection.rule}`);
					}
				}
			}
			if (ruleDef !== undefined && expectedSource !== undefined && matchedProducts.length === selection.skus.length) {
				const implausible = ruleDef.implausible(matchedProducts, expectedSource.target);
				if (implausible !== null) problems.push(`${where}: rule ${selection.rule}: ${implausible}`);
			}
		}
		if (expectedRulesByName !== null) {
			for (const ruleName of expectedRulesByName.keys()) {
				if (!seenSourceRules.has(ruleName)) problems.push(`${where}: missing expected selection for rule ${ruleName}`);
			}
		}
		for (const [sku, product] of Object.entries(source.products)) {
			if (!selected.has(sku)) problems.push(`${where}: products.${sku} was selected by no rule`);
			if (!isObject(product) || product.sku !== sku) problems.push(`${where}: products.${sku} has another sku`);
			if (!Object.hasOwn(source.terms.OnDemand, sku)) problems.push(`${where}: products.${sku} has no On-Demand terms`);
		}
		for (const [sku, terms] of Object.entries(source.terms.OnDemand)) {
			if (!Object.hasOwn(source.products, sku)) problems.push(`${where}: terms.OnDemand.${sku} belongs to no product in the file`);
			if (!isObject(terms)) continue;
			for (const [key, term] of Object.entries(terms)) {
				if (!isObject(term)) continue;
				if (term.sku !== sku || key !== `${sku}.${String(term.offerTermCode)}`) {
					problems.push(`${where}: terms.OnDemand.${sku}.${key} is not filed under <sku>.<offerTermCode> of its own sku`);
				}
				const dimensions = isObject(term.priceDimensions) ? term.priceDimensions : {};
				for (const [rateCode, dimension] of Object.entries(dimensions)) {
					if (!isObject(dimension) || dimension.rateCode !== rateCode || !rateCode.startsWith(`${key}.`)) {
						problems.push(`${where}: the price dimension ${rateCode} is not filed under its own rate code, <sku>.<offerTermCode>.<code>`);
					} else {
						const citationKey = `${sku}:${rateCode}`;
						const prev = seenRateCodes.get(citationKey);
						if (prev !== undefined) {
							problems.push(`${where}: citation (${sku}, ${rateCode}) duplicates ${prev}`);
						} else {
							seenRateCodes.set(citationKey, where);
						}
					}
				}
			}
		}
		if (expectedMap === null && source.offer_code === "AmazonEC2" && url !== null && measuredByRegion.has(url.region)) {
			ec2Regions.add(url.region);
			const expectedTypes = measuredByRegion.get(url.region) as string[];
			const expectedSet = new Set(expectedTypes);
			const ec2Selection = source.selections.find((selection) => selection.rule === "ec2-instance-on-demand-linux");
			if (ec2Selection === undefined) {
				problems.push(`${where}: has no ec2-instance-on-demand-linux selection`);
			} else {
				const counts = new Map<string, number>();
				for (const sku of ec2Selection.skus) {
					const product = source.products[sku];
					if (!isObject(product) || !isObject(product.attributes)) continue;
					const regionCode = product.attributes.regionCode;
					const instanceType = product.attributes.instanceType;
					if (regionCode !== url.region) {
						problems.push(`${where}: ec2-instance-on-demand-linux selected ${sku} in Region ${JSON.stringify(regionCode)}, not ${url.region}`);
					}
					if (typeof instanceType !== "string" || !expectedSet.has(instanceType)) {
						problems.push(`${where}: ec2-instance-on-demand-linux selected unmeasured instance type ${JSON.stringify(instanceType)} (${sku})`);
					} else if (regionCode === url.region) {
						counts.set(instanceType, (counts.get(instanceType) ?? 0) + 1);
					}
				}
				for (const type of expectedTypes) {
					const count = counts.get(type) ?? 0;
					if (count !== 1) {
						problems.push(`${where}: ec2-instance-on-demand-linux selected ${count} products for ${type} in ${url.region}, not 1`);
					}
				}
			}
		}
	}
	if (expectedMap !== null) {
		for (const [key, exp] of expectedMap) {
			if (!seenSources.has(key)) {
				const label = exp.region === file.measured.region ? `source ${exp.offerCode}` : `source ${exp.offerCode} (${exp.region})`;
				problems.push(`missing expected ${label} for rule set v${ruleSet!.version}`);
			}
		}
	} else {
		for (const remote of remotes ?? []) {
			if (!ec2Regions.has(remote.region)) {
				problems.push(`measured remote Region ${remote.region} has no AmazonEC2 source`);
			}
		}
	}
	return problems;
}
