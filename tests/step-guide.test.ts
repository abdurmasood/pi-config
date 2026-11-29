import assert from "node:assert/strict";
import askMode from "../extensions/ask-mode.ts";
import stepGuide, { createGuide, type Outcome } from "../extensions/step-guide.ts";

const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
const KEYS: Record<string, string> = {
	"tui.select.up": "UP",
	"tui.select.down": "DOWN",
	"tui.select.confirm": "ENTER",
	"tui.select.cancel": "ESC",
};
const keybindings: any = { matches: (data: string, id: string) => KEYS[id] === data };
const steps = ["Open System Settings.", "Click Keyboard.", "Turn on Dictation."];

// ---------- the screen ----------

let clock = 0;
const now = () => clock;
/** A guide, and a way to press keys a second apart (or `wait` ms apart). */
function open(title = "Turn on dictation", start = 0) {
	const outcomes: Outcome[] = [];
	const guide = createGuide(title, steps, start, theme, keybindings, () => {}, (outcome) => outcomes.push(outcome), now);
	return {
		guide,
		outcomes,
		shown: () => [...guide.render(60)],
		press: (key: string, wait = 1000) => {
			clock += wait;
			guide.handleInput!(key);
		},
	};
}

const first = open();
assert.ok(first.shown().includes(" Turn on dictation · Step 1 of 3"));
assert.ok(first.shown().includes(" Open System Settings."));
assert.ok(first.shown().includes(" > 1. Done, next step"), "Enter moves on");
assert.ok(first.shown().includes("   2. I'm stuck"));
assert.ok(!first.shown().some((l) => l.includes("Go back")), "nothing to go back to on the first step");
assert.ok(!first.shown().some((l) => l.includes("Type my own")));
assert.ok(first.shown().some((l) => l.includes("Esc to close")));

first.press("ENTER");
assert.ok(first.shown().includes(" Turn on dictation · Step 2 of 3"));
assert.ok(first.shown().includes(" Click Keyboard."));
assert.ok(first.shown().includes("   3. Go back a step"));

// a second Enter straight after the first, or a held key, does not skip a step
first.press("ENTER", 150);
for (let i = 0; i < 30; i++) first.press("ENTER", 80);
assert.ok(first.shown().includes(" Turn on dictation · Step 2 of 3"), "still on step 2");

// back, then forward to the end
first.press("3");
first.press("ENTER");
assert.ok(first.shown().includes(" Turn on dictation · Step 1 of 3"));
first.press("ENTER");
first.press("ENTER");
assert.ok(first.shown().includes(" Turn on dictation · Step 3 of 3"));
assert.ok(first.shown().includes(" > 1. Done, that was the last step"));
assert.deepEqual(first.outcomes, [], "nothing is reported between steps");
first.press("ENTER");
assert.deepEqual(first.outcomes, [{ kind: "finished" }]);

// stuck, closed with escape, and stopped from outside all say which step
const stuck = open();
for (const key of ["ENTER", "2", "ENTER"]) stuck.press(key);
assert.deepEqual(stuck.outcomes, [{ kind: "stuck", at: 1 }]);

const closed = open();
for (const key of ["ENTER", "ENTER", "ESC"]) closed.press(key);
assert.deepEqual(closed.outcomes, [{ kind: "stopped", at: 2 }]);

const stopped = open();
stopped.press("ENTER");
stopped.guide.stop();
assert.deepEqual(stopped.outcomes, [{ kind: "stopped", at: 1 }]);

// no title, and starting part way in
assert.ok(open("", 1).shown().includes(" Step 2 of 3"));

// ---------- the tool ----------

// The real clock would make every Enter "too soon": let each look at it be a second later.
let fakeTime = 1_000_000;
Date.now = () => (fakeTime += 1000);

let tool: any;
stepGuide({ registerTool: (t: any) => (tool = t) } as any);
assert.equal(tool.name, "step_guide");
assert.equal(tool.exposure, "model-only");
for (const rule of tool.promptGuidelines) assert.match(rule, /step_guide/, "each rule names the tool");

/** A TUI ctx whose custom() runs the real guide and presses the given keys. */
const tuiCtx = (keys: string[]): any => ({
	mode: "tui",
	hasUI: true,
	ui: {
		custom: (factory: Function) =>
			new Promise((resolve) => {
				const component = factory({ requestRender() {} }, theme, keybindings, resolve);
				for (const key of keys) component.handleInput(key);
			}),
	},
});
const input = { title: " Turn on dictation ", steps: [" Open System Settings. ", "Click Keyboard.", " ", "Turn on Dictation."] };
const run = (ctx: any, args: any = input, signal?: AbortSignal) => tool.execute("id", args, signal, undefined, ctx);

let result = await run(tuiCtx(["ENTER", "ENTER", "ENTER"]));
assert.equal(result.content[0].text, "The user did all 3 steps.");
assert.deepEqual(result.details, { title: "Turn on dictation", steps, outcome: "finished", at: 3 });
assert.equal(result.terminate, undefined);

// stuck: the model is told which step, and how to carry on afterwards
result = await run(tuiCtx(["ENTER", "2", "ENTER"]));
assert.equal(
	result.content[0].text,
	'The user is stuck on step 2 of 3: "Click Keyboard.". The steps before it are done. Help with that step in plain words. ' +
		"When they are ready to carry on, call step_guide again with the same steps and start_at 2.",
);
assert.deepEqual([result.details.outcome, result.details.at, result.terminate], ["stuck", 1, undefined]);

// carrying on from step 2 takes two "done"s
result = await run(tuiCtx(["ENTER", "ENTER"]), { ...input, start_at: 2 });
assert.equal(result.details.outcome, "finished");

// odd start values stay inside the list
assert.equal((await run(tuiCtx(["ENTER"]), { ...input, start_at: 99 })).details.outcome, "finished");
assert.equal((await run(tuiCtx(["ESC"]), { ...input, start_at: -3 })).details.at, 0);
assert.equal((await run(tuiCtx(["ESC"]), { ...input, start_at: Number.NaN })).details.at, 0);

// closing ends the turn without another model reply
result = await run(tuiCtx(["ESC"]));
assert.equal(result.content[0].text, "The user closed the guide at step 1 of 3. Do not open it again; wait for their next message.");
assert.deepEqual([result.details.outcome, result.terminate, result.isError], ["stopped", true, undefined]);
assert.match((await run(tuiCtx(["ENTER", "ESC"]))).content[0].text, /closed the guide at step 2 of 3\. The steps before it are done\./);

// an aborted run closes the guide where it is
const abort = new AbortController();
const aborted = run(
	{ mode: "tui", hasUI: true, ui: { custom: (factory: Function) => new Promise((resolve) => factory({ requestRender() {} }, theme, keybindings, resolve).handleInput("ENTER")) } },
	input,
	abort.signal,
);
abort.abort();
assert.deepEqual([(await aborted).details.outcome, (await aborted).details.at], ["stopped", 1]);

// RPC mode has no custom screens: one plain dialog per step
const answers = ["Done, next step", "Go back a step", "Done, next step", "I'm stuck"];
const dialogs: { title: string; labels: string[] }[] = [];
const rpc: any = {
	mode: "rpc",
	hasUI: true,
	ui: {
		select: async (title: string, labels: string[]) => {
			dialogs.push({ title, labels });
			return answers.shift();
		},
	},
};
result = await run(rpc);
assert.deepEqual([result.details.outcome, result.details.at], ["stuck", 1]);
assert.equal(dialogs[0].title, "Turn on dictation · Step 1 of 3\n\nOpen System Settings.");
assert.deepEqual(dialogs[0].labels, ["Done, next step", "I'm stuck"]);
assert.deepEqual(dialogs[1].labels, ["Done, next step", "I'm stuck", "Go back a step"]);
assert.equal((await run(rpc)).details.outcome, "stopped", "a dismissed dialog closes the guide");

// nobody to guide, or nothing to do
result = await run({ mode: "print", hasUI: false, ui: {} });
assert.deepEqual([result.isError, result.details.outcome], [true, "failed"]);
assert.match(result.content[0].text, /numbered list/);
assert.equal((await run(tuiCtx([]), { steps: [" "] })).isError, true);

// transcript row
const row = (component: any) => component.render(60).map((l: string) => l.trimEnd());
assert.deepEqual(row(tool.renderCall(input, theme, {})), ["guide Turn on dictation"]);
assert.deepEqual(row(tool.renderCall({ steps: ["a", "b"] }, theme, {})), ["guide 2 steps"]);
assert.deepEqual(row(tool.renderCall({}, theme, {})), ["guide 0 steps"], "arguments still streaming");
const ended = (outcome: string, at: number, expanded = false) =>
	row(tool.renderResult({ content: [{ type: "text", text: "why" }], details: { title: "", steps, outcome, at } }, { expanded }, theme, { isError: outcome === "failed" }));
assert.deepEqual(ended("finished", 3), ["✓ all 3 steps done"]);
assert.deepEqual(ended("stuck", 1), ["stuck on step 2 of 3"]);
assert.deepEqual(ended("stopped", 0), ["closed at step 1 of 3"]);
assert.deepEqual(ended("failed", 0), ["why"]);
assert.deepEqual(ended("stuck", 1, true), ["☑ Open System Settings.", "☐ Click Keyboard.", "☐ Turn on Dictation.", "stuck on step 2 of 3"]);

// ---------- ask mode ----------

// The guide only draws UI, so ask mode runs it without a permission prompt.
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
	ui: { theme, setStatus() {}, notify() {}, select: async () => assert.fail("ask mode should not prompt for a UI tool") },
};
await handlers.session_start({}, askCtx);
await shortcuts["shift+tab"].handler(askCtx);
assert.equal(await handlers.tool_call({ toolName: "step_guide", input: {} }, askCtx), undefined);
