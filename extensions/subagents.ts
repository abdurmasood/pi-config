/**
 * Background subagents
 *
 * Adds a `start_subagent` tool. The model hands a self-contained task to a
 * separate pi process with a fresh context window, and keeps working. When the
 * subagent finishes, its report arrives in the chat as a message, which wakes
 * the main agent if it is idle. So long jobs don't fill the main context.
 *
 * - a widget above the editor lists running subagents and what each is doing
 * - /subagents lists them and lets you stop one
 * - at most 4 run at once; subagents can't start their own subagents
 * - quitting or switching session stops them
 *
 * The child runs `pi --mode json -p --no-session` with the same model and
 * thinking level; we read its JSON event stream for progress and the report.
 * Process handling follows pi's own examples/extensions/subagent.
 */

import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const TOOL = "start_subagent";
const MESSAGE_TYPE = "subagent-result";
const WIDGET = "subagents";
const MAX_RUNNING = 4;
const MAX_REPORT_CHARS = 8000;
/** Set in the child's environment so it doesn't offer start_subagent itself. */
export const CHILD_ENV = "PI_CONFIG_SUBAGENT";

export const CHILD_PROMPT = [
	"You are a background subagent. Another agent gave you one task and is not watching you work.",
	"Nobody can answer questions, so make sensible choices yourself and mention them in your report.",
	"Only change the files your task names. Other agents may be editing the rest of the repo at the same time.",
	"Do not commit, push, or run any other version-control writes.",
	"When you finish, reply with a short report: what you changed (file by file), how you checked it, and anything left undone or uncertain.",
].join("\n");

export type Status = "running" | "done" | "failed" | "stopped";

export interface Run {
	id: number;
	name: string;
	task: string;
	files: string[];
	cwd: string;
	startedAt: number;
	endedAt?: number;
	status: Status;
	toolCalls: number;
	lastAction?: string;
	turns: number;
	cost: number;
	report: string;
	error?: string;
	stderr: string;
	stopRequested?: boolean;
	proc?: ChildProcess;
}

// ---------- pure helpers (tested) ----------

export function buildArgs(task: string, files: string[], model?: string, thinking?: string): string[] {
	const args = ["--mode", "json", "-p", "--no-session"];
	if (model) args.push("--model", model);
	if (thinking) args.push("--thinking", thinking);
	args.push("--append-system-prompt", CHILD_PROMPT);
	const owned = files.length ? `\n\nFiles you own (change only these): ${files.join(", ")}` : "";
	args.push(`Task: ${task}${owned}`);
	return args;
}

const short = (s: string, n: number) => {
	const one = s.replace(/\s+/g, " ").trim();
	return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** Plain-words description of a tool call, e.g. "editing a.ts" or "running a command". */
export function describeAction(tool: string, args: any): string {
	const p = args?.path ?? args?.file_path;
	const file = typeof p === "string" ? short(path.basename(p), 40) : "";
	if (tool === "read") return file ? `reading ${file}` : "reading";
	if (tool === "edit" || tool === "write") return file ? `editing ${file}` : "editing";
	if (tool === "bash") return "running a command";
	if (tool === "grep" || tool === "find" || tool === "ls") return "searching files";
	return `using ${tool}`;
}

const textOf = (message: any): string =>
	Array.isArray(message?.content)
		? message.content
				.filter((c: any) => c?.type === "text")
				.map((c: any) => c.text)
				.join("\n")
				.trim()
		: typeof message?.content === "string"
			? message.content.trim()
			: "";

/** Update a run from one JSON event of the child's stream. */
export function applyEvent(run: Run, event: any) {
	if (event?.type === "tool_execution_start") {
		run.toolCalls++;
		run.lastAction = describeAction(event.toolName, event.args);
	} else if (event?.type === "message_end" && event.message?.role === "assistant") {
		const m = event.message;
		run.turns++;
		run.cost += m.usage?.cost?.total ?? 0;
		const text = textOf(m);
		if (text) run.report = text;
		if (m.stopReason === "error") run.error = m.errorMessage || "The model returned an error";
	}
}

export function formatElapsed(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	const m = Math.floor(s / 60);
	return m ? `${m}m ${s % 60}s` : `${s}s`;
}

const STATUS_WORD: Record<Status, string> = { running: "is running", done: "finished", failed: "failed", stopped: "was stopped" };

/** What the main agent reads when a subagent ends. */
export function reportMessage(run: Run, now = Date.now()): string {
	const elapsed = formatElapsed((run.endedAt ?? now) - run.startedAt);
	const lines = [`Subagent "${run.name}" ${STATUS_WORD[run.status]} after ${elapsed} (${run.toolCalls} tool calls).`];
	if (run.status === "stopped") lines.push("The user stopped it. Its work may be half done.");
	if (run.error) lines.push(`Error: ${run.error}`);
	if (run.status === "failed" && run.stderr.trim()) lines.push(`Last output:\n${run.stderr.trim().slice(-1500)}`);
	let report = run.report || "(no report)";
	if (report.length > MAX_REPORT_CHARS) report = `${report.slice(0, MAX_REPORT_CHARS)}\n… (report cut short)`;
	lines.push("", "Its report:", report);
	if (run.status === "done") lines.push("", "Check its changes before telling the user the work is done.");
	return lines.join("\n");
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPIN_MS = 250;

/** "watch-model-round" -> "Watch model round". */
export const displayName = (name: string) => name.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Lines for the widget above the editor: a title, then one lined-up row per helper. */
export function widgetLines(runs: Run[], fg: (token: string, text: string) => string, now = Date.now(), bold = (s: string) => s): string[] {
	if (!runs.length) return [];
	const names = runs.map((r) => displayName(r.name));
	const nameWidth = Math.max(...names.map((n) => n.length));
	const times = runs.map((r) => formatElapsed(now - r.startedAt));
	const timeWidth = Math.max(...times.map((t) => t.length));
	const spin = SPINNER[Math.floor(now / SPIN_MS) % SPINNER.length];
	const rows = runs.map(
		(r, i) =>
			`${fg("accent", "┃")} ${fg("accent", spin)} ${fg("text", names[i].padEnd(nameWidth))}  ${fg("muted", times[i].padEnd(timeWidth))}  ${fg("dim", r.lastAction ?? "starting")}`,
	);
	return [`${bold(fg("text", "Helpers"))} ${fg("muted", `${runs.length} running`)}`, ...rows];
}

export function uniqueName(raw: string, taken: Set<string>): string {
	const base =
		raw
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 30) || "subagent";
	let name = base;
	for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
	return name;
}

/** How to start pi again (same approach as pi's subagent example). */
function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const bunVirtual = script?.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script ?? "");
	if (script && !bunVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	if (!/^(node|bun)(\.exe)?$/i.test(path.basename(process.execPath))) return { command: process.execPath, args };
	return { command: "pi", args };
}

// ---------- extension ----------

export type Spawner = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;

export default function (pi: ExtensionAPI, spawner: Spawner = (c, a, o) => spawn(c, a, { ...o, stdio: ["ignore", "pipe", "pipe"] })) {
	// A subagent must not start subagents of its own.
	if (process.env[CHILD_ENV]) return;

	const runs = new Map<number, Run>();
	let nextId = 1;
	let ui: ExtensionContext | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let alive = true;

	const running = () => [...runs.values()].filter((r) => r.status === "running");

	// Runs from child-process callbacks: anything that throws there would crash pi,
	// and a ctx from a replaced session throws on every getter. So stop when not alive, and catch.
	function render() {
		if (!alive) return;
		const list = running();
		try {
			if (ui?.hasUI) {
				const theme = ui.ui.theme;
				ui.ui.setWidget(
					WIDGET,
					list.length ? widgetLines(list, (t, s) => theme.fg(t as any, s), Date.now(), (s) => theme.bold(s)) : undefined,
				);
			}
		} catch {
			ui = undefined;
		}
		if (list.length && !ticker) {
			ticker = setInterval(render, SPIN_MS);
			ticker.unref?.();
		} else if (!list.length && ticker) {
			clearInterval(ticker);
			ticker = undefined;
		}
	}

	function finish(run: Run, code: number | null, signal: NodeJS.Signals | null, spawnError?: Error) {
		if (run.status !== "running") return;
		run.endedAt = Date.now();
		run.proc = undefined;
		if (run.stopRequested) run.status = "stopped";
		else if (spawnError) {
			run.status = "failed";
			run.error = `Could not start pi: ${spawnError.message}`;
		} else if (signal || code !== 0 || run.error) {
			run.status = "failed";
			run.error ||= signal ? `Stopped by signal ${signal}` : `pi exited with code ${code}`;
		} else run.status = "done";
		runs.delete(run.id);
		render();
		if (!alive) return;
		try {
			pi.sendMessage(
			{
				customType: MESSAGE_TYPE,
				content: reportMessage(run),
				display: true,
				details: {
					name: run.name,
					status: run.status,
					elapsedMs: run.endedAt - run.startedAt,
					toolCalls: run.toolCalls,
					cost: run.cost,
					report: run.report,
					error: run.error,
				},
			},
			// Wake the main agent if idle; if busy, it sees the report before its next step.
			{ triggerTurn: true, deliverAs: "steer" },
		);
		} catch {
			/* session went away; nobody to report to */
		}
	}

	function stop(run: Run) {
		if (run.status !== "running" || !run.proc) return;
		run.stopRequested = true;
		run.proc.kill("SIGTERM");
		const proc = run.proc;
		setTimeout(() => {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
		}, 5000).unref?.();
	}

	function start(task: string, files: string[], name: string, cwd: string, model?: string, thinking?: string): Run {
		const run: Run = {
			id: nextId++,
			name: uniqueName(name, new Set(running().map((r) => r.name))),
			task,
			files,
			cwd,
			startedAt: Date.now(),
			status: "running",
			toolCalls: 0,
			turns: 0,
			cost: 0,
			report: "",
			stderr: "",
		};
		runs.set(run.id, run);

		const inv = piInvocation(buildArgs(task, files, model, thinking));
		let proc: ChildProcess;
		try {
			proc = spawner(inv.command, inv.args, { cwd, env: { ...process.env, [CHILD_ENV]: "1" } });
		} catch (e) {
			finish(run, null, null, e instanceof Error ? e : new Error(String(e)));
			return run;
		}
		run.proc = proc;

		let buffer = "";
		const line = (l: string) => {
			if (!l.trim()) return;
			try {
				applyEvent(run, JSON.parse(l));
			} catch {
				/* not JSON */
			}
		};
		// utf8 decoding keeps multi-byte characters split across chunks intact
		proc.stdout?.setEncoding?.("utf8");
		proc.stderr?.setEncoding?.("utf8");
		proc.stdout?.on("data", (d: string) => {
			// Split only the new text, so a long line in many chunks isn't rescanned each time
			const lines = String(d).split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() ?? "";
			lines.forEach(line);
		});
		proc.stderr?.on("data", (d: string) => {
			run.stderr = (run.stderr + String(d)).slice(-4000);
		});
		const done = (code: number | null, signal: NodeJS.Signals | null) => {
			line(buffer);
			buffer = "";
			finish(run, code, signal);
		};
		proc.on("close", done);
		// "close" waits for stdout/stderr to close; a process the child left behind can hold them
		// open forever. So once the child has exited, give "close" 2s, then finish anyway.
		proc.on("exit", (code, signal) => {
			setTimeout(() => {
				if (run.status !== "running") return;
				proc.stdout?.destroy?.();
				proc.stderr?.destroy?.();
				done(code, signal);
			}, 2000).unref?.();
		});
		proc.on("error", (err) => finish(run, null, null, err));
		render();
		return run;
	}

	pi.on("session_start", async (_e, ctx) => {
		alive = true;
		ui = ctx;
		render();
	});
	pi.on("session_shutdown", async () => {
		// Clear the widget while ctx is still valid, then go quiet.
		try {
			if (ui?.hasUI) ui.ui.setWidget(WIDGET, undefined);
		} catch {
			/* already stale */
		}
		ui = undefined;
		alive = false;
		for (const r of running()) stop(r);
		if (ticker) clearInterval(ticker);
		ticker = undefined;
	});

	pi.registerTool({
		name: TOOL,
		label: "Subagent",
		description:
			"Start a background subagent: a separate pi process with a fresh context that does one task and reports back. " +
			"Returns at once; the report arrives later as a message.",
		promptSnippet: "Hand a self-contained task to a background subagent with its own context; its report comes back as a message",
		promptGuidelines: [
			`Use ${TOOL} for a self-contained chunk of implementation work (several files or many steps), so its reading and editing stay out of your context. Write the task so it stands alone: the goal, the files it owns, the constraints, and how to check the work.`,
			`Give each ${TOOL} task its own files. Never start two subagents that change the same file, and don't change a running subagent's files yourself.`,
			`After ${TOOL}, carry on with other work or end your turn; each report arrives as a message when the subagent finishes. Review its changes before telling the user the work is done.`,
		],
		parameters: Type.Object({
			name: Type.String({ description: "Short label, a few words, e.g. 'footer colors'" }),
			task: Type.String({ description: "The full, standalone instructions. The subagent sees nothing else from this chat." }),
			files: Type.Optional(
				Type.Array(Type.String(), { description: "Files or folders the subagent owns and may change" }),
			),
			cwd: Type.Optional(Type.String({ description: "Folder to work in, if not the current one" })),
		}),
		exposure: "model-only",

		async execute(_id, params, _signal, _onUpdate, ctx) {
			ui = ctx;
			if (running().length >= MAX_RUNNING)
				throw new Error(`${MAX_RUNNING} subagents are already running. Wait for one to report back.`);
			const task = params.task?.trim();
			if (!task) throw new Error("The task is empty.");
			const files = (params.files ?? []).map((f) => f.trim()).filter(Boolean);
			const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			const thinking = pi.getThinkingLevel?.();
			const cwd = params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd;
			const run = start(task, files, params.name ?? "", cwd, model, thinking);
			if (run.status === "failed") throw new Error(run.error ?? "Could not start the subagent.");
			const text = `Started subagent "${run.name}" in the background. Its report will arrive as a message when it finishes.${files.length ? ` Leave these files to it: ${files.join(", ")}.` : ""}`;
			return { content: [{ type: "text" as const, text }], details: { name: run.name } };
		},

		renderCall(args, theme) {
			const name = typeof args?.name === "string" && args.name ? args.name : "...";
			return new Text(theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("muted", `started: ${name}`), 0, 0);
		},
		renderResult(result, _o, theme, context) {
			if (!context.isError) return new Text("", 0, 0);
			const first = result.content[0];
			return new Text(theme.fg("error", first?.type === "text" ? first.text : "Could not start the subagent"), 0, 0);
		},
	});

	pi.registerMessageRenderer(MESSAGE_TYPE, (message: any, options: any, theme: any) => {
		const d = message.details ?? {};
		const icon = d.status === "done" ? theme.fg("success", "✓") : d.status === "stopped" ? theme.fg("warning", "■") : theme.fg("error", "✗");
		const word = STATUS_WORD[d.status as Status] ?? "ended";
		const stats = [formatElapsed(d.elapsedMs ?? 0), `${d.toolCalls ?? 0} tool calls`];
		if (d.cost) stats.push(`$${d.cost.toFixed(2)}`);
		let text = `${icon} ${theme.bold(`subagent ${d.name ?? ""} ${word}`)} ${theme.fg("muted", `· ${stats.join(" · ")}`)}`;
		if (d.error) text += `\n${theme.fg("error", d.error)}`;
		const report: string = (d.report ?? "").trim();
		if (report) {
			const lines = report.split("\n");
			const shown = options?.expanded ? lines : lines.slice(0, 4);
			text += `\n${theme.fg("muted", shown.join("\n"))}`;
			if (!options?.expanded && lines.length > shown.length) {
				const hint = options?.keyHint ? options.keyHint("app.tools.expand", "to see the full report") : "";
				text += `\n${theme.fg("dim", `… ${lines.length - shown.length} more lines ${hint}`.trim())}`;
			}
		}
		return new Text(text, options?.outputPad ?? 1, 0);
	});

	pi.registerCommand("subagents", {
		description: "List running subagents and stop one",
		handler: async (_args, ctx) => {
			const list = running();
			if (!list.length) {
				ctx.ui.notify("No subagents running", "info");
				return;
			}
			const labels = list.map((r) => `${r.name} · ${formatElapsed(Date.now() - r.startedAt)} · ${r.lastAction ?? "starting"}`);
			const choice = await ctx.ui.select("Running subagents. Pick one to stop it.", [...labels, "Stop all", "Close"]);
			if (!choice || choice === "Close") return;
			const targets = choice === "Stop all" ? list : list.filter((_r, i) => labels[i] === choice);
			targets.forEach(stop);
			ctx.ui.notify(`Stopping ${targets.length === 1 ? targets[0].name : `${targets.length} subagents`}`, "info");
		},
	});
}
