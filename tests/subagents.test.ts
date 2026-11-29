import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import subagents, {
	applyEvent,
	buildArgs,
	CHILD_ENV,
	describeAction,
	displayName,
	formatElapsed,
	reportMessage,
	uniqueName,
	widgetLines,
	type Run,
} from "../extensions/subagents.ts";

// When the checks run inside a subagent, this is set and the extension would stay off.
delete process.env.PI_CONFIG_SUBAGENT;

// ---------- helpers ----------

const args = buildArgs("Fix the footer", ["extensions/context-footer.ts"], "anthropic/claude", "high");
assert.deepEqual(args.slice(0, 8), ["--mode", "json", "-p", "--no-session", "--model", "anthropic/claude", "--thinking", "high"]);
assert.ok(args.includes("--append-system-prompt"));
assert.match(args.at(-1)!, /^Task: Fix the footer\n\nFiles you own \(change only these\): extensions\/context-footer.ts$/);
assert.equal(buildArgs("x", []).at(-1), "Task: x");

assert.equal(describeAction("edit", { path: "src/a.ts" }), "editing a.ts");
assert.equal(describeAction("read", { path: "/x/README.md" }), "reading README.md");
assert.equal(describeAction("bash", { command: "npm   test" }), "running a command");
assert.equal(describeAction("grep", { pattern: "x" }), "searching files");
assert.equal(describeAction("web_search", {}), "using web_search");
assert.equal(displayName("watch-model-round"), "Watch model round");

assert.equal(formatElapsed(4_400), "4s");
assert.equal(formatElapsed(130_000), "2m 10s");

assert.equal(uniqueName("Footer Colors!", new Set()), "footer-colors");
assert.equal(uniqueName("footer colors", new Set(["footer-colors"])), "footer-colors-2");
assert.equal(uniqueName("", new Set()), "subagent");

const run: Run = {
	id: 1, name: "footer", task: "t", files: [], cwd: "/", startedAt: 0, status: "running",
	toolCalls: 0, turns: 0, cost: 0, report: "", stderr: "",
};
applyEvent(run, { type: "tool_execution_start", toolName: "read", args: { path: "a.ts" } });
applyEvent(run, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Changed a.ts" }], usage: { cost: { total: 0.25 } } } });
applyEvent(run, { type: "message_end", message: { role: "user", content: "ignored" } });
assert.equal(run.toolCalls, 1);
assert.equal(run.lastAction, "reading a.ts");
assert.equal(run.report, "Changed a.ts");
assert.equal(run.cost, 0.25);

run.status = "done";
run.endedAt = 65_000;
const msg = reportMessage(run);
assert.match(msg, /^Subagent "footer" finished after 1m 5s \(1 tool calls\)\./);
assert.match(msg, /Its report:\nChanged a.ts/);
assert.match(msg, /Check its changes/);

assert.deepEqual(widgetLines([{ ...run, status: "running" }], (_t, s) => s, 10_000), ["Helpers 1 running", "┃ ⠋ Footer  10s  reading a.ts"]);
// several helpers line up: names and times padded to the longest
const second: Run = { ...run, id: 2, name: "check-readme", startedAt: 5_000, lastAction: undefined };
assert.deepEqual(widgetLines([{ ...run, status: "running" }, second], (_t, s) => s, 70_000, (s) => `*${s}*`), [
	"*Helpers* 2 running",
	"┃ ⠋ Footer        1m 10s  reading a.ts",
	"┃ ⠋ Check readme  1m 5s   starting",
]);
assert.deepEqual(widgetLines([], (_t, s) => s), []);

// ---------- the extension, with a fake pi process ----------

class FakeProc extends EventEmitter {
	stdout = new EventEmitter();
	stderr = new EventEmitter();
	exitCode: number | null = null;
	signalCode: string | null = null;
	killed: string[] = [];
	kill(sig: string) {
		this.killed.push(sig);
		this.signalCode = sig;
		this.emit("close", null, sig);
		return true;
	}
	send(event: any) {
		this.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
	}
}

const spawned: { args: string[]; cwd: string; env: any; proc: FakeProc }[] = [];
const spawner: any = (_cmd: string, a: string[], o: any) => {
	const proc = new FakeProc();
	spawned.push({ args: a, cwd: o.cwd, env: o.env, proc });
	return proc;
};

const tools: Record<string, any> = {};
const handlers: Record<string, Function> = {};
const commands: Record<string, any> = {};
const sent: { message: any; options: any }[] = [];
const pi: any = {
	on: (e: string, f: Function) => (handlers[e] = f),
	registerTool: (t: any) => (tools[t.name] = t),
	registerCommand: (n: string, c: any) => (commands[n] = c),
	registerMessageRenderer() {},
	sendMessage: (message: any, options: any) => sent.push({ message, options }),
	getThinkingLevel: () => "medium",
};
subagents(pi, spawner);

let widget: string[] | undefined;
const selects: string[] = [];
const ctx: any = {
	hasUI: true,
	cwd: "/repo",
	model: { provider: "anthropic", id: "claude-x" },
	ui: {
		theme: { fg: (_t: string, s: string) => s, bold: (s: string) => s },
		setWidget: (_k: string, v: string[] | undefined) => (widget = v),
		notify() {},
		select: async (_title: string, options: string[]) => selects.shift() ?? options.at(-1),
	},
};
await handlers.session_start({}, ctx);

const result = await tools.start_subagent.execute("1", { name: "Footer colors", task: "Make it blue", files: ["a.ts"] }, undefined, undefined, ctx);
assert.match(result.content[0].text, /Started subagent "footer-colors" in the background/);
assert.equal(spawned.length, 1);
assert.equal(spawned[0].cwd, "/repo");
assert.equal(spawned[0].env[CHILD_ENV], "1", "child knows it's a subagent");
assert.ok(spawned[0].args.includes("anthropic/claude-x"), "same model");
assert.ok(spawned[0].args.includes("medium"), "same thinking level");
assert.equal(widget?.[0], "Helpers 1 running");
assert.match(widget?.[1] ?? "", /^┃ . Footer colors  0s  starting$/);

const child = spawned[0].proc;
child.send({ type: "tool_execution_start", toolName: "edit", args: { path: "a.ts" } });
child.send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Made a.ts blue." }], usage: { cost: { total: 0.1 } } } });
assert.equal(sent.length, 0, "nothing sent while running");
child.exitCode = 0;
child.emit("close", 0, null);

assert.equal(sent.length, 1);
assert.equal(sent[0].message.customType, "subagent-result");
assert.match(sent[0].message.content, /finished/);
assert.match(sent[0].message.content, /Made a.ts blue\./);
assert.deepEqual(sent[0].options, { triggerTurn: true, deliverAs: "steer" }, "wakes the main agent");
assert.equal(widget, undefined, "widget cleared when none running");

// a failing child reports the error
await tools.start_subagent.execute("2", { name: "bad", task: "x" }, undefined, undefined, ctx);
spawned[1].proc.stderr.emit("data", Buffer.from("boom"));
spawned[1].proc.emit("close", 1, null);
assert.match(sent[1].message.content, /failed/);
assert.match(sent[1].message.content, /boom/);

// limit of 4 at once
for (let i = 0; i < 4; i++) await tools.start_subagent.execute("x", { name: `job ${i}`, task: "x" }, undefined, undefined, ctx);
await assert.rejects(tools.start_subagent.execute("x", { name: "five", task: "x" }, undefined, undefined, ctx), /already running/);

// /subagents stops one
selects.push("job-0 · 0s · starting");
await commands.subagents.handler("", ctx);
assert.deepEqual(spawned[2].proc.killed, ["SIGTERM"]);
assert.match(sent.at(-1)!.message.content, /was stopped/);

// quitting stops the rest and sends nothing more
const before = sent.length;
await handlers.session_shutdown({}, ctx);
assert.ok(spawned.slice(3).every((s) => s.proc.killed.length === 1));
assert.equal(sent.length, before);

// inside a subagent, the tool isn't offered
process.env[CHILD_ENV] = "1";
const childTools: Record<string, any> = {};
subagents({ ...pi, registerTool: (t: any) => (childTools[t.name] = t) }, spawner);
assert.equal(childTools.start_subagent, undefined);
delete process.env[CHILD_ENV];

// ---------- robustness (from the review) ----------

{
	const tools2: Record<string, any> = {};
	const h2: Record<string, Function> = {};
	const sent2: any[] = [];
	const spawned2: FakeProc[] = [];
	subagents(
		{ ...pi, on: (e: string, f: Function) => (h2[e] = f), registerTool: (t: any) => (tools2[t.name] = t), sendMessage: (m: any) => sent2.push(m) },
		(() => {
			const p = new FakeProc();
			spawned2.push(p);
			return p;
		}) as any,
	);
	// a ctx that goes stale (throws on every getter) after the session is replaced
	let stale = false;
	const staleCtx: any = {
		get hasUI() {
			if (stale) throw new Error("stale ctx");
			return true;
		},
		get ui() {
			if (stale) throw new Error("stale ctx");
			return ctx.ui;
		},
		cwd: "/repo",
		model: ctx.model,
	};
	await h2.session_start({}, staleCtx);
	await tools2.start_subagent.execute("1", { name: "a", task: "x" }, undefined, undefined, staleCtx);
	await tools2.start_subagent.execute("2", { name: "b", task: "x" }, undefined, undefined, staleCtx);
	await h2.session_shutdown({}, staleCtx);
	stale = true;
	// children close after the session is gone: must not throw
	spawned2[0].emit("close", null, "SIGTERM");
	spawned2[1].emit("close", null, "SIGTERM");
	assert.equal(sent2.length, 0, "no report into a dead session");

	// exit without close (a grandchild holds the pipes): finishes after 2s
	await h2.session_start({}, ctx);
	await tools2.start_subagent.execute("3", { name: "c", task: "x" }, undefined, undefined, ctx);
	const p = spawned2[2];
	p.send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
	p.emit("exit", 0, null);
	await new Promise((r) => setTimeout(r, 2100));
	assert.equal(sent2.length, 1);
	assert.match(sent2[0].content, /finished/);
}
