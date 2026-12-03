// Around every documentation page (src/app.tsx's /docs layout, which stays while the reader goes
// from page to page): the site's header and footer, where the page is, the two controls, the page's
// body (its HTML, rendered from its Markdown at build time: a lazy() component, the route's
// child), and every other page by section. All of it reads with JavaScript off but "Copy page",
// which needs the application: it is shown only once the application has taken the page over
// (data-hydrated on <html>, src/app.tsx; site.css), so the page as the build wrote it, or left
// static when its script cannot be loaded, never offers a button that does nothing.
//
// Who wrote the page (its authorship, declared in ./pages.ts) is in its body, just below its title
// (scripts/docs.ts, render), the same words its Markdown ends with.
//
// The page's body comes first in the document and the list of pages after it, which on a wide
// screen stands beside it (site.css): the keyboard and a screen reader meet the page before the
// list, and a phone shows the page at once, the list below it. "Docs" in the breadcrumb leads to
// /docs/, which lists every page too.
//
// No element here carries an id: the body's headings do (their anchors), and none may clash.
import { useLocation, useRouteMatches } from "@solidjs/router";
import { createEffect, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import { DOC_PAGES } from "virtual:ledgermath-docs";
import { Footer, Header } from "../chrome";
import type { PageData } from "../data";
import { COPY_LABELS, COPY_SHOWN_FOR, COPY_STATES, type CopyState, DOCS_HOME, SECTIONS } from "./sections";

/**
 * Copies the Markdown at ADDRESS: fetched when asked, the one request the documentation makes after
 * its first load but a chunk's. Once SIGNAL is aborted (the reader has gone to another page, or the
 * documentation), its fetch is dropped and nothing is written: a slow copy of one page never
 * overwrites what the reader has copied since.
 */
async function copyMarkdown(address: string, signal: AbortSignal): Promise<void> {
	const text = async () => {
		const response = await fetch(address, { signal });
		if (!response.ok) throw new Error(`${address} answered ${response.status}`);
		const markdown = await response.text();
		signal.throwIfAborted();
		return markdown;
	};
	// A ClipboardItem may hold a promise, which keeps the click's permission to write while the
	// Markdown is fetched (Safari requires that); where it cannot, the text once it has come. Aborted,
	// the promise is rejected, and the ClipboardItem writes nothing.
	if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
		try {
			await navigator.clipboard.write([new ClipboardItem({ "text/plain": text().then((markdown) => new Blob([markdown], { type: "text/plain" })) })]);
			return;
		} catch {
			signal.throwIfAborted();
		}
	}
	const markdown = await text();
	signal.throwIfAborted();
	await navigator.clipboard.writeText(markdown);
}

/** What a screen reader is told the copy came to. */
const COPY_SAID: Readonly<Partial<Record<CopyState, string>>> = { copied: "Copied the page's Markdown.", failed: "Could not copy: View as Markdown shows it." };

export default function DocsShell(props: { data: PageData; children?: JSX.Element }) {
	const links = props.data.links;
	const location = useLocation();
	const matches = useRouteMatches();
	const meta = () => {
		const address = matches().at(-1)?.route.info?.page?.path as string | undefined;
		return DOC_PAGES.find((page) => page.address === address) ?? DOC_PAGES[0]!;
	};
	const section = () => SECTIONS.find((s) => s.id === meta().section)!;
	// "Copy page" can be clicked only while it is offered: clicked, it says "Copying", then what the
	// copy came to for COPY_SHOWN_FOR, then offers itself again. Going to another page (the shell
	// stays) or leaving the documentation drops a copy under way (its fetch aborted, so that it writes
	// nothing to the clipboard) and its timer, so that neither says anything on the next page.
	const [state, setState] = createSignal<CopyState>("offered");
	// The state as last set, which a click reads: a signal's write may not be applied yet.
	let now: CopyState = "offered";
	// The current copy: what an earlier one came to, or its timer, says nothing.
	let run = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	// The current copy's fetch and writing, aborted when it is dropped.
	let under: AbortController | undefined;
	const to = (next: CopyState) => {
		now = next;
		setState(next);
	};
	const drop = () => {
		run++;
		under?.abort();
		under = undefined;
		clearTimeout(timer);
		timer = undefined;
	};
	createEffect(
		() => location.pathname,
		() => {
			drop();
			to("offered");
		},
		{ defer: true },
	);
	onCleanup(drop);
	const copy = () => {
		if (now !== "offered") return;
		const mine = ++run;
		// Said at the click, before the Markdown has been fetched: the click is answered at once.
		to("copying");
		const came = (outcome: CopyState) => {
			if (mine !== run) return;
			to(outcome);
			timer = setTimeout(() => mine === run && to("offered"), COPY_SHOWN_FOR);
		};
		under = new AbortController();
		copyMarkdown(meta().markdown, under.signal).then(
			() => came("copied"),
			() => came("failed"),
		);
	};

	return (
		<>
			<Header links={links} />

			<div class="wrap docs">
				<main class="doc">
					<div class="doc-top">
						<nav class="crumbs" aria-label="Breadcrumb">
							<a href={DOCS_HOME}>Docs</a>
							<span>{section().title}</span>
						</nav>
						<p class="doc-actions">
							<a href={meta().markdown} target="_self">
								View as Markdown
							</a>
							{/* aria-disabled, not disabled, outside its first state, so that the button keeps the keyboard's focus.
							    Every state's words are in it, stacked in one place, and only the state's are seen (site.css): it is as
							    wide as the widest, and nothing moves when they change. */}
							<button type="button" class="copy" onClick={copy} aria-disabled={state() === "offered" ? undefined : "true"}>
								{COPY_STATES.map((each) => (
									<span class={{ "copy-label": true, on: each === state() }}>{COPY_LABELS[each]}</span>
								))}
							</button>
							{/* What the copy came to, for a screen reader alone: a status, read out when it changes; not an aria-live of its own beside Layout's (src/app.tsx). */}
							<span class="said" role="status">
								{COPY_SAID[state()] ?? ""}
							</span>
						</p>
					</div>
					{props.children}
				</main>

				<nav class="pages" aria-label="Documentation">
					{SECTIONS.map((s) => (
						<div class="pages-section">
							<p class="pages-title">{s.title}</p>
							<ul>
								{DOC_PAGES.filter((page) => page.section === s.id).map((page) => (
									<li>
										<a href={page.address}>{page.title}</a>
									</li>
								))}
							</ul>
						</div>
					))}
				</nav>
			</div>

			<Footer links={links} />
		</>
	);
}
