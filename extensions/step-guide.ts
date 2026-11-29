/**
 * Step Guide ("one step at a time")
 *
 * Adds a `step_guide` tool. When you have to do several things yourself, the
 * model hands them over as a list and you see one step at a time:
 * - enter says "done" and shows the next step
 * - "I'm stuck" hands the step back to the model for help
 * - "Go back a step" returns to the one before
 * - escape closes the guide
 *
 * The whole walk is one tool call, so nothing is sent to the model between
 * steps. It uses ask-user's menu: Enter is ignored for a moment after a step
 * appears and while the key is held down, so a slip never skips a step.
 * Outside the TUI (RPC mode) it falls back to pi's plain select dialog.
 */

import type { ExtensionAPI, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createMenu } from "./ask-user.ts";

const TOOL = "step_guide";

/** How a walk ended. `at` is the step the user was on, counted from 0. */
export type Outcome = { kind: "finished" } | { kind: "stuck" | "stopped"; at: number };

interface Details {
	title: string;
	steps: string[];
	outcome: "finished" | "stuck" | "stopped" | "failed";
	/** Steps done, which is also the step the user was on (counted from 0). */
	at: number;
}

type Choice = "next" | "stuck" | "back";

/** The choices under a step. "Done" comes first, so Enter moves on. */
function choicesFor(index: number, total: number): { id: Choice; label: string }[] {
	return [
		{ id: "next", label: index === total - 1 ? "Done, that was the last step" : "Done, next step" },
		{ id: "stuck", label: "I'm stuck" },
		...(index > 0 ? [{ id: "back" as const, label: "Go back a step" }] : []),
	];
}

const headingFor = (title: string, index: number, total: number) => `${title ? `${title} · ` : ""}Step ${index + 1} of ${total}`;

/** Where "Done", "I'm stuck" or "Go back" leads from step `index`: another step, or the end of the walk. */
function follow(choice: Choice, index: number, total: number): number | Outcome {
	if (choice === "stuck") return { kind: "stuck", at: index };
	if (choice === "back") return index - 1;
	return index === total - 1 ? { kind: "finished" } : index + 1;
}

/**
 * One screen for the whole walk: it swaps the step it shows and reports once, at the end.
 * `stop()` ends it from outside, as closing it would.
 */
export function createGuide(
	title: string,
	steps: string[],
	start: number,
	theme: Pick<Theme, "fg" | "bold">,
	keybindings: Pick<KeybindingsManager, "matches">,
	requestRender: () => void,
	finish: (outcome: Outcome) => void,
	now?: () => number,
): Component & { stop(): void } {
	let menu: Component;
	let current = start;
	const open = (index: number) => {
		current = index;
		const choices = choicesFor(index, steps.length);
		menu = createMenu(
			steps[index],
			choices,
			theme,
			keybindings,
			requestRender,
			(picked) => {
				if (picked === undefined) return finish({ kind: "stopped", at: index });
				const next = follow(choices[picked].id, index, steps.length);
				if (typeof next !== "number") return finish(next);
				open(next);
				requestRender();
			},
			{ heading: headingFor(title, index, steps.length), other: false, escape: "close", now },
		);
	};
	open(start);
	return {
		render: (width: number) => menu.render(width),
		handleInput: (data: string) => menu.handleInput?.(data),
		invalidate: () => menu.invalidate(),
		stop: () => finish({ kind: "stopped", at: current }),
	};
}

/** Walk the user through the steps and report how it ended. */
async function walk(ctx: ExtensionContext, title: string, steps: string[], start: number, signal?: AbortSignal): Promise<Outcome> {
	if (ctx.mode === "tui") {
		return ctx.ui.custom<Outcome>(
			(tui, theme, keybindings, done) => {
				const guide = createGuide(title, steps, start, theme, keybindings, () => tui.requestRender(), (outcome) => {
					signal?.removeEventListener("abort", onAbort);
					done(outcome);
				});
				const onAbort = () => guide.stop();
				signal?.addEventListener("abort", onAbort, { once: true });
				return guide;
			},
			{ blocked: { kind: "question", message: headingFor(title, start, steps.length) } },
		);
	}
	// No custom screens here: one plain dialog per step.
	let index = start;
	while (!signal?.aborted) {
		const choices = choicesFor(index, steps.length);
		const label = await ctx.ui.select(`${headingFor(title, index, steps.length)}\n\n${steps[index]}`, choices.map((c) => c.label), { signal });
		const choice = choices.find((c) => c.label === label);
		if (!choice) break;
		const next = follow(choice.id, index, steps.length);
		if (typeof next !== "number") return next;
		index = next;
	}
	return { kind: "stopped", at: index };
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: TOOL,
		label: "Step guide",
		description:
			"Walk the user through steps they have to do themselves. It shows one step at a time and waits until they " +
			"say it is done, they are stuck, or they close it. Returns how far they got.",
		promptSnippet: "Walk the user through steps they must do themselves, one step at a time",
		promptGuidelines: [
			`Use ${TOOL} when the user has to do 2 or more things themselves right now (click through settings, install something, sign in). Do not list the same steps in your reply.`,
			`Write each ${TOOL} step as one action, in one or two short plain sentences.`,
		],
		parameters: Type.Object({
			title: Type.Optional(Type.String({ description: 'What the steps achieve, in a few words, e.g. "Turn on dictation"' })),
			steps: Type.Array(Type.String({ description: "One action, in one or two short plain sentences" }), {
				description: "The steps the user has to do, in order",
			}),
			start_at: Type.Optional(Type.Number({ description: "Step number to start from (default 1). Use it to carry on after helping with a step." })),
		}),
		// Scripts must not pop up screens; only the model may guide.
		exposure: "model-only",
		annotations: { readOnlyHint: true, openWorldHint: false },
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const steps = params.steps.map((step) => step.trim()).filter(Boolean);
			const title = (params.title ?? "").trim();
			const total = steps.length;
			const reply = (text: string, outcome: Details["outcome"], at: number) => {
				const details: Details = { title, steps, outcome, at };
				return { content: [{ type: "text" as const, text }], details };
			};

			if (!ctx.hasUI) {
				return { ...reply("There is no user interface in this mode. Write the steps as a short numbered list in your reply instead.", "failed", 0), isError: true };
			}
			if (total === 0) return { ...reply(`${TOOL} needs at least one step.`, "failed", 0), isError: true };

			const wanted = Number.isFinite(params.start_at) ? Math.floor(params.start_at as number) : 1;
			const start = Math.min(total - 1, Math.max(0, wanted - 1));
			const outcome = await walk(ctx, title, steps, start, signal);

			if (outcome.kind === "finished") return reply(`The user did all ${total} steps.`, "finished", total);
			const position = `step ${outcome.at + 1} of ${total}`;
			const before = outcome.at > 0 ? " The steps before it are done." : "";
			if (outcome.kind === "stuck") {
				return reply(
					`The user is stuck on ${position}: "${steps[outcome.at]}".${before} Help with that step in plain words. ` +
						`When they are ready to carry on, call ${TOOL} again with the same steps and start_at ${outcome.at + 1}.`,
					"stuck",
					outcome.at,
				);
			}
			return {
				...reply(`The user closed the guide at ${position}.${before} Do not open it again; wait for their next message.`, "stopped", outcome.at),
				terminate: true,
			};
		},

		renderCall(args, theme) {
			const count = Array.isArray(args?.steps) ? args.steps.length : 0;
			const title = typeof args?.title === "string" && args.title.trim() ? args.title.trim() : `${count} step${count === 1 ? "" : "s"}`;
			return new Text(`${theme.fg("toolTitle", theme.bold("guide"))} ${theme.fg("text", title)}`, 0, 0);
		},

		// One line saying how it ended; expanded, the steps as well, ticked up to where the user got.
		renderResult(result, options, theme, context) {
			const details = result.details as Details | undefined;
			const total = details?.steps.length ?? 0;
			let line: string;
			if (!details || details.outcome === "failed" || context.isError) {
				const first = result.content[0];
				line = theme.fg("error", first?.type === "text" ? first.text : "The guide failed");
			} else if (details.outcome === "finished") line = theme.fg("success", `✓ all ${total} steps done`);
			else if (details.outcome === "stuck") line = theme.fg("warning", `stuck on step ${details.at + 1} of ${total}`);
			else line = theme.fg("muted", `closed at step ${details.at + 1} of ${total}`);

			if (options.expanded && details && total > 0) {
				const list = details.steps.map((step, i) => theme.fg("muted", `${i < details.at ? "☑" : "☐"} ${step}`)).join("\n");
				line = `${list}\n${line}`;
			}
			return new Text(line, 0, 0);
		},
	});
}
