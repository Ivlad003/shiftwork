# Shiftwork

> Autonomous coding agents that work in **shifts**. Every ticket gets a fresh shift (a clean context). When a model uses up its budget or hits a provider limit, it hands the shift over to the next model, possibly from another provider.

**Status: early development (0.x).** How to set it up and use it: [docs/guide.md](docs/guide.md). The design is in [RESEARCH.md](RESEARCH.md) (Ukrainian).

![shiftwork tui: the queue with live agents, ticket details, search and the tabs](docs/media/tui.gif)

## What it does

- **Fresh context per ticket.** Tickets are Markdown files in `.scratch/<feature>/issues/NN-*.md`, in the [mattpocock-skills](https://github.com/mattpocock/skills) local tracker format (or [OpenSpec](https://openspec.dev) changes). Only a ticket's `Verify` commands decide that it is done.
- **The runner is the orchestrator.** `shiftwork run` works the frontier on its own, feature by feature, one ticket after another (or `--parallel N`), each in its own git worktree, and merges a ticket only when its gate passes.
- **Review before merge.** By default a fresh agent on your strongest tier reviews each ticket's branch before it lands: accept merges it, reopen sends it back with the findings, follow-up files a new ticket.
- **Per-type model routing and skill tiers.** A cheap model for git and docs, a strong one for refactors; untyped tickets can be classified by Jev. Weaker models get more skills, preloaded.
- **Budgets with handoff.** Limits on tokens, cost, turns, time, context and stalls. Past a limit, or on a provider rate or usage limit, the shift is handed to the next model, with a cooldown shared by every worker. Limits can be lifted per run, tier, model or backend.
- **Backends:** [pi](https://pi.dev) (any pi provider, OpenRouter, xAI and local [Ollama](https://ollama.com) models included), Claude Code, Codex, OpenCode, Grok Build and Cursor.
- **Live dashboard.** `shiftwork tui`: the queue with readable statuses, live agents, budgets, cooldowns and logs; run, stop, pause a feature, search, mouse.
- **Annotations.** `shiftwork annotate <file.md>` renders a spec, a ticket or a doc in your browser: select text and leave a comment, a question, or a one-key delete, verify or unclear; find the selection in every other markdown file. The marks are saved in the document, where the next agent reads and acts on them. Its search ranks the places that answer a query and forgives a mistyped word; point it at an embedding model and it finds the same meaning in other words. The TUI reads and annotates the same files without the browser: `a` on a ticket or a spec, `enter` on any markdown file of its Files tab.
- **Dark-factory mode.** `shiftwork run --dark-factory` takes work from your repo's GitHub issues (collaborators only, by label), plans and builds it, and reports back on the issue with links to the commits.

![shiftwork run --dry-run and feature pause/resume](docs/media/cli.gif)

## The `shiftwork` skill

One install command per harness (the same skill: writing tickets, running the runner, reviewing a ticket's work):

| Harness | Command |
| --- | --- |
| [pi](https://pi.dev) | `pi install npm:shiftwork` |
| Claude Code | `/plugin marketplace add Ivlad003/shiftwork`, then `/plugin install shiftwork@shiftwork` |
| OpenCode · Codex · Cursor | `npx degit Ivlad003/shiftwork/skills/shiftwork .agents/skills/shiftwork` |

The skill lives at [`skills/shiftwork/`](skills/shiftwork/SKILL.md) (packaged into the npm package, [`packages/cli`](packages/cli), and the Claude Code plugin in [`plugins/shiftwork`](plugins/shiftwork); `npm run sync-skills` refreshes the copies). To keep it on a checkout instead of a one-off copy, link it: `ln -s <shiftwork-checkout>/skills/shiftwork .agents/skills/shiftwork`.

## Quick start

```bash
npx shiftwork@latest init --model anthropic/claude-sonnet-4-5
npx shiftwork@latest run --dry-run
```

`init` ends with the next steps. A ticket is a Markdown file; the smallest one the runner works is `.scratch/<feature>/issues/01-<slug>.md`:

```markdown
# 01: <what to build, in one line>

**Status:** ready-for-agent
**Verify:** `<a command that passes when the work is done, e.g. npm test>`

- [ ] <one thing that is true when it is done>
```

`run --dry-run` then shows the route it would take and spends nothing, `run` works it, and `tui` shows it live.

Needs Node ≥ 22 and [pi](https://pi.dev) (`npm i -g @earendil-works/pi-coding-agent`). Or install the CLI once: `npm i -g shiftwork`.

## Packages

| Package | npm | What |
|---|---|---|
| [`shiftwork`](packages/cli) | [npmjs.com/package/shiftwork](https://www.npmjs.com/package/shiftwork) | Everything in one package: the CLI (`npx shiftwork`), the pi extension with the `/shift` command (`pi install npm:shiftwork`) and the core library (`import … from "shiftwork/core"`: ticket parsing and the frontier, with no pi or OpenCode dependencies) |
| [`opencode-shiftwork`](packages/opencode) | [npmjs.com/package/opencode-shiftwork](https://www.npmjs.com/package/opencode-shiftwork) | OpenCode V2 plugin (in development) |

Up to 0.4.0 the core and the pi extension were packages of their own, `shiftwork-core` and `pi-shiftwork`. Since 0.5.0 both are part of `shiftwork`: import from `shiftwork/core` instead of `shiftwork-core`, and in pi run `pi remove npm:pi-shiftwork`, then `pi install npm:shiftwork`.

## License

MIT
