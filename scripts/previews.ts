/**
 * Generates the README preview images (docs/*.svg) from the real extension code,
 * rendered with the colors of themes/black-mono.json.
 *
 * Run: ./scripts/previews.sh
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import askMode from "../extensions/ask-mode.ts";
import askUser, { createMenu } from "../extensions/ask-user.ts";
import checklist, { formatChecklist } from "../extensions/checklist.ts";
import contextFooter from "../extensions/context-footer.ts";
import { quiet } from "../extensions/quiet-tools.ts";
import { RecapNote } from "../extensions/recap.ts";
import stepGuide, { createGuide } from "../extensions/step-guide.ts";
import { layout } from "../extensions/shared/above-editor.ts";
import { widgetLines } from "../extensions/subagents.ts";

const OUT = process.env.OUT_DIR ?? "docs";
const THEME = process.env.THEME_FILE ?? "themes/black-mono.json";

// ---------- theme ----------

const themeJson = JSON.parse(readFileSync(THEME, "utf8"));
const resolve = (v: string): string => (v?.startsWith("#") ? v : themeJson.vars[v] ?? "#e0e0e0");
const color = (token: string) => resolve(themeJson.colors[token] ?? token);
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(";");
const theme = {
	fg: (token: string, text: string) => `\x1b[38;2;${rgb(color(token))}m${text}\x1b[39m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	italic: (text: string) => `\x1b[3m${text}\x1b[23m`,
	strikethrough: (text: string) => `\x1b[9m${text}\x1b[29m`,
};

const BG = themeJson.export?.pageBg ?? "#000000";
const CHROME = themeJson.export?.cardBg ?? "#121212";
const TEXT = color("text");

// ---------- ANSI -> spans -> SVG ----------

type Span = { text: string; fg: string; col: number; bold: boolean; italic: boolean; strike: boolean };

function parseAnsi(line: string): Span[] {
	const spans: Span[] = [];
	let fg = TEXT;
	let bold = false;
	let italic = false;
	let strike = false;
	let col = 0;
	for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
		const m = part.match(/^\x1b\[([0-9;]*)m$/);
		if (m) {
			// One sequence can carry several codes, e.g. "3;38;2;118;118;118" on a wrapped line.
			const codes = m[1].split(";");
			for (let i = 0; i < codes.length; i++) {
				const code = codes[i] || "0";
				if (code === "38" && codes[i + 1] === "2") {
					fg = `#${codes.slice(i + 2, i + 5).map((n) => (+n).toString(16).padStart(2, "0")).join("")}`;
					i += 4;
				} else if (code === "39") fg = TEXT;
				else if (code === "1") bold = true;
				else if (code === "22") bold = false;
				else if (code === "3") italic = true;
				else if (code === "23") italic = false;
				else if (code === "9") strike = true;
				else if (code === "29") strike = false;
				else if (code === "0") {
					fg = TEXT;
					bold = italic = strike = false;
				}
			}
			continue;
		}
		if (!part) continue;
		spans.push({ text: part, fg, col, bold, italic, strike });
		col += [...part].length;
	}
	return spans;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type Row = { line: string; bg?: string; gapBefore?: number };

const CW = 8.4; // char width at 14px
const LH = 22;
const PAD = 20;
const BAR = 34;

function svg(title: string, cols: number, rows: Row[]): string {
	const width = Math.round(cols * CW + PAD * 2);
	let y = BAR + PAD;
	const body: string[] = [];
	for (const row of rows) {
		y += row.gapBefore ?? 0;
		if (row.bg) body.push(`<rect x="${PAD - 8}" y="${y - 2}" width="${width - PAD * 2 + 16}" height="${LH}" fill="${row.bg}"/>`);
		const tspans = parseAnsi(row.line)
			.filter((s) => s.text.trim())
			.map((s) => `<tspan x="${(PAD + s.col * CW).toFixed(1)}" fill="${s.fg}"${s.bold ? ' font-weight="bold"' : ""}${s.italic ? ' font-style="italic"' : ""}${s.strike ? ' text-decoration="line-through"' : ""}>${esc(s.text)}</tspan>`)
			.join("");
		body.push(`<text y="${y + 15}">${tspans}</text>`);
		y += LH;
	}
	const height = y + PAD - 4;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<style>text{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;font-size:14px;white-space:pre}</style>
<rect width="${width}" height="${height}" rx="10" fill="${BG}" stroke="#2a2a2a"/>
<path d="M0 10a10 10 0 0 1 10-10h${width - 20}a10 10 0 0 1 10 10v${BAR - 10}h-${width}z" fill="${CHROME}"/>
<circle cx="18" cy="17" r="5.5" fill="#ff5f57"/><circle cx="36" cy="17" r="5.5" fill="#febc2e"/><circle cx="54" cy="17" r="5.5" fill="#28c840"/>
<text x="${width / 2}" y="22" text-anchor="middle" style="font-size:12px" fill="${color("dim")}">${esc(title)}</text>
${body.join("\n")}
</svg>
`;
}

// ---------- mocks ----------

function mockPi(extra: Record<string, unknown> = {}) {
	const handlers: Record<string, Function> = {};
	const shortcuts: Record<string, { handler: Function }> = {};
	const tools: Record<string, any> = {};
	const pi: any = {
		on: (e: string, f: Function) => (handlers[e] = f),
		registerShortcut: (k: string, o: any) => (shortcuts[k] = o),
		registerTool: (tool: any) => (tools[tool.name] = tool),
		registerCommand() {},
		appendEntry() {},
		getActiveTools: () => ["read", "bash", "edit", "write"],
		getAllTools: () => [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
		getThinkingLevel: () => "high",
		...extra,
	};
	return { pi, handlers, shortcuts, tools };
}

const messages = [
	{ role: "user", content: "x".repeat(60_000) },
	{ role: "assistant", content: [{ type: "text", text: "x".repeat(60_000) }, { type: "toolCall", name: "read", arguments: { path: "src" } }] },
	{ role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(160_000) }] },
	{ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "x".repeat(260_000) }] },
	{ role: "compactionSummary", summary: "x".repeat(30_000) },
];

function footer(opts: { pct: number; branch: string; statuses?: [string, string][] }) {
	const { pi, handlers, shortcuts } = mockPi();
	contextFooter(pi);
	let component: any;
	const ctx: any = {
		mode: "tui",
		cwd: "/Users/me/pnp",
		model: { id: "claude-opus-5-5", reasoning: true, contextWindow: 1_000_000 },
		getContextUsage: () => ({ tokens: opts.pct * 10_000, contextWindow: 1_000_000, percent: opts.pct }),
		getSystemPrompt: () => "x".repeat(50_000),
		sessionManager: { getLeafId: () => `leaf-${opts.pct}`, buildSessionProjection: () => ({ messages }) },
		ui: {
			setFooter: (f: Function) =>
				(component = f({ requestRender() {} }, theme, {
					getGitBranch: () => opts.branch,
					getExtensionStatuses: () => new Map(opts.statuses ?? []),
					onBranchChange: () => () => {},
				})),
		},
	};
	handlers.session_start({}, ctx);
	return { render: (w: number) => component.render(w) as string[], toggle: () => shortcuts["alt+c"].handler(ctx) };
}

async function askModeTranscript() {
	const { pi, handlers, shortcuts } = mockPi();
	askMode(pi);
	let status: string | undefined;
	const ctx: any = {
		hasUI: true,
		sessionManager: { getBranch: () => [] },
		ui: { theme, setStatus: (_k: string, v?: string) => (status = v), notify() {}, select: async () => "Run once" },
	};
	await handlers.session_start({}, ctx);
	await shortcuts["shift+tab"].handler(ctx);
	const blocked = await handlers.tool_call({ toolName: "edit", input: {} }, ctx);
	const blockedBash = await handlers.tool_call({ toolName: "bash", input: { command: "rm -rf dist" } }, ctx);
	return { status: status!, blocked: blocked.reason as string, blockedBash: blockedBash.reason as string };
}

// ---------- build ----------

const COLS = 84;
mkdirSync(OUT, { recursive: true });

// 1. Footer states
{
	const rows: Row[] = [
		{ line: theme.fg("dim", "under 50%") },
		{ line: footer({ pct: 8, branch: "main" }).render(COLS)[0] },
		{ line: theme.fg("dim", "50% and up"), gapBefore: 10 },
		{ line: footer({ pct: 58, branch: "main" }).render(COLS)[0] },
		{ line: theme.fg("dim", "80% and up"), gapBefore: 10 },
		{ line: footer({ pct: 87, branch: "feature/auth" }).render(COLS)[0] },
	];
	writeFileSync(join(OUT, "footer.svg"), svg("context footer", COLS, rows));
}

// 2. Context breakdown (alt+c)
{
	const f = footer({ pct: 64, branch: "main" });
	f.toggle();
	const [bar, legend] = f.render(COLS);
	writeFileSync(join(OUT, "context.svg"), svg("⌥C  context breakdown", COLS, [{ line: bar }, { line: legend }]));
}

// 3. Ask mode (illustrative transcript; strings come from the real extension)
{
	const t = await askModeTranscript();
	const wrap = (s: string, w: number) => s.match(new RegExp(`.{1,${w}}(\\s|$)`, "g"))!.map((l) => l.trimEnd());
	const errBg = color("toolErrorBg");
	const okBg = color("toolSuccessBg");
	const rows: Row[] = [
		{ line: theme.fg("toolTitle", "edit ") + theme.fg("accent", "src/app.ts"), bg: errBg },
		...wrap(t.blocked, COLS - 2).map((l) => ({ line: theme.fg("error", l), bg: errBg })),
		{ line: theme.fg("toolTitle", "$ ") + theme.fg("text", "rm -rf dist"), bg: errBg, gapBefore: 10 },
		...wrap(t.blockedBash, COLS - 2).map((l) => ({ line: theme.fg("error", l), bg: errBg })),
		{ line: theme.fg("toolTitle", "$ ") + theme.fg("text", "git log --oneline -2"), bg: okBg, gapBefore: 10 },
		{ line: theme.fg("toolOutput", "2a35f08 Minimal README"), bg: okBg },
		{ line: theme.fg("toolOutput", "3d396a6 Initial pi-config"), bg: okBg },
		{ line: theme.fg("warning", "Ask mode: `pnpm test` isn't a known read-only command"), gapBefore: 10 },
		{ line: theme.fg("text", "  pnpm test") },
		{ line: theme.fg("accent", "→ Run once") },
		{ line: theme.fg("muted", "  Block") },
		{ line: footer({ pct: 23, branch: "main", statuses: [["ask-mode", t.status]] }).render(COLS)[0], gapBefore: 14 },
	];
	writeFileSync(join(OUT, "ask-mode.svg"), svg("⇧Tab  ask mode", COLS, rows));
}

// 4. Ask user: the real menu, after pressing "2"
{
	const { pi, tools } = mockPi();
	askUser(pi);
	const question = "Which label design do you want?";
	const options = [{ label: "Arrow" }, { label: "Button", description: "Brackets make it look clickable" }, { label: "Pill" }];
	const menu = createMenu(question, options, theme as any, { matches: () => false } as any, () => {}, () => {});
	menu.handleInput!("2");
	const rows: Row[] = [
		{ line: tools.ask_user.renderCall({ question, options }, theme, { isPartial: true }).render(COLS)[0], bg: color("toolPendingBg") },
		...menu.render(COLS - 4).map((line, i) => ({ line, gapBefore: i === 0 ? 14 : 0 })),
	];
	writeFileSync(join(OUT, "ask-user.svg"), svg("pick, don't type", COLS, rows));
}

// 5. Checklist: the real plan and helpers block above a stand-in editor
{
	const { pi, tools } = mockPi();
	checklist(pi);
	const steps = ["Add the style file", "Update the installer", "Test it", "Push to GitHub"].map((text, i) => ({ text, done: i < 2 }));
	const helper = { id: 1, task: "", files: [], cwd: "/", status: "running" as const, toolCalls: 0, turns: 0, cost: 0, report: "", stderr: "" };
	const helpers = [
		{ ...helper, name: "check-the-installer", startedAt: 10_000, lastAction: "running a command" },
		{ ...helper, id: 2, name: "update-readme", startedAt: 85_000, lastAction: "editing README.md" },
	];
	const edge = theme.fg("border", "─".repeat(COLS - 4));
	const rows: Row[] = [
		{ line: tools.checklist.renderCall({ steps }, theme, { argsComplete: true }).render(COLS)[0], bg: color("toolSuccessBg") },
		...layout(
			{ label: theme.fg("dim", "Plan · 2 of 4"), lines: formatChecklist(steps, theme as any) },
			{ label: theme.fg("dim", "Helpers · 2 running"), lines: widgetLines(helpers, theme.fg, 130_000) },
			COLS,
		).map((line, i) => ({ line, gapBefore: i === 0 ? 14 : 0 })),
		{ line: edge, gapBefore: 8 },
		{ line: "" },
		{ line: edge },
		{ line: footer({ pct: 23, branch: "main" }).render(COLS)[0] },
	];
	writeFileSync(join(OUT, "checklist.svg"), svg("checklist", COLS, rows));
}

// 6. Quiet tools: the real one-line headers (row colors as pi draws finished and failed calls)
{
	const cwd = "/Users/me/pnp";
	const stub: any = { renderCall: () => new Text("", 0, 0), renderResult: () => new Text("", 0, 0) };
	const links = /\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
	const header = (tool: string, args: any) =>
		quiet(tool, stub).renderCall!(args, theme as any, { state: {}, expanded: false, cwd } as any).render(COLS - 2)[0].replace(links, "");
	const ok = color("toolSuccessBg");
	const rows: Row[] = [
		{ line: header("bash", { command: "git status --short" }), bg: ok },
		{ line: header("read", { path: `${cwd}/src/server/routes.ts` }), bg: ok, gapBefore: 10 },
		{ line: header("edit", { path: `${cwd}/src/server/routes.ts` }), bg: ok, gapBefore: 10 },
		{ line: header("bash", { command: "pnpm test\npnpm lint" }), bg: color("toolErrorBg"), gapBefore: 10 },
		{ line: theme.fg("dim", "⌃O or a click opens the output, diffs and file previews"), gapBefore: 14 },
	];
	writeFileSync(join(OUT, "quiet-tools.svg"), svg("⌃O  quiet tools", COLS, rows));
}

// 7. Step guide: the real screen, on its second step
{
	const { pi, tools } = mockPi();
	stepGuide(pi);
	const title = "Turn on dictation";
	const steps = [
		"Open System Settings.",
		"Click Keyboard in the list on the left.",
		"Scroll down to Dictation and switch it on.",
		"Press the microphone key and say a few words.",
	];
	const guide = createGuide(title, steps, 1, theme as any, { matches: () => false } as any, () => {}, () => {});
	const rows: Row[] = [
		{ line: tools.step_guide.renderCall({ title, steps }, theme, {}).render(COLS)[0], bg: color("toolPendingBg") },
		...guide.render(COLS - 4).map((line, i) => ({ line, gapBefore: i === 0 ? 14 : 0 })),
	];
	writeFileSync(join(OUT, "step-guide.svg"), svg("one step at a time", COLS, rows));
}

// 8. Recap: the real note, under a reply, so its quiet look shows next to normal text
{
	const recap = { goal: "make pi easy to read and use", task: "the pick menu, built and working", next: "Want me to build read aloud next?" };
	const rows: Row[] = [
		{ line: theme.fg("userMessageText", " add a pick menu"), bg: color("userMessageBg") },
		{ line: ` Done. ${theme.bold("The pick menu works.")} Run /reload to turn it on.`, gapBefore: 12 },
		{ line: "" },
		{ line: " Want me to build read aloud next?" },
		...new RecapNote(recap, theme as any).render(COLS - 4).map((line, i) => ({ line, gapBefore: i === 0 ? 22 : 0 })),
	];
	writeFileSync(join(OUT, "recap.svg"), svg("recap", COLS, rows));
}

// 9. Banner (README header): quiet, typographic
{
	const width = Math.round(COLS * CW + PAD * 2);
	const height = 200;
	const cx = width / 2;
	const banner = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<style>
.title{font-family:"SF Pro Display",-apple-system,BlinkMacSystemFont,"Inter","Helvetica Neue",Helvetica,Arial,sans-serif;font-size:44px;font-weight:200;letter-spacing:1px}
.tag{font-family:"SF Pro Text",-apple-system,BlinkMacSystemFont,"Inter","Helvetica Neue",Helvetica,Arial,sans-serif;font-size:10.5px;font-weight:500;letter-spacing:3.2px}
</style>
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="14" fill="${BG}" stroke="#1c1c1c"/>
<text x="${cx}" y="91" text-anchor="middle" class="title"><tspan fill="#f5f5f5">pi</tspan><tspan fill="${color("dim")}">-config</tspan></text>
<line x1="${cx - 14}" y1="115" x2="${cx + 14}" y2="115" stroke="${color("accent")}" stroke-width="1"/>
<text x="${cx}" y="141" text-anchor="middle" class="tag" fill="${color("dim")}">A SETUP FOR THE PI CODING AGENT</text>
</svg>
`;
	writeFileSync(join(OUT, "banner.svg"), banner);
}

console.log(`Wrote ${OUT}/footer.svg, context.svg, ask-mode.svg, ask-user.svg, checklist.svg, quiet-tools.svg, step-guide.svg, recap.svg, banner.svg`);
