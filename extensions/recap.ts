/**
 * Recap ("where was I?")
 *
 * After a break, two lines appear above the editor:
 *   Done: what was finished most recently
 *   Next: what is waiting now
 *
 * - shows after 10 minutes without a key press or agent activity, and when a
 *   session with history is opened
 * - /recap shows it right away
 * - goes away with your next message
 *
 * The session's model writes the two lines from the last few messages (text
 * only, no tool output): one small request per break, and only when the agent
 * has done something since the last recap.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

const NAME = "recap";
const IDLE_MS = 10 * 60 * 1000;
/** Let a reopened session draw itself before asking for the recap. */
const REOPEN_DELAY_MS = 1500;
/** How much of the conversation the model reads, newest first. */
const MAX_CHARS = 6000;
const MAX_MESSAGE_CHARS = 1200;
const MAX_LINE_CHARS = 100;

const SYSTEM =
	"You write a two-line reminder for someone returning to a work session after a break. " +
	"In the session they talk with an AI assistant that does the work. " +
	"Use plain everyday words, and the names the conversation uses for things.";
const ASK = [
	"Write exactly two lines and nothing else:",
	'Done: <what the assistant finished most recently. Name the thing first; do not start with "I" or "you". At most 12 words.>',
	'Next: <what is waiting on the user now. If the assistant asked a question, copy it, shortened, keeping its "I" or "me". At most 12 words.>',
].join("\n");

export interface Recap {
	done: string;
	next: string;
}

/** The text of a user or assistant message; thinking, tool calls and images are left out. */
function messageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

/** Long messages keep their start (the answer) and their end (the closing question). */
function clip(text: string): string {
	if (text.length <= MAX_MESSAGE_CHARS) return text;
	const head = Math.floor(MAX_MESSAGE_CHARS * 0.6);
	return `${text.slice(0, head)}\n[...]\n${text.slice(-(MAX_MESSAGE_CHARS - head))}`;
}

/** The last stretch of the conversation as plain text, oldest first. */
export function conversationTail(entries: readonly any[], maxChars = MAX_CHARS): string {
	const parts: string[] = [];
	let size = 0;
	for (let i = entries.length - 1; i >= 0 && size < maxChars; i--) {
		const message = entries[i]?.type === "message" ? entries[i].message : undefined;
		if (message?.role !== "user" && message?.role !== "assistant") continue;
		const text = messageText(message.content);
		if (!text) continue;
		const part = `${message.role === "user" ? "User" : "Assistant"}: ${clip(text)}`;
		parts.unshift(part);
		size += part.length;
	}
	return parts.join("\n\n");
}

/** Pull the two lines out of the model's reply. Undefined when it did not follow the format. */
export function parseRecap(reply: string): Recap | undefined {
	const line = (label: string) => {
		const found = reply.match(new RegExp(`^[ \\t*_#>-]*${label}[*_]*[ \\t]*:[*_]*[ \\t]*(.+)$`, "im"))?.[1] ?? "";
		const plain = found.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
		return plain.length > MAX_LINE_CHARS ? `${plain.slice(0, MAX_LINE_CHARS - 1).trimEnd()}…` : plain;
	};
	const done = line("Done");
	const next = line("Next");
	return done && next ? { done, next } : undefined;
}

/** Widget lines: what is waiting is the bright one. */
export function formatRecap(recap: Recap, theme: Pick<Theme, "fg" | "bold">): string[] {
	return [
		`${theme.fg("muted", "Done:")} ${theme.fg("muted", recap.done)}`,
		`${theme.fg("accent", "Next:")} ${theme.bold(theme.fg("text", recap.next))}`,
	];
}

/** Ask the session's model for the recap. A string is the reason there is none. */
async function writeRecap(ctx: ExtensionContext, signal: AbortSignal): Promise<Recap | string> {
	const conversation = conversationTail(ctx.sessionManager.getBranch());
	if (!conversation) return "there is nothing to recap yet";
	if (!ctx.model) return "no model is selected";

	const reply = await ctx.modelRegistry
		.streamSimple(
			ctx.model,
			{
				systemPrompt: SYSTEM,
				messages: [{ role: "user", content: `<conversation>\n${conversation}\n</conversation>\n\n${ASK}`, timestamp: Date.now() }],
			},
			{ maxTokens: 300, cacheRetention: "none", signal },
		)
		.result();
	if (reply.stopReason === "error" || reply.stopReason === "aborted") return reply.errorMessage ?? "the model did not answer";
	return parseRecap(messageText(reply.content)) ?? "the model's answer made no sense";
}

export default function (pi: ExtensionAPI) {
	let lastActivity = Date.now();
	/** Has the agent done anything since the last recap? */
	let fresh = false;
	let shown = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let request: AbortController | undefined;
	let stopListening: (() => void) | undefined;

	const hide = (ctx: ExtensionContext) => {
		request?.abort();
		request = undefined;
		if (shown) ctx.ui.setWidget(NAME, undefined);
		shown = false;
	};

	/** `asked` is true for /recap: then the wait and any failure are shown too. */
	const show = async (ctx: ExtensionContext, asked: boolean) => {
		request?.abort();
		const mine = (request = new AbortController());
		if (asked) {
			ctx.ui.setWidget(NAME, [ctx.ui.theme.fg("muted", "Recap: one moment…")]);
			shown = true;
		}
		const recap = await writeRecap(ctx, mine.signal).catch((error) => String(error?.message ?? error));
		if (request !== mine) return; // a newer recap or the next message took over
		request = undefined;
		if (typeof recap === "string") {
			if (asked) {
				ctx.ui.setWidget(NAME, undefined);
				shown = false;
				ctx.ui.notify(`No recap: ${recap}`, "warning");
			}
			return;
		}
		fresh = false;
		ctx.ui.setWidget(NAME, formatRecap(recap, ctx.ui.theme));
		shown = true;
	};

	const stopTimer = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
	};

	/** Check again after `delay`; `now` skips the idle wait (a session that was just reopened). */
	const watch = (ctx: ExtensionContext, delay: number, now = false) => {
		stopTimer();
		timer = setTimeout(() => {
			timer = undefined;
			const idle = Date.now() - lastActivity;
			if (!now && idle < IDLE_MS) return watch(ctx, IDLE_MS - idle);
			if (fresh && ctx.isIdle()) void show(ctx, false);
		}, delay);
		timer.unref?.();
	};

	pi.on("session_start", async (event, ctx) => {
		stopTimer();
		stopListening?.();
		stopListening = undefined;
		request?.abort();
		request = undefined;
		shown = false;
		fresh = false;
		lastActivity = Date.now();
		if (!ctx.hasUI) return;

		// Typing counts as being here, so the recap never pops up mid-sentence.
		if (ctx.mode === "tui") stopListening = ctx.ui.onTerminalInput(() => void (lastActivity = Date.now()));

		// Opening a session that already has work in it is the longest break of all.
		const reopened = event.reason === "startup" || event.reason === "resume";
		const hasWork = ctx.sessionManager.getBranch().some((entry: any) => entry.type === "message" && entry.message?.role === "assistant");
		if (reopened && hasWork) {
			fresh = true;
			watch(ctx, REOPEN_DELAY_MS, true);
		}
	});

	pi.on("agent_start", async () => {
		lastActivity = Date.now();
	});

	pi.on("agent_settled", async (_event, ctx) => {
		lastActivity = Date.now();
		if (!ctx.hasUI) return;
		fresh = true;
		watch(ctx, IDLE_MS);
	});

	// The next message means the user is back: the recap has done its job.
	pi.on("before_agent_start", async (event, ctx) => {
		lastActivity = Date.now();
		stopTimer();
		if (event.messageType === "user" && ctx.hasUI) hide(ctx);
	});

	pi.on("session_shutdown", async () => {
		stopTimer();
		stopListening?.();
		stopListening = undefined;
		request?.abort();
		request = undefined;
	});

	pi.registerCommand(NAME, {
		description: "Show a two-line recap: what was done and what is next",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			await show(ctx, true);
		},
	});
}
