// The browser's entry (scripts/build.ts writes it as the page's one <script type="module">, which
// runs once the HTML is parsed): Solid takes over the page the build rendered, without rendering
// it again (the body is the application's island; Document.tsx), and from then on Solid Router
// does the navigation (src/app.tsx).
//
// It takes over only once the reader has seen the page: after the browser reports the page's
// first contentful paint (painted() says what it waits for where the browser cannot report it).
// Hydration takes the main thread for its whole length (tens of milliseconds on a phone), so
// started any earlier it would put off the first frame the reader sees (ADR-0036).
// Until it has run, a link is an ordinary link. The marks "hydrate" and "hydrated" say when it
// started and ended (scripts/check-browser.ts and measure-navigation.ts read them); the second is
// set by the application once its first render has settled (src/app.tsx). On a documentation
// page that is after the page's body has loaded: the page's own chunk (its lazy() body, which the
// page's <head> has already asked for, modulepreload) is loaded first, and only then does
// hydrate() take the page over. If that chunk cannot be loaded (a deploy since the HTML was
// served replaced it, or the network is down), the application does not take the page over at
// all: the page stays the complete static page it is, every link an ordinary link (the mark
// "static" says so), rather than a page that looks whole and whose links the router holds; and
// "Copy page", which only the application can work, is never shown (site.css).
//
// Once the page has loaded and the browser is idle, it fetches the faces the page has not used
// (warmFonts).
import { hydrate } from "@solidjs/web";
import { App, landingBodyLoaded } from "./app";

/**
 * Resolves once the body is shown: when the inline script in <head> (Document.tsx) has taken away
 * its class "font-loading", or when the rule that hides the body has ended the hiding by itself
 * (its animation's end, site.css); at once if the body is already visible, whatever the class says
 * (the animation may have ended before this script ran), or if the class was never set (a browser
 * without document.fonts).
 */
function shown(): Promise<void> {
	return new Promise((resolve) => {
		const root = document.documentElement;
		if (!root.classList.contains("font-loading") || getComputedStyle(document.body).visibility === "visible") return resolve();
		const done = () => {
			observer.disconnect();
			resolve();
		};
		const observer = new MutationObserver(() => {
			if (!root.classList.contains("font-loading")) done();
		});
		observer.observe(root, { attributes: true, attributeFilter: ["class"] });
		document.body.addEventListener("animationend", (event) => event.animationName === "font-hold-end" && done());
	});
}

/**
 * Resolves once the page has had its first contentful paint. In a browser without Paint Timing
 * (or without PerformanceObserver at all), once the body is shown (shown()) and then a callback of
 * the frame after the next (an animation frame asked for inside one) has run, which it does only
 * once the next has been painted. In the arrangement the build writes, the script shows the body
 * when its text can be drawn, in its font or in a fallback; when the animation shows it instead,
 * the text waits for its font as the browser decides, and the frame painted may have none.
 */
function painted(): Promise<void> {
	return new Promise((resolve) => {
		if (performance.getEntriesByName("first-contentful-paint").length > 0) return resolve();
		if (typeof PerformanceObserver === "undefined" || !PerformanceObserver.supportedEntryTypes?.includes("paint")) {
			return void shown().then(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
		}
		const observer = new PerformanceObserver((list) => {
			if (list.getEntriesByName("first-contentful-paint").length === 0) return;
			observer.disconnect();
			resolve();
		});
		observer.observe({ type: "paint", buffered: true });
	});
}

/**
 * Fetches every face site.css declares that the page has not fetched (Geist Serif on a page set in
 * Geist Mono, the other colour scheme's pixel face), so that a page reached in place that uses one
 * (a blog post a person wrote), or a change of colour scheme, finds it there instead of drawing its
 * text a moment later. Only after the load event, so that the tab's loading indicator, which stops
 * at it, never starts again for them, and the page's own first load waits for none of them; and only
 * once the browser is idle (as the router's eagerPreload loads chunks ahead: requestIdleCallback,
 * within 5 s whatever happens, since headless Chromium may give no idle period), after hydration.
 * A reader who asks to save data, or is on a 2g connection, is spared, as eagerPreload spares them.
 * A face that fails to load is left as it is: the page that uses it will ask again.
 */
function warmFonts(): void {
	const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
	if (!document.fonts || (connection && (connection.saveData || /2g/.test(connection.effectiveType ?? "")))) return;
	const warm = () =>
		document.fonts.forEach((face) => {
			if (face.status === "unloaded") face.load().catch(() => {});
		});
	const idle = () => (typeof requestIdleCallback === "function" ? requestIdleCallback(warm, { timeout: 5000 }) : setTimeout(warm, 1000));
	if (document.readyState === "complete") idle();
	else window.addEventListener("load", idle, { once: true });
}

painted()
	.then(landingBodyLoaded)
	.then((loaded) => {
		if (!loaded) {
			performance.mark("static");
			console.warn("This page's script could not be loaded: it stays as it is, and its links load each page whole.");
			return;
		}
		performance.mark("hydrate");
		hydrate(() => <App />, document.body);
	})
	.finally(warmFonts);
