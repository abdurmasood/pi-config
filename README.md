<p align="center">
  <img src="docs/banner.svg" alt="π pi-config: my setup for the pi coding agent" width="100%">
</p>

## Install

Needs [pi](https://pi.dev). Then run:

```bash
curl -fsSL https://raw.githubusercontent.com/abdurmasood/pi-config/main/install.sh | bash
```

Run the same command again to update. Your existing settings and keybindings are never overwritten.

## Ask mode · `⇧Tab`

The agent can investigate but not change anything. Reads run without asking, known writes are blocked, and only scripts or commands that look like changes ask first.

![Ask mode](docs/ask-mode.svg)

## Context footer · `⌥C`

Folder, branch, model, and how full the context is.

![Context footer](docs/footer.svg)

`⌥C` shows what's filling it.

![Context breakdown](docs/context.svg)

## Pick, don't type

When the agent needs a decision, it shows a menu instead of asking you to type. `↑` `↓` or a number moves, `Enter` chooses, `Esc` skips.

![Ask user](docs/ask-user.svg)

## Checklist

On longer jobs the agent lists its steps above the editor and ticks them off. `/checklist` clears the list.

![Checklist](docs/checklist.svg)

## Quiet tools · `⌃O`

Every tool call is one line. `⌃O` or a click opens the output, diffs and file previews.

![Quiet tools](docs/quiet-tools.svg)

## One step at a time

When you have to do things yourself, the agent shows one step at a time and waits. `Enter` says done, "I'm stuck" asks for help, `Esc` closes it.

![Step guide](docs/step-guide.svg)

## Recap

After a break, a quiet grey note in the chat says the goal, the current task and what's next. It shows after 5 quiet minutes and when you reopen a session. `/recap` adds one right away.

![Recap](docs/recap.svg)

## Background subagents

The agent can hand a self-contained job to a subagent: a separate pi with a fresh context. It keeps working while the subagent runs, and the subagent's report lands in the chat when it's done. So long jobs don't fill up the main context.

Running subagents show above the editor. `/subagents` stops one. Up to 4 run at once, and ask mode blocks them.

## Also

- `⌥T` cycles thinking level (moved from `⇧Tab`)
- Thinking shows live while the model thinks, then collapses to "> Thought for 12s". It lights up on hover; click it to open it again, or `⌃T` to toggle all.
- `black-mono` theme
- Short, plain-prose replies (`APPEND_SYSTEM.md`, dev install only)

`⌥` keys need *Option as Alt* enabled in your terminal.

## Develop

```bash
git clone https://github.com/abdurmasood/pi-config && cd pi-config && ./install.sh --dev
```

Edit → `./scripts/check.sh` → `/reload` → commit. `./scripts/previews.sh` regenerates the images.
