// The showdowns' index (/compare): one card per showdown (src/data/compare.ts), each with its
// title and headline figures, said as the showdown's own table says them (./said.ts). Everything is
// rendered into the page by the build (its route's chunk, scripts/build.ts); nothing is fetched.
import { For, Show } from "solid-js";
import { Footer, Header } from "../chrome";
import type { PageData } from "../data";
import { WindowSwitch } from "../windows";
import { comparePath, type ShowdownCard } from "../data/compare";
import { isFig } from "../op/said";
import { entryCells } from "./said";

export default function CompareIndex(props: { data: PageData; cards: readonly ShowdownCard[] }) {
	const data = props.data;
	return (
		<>
			<Header links={data.links} />
			<main class="wrap op-page cmp-page">
				<h1>Compare</h1>
				<p class="op-sub">AWS {data.region}</p>
				<WindowSwitch info={data.windows} />
				<ul class="cmp-cards">
					<For each={props.cards}>
						{(card) => (
							<li class="cmp-card">
								<div class="cmp-card-head">
									<h2>
										<a class="cmp-open" href={comparePath(card.slug)}>
											{card.title}
										</a>
									</h2>
									<span class="cmp-arrow" aria-hidden="true">
										→
									</span>
								</div>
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
							</li>
						)}
					</For>
				</ul>
			</main>
			<Footer links={data.links} />
		</>
	);
}
