import assert from "node:assert/strict";
import checklist, { formatChecklist } from "../extensions/checklist.ts";

const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t, strikethrough: (t: string) => `~${t}~` };

// ---------- the list ----------

const three = [
	{ text: "Add the file", done: true },
	{ text: "Update the installer", done: false },
	{ text: "Test it", done: false },
];
assert.deepEqual(formatChecklist(three, theme), ["✓ ~Add the file~", "▸ Update the installer", "  Test it"]);

// done is dim and crossed out, the step being worked on is bright, later steps are dim
const tagged: any = { fg: (c: string, t: string) => `<${c}>${t}`, strikethrough: (t: string) => `~${t}~` };
assert.deepEqual(formatChecklist(three, tagged), ["<dim>✓ ~Add the file~", "<accent>▸ <text>Update the installer", "<dim>  Test it"]);

// a long list shows a window around the current step and says what is hidden
const long = Array.from({ length: 12 }, (_, i) => ({ text: `Step ${i + 1}`, done: i < 6 }));
const windowed = formatChecklist(long, theme);
assert.equal(windowed.length, 8, "pi cuts widgets at 10 lines");
assert.equal(windowed[0], "✓ ~Step 6~");
assert.equal(windowed[1], "▸ Step 7");
assert.equal(windowed[7], "  … and 5 more");
assert.equal(formatChecklist(long.map((s) => ({ ...s, done: false })), theme)[0], "▸ Step 1");
assert.equal(formatChecklist(long.map((s) => ({ ...s, done: true })), theme)[6], "✓ ~Step 12~");

// ---------- the extension ----------

const handlers: Record<string, Function> = {};
const commands: Record<string, { handler: Function }> = {};
const entries: any[] = [];
let tool: any;
checklist({
	on: (e: string, f: Function) => (handlers[e] = f),
	registerTool: (t: any) => (tool = t),
	registerCommand: (name: string, options: any) => (commands[name] = options),
	appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
} as any);
assert.equal(tool.exposure, "model-only");
for (const rule of tool.promptGuidelines) assert.match(rule, /checklist/, "each rule names the tool");

let widget: string[] | undefined;
let label: string | undefined;
// Read through a function: the handlers change `widget` behind the type checker's back.
const shown = (): string[] | undefined => widget;
const notes: string[] = [];
const ctx: any = {
	hasUI: true,
	sessionManager: { getBranch: () => entries },
	ui: {
		theme,
		setWidget: (key: string, content: any) => {
			assert.equal(key, "plan-and-helpers");
			const lines: string[] | undefined = content?.().render(200);
			label = lines?.[0];
			// drop the label and the one space of left padding
			widget = lines?.slice(1).map((l) => l.slice(1));
		},
		notify: (message: string) => notes.push(message),
	},
};
/** Run the tool and record its result in the session, as pi does. */
const call = async (steps: any[]) => {
	const result = await tool.execute("id", { steps }, undefined, undefined, ctx);
	entries.push({ type: "message", message: { role: "toolResult", toolName: "checklist", details: result.details } });
	return result;
};
const reload = () => {
	widget = undefined;
	return handlers.session_start({}, ctx);
};

await reload();
assert.equal(shown(), undefined, "nothing to show in a fresh session");

let result = await call([{ text: "Add the file" }, { text: "  Test   it ", done: false }]);
assert.deepEqual(shown(), ["▸ Add the file", "  Test it"]);
assert.equal(result.content[0].text, "Checklist shown: 0 of 2 done. Next: Add the file");

result = await call([{ text: "Add the file", done: true }, { text: "Test it" }]);
assert.deepEqual(shown(), ["✓ ~Add the file~", "▸ Test it"]);
assert.equal(result.content[0].text, "Checklist shown: 1 of 2 done. Next: Test it");
assert.equal(label, " Plan · 1 of 2");

// an unfinished list survives a reload and the next message
await reload();
assert.deepEqual(shown(), ["✓ ~Add the file~", "▸ Test it"]);
await handlers.before_agent_start({ messageType: "user" }, ctx);
assert.deepEqual(shown(), ["✓ ~Add the file~", "▸ Test it"]);

// a failed call has no list in it and must not wipe the one on screen
entries.push({ type: "message", message: { role: "toolResult", toolName: "checklist", isError: true } });
await handlers.session_tree({}, ctx);
assert.deepEqual(shown(), ["✓ ~Add the file~", "▸ Test it"]);

// a finished list stays for the reply, then goes with the next user message
result = await call([{ text: "Add the file", done: true }, { text: "Test it", done: true }]);
assert.deepEqual(shown(), ["✓ ~Add the file~", "✓ ~Test it~"]);
assert.equal(result.content[0].text, "Checklist shown: all 2 steps done.");
await handlers.before_agent_start({ messageType: "custom" }, ctx);
assert.deepEqual(shown(), ["✓ ~Add the file~", "✓ ~Test it~"]);
await handlers.before_agent_start({ messageType: "user" }, ctx);
assert.equal(shown(), undefined);
await reload();
assert.equal(shown(), undefined, "a finished list is not brought back");

// /checklist clears by hand, and the clear is remembered
await call([{ text: "One" }, { text: "Two" }, { text: "Three" }]);
assert.equal(shown()?.length, 3);
await commands.checklist.handler("", ctx);
assert.equal(shown(), undefined);
await reload();
assert.equal(shown(), undefined);
await commands.checklist.handler("", ctx);
assert.deepEqual(notes, ["Checklist cleared", "No checklist to clear"]);

// the model removes the list with an empty one
await call([{ text: "One" }]);
assert.deepEqual(shown(), ["▸ One"]);
result = await call([]);
assert.equal(shown(), undefined);
assert.equal(result.content[0].text, "Checklist removed.");

// print mode has no widgets
result = await tool.execute("id", { steps: [{ text: "One" }] }, undefined, undefined, { hasUI: false, ui: {} });
assert.deepEqual(result.details, { steps: [{ text: "One", done: false }] });

// transcript row
const row = (args: any, argsComplete = true) => tool.renderCall(args, theme, { argsComplete }).render(60).join("").trim();
assert.equal(row({ steps: [{ text: "a" }, { text: "b" }] }), "checklist 2 steps");
assert.equal(row({ steps: [{ text: "a", done: true }, { text: "b" }] }), "checklist 1 of 2 done");
assert.equal(row({ steps: [] }), "checklist cleared");
assert.equal(row({}, false), "checklist ...", "arguments still streaming");
assert.deepEqual(tool.renderResult({ content: [] }, {}, theme, { isError: false }).render(60), []);
assert.match(
	tool.renderResult({ content: [{ type: "text", text: "bad steps" }] }, {}, theme, { isError: true }).render(60).join(""),
	/bad steps/,
);
