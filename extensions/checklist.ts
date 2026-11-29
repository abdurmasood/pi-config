/**
 * Checklist
 *
 * Adds a `checklist` tool. Before a job with several steps the model lists
 * them; the list stays above the editor and each step is ticked when done.
 *
 * - a title with a progress bar, then the steps on a thin rail
 * - ✓ done (crossed out), ▸ the step being worked on, ○ to do
 * - a finished list goes away with your next message
 * - /checklist clears it by hand
 *
 * The list is stored in the tool results (plus one custom entry per manual
 * clear), so /tree, resume and reload show the list of the branch you are on.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const NAME = "checklist";
/** pi cuts widgets off at 10 lines; stay under it (title included) and say how many steps are hidden. */
const MAX_LINES = 9;
const BAR_CELLS = 10;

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

/** Progress bar: one cell per step, or BAR_CELLS cells scaled for long lists. */
function progressBar(done: number, total: number, theme: Pick<Theme, "fg">): string {
	const cells = Math.min(total, BAR_CELLS);
	const filled = done === total ? cells : Math.floor((done / total) * cells);
	return theme.fg("success", "▰".repeat(filled)) + theme.fg("dim", "▱".repeat(cells - filled));
}

/** Widget lines: a title with progress, then every step, or a window around the current one. */
export function formatChecklist(
	steps: Step[],
	theme: Pick<Theme, "fg" | "bold" | "strikethrough">,
	maxLines = MAX_LINES,
): string[] {
	const current = steps.findIndex((s) => !s.done);
	const done = steps.filter((s) => s.done).length;
	const title = `${theme.bold(theme.fg("text", "Plan"))} ${progressBar(done, steps.length, theme)} ${theme.fg("muted", `${done}/${steps.length}`)}`;
	const rail = theme.fg("border", "│");
	const line = (step: Step, i: number) => {
		if (step.done) return `${rail} ${theme.fg("success", "✓")} ${theme.fg("dim", theme.strikethrough(step.text))}`;
		if (i === current) return `${theme.fg("accent", "┃")} ${theme.fg("accent", "▸")} ${theme.bold(theme.fg("text", step.text))}`;
		return `${rail} ${theme.fg("dim", "○")} ${theme.fg("muted", step.text)}`;
	};
	const room = maxLines - 1;
	if (steps.length <= room) return [title, ...steps.map(line)];

	const shown = room - 1;
	const anchor = current < 0 ? steps.length : current;
	const start = Math.max(0, Math.min(anchor - 1, steps.length - shown));
	return [
		title,
		...steps.slice(start, start + shown).map((step, i) => line(step, start + i)),
		`${rail} ${theme.fg("muted", `… and ${steps.length - shown} more`)}`,
	];
}

export default function (pi: ExtensionAPI) {
	let steps: Step[] = [];

	const show = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget(NAME, steps.length ? formatChecklist(steps, ctx.ui.theme) : undefined);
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
