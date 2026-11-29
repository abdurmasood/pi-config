import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import recap, { conversationTail, hasNews, parseRecap, RecapNote, recapText } from "../extensions/recap.ts";

const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
const message = (role: string, content: unknown) => ({ type: "message", message: { role, content } });
const note = (data: unknown = { task: "t", next: "n" }) => ({ type: "custom", customType: "recap", data });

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
// over budget: the newest messages are kept, and the first request, which says what the session is for
assert.equal(conversationTail(entries, 10), "User, at the start: Add a checklist\n\n[... later ...]\n\nUser: Now the recap");
assert.equal(
	conversationTail(entries, 30),
	"User, at the start: Add a checklist\n\n[... later ...]\n\nAssistant: Done. I added it.\n\nUser: Now the recap",
);
assert.equal(conversationTail([]), "");
// a long message keeps its start (the answer) and its end (the question)
const clipped = conversationTail([message("assistant", `START ${"filler ".repeat(600)}Want me to push it?`)]);
assert.ok(clipped.startsWith("Assistant: START filler"));
assert.ok(clipped.endsWith("Want me to push it?"));
assert.ok(clipped.includes("\n[...]\n") && clipped.length < 1300);

// ---------- is a recap worth writing? ----------

assert.equal(hasNews([]), false);
assert.equal(hasNews([message("user", "hi")]), false, "the agent has said nothing yet");
assert.equal(hasNews(entries), true);
assert.equal(hasNews([...entries, note()]), false, "the last recap already covers it");
assert.equal(hasNews([...entries, note(), message("user", "and now?")]), false);
assert.equal(hasNews([...entries, note(), message("user", "and now?"), message("assistant", "Done.")]), true);
assert.equal(hasNews([...entries, note(), message("assistant", [{ type: "toolCall", name: "bash", arguments: {} }])]), false, "tool calls say nothing");

// ---------- what comes back ----------

assert.deepEqual(parseRecap("Goal: a pi that is easy to read\nCurrent task: the pick menu, now built\nNext: Want me to add read aloud?"), {
	goal: "a pi that is easy to read",
	task: "the pick menu, now built",
	next: "Want me to add read aloud?",
});
assert.deepEqual(parseRecap("Here you go:\n\n**Goal:** an `easy`  pi\n- current task: *the menu*\n> Next: pick one.\nBye"), {
	goal: "an easy pi",
	task: "the menu",
	next: "pick one.",
});
assert.deepEqual(parseRecap("Current task: the menu\nNext: pick one"), { task: "the menu", next: "pick one" }, "the goal may be missing");
assert.equal(parseRecap("Sure! The session went well."), undefined);
assert.equal(parseRecap("Goal: x\nCurrent task: the menu"), undefined, "the task and what is next are both needed");
assert.equal(parseRecap("Goal: x\nCurrent task:\nNext: pick one"), undefined);
const cut = parseRecap(`Current task: ${"word ".repeat(60)}\nNext: go`)!;
assert.ok(cut.task.length <= 110 && cut.task.endsWith("…"));

// one paragraph, each part ending like a sentence
assert.equal(
	recapText({ goal: "an easy pi", task: "the menu is built.", next: "Want me to add read aloud?" }),
	"Goal: an easy pi. Current task: the menu is built. Next: Want me to add read aloud?",
);
assert.equal(recapText({ task: "the menu", next: "pick one" }), "Current task: the menu. Next: pick one.");

// ---------- the note in the chat ----------

const sample = {
	goal: "rebuild the ReelGen flow on Vercel end-to-end",
	task: "fix the build so discovery and analysis actually run",
	next: "wait 1 min for the deploy, then retry Run discovery",
};
const drawn = new RecapNote(sample, theme).render(60);
assert.deepEqual(drawn, [
	" ※ recap: Goal: rebuild the ReelGen flow on Vercel",
	"   end-to-end. Current task: fix the build so discovery and",
	"   analysis actually run. Next: wait 1 min for the deploy,",
	"   then retry Run discovery.",
]);
for (const width of [200, 60, 24, 11, 5, 1]) {
	for (const line of new RecapNote(sample, theme).render(width)) assert.ok(visibleWidth(line) <= width, `fits ${width}: ${line}`);
}
assert.ok(new RecapNote(sample, theme, 0).render(60)[0].startsWith("※ recap:"), "no margin when pi is set to none");
// grey and slanted, with only the label bold: quieter than the replies around it
const tagged: any = { fg: (c: string, t: string) => `<${c}>${t}</>`, bold: (t: string) => `*${t}*`, italic: (t: string) => `/${t}/` };
assert.deepEqual(new RecapNote({ task: "a", next: "b" }, tagged, 0).render(200), ["<dim>※ </><dim>/*recap:* Current task: a. Next: b./</>"]);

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

let history: any[] = [];
const handlers: Record<string, Function> = {};
const commands: Record<string, { handler: Function }> = {};
const renderers: Record<string, Function> = {};
let settings: Record<string, unknown> = {};
recap({
	on: (e: string, f: Function) => (handlers[e] = f),
	registerCommand: (name: string, options: any) => (commands[name] = options),
	registerEntryRenderer: (type: string, renderer: Function) => (renderers[type] = renderer),
	appendEntry: (customType: string, data: unknown) => history.push({ type: "custom", customType, data }),
	getSettings: () => settings,
} as any);

let widget: string[] | undefined;
const shown = (): string[] | undefined => widget;
const notes: string[] = [];
const requests: { context: any; options: any }[] = [];
const REPLY = "Goal: an easy pi\nCurrent task: the checklist, now added\nNext: Want me to add the recap?";
const RECAP = { goal: "an easy pi", task: "the checklist, now added", next: "Want me to add the recap?" };
const says = (text: string) => async () => ({ stopReason: "stop", content: [{ type: "text", text }] });
let answer: () => Promise<any> = says(REPLY);
let busy = false;
let keyPress: ((data: string) => unknown) | undefined;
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
const lastEntry = () => history.at(-1);
const recaps = () => history.filter((entry) => entry.customType === "recap").length;
/** The agent says something new, then goes quiet. */
const agentReplies = async (text = "Done. And another thing.") => {
	history.push(message("assistant", text));
	await handlers.agent_settled({ aborted: false }, ctx);
};

// a brand-new session has nothing to recap
await handlers.session_start({ reason: "startup" }, ctx);
assert.equal(waiting().length, 0);
assert.ok(keyPress, "listens for key presses");

// after the agent finishes, the recap waits for five quiet minutes
history = [...entries];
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
// the recap goes into the chat (not above the editor), where the model never sees it
assert.deepEqual(lastEntry(), { type: "custom", customType: "recap", data: RECAP });
assert.equal(shown(), undefined);
assert.equal(waiting().length, 0);

// the request: a small one, with only the conversation text
const sent = requests[0];
assert.match(sent.context.systemPrompt, /plain everyday words/);
assert.equal(sent.context.messages.length, 1);
assert.match(sent.context.messages[0].content, /^<conversation>\nUser: Add a checklist\n\nAssistant: Done\. I added it\.\n\nUser: Now the recap\n<\/conversation>\n\nWrite these lines and nothing else:\nGoal: /);
assert.ok(!sent.context.messages[0].content.includes("private reasoning") && !sent.context.messages[0].content.includes("pages of output"));
assert.equal(sent.options.cacheRetention, "none");
assert.ok(sent.options.maxTokens <= 300 && sent.options.signal instanceof AbortSignal);

// nothing new since: no second recap, however long the break
await handlers.agent_settled({ aborted: false }, ctx);
await ring();
assert.equal(requests.length, 1, "one recap per piece of news");
await commands.recap.handler("", ctx);
assert.deepEqual(notes, ["Nothing new since the last recap"]);
assert.equal(recaps(), 1);

// an agent that is still working is left alone
await agentReplies();
busy = true;
await ring();
assert.equal(requests.length, 1);
busy = false;

// /recap writes it at once, and says so while it waits
let release!: (reply: any) => void;
answer = () => new Promise((resolve) => (release = resolve));
const asked = commands.recap.handler("", ctx);
await settle();
assert.deepEqual(shown(), ["※ recap: one moment…"]);
release({ stopReason: "stop", content: [{ type: "text", text: "Current task: a\nNext: b" }] });
await asked;
assert.equal(shown(), undefined, "the wait note goes when the recap arrives");
assert.deepEqual(lastEntry().data, { task: "a", next: "b" });
assert.equal(recaps(), 2);

// a message sent while the recap is being written wins
history.push(message("assistant", "Done again."));
const late = commands.recap.handler("", ctx);
await settle();
assert.deepEqual(shown(), ["※ recap: one moment…"]);
await handlers.before_agent_start({ messageType: "user" }, ctx);
assert.equal(requests.at(-1)!.options.signal.aborted, true, "the request is cancelled");
assert.equal(shown(), undefined);
release({ stopReason: "stop", content: [{ type: "text", text: "Current task: late\nNext: late" }] });
await late;
assert.equal(recaps(), 2, "nothing is added to the chat");

// /recap explains a failure; the automatic one stays quiet
answer = async () => ({ stopReason: "error", errorMessage: "overloaded", content: [] });
await commands.recap.handler("", ctx);
assert.equal(shown(), undefined);
assert.equal(notes.at(-1), "No recap: overloaded");
answer = async () => {
	throw new Error("offline");
};
await commands.recap.handler("", ctx);
assert.equal(notes.at(-1), "No recap: offline");
answer = says("I can't help with that.");
await commands.recap.handler("", ctx);
assert.equal(notes.at(-1), "No recap: the model's answer made no sense");
const quietSoFar = notes.length;
await handlers.agent_settled({ aborted: false }, ctx);
await ring();
assert.equal(notes.length, quietSoFar);
assert.equal(recaps(), 2);

// opening a session that has news in it shows the recap without the five-minute wait
answer = says(REPLY);
for (const reason of ["resume", "startup"]) {
	history.push(message("assistant", `More work before the ${reason}.`));
	await handlers.session_start({ reason }, ctx);
	assert.equal(waiting()[0].delay, 1500);
	await ring();
	assert.deepEqual(lastEntry().data, RECAP, reason);
	// ...and opening it again adds no second copy: the note is still the last thing in the chat
	await handlers.session_start({ reason }, ctx);
	assert.equal(waiting().length, 0);
}
// a reload is not a break: the usual quiet wait applies
history.push(message("assistant", "Reloaded."));
await handlers.session_start({ reason: "reload" }, ctx);
assert.equal(waiting()[0].delay, 5 * MINUTE);
await handlers.before_agent_start({ messageType: "user" }, ctx);
assert.equal(waiting().length, 0, "a new message stops the clock until the agent is done");

// nothing said yet
history = [];
await commands.recap.handler("", ctx);
assert.equal(notes.at(-1), "Nothing to recap yet");

// only pi's full screen can draw the note: print mode, subagents and RPC never ask for one
const sentSoFar = requests.length;
history = [...entries];
for (const mode of ["print", "json", "rpc"]) {
	const other: any = { ...ctx, hasUI: mode === "rpc", mode };
	await handlers.session_start({ reason: "startup" }, other);
	await handlers.agent_settled({ aborted: false }, other);
	assert.equal(waiting().length, 0, mode);
	await commands.recap.handler("", other);
}
assert.equal(requests.length, sentSoFar);
assert.equal(notes.at(-1), "The recap needs pi's full screen");

// leaving the session stops the clock and the listener
await handlers.session_start({ reason: "startup" }, ctx);
assert.equal(waiting().length, 1);
await handlers.session_shutdown({ reason: "quit" }, ctx);
assert.equal(waiting().length, 0);
assert.equal(keyPress, undefined);

// ---------- drawing saved recaps ----------

const render = (data: unknown) => renderers.recap({ type: "custom", customType: "recap", data }, { expanded: false }, theme);
assert.deepEqual(render(RECAP).render(100), [" ※ recap: Goal: an easy pi. Current task: the checklist, now added. Next: Want me to add the recap?"]);
assert.equal(render(undefined), undefined, "an entry without a recap in it draws nothing");
assert.equal(render({ goal: "only a goal" }), undefined);
settings = { outputPad: 0 };
assert.ok(render(RECAP).render(100)[0].startsWith("※ recap:"));
