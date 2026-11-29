import assert from "node:assert/strict";
import { homedir } from "node:os";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import quietTools, { quiet } from "../extensions/quiet-tools.ts";

const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
// Paths are links where the terminal supports them; compare the visible text only.
const LINK = /\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const lines = (component: any, width = 60) => component.render(width).map((l: string) => l.replace(LINK, "").trimEnd());

// A stand-in for pi's renderers. Like them, each slot reuses the component it returned last.
const calls: { slot: string; last: unknown; expanded: boolean }[] = [];
const made: Record<string, Text> = {};
const base: any = {
	renderCall(args: any, _theme: any, context: any) {
		calls.push({ slot: "call", last: context.lastComponent, expanded: context.expanded });
		const text = context.lastComponent ?? (made.call = new Text("", 0, 0));
		text.setText(`${args.command ?? args.path}\nwhole call`);
		return text;
	},
	renderResult(_result: any, options: any, _theme: any, context: any) {
		calls.push({ slot: "result", last: context.lastComponent, expanded: options.expanded });
		const text = context.lastComponent ?? (made.result = new Text("", 0, 0));
		text.setText("output");
		return text;
	},
};
const result: any = { content: [{ type: "text", text: "output" }], details: undefined };
const row = (state: any, expanded: boolean, lastComponent?: unknown, cwd = "/proj"): any => ({ state, expanded, lastComponent, cwd });

// ---------- a tool with a long call (bash) ----------

const bash = quiet("bash", base);
const state = {};
const args = { command: "cd repo &&\n  npm test\n\n  echo done" };

// collapsed: one line for the call, nothing for the result
const call1 = bash.renderCall!(args, theme, row(state, false));
assert.deepEqual(lines(call1), ["$ cd repo && (+2 lines)"]);
const result1 = bash.renderResult!(result, { expanded: false, isPartial: false }, theme, row(state, false));
assert.deepEqual(lines(result1), []);
assert.deepEqual(calls.map((c) => c.slot), ["call", "result"], "pi's renderers still run while folded");

// expanded: pi's own components
const call2 = bash.renderCall!(args, theme, row(state, true, call1));
assert.equal(call2, made.call);
assert.ok(lines(call2).includes("whole call"));
const result2 = bash.renderResult!(result, { expanded: true, isPartial: false }, theme, row(state, true, result1));
assert.equal(result2, made.result);
assert.deepEqual(lines(result2), ["output"]);

// pi's renderers got their own last component back, never the folded one
assert.equal(calls[2].last, made.call);
assert.equal(calls[3].last, made.result);

// folding again shows the same single line
assert.deepEqual(lines(bash.renderCall!(args, theme, row(state, false, call2))), ["$ cd repo && (+2 lines)"]);
assert.deepEqual(lines(bash.renderResult!(result, { expanded: false, isPartial: false }, theme, row(state, false, result2))), []);

// rows do not share state
bash.renderCall!({ command: "ls" }, theme, row({}, false));
assert.equal(calls.at(-1)!.last, undefined);

// a long command is cut to one line and keeps the line count
const narrow = bash.renderCall!({ command: `${"x".repeat(200)}\nmore` }, theme, row({}, false)).render(30);
assert.equal(narrow.length, 1);
assert.equal(visibleWidth(narrow[0]), 30);
assert.match(narrow[0], / \(\+1 line\)$/);
for (const width of [8, 1]) assert.ok(visibleWidth(bash.renderCall!(args, theme, row({}, false)).render(width)[0]) <= width);

// ---------- headers ----------

const header = (tool: string, toolArgs: any, width = 60) => lines(quiet(tool, base).renderCall!(toolArgs, theme, row({}, false)), width)[0];
assert.equal(header("bash", { command: "git log" }), "$ git log");
assert.equal(header("bash", {}), "$ ...", "arguments still streaming");
assert.equal(header("codemode", { code: "const a = 1;\nreturn a;" }), "codemode script, 2 lines");

// paths are shown the shortest way: inside the project, from home, or as given
assert.equal(header("edit", { path: "/proj/src/a.ts", edits: [] }), "edit src/a.ts");
assert.equal(header("edit", { path: `${homedir()}/other/a.ts`, edits: [] }), "edit ~/other/a.ts");
assert.equal(header("write", { file_path: "notes.md", content: "hi" }), "write notes.md");
assert.equal(header("write", {}), "write ...");
assert.equal(header("read", { path: "/proj/a.ts", offset: 10, limit: 31 }), "read a.ts:10-40");
assert.equal(header("read", { path: "/etc/hosts" }), "read /etc/hosts");
assert.equal(header("ls", {}), "ls .");
assert.equal(header("ls", { path: "/proj" }), "ls .");
assert.equal(header("grep", { pattern: "foo", path: "/proj/src", glob: "*.ts" }), "grep /foo/ in src (*.ts)");
assert.equal(header("find", { pattern: "*.md" }), "find *.md in .");

// a long path keeps its end, where the file name is
assert.equal(header("read", { path: "/proj/a/very/long/way/down/to/the/file.ts" }, 24), "read …own/to/the/file.ts");
assert.equal(header("read", { path: "/proj/a/very/long/way/down/to/the/file.ts", offset: 5 }, 24), "read …n/to/the/file.ts:5");

// every header is one line that fits, whatever the width
for (const [tool, toolArgs] of [
	["bash", args],
	["read", { path: "/proj/a/very/long/way/down/to/the/file.ts", offset: 1, limit: 2000 }],
	["grep", { pattern: "a long pattern to look for", path: "/somewhere/else/entirely" }],
	["codemode", { code: "return 1;" }],
] as const) {
	for (const width of [80, 30, 12, 5, 1]) {
		const drawn = quiet(tool, base).renderCall!(toolArgs, theme, row({}, false)).render(width);
		assert.equal(drawn.length, 1);
		assert.ok(visibleWidth(drawn[0]) <= width, `${tool} fits ${width}: ${drawn[0]}`);
	}
}

// MCP tools already draw their call on one line and keep it; only their output is folded
const mcp = quiet("mcp__docs__search", base);
assert.equal(mcp.renderCall, base.renderCall);
assert.deepEqual(lines(mcp.renderResult!(result, { expanded: false, isPartial: false }, theme, row({}, false))), []);

// a tool without its own result renderer keeps pi's fallback
assert.equal(quiet("mcp__docs__search", { renderCall: base.renderCall }).renderResult, undefined);

// ---------- which tools ----------

let resolver: any;
quietTools({ registerToolRenderer: (r: any) => (resolver = r) } as any);
assert.equal(resolver("checklist", () => base), base, "tools from other extensions keep their look");
assert.equal(resolver("bash", () => undefined), undefined, "nothing to fold for an unknown tool");
for (const name of ["bash", "read", "edit", "write", "grep", "find", "ls", "codemode", "mcp__docs__search"]) {
	assert.notEqual(resolver(name, () => base).renderResult, base.renderResult, `${name} is folded`);
}
