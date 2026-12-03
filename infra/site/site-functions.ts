/**
 * The CloudFront Functions of the website's two distributions
 * (infra/site/site-hosting.ts): ledgermath.com's and the previews'. Each is
 * code in CloudFront Functions' JavaScript (runtime cloudfront-js-2.0), under
 * its 10 KB limit, written here as text and given to the stack as it is.
 * tests/site-functions.test.ts runs every one of them on the forms of address
 * and the Accept headers the site has to answer, and `aws cloudfront
 * test-function` ran them in CloudFront itself (the pull request that added
 * them says how).
 *
 * The functions are fixed code: they never list the site's pages, so a page
 * added by a build (four a day) needs no deploy of the hosting. What they
 * cannot know, the upload makes true (site/deploy/upload-aws.ts): every
 * documentation page's Markdown at <page>/index.md, and a page written for
 * agents alone as Markdown at <page>/index.html too.
 *
 * The request function, on every request, before the cache:
 *
 *   1. www.ledgermath.com: 308 to https://ledgermath.com, same path and query.
 *   2. Any other host than the distribution's (ledgermath.com, or
 *      pr-<number>.preview.ledgermath.com): 404, text/plain.
 *   3. A method other than GET and HEAD: 405. A second line: the
 *      distribution allows GET and HEAD alone (siteDistributionArgs), so
 *      CloudFront itself refuses any other method with 403 before this
 *      function runs; the 405 is met only if that is ever widened.
 *   4. /runs/<id>, the id a version 7 UUID, a slash after it or not: the Run
 *      inspector's one page, /runs/index.html.
 *   5. /docs and everything under it: a .md address as it is; any other
 *      address, without its last /index.html or slash, gets /index.md when
 *      the Accept header asks for Markdown at full weight (acceptsMarkdown),
 *      and /index.html otherwise.
 *   6. An address whose last segment ends in a static file's extension
 *      (STATIC_EXTENSIONS) as it is. Only those: /machines/c6i.8xlarge has a
 *      dot in it and is a page.
 *   7. Every other address, without its last slash: <address>/index.html,
 *      and / is /index.html.
 *
 * In the previews' function the key then gets the pull request's prefix,
 * /pr-<number>, from the host, so that one preview never reads another's.
 * The function runs before the cache is asked, so a page's HTML and its
 * Markdown are cached under keys of their own with no custom cache policy
 * (which the Free plan does not allow).
 *
 * The response function, on every answer below 400 (CloudFront runs a
 * viewer-response function for no other): Strict-Transport-Security,
 * X-Content-Type-Options and Referrer-Policy, and Vary: Accept on every
 * documentation page, whose answer depends on Accept; the previews' adds
 * X-Robots-Tag: noindex, nofollow. An error's headers come from the managed
 * response-headers policy (site-hosting.ts, SECURITY_HEADERS_POLICY); an
 * answer the request function makes itself carries its own.
 *
 * No regular expression in the functions can backtrack: the Accept header
 * is read by a scan of its characters (acceptsMarkdown), never matched with
 * an expression. The expression the Vercel deploy used for it (ACCEPTS_MARKDOWN,
 * which tests/site-functions.test.ts keeps as this scan's reference) stopped CloudFront
 * Functions with "RangeError: Regex match recursion limit exceeded" on a long
 * header, in `aws cloudfront test-function` in the development account. The
 * two regular expressions left (a Run's address, a preview's host) have no
 * nested repetition.
 *
 * Plain data: imports only constants.
 */

import { RUN_ID } from "../runs/public-blobs";

/** The website's one name. */
export const SITE_HOST = "ledgermath.com";
/** The name that redirects to it. */
export const WWW_HOST = "www.ledgermath.com";
/** The previews' zone: each pull request at pr-<number>.<this>. */
export const PREVIEW_ZONE = "preview.ledgermath.com";
/** A preview's host: pr-<number>, the number with no leading zero. Its one group is the number. */
export const PREVIEW_HOST = new RegExp(`^pr-([1-9][0-9]*)\\.${PREVIEW_ZONE.replace(/\./g, "\\.")}$`);

/**
 * The Run inspector's addresses, /runs/<id> (a version 7 UUID, the Run
 * schema's id, a slash after it or not), and its one page, which every one
 * of them is answered with. The site's scripts (site/scripts/check-output.ts,
 * serve.ts, check-browser.ts) answer them the same way.
 */
export const RUN_PAGE_ADDRESS = `^/runs/${RUN_ID}/?$`;
export const RUN_PAGE = "/runs/index.html";

/**
 * The extensions of the files the build writes that are served under their
 * own names. An address whose last segment ends in one of these is a key as
 * it is; any other address is a page's (rule 7), dots or not.
 */
export const STATIC_EXTENSIONS = ["html", "md", "js", "css", "json", "txt", "woff2", "svg", "png", "ico", "xml", "webmanifest"] as const;

export const HSTS = "max-age=63072000; includeSubDomains";
export const REFERRER_POLICY = "strict-origin-when-cross-origin";
export const PREVIEW_ROBOTS = "noindex, nofollow";
/** The answers the request function makes itself are made anew for each request; a browser may keep a redirect for an hour. */
export const REDIRECT_CACHE_CONTROL = "public, max-age=3600";
export const REFUSAL_CACHE_CONTROL = "no-store";

/**
 * acceptsMarkdown(value): whether an Accept header asks for Markdown at full
 * weight, the same answer as ACCEPTS_MARKDOWN (the reference expression in
 * tests/site-functions.test.ts) for every header its tests list, by a scan that reads each character at
 * most twice: once to cut the header into media ranges at each comma outside
 * a quoted string (a backslash in a quoted string escapes the next
 * character), and once for the range it is reading. A range asks for
 * Markdown when it is, after optional white space, text/markdown in any case
 * of its ASCII letters, then optional white space, then parameters as RFC
 * 9110 writes them (sections 5.6.6 and 12.5.1): each after a ";" with
 * optional white space around it, a ";" with no parameter after it allowed,
 * a name of token characters straight before "=", and a value straight after
 * it that is a quoted string or a run of characters other than ";", ",",
 * '"' and white space (possibly empty); a parameter named q (or Q) must be
 * 1, 1., 1.0, 1.00 or 1.000. Anything else in that range (white space around
 * "=", a weight below 1, a quote left open, text after the type) makes it no
 * request for Markdown; the other ranges may hold anything. White space is
 * space and horizontal tab, RFC 9110's OWS. A header longer than
 * ACCEPT_LIMIT is no request for Markdown, unread, which is where the answer
 * may differ from ACCEPTS_MARKDOWN's.
 */
/**
 * The longest Accept header read; a longer one is no request for Markdown
 * (the page is HTML). CloudFront stops a function after a fixed number of
 * instructions and answers the request with an error. Measured with
 * test-function on 2026-12-03, over fifteen shapes of header written to be
 * slow to scan: every one ran at 384 characters, some stopped at 512, and the
 * scan stopped at 256 while it still called a function for each character.
 * So the scan calls no function inside its loops, and this leaves it half
 * again as much room as it needs. A browser's or an agent's header is a few
 * dozen characters to about 150.
 */
export const ACCEPT_LIMIT = 256;

/** RFC 9110's tchar, section 5.6.2: letters, digits and these marks. */
const TOKEN_MARKS = "!#$%&'*+-.^_`|~";
const TOKEN_TABLE = Array.from({ length: 128 }, (_, n) => (/[0-9A-Za-z]/.test(String.fromCharCode(n)) || TOKEN_MARKS.includes(String.fromCharCode(n)) ? 1 : 0)).join(",");

const ACCEPT_SOURCE = [
	"var MARKDOWN = 'text/markdown';",
	`var ACCEPT_LIMIT = ${ACCEPT_LIMIT};`,
	// TOKEN[n] is 1 for each character code RFC 9110's tchar allows, below 128; undefined above.
	`var TOKEN = [${TOKEN_TABLE}];`,
	"function markdownRange(s, i, end) {",
	"  var n = s.charCodeAt(i);",
	"  while (i < end && (n === 32 || n === 9)) n = s.charCodeAt(++i);",
	"  if (end - i < 13) return false;",
	"  for (var k = 0; k < 13; k++) {",
	"    n = s.charCodeAt(i + k);",
	"    if (n >= 65 && n <= 90) n += 32;",
	"    if (n !== MARKDOWN.charCodeAt(k)) return false;",
	"  }",
	"  i += 13;",
	"  n = s.charCodeAt(i);",
	"  while (i < end && (n === 32 || n === 9)) n = s.charCodeAt(++i);",
	"  while (i < end) {",
	"    if (n !== 59) return false;",
	"    n = s.charCodeAt(++i);",
	"    while (i < end && (n === 32 || n === 9)) n = s.charCodeAt(++i);",
	"    if (i >= end || n === 59) continue;",
	"    var name = i;",
	"    while (i < end && TOKEN[n] === 1) n = s.charCodeAt(++i);",
	"    if (i === name || i >= end || n !== 61) return false;",
	"    var weight = i - name === 1 && (s.charCodeAt(name) | 32) === 113;",
	"    n = s.charCodeAt(++i);",
	"    if (weight) {",
	"      if (i >= end || n !== 49) return false;",
	"      n = s.charCodeAt(++i);",
	"      if (i < end && n === 46) {",
	"        n = s.charCodeAt(++i);",
	"        for (var zeros = 0; zeros < 3 && i < end && n === 48; zeros++) n = s.charCodeAt(++i);",
	"      }",
	"    } else if (i < end && n === 34) {",
	"      i++;",
	"      while (i < end && (n = s.charCodeAt(i)) !== 34) i += n === 92 ? 2 : 1;",
	"      if (i >= end) return false;",
	"      n = s.charCodeAt(++i);",
	"    } else {",
	"      while (i < end && n !== 59 && n !== 34 && n !== 32 && n !== 9) n = s.charCodeAt(++i);",
	"    }",
	"    while (i < end && (n === 32 || n === 9)) n = s.charCodeAt(++i);",
	"  }",
	"  return true;",
	"}",
	"function acceptsMarkdown(value) {",
	"  if (typeof value !== 'string' || value.length > ACCEPT_LIMIT) return false;",
	"  if (value.toLowerCase().indexOf(MARKDOWN) === -1) return false;",
	"  var start = 0;",
	"  var comma;",
	"  if (value.indexOf('\"') === -1) {",
	"    while ((comma = value.indexOf(',', start)) !== -1) {",
	"      if (markdownRange(value, start, comma)) return true;",
	"      start = comma + 1;",
	"    }",
	"    return markdownRange(value, start, value.length);",
	"  }",
	"  var quoted = false;",
	"  for (var i = 0; i < value.length; i++) {",
	"    var c = value.charCodeAt(i);",
	"    if (quoted) {",
	"      if (c === 92) i++;",
	"      else if (c === 34) quoted = false;",
	"    } else if (c === 34) {",
	"      quoted = true;",
	"    } else if (c === 44) {",
	"      if (markdownRange(value, start, i)) return true;",
	"      start = i + 1;",
	"    }",
	"  }",
	"  return markdownRange(value, start, value.length);",
	"}",
].join("\n");

/**
 * The Accept header as one value: CloudFront gives a header sent more than
 * once as multiValue, which HTTP reads as one list. Joined only while it
 * stays within ACCEPT_LIMIT: past it, null (no request for Markdown) at
 * once, so a request repeating the header many times costs no more than one
 * at the limit.
 */
const ACCEPT_HEADER_SOURCE = [
	"function acceptOf(request) {",
	"  var header = request.headers.accept;",
	"  if (!header) return '';",
	"  if (!header.multiValue) return header.value;",
	"  var joined = '';",
	"  for (var i = 0; i < header.multiValue.length; i++) {",
	"    var value = header.multiValue[i].value;",
	"    if (joined.length + value.length + (i === 0 ? 0 : 1) > ACCEPT_LIMIT) return null;",
	"    joined = i === 0 ? value : joined + ',' + value;",
	"  }",
	"  return joined;",
	"}",
].join("\n");

/** Rules 4 to 7: the key of the object that answers an address; the Accept header is read for a documentation page's address alone. */
const ROUTE_SOURCE = [
	`var RUN_PAGE_ADDRESS = new RegExp(${JSON.stringify(RUN_PAGE_ADDRESS)});`,
	`var STATIC = { ${STATIC_EXTENSIONS.map((extension) => `${JSON.stringify(extension)}: true`).join(", ")} };`,
	"function extension(uri) {",
	"  var dot = uri.lastIndexOf('.');",
	"  return dot > uri.lastIndexOf('/') ? uri.slice(dot + 1) : '';",
	"}",
	"function route(uri, request) {",
	`  if (RUN_PAGE_ADDRESS.test(uri)) return ${JSON.stringify(RUN_PAGE)};`,
	"  var docs = uri === '/docs' || uri.slice(0, 6) === '/docs/';",
	"  var ext = extension(uri);",
	"  if (STATIC[ext] === true && !(docs && ext === 'html')) return uri;",
	"  var bare = uri;",
	"  if (bare.slice(-11) === '/index.html') bare = bare.slice(0, -11);",
	"  else if (bare.slice(-1) === '/') bare = bare.slice(0, -1);",
	"  if (docs) return bare + (acceptsMarkdown(acceptOf(request)) ? '/index.md' : '/index.html');",
	"  return bare + '/index.html';",
	"}",
].join("\n");

/** An answer the request function makes itself, in text, with the security headers (no response function sees it). */
function answerSource(extraHeaders: readonly string[] = []): string {
	return [
		"function answer(status, description, text, headers) {",
		"  headers['content-type'] = { value: 'text/plain; charset=utf-8' };",
		`  headers['strict-transport-security'] = { value: ${JSON.stringify(HSTS)} };`,
		"  headers['x-content-type-options'] = { value: 'nosniff' };",
		`  headers['referrer-policy'] = { value: ${JSON.stringify(REFERRER_POLICY)} };`,
		...extraHeaders.map((line) => `  ${line}`),
		"  return { statusCode: status, statusDescription: description, headers: headers, body: { encoding: 'text', data: text } };",
		"}",
		"function notFound() {",
		`  return answer(404, 'Not Found', 'Not found.\\n', { 'cache-control': { value: ${JSON.stringify(REFUSAL_CACHE_CONTROL)} } });`,
		"}",
		"function notAllowed() {",
		`  return answer(405, 'Method Not Allowed', 'Only GET and HEAD are answered here.\\n', { allow: { value: 'GET, HEAD' }, 'cache-control': { value: ${JSON.stringify(REFUSAL_CACHE_CONTROL)} } });`,
		"}",
		"function hostOf(request) {",
		"  return request.headers.host ? request.headers.host.value.toLowerCase() : '';",
		"}",
		"function readable(method) {",
		"  return method === 'GET' || method === 'HEAD';",
		"}",
	].join("\n");
}

/**
 * The query string as the request carried it, for the redirect: CloudFront
 * gives each parameter as it was sent, not decoded, so it is put back as it
 * is. A parameter sent more than once keeps every value, in order.
 */
const QUERY_SOURCE = [
	"function queryOf(querystring) {",
	"  var parts = [];",
	"  for (var name in querystring) {",
	"    var parameter = querystring[name];",
	"    var values = parameter.multiValue ? parameter.multiValue : [parameter];",
	"    for (var i = 0; i < values.length; i++) parts.push(values[i].value === '' ? name : name + '=' + values[i].value);",
	"  }",
	"  return parts.length === 0 ? '' : '?' + parts.join('&');",
	"}",
].join("\n");

/**
 * ledgermath.com's viewer-request function, in "on": rules 1 to 7. The answer
 * to www.ledgermath.com is a 308, which keeps the method, the path and the
 * query string, and which a browser and a search engine take as the
 * address's new home.
 */
export const SITE_REQUEST_FUNCTION_CODE = [
	`var HOST = ${JSON.stringify(SITE_HOST)};`,
	`var WWW = ${JSON.stringify(WWW_HOST)};`,
	ACCEPT_SOURCE,
	ACCEPT_HEADER_SOURCE,
	ROUTE_SOURCE,
	answerSource(),
	QUERY_SOURCE,
	"function handler(event) {",
	"  var request = event.request;",
	"  var host = hostOf(request);",
	"  if (host === WWW) {",
	"    return answer(308, 'Permanent Redirect', 'Moved to https://' + HOST + '.\\n', {",
	"      location: { value: 'https://' + HOST + request.uri + queryOf(request.querystring) },",
	`      'cache-control': { value: ${JSON.stringify(REDIRECT_CACHE_CONTROL)} }`,
	"    });",
	"  }",
	"  if (host !== HOST) return notFound();",
	"  if (!readable(request.method)) return notAllowed();",
	"  request.uri = route(request.uri, request);",
	"  return request;",
	"}",
	"",
].join("\n");

/**
 * The previews' viewer-request function, in "on": rules 2 to 7 for
 * pr-<number>.preview.ledgermath.com, each key under the pull request's own
 * prefix, pr-<number>/. Every other host, the zone's own name and the
 * distribution's *.cloudfront.net name among them, gets 404.
 */
export const PREVIEW_REQUEST_FUNCTION_CODE = [
	`var PREVIEW_HOST = new RegExp(${JSON.stringify(PREVIEW_HOST.source)});`,
	ACCEPT_SOURCE,
	ACCEPT_HEADER_SOURCE,
	ROUTE_SOURCE,
	answerSource([`headers['x-robots-tag'] = { value: ${JSON.stringify(PREVIEW_ROBOTS)} };`]),
	"function handler(event) {",
	"  var request = event.request;",
	"  var preview = PREVIEW_HOST.exec(hostOf(request));",
	"  if (preview === null) return notFound();",
	"  if (!readable(request.method)) return notAllowed();",
	"  request.uri = '/pr-' + preview[1] + route(request.uri, request);",
	"  return request;",
	"}",
	"",
].join("\n");

/**
 * Whether the key a request was answered from (the request function's
 * rewrite, which a viewer-response function sees as event.request.uri) is a
 * documentation page's HTML or Markdown at the page's own address: every
 * /docs/…/index.html and /docs/…/index.md. Not /docs/glossary.md, an address
 * that always gives Markdown.
 */
const DOCS_PAGE_SOURCE = [
	"function isDocsPage(key) {",
	"  if (key.slice(0, 6) !== '/docs/') return false;",
	"  return key.slice(-11) === '/index.html' || key.slice(-9) === '/index.md';",
	"}",
].join("\n");

function responseSource(extraHeaders: readonly string[], keyLine: string): string {
	return [
		DOCS_PAGE_SOURCE,
		"function handler(event) {",
		"  var response = event.response;",
		"  var headers = response.headers;",
		`  headers['strict-transport-security'] = { value: ${JSON.stringify(HSTS)} };`,
		"  headers['x-content-type-options'] = { value: 'nosniff' };",
		`  headers['referrer-policy'] = { value: ${JSON.stringify(REFERRER_POLICY)} };`,
		...extraHeaders.map((line) => `  ${line}`),
		`  ${keyLine}`,
		"  if (isDocsPage(key)) headers['vary'] = { value: 'Accept' };",
		"  return response;",
		"}",
		"",
	].join("\n");
}

/** ledgermath.com's viewer-response function. */
export const SITE_RESPONSE_FUNCTION_CODE = responseSource([], "var key = event.request.uri;");

/** The previews' viewer-response function: the same, X-Robots-Tag too, and the documentation page told apart under the pull request's prefix. */
export const PREVIEW_RESPONSE_FUNCTION_CODE = responseSource(
	[`headers['x-robots-tag'] = { value: ${JSON.stringify(PREVIEW_ROBOTS)} };`],
	"var uri = event.request.uri; var key = uri.slice(0, 4) === '/pr-' && uri.indexOf('/', 1) > 0 ? uri.slice(uri.indexOf('/', 1)) : uri;",
);

/**
 * The viewer-request function of both distributions in "dark" and "closed":
 * 404 to every request, before the cache or the bucket sees it. In "dark" the
 * distribution is disabled and serves nothing anyway; in "closed" it is
 * enabled, and this is what it answers.
 */
export const NO_ROUTE_FUNCTION_CODE = [
	answerSource(),
	"function handler(event) {",
	"  return notFound();",
	"}",
	"",
].join("\n");
