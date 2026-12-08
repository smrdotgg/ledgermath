import { Hydration, NoHydration } from "solid-js";
import { HydrationScript, type JSX } from "@solidjs/web";
import geistMono from "./fonts/GeistMono-Variable.woff2";
import circle from "./fonts/GeistPixel-Circle.woff2";
import square from "./fonts/GeistPixel-Square.woff2";
import geistSerif from "./fonts/GeistSerif-Regular.woff2";
import { OG_IMAGE_ALT, OG_IMAGE_HEIGHT, OG_IMAGE_WIDTH } from "./pages.text";
import { ICONS } from "./seo";
import { OG_IMAGE_URL } from "./share";
import "./site.css";

// The light scheme sets its pixel face in Geist Pixel Square and the dark one in Geist Pixel Circle
// (--pixel in site.css), while the body uses Geist Mono (--mono). Each pixel preload carries its
// scheme as its media, so a browser fetches only the one its scheme uses. A page set in Geist Serif
// (--serif: a blog post a person wrote, and the blog's index) preloads it too, so that a first load
// of it draws its text in its face from the first frame; every other page fetches it, and the other
// scheme's pixel face, once it has loaded and the browser is idle (src/entry-client.tsx, warmFonts),
// so that a later page in Geist Serif, or a change of scheme, finds its face already there.
const LIGHT = "(prefers-color-scheme: light)";

// As on smr.gg: the browser hides text until its font is ready (font-display: block), but the dot
// art and bars are not text and would show first. So the whole page is hidden (the class
// font-loading on <html>, site.css) from before the body is read, and shown with one class change,
// so that text and dots appear in the same frame. Without JavaScript nothing is hidden, and the
// browser's own wait applies.
//
// The guarantee is not the script's: the rule that hides the body (site.css) ends the hiding by
// itself, 3.5 s after it first applies, with an animation, whatever the script sees or misses.
//
// The script runs before the stylesheet's <link> (the build writes one for each CSS file at the
// end of <head>), when no @font-face is known yet: asked then, document.fonts would say there is
// nothing to wait for. So it hides the page at once and acts on the load and error events of any
// <link rel="stylesheet">, caught on the way down to it, without asking whose it is. Until the
// stylesheets have loaded nothing is drawn anyway: the browser waits for them.
// - At the first such event, the bound starts: the class goes HOLD_MS later whatever has happened.
//   Another stylesheet (a browser extension's) that loads or fails first only starts it a little
//   early. If the site's own stylesheet fails, the rule that hides the body never comes, the body
//   is visible, and the bound takes the class away for the application's sake.
// - At the first event after which --pixel (on <html>) names a face, the script waits for that
//   face, and for --mono's, and, on a page set in Geist Serif (data-serif on <html>: a blog post a
//   person wrote, and the blog's index, which shows it), for --serif's too. When the wait settles it reads --pixel again: if it names another face (the reader
//   changed colour scheme meanwhile), it waits for that one; if the face it waited for was not
//   known at all (a stylesheet named the family and a later one brings its @font-face), the next
//   stylesheet event starts the wait again; else, loaded or failed, the page is shown.
// Showing the page takes the class away first, so that nothing that throws afterwards can leave
// the page hidden. If the face is not ready then (it failed, or the bound came first), the class
// font-fallback is set in the same task, under which --pixel names the reader's own monospace font,
// so that the text is drawn in the frame that shows the page; when the face comes later, the class
// goes and the text changes to it. The script's bound comes before the animation's, so that in the
// arrangement the build writes the text is drawn when the page is shown.
//
// What is not handled: around a change of colour scheme during the hold the page may wait for the
// old face to settle, or the bound, before it is shown; a change once the page is shown in its face
// is left to the browser, which hides the text in the new face for its own block period, as on any
// change of scheme; while the class font-fallback is set the text stays in the fallback font, and
// the class goes when the face it was set for comes, so that after a change of scheme meanwhile
// the browser then hides the text in the new face for its own block period.
//
// The font coming from the browser's cache, as on a repeat visit, is ready a few milliseconds after
// the stylesheet, with no request added (the face is the stylesheet's own, which the preload has
// fetched). 3 s is the block period CSS Fonts 4 recommends for font-display: block. Its block
// period starts when the browser first tries to use the face ("the font display timeline"); the
// script does not rely on when that is.
const HOLD_MS = 3000;
const HOLD_UNTIL_FONT = `(()=>{const d=document,r=d.documentElement,c=r.classList;if(!d.fonts)return;let bound=0,waiting=0;const faces=()=>{const s=getComputedStyle(r);return[s.getPropertyValue("--pixel"),s.getPropertyValue("--mono"),r.hasAttribute("data-serif")?s.getPropertyValue("--serif"):""].filter(Boolean)},ready=(fs)=>fs.every((f)=>d.fonts.check("1em "+f)),load=(fs)=>Promise.all(fs.map((f)=>d.fonts.load("1em "+f))),show=()=>{if(!c.contains("font-loading"))return;c.remove("font-loading");clearTimeout(bound);const fs=faces();if(fs.length&&!ready(fs)){c.add("font-fallback");load(fs).then((ls)=>{if(ls.every((l)=>l.length>0&&l.every((x)=>x.status==="loaded")))c.remove("font-fallback")},()=>{})}},wait=()=>{const fs=faces(),key=fs.join(","),settled=(ls)=>(faces().join(",")!==key?wait():ls&&ls.some((l)=>l.length===0)?(waiting=0):show());load(fs).then(settled,()=>settled())},go=(v)=>{if(!/stylesheet/i.test(v.target.rel))return;bound=bound||setTimeout(show,${HOLD_MS});if(!waiting&&faces().length){waiting=1;wait()}};c.add("font-loading");d.addEventListener("load",go,true);d.addEventListener("error",go,true)})()`;

// A page's feature flags (pages.text.ts): for each that the address names as a parameter, as in
// /?napkin, set data-<flag> on <html>, before the body is read, so that site.css shows the part
// the flag hides from the first frame on. Without JavaScript the part stays hidden. After a page
// change inside the application, src/app.tsx sets them by the same rule.
const setFlags = (flags: readonly string[]) =>
	flags.length === 0 ? "" : `for(const f of ${JSON.stringify(flags)})if(new URLSearchParams(location.search).has(f))document.documentElement.dataset[f]="";`;

// The Run inspector's page (src/runs/Page.tsx), which the host also serves at every Run's address:
// there, data-run on <html> before the body is read, so that site.css shows "Loading the Run…" in
// place of the lookup from the first frame on, until the application has taken the page over.
// /runs/index.html, the page's own file, is the lookup's address too, not a Run's.
const RUN_ADDRESS = `if(/^\\/runs\\/(?!index\\.html\\/?$)[^/]+\\/?$/.test(location.pathname))document.documentElement.dataset.run="";`;

// The whole <html> document around a page (design v9's). It is the build's, the same on every page
// but for the flags: Solid renders it once into the page's HTML and the browser never hydrates it
// (<NoHydration>). The body's content is the application (src/app.tsx), which the browser
// hydrates (<Hydration>, src/entry-client.tsx); it puts the page's <title> and description in
// <head> (useHead). The build adds the stylesheet and the application's script to <head>. The
// icons are the site's (src/seo.ts, ICONS); STRUCTURED_DATA, when given (the home page's, from
// src/entry-server.tsx), is JSON-LD, already escaped for a script (src/seo.ts, jsonLd).
export default function Document(props: { flags?: readonly string[]; runAddress?: boolean; serif?: boolean; children?: JSX.Element }) {
	return (
		<NoHydration>
			<html lang="en" data-serif={props.serif ? "" : undefined}>
				<head>
					<meta charset="utf-8" />
					<meta name="viewport" content="width=device-width, initial-scale=1" />
					<meta name="color-scheme" content="dark light" />
					<meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)" />
					<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
					<meta property="og:type" content="website" />
					<meta property="og:site_name" content="LedgerMath" />
					<meta property="og:locale" content="en_US" />
					<meta property="og:image" content={OG_IMAGE_URL} />
					<meta property="og:image:secure_url" content={OG_IMAGE_URL} />
					<meta property="og:image:type" content="image/png" />
					<meta property="og:image:width" content={OG_IMAGE_WIDTH} />
					<meta property="og:image:height" content={OG_IMAGE_HEIGHT} />
					<meta property="og:image:alt" content={OG_IMAGE_ALT} />
					<meta name="twitter:card" content="summary_large_image" />
					<meta name="twitter:image" content={OG_IMAGE_URL} />
					<meta name="twitter:image:alt" content={OG_IMAGE_ALT} />
					{ICONS.map((icon) => (
						<link rel={icon.rel} href={icon.href} type={icon.type} sizes={icon.sizes} />
					))}
					<link rel="preload" href={geistMono} as="font" type="font/woff2" crossorigin="anonymous" />
					<link rel="preload" href={circle} as="font" type="font/woff2" crossorigin="anonymous" media={`not all and ${LIGHT}`} />
					<link rel="preload" href={square} as="font" type="font/woff2" crossorigin="anonymous" media={LIGHT} />
					{props.serif ? <link rel="preload" href={geistSerif} as="font" type="font/woff2" crossorigin="anonymous" /> : null}
					<script innerHTML={setFlags(props.flags ?? []) + (props.runAddress ? RUN_ADDRESS : "") + HOLD_UNTIL_FONT} />
					<HydrationScript />
				</head>
				<body>
					<Hydration>{props.children}</Hydration>
				</body>
			</html>
		</NoHydration>
	);
}
