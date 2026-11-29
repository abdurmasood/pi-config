/**
 * Quiet Tools ("less clutter")
 *
 * Tool rows show one line: the command or the file. Output, diffs and file
 * previews stay folded until you expand them with ctrl+o (every row) or a
 * click on the row (fullscreen mode).
 *
 * Only pi's built-in tools, codemode and MCP tools are folded; tools from
 * other extensions keep their own look. pi's renderers still run on every
 * update, so an expanded row shows exactly what pi shows without this file.
 */

import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Container, getCapabilities, hyperlink, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

const QUIET_TOOLS = new Set(["bash", "powershell", "read", "edit", "write", "grep", "find", "ls", "codemode"]);
const isQuiet = (toolName: string) => QUIET_TOOLS.has(toolName) || toolName.startsWith("mcp__");

// ---------- one-line headers ----------

/** A header in plain text. It is styled when drawn, after `detail` has been cut to fit. */
interface Header {
	/** "$", "read", "edit", ... */
	title: string;
	/** The command, path or pattern: the part that is cut when the line is too long. */
	detail: string;
	/** Which end of `detail` survives a cut: the start of a command, the end of a path. */
	keep: "start" | "end";
	/** Shown whole after the detail, e.g. " (+2 lines)". */
	note?: string;
	/** Draw title and detail as one command, the way pi draws `$ git log`. */
	command?: boolean;
	/** `file://` address the detail links to. */
	link?: string;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const oneLine = (value: string) => value.replace(/[\x00-\x1f\x7f]+/g, " ");
const lineCount = (n: number) => `${n} line${n === 1 ? "" : "s"}`;

/** A path the way it is shortest to read: inside the project, from home, or as given. */
function showPath(path: string, cwd: string): string {
	if (!isAbsolute(path)) return path;
	const fromCwd = relative(cwd, path);
	if (fromCwd === "") return ".";
	if (!fromCwd.startsWith("..") && !isAbsolute(fromCwd)) return fromCwd;
	const home = homedir();
	return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

/** Where a path argument points, for the link. Models sometimes write `~/x` or `@x`. */
function absolute(path: string, cwd: string): string {
	const plain = path.replace(/^@/, "");
	return plain === "~" || plain.startsWith("~/") ? join(homedir(), plain.slice(1)) : resolve(cwd, plain);
}

/** `:10-40` for a read of lines 10 to 40, like pi's own header. */
function lineRange(offset: unknown, limit: unknown): string {
	if (offset == null && limit == null) return "";
	const start = offset == null ? 1 : Number(offset);
	if (!Number.isFinite(start)) return "";
	if (limit == null) return `:${start}`;
	const count = Number(limit);
	return Number.isFinite(count) ? `:${start}-${start + count - 1}` : "";
}

function shell(prompt: string) {
	return (args: any): Header => {
		const lines = text(args?.command).trim().split("\n");
		const more = lines.slice(1).filter((line) => line.trim()).length;
		return { title: prompt, detail: lines[0] || "...", keep: "start", command: true, note: more ? ` (+${lineCount(more)})` : "" };
	};
}

function file(name: string, fallback = "") {
	return (args: any, cwd: string): Header => {
		const path = text(args?.file_path ?? args?.path) || fallback;
		if (!path) return { title: name, detail: "...", keep: "end" };
		return { title: name, detail: showPath(path, cwd), keep: "end", link: pathToFileURL(absolute(path, cwd)).href };
	};
}

function search(name: string, pattern: (args: any) => string) {
	return (args: any, cwd: string): Header => ({
		title: name,
		detail: `${pattern(args)} in ${showPath(text(args?.path) || ".", cwd)}${text(args?.glob) ? ` (${args.glob})` : ""}`,
		keep: "start",
	});
}

const HEADERS: Record<string, (args: any, cwd: string) => Header> = {
	bash: shell("$"),
	powershell: shell("PS>"),
	read: (args, cwd) => ({ ...file("read")(args, cwd), note: lineRange(args?.offset, args?.limit) }),
	edit: file("edit"),
	write: file("write"),
	ls: file("ls", "."),
	grep: search("grep", (args) => `/${text(args?.pattern)}/`),
	find: search("find", (args) => text(args?.pattern)),
	codemode: (args) => {
		const code = text(args?.code).trim();
		return { title: "codemode", detail: "", keep: "start", note: code ? ` script, ${lineCount(code.split("\n").length)}` : "" };
	},
};

/** Cut plain text to `room` columns, marking the cut with "…". */
function cut(value: string, room: number, keep: "start" | "end"): string {
	const width = visibleWidth(value);
	if (width <= room) return value;
	if (room <= 1) return room === 1 ? "…" : "";
	return keep === "end" ? `…${sliceByColumn(value, width - (room - 1), room - 1, true)}` : `${sliceByColumn(value, 0, room - 1, true)}…`;
}

/**
 * Draws a header on exactly one line. The text is cut before it is styled: pi's own
 * truncation resets all styling, which would end the row's background at the cut.
 */
class HeaderLine implements Component {
	private header: Header = { title: "", detail: "", keep: "start" };
	private theme?: Theme;

	set(header: Header, theme: Theme): void {
		this.header = header;
		this.theme = theme;
	}

	render(width: number): string[] {
		const theme = this.theme;
		if (!theme) return [];
		const w = Math.max(1, width);
		const title = oneLine(this.header.title);
		const strong = (value: string) => theme.fg("toolTitle", theme.bold(value));
		if (!this.header.detail) return [strong(cut(title, w, "start")) + theme.fg("muted", cut(oneLine(this.header.note ?? ""), w - visibleWidth(title), "start"))];

		// Keep the note only when the detail still has room to say something.
		let note = oneLine(this.header.note ?? "");
		let room = w - visibleWidth(title) - 1 - visibleWidth(note);
		if (room < 8) {
			note = "";
			room = w - visibleWidth(title) - 1;
		}
		if (room < 1) return [strong(cut(title, w, "start"))];

		const detail = cut(oneLine(this.header.detail), room, this.header.keep);
		if (this.header.command) return [strong(`${title} ${detail}`) + theme.fg("muted", note)];
		let shown = theme.fg("accent", detail);
		if (this.header.link && getCapabilities().hyperlinks) shown = hyperlink(shown, this.header.link);
		return [`${strong(title)} ${shown}${theme.fg("muted", note)}`];
	}

	invalidate(): void {}
}

// ---------- folding ----------

/** What one tool row remembers between renders, kept apart from the built-in renderers' own state. */
interface RowState {
	call?: Component;
	result?: Component;
	header?: HeaderLine;
	nothing?: Container;
}

function rowState(context: { state?: any }): RowState {
	const state = context.state ?? {};
	state.quietTools ??= {};
	return state.quietTools as RowState;
}

/**
 * Fold a tool's renderers. The original renderers are still called every time, with the
 * component they returned last, because some keep state between the two slots (a running
 * timer, the diff an edit shows in its header). Only what is shown changes.
 */
export function quiet(toolName: string, base: ToolRenderers): ToolRenderers {
	const header = HEADERS[toolName];
	const folded: ToolRenderers = { ...base };

	// Tools without a header here (MCP) already draw their call on one line.
	if (header) {
		folded.renderCall = (args, theme, context) => {
			const row = rowState(context);
			row.call = base.renderCall?.(args, theme, { ...context, lastComponent: row.call });
			if (context.expanded && row.call) return row.call;
			row.header ??= new HeaderLine();
			row.header.set(header(args, context.cwd ?? process.cwd()), theme);
			return row.header;
		};
	}

	const renderResult = base.renderResult;
	if (renderResult) {
		folded.renderResult = (result, options, theme, context) => {
			const row = rowState(context);
			row.result = renderResult(result, options, theme, { ...context, lastComponent: row.result });
			if (options.expanded) return row.result;
			row.nothing ??= new Container();
			return row.nothing;
		};
	}

	return folded;
}

export default function (pi: ExtensionAPI) {
	pi.registerToolRenderer((toolName, next) => {
		const base = next();
		return base && isQuiet(toolName) ? quiet(toolName, base) : base;
	});
}
