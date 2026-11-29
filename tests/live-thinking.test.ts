import assert from "node:assert/strict";
import { AssistantMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import liveThinking, { activeThinkingRun, durations, formatDuration, patchPrototype, trackTiming } from "../extensions/live-thinking.ts";

const think = (t: string) => ({ type: "thinking", thinking: t });
const text = (t: string) => ({ type: "text", text: t });

// ---------- run detection ----------

assert.deepEqual(activeThinkingRun({ content: [think("a")] }, true), { last: 0, active: true });
assert.deepEqual(activeThinkingRun({ content: [think("a")] }, false), { last: 0, active: false });
assert.deepEqual(activeThinkingRun({ content: [think("a"), text("x")] }, true), { last: 0, active: false });
assert.deepEqual(activeThinkingRun({ content: [think("a"), text("x"), think("b"), think("c")] }, true), { last: 1, active: true });
assert.deepEqual(activeThinkingRun({ content: [think("  ")] }, true), { last: -1, active: false });

// ---------- patching a fake pi component ----------

class FakeAssistant {
	thinkingVisibilityOverrides = new Map<number, boolean>();
	lastMessage: any;
	isStreaming = false;
	hidden: boolean[] = [];
	render() {
		return [];
	}
	updateContent(message: any, isStreaming = this.isStreaming) {
		this.lastMessage = message;
		this.isStreaming = isStreaming;
		const { last } = activeThinkingRun(message, false);
		this.hidden = Array.from({ length: last + 1 }, (_, i) => this.thinkingVisibilityOverrides.get(i) ?? true);
	}
}

const handlers: Record<string, Function> = {};
const saved: any[] = [];
const pi: any = { on: (e: string, f: Function) => (handlers[e] = f), appendEntry: (t: string, d: any) => saved.push({ type: "custom", customType: t, data: d }) };
liveThinking(pi);

const comp = new FakeAssistant();
// pi wraps the chat in a scroll view, so the component sits behind a non-`children` field
const realTui = { children: [{ render: () => [], viewport: { render: () => [], children: [comp] } }], requestRender() {} };
// pi gives extensions a Proxy over {} (like createInteractiveTuiReference), so own keys are empty
const tui = new Proxy({}, { get: (_t, p) => (realTui as any)[p] });
const ctx: any = { hasUI: true, sessionManager: { getEntries: () => [] }, ui: { setWidget: (_k: string, f: any) => f && f(tui) } };

await handlers.session_start({}, ctx);

const msg: any = { content: [think("step one")] };
comp.updateContent(msg, true);
assert.deepEqual(comp.hidden, [false], "open while thinking");

msg.content.push(text("answer"));
comp.updateContent(msg, true);
assert.deepEqual(comp.hidden, [true], "collapses when the answer starts");

msg.content.push(think("second thought"));
comp.updateContent(msg, true);
assert.deepEqual(comp.hidden, [true, false], "second run opens, first stays closed");

comp.updateContent(msg, false);
assert.deepEqual(comp.hidden, [true, true], "all closed when done");

// user clicked to open a finished block: leave it open
comp.thinkingVisibilityOverrides.set(0, false);
comp.updateContent(msg, false);
assert.deepEqual(comp.hidden, [false, true], "user-opened block stays open");

// user collapsed a block while it streams: don't reopen it
const comp2 = new FakeAssistant();
const m2: any = { content: [think("x")] };
comp2.updateContent(m2, true);
assert.deepEqual(comp2.hidden, [false]);
comp2.thinkingVisibilityOverrides.set(0, true);
m2.content[0].thinking = "x y";
comp2.updateContent(m2, true);
assert.deepEqual(comp2.hidden, [true], "user collapse respected");

// ---------- timing and "> Thought for" label ----------

assert.equal(formatDuration(200), "1s");
assert.equal(formatDuration(12_400), "12s");
assert.equal(formatDuration(125_000), "2m 5s");

const tm: any = { timestamp: 1000, content: [think("a")] };
trackTiming(tm, true, 0);
trackTiming(tm, true, 5_000);
tm.content.push(text("x"));
trackTiming(tm, true, 8_000);
assert.deepEqual(durations.get(1000), [8_000], "timed from first thought to the answer");

(initTheme as any)("dark");
patchPrototype(AssistantMessageComponent.prototype);
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "").trim();
const lines = (c: any) => c.render(60).map(strip).filter(Boolean);

const real: any = new AssistantMessageComponent(undefined, true);
const rm: any = { role: "assistant", timestamp: 2000, content: [think("Pondering")] };
real.updateContent(rm, true);
assert.deepEqual(lines(real), ["Pondering"], "live while thinking");
rm.content.push(text("Answer"));
real.updateContent(rm, false);
assert.deepEqual(lines(real), ["> Thought for 1s", "Answer"], "real timer, rounded up to 1s");

// resumed message with a saved time
durations.set(4000, [12_000]);
const resumed: any = new AssistantMessageComponent({ role: "assistant", timestamp: 4000, content: [think("x"), text("y")] } as any, true);
assert.deepEqual(lines(resumed), ["> Thought for 12s", "y"]);

// clicked open: full thinking, no label
resumed.thinkingVisibilityOverrides.set(0, false);
resumed.updateContent(resumed.lastMessage);
assert.deepEqual(lines(resumed), ["x", "y"]);

// message from before the extension: no time known
const old: any = new AssistantMessageComponent({ role: "assistant", timestamp: 3000, content: [think("x"), text("y")] } as any, true);
assert.deepEqual(lines(old), ["> Thought", "y"]);

// times are saved at message end and loaded on resume
await handlers.message_end({ message: { role: "assistant", timestamp: 1000, content: [] } });
assert.deepEqual(saved.at(-1).data, { ts: 1000, runs: [8_000] });
durations.clear();
await handlers.session_start({}, { ...ctx, sessionManager: { getEntries: () => saved } });
assert.deepEqual(durations.get(1000), [8_000]);

// ---------- hover ----------

import { hover, patchScreen, setHover } from "../extensions/live-thinking.ts";

class FakeScreen {
	renders = 0;
	target: any;
	handleMouseEvent(raw: any) {
		this.target?.onMouse({ type: raw.button & 32 ? "move" : "click", button: "left" });
	}
	requestRender() {
		this.renders++;
	}
}
patchScreen(new FakeScreen());
// give the extension a theme so hover has a visible color
await handlers.message_start({}, { ...ctx, ui: { ...ctx.ui, theme: { fg: (c: string, t: string) => `[${c}]${t}` } } });
durations.set(4000, [12_000]);
const screen = new FakeScreen();
const hv: any = new AssistantMessageComponent({ role: "assistant", timestamp: 4000, content: [think("x"), text("y")] } as any, true);
const region = () => hv.contentContainer.children.find((c: any) => typeof c.onMouse === "function");
const MOVE = { button: 35 };

screen.target = region();
screen.handleMouseEvent(MOVE);
assert.equal(hover.current?.component, hv, "hovered");
const hoveredLine = hv.render(60)[1];
screen.target = region();
screen.handleMouseEvent(MOVE);
assert.equal(hover.current?.component, hv, "still hovered while moving over it");

screen.target = undefined; // mouse moved to something else
screen.handleMouseEvent(MOVE);
assert.equal(hover.current, undefined, "unhovered on leave");
assert.equal(screen.renders, 1);
assert.notEqual(hv.render(60)[1], hoveredLine, "color changes back");
assert.equal(hoveredLine.trim(), "[accent]> Thought for 12s");
assert.equal(hv.render(60)[1].trim(), "[thinkingText]> Thought for 12s");

// ---------- fixes from review ----------

// wheel scroll and focus-out clear hover
class FakeScreen2 {
	renders = 0;
	handleMouseEvent() {}
	parseWheelEvent(data: string) {
		return data === "WHEEL" ? { direction: 1 } : undefined;
	}
	handleViewportInput(_data: string) {
		return { consume: true };
	}
	requestRender() {
		this.renders++;
	}
}
const screen2 = new FakeScreen2();
patchScreen(screen2);
for (const input of ["WHEEL", "\x1b[O"]) {
	setHover({ component: hv, run: 0 });
	screen2.handleViewportInput(input);
	assert.equal(hover.current, undefined, `hover cleared by ${JSON.stringify(input)}`);
}
setHover({ component: hv, run: 0 });
screen2.handleViewportInput("x");
assert.equal((hover as any).current?.component, hv, "plain keys leave hover alone");
setHover(undefined);

// clicking the block we opened while streaming makes it the user's: no auto-collapse later
const ck: any = new AssistantMessageComponent(undefined, true);
const cm: any = { role: "assistant", timestamp: 9000, content: [think("live")] };
ck.updateContent(cm, true);
const liveRegion = () => ck.contentContainer.children.find((c: any) => typeof c.onMouse === "function");
liveRegion().onMouse({ type: "click", button: "left" }); // collapse
liveRegion().onMouse({ type: "click", button: "left" }); // open again
cm.content.push(text("answer"));
ck.updateContent(cm, false);
assert.equal(strip(ck.render(60)[1]), "live", "stays open because the user opened it");
