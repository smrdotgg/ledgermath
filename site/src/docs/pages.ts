// Who wrote each documentation page, and which pages are for agents alone. Read by the build
// (scripts/docs.ts), which fails on a page this list does not name and on a name here that is no
// page's source, so a page added later is added here too. Plain TypeScript with no JSX.
//
// A page is named by where its words come from: its Markdown file in the repository, or, for a
// generated page, the script that writes it (scripts/api-reference.ts writes the API reference and
// the machines page; site/scripts/docs.ts writes /docs/'s contents).

import type { Authorship } from "./sections";

export type PageFacts = {
	/** Who wrote it, shown on the page and at the end of its Markdown (sections.ts, AUTHORSHIP). */
	authorship: Authorship;
	/**
	 * Written for agents alone: the site serves its Markdown and llms.txt lists it, but the site
	 * shows it nowhere: no HTML page, no line in the list of pages or in /docs/'s contents.
	 */
	aiOnly?: true;
};

/** Every documentation page's source, and its facts. */
export const PAGE_FACTS: Readonly<Record<string, PageFacts>> = {
	// Start here.
	"site/content/docs/what-is-ledgermath.md": { authorship: "human" },
	"site/content/docs/from-a-question-to-a-number.md": { authorship: "ai-written", aiOnly: true },
	"site/scripts/docs.ts": { authorship: "ai-written" },

	// The API reference and the machines page.
	"scripts/api-reference.ts": { authorship: "ai-written" },

	// Each benchmark the schedule runs.
	"benchmarks/compressed_memory_read/README.md": { authorship: "ai-written" },
	"benchmarks/disk_read_io_uring/README.md": { authorship: "ai-written" },
	"benchmarks/disk_read_latency/README.md": { authorship: "ai-written" },
	"benchmarks/disk_read_random/README.md": { authorship: "ai-written" },
	"benchmarks/disk_read_sequential/README.md": { authorship: "ai-written" },
	"benchmarks/disk_write/README.md": { authorship: "ai-written" },
	"benchmarks/disk_write_io_uring/README.md": { authorship: "ai-written" },
	"benchmarks/disk_write_latency/README.md": { authorship: "ai-written" },
	"benchmarks/ec2_launch_probe/README.md": { authorship: "ai-written" },
	"benchmarks/hash/README.md": { authorship: "ai-written" },
	"benchmarks/http_get/README.md": { authorship: "ai-written" },
	"benchmarks/http_head/README.md": { authorship: "ai-written" },
	"benchmarks/http_put/README.md": { authorship: "ai-written" },
	"benchmarks/memory_read/README.md": { authorship: "ai-written" },
	"benchmarks/memory_read_random/README.md": { authorship: "ai-written" },
	"benchmarks/memory_write/README.md": { authorship: "ai-written" },
	"benchmarks/mutex/README.md": { authorship: "ai-written" },
	"benchmarks/net_region_mesh/README.md": { authorship: "ai-written" },
	"benchmarks/net_rtt/README.md": { authorship: "ai-written" },
	"benchmarks/net_throughput/README.md": { authorship: "ai-written" },
	"benchmarks/s3_throughput/README.md": { authorship: "ai-written" },
	"benchmarks/sort/README.md": { authorship: "ai-written" },
	"benchmarks/syscall/README.md": { authorship: "ai-written" },
	"benchmarks/tcp_echo/README.md": { authorship: "ai-written" },

	// Methods, prices and the glossary.
	"site/content/docs/methods.md": { authorship: "ai-written" },
	"site/content/docs/prices.md": { authorship: "ai-written" },
	"site/content/docs/glossary.md": { authorship: "ai-written" },
};
