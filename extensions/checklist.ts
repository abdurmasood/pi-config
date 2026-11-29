/**
 * Checklist
 *
 * Adds a `checklist` tool. Before a job with several steps the model lists
 * them; the list stays above the editor and each step is ticked when done.
 *
 * - shown under a grey "Plan · 2 of 5" label, next to the helpers when the window is wide
 * - quiet: ✓ done (dim, crossed out), ☐ the step being worked on (bright), later steps dim
 * - a finished list goes away with your next message
 * - /checklist clears it by hand
 *
 * The list is stored in the tool results (plus one custom entry per manual
 * clear), so /tree, resume and reload show the list of the branch you are on.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { setSection } from "./shared/above-editor.ts";

const NAME = "checklist";
/** pi cuts widgets off at 10 lines; stay under it and say how many steps are hidden. */
const MAX_LINES = 8;

export interface Step {
	text: string;
	done: boolean;
}

interface Details {
	steps: Step[];
}

/** Keep well-formed steps only (tool arguments arrive half-written while they stream). */
function clean(raw: unknown): Step[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((s) => typeof s?.text === "string" && s.text.trim())
		.map((s) => ({ text: s.text.trim().replace(/\s+/g, " "), done: s.done === true }));
}

const allDone = (steps: Step[]) => steps.length > 0 && steps.every((s) => s.done);

/** Widget lines: every step, or a window around the current one when the list is long. */
export function formatChecklist(
	steps: Step[],
	theme: Pick<Theme, "fg" | "strikethrough">,
	maxLines = MAX_LINES,
): string[] {
	const current = steps.findIndex((s) => !s.done);
	const line = (step: Step, i: number) => {
		if (step.done) return theme.fg("dim", `✓ ${theme.strikethrough(step.text)}`);
		if (i === current) return `${theme.fg("accent", "☐")} ${theme.fg("text", step.text)}`;
		return theme.fg("dim", `  ${step.text}`);
	};
	if (steps.length <= maxLines) return steps.map(line);

	const shown = maxLines - 1;
	const anchor = current < 0 ? steps.length : current;
	const start = Math.max(0, Math.min(anchor - 1, steps.length - shown));
	return [
		...steps.slice(start, start + shown).map((step, i) => line(step, start + i)),
		theme.fg("dim", `  … and ${steps.length - shown} more`),
	];
}

export default function (pi: ExtensionAPI) {
	let steps: Step[] = [];

	const show = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const theme = ctx.ui.theme;
		const done = steps.filter((s) => s.done).length;
		setSection(
			ctx.ui,
			"plan",
			steps.length ? { label: theme.fg("dim", `Plan · ${done} of ${steps.length}`), lines: formatChecklist(steps, theme) } : undefined,
		);
	};

	// Rebuild from the branch we are on: the last checklist call or manual clear wins.
	const restore = (ctx: ExtensionContext) => {
		steps = [];
		for (const entry of ctx.sessionManager.getBranch() as any[]) {
			const saved =
				entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === NAME
					? entry.message.details?.steps
					: entry.type === "custom" && entry.customType === NAME
						? entry.data?.steps
						: undefined;
			if (Array.isArray(saved)) steps = clean(saved);
		}
		if (allDone(steps)) steps = [];
		show(ctx);
	};
	pi.on("session_start", async (_event, ctx) => restore(ctx));
	pi.on("session_tree", async (_event, ctx) => restore(ctx));

	// A finished list stays up for the final reply, then goes with the next message.
	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user" || !allDone(steps)) return;
		steps = [];
		show(ctx);
	});

	pi.registerCommand(NAME, {
		description: "Clear the checklist above the editor",
		handler: async (_args, ctx) => {
			if (steps.length === 0) {
				ctx.ui.notify("No checklist to clear", "info");
				return;
			}
			steps = [];
			pi.appendEntry(NAME, { steps: [] });
			show(ctx);
			ctx.ui.notify("Checklist cleared", "info");
		},
	});

	pi.registerTool({
		name: NAME,
		label: "Checklist",
		description:
			"Show the user the steps of the current job as a checklist above the input box. " +
			"Send the whole list every time. An empty list removes it.",
		promptSnippet: "Show the steps of the current job as a checklist the user can follow",
		promptGuidelines: [
			`Use ${NAME} before a job with 3 or more steps: list 3 to 7 short steps in plain words.`,
			`Call ${NAME} again each time a step is finished, sending the whole list with that step marked done. Send an empty list if the job is dropped.`,
		],
		parameters: Type.Object({
			steps: Type.Array(
				Type.Object({
					text: Type.String({ description: "The step, a few plain words" }),
					done: Type.Optional(Type.Boolean({ description: "true once the step is finished" })),
				}),
				{ description: "Every step of the job, in order. Empty to remove the checklist." },
			),
		}),
		// The list is for the user to read; scripts have no use for it.
		exposure: "model-only",
		annotations: { readOnlyHint: true, openWorldHint: false },

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			steps = clean(params.steps);
			show(ctx);

			const done = steps.filter((s) => s.done).length;
			const next = steps.find((s) => !s.done);
			const text =
				steps.length === 0
					? "Checklist removed."
					: next
						? `Checklist shown: ${done} of ${steps.length} done. Next: ${next.text}`
						: `Checklist shown: all ${steps.length} steps done.`;
			const details: Details = { steps: steps.map((s) => ({ ...s })) };
			return { content: [{ type: "text" as const, text }], details };
		},

		renderCall(args, theme, context) {
			const list = clean(args?.steps);
			const done = list.filter((s) => s.done).length;
			const summary =
				list.length > 0
					? done === 0
						? `${list.length} steps`
						: `${done} of ${list.length} done`
					: context.argsComplete
						? "cleared"
						: "...";
			return new Text(theme.fg("toolTitle", theme.bold(`${NAME} `)) + theme.fg("muted", summary), 0, 0);
		},

		// The widget shows the list; the row only needs to report a failed call.
		renderResult(result, _options, theme, context) {
			if (!context.isError) return new Container();
			const first = result.content[0];
			return new Text(theme.fg("error", first?.type === "text" ? first.text : "Checklist failed"), 0, 0);
		},
	});
}
