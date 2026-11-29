/**
 * Ask Mode
 *
 * Toggle with shift+tab (or alt+r, /ask). While on:
 * (shift+tab is freed by moving app.thinking.cycle to alt+t in ~/.pi/agent/keybindings.json)
 * - edit / write are blocked
 * - read / grep / find / ls run normally
 * - bash: known writes are blocked; scripts/build tools and CLI calls that
 *   look like changes ask first; everything else runs without asking
 * - codemode runs (the tools it calls are checked one by one)
 * - any other tool asks you first (with "always allow this session")
 *
 * The tool list sent to the model is left unchanged (keeps the prompt cache
 * warm); instead the model gets a short notice with each prompt.
 * State is saved in the session, so resuming keeps the mode.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY_TYPE = "ask-mode";
const LEGACY_ENTRY_TYPE = "read-only-mode";
// codemode is safe: every tool it calls goes through this same check
const ALWAYS_ALLOWED_TOOLS = new Set(["read", "grep", "find", "ls", "codemode"]);
// start_subagent: a subagent runs outside ask mode and could change files
const ALWAYS_BLOCKED_TOOLS = new Set(["edit", "write", "start_subagent"]);
const SHELL_TOOLS = new Set(["bash"]);
// pi-config's own tools that only draw UI (ask-user.ts, checklist.ts, step-guide.ts)
const UI_TOOLS = new Set(["ask_user", "checklist", "step_guide"]);

// ---------- bash classification ----------

type Verdict = { kind: "allow" } | { kind: "ask"; why: string } | { kind: "block"; why: string };

// Known read-only commands (checked before the generic rules below)
const SAFE_COMMANDS = new Set([
	"cat", "head", "tail", "less", "more", "wc", "sort", "uniq", "diff", "cmp", "comm", "file", "stat",
	"du", "df", "tree", "which", "whereis", "type", "pwd", "echo", "printf", "ls", "eza", "exa",
	"find", "fd", "grep", "egrep", "fgrep", "rg", "ag", "jq", "yq", "awk", "sed", "cut", "tr", "column",
	"nl", "basename", "dirname", "realpath", "readlink", "date", "cal", "whoami", "id", "uname",
	"printenv", "ps", "uptime", "bat", "xxd", "hexdump", "od", "strings", "md5", "md5sum", "shasum",
	"sha256sum", "tokei", "cloc", "cd", "true", "false", "test", "[", "sleep", "seq", "tac", "rev",
	"fold", "fmt", "expand", "unexpand", "paste", "join", "lsof", "otool", "nm", "plutil",
]);

// Run code we can't inspect (scripts, build tools, package scripts): ask
const SCRIPT_RUNNERS = new Set([
	"node", "nodejs", "deno", "bun", "tsx", "ts-node", "npx", "pnpx", "bunx", "npm", "pnpm", "yarn",
	"python", "python2", "python3", "ipython", "ruby", "perl", "php", "lua", "java", "swift", "osascript",
	"bash", "sh", "zsh", "fish", "dash", "ksh", "eval", "exec", "source", ".",
	"make", "cmake", "ninja", "just", "task", "gradle", "gradlew", "mvn",
]);

// Commands that run the command given in their arguments: check that command instead
const WRAPPERS = new Set(["time", "nice", "nohup", "timeout", "caffeinate", "command", "env"]);

// Subcommand words that usually change something, for CLIs we don't know (gh, orca, railway, pi, ...)
const MUTATING_VERBS = new Set([
	"create", "new", "add", "delete", "del", "remove", "rm", "destroy", "drop", "update", "upgrade",
	"set", "unset", "edit", "write", "put", "post", "patch", "apply", "deploy", "publish", "release",
	"push", "pull", "merge", "commit", "close", "reopen", "comment", "review", "approve", "cancel",
	"rerun", "enable", "disable", "archive", "rename", "fork", "clone", "sync", "import", "upload",
	"install", "uninstall", "link", "unlink", "login", "logout", "init", "reset", "kill", "stop",
	"start", "restart", "up", "down", "run", "exec", "send", "mv", "cp", "move", "copy", "restore",
	"lock", "unlock", "transfer", "ready", "spawn", "open",
]);

const GIT_READ = new Set([
	"status", "log", "diff", "show", "blame", "grep", "describe", "shortlog", "reflog", "rev-parse",
	"rev-list", "ls-files", "ls-tree", "ls-remote", "cat-file", "merge-base", "name-rev", "whatchanged",
	"for-each-ref", "show-ref", "count-objects", "check-ignore", "var", "help",
]);
const GIT_WRITE = new Set([
	"add", "commit", "push", "pull", "fetch", "merge", "rebase", "reset", "checkout", "switch", "restore",
	"clean", "cherry-pick", "revert", "init", "clone", "rm", "mv", "apply", "am", "gc", "prune", "notes",
	"bisect", "update-ref", "symbolic-ref", "update-index", "submodule", "sparse-checkout", "lfs",
	"maintenance", "replace", "filter-branch", "filter-repo", "repack", "pack-refs", "write-tree",
	"commit-tree", "hash-object", "fast-import", "mktag", "mktree", "read-tree", "checkout-index",
]);

// GitButler: only these subcommands are read-only
const BUT_READ = new Set(["status", "diff", "show", "help", "completions"]);

const PKG_READ = /^(npm|pnpm|yarn|bun)\s+(ls|list|why|view|info|outdated|audit|-v|--version|config\s+get)\b/;
const VERSION_CHECK = /^\S+\s+(--version|-v|-V|version|--help|-h|help)\s*$/;

// Commands that change files or the system. Matched by command name (see classifyWords),
// not anywhere in the text, so a path like ~/.pi/agent/install/ isn't mistaken for `install`.
const DESTRUCTIVE_COMMANDS = new Set([
	"rm", "rmdir", "mv", "cp", "mkdir", "touch", "chmod", "chown", "chgrp", "ln", "tee", "truncate", "dd",
	"shred", "install", "unlink", "rsync", "sudo", "su", "doas", "kill", "pkill", "killall", "reboot",
	"shutdown", "launchctl", "systemctl",
]);

// Shell keywords that can come before a command: `if rm x; then rm y; fi`
const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "("]);

const DESTRUCTIVE = [
	/\bsed\b[^|;&]*\s-i/,
	/\bperl\b[^|;&]*\s-[a-z]*i/,
	/\bfind\b[^|;&]*\s-(delete|fprint\w*|fls)\b/,
	/\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|switch|restore|clean|cherry-pick|revert|init|clone|rm|mv|apply|am)\b/,
	/\b(npm|pnpm|yarn|bun)\s+(i|install|add|remove|rm|uninstall|update|up|upgrade|ci|link|unlink|publish|create|init)\b/,
	/\b(pip3?|uv|poetry|cargo|go|gem|brew|apt|apt-get)\s+(install|uninstall|remove|add|upgrade|update|build|run|get)\b/,
];

const EDITORS = /^(vi|vim|nvim|nano|emacs|code|subl|open)$/;

function classifyGit(args: string[]): Verdict {
	// skip global options: -C <path>, -c <k=v>, --no-pager, ...
	let i = 0;
	while (i < args.length && args[i].startsWith("-")) i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
	const sub = args[i];
	const rest = args.slice(i + 1);
	const positional = rest.filter((a) => !a.startsWith("-"));
	const has = (...flags: string[]) => rest.some((a) => flags.includes(a));

	if (!sub) return { kind: "allow" };
	if (GIT_READ.has(sub)) return { kind: "allow" };
	if (GIT_WRITE.has(sub)) return { kind: "block", why: `\`git ${sub}\` modifies the repo` };
	switch (sub) {
		case "branch":
			if (has("-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "-u", "--set-upstream-to"))
				return { kind: "block", why: "`git branch` with a modifying flag" };
			return positional.length === 0 || has("--contains", "--merged", "--no-merged", "--list", "-l")
				? { kind: "allow" }
				: { kind: "block", why: "`git branch <name>` creates a branch" };
		case "tag":
			return positional.length === 0 || has("-l", "--list", "--contains")
				? { kind: "allow" }
				: { kind: "block", why: "`git tag <name>` creates a tag" };
		case "remote":
			return positional.length === 0 || ["show", "get-url"].includes(positional[0])
				? { kind: "allow" }
				: { kind: "block", why: `\`git remote ${positional[0]}\` changes remotes` };
		case "config":
			return has("--get", "--get-all", "--get-regexp", "--list", "-l") || positional.length <= 1
				? { kind: "allow" }
				: { kind: "block", why: "`git config <key> <value>` changes config" };
		case "stash":
			return ["list", "show"].includes(positional[0])
				? { kind: "allow" }
				: { kind: "block", why: "`git stash` changes the working tree" };
		case "worktree":
			return positional[0] === "list" ? { kind: "allow" } : { kind: "block", why: "`git worktree` changes worktrees" };
		default:
			// Other git subcommands (cherry, range-diff, ...) only read
			return { kind: "allow" };
	}
}

function classifyBut(args: string[]): Verdict {
	const positional = args.filter((a) => !a.startsWith("-"));
	const [sub, sub2] = positional;
	if (!sub || BUT_READ.has(sub)) return { kind: "allow" };
	if (sub === "oplog" && (!sub2 || ["list", "show"].includes(sub2))) return { kind: "allow" };
	if ((sub === "branch" || sub === "worktree") && (sub2 === "list" || sub2 === "show")) return { kind: "allow" };
	if (sub === "pr" && (sub2 === "list" || sub2 === "show" || sub2 === "view")) return { kind: "allow" };
	if (sub === "config" && (!sub2 || sub2 === "list" || sub2 === "get")) return { kind: "allow" };
	return { kind: "block", why: `\`but ${sub}\` modifies the repo` };
}

/** Drop heredoc bodies and quoted string contents so their text isn't parsed as commands. */
function blankQuotes(cmd: string): string {
	return cmd
		.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, "<<$2$3")
		.replace(/'[^']*'/g, "''")
		.replace(/"(?:\\.|[^"\\])*"/g, '""');
}

/** Commands inside $(...), `...`, <(...) — taken from the raw text, so quotes can't hide them. */
function substitutions(cmd: string): string[] {
	const found: string[] = [];
	let s = cmd;
	let prev: string;
	do {
		prev = s;
		s = s
			.replace(/[$<>]\(([^()]*)\)/g, (_m, inner: string) => (found.push(inner), "SUBST"))
			.replace(/`([^`]*)`/g, (_m, inner: string) => (found.push(inner), "SUBST"));
	} while (s !== prev);
	return found;
}

function worse(a: Verdict, b: Verdict): Verdict {
	const rank = { allow: 0, ask: 1, block: 2 };
	return rank[b.kind] > rank[a.kind] ? b : a;
}

function classifyWords(words: string[]): Verdict {
	// Strip leading env assignments (FOO=bar cmd) and shell keywords (then cmd)
	while (words.length && (/^\w+=/.test(words[0]) || SHELL_KEYWORDS.has(words[0]))) words = words.slice(1);
	if (!words.length) return { kind: "allow" };
	const [cmd, sub] = words;
	const name = cmd.replace(/^.*\//, "");
	if (DESTRUCTIVE_COMMANDS.has(name)) return { kind: "block", why: `\`${name}\` modifies files or system state` };
	const s = words.join(" ");
	const args = words.slice(1);

	if (/^[$`]|^SUBST/.test(cmd)) return { kind: "ask", why: "runs a command built at runtime" };
	if (name === "git") return classifyGit(args);
	if (name === "but") return classifyBut(args);
	if (PKG_READ.test(s) || VERSION_CHECK.test(s)) return { kind: "allow" };
	if (name === "command" && (sub === "-v" || sub === "-V")) return { kind: "allow" };

	if (WRAPPERS.has(name)) {
		let rest = args;
		while (rest.length && (rest[0].startsWith("-") || /^\d/.test(rest[0]))) rest = rest.slice(1);
		return classifyWords(rest);
	}
	if (name === "xargs") {
		let rest = args;
		while (rest.length && rest[0].startsWith("-"))
			rest = rest.slice(/^-[IinPLdEsa]$/.test(rest[0]) ? 2 : 1);
		return classifyWords(rest);
	}
	if (name === "find") {
		const i = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
		if (i >= 0) {
			const end = args.findIndex((a, j) => j > i && (a === ";" || a === "\\" || a === "+"));
			return classifyWords(args.slice(i + 1, end < 0 ? undefined : end));
		}
		return { kind: "allow" };
	}

	if (EDITORS.test(name)) return { kind: "ask", why: "opens an editor or app" };
	if (SCRIPT_RUNNERS.has(name)) return { kind: "ask", why: `\`${name}\` runs code that may change files` };
	if (name === "wget") return { kind: "ask", why: "wget downloads to a file" };
	if (name === "curl" || name === "http") {
		return args.some((a) => /^(-[oOdFTX]|--(output|remote-name|data.*|form|upload-file|request|json))$/.test(a))
			? { kind: "ask", why: "network request that writes or sends data" }
			: { kind: "allow" };
	}
	if (name === "gh" && sub === "api") {
		return args.some((a) => /^(-[XfF]|--(method|field|raw-field|input))$/.test(a))
			? { kind: "ask", why: "`gh api` call that may change data" }
			: { kind: "allow" };
	}
	if (SAFE_COMMANDS.has(name)) return { kind: "allow" };

	// Unknown CLI: allow unless one of its first subcommand words looks like a change
	const verb = args.filter((a) => !a.startsWith("-")).slice(0, 3).find((a) => MUTATING_VERBS.has(a));
	if (verb) return { kind: "ask", why: `\`${name} … ${verb}\` may change something` };
	return { kind: "allow" };
}

function classifyCommand(command: string): Verdict {
	let worst: Verdict = { kind: "allow" };
	for (const inner of substitutions(command)) {
		worst = worse(worst, classifyCommand(inner));
		if (worst.kind === "block") return worst;
	}

	const bare = blankQuotes(command)
		// harmless redirects
		.replace(/\d?>{1,2}\s*\/dev\/null/g, "")
		.replace(/\d?>&\d/g, "")
		.replace(/&>\s*\/dev\/null/g, "");

	for (const re of DESTRUCTIVE) {
		const m = bare.match(re);
		if (m) return { kind: "block", why: `\`${m[0].trim()}\` modifies files or system state` };
	}
	if (/>/.test(bare.replace(/<<-?\s*\S+/g, "").replace(/[<>]\(/g, ""))) return { kind: "block", why: "output redirection writes a file" };

	for (const seg of bare.split(/\|\||&&|[|;&\n]/)) {
		const words = seg.trim().replace(/^[({]\s*/, "").split(/\s+/).filter(Boolean);
		worst = worse(worst, classifyWords(words));
		if (worst.kind === "block") return worst;
	}
	return worst;
}

// test hook
export const __test = { classifyCommand };

// ---------- extension ----------

export default function (pi: ExtensionAPI) {
	let enabled = false;
	let modelKnowsOn = false; // has the model been told ask mode is on?
	const sessionAllowedTools = new Set<string>();

	function updateStatus(ctx: ExtensionContext) {
		ctx.ui.setStatus(ENTRY_TYPE, enabled ? ctx.ui.theme.fg("warning", "◉ ask") : undefined);
	}

	function toggle(ctx: ExtensionContext) {
		enabled = !enabled;
		if (!enabled) sessionAllowedTools.clear();
		pi.appendEntry(ENTRY_TYPE, { enabled });
		updateStatus(ctx);
		ctx.ui.notify(enabled ? "Ask mode on: edits blocked" : "Ask mode off: full access", "info");
	}

	pi.registerShortcut("shift+tab", { description: "Toggle ask mode", handler: async (ctx) => toggle(ctx) });
	pi.registerShortcut("alt+r", { description: "Toggle ask mode", handler: async (ctx) => toggle(ctx) });
	pi.registerCommand("ask", {
		description: "Toggle ask mode (block edits and writes)",
		handler: async (_args, ctx) => toggle(ctx),
	});

	pi.on("session_start", async (_e, ctx) => {
		const last = ctx.sessionManager
			.getBranch()
			.filter((e: any) => e.type === "custom" && (e.customType === ENTRY_TYPE || e.customType === LEGACY_ENTRY_TYPE))
			.pop() as { data?: { enabled?: boolean } } | undefined;
		enabled = last?.data?.enabled ?? false;
		// A resumed session that had ask mode on already told the model; turning it off must say so.
		modelKnowsOn = enabled;
		sessionAllowedTools.clear();
		updateStatus(ctx);
	});

	// Tell the model (only on user prompts, and once when turning off)
	pi.on("before_agent_start", async (event) => {
		if (event.messageType !== "user") return;
		if (enabled) {
			modelKnowsOn = true;
			return {
				message: {
					customType: ENTRY_TYPE,
					display: false,
					content:
						"[ASK MODE ON] The user has enabled ask mode. Do not modify files or system state: " +
						"edit/write are blocked and bash is limited to read-only commands. Investigate, explain, and propose " +
						"changes (e.g. as diffs in your reply) instead of applying them. If changes are needed, tell the user " +
						"to turn off ask mode with shift+tab or /ask.",
				},
			};
		}
		if (modelKnowsOn) {
			modelKnowsOn = false;
			return {
				message: {
					customType: ENTRY_TYPE,
					display: false,
					content: "[ASK MODE OFF] The user turned off ask mode. You may edit files again.",
				},
			};
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!enabled) return;
		const tool = event.toolName;
		const blocked = (why: string) => ({
			block: true,
			reason: `Ask mode: ${why}. Turn it off with shift+tab or /ask to make changes.`,
		});

		if (ALWAYS_ALLOWED_TOOLS.has(tool) || UI_TOOLS.has(tool) || sessionAllowedTools.has(tool)) return;
		if (ALWAYS_BLOCKED_TOOLS.has(tool)) return blocked(`\`${tool}\` is disabled`);

		if (SHELL_TOOLS.has(tool)) {
			const command = String((event.input as { command?: unknown }).command ?? "");
			const v = classifyCommand(command);
			if (v.kind === "allow") return;
			if (v.kind === "block") return blocked(v.why);
			if (!ctx.hasUI) return blocked(v.why);
			const choice = await ctx.ui.select(`Ask mode: ${v.why}\n\n  ${command}\n\nRun it?`, ["Run once", "Block"]);
			return choice === "Run once" ? undefined : blocked("command declined by user");
		}

		// Unknown tool (MCP, extension tools, ...)
		if (!ctx.hasUI) return blocked(`\`${tool}\` is not known to be read-only`);
		const choice = await ctx.ui.select(`Ask mode: allow tool \`${tool}\`?`, [
			"Allow once",
			"Always allow this session",
			"Block",
		]);
		if (choice === "Always allow this session") {
			sessionAllowedTools.add(tool);
			return;
		}
		return choice === "Allow once" ? undefined : blocked(`\`${tool}\` declined by user`);
	});
}
