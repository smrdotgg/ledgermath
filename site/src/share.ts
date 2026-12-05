/**
 * What the pages' social-share tags name: scripts/build.ts compiles it in (Vite's `define`, as
 * __SHARE__; scripts/share.ts says how it is made). ORIGIN is the origin the build will be served
 * at (ledgermath.com, or a pull request's preview), which og:url names the page on; IMAGE is
 * public/og.png's copy there named for its content (/assets/og-<hash>.png), so that a new image is
 * a new URL to every crawler that cached the old one.
 */
declare const __SHARE__: { origin: string; image: string };

export const SHARE_ORIGIN: string = __SHARE__.origin;
export const OG_IMAGE_URL: string = __SHARE__.image;
