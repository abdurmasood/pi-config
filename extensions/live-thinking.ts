/**
 * Live Thinking
 *
 * With hideThinkingBlock on, pi collapses every thinking block, even while
 * the model is still thinking. This shows the thinking as it streams, then
 * collapses it as soon as the model moves on (text, a tool call, or the end).
 * Click a collapsed block to open it again; ctrl+t still toggles all of them.
 * Collapsed blocks read "> Thought for 12s" and turn accent-colored on hover
 * (full-screen mode only; regular mode has no mouse). Times are saved in the session,
 * so they survive a resume; thinking from before this extension says "> Thought".
 *
 * Pi has no API for this, so it patches the assistant message component it
 * finds in the TUI tree. The class is found by shape, not imported, because
 * extensions get a different copy of the module than the running app.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PATCHED = Symbol.for("pi-config.live-thinking");
const WIDGET = "live-thinking-probe";
const ENTRY_TYPE = "live-thinking";
const SCREEN_HOOK = Symbol.for("pi-config.live-thinking.screen-hook");
const SCREEN_PATCHED = Symbol.for("pi-config.live-thinking.screen");
const INPUT_HOOK = Symbol.for("pi-config.live-thinking.input-hook");

type Block = { type: string; thinking?: string };
type Message = { content: Block[]; timestamp?: number };
type AssistantComponent = {
	thinkingVisibilityOverrides: Map<number, boolean>;
	hideThinkingBlock?: boolean;
	hiddenThinkingLabel?: string;
	contentContainer?: { children?: any[] };
	lastMessage?: Message;
	updateContent(message: Message, isStreaming?: boolean): void;
};
type Style = (text: string, hovered: boolean) => string;

/** Index of the last thinking run and whether the model is still writing it. */
export function activeThinkingRun(message: Message, isStreaming: boolean): { last: number; active: boolean } {
	let runs = 0;
	let lastRunEnd = -1;
	const blocks = message.content;
	for (let i = 0; i < blocks.length; i++) {
		if (blocks[i].type !== "thinking") continue;
		let nonEmpty = false;
		for (; i < blocks.length && blocks[i].type === "thinking"; i++) if (blocks[i].thinking?.trim()) nonEmpty = true;
		i--;
		if (nonEmpty) {
			runs++;
			lastRunEnd = i;
		}
	}
	return { last: runs - 1, active: isStreaming && runs > 0 && lastRunEnd === blocks.length - 1 };
}

const autoOpened = new WeakMap<object, number>();

/** Open the run being streamed; close it again once it's done (unless the user clicked it). */
export function applyLiveThinking(component: AssistantComponent, message: Message, isStreaming: boolean) {
	const overrides = component.thinkingVisibilityOverrides;
	const { last, active } = activeThinkingRun(message, isStreaming);
	const opened = autoOpened.get(component);

	if (opened !== undefined && (!active || opened !== last)) {
		if (overrides.get(opened) === false) overrides.delete(opened);
		autoOpened.delete(component);
	}
	if (active && !overrides.has(last)) {
		overrides.set(last, false);
		autoOpened.set(component, last);
	}
}

// ---------- timing ----------

/** Finished thinking times in ms, per message timestamp, one entry per run. */
export const durations = new Map<number, number[]>();
const starts = new Map<string, number>();

/** Start the clock when a run begins streaming; stop it once the model moves on. */
export function trackTiming(message: Message, isStreaming: boolean, now = Date.now()) {
	const ts = message.timestamp;
	if (ts === undefined) return;
	const { last, active } = activeThinkingRun(message, isStreaming);
	if (active && !starts.has(`${ts}:${last}`)) starts.set(`${ts}:${last}`, now);
	for (let i = 0; i <= last; i++) {
		const start = starts.get(`${ts}:${i}`);
		if (start === undefined || (active && i === last)) continue;
		const runs = durations.get(ts) ?? [];
		runs[i] = now - start;
		durations.set(ts, runs);
		starts.delete(`${ts}:${i}`);
	}
}

export function formatDuration(ms: number): string {
	const total = Math.max(1, Math.round(ms / 1000));
	const m = Math.floor(total / 60);
	return m ? `${m}m ${total % 60}s` : `${total}s`;
}

// ---------- hover ----------

/** The collapsed block under the mouse, if any. `hit` is set while a mouse move is being handled. */
export const hover: { current?: { component: AssistantComponent; run: number }; hit: boolean } = { hit: false };

function rerender(c?: AssistantComponent) {
	if (c?.lastMessage) c.updateContent(c.lastMessage);
}

export function setHover(next?: { component: AssistantComponent; run: number }) {
	const prev = hover.current;
	if (prev?.component === next?.component && prev?.run === next?.run) return;
	hover.current = next;
	rerender(prev?.component);
	if (next?.component !== prev?.component) rerender(next?.component);
}

/**
 * Pi only sends mouse moves to the component under the pointer, never a "leave".
 * So wrap the full-screen renderer: after each move, if no thought label took it, clear the hover.
 */
export function patchScreen(tui: any) {
	const proto = tui && Object.getPrototypeOf(tui);
	if (!proto || typeof proto.handleMouseEvent !== "function") return; // regular mode: no mouse
	proto[SCREEN_HOOK] = function (this: any, raw: { button?: number }, run: () => unknown) {
		hover.hit = false;
		const result = run();
		if (((raw?.button ?? 0) & 32) !== 0 && !hover.hit && hover.current) {
			setHover(undefined);
			this.requestRender?.();
		}
		return result;
	};
	// Wheel scrolls and the window losing focus move content without a mouse move: clear hover too.
	proto[INPUT_HOOK] = function (this: any, data: string) {
		if (!hover.current) return;
		if (data === "\x1b[O" || (typeof this.parseWheelEvent === "function" && this.parseWheelEvent(data))) {
			setHover(undefined);
			this.requestRender?.();
		}
	};
	if (proto[SCREEN_PATCHED]) return;
	const original = proto.handleMouseEvent;
	proto.handleMouseEvent = function (this: any, raw: any) {
		const hook = proto[SCREEN_HOOK];
		return hook ? hook.call(this, raw, () => original.call(this, raw)) : original.call(this, raw);
	};
	const originalInput = proto.handleViewportInput;
	if (typeof originalInput === "function") {
		proto.handleViewportInput = function (this: any, data: string) {
			try {
				proto[INPUT_HOOK]?.call(this, data);
			} catch {
				/* never break input */
			}
			return originalInput.call(this, data);
		};
	}
	proto[SCREEN_PATCHED] = true;
}

/** Swap pi's "Thinking..." on finished, collapsed runs for "> Thought for 12s". */
export function relabel(component: AssistantComponent, message: Message, isStreaming: boolean, style: Style) {
	if (!component.hiddenThinkingLabel?.trim()) return; // pi drops hidden runs entirely then
	const regions = (component.contentContainer?.children ?? []).filter(
		(c) => c && typeof c.onMouse === "function" && c.child,
	);
	const { last, active } = activeThinkingRun(message, isStreaming);
	const runs = message.timestamp === undefined ? undefined : durations.get(message.timestamp);
	regions.forEach((region, i) => {
		// Once the user clicks the run we opened, it's their call: don't auto-collapse it later.
		if (autoOpened.get(component) === i) {
			const onClick = region.onMouse;
			region.onMouse = (event: { type: string }) => {
				if (event.type === "click") autoOpened.delete(component);
				return onClick(event);
			};
		}
		const hidden = component.thinkingVisibilityOverrides.get(i) ?? component.hideThinkingBlock;
		if (!hidden || (active && i === last) || typeof region.child.setText !== "function") return;
		const ms = runs?.[i];
		const hovered = hover.current?.component === component && hover.current.run === i;
		region.child.setText(style(`> ${ms === undefined ? "Thought" : `Thought for ${formatDuration(ms)}`}`, hovered));
		const onMouse = region.onMouse;
		region.onMouse = (event: { type: string }) => {
			if (event.type !== "move") return onMouse(event);
			hover.hit = true;
			if (hovered) return { handled: true };
			setHover({ component, run: i });
			return { handled: true, render: true };
		};
	});
}

let labelStyle: Style = (t) => t;

const HOOKS = Symbol.for("pi-config.live-thinking.hooks");

/**
 * Wrap updateContent once. The wrapper calls whatever hooks are on the prototype,
 * so a /reload (which loads a fresh copy of this file) swaps the logic in place.
 */
export function patchPrototype(proto: any) {
	proto[HOOKS] = {
		before(c: AssistantComponent, message: Message, streaming: boolean) {
			trackTiming(message, streaming);
			applyLiveThinking(c, message, streaming);
		},
		after(c: AssistantComponent, message: Message, streaming: boolean) {
			relabel(c, message, streaming, labelStyle);
		},
	};
	if (proto[PATCHED]) return;
	const original = proto.updateContent;
	proto.updateContent = function (this: AssistantComponent & { isStreaming?: boolean }, message: Message, isStreaming?: boolean) {
		const hooks = proto[HOOKS];
		const streaming = isStreaming ?? this.isStreaming ?? false;
		const ok = !!message?.content && !!hooks;
		if (ok) hooks.before(this, message, streaming);
		const result = original.call(this, message, isStreaming);
		if (ok) hooks.after(this, message, streaming);
		return result;
	};
	proto[PATCHED] = true;
}

function isAssistantComponent(x: any): x is AssistantComponent {
	return x && x.thinkingVisibilityOverrides instanceof Map && typeof x.updateContent === "function";
}

const isComponent = (x: any) => x && typeof x === "object" && typeof x.render === "function";

/** Walk the component tree (children arrays and any component-valued fields, e.g. scroll views). */
function findAssistants(node: any, out: AssistantComponent[] = [], depth = 0, seen = new Set<object>()) {
	if (!node || typeof node !== "object" || depth > 10 || seen.has(node)) return out;
	seen.add(node);
	if (isAssistantComponent(node)) {
		out.push(node);
		return out;
	}
	for (const value of Object.values(node)) {
		const kids = Array.isArray(value) ? value.filter(isComponent) : isComponent(value) ? [value] : [];
		for (const child of kids) findAssistants(child, out, depth + 1, seen);
	}
	return out;
}

export default function (pi: ExtensionAPI) {
	let tui: any;
	let patched = false;

	function grabTui(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		const t = ctx.ui.theme as any;
		if (t?.fg) {
			const italic = (x: string) => (t.italic ? t.italic(x) : x);
			labelStyle = (text, hovered) => t.fg(hovered ? "accent" : "thinkingText", italic(text));
		}
		if (!tui) {
			ctx.ui.setWidget(WIDGET, (x: any) => {
				tui = x;
				return { render: () => [], invalidate() {} };
			});
			ctx.ui.setWidget(WIDGET, undefined);
		}
		patchScreen(tui);
	}

	function refreshAll() {
		if (!tui) return;
		for (const c of findAssistants({ children: [...(tui.children ?? [])] })) if (c.lastMessage) c.updateContent(c.lastMessage);
		tui.requestRender?.();
	}

	function tryPatch() {
		if (patched || !tui) return;
		// tui is a Proxy over {}: Object.values() sees nothing, so start from its children
		const found = findAssistants({ children: [...(tui.children ?? [])] });
		if (!found.length) return;
		patchPrototype(Object.getPrototypeOf(found[0]));
		patched = true;
		// Re-render what's already on screen with the patch applied
		for (const c of found) if (c.lastMessage) c.updateContent(c.lastMessage);
		tui.requestRender?.();
	}

	pi.on("session_start", async (_e, ctx) => {
		for (const e of ctx.sessionManager.getEntries() as any[]) {
			if (e.type === "custom" && e.customType === ENTRY_TYPE && typeof e.data?.ts === "number")
				durations.set(e.data.ts, e.data.runs ?? []);
		}
		grabTui(ctx);
		// On startup with an existing session, pi draws the old messages after session_start,
		// so there may be nothing to patch yet. Try again shortly after.
		for (const ms of [0, 50, 250, 1000]) setTimeout(() => (patched ? undefined : tryPatch()), ms).unref?.();
		if (patched) refreshAll();
		else tryPatch();
	});
	pi.on("message_start", async (_e, ctx) => {
		grabTui(ctx);
		tryPatch();
	});
	pi.on("message_update", async () => {
		tryPatch();
		if (tui) patchScreen(tui); // the user may have switched to full-screen since
	});
	pi.on("message_end", async (event) => {
		const msg = event.message as any;
		if (msg?.role !== "assistant" || typeof msg.timestamp !== "number") return;
		trackTiming(msg, false); // close any run still open (e.g. aborted)
		const runs = durations.get(msg.timestamp);
		if (runs?.length) pi.appendEntry(ENTRY_TYPE, { ts: msg.timestamp, runs });
	});
}
