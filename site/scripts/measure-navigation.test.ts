// scripts/measure-navigation.ts's naming of a page's chunk. Run with `bun test` inside site/.

import { describe, expect, test } from "bun:test";
import { chunkName, chunkOf } from "./measure-navigation";

describe("chunkName", () => {
	test("an address, with or without its trailing slash or /index.html, names one chunk", () => {
		for (const [forms, chunk] of [
			[["/", "/index.html"], "home"],
			[["/regions", "/regions/", "/regions/index.html"], "regions"],
			[["/math", "/math/", "/math/index.html"], "math-page"],
			[["/findings", "/findings/index.html"], "findings-page"],
			[["/compare", "/compare/", "/compare/index.html"], "compare-index"],
			[["/compare/nvme-vs-ebs", "/compare/nvme-vs-ebs/index.html"], "compare-nvme-vs-ebs"],
			[["/machines", "/machines/index.html"], "machines-index"],
			[["/machines/c8i.2xlarge", "/machines/c8i.2xlarge/index.html"], "machine-c8i-2xlarge"],
			[["/op/hash", "/op/hash/index.html"], "op-hash"],
			[["/runs", "/runs/index.html", "/runs/01a23888"], "runs"],
			[["/docs/", "/docs/index.html"], "docs"],
			[["/docs/api/series", "/docs/api/series/", "/docs/api/series/index.html"], "docs-api-series"],
		] as const) {
			for (const form of forms) expect(chunkName(form)).toBe(chunk);
		}
	});

	test("chunkOf reads back the name chunkName gives", () => {
		expect(chunkOf("/assets/math-page-DzGdQYG1.js")).toBe(chunkName("/math/index.html"));
		expect(chunkOf("/assets/compare-index-Rx3PZA3s.js")).toBe(chunkName("/compare/index.html"));
		expect(chunkOf("/assets/home-mQRQygUa.js")).toBe(chunkName("/index.html"));
		expect(chunkOf("/assets/charts-CarjuE-T.js")).toBeNull();
	});
});
