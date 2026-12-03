/**
 * The page an address with no file is answered with, as 404, on AWS: the
 * distribution's custom error response gives /404.html for S3's 403 (the
 * distribution may not list the bucket, so a missing key is 403 there).
 * site/deploy/upload-aws.ts uploads it as 404.html when the build has none,
 * and the previews' stack puts it at the root of their bucket, where the
 * error response of every preview finds it (infra/site/site-stack.ts).
 *
 * One file, no script, no font, no stylesheet to fetch: it must render
 * whatever else is missing. Light or dark as the reader's system is.
 */

export const NOT_FOUND_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Not found · LedgerMath</title>
<style>
:root { color-scheme: light dark; --bg: #ffffff; --fg: #111111; --muted: #5f5f5f; --rule: #e2e2e2; }
@media (prefers-color-scheme: dark) { :root { --bg: #0b0b0b; --fg: #ededed; --muted: #a0a0a0; --rule: #2a2a2a; } }
html, body { margin: 0; background: var(--bg); color: var(--fg); }
body { font: 16px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
main { max-width: 40rem; margin: 0 auto; padding: 4rem 1rem; }
h1 { font-size: 1.25rem; margin: 0 0 1rem; padding-bottom: 1rem; border-bottom: 1px solid var(--rule); }
p { margin: 0 0 1rem; color: var(--muted); }
a { color: var(--fg); }
</style>
</head>
<body>
<main>
<h1>404: no page at this address</h1>
<p>LedgerMath has no page here. It may have moved, or the address may be mistyped.</p>
<p><a href="/">The home page</a> · <a href="/docs/">The documentation</a> · <a href="/llms.txt">llms.txt</a></p>
</main>
</body>
</html>
`;
