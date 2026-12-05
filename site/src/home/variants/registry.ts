import type { HomeVariant } from "./pool-a";
import { VARIANTS as A } from "./pool-a";
import { VARIANTS as B } from "./pool-b";
import { VARIANTS as C } from "./pool-c";
import { VARIANTS as D } from "./pool-d";

const BY_SLUG = new Map<string, HomeVariant>([...A, ...B, ...C, ...D].map((v) => [v.slug, v]));

export const SLOTS: readonly HomeVariant[] = Array.from({ length: 24 }, (_, i) => {
	const slug = `v${String(i + 1).padStart(2, "0")}`;
	const found = BY_SLUG.get(slug);
	if (!found) throw new Error(`missing variant ${slug}`);
	return found;
});
