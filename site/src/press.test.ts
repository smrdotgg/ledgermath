// src/press.ts: which presses change the page at once, and the click that follows one. The window
// is an EventTarget, each event a real Event with a mouse event's fields, and the router's own click
// handler a listener after ours, which acts on a click whose default no one has prevented.

import { afterEach, describe, expect, test } from "bun:test";
import { type Here, listenForPresses, pressedLink } from "./press";

const HERE: Here = { href: "https://ledgermath.com/docs/glossary", origin: "https://ledgermath.com", pathname: "/docs/glossary", search: "" };
/** The paths a route renders, as Router.match would say. */
const ROUTES = ["/", "/regions", "/docs/glossary", "/docs/methods", "/blog", "/blog/what-is-ledgermath"];
const routable = (pathname: string) => ROUTES.includes(pathname);

/** An <a> with ATTRIBUTES, and an element inside it (a <span>, say), where the press lands. */
function anchor(attributes: Record<string, string>, nodeName = "A") {
	const a = { nodeName, getAttribute: (name: string) => attributes[name] ?? null, hasAttribute: (name: string) => name in attributes };
	const inside = { nodeName: "SPAN", getAttribute: () => null, hasAttribute: () => false };
	return { a, path: [inside, a, { nodeName: "BODY" }, { nodeName: "HTML" }] };
}

type Fields = { button?: number; detail?: number; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; path?: readonly unknown[] };

/** A mouse event of TYPE, cancelable, with FIELDS. */
function mouse(type: string, fields: Fields = {}): Event {
	const event = new Event(type, { cancelable: true, bubbles: true });
	const all = { button: 0, detail: 1, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...fields };
	for (const [name, value] of Object.entries(all)) if (name !== "path") Object.defineProperty(event, name, { value });
	Object.defineProperty(event, "composedPath", { value: () => fields.path ?? [] });
	return event;
}

const press = (fields: Fields) => pressedLink(mouse("mousedown", fields) as never, HERE, routable);

describe("pressedLink: the presses that change the page at once", () => {
	test("the first button on a link to another page a route renders, from inside the link: its address, as the router would navigate", () => {
		expect(press({ path: anchor({ href: "/docs/methods" }).path })).toEqual({ to: "/docs/methods", replace: false, scroll: true });
		expect(press({ path: anchor({ href: "https://ledgermath.com/regions?napkin#numbers" }).path })).toEqual({ to: "/regions?napkin#numbers", replace: false, scroll: true });
		expect(press({ path: anchor({ href: "../blog/what-is-ledgermath" }).path })).toEqual({ to: "/blog/what-is-ledgermath", replace: false, scroll: true });
		// The router's own attributes, as its click handler reads them.
		expect(press({ path: anchor({ href: "/blog", replace: "", noscroll: "", state: '{"from":"press"}' }).path })).toEqual({ to: "/blog", replace: true, scroll: false, state: { from: "press" } });
		// An SVG <a> (lower-case nodeName), by href or xlink:href.
		expect(press({ path: anchor({ "xlink:href": "/regions" }, "a").path })).toEqual({ to: "/regions", replace: false, scroll: true });
	});

	test("not another button, nor with a modifier key, nor one already handled", () => {
		const { path } = anchor({ href: "/docs/methods" });
		for (const fields of [{ button: 1 }, { button: 2 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) expect(press({ ...fields, path })).toBeNull();
		const handled = mouse("mousedown", { path });
		handled.preventDefault();
		expect(pressedLink(handled as never, HERE, routable)).toBeNull();
	});

	test("not outside a link, nor on a link the router leaves to the browser: a target (_self, _blank), download, rel=external, another origin or scheme, no href", () => {
		expect(press({ path: [{ nodeName: "P", getAttribute: () => null, hasAttribute: () => false }] })).toBeNull();
		for (const attributes of <Record<string, string>[]>[
			{ href: "/docs/glossary.md", target: "_self" },
			{ href: "/third-party-notices.txt", target: "_self" },
			{ href: "/docs/methods", target: "_blank", rel: "noopener" },
			{ href: "/docs/methods", download: "" },
			{ href: "/docs/methods", rel: "external" },
			{ href: "https://github.com/smrdotgg/ledgermath", target: "_blank" },
			{ href: "https://api.ledgermath.com/v1/index.json" },
			{ href: "mailto:someone@example.com" },
			{ href: "/blog", state: "{not json" },
			{ name: "no-href" },
		]) {
			expect({ attributes, taken: press({ path: anchor(attributes).path }) }).toEqual({ attributes, taken: null });
		}
	});

	test("not a link to the page on screen, to a place on it or to it again, nor to an address no route renders: those are the click's", () => {
		for (const href of ["#run", "/docs/glossary#run", "/docs/glossary", "/nowhere", "/docs/glossary.md"]) expect({ href, taken: press({ path: anchor({ href }).path }) }).toEqual({ href, taken: null });
		// The same path with another query is another page.
		expect(press({ path: anchor({ href: "/docs/glossary?napkin" }).path })).toEqual({ to: "/docs/glossary?napkin", replace: false, scroll: true });
	});
});

describe("listenForPresses: the page changes at the press, and the click that follows does nothing more", () => {
	const stops: (() => void)[] = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});

	/** A window listened on, what the router's navigate was asked, and the clicks the router's handler acted on. */
	function setUp() {
		const window = new EventTarget();
		const navigated: { to: string; options: unknown }[] = [];
		stops.push(listenForPresses(window, { navigate: (to, options) => navigated.push({ to, options }), routable, here: () => HERE }));
		const routerClicks: Event[] = [];
		const beyond: Event[] = [];
		// The router's handler (on the document, so after the window's capturing listener) acts on a click whose default no one prevented.
		window.addEventListener("click", (event) => {
			beyond.push(event);
			if (!event.defaultPrevented) routerClicks.push(event);
		});
		return { window, navigated, routerClicks, beyond };
	}
	const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

	test("a press on a link navigates once, through the router, its default prevented; the click of the same gesture is prevented and stopped", () => {
		const { window, navigated, routerClicks, beyond } = setUp();
		const { path } = anchor({ href: "/docs/methods" });
		const down = mouse("mousedown", { path });
		window.dispatchEvent(down);
		expect(down.defaultPrevented).toBe(true);
		expect(navigated).toEqual([{ to: "/docs/methods", options: { resolve: false, replace: false, scroll: true } }]);
		window.dispatchEvent(mouse("mouseup", { path }));
		const click = mouse("click", { path });
		window.dispatchEvent(click);
		expect(click.defaultPrevented).toBe(true);
		expect(beyond).toEqual([]);
		expect(routerClicks).toEqual([]);
		expect(navigated).toHaveLength(1);
	});

	test("the keyboard's click (Enter on a link: no press, detail 0) is the router's, even right after a press", () => {
		const { window, navigated, routerClicks } = setUp();
		const { path } = anchor({ href: "/docs/methods" });
		const enter = mouse("click", { path, detail: 0 });
		window.dispatchEvent(enter);
		expect(enter.defaultPrevented).toBe(false);
		expect(routerClicks).toEqual([enter]);
		window.dispatchEvent(mouse("mousedown", { path }));
		const keyboard = mouse("click", { path, detail: 0 });
		window.dispatchEvent(keyboard);
		expect(keyboard.defaultPrevented).toBe(false);
		expect(navigated).toHaveLength(1);
	});

	test("the middle button, the right one, a modifier key, a target, a hash on the page: nothing at the press, and the click as it was", () => {
		const { window, navigated, routerClicks } = setUp();
		const cases: [Fields, Record<string, string>][] = [
			[{ button: 1 }, { href: "/docs/methods" }],
			[{ button: 2 }, { href: "/docs/methods" }],
			[{ metaKey: true }, { href: "/docs/methods" }],
			[{ ctrlKey: true }, { href: "/docs/methods" }],
			[{}, { href: "/docs/glossary.md", target: "_self" }],
			[{}, { href: "https://github.com/smrdotgg/ledgermath", target: "_blank", rel: "noopener" }],
			[{}, { href: "/docs/methods", download: "" }],
			[{}, { href: "#run", target: "_self" }],
			[{}, { href: "/docs/glossary#run" }],
		];
		for (const [fields, attributes] of cases) {
			const { path } = anchor(attributes);
			const down = mouse("mousedown", { ...fields, path });
			window.dispatchEvent(down);
			expect({ attributes, prevented: down.defaultPrevented }).toEqual({ attributes, prevented: false });
			const click = mouse("click", { ...fields, path });
			window.dispatchEvent(click);
			expect({ attributes, prevented: click.defaultPrevented }).toEqual({ attributes, prevented: false });
		}
		expect(navigated).toEqual([]);
		expect(routerClicks).toHaveLength(cases.length);
	});

	test("a press outside any link (selecting text) is left alone, and so is its click", () => {
		const { window, navigated, routerClicks } = setUp();
		const path = [{ nodeName: "P", getAttribute: () => null, hasAttribute: () => false }];
		const down = mouse("mousedown", { path });
		window.dispatchEvent(down);
		expect(down.defaultPrevented).toBe(false);
		window.dispatchEvent(mouse("click", { path }));
		expect(navigated).toEqual([]);
		expect(routerClicks).toHaveLength(1);
	});

	test("a press with no click after it (released outside the window) is forgotten after its release, and at the next press", async () => {
		const { window, navigated, routerClicks } = setUp();
		const { path } = anchor({ href: "/docs/methods" });
		window.dispatchEvent(mouse("mousedown", { path }));
		window.dispatchEvent(mouse("mouseup", { path }));
		await tick();
		window.dispatchEvent(mouse("click", { path }));
		expect(routerClicks).toHaveLength(1);
		// Pressed again on a link, then on text: the click after the second press is its own.
		window.dispatchEvent(mouse("mousedown", { path }));
		const text = [{ nodeName: "P", getAttribute: () => null, hasAttribute: () => false }];
		window.dispatchEvent(mouse("mousedown", { path: text }));
		window.dispatchEvent(mouse("click", { path: text }));
		expect(routerClicks).toHaveLength(2);
		expect(navigated).toHaveLength(2);
	});

	test("stopped, it listens no more", () => {
		const window = new EventTarget();
		const navigated: string[] = [];
		const stop = listenForPresses(window, { navigate: (to) => navigated.push(to), routable, here: () => HERE });
		stop();
		const down = mouse("mousedown", { path: anchor({ href: "/docs/methods" }).path });
		window.dispatchEvent(down);
		expect(down.defaultPrevented).toBe(false);
		expect(navigated).toEqual([]);
	});
});
