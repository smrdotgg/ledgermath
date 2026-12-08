// The blog's index (/blog), inside its layout (./Shell.tsx): every post, newest first, each its day,
// its title (a link to the post, the whole entry its target), who wrote it, and its first paragraph,
// set in the post's own typeface (./posts.ts, AUTHORSHIP_FACE). What it shows is the posts' meta,
// which the application holds (virtual:ledgermath-docs); nothing is fetched.
import { For } from "solid-js";
import { BLOG_POSTS } from "virtual:ledgermath-docs";
import { AUTHORSHIP, AUTHORSHIP_FACE, postDate } from "./posts";

export default function BlogIndex() {
	return (
		<div class="blog-index">
			<h1>Blog</h1>
			<ol class="post-list">
				<For each={BLOG_POSTS}>
					{(post) => (
						<li class="post-card" data-face={AUTHORSHIP_FACE[post.authorship]} data-authorship={post.authorship}>
							<p class="post-date">
								<time datetime={post.date}>{postDate(post.date)}</time>
							</p>
							<h2 class="post-name">
								<a class="post-open" href={post.address}>
									{post.title}
								</a>
							</h2>
							<p class="doc-authorship">{AUTHORSHIP[post.authorship]}</p>
							<p class="post-summary">{post.description}</p>
						</li>
					)}
				</For>
			</ol>
		</div>
	);
}
