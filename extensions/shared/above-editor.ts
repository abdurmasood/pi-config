/**
 * One block above the editor shared by the plan (checklist) and the helpers (subagents).
 *
 * Pi stacks widgets on top of each other, so to show them side by side one widget
 * has to draw both. Each extension sets its own section here; whichever updates
 * last redraws the block with both sections.
 *
 * - wide window: plan on the left, helpers on the right, each under a grey label
 * - narrow window, or a long plan: stacked, with a blank line between
 *
 * Not an extension itself: pi only loads extensions/*.ts and extensions/<dir>/index.ts.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface Section {
	/** Already styled, e.g. a dim "Plan · 3 of 5". */
	label: string;
	lines: string[];
}

export type SectionKey = "plan" | "helpers";

interface WidgetUI {
	setWidget(key: string, content: any): void;
}

const WIDGET = "plan-and-helpers";
const GAP = 4;
/** Below this the plan column gets too narrow to read, so stack instead. */
const MIN_LEFT = 28;

// Shared through globalThis: each extension may get its own copy of this module.
const store: Partial<Record<SectionKey, Section>> = ((globalThis as any)[Symbol.for("pi-config.above-editor")] ??= {});

const widest = (lines: string[]) => Math.max(0, ...lines.map((l) => visibleWidth(l)));
const fit = (line: string, width: number) => truncateToWidth(line, Math.max(0, width), "…");
const pad = (line: string, width: number) => line + " ".repeat(Math.max(0, width - visibleWidth(line)));

/** The block's lines for a given width. Pure, so tests can call it directly. */
export function layout(plan: Section | undefined, helpers: Section | undefined, width: number): string[] {
	const room = Math.max(1, width - 1); // one space of left padding, like pi's own widgets
	const block = (s: Section) => [s.label, ...s.lines];
	let lines: string[];
	if (plan && helpers) {
		const left = block(plan);
		const right = block(helpers);
		// Helpers are short and never cut; the plan gives way, or the block stacks.
		const rightWidth = widest(right);
		const space = room - GAP - rightWidth;
		const leftWidth = Math.min(widest(left), space);
		if (rightWidth > 0 && space >= Math.min(MIN_LEFT, widest(left))) {
			const rows = Math.max(left.length, right.length);
			lines = Array.from({ length: rows }, (_, i) => {
				const l = pad(fit(left[i] ?? "", leftWidth), leftWidth);
				const r = right[i] === undefined ? "" : " ".repeat(GAP) + fit(right[i], rightWidth);
				return (l + r).trimEnd();
			});
		} else {
			lines = [...left, "", ...right];
		}
	} else {
		const only = plan ?? helpers;
		lines = only ? block(only) : [];
	}
	return lines.map((l) => (l ? ` ${fit(l, room)}` : ""));
}

/** Set or clear one section and redraw the shared block. */
export function setSection(ui: WidgetUI, key: SectionKey, section: Section | undefined) {
	if (section) store[key] = section;
	else delete store[key];
	if (!store.plan && !store.helpers) {
		ui.setWidget(WIDGET, undefined);
		return;
	}
	const plan = store.plan;
	const helpers = store.helpers;
	ui.setWidget(WIDGET, () => ({
		render: (width: number) => layout(plan, helpers, width),
		invalidate() {},
	}));
}
