/**
 * Serves the built site (dist/client) as a static host would: each file as it
 * is, a directory's index.html for the directory, the Run inspector's page for
 * every Run's address (/runs/<id>, as infra/site/site-functions.ts has the host do),
 * 404 for anything else. For looking at the build locally; nothing else.
 *
 *     bun scripts/serve.ts [PORT]
 */

import { existsSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { RUN_PAGE, RUN_PAGE_ADDRESS } from "../../infra/site/site-functions";

const root = join(import.meta.dir, "..", "dist", "client");
const port = Number(process.argv[2] ?? 4173);

const server = Bun.serve({
	port,
	hostname: "127.0.0.1",
	fetch(request) {
		const pathname = new URL(request.url).pathname;
		const path = new RegExp(RUN_PAGE_ADDRESS).test(pathname) ? RUN_PAGE : normalize(decodeURIComponent(pathname));
		let file = join(root, path);
		if (file !== root && !file.startsWith(root + "/")) return new Response("Not found", { status: 404 });
		if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
		if (!existsSync(file)) return new Response("Not found", { status: 404 });
		return new Response(Bun.file(file));
	},
});

console.log(`serving ${root} at ${server.url}`);
