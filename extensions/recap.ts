/**
 * Recap ("where was I?")
 *
 * After a break, a quiet note appears in the chat:
 *   ※ recap: Goal: ... Current task: ... Next: ...
 * It is grey and slanted, so the replies around it stay the brighter text.
 *
 * - shows after 5 minutes without a key press or agent activity, and when a
 *   session with history is opened
 * - /recap shows it right away
 * - only when the agent has said something since the last recap
 *
 * The session's model writes it from the first request and the last few
 * messages (text only, no tool output), in one small request. The note is
 * saved with the session but never sent back to the model.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const NAME = "recap";
const IDLE_MS = 5 * 60 * 1000;
/** Let a reopened session draw itself before asking for the recap. */
const REOPEN_DELAY_MS = 1500;
/** How much of the conversation the model reads, newest first. */
const MAX_CHARS = 6000;
const MAX_MESSAGE_CHARS = 1200;
const MAX_PART_CHARS = 110;

const SYSTEM =
	"You write a short reminder for someone returning to a work session after a break. " +
	"In the session they talk with an AI assistant that does the work. " +
	"Use plain everyday words, and the names the conversation uses for things.";
const ASK = [
	"Write these lines and nothing else:",
	"Goal: <what the user is trying to get done overall. At most 12 words. Leave this line out if the conversation does not say.>",
	'Current task: <what is being worked on right now, or was just finished. Name the thing first; do not start with "I" or "you". At most 14 words.>',
	'Next: <what is waiting on the user now. If the assistant asked a question, copy it, shortened, keeping its "I" or "me". At most 12 words.>',
].join("\n");

export interface Recap {
	/** What the whole session is for. Left out when the model gave none. */
	goal?: string;
	task: string;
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

const spoken = (entry: any, role: string): string => (entry?.type === "message" && entry.message?.role === role ? messageText(entry.message.content) : "");

/** Long messages keep their start (the answer) and their end (the closing question). */
function clip(text: string): string {
	if (text.length <= MAX_MESSAGE_CHARS) return text;
	const head = Math.floor(MAX_MESSAGE_CHARS * 0.6);
	return `${text.slice(0, head)}\n[...]\n${text.slice(-(MAX_MESSAGE_CHARS - head))}`;
}

/**
 * What the model reads: the last stretch of the conversation as plain text, oldest first,
 * and before it the very first request, which usually says what the session is for.
 */
export function conversationTail(entries: readonly any[], maxChars = MAX_CHARS): string {
	const parts: string[] = [];
	let size = 0;
	let oldest = entries.length;
	for (let i = entries.length - 1; i >= 0 && size < maxChars; i--) {
		const user = spoken(entries[i], "user");
		const text = user || spoken(entries[i], "assistant");
		if (!text) continue;
		const part = `${user ? "User" : "Assistant"}: ${clip(text)}`;
		parts.unshift(part);
		size += part.length;
		oldest = i;
	}
	const first = entries.findIndex((entry) => spoken(entry, "user"));
	if (first >= 0 && first < oldest) parts.unshift(`User, at the start: ${clip(spoken(entries[first], "user"))}\n\n[... later ...]`);
	return parts.join("\n\n");
}

/** Has the agent said anything since the last recap? Without that a new one would only repeat the old. */
export function hasNews(entries: readonly any[]): boolean {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i]?.type === "custom" && entries[i].customType === NAME) return false;
		if (spoken(entries[i], "assistant")) return true;
	}
	return false;
}

/** Pull the parts out of the model's reply. Undefined when it did not follow the format. */
export function parseRecap(reply: string): Recap | undefined {
	const part = (label: string) => {
		const found = reply.match(new RegExp(`^[ \\t*_#>-]*${label}[*_]*[ \\t]*:[*_]*[ \\t]*(.+)$`, "im"))?.[1] ?? "";
		const plain = found.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
		return plain.length > MAX_PART_CHARS ? `${plain.slice(0, MAX_PART_CHARS - 1).trimEnd()}…` : plain;
	};
	const goal = part("Goal");
	const task = part("Current task");
	const next = part("Next");
	if (!task || !next) return undefined;
	return goal ? { goal, task, next } : { task, next };
}

/** The recap as one paragraph: "Goal: ... Current task: ... Next: ..." */
export function recapText(recap: Recap): string {
	const sentence = (label: string, text?: string) => (text ? `${label}: ${/[.?!…]$/.test(text) ? text : `${text}.`}` : "");
	return [sentence("Goal", recap.goal), sentence("Current task", recap.task), sentence("Next", recap.next)].filter(Boolean).join(" ");
}

/**
 * The note in the chat. Grey and slanted, with the lines after the first tucked under the text:
 *   ※ recap: Goal: ...
 *     Next: ...
 */
export class RecapNote implements Component {
	constructor(
		private readonly recap: Recap,
		private readonly theme: Pick<Theme, "fg" | "bold" | "italic">,
		private readonly pad = 1,
	) {}

	render(width: number): string[] {
		const { theme } = this;
		const quiet = (text: string) => theme.fg("dim", theme.italic(text));
		const body = `${theme.bold("recap:")} ${recapText(this.recap)}`;
		const margin = " ".repeat(width > this.pad * 2 + 10 ? this.pad : 0);
		const room = width - margin.length * 2 - 2;
		if (room < 1) return wrapTextWithAnsi(quiet(body), Math.max(1, width));
		return wrapTextWithAnsi(quiet(body), room).map((line, i) => margin + (i === 0 ? theme.fg("dim", "※ ") : "  ") + line);
	}

	invalidate(): void {}
}

/** Ask the session's model for the recap. A string is the reason there is none. */
async function writeRecap(ctx: ExtensionContext, signal: AbortSignal): Promise<Recap | string> {
	if (!ctx.model) return "no model is selected";
	const conversation = conversationTail(ctx.sessionManager.getBranch());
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
	let timer: ReturnType<typeof setTimeout> | undefined;
	let request: AbortController | undefined;
	let stopListening: (() => void) | undefined;

	pi.registerEntryRenderer<Recap>(NAME, (entry, _options, theme) => {
		if (!entry.data?.task || !entry.data.next) return undefined;
		let pad = 1;
		try {
			if ((pi.getSettings() as { outputPad?: number }).outputPad === 0) pad = 0;
		} catch {
			// settings are not ready yet: keep pi's default
		}
		return new RecapNote(entry.data, theme, pad);
	});

	const cancel = (ctx?: ExtensionContext) => {
		if (!request) return;
		request.abort();
		request = undefined;
		ctx?.ui.setWidget(NAME, undefined);
	};

	/** `asked` is true for /recap: then the wait and the reason for no recap are shown too. */
	const write = async (ctx: ExtensionContext, asked: boolean) => {
		const branch = ctx.sessionManager.getBranch();
		if (!hasNews(branch)) {
			const hadOne = branch.some((entry: any) => entry.type === "custom" && entry.customType === NAME);
			if (asked) ctx.ui.notify(hadOne ? "Nothing new since the last recap" : "Nothing to recap yet", "info");
			return;
		}
		cancel(ctx);
		const mine = (request = new AbortController());
		if (asked) ctx.ui.setWidget(NAME, [ctx.ui.theme.fg("dim", "※ recap: one moment…")]);
		const recap = await writeRecap(ctx, mine.signal).catch((error) => String(error?.message ?? error));
		if (request !== mine) return; // a newer recap or the next message took over
		request = undefined;
		if (asked) ctx.ui.setWidget(NAME, undefined);
		if (typeof recap !== "string") pi.appendEntry(NAME, recap);
		else if (asked) ctx.ui.notify(`No recap: ${recap}`, "warning");
	};

	const stopTimer = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
	};

	/** Check again after `delay`; `now` skips the quiet wait (a session that was just reopened). */
	const watch = (ctx: ExtensionContext, delay: number, now = false) => {
		stopTimer();
		timer = setTimeout(() => {
			timer = undefined;
			const idle = Date.now() - lastActivity;
			if (!now && idle < IDLE_MS) return watch(ctx, IDLE_MS - idle);
			if (ctx.isIdle()) void write(ctx, false);
		}, delay);
		timer.unref?.();
	};

	pi.on("session_start", async (event, ctx) => {
		stopTimer();
		stopListening?.();
		stopListening = undefined;
		cancel();
		lastActivity = Date.now();
		// The note is drawn in the chat, so there is nothing to show without the full screen.
		if (ctx.mode !== "tui") return;

		// Typing counts as being here, so the recap never appears mid-sentence.
		stopListening = ctx.ui.onTerminalInput(() => void (lastActivity = Date.now()));

		// Opening a session that already has work in it is the longest break of all.
		if (!hasNews(ctx.sessionManager.getBranch())) return;
		const reopened = event.reason === "startup" || event.reason === "resume";
		watch(ctx, reopened ? REOPEN_DELAY_MS : IDLE_MS, reopened);
	});

	pi.on("agent_start", async () => {
		lastActivity = Date.now();
	});

	pi.on("agent_settled", async (_event, ctx) => {
		lastActivity = Date.now();
		if (ctx.mode === "tui") watch(ctx, IDLE_MS);
	});

	// The next message means the user is back: a recap still being written is too late.
	pi.on("before_agent_start", async (_event, ctx) => {
		lastActivity = Date.now();
		stopTimer();
		cancel(ctx.hasUI ? ctx : undefined);
	});

	pi.on("session_shutdown", async () => {
		stopTimer();
		stopListening?.();
		stopListening = undefined;
		cancel();
	});

	pi.registerCommand(NAME, {
		description: "Add a short recap to the chat: the goal, the current task and what is next",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				if (ctx.hasUI) ctx.ui.notify("The recap needs pi's full screen", "warning");
				return;
			}
			await write(ctx, true);
		},
	});
}
