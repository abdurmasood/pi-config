/**
 * Ask User ("pick, don't type")
 *
 * Adds an `ask_user` tool. When the model needs a decision, a short menu takes
 * the place of the editor:
 * - up/down or a number key moves the highlight
 * - enter chooses, escape skips
 * - the last entry lets you type your own answer
 *
 * Number keys only move the highlight. Enter is ignored for a moment after the
 * menu appears and while the key is held down. So a slip never sends an answer.
 * Escape ends the turn without another model reply.
 * Outside the TUI (RPC mode) it falls back to pi's plain select dialog.
 */

import type { ExtensionAPI, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const TOOL = "ask_user";
const OTHER_LABEL = "Type my own answer";
/** Enter does nothing this long after a menu appears: it may have been meant for the editor. */
const SETTLE_MS = 600;
/** Enter presses closer together than this are one held key repeating, not new presses. */
const REPEAT_MS = 200;

interface Option {
	label: string;
	description?: string;
}

export interface MenuConfig {
	/** A small line above the question, e.g. "Step 2 of 4". */
	heading?: string;
	/** Add the row for typing an answer (default true). */
	other?: boolean;
	/** What escape does, as one word for the key hints (default "skip"). */
	escape?: string;
	/** The clock, so tests need not wait. */
	now?: () => number;
}

interface Details {
	question: string;
	options: string[];
	/** The picked label or typed text; null when the menu was closed or could not be shown. */
	answer: string | null;
	typed: boolean;
}

const Params = Type.Object({
	question: Type.String({ description: "The question, one short sentence" }),
	options: Type.Array(
		Type.Object({
			label: Type.String({ description: "The answer, a few plain words" }),
			description: Type.Optional(Type.String({ description: "One short line shown under the label, if it needs explaining" })),
		}),
		{ description: `2 to 5 answers to pick from. Leave out "other": the menu adds "${OTHER_LABEL}" itself.` },
	),
});

/**
 * The menu. `done(index)` reports the chosen row (`options.length` is the "type my own" row),
 * `done(undefined)` a skip. step-guide.ts shows its steps with it too.
 */
export function createMenu(
	question: string,
	options: Option[],
	theme: Pick<Theme, "fg" | "bold">,
	keybindings: Pick<KeybindingsManager, "matches">,
	requestRender: () => void,
	done: (index: number | undefined) => void,
	config: MenuConfig = {},
): Component {
	const rows: Option[] = config.other === false ? [...options] : [...options, { label: OTHER_LABEL }];
	const now = config.now ?? Date.now;
	const opened = now();
	let lastEnter = Number.NEGATIVE_INFINITY;
	let selected = 0;
	let cache: { width: number; lines: string[] } | undefined;

	const move = (to: number) => {
		selected = Math.max(0, Math.min(rows.length - 1, to));
		cache = undefined;
		requestRender();
	};

	return {
		render(width: number): string[] {
			if (cache?.width === width) return cache.lines;
			const w = Math.max(1, width);
			const lines: string[] = [];
			const add = (prefix: string, prefixWidth: number, text: string) => {
				if (prefixWidth >= w) {
					lines.push(truncateToWidth(text, w));
					return;
				}
				wrapTextWithAnsi(text, w - prefixWidth).forEach((line, i) => lines.push((i === 0 ? prefix : " ".repeat(prefixWidth)) + line));
			};

			const border = theme.fg("accent", "─".repeat(w));
			lines.push(border);
			if (config.heading) {
				add(" ", 1, theme.fg("muted", config.heading));
				lines.push("");
			}
			add(" ", 1, theme.bold(theme.fg("text", question)));
			lines.push("");
			rows.forEach((row, i) => {
				const label = `${i + 1}. ${row.label}`;
				if (i === selected) add(theme.fg("accent", " > "), 3, theme.fg("accent", theme.bold(label)));
				else add("   ", 3, theme.fg("text", label));
				if (row.description) add("      ", 6, theme.fg("muted", row.description));
			});
			lines.push("");
			const keys = rows.length > 9 ? "↑↓" : `↑↓ or 1-${rows.length}`;
			lines.push(truncateToWidth(theme.fg("muted", ` ${keys} to move · Enter to choose · Esc to ${config.escape ?? "skip"}`), w));
			lines.push(border);

			cache = { width, lines };
			return lines;
		},
		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.up")) move(selected - 1);
			else if (keybindings.matches(data, "tui.select.down")) move(selected + 1);
			else if (keybindings.matches(data, "tui.select.confirm")) {
				const at = now();
				const slip = at - opened < SETTLE_MS || at - lastEnter < REPEAT_MS;
				lastEnter = at;
				if (!slip) done(selected);
			} else if (keybindings.matches(data, "tui.select.cancel")) done(undefined);
			else if (/^[1-9]$/.test(data) && Number(data) <= rows.length) move(Number(data) - 1);
		},
		invalidate(): void {
			cache = undefined;
		},
	};
}

/** Show the menu and return the chosen row index, or undefined when it was closed. */
async function pick(ctx: ExtensionContext, question: string, options: Option[], signal?: AbortSignal): Promise<number | undefined> {
	if (ctx.mode !== "tui") {
		const labels = [...options.map((o) => o.label), OTHER_LABEL];
		const choice = await ctx.ui.select(question, labels, { signal });
		return choice === undefined ? undefined : labels.indexOf(choice);
	}
	return ctx.ui.custom<number | undefined>(
		(tui, theme, keybindings, done) => {
			const onAbort = () => done(undefined);
			signal?.addEventListener("abort", onAbort, { once: true });
			return createMenu(question, options, theme, keybindings, () => tui.requestRender(), (index) => {
				signal?.removeEventListener("abort", onAbort);
				done(index);
			});
		},
		{ blocked: { kind: "question", message: question } },
	);
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: TOOL,
		label: "Ask user",
		description:
			"Show the user a short menu and wait for their pick. Returns the option they chose, or the text they typed. " +
			`The menu adds a last entry, "${OTHER_LABEL}", by itself.`,
		promptSnippet: "Ask the user to pick an answer from a short menu instead of typing it",
		promptGuidelines: [
			`Use ${TOOL} when you cannot continue until the user chooses between 2 to 5 options. Put the choices in its options, not in your reply.`,
			`Do not use ${TOOL} for the optional next-step offer at the end of a reply; write that as a plain question.`,
		],
		parameters: Params,
		// Scripts must not pop up menus; only the model may ask.
		exposure: "model-only",
		annotations: { readOnlyHint: true, openWorldHint: false },
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const options: Option[] = params.options.filter((o) => o.label.trim());
			const labels = options.map((o) => o.label);
			const reply = (text: string, answer: string | null, typed = false) => {
				const details: Details = { question: params.question, options: labels, answer, typed };
				return { content: [{ type: "text" as const, text }], details };
			};

			if (!ctx.hasUI) {
				return { ...reply("Nobody can answer here: this mode has no user interface. Decide yourself, or put the question in your reply.", null), isError: true };
			}
			if (options.length === 0) return { ...reply(`${TOOL} needs at least one option.`, null), isError: true };

			while (!signal?.aborted) {
				const index = await pick(ctx, params.question, options, signal);
				if (index === undefined) break;
				if (index < options.length) return reply(`The user picked option ${index + 1}: ${labels[index]}`, labels[index]);

				const typed = (await ctx.ui.input(params.question, "Type your answer", { signal }))?.trim();
				if (typed) return reply(`The user typed their own answer: ${typed}`, typed, true);
				// Nothing typed: back to the menu.
			}
			return {
				...reply("The user closed the menu without answering. Do not ask again; wait for their next message.", null),
				terminate: true,
			};
		},

		// While the menu is open it shows the question itself, so the row does not repeat it.
		renderCall(args, theme, context) {
			const label = theme.fg("toolTitle", theme.bold("ask"));
			if (context.isPartial) return new Text(`${label} ${theme.fg("muted", "waiting for your pick")}`, 0, 0);
			const question = typeof args?.question === "string" && args.question ? args.question : "...";
			return new Text(`${label} ${theme.fg("text", question)}`, 0, 0);
		},

		// One line with the answer; expanded, the question and the choices as well.
		renderResult(result, options, theme, context) {
			const details = result.details as Details | undefined;
			let line: string;
			if (typeof details?.answer === "string") line = theme.fg("success", "✓ ") + theme.fg("accent", details.answer);
			else if (context.isError) {
				const first = result.content[0];
				line = theme.fg("error", first?.type === "text" ? first.text : "Could not ask");
			} else line = theme.fg("muted", "Skipped");

			if (options.expanded && details) {
				const choices = details.options.map((label, i) => `${i + 1}. ${label}`).join("\n");
				line = `${theme.fg("muted", `${details.question}\n${choices}`)}\n${line}`;
			}
			return new Text(line, 0, 0);
		},
	});
}
