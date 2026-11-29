import assert from "node:assert/strict";
import recap, { conversationTail, formatRecap, parseRecap } from "../extensions/recap.ts";

const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
const message = (role: string, content: unknown) => ({ type: "message", message: { role, content } });

// ---------- what the model reads ----------

const entries: any[] = [
	message("user", "Add a checklist"),
	message("assistant", [
		{ type: "thinking", thinking: "private reasoning" },
		{ type: "text", text: "Done. I added it." },
		{ type: "toolCall", name: "bash", arguments: { command: "ls" } },
	]),
	message("toolResult", [{ type: "text", text: "pages of output" }]),
	{ type: "custom", customType: "checklist", data: { steps: [] } },
	message("user", [{ type: "text", text: "Now the recap" }, { type: "image", data: "…" }]),
	message("assistant", [{ type: "toolCall", name: "read", arguments: {} }]),
];
// only what the user and the agent said, oldest first
assert.equal(conversationTail(entries), "User: Add a checklist\n\nAssistant: Done. I added it.\n\nUser: Now the recap");
// over budget: the newest messages are the ones kept
assert.equal(conversationTail(entries, 10), "User: Now the recap");
assert.equal(conversationTail(entries, 30), "Assistant: Done. I added it.\n\nUser: Now the recap");
assert.equal(conversationTail([]), "");
// a long message keeps its start (the answer) and its end (the question)
const clipped = conversationTail([message("assistant", `START ${"filler ".repeat(600)}Want me to push it?`)]);
assert.ok(clipped.startsWith("Assistant: START filler"));
assert.ok(clipped.endsWith("Want me to push it?"));
assert.ok(clipped.includes("\n[...]\n") && clipped.length < 1300);

// ---------- what comes back ----------

assert.deepEqual(parseRecap("Done: built the menu\nNext: pick the next feature"), { done: "built the menu", next: "pick the next feature" });
assert.deepEqual(parseRecap("Here you go:\n\n**Done:** built the `menu`  and list\n- next: *pick* one.\nBye"), {
	done: "built the menu and list",
	next: "pick one.",
});
assert.equal(parseRecap("Sure! The session went well."), undefined);
assert.equal(parseRecap("Done: built the menu"), undefined, "both lines are needed");
assert.equal(parseRecap("Done:\nNext: pick one"), undefined);
const cut = parseRecap(`Done: ${"word ".repeat(60)}\nNext: go`)!;
assert.ok(cut.done.length <= 100 && cut.done.endsWith("…"));

// what is waiting is the bright line
const tagged: any = { fg: (c: string, t: string) => `<${c}>${t}`, bold: (t: string) => `*${t}*` };
assert.deepEqual(formatRecap({ done: "built the menu", next: "pick one" }, tagged), ["<muted>Done: <muted>built the menu", "<accent>Next: *<text>pick one*"]);

// ---------- the extension ----------

// Our own clock and timers, so five minutes pass at once.
let clock = 1_000_000;
Date.now = () => clock;
type Timer = { run: () => void; delay: number; cleared: boolean; unref(): void };
const timers: Timer[] = [];
globalThis.setTimeout = ((run: () => void, delay: number) => {
	const timer: Timer = { run, delay, cleared: false, unref() {} };
	timers.push(timer);
	return timer;
}) as any;
globalThis.clearTimeout = ((timer?: Timer) => {
	if (timer) timer.cleared = true;
}) as any;
const waiting = () => timers.filter((t) => !t.cleared);
const settle = () => new Promise((resolve) => setImmediate(resolve));
/** Let the one waiting timer go off after its delay. */
const ring = async () => {
	const [timer, ...others] = waiting();
	assert.ok(timer && others.length === 0, `expected one timer, found ${waiting().length}`);
	timer.cleared = true;
	clock += timer.delay;
	timer.run();
	await settle();
};
const MINUTE = 60_000;

const handlers: Record<string, Function> = {};
const commands: Record<string, { handler: Function }> = {};
recap({
	on: (e: string, f: Function) => (handlers[e] = f),
	registerCommand: (name: string, options: any) => (commands[name] = options),
} as any);

let widget: string[] | undefined;
const shown = (): string[] | undefined => widget;
const notes: string[] = [];
const requests: { context: any; options: any }[] = [];
let answer: () => Promise<any> = async () => ({ stopReason: "stop", content: [{ type: "text", text: "Done: built the menu\nNext: pick the next feature" }] });
let busy = false;
let keyPress: ((data: string) => unknown) | undefined;
let history: any[] = [];
const ctx: any = {
	hasUI: true,
	mode: "tui",
	model: { id: "some-model" },
	isIdle: () => !busy,
	sessionManager: { getBranch: () => history },
	modelRegistry: {
		streamSimple: (model: any, context: any, options: any) => {
			assert.equal(model, ctx.model, "asks the session's own model");
			requests.push({ context, options });
			return { result: answer };
		},
	},
	ui: {
		theme,
		setWidget: (key: string, lines: string[] | undefined) => {
			assert.equal(key, "recap");
			widget = lines;
		},
		notify: (text: string) => notes.push(text),
		onTerminalInput: (handler: (data: string) => unknown) => {
			keyPress = handler;
			return () => (keyPress = undefined);
		},
	},
};
const RECAP = ["Done: built the menu", "Next: pick the next feature"];

// a brand-new session has nothing to recap
await handlers.session_start({ reason: "startup" }, ctx);
assert.equal(waiting().length, 0);
assert.ok(keyPress, "listens for key presses");

// after the agent finishes, the recap waits for five quiet minutes
history = entries;
await handlers.agent_start({}, ctx);
await handlers.agent_settled({ aborted: false }, ctx);
assert.equal(waiting()[0].delay, 5 * MINUTE);

// typing counts as being here: the wait starts again from the last key
clock += 4 * MINUTE;
assert.equal(keyPress!("x"), undefined, "key presses pass through untouched");
clock -= 4 * MINUTE;
await ring(); // five minutes after the agent finished, one after the last key
assert.equal(requests.length, 0);
assert.equal(waiting()[0].delay, 4 * MINUTE);
await ring();
assert.equal(requests.length, 1);
assert.deepEqual(shown(), RECAP);
assert.equal(waiting().length, 0, "one recap per break");

// the request: a small one, with only the conversation text
const sent = requests[0];
assert.match(sent.context.systemPrompt, /plain everyday words/);
assert.equal(sent.context.messages.length, 1);
assert.match(sent.context.messages[0].content, /^<conversation>\nUser: Add a checklist\n\nAssistant: Done\. I added it\.\n\nUser: Now the recap\n<\/conversation>\n\nWrite exactly two lines/);
assert.ok(!sent.context.messages[0].content.includes("private reasoning") && !sent.context.messages[0].content.includes("pages of output"));
assert.equal(sent.options.cacheRetention, "none");
assert.ok(sent.options.maxTokens <= 300 && sent.options.signal instanceof AbortSignal);

// the next message clears it
await handlers.before_agent_start({ messageType: "user" }, ctx);
assert.equal(shown(), undefined);

// an agent that is still working is left alone
await handlers.agent_settled({ aborted: false }, ctx);
busy = true;
await ring();
assert.equal(requests.length, 1);
busy = false;

// asking with /recap counts: the quiet-time recap would only say the same again
await handlers.agent_settled({ aborted: false }, ctx);
await commands.recap.handler("", ctx);
assert.equal(requests.length, 2);
await ring();
assert.equal(requests.length, 2, "nothing new to recap");
assert.deepEqual(shown(), RECAP);
await handlers.before_agent_start({ messageType: "user" }, ctx);

// /recap shows it at once, and says so while it waits
let release!: (reply: any) => void;
answer = () => new Promise((resolve) => (release = resolve));
const asked = commands.recap.handler("", ctx);
await settle();
assert.deepEqual(shown(), ["Recap: one moment…"]);
release({ stopReason: "stop", content: [{ type: "text", text: "Done: a\nNext: b" }] });
await asked;
assert.deepEqual(shown(), ["Done: a", "Next: b"]);

// a message sent while the recap is being written wins
const late = commands.recap.handler("", ctx);
await settle();
await handlers.before_agent_start({ messageType: "user" }, ctx);
assert.equal(requests.at(-1)!.options.signal.aborted, true, "the request is cancelled");
release({ stopReason: "stop", content: [{ type: "text", text: "Done: late\nNext: late" }] });
await late;
assert.equal(shown(), undefined);

// /recap explains a failure; the automatic one stays quiet
answer = async () => ({ stopReason: "error", errorMessage: "overloaded", content: [] });
await commands.recap.handler("", ctx);
assert.equal(shown(), undefined);
assert.deepEqual(notes, ["No recap: overloaded"]);
answer = async () => {
	throw new Error("offline");
};
await commands.recap.handler("", ctx);
assert.equal(notes[1], "No recap: offline");
await handlers.agent_settled({ aborted: false }, ctx);
await ring();
assert.equal(notes.length, 2);
assert.equal(shown(), undefined);
answer = async () => ({ stopReason: "stop", content: [{ type: "text", text: "I can't help with that." }] });
await commands.recap.handler("", ctx);
assert.equal(notes[2], "No recap: the model's answer made no sense");

// opening a session that has work in it shows the recap without the five-minute wait
answer = async () => ({ stopReason: "stop", content: [{ type: "text", text: RECAP.join("\n") }] });
for (const reason of ["resume", "startup"]) {
	const before: number = requests.length;
	await handlers.session_start({ reason }, ctx);
	assert.equal(waiting()[0].delay, 1500);
	await ring();
	assert.equal(requests.length, before + 1, reason);
	assert.deepEqual(shown(), RECAP);
	await handlers.before_agent_start({ messageType: "user" }, ctx);
}
// ...but a reload is not a break
await handlers.session_start({ reason: "reload" }, ctx);
assert.equal(waiting().length, 0);

// nothing said yet
history = [];
await commands.recap.handler("", ctx);
assert.equal(notes.at(-1), "No recap: there is nothing to recap yet");

// print mode (and subagents) never ask for a recap
const sentSoFar = requests.length;
const headless: any = { ...ctx, hasUI: false, mode: "print" };
await handlers.session_start({ reason: "startup" }, headless);
await handlers.agent_settled({ aborted: false }, headless);
assert.equal(waiting().length, 0);
await commands.recap.handler("", headless);
assert.equal(requests.length, sentSoFar);

// leaving the session stops the clock and the listener
history = entries;
await handlers.session_start({ reason: "startup" }, ctx);
assert.equal(waiting().length, 1);
await handlers.session_shutdown({ reason: "quit" }, ctx);
assert.equal(waiting().length, 0);
assert.equal(keyPress, undefined);
