import { createEffect, createSignal, onCleanup, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { HomeVariantProps } from "./pool-a";
import { SLOTS } from "./registry";

const TOTAL = SLOTS.length; // 24
const TABS = Array.from({ length: TOTAL + 1 }, (_, i) => i);

function readSlot(): number {
	if (typeof window === "undefined") return 0;
	const raw = new URLSearchParams(window.location.search).get("v");
	if (raw === null) return 1;
	const n = Number(raw);
	if (Number.isInteger(n) && n >= 0 && n <= TOTAL) return n;
	return 1;
}

function writeSlot(n: number) {
	if (typeof window === "undefined") return;
	try {
		const url = new URL(window.location.href);
		url.searchParams.set("v", String(n));
		window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
	} catch {
		// ignore history errors in restricted contexts
	}
}

export default function PreviewShell(props: HomeVariantProps & { baseline: () => JSX.Element }) {
	const [slot, setSlot] = createSignal<number>(readSlot());

	const pick = (n: number) => {
		const clamped = ((n % (TOTAL + 1)) + (TOTAL + 1)) % (TOTAL + 1);
		setSlot(clamped);
		writeSlot(clamped);
		if (typeof window !== "undefined") window.scrollTo({ top: 0 });
	};

	createEffect(slot, (n) => {
		writeSlot(n);
	});

	onSettled(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			const tag = (e.target as HTMLElement | null)?.tagName;
			if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
			if (e.key === "ArrowRight") {
				e.preventDefault();
				pick(slot() + 1);
			} else if (e.key === "ArrowLeft") {
				e.preventDefault();
				pick(slot() - 1);
			}
		};
		window.addEventListener("keydown", onKey);
		onCleanup(() => window.removeEventListener("keydown", onKey));
	});

	const renderActive = () => {
		const n = slot();
		if (n === 0) return props.baseline();
		const variant = SLOTS[n - 1];
		return variant ? variant.render({ data: props.data, timetable: props.timetable, drawers: props.drawers }) : props.baseline();
	};

	return (
		<>
			<div class="pv-bar" role="toolbar" aria-label="Landing page variants">
				{TABS.map((n) => (
					<button
						type="button"
						class="pv-tab"
						aria-pressed={slot() === n ? "true" : "false"}
						aria-label={n === 0 ? "Baseline" : `Variant ${n}`}
						onClick={() => pick(n)}
					>
						{n === 0 ? "0" : String(n)}
					</button>
				))}
			</div>
			<div class="pv-wrap">{renderActive()}</div>
		</>
	);
}
