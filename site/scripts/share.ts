/**
 * What a page's social-share tags name, worked out at build time and checked after it.
 *
 * Social crawlers (X, Discord, LinkedIn, Slack, iMessage, Facebook, OpenGraph.xyz) keep an image
 * by its URL, for days or longer, so a new public/og.png at the same address would go on showing
 * the old picture. The build writes a copy named for its content, /assets/og-<VERSION>.png
 * (assetVersion, ogImagePath), and the pages name that: a new image is a new URL, which no crawler
 * has seen. It is a path, not a query (/og.png?v=), because CloudFront's cache policy leaves the
 * query string out of the cache key, so /og.png?v=<new> would be served the edge's old /og.png;
 * and under assets/, named for its content, it is uploaded before the pages that name it, and
 * immutable, as every hashed file there is (site/deploy/upload-aws.ts). public/og.png is still
 * written to /og.png too, for a link to it.
 *
 * And a crawler fetches the image from the address the page names, so a build served somewhere
 * other than https://ledgermath.com (a pull request's preview) names its own image there:
 * LEDGERMATH_SITE_ORIGIN, the origin the build will be served at (servedOrigin). Only the share
 * tags follow it (og:url, og:image, og:image:secure_url, twitter:image). The canonical link and
 * llms.txt name ledgermath.com whatever the build: a preview is a copy of the site, not a site.
 */

import { createHash } from "node:crypto";
import { SITE_ORIGIN } from "../src/pages.text";

/** The variable that names the origin a build will be served at, when that is not SITE_ORIGIN. */
export const SITE_ORIGIN_ENV = "LEDGERMATH_SITE_ORIGIN";

/** How many hex digits of a file's SHA-256 its version is: 40 bits, plenty for one file's history. */
export const VERSION_LENGTH = 10;

/** A file's version, which changes whenever its bytes do: the first VERSION_LENGTH hex digits of their SHA-256. */
export function assetVersion(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex").slice(0, VERSION_LENGTH);
}

/** Where the build writes the social-share image whose version is VERSION, as an address: /assets/og-<VERSION>.png. */
export function ogImagePath(version: string): string {
	return `/assets/og-${version}.png`;
}

/** The address a page names its social-share image by, served at ORIGIN, for the image whose version is VERSION. */
export function ogImageUrl(origin: string, version: string): string {
	return `${origin}${ogImagePath(version)}`;
}

/**
 * The origin a build will be served at: LEDGERMATH_SITE_ORIGIN when set and not empty, else
 * SITE_ORIGIN. Throws when the variable is not an https origin alone (no path, query or trailing
 * slash), so a typo fails the build instead of shipping tags that point nowhere.
 */
export function servedOrigin(env: Record<string, string | undefined> = process.env): string {
	const given = env[SITE_ORIGIN_ENV]?.trim();
	if (!given) return SITE_ORIGIN;
	let url: URL | null = null;
	try {
		url = new URL(given);
	} catch {
		// said below
	}
	if (!url || url.protocol !== "https:" || url.origin !== given) {
		throw new Error(`${SITE_ORIGIN_ENV} is ${JSON.stringify(given)}, not an https origin alone (such as https://pr-1.preview.ledgermath.com): no path, query or trailing slash`);
	}
	return given;
}
