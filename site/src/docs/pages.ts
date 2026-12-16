// The documentation pages written for agents alone. Read by the build (scripts/docs.ts), which
// fails on a name here that is no page's source. Plain TypeScript with no JSX.
//
// A page is named by where its words come from: its Markdown file in the repository.
//
// A page for agents alone: the site serves its Markdown and llms.txt lists it, but the site shows
// it nowhere: no HTML page, no line in the list of pages or in /docs/'s contents.
//
// The documentation does not say who wrote it: the blog does, post by post (src/blog/posts.ts).

/** Every source of a documentation page written for agents alone. */
export const FOR_AGENTS_ALONE: readonly string[] = [
	"site/content/docs/from-a-question-to-a-number.md",
	"site/content/docs/feedback.md",
];
