// Around the blog (src/app.tsx's /blog layout, which stays while the reader goes from the index to a
// post and back): the site's header and footer and, on a post, where it is ("Blog" and its day) and
// "View as Markdown", above the post's body (its HTML, rendered from its Markdown at build time: a
// lazy() component, the route's child). On the index the child is the list of posts (./Index.tsx).
//
// Who wrote a post is in its body, just below its title (scripts/docs.ts, render), the same words its
// Markdown ends with; its typeface follows from it (data-face on the article, ./posts.ts).
//
// Everything here reads with JavaScript off. No element here carries an id: the body's headings do.
import { useRouteMatches } from "@solidjs/router";
import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { BLOG_POSTS } from "virtual:ledgermath-docs";
import { Footer, Header } from "../chrome";
import type { PageData } from "../data";
import { BLOG_HOME, postDate } from "./posts";

export default function BlogShell(props: { data: PageData; children?: JSX.Element }) {
	const matches = useRouteMatches();
	const post = () => {
		const address = matches().at(-1)?.route.info?.page?.path as string | undefined;
		return BLOG_POSTS.find((each) => each.address === address);
	};
	return (
		<>
			<Header links={props.data.links} />
			<div class="wrap blog">
				<main class="post">
					<Show when={post()}>
						{(p) => (
							<div class="doc-top">
								<nav class="crumbs" aria-label="Breadcrumb">
									<a href={BLOG_HOME}>Blog</a>
									<span>
										<time datetime={p().date}>{postDate(p().date)}</time>
									</span>
								</nav>
								<p class="doc-actions">
									<a href={p().markdown} target="_self">
										View as Markdown
									</a>
								</p>
							</div>
						)}
					</Show>
					{props.children}
				</main>
			</div>
			<Footer links={props.data.links} />
		</>
	);
}
