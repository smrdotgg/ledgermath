// The showdowns' index (/compare): one card per showdown (src/data/compare.ts), each with its
// headline figures, said as the showdown's own table says them (./said.ts), its state (how many of
// its figures are live, and what the others wait for), and links to its page and to the operation
// page of every benchmark it shows. Everything is rendered into the page by the build (its route's
// chunk, scripts/build.ts); nothing is fetched.
import { For, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import type { PageData } from "../data";
import { comparePath, type ShowdownCard } from "../data/compare";
import { opPath } from "../data/ops";
import { isFig } from "../op/said";
import { entryCells, statusWords } from "./said";

export default function CompareIndex(props: { data: PageData; cards: readonly ShowdownCard[] }) {
	const data = props.data;
	return (
		<>
			<Header links={data.links} />
			<main class="wrap op-page cmp-page">
				<h1>Compare</h1>
				<p class="op-sub">Showdowns: a few Series side by side, each answering one question, every figure as the data give it · AWS {data.region}</p>
				<ul class="cmp-cards">
					<For each={props.cards}>
						{(card) => {
							const words = statusWords(card.status);
							return (
								<li class="cmp-card">
									<div class="cmp-card-head">
										<h2>
											<a href={comparePath(card.slug)}>{card.title}</a>
										</h2>
										<span class={`cmp-badge ${words.badge}`}>{words.badge}</span>
									</div>
									<p class="cmp-lede">{card.lede}</p>
									<dl class="cmp-heads">
										<For each={card.headlines}>
											{(h) => {
												const cell = entryCells(h.op, h.row, h.entry).cells[h.column];
												return (
													<div class="cmp-head-fig">
														<dt>
															<span>{h.label}</span>
															<span class="muted">{h.section}</span>
														</dt>
														<dd>
															<Show
																when={isFig(cell) ? cell : null}
																fallback={
																	<span class="dash" title={`No figure: ${isFig(cell) ? "" : cell.why}.`}>
																		—
																	</span>
																}
															>
																{(f) => (
																	<span title={f().title}>
																		{f().short} <span class="u">{f().unit}</span>
																	</span>
																)}
															</Show>
														</dd>
													</div>
												);
											}}
										</For>
									</dl>
									<p class="cmp-status muted">{words.line}</p>
									<Show when={words.notes.length > 0}>
										<ul class="cmp-notes">
											<For each={words.notes}>{(n) => <li>{n}</li>}</For>
										</ul>
									</Show>
									<p class="cmp-ops">
										<span class="muted">Operations</span>
										<For each={card.benchmarks}>{(b) => (b.linked ? <a href={opPath(b.benchmark)}>{b.benchmark}</a> : <span>{b.benchmark}</span>)}</For>
									</p>
									<a class="cmp-open" href={comparePath(card.slug)}>
										Open the showdown →
									</a>
								</li>
							);
						}}
					</For>
				</ul>
			</main>
			<Footer links={data.links} />
		</>
	);
}
