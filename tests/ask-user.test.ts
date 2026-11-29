import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import askMode from "../extensions/ask-mode.ts";
import askUser, { createMenu } from "../extensions/ask-user.ts";

const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
const KEYS: Record<string, string> = {
	"tui.select.up": "UP",
	"tui.select.down": "DOWN",
	"tui.select.confirm": "ENTER",
	"tui.select.cancel": "ESC",
};
const keybindings: any = { matches: (data: string, id: string) => KEYS[id] === data };

// ---------- the menu ----------

let clock = 0;
const now = () => clock;
const picks: (number | undefined)[] = [];
let renders = 0;
const menu = createMenu(
	"Which design do you want?",
	[{ label: "Arrow" }, { label: "Button", description: "Looks clickable" }],
	theme,
	keybindings,
	() => renders++,
	(index) => picks.push(index),
	{ now },
);
const shown = (width = 40) => [...menu.render(width)];

assert.ok(shown().some((l) => l.includes("Which design do you want?")));
assert.ok(shown().includes(" > 1. Arrow"), "the first row starts selected");
assert.ok(shown().includes("   2. Button"));
assert.ok(shown().includes("      Looks clickable"));
assert.ok(shown().includes("   3. Type my own answer"), "adds a row for typing an answer");
assert.ok(shown(60).some((l) => l.includes("↑↓ or 1-3 to move · Enter to choose · Esc to skip")));
for (const width of [40, 12, 1]) for (const l of shown(width)) assert.ok(visibleWidth(l) <= width, `fits ${width}: ${l}`);

menu.handleInput!("2");
assert.deepEqual(picks, [], "a number key only moves the highlight");
assert.ok(shown().includes(" > 2. Button"));
menu.handleInput!("9");
assert.ok(shown().includes(" > 2. Button"), "numbers past the list are ignored");
menu.handleInput!("DOWN");
menu.handleInput!("DOWN");
assert.ok(shown().includes(" > 3. Type my own answer"), "stops at the last row");
menu.handleInput!("UP");
assert.equal(renders, 4, "asks for a redraw on every move");

// Enter right after the menu appears was probably meant for the editor
clock = 300;
menu.handleInput!("ENTER");
assert.deepEqual(picks, [], "too soon after the menu appeared");
// ...and a held key keeps repeating: none of those count either
for (clock = 380; clock < 2000; clock += 80) menu.handleInput!("ENTER");
assert.deepEqual(picks, [], "a held Enter never chooses");
// a new press after letting go does
clock += 300;
menu.handleInput!("ENTER");
assert.deepEqual(picks, [1]);
menu.handleInput!("ESC");
assert.deepEqual(picks, [1, undefined], "escape needs no wait");

// other screens reuse the menu: a heading, no "type my own" row, their own word for escape
const plain = createMenu("Open Settings.", [{ label: "Done" }, { label: "I'm stuck" }], theme, keybindings, () => {}, () => {}, {
	heading: "Step 2 of 4",
	other: false,
	escape: "close",
});
const drawn = [...plain.render(60)];
assert.ok(drawn.indexOf(" Step 2 of 4") > 0 && drawn.indexOf(" Step 2 of 4") < drawn.indexOf(" Open Settings."), "the heading sits above the question");
assert.ok(!drawn.some((l) => l.includes("Type my own answer")));
assert.ok(drawn.some((l) => l.includes("↑↓ or 1-2 to move · Enter to choose · Esc to close")));

// From here on the real clock would make every Enter "too soon": let each look at it be a second later.
let fakeTime = 1_000_000;
Date.now = () => (fakeTime += 1000);

// ---------- the tool ----------

let tool: any;
askUser({ registerTool: (t: any) => (tool = t) } as any);
assert.equal(tool.name, "ask_user");
assert.equal(tool.exposure, "model-only");
for (const rule of tool.promptGuidelines) assert.match(rule, /ask_user/, "each rule names the tool");

/** A TUI ctx whose custom() runs the real menu and presses the given keys, one list per time it opens. */
function tuiCtx(keys: string[][], typed: (string | undefined)[] = []): any {
	return {
		mode: "tui",
		hasUI: true,
		ui: {
			custom: (factory: Function) =>
				new Promise((resolve) => {
					const component = factory({ requestRender() {} }, theme, keybindings, resolve);
					for (const key of keys.shift() ?? ["ESC"]) component.handleInput(key);
				}),
			input: async () => typed.shift(),
		},
	};
}
const params = { question: "Which design do you want?", options: [{ label: "Arrow" }, { label: "Button" }] };
const run = (ctx: any, input: any = params, signal?: AbortSignal) => tool.execute("id", input, signal, undefined, ctx);

let result = await run(tuiCtx([["2", "ENTER"]]));
assert.equal(result.content[0].text, "The user picked option 2: Button");
assert.deepEqual(result.details, { question: params.question, options: ["Arrow", "Button"], answer: "Button", typed: false });
assert.equal(result.terminate, undefined);

// "type my own": an empty answer goes back to the menu
result = await run(tuiCtx([["3", "ENTER"], ["3", "ENTER"]], ["  ", " Neither of them "]));
assert.equal(result.content[0].text, "The user typed their own answer: Neither of them");
assert.equal(result.details.typed, true);

// escape: no answer, and the turn ends without another model reply
result = await run(tuiCtx([["ESC"]]));
assert.equal(result.details.answer, null);
assert.equal(result.terminate, true);
assert.equal(result.isError, undefined);

// a run that was aborted does not open the menu
const aborted = new AbortController();
aborted.abort();
assert.equal((await run(tuiCtx([["1", "ENTER"]]), params, aborted.signal)).details.answer, null);

// RPC mode has no custom components: plain select dialog
const rpc: any = { mode: "rpc", hasUI: true, ui: { select: async (_q: string, labels: string[]) => labels[1] } };
assert.equal((await run(rpc)).details.answer, "Button");

// nobody to ask, or nothing to pick from
assert.equal((await run({ mode: "print", hasUI: false, ui: {} })).isError, true);
assert.equal((await run(tuiCtx([]), { question: "?", options: [{ label: " " }] })).isError, true);

// transcript row: no question while the menu shows it, the question once it is answered
const row = (component: any) => component.render(60).join("").trim();
const answered = { content: [], details: { question: "Which design?", options: ["Arrow", "Button"], answer: "Button" } };
assert.equal(row(tool.renderCall({ question: "Which design?" }, theme, { isPartial: true })), "ask waiting for your pick");
assert.equal(row(tool.renderCall({ question: "Which design?" }, theme, { isPartial: false })), "ask Which design?");
assert.equal(row(tool.renderCall({}, theme, { isPartial: false })), "ask ...");
assert.equal(row(tool.renderResult(answered, { expanded: false }, theme, { isError: false })), "✓ Button");
assert.deepEqual(
	tool.renderResult(answered, { expanded: true }, theme, { isError: false }).render(60).map((l: string) => l.trimEnd()),
	["Which design?", "1. Arrow", "2. Button", "✓ Button"],
);
assert.equal(row(tool.renderResult({ content: [], details: { answer: null } }, { expanded: false }, theme, { isError: false })), "Skipped");
assert.equal(
	row(tool.renderResult({ content: [{ type: "text", text: "No UI" }], details: { answer: null } }, {}, theme, { isError: true })),
	"No UI",
);

// ---------- ask mode ----------

// These tools only draw UI, so ask mode runs them without a permission prompt.
const handlers: Record<string, Function> = {};
const shortcuts: Record<string, { handler: Function }> = {};
askMode({
	on: (e: string, f: Function) => (handlers[e] = f),
	registerShortcut: (k: string, o: any) => (shortcuts[k] = o),
	registerCommand() {},
	appendEntry() {},
} as any);
const askCtx: any = {
	hasUI: true,
	sessionManager: { getBranch: () => [] },
	ui: {
		theme,
		setStatus() {},
		notify() {},
		select: async () => assert.fail("ask mode should not prompt for a UI tool"),
	},
};
await handlers.session_start({}, askCtx);
await shortcuts["shift+tab"].handler(askCtx);
assert.equal(await handlers.tool_call({ toolName: "ask_user", input: {} }, askCtx), undefined);
assert.equal(await handlers.tool_call({ toolName: "checklist", input: {} }, askCtx), undefined);
