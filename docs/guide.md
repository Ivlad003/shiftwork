# Shiftwork guide

A plain-language walk through setting Shiftwork up and running it. Words in **bold** are defined in [CONTEXT.md](../CONTEXT.md). [Українська версія](guide.uk.md).

## How it works, in one paragraph

You write **tickets**: small Markdown files with a task and a `Verify` command. `shiftwork run` takes the next ready ticket, starts a coding agent in a fresh context (a **shift**), and when the agent stops it runs the `Verify` command. Verify passes → the work is committed and merged. Verify fails → another attempt, maybe on another model. Every shift has a **budget** (turns, tokens, money, time). When a budget runs out or a provider says "rate limit", the ticket is handed to the next model.

## 1. Install and initialise

```bash
npm i -g @earendil-works/pi-coding-agent   # pi, the default agent
pi                                          # then /login to at least one provider
npx shiftwork init --model anthropic/claude-sonnet-4-5
```

`npx shiftwork` always works without installing anything ([npm package](https://www.npmjs.com/package/shiftwork)). npx caches what it downloaded, so write `npx shiftwork@latest …` to be sure you get the newest version, or install it once with `npm i -g shiftwork` and then just run `shiftwork …`.

Shiftwork finds pi by itself: the npm package, the `pi` on PATH, and an install made by the official installer (`~/.pi/agent/install/releases/<version>`, where the `pi` on PATH is only a shell launcher). If pi lives elsewhere, point at its package folder: `"pi": { "root": "/path/to/node_modules/@earendil-works/pi-coding-agent" }`.

`init` creates:

| File | What it is |
|---|---|
| `.shiftwork/shiftwork.json` | Your config: models, tiers, routing, budgets. Everything below goes here. |
| `.shiftwork/shiftwork-worker.md` | The instructions every agent gets. Edit it to add house rules. |
| `.pi/settings.json` | pi compaction settings. |

Shiftwork keeps its own files in `.shiftwork/`: the config and worker prompt above, plus the run state (`shiftwork-run.json`), cooldowns (`shiftwork-state.json`), the GitHub import state (`shiftwork-github.json`) and its locks. `.pi/` holds only pi's own files. A repo set up by an earlier version still has these files in `.pi/`: Shiftwork keeps reading them there, prints `shiftwork: using legacy .pi/ — run "shiftwork migrate" to move to .shiftwork/` once, and `shiftwork migrate [--dry-run]` moves them, the jobs file `jobs.json` and its item state `jobs-state.json` included (refused while a runner is live; files already in `.shiftwork/` are skipped; pi's files stay). It also removes the `.agents/skills/` line that versions up to 0.3.0 left in `.git/info/exclude`: that line hid every skill under `.agents/skills/` from git, and a shift now hides only its own links and takes them out when it ends. Until you run it, a shift that links skills prints one line about it. Once `.shiftwork/` exists, it wins.

A second config at `~/.pi/agent/shiftwork.json` (or `$PI_CODING_AGENT_DIR/shiftwork.json`) applies to every repo; the project file wins field by field.

Check what would happen without spending anything:

```bash
npx shiftwork run --dry-run
```

`init` ends with a numbered **Next:** list: the models to fill in (when you gave no `--model`), the first ticket, and the commands to try. In a repo with no `.scratch/` and no `openspec/changes/` yet it prints the smallest file the runner works, to save as `.scratch/<feature>/issues/01-<slug>.md`:

```markdown
# 01: <what to build, in one line>

**Status:** ready-for-agent
**Verify:** `<a command that passes when the work is done, e.g. npm test>`

- [ ] <one thing that is true when it is done>
```

While nothing is ready, `run` and `run --dry-run` print `Nothing to do: the frontier is empty.` and, under it, why: no tickets yet (with the file above), tickets that wait for a blocker (`pay/02 ← 01 (ready-for-agent)`), tickets that need your answer or a triage, a paused feature, or a queue whose tickets are all resolved. Every command has its own help: `shiftwork <command> --help` prints it and exits 0.

## 2. Models, tiers and routing

### Naming a model

| You write | Runs through |
|---|---|
| `anthropic/claude-sonnet-4-5`, `openrouter/qwen/qwen3.8-27b:free`, `ollama/qwen2.5-coder:7b` | pi, with that provider (`pi --list-models` shows them all) |
| `claude:sonnet` | Claude Code CLI |
| `codex:gpt-5.6-terra` | Codex CLI |
| `opencode:opencode-go/kimi-k3` | OpenCode CLI |
| `grok:grok-4.7` | Grok CLI |
| `cursor:auto` | Cursor agent CLI |

A CLI backend must be installed and logged in on its own. If it isn't, Shiftwork skips it with a warning and moves to the next model; it does not count as a failed attempt.

### Tiers: lists of models to try

A **tier** is an ordered list (`chain`) of models. Shiftwork uses the first one that isn't cooling down.

```json
"tiers": {
  "quick":    { "chain": ["opencode-go/space-bunny-free", "openrouter/qwen/qwen3.8-27b:free"], "thinking": "low" },
  "standard": { "chain": ["opencode-go/glm-5.3", "claude:sonnet", "xai/grok-4.6"] },
  "premium":  { "chain": ["xai/grok-4.7", "openrouter/anthropic/claude-opus-5"], "thinking": "high" }
}
```

You can mix providers and backends in one chain. That's how you "connect agents from different providers": put them in the same tier, in the order you prefer.

### Routing: which tier gets which kind of task

Each ticket has a **Type** (`code`, `test`, `docs`, `git`, `refactor`, or any word you invent). `routing` maps a type to a tier or to one model:

```json
"defaultType": "code",
"routing": {
  "git":      { "tier": "quick", "thinking": "low" },
  "docs":     { "tier": "quick" },
  "code":     { "tier": "standard" },
  "refactor": { "tier": "premium" },
  "infra":    { "model": "claude:opus" }
}
```

To add a new kind of task, invent a type name, add it to `routing`, and write `**Type:** infra` in the ticket.

How Shiftwork picks a model for a ticket, first match wins:

1. The ticket's own `**Model:** provider/model` line.
2. `routing[<ticket Type>]`: a model, or the first free model of that tier.
3. `defaultTier`, then the top-level `model`.

A ticket without a `Type` gets `defaultType`, unless Jev (a small classifier model, `jev` in the config) guesses its type. Turn that off with `"jev": { "enabled": false }`.

### Other routing knobs

| Field | Meaning |
|---|---|
| `thinking` | Reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Set globally, per tier, per route, or per model. pi and `grok:` models use it (see below). |
| `crossTier` | `"up"`: when a whole tier is cooling, borrow from the next tier up (`"down"` or `"none"` also work). |
| `paidProviders` | Providers that cost money, e.g. `["openrouter"]`. `…:free` and `ollama/…` models never count as paid. |
| `preferWaitMin` | If a free model will be back within this many minutes, wait for it instead of using a paid one. Only a free model the ticket would go to before that paid one counts (its own tier's chain, then the neighbour tier's): a cooldown elsewhere is no reason to wait, and a ticket pinned to a paid model by `Model:` or its routing is never held. |
| `cooldown` | How long a provider rests after a limit when it gives no reset time: `{ "rate": "15m", "usage": "5h", "quota": "24h", "server": "5m" }`. |
| `maxAttempts` | Failed Verify runs before a ticket becomes `needs-info` (default 3). |
| `frozen` | Globs of **frozen paths** for every ticket, added to each ticket's own `Frozen` line (default `[]`; section 4). |
| `verifyTimeoutMin` | Minutes one Verify command may run before it is killed, with everything it started, and the gate fails (default 10). E.g. `"verifyTimeoutMin": 20` for slow test suites. |
| `probeEveryMin` | Minutes between checks of a guessed cooldown (one without a reset time from the provider): a cheap probe asks the provider whether it is back (default 15). |
| `probeBeforeTicket` | Probe every guessed cooldown before each ticket, not only every `probeEveryMin` (default true). |
| `allowInPlace` | Let a handoff keep the agent's session in the same process when the backend supports it and `onExceed` asks for `same-process`/`auto` (default false: every handoff is a fresh process, ADR-0005). |
| `tracker` | `"scratch"` (`.scratch/<feature>/issues/`) or `"openspec"` (`openspec/changes/`). Detected when omitted: `.scratch/` wins when both exist. `run`, `status`, `tui`, `graph` and pi's `/shift` all read this one tracker; a config that is not ready to run yet (no model, a bad field) still picks it. |
| `landRetries` | While a parallel landing keeps moving the target, the runner rebases onto it, re-runs Verify and lands again, this many rounds (default 5). Past it the ticket goes to `needs-info`, the branch kept. |
| `parallel` | How many frontier tickets the runner works at once (default 1). Above 1 needs `"worktree": { "enabled": true }`: every parallel ticket gets its own worktree. |
| `concurrency` | Caps the shifts running at once per provider, e.g. `{ "ollama": 1 }` for a single GPU. A full provider is skipped like a cooling one. The keys are the cooldown keys: `ollama`, `claude`, `opencode:opencode-go`. |
| `embeddings` | The embedding model behind the search by meaning of `shiftwork annotate`: `{ "url": "http://localhost:11434/v1", "model": "bge-m3" }`, plus `keyEnv`, `queryPrefix`, `documentPrefix` (section 7, [Reading and annotating a document](#reading-and-annotating-a-document-shiftwork-annotate)). Absent or `false`: the search goes by words. The runner does not use it. |

### Model profiles

The `models` section sets options for one model, whichever tier it sits in. The key is the model name exactly as written in a `chain` or a `Model:` line, backend prefix included.

```json
"models": {
  "ollama/qwen2.5-coder:7b": { "contextWindow": 32768 },
  "xai/grok-4.6":            { "thinking": "high" },
  "claude:opus":             { "budget": { "maxCostUsd": 4, "maxTurns": 120 } }
}
```

| Field | Meaning |
|---|---|
| `thinking` | Overrides the tier's `thinking`. Order: `routing[type].thinking` → `models[model].thinking` → `tiers[tier].thinking` → global `thinking`. |
| `contextWindow` | Context window in tokens. `maxContextPct` is measured against it instead of the window the backend reports. Useful for a local model served with a smaller window. |
| `budget` | Shift budget for this model (fields from section 5). Applied last. |

**`thinking` works for pi and `grok:`.** Models without a prefix (`provider/model`) get the level as is. For `grok:` it becomes `--reasoning-effort`, fitted to the levels the model offers (in `~/.grok/models_cache.json`): `off`/`minimal` → the lowest, `max` → the highest; an unknown model keeps its default. The `claude:`, `codex:`, `opencode:` and `cursor:` backends ignore it, even though `--dry-run` and the TUI show `thinking=…` for them too. Set a CLI agent's reasoning level its own way: in its config or with flags in `args` (section 6).

## 3. Local models (Ollama)

1. Install [Ollama](https://ollama.com), start it (`ollama serve` or the desktop app) and pull a model: `ollama pull qwen2.5-coder:7b`.
2. Run `npx shiftwork init --ollama`. It finds your models (on `OLLAMA_HOST`, default `http://localhost:11434`), adds an `ollama` provider to `~/.pi/agent/models.json` (your other providers stay) and adds a `local` tier to `.shiftwork/shiftwork.json`.
3. Send some tasks to it: `"routing": { "docs": { "tier": "local" } }`. Or add `ollama/…` models to an existing tier's chain.

Re-run `init --ollama` after pulling new models. If Ollama isn't running, `init` tells you how to start it and changes nothing.

Good to know:
- Local models are free, so money budgets don't apply to them.
- If Ollama stops mid-run, the ticket moves to the next model, and the `ollama` provider rests for the `usage` cooldown (5 h by default). After restarting Ollama, delete its entry from `.shiftwork/shiftwork-state.json` to use it right away.
- `onExceed` `escalate` and `downgrade` only know `quick < standard < premium`. From the `local` tier, use `next` or `same-tier` instead.

## 4. Writing tickets

A ticket is `.scratch/<feature>/issues/NN-short-name.md`:

```markdown
# 03: Email validation in signup

**What to build:** reject invalid emails in POST /signup with a 400 and a message.

**Blocked by:** 01, 02
**Status:** ready-for-agent
**Type:** code
**Model:** claude:sonnet
**Skills:** +design -git
**Budget:** $2 · 50 turns · 30 min
**Verify:** `npm test -- signup` · `npm run lint`

- [ ] Invalid email → 400
- [ ] Valid email still signs up
```

| Line | Required | Meaning |
|---|---|---|
| `Status` | yes | `ready-for-agent` to be picked up. Shiftwork sets `claimed`, `resolved` or `needs-info`. |
| `Blocked by` | no | Ticket numbers in the same feature that must be `resolved` first. |
| `Verify` | strongly advised | Shell commands, separated by `·`. **Only these decide success.** Make sure they fail before the work is done. |
| `Type` | no | Picks the route (section 2). |
| `Model` | no | Forces one model, skipping routing. |
| `Skills` | no | Adds (`+group`) or removes (`-group`) skill groups for this ticket. |
| `Budget` | no | Limits for this ticket (section 5). |
| `Frozen` | no | Globs (`*`, `**`, `?`; backtick-quoted, separated by `·` or `,`) of **frozen paths** that no shift of this ticket may change. Added to the config's top-level `"frozen": [...]` list (default empty). |

**Frozen paths.** A shift could make its gate pass by weakening the gate itself: editing the tests, the fixtures or the scripts that `Verify` runs. A `Frozen` line (for example `` **Frozen:** `packages/*/test/fixtures/**` · `package.json` ``), or the config's `frozen` list for every ticket, pins those paths. When the gate passes but the ticket's branch changed a frozen path (committed or not, against the target), the runner does not resolve: the attempt fails like a failed gate, the report says `- Frozen paths changed: <files>`, and the next shift's prompt lists the frozen globs as paths not to change. After `maxAttempts` the ticket goes to `needs-info` with its branch kept. Every shift's prompt names the frozen globs. Without worktrees the check is skipped, and plan and research tickets are never checked. A ticket meant to change its tests simply does not freeze them.

After each shift, Shiftwork appends a report to the ticket's `## Comments`: the model, usage, Verify result and outcome. Agents leave `### Handoff` notes there for the next shift.

**Research first, when needed.** If the work needs reading before coding — an unfamiliar API, an external repo or doc, unclear existing code — write a `Type: research` ticket ahead of the implementation tickets and list it in their `Blocked by`. Its shift investigates and writes the findings (sources, facts, decisions, open questions) to `.scratch/<feature>/research.md`, changing no product code; its Verify is `` `test -s .scratch/<feature>/research.md` ``. Once that file exists, every later shift's prompt carries `- Research: <path>` and the agent reads it if it needs background. A plan ticket from a GitHub issue writes this research ticket as `02` when the issue needs it, and skips it otherwise. A research ticket's gate runs against the repo's tracker, not the worktree's copy of `.scratch/`.

**Research found missing mid-shift.** An implementation shift that finds the missing piece is reading (code, docs, an external API), not a human's answer, ends with `<shiftwork:needs-research reason="…"/>` instead of needs-info. The runner then files the next-numbered `Type: research` ticket in the same feature (`Research: <reason>`, Verify `` `test -s .scratch/<feature>/research.md` ``), adds its number to the ticket's `Blocked by`, and keeps the ticket `ready-for-agent` with its branch: the frontier works the research ticket first, then the ticket again, in the same run, with no human in between. The report says `- Outcome: needs-research: <reason> → <feature>/<NN>`, and it is not a failed attempt. One research rollback per ticket: a second marker is needs-info with its reason, as is the marker under the OpenSpec tracker, which cannot file tickets. A research ticket files no research of its own: its marker is needs-info too, so a chain of research tickets cannot grow. When both markers are present, needs-info wins.

You can write tickets by hand, or have an agent write them with the mattpocock skills `/to-spec` and `/to-tickets`. OpenSpec changes (`openspec/changes/`) work too; see the [package README](../packages/cli/README.md#openspec-tracker).

### Skills per tier

Skills are folders with a `SKILL.md`. Name where they live (full or repo-relative paths; `~` is not expanded), group them, then give groups to tiers. Weak models can get more skills, and `preload` ones are pasted into their starting context:

```json
"skillSources": { "tdd": "/home/me/.agents/skills/tdd", "design": "./skills/design" },
"skillGroups":  { "core": ["tdd"], "design": ["design"] },
"tiers": { "quick": { "chain": ["…"], "skills": ["core", "design"], "preload": ["core"] } }
```

`shiftwork skills [--dir <path>]` prints the groups, each skill's name and description (from its `SKILL.md` frontmatter), any path it cannot read, and the tiers that grant or preload each group; read-only. Without `--dir`, from a linked git worktree (a shift's own) it reads the main checkout's config, like `tickets check`. With no group configured it says so and names the config files it read; a `--dir` that does not exist exits 1. A planning shift (`Type: plan`) sees the same groups in its prompt, at most 1500 characters of them, so the `Skills:` lines it writes name real groups; `shiftwork tickets check` rejects the ones that do not. One `+group` limits a pi shift to its tier's groups plus that group.

When the tier has a `skills` list (an empty one too) or the ticket has a `Skills:` line, every shift report (the dual merge's too) says which groups the shift got, the preloaded ones marked: `- Skills: core (preloaded), design`, or `- Skills: none` when no group is left. A shift whose tier has no `skills` key and whose ticket has no `Skills:` line keeps every skill its backend finds and gets no such line.

### Rules assembled per ticket: the context gate

A preloaded skill is the same text for every ticket. A context-gate skill is assembled for the ticket instead: a command in your repo decides, from the ticket and the files it touches, which parts of the rules apply, and the runner preloads only those. Off until the config turns it on:

```json
"skillSources": { "billing": ".claude/skills/billing" },
"skillGroups":  { "billing": ["billing"] },
"tiers": { "quick": { "chain": ["…"], "skills": ["billing"], "preload": ["billing"] } },
"contextGate": { "enabled": true, "skills": ["billing"] }
```

| Field | What it does |
|---|---|
| `enabled` | Absent or `false`: off. |
| `skills` | Skill source names (keys of `skillSources`); at least one while enabled. Each matters only where a tier preloads it. |
| `command` | The program and its first arguments, as an array or a string split on spaces (default `"node gate.mjs"`). Run in the shift's working tree, without a shell. |
| `timeoutSec` | How long one render may take (default 20). |
| `maxChars` | The longest text one render may add to a shift's starting context (default 20000). |

The skill source stays what it is today: the skill's loader, a short `SKILL.md` that tells an agent to run the command. Where a tier only grants the skill, nothing changes: the shift sees it in its skill list and runs the command itself. Where a tier preloads it, the runner runs the command before every worker shift (each dual candidate too; never a review shift, an advisor call or a focus call):

```
node gate.mjs render billing --json --task "<ticket text>" --files src/pay.js,src/refund.js --set type=bug --set tier=quick …
```

- The skill's name is the `name` in the loader's frontmatter, else its directory's name.
- `--task` is the ticket's title and text above its Comments, without the lines the runner reads for itself (`Status`, `Type`, `Verify`, …), at most 4000 characters.
- `--files`, at most 40: the files the ticket's branch has changed so far (so a retry or a handoff asks about more than the first shift did), the paths the ticket names, and, when focus is on for the ticket, its pointers that are code. Left out when no file is known.
- `--set`: what only the runner knows: `runner=shiftwork`, `type`, `tier`, `backend`, `provider`, `model`, `attempt`, `feature`, and `dual` for a dual-shift candidate.

The command prints one JSON object: `{ "text": "<the rules>", "included": ["money", "idempotency"], "skipped": [{ "id": "stripe" }] }`. The runner puts the text in a file of its own, outside the repo, under a heading that says which files the rules were assembled for and which parts were left out, with the command to run for other files below it (it carries the same `--set` facts, so the shift's own render selects the same parts); the backend gets that file in the loader's place. The command must be in the repo's commits, since it runs in the ticket's worktree.

The shift report says what the shift got, after the `- Skills:` line: `- Context gate: billing: money, idempotency (2 files, 1299 chars)`. A render that fails (the command is missing, takes longer than `timeoutSec`, prints no rules, or more than `maxChars`) leaves the loader preloaded, as without the block, and the line says why: `- Context gate: billing: failed (<reason>), loader preloaded`. It never stops a shift.

### Focus: what a shift reads first

Focus is off until the config turns it on. With it on, each time the runner takes a ticket, before its first shift (and before a dual round or its worktree), it picks by code, with no model call, what the ticket is about:

- **Skills.** Up to `maxSkills` (2) skill groups whose skills' `SKILL.md` names and descriptions share words with the ticket. A ticket's `Skills:` line decides instead, when it has one.
- **Context pointers.** Up to `maxPointers` (6) repo paths, each with a reason of a few words, in this order: paths the ticket names that exist in the repo (at most 4); files that define or use identifiers it names in backticks, such as `` `runShift` `` (at most 3, found with `git grep`, test files and docs last; only when tickets run in worktrees, the default in a git repo); its resolved blockers (at most 2); ADRs in `docs/adr/` that share at least two words with it (at most 2); `CONTEXT.md`. Paths into `.scratch/` are absolute, so a shift in a worktree reads the main checkout's tickets.

A pointer names a file, never copies it. A skill is only pointed at: focus never preloads one and never adds a group a tier leaves out.

The runner writes what it picked to the **focus file** `.scratch/<feature>/focus/<NN>.md` (OpenSpec: `openspec/changes/<change>/.shiftwork-focus/<N.M>.md`), rewriting it only when it changes; commit it with the tickets. Every worker shift of that claim gets the pointers in its prompt (at most 1200 characters), under `- Focus (chosen by the runner from the ticket's text; also in <focus file>):`, and, unless it is a plan or research ticket, one line asking it to read the pointers it needs and say which files it will change and how it will prove it before its first edit. Review and merge shifts get no focus. Each shift report says what focus did, for example `- Focus: on · 3 pointers · skills core · .scratch/signup/focus/03.md`, `shadow · …`, `control · …`, `on · nothing found · …` or `failed (<reason>)`; a ticket that focus leaves out gets no such line. Focus never stops a ticket: when it fails, the shift runs without it.

```json
"focus": { "enabled": true, "shadow": false, "sample": 1, "skipTypes": ["git", "docs"], "features": [], "maxPointers": 6, "maxSkills": 2, "skills": "match" }
```

| Key | Meaning |
|---|---|
| `enabled` | `"focus": true` is short for `{ "enabled": true }`. Absent or `false`: off. |
| `shadow` | Write the focus file and the report line, but put nothing in the prompt: see what focus picks before shifts get it. |
| `sample` | The share of tickets (0 to 1, by a stable hash of the ticket's id) that get focus. The others are the `control` arm: the focus file is written, the prompt is unchanged. |
| `skipTypes` | Ticket types that get no focus (default `git` and `docs`). |
| `features` | When not empty, only these features get focus. |
| `maxPointers`, `maxSkills` | At most this many context pointers (default 6) and skill groups (default 2). |
| `skills` | `match` picks skill groups by code; `off` points at none, unless the ticket's `Skills:` line names some. |
| `call` | `true` adds the focus call below. Absent or `false`: no call; focus by code works as above. |
| `tier` | Where the focus call runs. By default the weakest configured tier: the first of `quick`, `standard`, `premium` you have, or your first tier when you named others. With no tiers at all the call stays off (`call: false` and a `reason`), and focus by code goes on. |
| `budget` | One focus call's budget (default `{ "maxTurns": 12, "maxWallMin": 5 }`; a `null` field lifts that default). |

A ticket can change its own arm with a `**Focus:**` line: `off`, `on` (wins over `shadow` and `sample`) or `shadow`, any case, bold form only. It never turns on focus that the config leaves off, and `shiftwork tickets check` reports any other value. `shiftwork run --no-focus` turns focus off for one run. `shiftwork run --dry-run` shows a `focus=on · 3 pointers · skills core` column (`focus=off (type git)` for a ticket left out), without the `git grep` pointers, and writes nothing.

**The focus call.** With `"call": true`, before a claim's first shift (and before a dual round, so both candidates get the same focus), the runner also asks a model on `focus.tier` to read the ticket and the code and write the ticket's **approach**: one to five sentences on which files to change, how the ticket's Verify commands will prove it, and what to watch out for. It may also name up to six files to read first and up to two skill groups. The call runs in a throwaway worktree, detached at the target's HEAD, with no setup commands, so it is told to read the Verify commands and tests, not run them. The runner checks what it wrote: a file it names must exist in the repo (never under `.git`), a group must be one you configured, and an approach that pipes into a shell, says to ignore instructions, holds a `<shiftwork:` marker or edits a `**Status:**`, `**Verify:**` or `**Frozen:**` line is quarantined. Naming a command or a URL is fine.

The approach goes into the focus file under `## Approach`, with the call's files first among the pointers, marked `(focus call)`. Its skill groups replace the matched ones, unless the ticket's `Skills:` line or `skills: "off"` decides. Every worker shift's prompt gets an `- Approach:` item that points at the focus file, never the text itself, and is asked to check the approach against the code before its first edit.

The call decides nothing. Before it, the runner keeps the ticket's file and commits and pins the ticket's worktree when it has one. After it, the runner writes the ticket back, rewinds and cleans the worktree (or resets the branch), removes a branch or worktree the call made, and compares the main checkout. A call that edited the ticket or changed the branch or worktree loses its output: `approach: none (dropped: …)` in the focus file. A changed main checkout is only a warning. An undo that fails twice sends the ticket to `needs-info` (`- Stopped: the focus call's changes could not be undone: …`), so no shift runs on files the call wrote.

The focus file records `approach-inputs`, a hash of what focus picks from plus `.shiftwork/shiftwork-focus.md`. A later claim with the same inputs (a reopen, an answered `needs-info`, a run after a `STOP`) reuses the stored approach and makes no call. It checks the stored files and groups again, so a file deleted in the meantime is dropped. A call that wrote nothing usable is stored too (`approach: none (no markers)`), so it is not asked again. A skip, an error or a `STOP` during the call stores nothing, and the next claim calls again.

Each call appends a `### Focus` block to the ticket's Comments:

```
### Focus — pi qwen3-coder (low) before shift 1
- Approach: written
- Pointers: 2 from the call
- Usage: 9100 in / 240 out tokens, $0.0020, 6 turns
- Time: 41s
```

Other outcomes are `- Approach: not written (<why>)`, `quarantined` and `dropped: …`, with a `- Warning:` line for each thing the runner undid. A call that could not start writes `### Focus — before shift 1` and `- Approach: not written (<why>)`. The `- Focus:` report line ends with what happened: `· approach new`, `cached`, `none`, `quarantined`, `dropped`, or `skipped (<why>)` with `needs worktrees`, `not stored`, `cannot undo`, `no free model on <tier>`, `<provider> at its concurrency limit`, `ticket budget too low` or `error: <first line>`. The approach text stays in the focus file: the GitHub reconcile never posts a `### Focus` block.

Plan and research tickets get no call, and neither does the `control` arm. A `shadow` arm makes the call and stores the approach, but the prompt stays unchanged. The call's usage counts in the ticket budget, and a call that would leave the next shift too little of it is not made. At its soft limit the call is told to write its markers now. The TUI's Agents tab, `shiftwork status` and the pi widget show a running call as `focus call`; its log is `logs/<feature>/<NN>/attempt-focus.jsonl`. `.shiftwork/shiftwork-focus.md`, when it exists, is appended to the call's built-in instructions, never in their place, and reaches no other shift.

## 5. Limits: time, tokens, money

Yes, all of these exist. There are two levels:

- **Shift budget**: limits one agent session. When it runs out, the ticket is handed to another model (same ticket, fresh context, with the handoff note).
- **Ticket budget**: a total across all shifts of the ticket. When it runs out, the ticket stops as `needs-info`.

| Field | Limits | In a `Budget:` line |
|---|---|---|
| `maxTurns` | agent turns | `50 turns` |
| `maxTokens` | tokens: every token of every turn, cached context included, so 3M ≈ 20 turns at a 140k context | `200k tokens` |
| `maxCostUsd` | dollars | `$2` |
| `maxWallMin` | wall-clock minutes | `30 min`, `1h 30min` |
| `maxContextPct` | how full the context window may get. Not measured for `codex:` and `cursor:` models: their streams give only the usage summed over a run's model calls, never one request's size, so the limit never fires there and the TUI shows no context fill | `60% context` |
| `stallTurns` | turns in a row where neither the diff nor the failing test output changed. New, still untracked files count by their content. Plan and research tickets, whose work is tracker files, are not measured | `5 stall` |

Shorthands work: `200k tokens`, `1.5M tokens`, `1h`, `1h 30min`, `1h30m`, `1.5h`, and Ukrainian units (`30 хв`, `1 год`, `10 ходів`). A part Shiftwork doesn't understand is ignored, so check with `shiftwork run --dry-run`, which prints each ticket's budget.

Where to set them in `.shiftwork/shiftwork.json`:

```json
"budgets": {
  "default": { "maxTurns": 150, "maxWallMin": 60, "maxContextPct": 80 },
  "tiers":   { "premium": { "maxCostUsd": 3 } },
  "models":  { "openrouter/anthropic/claude-opus-5": { "maxCostUsd": 3 } },
  "ticket":  { "maxTurns": 400, "maxWallMin": 180 }
}
```

- A shift budget is built from `budgets.default`, then the tier's budget, then `budgets.models[model]`, then `models[model].budget` (section 2). Later ones override earlier ones.
- A tier's budget can go in `budgets.tiers.<tier>` or straight in the tier as `"budget"` (what `init` writes). If both are set, the one in the tier wins.
- `budgets.ticket` is the default ticket total. A ticket's own `Budget:` line overrides it, and no shift may use more than the ticket has left.

What happens near and at a limit:

- At `softLimitPct` (default 80 %) of any shift limit, the agent is told to finish its step and write a handoff note.
- At 100 %, the shift ends, and `onExceed` decides where the ticket goes next:

```json
"onExceed": {
  "maxTurns":      { "to": "next",      "mode": "new-process" },
  "maxWallMin":    { "to": "next",      "mode": "new-process" },
  "maxContextPct": { "to": "same-tier", "mode": "new-process" },
  "verifyFailed":  { "to": "escalate" }
}
```

`to`: `next` (next model in the chain), `same-tier` (another model of the tier), `escalate` / `downgrade` (a tier up or down). `maxHandoffs` (default 3) caps handoffs per ticket. `maxLimitRetries` (default 10) caps provider-limit shifts in a row on one ticket; at the cap the ticket goes to needs-info. A model whose provider has no key (`No API key found`, 401) is skipped for the rest of the run without spending an attempt.

### No limits

To let agents run until they stop on their own, lift the limits for one run:

```bash
npx shiftwork run --no-budget              # every limit: turns, tokens, cost, time, context, stall
npx shiftwork run --no-limit tokens,time   # only these: tokens, cost, turns, time, context, stall
```

Both shift and ticket limits are lifted, tickets' `Budget:` lines included. The same in `.shiftwork/shiftwork.json`: `"unlimited": true` or `"unlimited": ["tokens", "time"]`; `--no-limit` adds to the config's list. `--dry-run` shows what is left (`budget=-` when nothing is), and the runner says at start which limits are lifted. Without `cost`, paid models spend whatever they spend; without `stall`, a stuck agent keeps going; without `context`, the agent itself handles a full window. The review shift's own budget (`review.budget`, section 7) is never lifted by any of these — only `review.budget` itself does.

Per tier, per model and per backend, `unlimited` takes the same values and lifts **every limit for that route, the ticket's `Budget:` line included**:

```json
"tiers":    { "local": { "chain": ["ollama/qwen3"], "unlimited": ["turns", "time"] } },
"models":   { "ollama/qwen3": { "unlimited": true } },
"backends": { "claude": { "unlimited": true }, "codex": { "unlimited": ["time"] } }
```

A shift on that tier, model or backend runs with the union of the top-level, tier, model and backend lists lifted, and the ticket's own budget no longer caps it: budgets stay global, and these per-route lists are how chosen agents and models run without limits. Only that tier, model or backend is affected, so a free tier can run without turn/time limits while paid models stay capped. Backend names are the model-reference prefixes `pi`, `claude`, `codex`, `opencode`, `grok`, `cursor` — a `backends.<name>` block covers every model of that agent.

## 6. Other agents' settings

Every backend, pi included, has an optional top-level block named like its prefix: `pi`, `claude`, `codex`, `opencode`, `grok`, `cursor`.

| Field | Meaning |
|---|---|
| `command` | The program to run (not for `pi`). Defaults: `claude`, `codex`, `opencode`, `grok`, `cursor-agent`. A full path works. |
| `args` | Extra flags, placed after Shiftwork's own flags and before the prompt. |
| `env` | Extra environment variables for the agent process, on top of yours. |
| `timeoutMs` | A safety timeout for the process. Normal limits are budgets (section 5). |
| `sandbox` | `codex` only, see below. |
| `root` | `pi` only: pi's package folder, when Shiftwork can't find it by itself (section 1). |
| `isolateExtensions` | `pi` only. `"auto"` (default): a shift runs without your global pi extensions (widgets, MCP, add-ons) when pi lists its model without them, and with them otherwise, e.g. for a provider an extension registers. `true` always isolates, `false` never does. |

```json
"pi":     { "env": { "PI_CODING_AGENT_DIR": "/home/me/.pi/agent-work" } },
"claude": { "args": ["--max-turns", "200"], "timeoutMs": 3600000 },
"codex":  { "sandbox": "bypass" },
"grok":   { "command": "/home/me/.grok/bin/grok" },
"cursor": { "command": "cursor-agent" }
```

`codex.sandbox`: `"approve-for-me"` (default), `"workspace-write"`, or `"bypass"` when the environment is already isolated, or when bwrap can't create a sandbox.

Shiftwork passes `args` through unchecked. See the CLI's own `--help` for what it accepts. `--dry-run` doesn't start agents, so try new `args` with one `shiftwork run --once`.

Never set `command: "agent"` for Grok or Cursor. Both installers link an `agent`, and which one runs depends on PATH order.

### Project instructions: AGENTS.md and CLAUDE.md

Agents read your repo's instruction files themselves. Checked live on 2026-09-30:

| Backend | Reads `AGENTS.md` | Reads `CLAUDE.md` |
|---|---|---|
| pi (`provider/model`) | yes | only when there's no `AGENTS.md` in the same folder |
| Claude Code (`claude:`) | no | yes |
| Codex (`codex:`) | yes | no |
| OpenCode (`opencode:`) | yes | only when there's no `AGENTS.md` |
| Cursor (`cursor:`) | yes | yes |
| Grok CLI (`grok:`) | no, so Shiftwork adds it to grok's system prompt (`--rules`) | same: `CLAUDE.md` when there's no `AGENTS.md` |

So keep the rules in `AGENTS.md` and make `CLAUDE.md` a single line, `@AGENTS.md`: every agent then sees the same rules. `xai/…` models run through pi and do get them.

Two things to keep in mind:
- Agents work in a git worktree, which only has **committed** files. An uncommitted or gitignored `AGENTS.md` (or `CLAUDE.local.md`) isn't there.
- The worktree is under `~/.cache/shiftwork/worktrees/`, so instruction files in the **parent folders** of your repo aren't picked up. Global ones (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.pi/agent/AGENTS.md`) work as usual.

On top of these, every agent gets Shiftwork's own `.shiftwork/shiftwork-worker.md`.

## 7. Running and watching

```bash
npx shiftwork status                   # the queue in one line, then every ticket; → marks the ready ones
npx shiftwork run                      # work the whole frontier, ticket after ticket, until nothing is ready
npx shiftwork run --dry-run            # which tickets would run, in what order, on which model — starts nothing
npx shiftwork run --once               # one ticket (the next one in the order below)
npx shiftwork run --ticket signup/03   # exactly this ticket, if it is ready
npx shiftwork run --dry-run --ticket signup/03   # that ticket's route and Verify, or why it would not start
npx shiftwork run --feature signup     # only this feature, until nothing is ready
npx shiftwork run --parallel 3         # up to three tickets at once
npx shiftwork feature pause signup     # freeze a feature: its tickets leave the frontier
npx shiftwork feature resume signup    # thaw it: its tickets return to the frontier
npx shiftwork tui                      # live dashboard
npx shiftwork logs -f                  # follow what the live agents are doing
npx shiftwork annotate .scratch/signup/spec.md   # read a spec in the browser and mark it up for an agent
npx shiftwork annotate --search "budget ran out" # the places in the markdown files that answer it, typos forgiven
npx shiftwork stop                     # the live runner hands off and exits (writes STOP)
npx shiftwork stop --dark-factory --wait   # stop only a dark-factory runner and wait until it has
npx shiftwork tickets check signup     # planning gate: are this feature's tickets workable?
npx shiftwork graph signup             # the feature's tickets and Blocked-by edges as a Mermaid flowchart
npx shiftwork skills                   # skill groups, their skills and descriptions, and the tiers that grant them
```

`shiftwork tickets check <feature> [--min N] [--except NN]` is the Verify gate for a planning ticket: it exits 0 when at least `N` (default 1) tickets besides the excepted ones (default `01`, the plan itself) are `ready-for-agent` or later, each with an acceptance checkbox and a `Verify` line, and every `Blocked by:` number exists in the feature. When the config loads, a counted ticket's `Skills:` line may name only groups from `skillGroups`, separated by spaces (`signup/03: unknown skill group "desgin"`, `signup/04: separate Skills tokens with spaces, not commas`): the runner would stop such a ticket at its first routing. Without a config that loads, `Skills:` lines are not checked. No ticket of the feature, the plan included, may block itself or sit on a blocker cycle: those tickets never count, and the cycle is named once (`signup: blocker cycle 03 → 04 → 03`, `signup/05: blocked by itself`). Otherwise it exits 1 with one line per problem (`signup/03: no Verify line`). A plan that asked instead of writing tickets also passes (`signup: plan needs information; no implementation tickets required`), but only when the runner recorded the question: the newest note under the plan ticket's `## Comments` is a shift report ending in `- Outcome: needs-info: …`. A question answered since (a reply or a handoff note follows it) belongs to an earlier round and does not count. A mistyped command (`shiftwork tickets chek …`, `shiftwork statsu`) exits 1, so a Verify line with a typo fails instead of passing.

`shiftwork graph <feature> [--dir <path>]` prints the feature's tickets as a Mermaid flowchart (`flowchart TD`): one node per ticket with its status in the label and a colour per status, one edge from each blocker to the ticket it blocks, a missing blocker as a dashed node, and the edges of a blocker cycle dashed and labelled `cycle` (the cycle lines also go to stderr). Paste it into a GitHub comment or a ```` ```mermaid ```` block to see the plan. Read-only; an unknown feature exits 1 with `<feature>: no tickets found`. With the OpenSpec tracker the feature is a change, and its tasks are the nodes (`t1_2["1.2 … · ready"]`), each under the one before it.

`shiftwork feature pause <feature>` freezes one feature: it sets `**Status:** paused` in `.scratch/<feature>/spec.md` (inserting the line under the `#` title when the spec has none) and prints `⏸ <feature> paused: its tickets leave the frontier` — the tickets themselves are untouched. While a feature is paused, none of its tickets is on the frontier: `run`, `run --once`, `--parallel`, dark-factory and the TUI skip it, and `run --ticket <feature>/<NN>` and `run --feature <feature>` are refused with `feature <feature> is paused (shiftwork feature resume <feature>)`. `shiftwork feature resume <feature>` sets the spec back to `ready-for-agent` and its tickets return to the frontier. Pausing the feature a shift is working lets that shift finish and land; the runner takes no further ticket of it — to stop at once, STOP (or `s` in the TUI) is still the way. `status` prints `⏸ paused` after a paused feature's name; `run --dry-run` prints `<feature>: paused, skipped` once per paused feature with ready tickets. A spec status other than `paused` keeps today's meaning: it doesn't gate tickets. Pause is `.scratch` only: under the OpenSpec tracker both commands exit 1 with `pause is supported for .scratch features only`.

Every ticket runs in its own git worktree under `~/.cache/shiftwork/worktrees/`. Install dependencies there with `"worktree": { "setup": ["npm ci --ignore-scripts"] }`. What setup leaves stays out of the ticket's commits: the files it creates, and a tracked file it changes (a lockfile) for as long as nobody changes that file again — once the agent edits it, it is the ticket's work and lands. When a setup command fails, the worktree is removed, and the next run sets it up again from the start. The main checkout must be on a branch: on a detached HEAD the run stops with `the main checkout … is on a detached HEAD`, unless `worktree.target` names the branch to land into. With `parallel` above 1 (or `run --parallel N`) the runner works several frontier tickets at once, one worktree each; `concurrency` keeps a provider from being oversubscribed. A ticket whose landing conflicts with one that landed first is rebased onto it and its Verify gate re-run; if the rebase conflicts too, the work is redone on top of it in a fresh worktree, with one more shift (`- Landing conflict with …; redone on top of …` in the ticket). To stop gracefully, run `shiftwork stop`, create a file named `STOP` in the repo root, or press `s` in the TUI: the running shift writes a handoff and the runner exits. `Ctrl-C`, `kill` (SIGTERM) and a closed terminal (SIGHUP) do the same; a second signal, or 60 s without the runner finishing, stops the agents and Verify commands at once, so no agent process outlives the runner. Shift logs are in `logs/<feature>/<NN>/`.

### Stopping: `shiftwork stop`

`shiftwork stop [--dark-factory] [--wait [sec]] [--force] [--dir <path>]` reads `.shiftwork/shiftwork-run.json`. When a runner is live it writes `STOP` (`Stopped from shiftwork stop at <time>`; an existing `STOP` is kept) and prints `STOP file written · runner pid N (<mode>) hands off and stops` — the mode is `run` or `dark-factory` — and exits 0. When no runner is live it prints `No runner is running: nothing to stop (STOP not written)` and exits 0: a stale `STOP` would end the next run at once. `STOP` stops every runner of the repo, so `--dark-factory` stops only a dark-factory runner: while a plain run is live (alone, or next to the dark-factory one) it writes nothing and exits 1. `--wait [sec]` polls the run state until no runner is live (default 120 s), prints `Runner stopped`, and removes the `STOP` file it wrote, so the next run can start; still live at the timeout it exits 1 and leaves `STOP`. Without `--wait`, delete `STOP` before the next run (`x` in the TUI does it). `--force` also sends SIGTERM to the runner pid, which, like `kill`, stops the agents at once if the runner has not finished 60 s later.

### Reading shift logs: `shiftwork logs`

`shiftwork logs [<feature>/<NN>] [-f|--follow] [--raw] [--all] [--dir <path>]` prints the shift logs in `logs/<feature>/<NN>/` as readable lines, one per event, each with its `HH:MM:SS`: the `▶ start` header (backend, model, tier, attempt), the agent's text wrapped to the terminal, tool calls as `$ npm test` or `✎ src/a.js`, dim `· turn 25,489 tokens` lines, `✖ error` in red and `■ end · <stop reason>`. Context updates and unknown events are hidden; `--raw` shows them (unknown ones as JSON). Colour is off under `NO_COLOR` or when piped.

With no ticket it shows the live runner's workers, each at its current shift log (lines prefixed `feature/NN` when there are several); with no live runner, the most recent shift log. With a ticket it shows that ticket's current attempt; `--all` prints every attempt, oldest first, each after a `── feature/NN · attempt-N.jsonl ──` header. `-f` keeps following: a new attempt file gets its own header, and following the live runner moves on with it from ticket to ticket and exits 0 when no runner is live. `Ctrl-C` stops it.

### Reading and annotating a document: `shiftwork annotate`

`shiftwork annotate [<file.md> | <dir>] [--no-open] [--port <n>] [--dir <path>]` (also `--list` and `--search "<query>"`, below) opens a markdown file — a spec, a ticket, a doc — rendered in your browser, where you mark it up for an agent. It starts a page on `127.0.0.1` (a free port, or `--port`), prints its address to stderr and opens it on the file; a directory opens its `spec.md`, else its first markdown file; with no path the page opens on the first file that has annotations, else the first file. The left side lists the repo's markdown files (filter by name, or show only the ones with annotations) and the document's contents; `node_modules`, `.git` and dot-directories other than `.scratch` are not listed. A link to another markdown file of the repo opens it in the page.

**Marking.** Select text and a small bar appears under it. Pick a type there or press its key:

| Key | Type | You add | What the agent does with it |
|---|---|---|---|
| `c` | comment | your note | takes the note into account |
| `q` | question | your question | answers it: in the document where the answer belongs there, else in its reply |
| `d` | delete | nothing | removes the quoted text |
| `v` | verify | nothing | you do not trust the text: it checks it against the code or its source, then corrects it, or keeps it and says what confirmed it |
| `u` | unclear | nothing | rewrites the quoted text so that it reads clearly |
| `r` | replace | the new text | puts your text in place of the quoted text |

`delete`, `verify` and `unclear` are one key each; you can add a note to any annotation later from its card on the right (`Add a note`). `Enter` saves a note, `Shift+Enter` starts a new line, `Esc` cancels. **Note on the whole document** adds a comment or a question that quotes nothing. Each type has its own colour in the text (a delete is struck through, a verify has a wavy underline); a click on marked text selects its card, a click on a card scrolls to its text, `×` removes the annotation.

**Finding.** `f` searches for the selection, `/` puts the cursor in the search field. Matches in the open file are highlighted (`Enter` jumps to the next, `Shift+Enter` to the previous). The results come in two parts:

- **Best matches** — the places in all the files that answer the query, the best first, each with its file and line, the headings it sits under and the text around the match. This search is forgiving: a mistyped word (`cooldwn`, `бюждет`) and another form of a word (`ticket` / `tickets`, `тікет` / `тікетів`) still match, and a place that has more of the query's words ranks higher. When a word was read as another, a **Read as** line says how. With an embedding model set (below), places that say the same in other words are found too, and marked `meaning`.
- **This file** and **Other files** — every place the text stands exactly as typed, each with its line and the text around it. This part reads markdown as a reader does — case, line breaks, emphasis marks, backticks and link targets do not matter — so text selected in the page is found in the source of the other files.

A click on a result opens its file at that place.

**Search by meaning.** By default the search goes by words, and nothing leaves your machine. To also rank by meaning — a query finds a passage that shares no word with it, in another language too if the model knows both — name an embedding model in `.shiftwork/shiftwork.json`:

```json
"embeddings": { "url": "http://localhost:11434/v1", "model": "bge-m3" }
```

- `url` is the address of any server that answers `POST <url>/embeddings` as OpenAI's does: Ollama (`ollama pull bge-m3`, then the address above), LM Studio, llama.cpp, vLLM, OpenRouter, OpenAI. `model` is the embedding model's name there. A multilingual model (`bge-m3`, `multilingual-e5-*`) suits a repo with documents in two languages.
- `keyEnv` names the environment variable that holds the server's key (`"keyEnv": "OPENAI_API_KEY"`); the key itself is never written in the config. `queryPrefix` and `documentPrefix` are for models that want one (`"query: "` / `"passage: "` for the e5 family).
- `SHIFTWORK_EMBEDDINGS_URL`, `SHIFTWORK_EMBEDDINGS_MODEL` and `SHIFTWORK_EMBEDDINGS_KEY` set or override the same from the environment; `SHIFTWORK_EMBEDDINGS_URL=off` (or `"embeddings": false`) turns it off.

With it set, **the text of the repo's markdown files is sent to that server** — pick a local one for documents that must not leave the machine. The files are cut into chunks along their headings and each chunk is embedded once, in the background: the results' heading shows `meaning 120/391` while that runs, and a search meanwhile uses the chunks embedded so far. The vectors are kept in your cache directory (`~/Library/Caches/shiftwork` on macOS, `$XDG_CACHE_HOME/shiftwork` or `~/.cache/shiftwork` elsewhere; `SHIFTWORK_CACHE_DIR` moves it), one file per repo and model, never in the repo; only a chunk whose text changed is embedded again. If the server cannot be reached, the search goes by words and says why.

**Where the annotations live.** In the document itself, in one block at its end, rewritten on every change:

```markdown
<!-- shiftwork:annotations -->
## Annotations

A reader's marks on this document, written by `shiftwork annotate`. Each names the lines (`L`) and quotes the text it is about; the reader's note is quoted under it. Act on each as its type says, then delete its item. Delete this block, both marker comments included, once no item is left.

- `question`: answer it: in the document where the answer belongs there, else in your reply
- `delete`: remove the quoted text

- **question** · L42 · "lines at or under 160 characters"
  > Why 160?
- **delete** · L57–58 · "The old paragraph … its last words."
- **comment** · document
  > Split this spec in two.
<!-- /shiftwork:annotations -->
```

The page changes nothing else in the file. `L` numbers are lines of the file; a quote longer than 240 characters is cut to its first and last words around ` … `. In a ticket the block goes under `## Comments` as `### Annotations` (the section is added when the ticket has none), so the ticket's field lines, its checkboxes and its [focus](#focus-what-a-shift-reads-first) inputs stay what they were, and the next shift, which reads the ticket's comments first, reads the annotations with them. A spec's or a doc's block is `## Annotations` at its end. While a live runner holds a ticket, the page shows that and saves nothing for it: the file is the runner's until the shift ends.

A block shown inside a fenced code block — like the example above — is the document's own text, not its annotations: `--list` does not report it and a save does not touch it. A save names the annotations it started from. When the file holds others by then (a second tab saved, an agent deleted the items it acted on) nothing is overwritten: the page merges its list with the file's — what either side added stays, what either side removed is gone — saves again, and says `Saved · merged with another tab's`. The file keeps its permissions (a private file stays private), and annotations that would take it over 2 MB, more than the page opens, are refused before anything is written.

**Nothing typed is lost.** A note that is typed and not saved is a draft. Opening another file, or pressing **Done**, with a draft on the page asks first: **Save** (it is saved, then the page goes on), **Discard**, or **Stay**; closing or reloading the tab asks the browser's own question. A save that fails — the command stopped, the connection broke — leaves the annotations on the page, says `Not saved: …` in full, and shows a **Retry** button: nothing is read back from the file over them, and the page neither opens another file nor finishes until they are saved. **Done** says what really happened: `Not finished: …` when the command could not be reached; else how many annotations were written, in how many documents, with **Copy the annotations** (the text the command printed) and **Back to the page (read-only)** — the page's server stops with the command, so the tab can still be read and changes nothing.

**In a narrow window.** Up to 860 px wide, the **Files** button opens the files and contents as a panel over the document; it closes when you pick a file or a heading, or on `esc`. The **Notes** button, with the number of annotations on it, closes and opens the annotations and search column. Up to 640 px the document has the whole width and the notes are a panel too. The bar keeps its buttons, **Done** among them, on one line: the path shortens and the status goes under them.

**How an agent gets them.**

- Any agent that reads the file reads the block, and the block says what to do: act on each item, then delete it; delete the block once it is empty.
- The command runs until you press **Done** in the page (or `Ctrl-C` in the terminal), then prints the annotations of the files you marked, and of the file it opened, to stdout, in the same form with each file's path above its items. An agent that ran `shiftwork annotate <file>` for you reads them as the command's result.
- `shiftwork annotate --list [<file.md> | <dir>]` prints the annotations already in the files (all of them, or under the path) and exits; `No annotations.` when there are none.
- `shiftwork annotate --search "<query>" [<file.md> | <dir>] [--limit <n>] [--json]` runs the same **Best matches** search without the page and exits: `path:line  headings`, then the text around the match, ten places unless `--limit` says otherwise, all files or those under the path. An agent can use it to find where the documents speak of something before it reads them.
- **Copy annotations** in the page copies the same text for every file, to paste into a conversation.

When you open the page again after the document changed, each annotation finds its quote again and takes the new line numbers at the next save. One whose text is gone stays in the list, marked as no longer where it was, until you remove it.

In the TUI the same annotations are made without the browser: `a` on a ticket row opens that ticket, and on a feature row its `spec.md`, in [the TUI's reader](#what-the-tui-does). `o` opens it in the page instead; the notice shows the address. That page has no Done button and stops when the TUI quits.

The page is for this machine only: the server listens on `127.0.0.1`, answers only requests addressed to that address, writes only what the page itself sends, and reads only markdown files under the repo root (2 MB at most each). The page loads nothing from the network. Marks in the text are painted with the CSS Custom Highlight API (current Chrome, Edge, Safari and Firefox); an older browser shows them in the list only. Images are shown as their alt text, and raw HTML as text.

### Finding repeated steps: `shiftwork reflect`

Every backend logs its agent's tool calls as `{ "type": "tool", "name", "input" }` events (the shell command, or the file path, at most 500 characters). `shiftwork reflect [--since <days>] [--min <n>] [--write] [--ab] [--dir <path>]` reads the shift logs, turns each shell command into a template (paths become `<path>`, quoted arguments `<str>`, numbers `<n>`, commit hashes `<sha>`; a leading `cd <dir> &&` and a `bash -lc '…'` wrapper are dropped) and lists the commands, and runs of 2–4 consecutive commands, seen in at least `--min` (default 3) different shifts. Each comes with its occurrences, tickets, examples and a suggested `scripts/<name>.sh` skeleton whose varying parts are arguments, ranked by occurrences × shifts. Plain lookups (`ls`, `cat`, `grep`, `sed`, …) are not suggested on their own. Advisor, review and focus-call logs (`attempt-advice*`, `attempt-review*`, `attempt-focus*`) are not mined: only worker shifts count. The report also lists verify commands that failed again and again (`Verify: failed at …` in the tickets' comments). `--since 7` keeps the last seven days of logs.

`--write` saves the report to `.scratch/reflections/<YYYY-MM-DD>.md` and files a ready-for-agent feature `.scratch/automate-<name>/`: a spec and one ticket per top suggestion (up to five), "Write script X", whose gate is `bash -n` and `test -x` on the script. Without `--write` nothing is written.

`--ab` adds a section that compares the arms of [focus](#focus-what-a-shift-reads-first) and the [advisor](#advisor-a-second-opinion-between-shifts), read from the tickets' comments; `--write` saves it with the report. A ticket's focus arm is the one its shift reports' `- Focus:` lines name (`on`, `shadow` or `control`); its advisor arm is the `- Arm:` line of its first `### Advice` block, and only tickets that reached an advice point have one. Arms a ticket line forced (`on (ticket)`, `shadow (ticket)`) are left out. Per focus arm: tickets, first-attempt resolve rate (resolved with no failed attempt, no reopen and no needs-info; a failed attempt is one the runner counts: a failed gate or a frozen-path hit, but not the gate of a shift a budget cut short and handed on, nor a dual candidate's or merge's failed gate: a dual round counts one only when neither candidate passed, unless both asked for information), shifts per ticket, reopen rate and cost per resolved ticket. Per advisor arm, counted from the first advice point on: resolved with no later needs-info, shifts and cost after it, and reopen rate. A ticket's cost adds the `- Usage:` lines of its shift reports, `### Advice` blocks and `### Focus` blocks. An arm with fewer than 20 tickets gets a warning that its difference is mostly noise. With one arm only (a `sample` of 1, the default, with or without `shadow`), there is nothing to compare, and the section says to set `focus.sample` or `advisor.sample` below 1 (for example 0.5). Pointer use is the share of the paths in the focus files that a worker shift's tool calls named, overall and per focus arm; a path counts from the repo root or a worktree, so `packages/cli/README.md` does not name a pointed `README.md`.

### How the runner picks the next ticket

The runner is the orchestrator: plain code, not a model. No orchestrator agent and no manual picking is needed. Write the tickets, start `shiftwork run`, and it works them one after another on its own.

1. **Ready tickets only.** A ticket can run when its status is `ready-for-agent` and every ticket in its `Blocked by` line is `resolved`. These tickets are the **frontier**. `needs-info`, `ready-for-human`, `wontfix` and tickets claimed by another runner are skipped — and so is every ticket of a **paused feature** (`shiftwork feature pause <feature>`), until `shiftwork feature resume <feature>`.
2. **Feature by feature.** The runner finishes one feature before it opens the next. It stays on the current feature while that feature has a ready ticket, taking its tickets by number (`01`, `02`, …). It moves on only when the feature has nothing ready: everything resolved, or the rest blocked or waiting for you.
3. **Which feature next.** A feature already started (some ticket resolved or claimed) goes before a new one; among equals, alphabetical feature name. To force an order, prefix feature names with numbers (`01-auth`, `02-billing`).
4. **For each ticket:** pick the model by routing and tier (skipping providers on cooldown), run the shift in its own worktree, run `Verify`. Passed → run the review shift on the branch if reviews are on (the default: the branch merges into the main branch only after it accepts), take the next ticket. Failed, or passed on a branch that changed a frozen path → another attempt (up to `maxAttempts`, then `needs-info`), or a handoff to the next model when a budget or provider limit runs out. A shift that ends with `<shiftwork:needs-research …/>` files a research ticket and blocks the ticket on it (section 4): the research ticket is next on the frontier.
5. **The run ends** when the frontier is empty, or on STOP. When every model of a ticket's route is cooling, the runner waits until one is back; a ticket with no usable model at all becomes `needs-info`.

With `--parallel N`, the N slots are filled in the same order: the current feature's ready tickets first, then the next feature's. `shiftwork status`, `run --dry-run` and the TUI Queue's "Frontier:" line show the frontier in this order.

You only steer by hand when you want a different order: `run --feature <name>` (one feature), `run --ticket <feature>/<NN>` (one ticket), or `n` on a ticket in the TUI. `run --dry-run` shows the order before anything is spent. It takes the same `--ticket` and `--feature`: the plan then covers only what that run would start — for one ticket with its title, model, budget and a `verify:` line of its commands — and is refused with the run's own reason, exit 1, when the ticket is not on the frontier (`--ticket pay/99 is not on the frontier: no such ticket`).

`shiftwork status` starts with the queue in one line (`4 tickets · 2 ready · 1 blocked · 1 needs-info`), before the frontier and the table of every ticket, and says when a `STOP` file is in the repo root.

A ticket with no `**Verify:**` line can run, but nothing can resolve it: its shift ends `needs-info` for a human to check. It is marked before any shift is paid for: `(no Verify)` after the ticket in `shiftwork status` and on its TUI row, `verify=manual` in `run --dry-run` (with a line naming the tickets and what to add), and `Verify: none · a human must check the result` in the TUI details.

### What the TUI does

Seven full-screen tabs (`1`–`7`, or `tab` to cycle): **Queue**, **Agents**, **Cooldowns**, **Log**, **Resolved**, **GitHub**, **Files**. A header shows the tabs, the last notice and, while a dark-factory runner is live, `dark-factory`; a footer shows the keys of the current tab and, on its last line, what `r`, `s`, `d`, `f` and `g` do right now. In a narrow terminal the header gives up the date, then the product name, then the seconds and the tab words — never the tab numbers: at 80 columns it reads `08:48 · [1 Queue]  2 Agents  …  7 Files`, at 40 `08:48 · [1 Queue]  2  3  4  5  6  7`. A notice longer than the line wraps onto a second line. The interactive view uses the terminal's alternate screen, fits its height and redraws on resize. It is in colour: the cursor row is highlighted across the full width, the status column is coloured (done green, working cyan, next bold, waits dim, needs you yellow), the `● model` marker of a live worker is cyan, cooldown rows are red, the active tab label is bold and the notice is yellow. Set `NO_COLOR` to turn colour off; `tui --once` and the plain-text fallback stay colourless — with the same status-column words. The mouse works in the interactive view: click a tab label to switch tabs, click a row to move the cursor there — a click on the row already under the cursor opens it, like `enter` — and the wheel moves the cursor. Without pi-tui, a plain-text fallback prints a frame every second; the same keys work there where they make sense (no mouse there).

| Tab | It shows | Keys |
|---|---|---|
| Queue | Features as folders (`▾ parallel 2/6 done · 2 next · 1 needs you`, zero parts omitted; `⏸` while the feature is paused) with their tickets — a fixed-width status column, then the number and title — except the fully resolved ones, which move to the Resolved tab. A feature row also shows the feature's live workers, collapsed or not: `● 12 glm-5.3` for one, `● 2 agents (12 glm-5.3, 03 grok-4.7)` for several, `● 12 pid 4242` for a ticket held by another runner's live claim. Above the list, the queue in one line: `Queue: 3/8 done · 2 next · 1 working · 1 waits · 1 needs you` (`Queue · feature pay: …` under a filter). `(no Verify)` after a ticket's number marks an open ticket that only a human can check. An empty Queue says why: no tickets yet (with the first ticket's file), all done (`press 5 for the Resolved tab`), no match for the search, or no tickets in the filtered feature | `↑↓`/`j k` move · `←→` collapse/expand · `enter` details · `n` run the ticket under the cursor (the footer names it: `n run pay/01`) · `p` pause/resume the feature · `a` read and annotate · `o` the same in the browser · `esc` back |
| Agents | One row per running shift: ticket, model, tier, shift/attempt (`advisor call` for an advisor call), tokens, cost, turns, context fill, budget, elapsed | `↑↓`/`j k` move · `enter` opens that agent's log |
| Cooldowns | Active provider cooldowns and time left | `↑↓`/`j k` move |
| Log | Tail of the selected agent's shift log (else the first live worker's) | `↑↓`/`j k` move |
| Resolved | The features whose tickets are all resolved, with the same rows (folders, tickets), cursor, fold and `enter` → details as the Queue; `n` there is refused — the ticket's status is resolved | `↑↓`/`j k` move · `←→` collapse/expand · `enter` details · `a` read and annotate · `o` the same in the browser · `esc` back |
| GitHub | The issues `run --dark-factory` imported (`.shiftwork/shiftwork-github.json`): `#<N> <title> · <feature> · <state>`, where the state — planning, working, needs-info, done, closed — comes from the feature's tickets, plus the time of the last sync | `↑↓`/`j k` move · `enter` opens the issue's feature in the Queue tab |
| Files | The repo's markdown files as a tree — directories closed at first, each with its file count (`▸ docs/ 14`); `node_modules`, `.git` and dot-directories other than `.scratch` are left out. With a name filter: the matching files, flat. After a content search: the places it found, `path:line · heading · text` | `↑↓`/`j k` move · `←→` close/open a directory · `enter` open a directory, or the file in the reader · `a` the same for a file · `o` the file in the browser · `/` filter by name, `tab` there: search the content · `esc` back |

Every tab also: `r` run the queue · `s` stop the live runner with handoff · `x` remove a `STOP` file · `d` dry-run plan · `f` filter by feature · `g` toggle dark-factory (starts `shiftwork run --dark-factory` detached when no runner is live, writes STOP when one is) · `q` quit. The footer's last line names what each does now: `r run the queue (3 ready)`, or `r run feature pay (1 ready)` under a filter; `s stop the runner (pid 4242)` while one is live.

`r` asks before it starts. The first press shows what would start — how many tickets, the first of them, the feature filter — and `r` again starts a detached runner; `esc` or any other key drops it. A second `r` while a runner is live is refused. `s` writes `STOP` only when a runner is live, like `shiftwork stop`; with none it says `no runner is running: nothing to stop (STOP not written)`, so no stale file is left to end the next run. While a `STOP` file is in the repo root, a line under the header says so (`! STOP file in the repo root: no run can start · x removes it`), `r`, `n` and `g` are refused with that reason, and `x` removes the file — refused while the runner it stops is still live. `d` opens the plan in place of the list: the lines of `run --dry-run` for the queue, or for the filtered feature, wrapped to the width; `↑↓` scroll it, `f` plans the next feature, `esc` goes back to the list.

`/` searches on the Queue and Resolved tabs and inside an open ticket's details. `n` starts `shiftwork run --ticket <feature>/<NN>` detached, like `r`; it is refused when the cursor is not on a ready frontier ticket or a runner is already live — and with `feature <feature> is paused (p resumes it)` while its feature is paused. While a ticket's details are open, `n` and `p` act on that ticket and its feature, and the cursor, fold and wheel keys do nothing until `esc` closes the details. `p` (Queue and Resolved) pauses or resumes the feature under the cursor — its folder row or one of its ticket rows: the notice says `⏸ <feature> paused` or `▶ <feature> resumed`, and the next frame (once a second) shows the frontier without the paused feature's tickets. It works while a runner is live: the current shift finishes and lands, the runner takes no further ticket of the feature. `tui --once` and the plain-text fallback keep listing every feature, resolved ones included, in the old all-in-one frame.

**The status column** — every Queue and Resolved ticket row starts with a fixed-width status column before the number and title, so on a narrow terminal the words stay whole and the title is what gets clipped. Its legend:

| Column | When |
|---|---|
| `▶ working glm-5.3` | a live worker or live claim holds it — the model, or `pid N` for another runner's claim |
| `● next #1` | on the frontier; `#N` is its place in the order the runner will take it |
| `⧗ waits 01, 03` | `ready-for-agent` with unresolved blockers — only the unresolved ones are listed |
| `? needs you` | `needs-info`; the details view shows the reason from the last shift report |
| `✋ for human` | `ready-for-human` |
| `○ triage` | `needs-triage` |
| `✔ done` | `resolved` |
| `✖ wontfix` | `wontfix` |
| `⏸ paused` | its feature is paused (`p` on its row resumes it) |

The details view opens with the same label on its first line, plus a `Reason:` line for a needs-you ticket.

`/` opens a **search prompt** (the header shows it on its own line as `/ <query> · <scope>`, and the footer swaps in the search keys while you type — a kept list filter brings the tab's keys back, a kept details search keeps its own: `enter next match · esc clear`). On the Queue or Resolved tab it filters the list to tickets whose number or title contains the query — case-insensitive — keeping their feature rows and clamping the cursor to what is left; `tab` toggles the scope between all features and the feature under the cursor when the prompt opened, `enter` stops typing and keeps the filter, `esc` clears it. With a ticket's details open, `/` searches inside the details instead: every match is highlighted (`[…]` brackets, reverse video in colour); `enter` first stops typing and keeps the search (the footer says `enter keep` while you type), and `enter` again scrolls to the next match. While you type, letters — `n`, `r`, `s`, `d`, `f`, `p`, `q` and digits included — go into the query, not their usual commands, and a pasted text goes in whole; Ctrl-C still quits.

The **Files** tab opens any markdown file of the repo in the reader, not only tickets and specs. `/` there filters the files by name as you type: every word must be in the path, as typed, mistyped (`giude`), or as letters of the file's name in order (`gdmd`); `enter` keeps the filter and the next `enter` opens the file under the cursor. `tab` in the prompt switches it to the files' content: type a query and press `enter`, and the tab lists the places that answer it, the best first — the **Best matches** search of `shiftwork annotate`, typos forgiven, by meaning too when `embeddings` is set (the head line says `by words` or `by words and meaning (<model>)`, and how a mistyped query was read). `enter` on a place opens its file at that line; `esc` goes back to the tree.

**The reader.** `a` on the Queue or Resolved tab opens the document under the cursor — a ticket row's ticket, a feature row's `spec.md` — in the TUI itself, in place of the list; `enter` on a file of the Files tab does the same for any markdown file. It makes the annotations [`shiftwork annotate`](#reading-and-annotating-a-document-shiftwork-annotate) makes, without the browser: no server, nothing to press at the end, each one written to the same block in the file at once.

```
.scratch/pay/issues/01-refund.md · L5/9 · 1 annotation: n next, N previous
   1   # 01: Refunds
   2
   3 ┃ **Status:** ready-for-agent
   4 ┃ **Type:** code
   5 ┃ **Blocked by:** None
>    ↳ question · L3–5: Is this still so?
   6
   7   - [ ] A second request is refused.
c comment · q question · d delete · v verify · u unclear · r replace
↑↓ move · f b page · space select · w document note · o browser · esc back
```

The reader shows the file as it is written, its lines numbered and wrapped to the width. An annotation sits under the last line it is about, and a bar in the margin marks its lines.

| Key | It does |
|---|---|
| `↑↓`/`j k` · `f` `b` · `g` `G` | Move the cursor a row, a page forward or back, to the first or last line. The wheel moves it too |
| `n` · `N` | Jump to the next or the previous annotation |
| `c` `q` `d` `v` `u` `r` | Mark the cursor's line: comment, question, delete, verify, unclear, replace — the page's keys. `d`, `v` and `u` are saved at once; `c`, `q` and `r` first ask for their note on the last line of the screen: type it, `enter` saves it, `esc` drops it |
| `space` | Start a selection on the cursor's line: move to the last line, then press the type key. Empty lines at its ends are left out. `space` again, or `esc`, drops it |
| `w` | A comment on the whole document |
| `e` (or `enter`) · `x` | On an annotation's row: edit its note · remove it |
| `o` | Open the same document in the browser page, at the cursor's line. From a list row `o` does it without the reader. The notice shows the page's address; the page has no Done button and stops when the TUI quits |
| `esc` | Back to the list |

While the reader is open every key is its own: `r`, `d`, `q` and the digits mark or type; they do not run, plan, quit or switch tabs. Ctrl-C quits. A pasted text goes into the note whole, on one line, and outside a prompt a paste does nothing: its letters are never commands.

An annotation made here quotes the plain text of its lines, so the page finds it in the same place; one made in the page shows here under its lines, and one whose text is gone says so. A save meets annotations written meanwhile — a browser tab, an agent that deleted the items it acted on — the way the page's does: both lists are kept. When a save fails, the annotation stays in the reader, the head line says `NOT SAVED` and the notice says why; `esc` tries again, and only a second `esc` leaves without it (Ctrl-C asks the same way). A ticket a live runner holds opens read-only: the file is the runner's until the shift ends.

The TUI only watches, starts and stops runs, pauses or resumes features, and opens a document to annotate. Models, tiers, routing and budgets are edited in `.shiftwork/shiftwork.json`; the next ticket picks up the changes.

### Reviews

Reviews are **on by default**: once a ticket's Verify gate passes on its branch, a fresh agent on the review tier reads the ticket, the spec and the branch's diff, runs Verify, and gives a verdict — **before anything lands** (`git diff <target>...HEAD` in the ticket's worktree). The branch lands only after the review accepts it, so a `reopen` never leaves rejected work on the target. The review tier is the strongest one configured — `premium` if it exists, else `standard`, else `quick`, else the first tier in `tiers` — so every ticket costs one more shift, usually on your most expensive model. Set `tier` to review somewhere cheaper, or narrow the reviews with the optional `features` and `types` filters:

```json
"review": { "tier": "standard", "features": ["signup"], "types": ["code", "refactor"] }
```

The verdict is written to the ticket as `### Review`: **accept** (the branch lands), **reopen** (back to `ready-for-agent`: nothing lands, and the next `run` continues on the same branch and worktree with the findings in its prompt), or **follow-up** (the branch lands and a new ticket is filed in the feature, with the same Verify — only once the branch has landed). A follow-up ticket files none of its own: when its review says follow-up too, the ticket resolves and records `- Follow-up: not filed — the reviewed ticket is a follow-up itself, and a follow-up files none of its own; file it manually: <title>`, so a reviewer that always finds one more thing cannot keep a run going. Before the review the runner commits the shift's work on the branch (the same `shiftwork: <feature>/<NN> …` commit that lands), so the reviewer sees it with `git diff <target>...HEAD`. **Only that commit lands, and only over a green gate.** When the review gives its verdict, the branch is put back at the commit the review was given — a commit the reviewer made, a branch it switched to or a rebase it left half-done is dropped, noted as `- Review moved the branch: put back at the reviewed commit <sha>` — and what the review left uncommitted is discarded (`- Discarded after review: …`). Then the Verify gate runs once more, on exactly that commit. If it fails, an `accept` or a `follow-up` lands nothing: the ticket records `- Not landed: verify gate failed after the review at <command> (exit N)` and `- Branch kept: <branch>`, goes to `needs-info`, and no follow-up ticket is filed. A review that cannot run at all — every review model cooling or at its concurrency cap — lands nothing: the ticket records `- Not run: …` and `- Review: not finished (no reviewer free this run)` under `### Review`, goes back to `ready-for-agent` with its branch kept, and the next run reviews it before any new work. A plan ticket (`Type: plan`) gets no review: its gate, `shiftwork tickets check`, is the check. After a reopen the branch carries one `shiftwork: <feature>/<NN> …` commit per reviewed round; all of them land. Reopen rounds are bounded by `review.maxRounds` (default 2): after that many reopens the ticket goes to `needs-info` (`review rejected it 2 times; branch <branch> kept`), the branch kept for a human. To review the landed commit instead — the ticket lands first, and a `reopen` fixes forward on top of it — set `"when": "after-land"` (`"resolve"`, its old name, still works). To turn reviews off: `"review": false` (or `{ "enabled": false }`) in the config, or `shiftwork run --no-review` for one run. With no tiers there is nothing to review on, so reviews stay off and `run` says so at start. `run` prints the review tier (or its filters) at start; `--dry-run` shows which tickets would be reviewed and where (`review=<tier> (before land)` or `(after land)`, or `review=no`).

The reviewer works **locally**: it reads the code, runs the verify gate and the repo's tests, and never calls network services or live APIs — no `gh api`, `curl` or package installs; external calls are judged by the code and the tests' stubs. The review shift runs on **its own budget**, `review.budget` (default `{ "maxWallMin": 20, "maxTurns": 60 }`, the same fields as any other budget): ticket, tier and model budgets never cap it, and `unlimited` lists don't lift it — only `review.budget` itself does. At its soft limit the reviewer is told to stop investigating and give its verdict, not to hand off.

A review must give a verdict — there is **no silent accept**. A review that ends without a valid marker (an unknown verdict word counts as none) is retried once, in a fresh context, on the next model of the review tier's chain. If that one also gives no verdict, the ticket records `- Verdict: none` and goes to `needs-info` (`review gave no verdict twice; review it by hand`): nothing lands, and a human reviews it by hand — after a landing the landed commit stays, before one the branch is kept. A review stopped by the runner stopping — a `STOP` file or a signal — is none of that: not a missing verdict, so no retry and no `needs-info`; the ticket stays as it is (after a landing: resolved, the landed commit kept; before one: back on the frontier with its branch) with `- Review: not finished (stopped)`, and the next run reviews it again: every run starts by re-reviewing the tickets whose last review never gave a verdict, before any new work — a resolved ticket owes an after-land review of the landed change, a ready one owes a before-land one, resumed in its worktree on the branch the stopped review was judging, instead of starting a new worker shift on it (`--ticket` runs re-review nothing; `--feature` narrows them like the frontier; a paused feature's tickets are not re-reviewed until it is resumed; OpenSpec tasks, which share one `.shiftwork.md`, are never resumed this way — a ready task is worked as usual by the next run, a resolved task's owed after-land review is dropped). A re-review that reopens puts the ticket back on the frontier and the same run fixes it forward; accept and follow-up only complete the review — a before-land one lands the branch it just accepted — so the ticket stays resolved; when no reviewer is free that run, the ticket keeps `- Review: not finished (no reviewer free this run)` and the next run owes the verdict again, with no worker shift in between.

### Advisor: a second opinion between shifts

The advisor is off until the config turns it on. With it on, at an **advice point**, a place where the runner has already decided to start another shift of the ticket, it asks a second model on its own tier for at most three short notes for that next shift (ADR-0008). The advice points, named in `advisor.on`:

- `verifyFailed` (on by default): after a failed Verify gate or a frozen-path hit, before the next attempt; with `onExceed.verifyFailed` set, at that fresh handoff instead;
- `stallTurns` (on by default): after a stall handoff;
- `budget` (off by default): after a fresh handoff on any other budget limit (turns, time, tokens, cost, context).

It is never called after a passing gate, when the last attempt has failed (the ticket goes to `needs-info`), around a review or a dual round, or for a plan or research ticket.

**What it sees.** One **advisor call** through the same backends as every shift, on `advisor.tier` (by default the strongest configured tier, as for the review; the last worker's model is skipped when the tier has another), in the ticket's worktree, with its own provider slot and budget. Its prompt carries what the runner saw: the ticket's text, why the last shift ended, the failing Verify output, the branch diff and the last shift's tool calls, so it needs few tool calls of its own. It answers with markers, `<shiftwork:advice severity="critical|concern|nit" note="…"/>`. The runner keeps at most three notes, critical first, each on one line; it drops nits, notes that say nothing ("looks good"), repeats of earlier advice on the ticket, and notes that suggest risky commands (installs, `curl`, `git push`, `rm -rf`, URLs) or touch the ticket's `Status:`, `Verify:` or `Frozen:` lines.

**It decides nothing.** Before the call the runner commits the branch, pins its HEAD and keeps the ticket's files; after it, it writes the ticket back, resets the branch to the pin and discards the worktree's changes. An advisor that edited the ticket loses its notes (`- Warning: the advisor edited the ticket; reverted`), and one that moved the branch is reset (`- Warning: the advisor moved the branch; reset to <sha>`). So the Verify gate alone still decides resolution. The advisor fails open: whatever goes wrong, the next shift starts as it would have. The one exception is an undo that fails twice: the ticket then goes to `needs-info` with its branch kept (`- Stopped: advisor changes could not be undone: …`), so no shift runs on files the advisor wrote. Without worktrees there is nothing to undo in, so no call is made (`- Not run: cannot undo the advisor's changes here`).

**Where the notes go.** The runner appends an `### Advice` block to the ticket's Comments:

```
### Advice — grok grok-4.7 (high) after shift 2 (verifyFailed)
- Arm: on
- critical: prompt.test.js:44 expects the Research line before the attempt line; runShift is not involved.
- Dropped: 1 nit
- Usage: 5800 in / 310 out tokens, $0.0040, 3 turns
- Time: 48s
```

A call with nothing to add writes `- Notes: none`; one that could not run writes `- Not run: <why>` (no free model on the tier, the provider at its concurrency limit, too little ticket budget left, a limit below reached). Every following worker shift's prompt gets one line pointing at the block ("Weigh them; they may be wrong."), until a shift actually works: one that ends on a provider limit or a rejected key before doing anything keeps the line for the next. Its report says `- Advice: shown · 1 note (1 critical) from shift 2`. The note text stays in the ticket: the GitHub reconcile posts a shift report up to the next heading, never an `### Advice` block.

**Spend.** One call's budget is `advisor.budget` (default `{ "maxTurns": 12, "maxWallMin": 6 }`); at its soft limit the advisor is told to give its notes now, and a reply already on its way when the limit cuts the call is kept. Its usage counts in the ticket budget, and a call that would leave the next shift too little of it is not made. At most `maxCalls` calls per ticket (counted from the ticket's own `### Advice` blocks, so the count holds across runs) and `maxCallsPerRun` per run (in dark-factory mode, per poll pass).

```json
"advisor": { "enabled": true, "shadow": false, "sample": 1, "tier": "premium", "on": ["verifyFailed", "stallTurns"], "maxCalls": 3, "maxCallsPerRun": 20, "budget": { "maxTurns": 12, "maxWallMin": 6 }, "types": [], "features": [] }
```

| Key | Meaning |
|---|---|
| `enabled` | `"advisor": true` is short for `{ "enabled": true }`. Absent or `false`: off. With no tiers at all it stays off (no tier to advise on). |
| `shadow` | Make the calls and record them (`- Kept: 2 notes, not shown to the next shift`), but put no note in the Comments and no line in a prompt: see what it would say before shifts get it. |
| `sample` | The share of tickets (0 to 1, by a stable hash of the ticket's id) whose advice points make a call. The others are the `control` arm: `- Arm: control · not called`, no call. |
| `tier` | Where the calls run; the strongest configured tier by default. |
| `on` | The advice points that make a call: any of `verifyFailed`, `stallTurns`, `budget`. |
| `maxCalls`, `maxCallsPerRun` | At most this many calls per ticket (default 3) and per run (default 20). |
| `budget` | One call's budget (default `{ "maxTurns": 12, "maxWallMin": 6 }`; a `null` field lifts that default). |
| `types`, `features` | When not empty, only tickets of these types (the type they route as) or features get advice. Plan and research tickets never do. |

A ticket can change its own arm with an `**Advisor:**` line: `off`, `on` (wins over `shadow` and `sample`) or `shadow`, any case, bold form only. It never turns on an advisor that the config leaves off, and `shiftwork tickets check` reports any other value. `shiftwork run --no-advisor` turns the advisor off for one run. `run` says at start what it will do (`shiftwork: advisor · premium tier after verifyFailed, stallTurns · at most 3 per ticket`, or `advisor off (--no-advisor)`, `advisor off: needs worktrees`, `advisor off: no tier to advise on; set advisor.tier`), and `--dry-run` shows an `advisor=premium after verifyFailed,stallTurns` column, `advisor=no` for a ticket it leaves out. The TUI's Agents tab, `shiftwork status` and the pi widget show a running call as `advisor call`; its log is `logs/<feature>/<NN>/attempt-advice.jsonl`.

**Your own advisor instructions.** `.shiftwork/shiftwork-advisor.md`, when it exists, is appended to the advisor's built-in instructions in every advisor call, never in their place, and reaches no other shift.

**A repo with its own worker prompt.** `init` writes `.shiftwork/shiftwork-worker.md`, and every shift gets that copy instead of the built-in worker prompt. A copy written before the advisor and the focus call existed tells the worker never to write `### Shift` headings, but not `### Advice` or `### Focus` ones. Add them, so the rule reads: never write headings that start with "### Shift", "### Advice" or "### Focus" (the runner writes those). Without it the damage is bounded: the runner counts and compares only the advice blocks it wrote itself, so a worker-written `### Advice` heading can at most suppress a call or a note, never add one to a prompt; and a focus call's approach is read from the focus file, never from a `### Focus` heading.

### Dual shifts: two models, then a merge

A ticket can be worked by **two models at once**, then merged (ADR-0007). On the ticket's first round, two candidate shifts run on two models, from different providers when the config has them. Each works in its own worktree on `shiftwork/<feature>-<NN>-a` / `-b`, at the same time when the provider slots allow, and each goes through its own Verify gate. Then:

- **both pass** → a **merge shift** on `dual.mergeTier` (default: the review tier) starts in the ticket's own worktree, created from A's branch. Its prompt points at both branch diffs (`git diff <target>...<branch>`), and the agent combines the best of both and runs Verify. If the merge fails its gate, A's branch is taken;
- **one passes** → its branch is taken, and no merge shift runs;
- **neither passes** → this counts as a failed attempt: the next one is an ordinary single shift from the target (or `needs-info` at `maxAttempts`).

The ticket's branch then goes through the usual review and landing. The ticket records a shift report for each candidate and for the merge, plus `### Dual — A: <model>, <verify>; B: <model>, <verify>; merge: <outcome>`. The candidate branches are removed when the ticket lands and kept otherwise. Retries, reopens and handoffs stay single.

```json
"dual": { "enabled": true, "types": ["code"], "features": ["signup"], "mergeTier": "premium", "budget": { "maxTurns": 40 } }
```

`models: ["a/m1", "claude:sonnet"]` pins the two models, and `tiers: ["standard", "premium"]` routes the candidates on two tiers instead; set one of them, not both. Without either, A is the ticket's usual route and B is the next model on another provider. `budget` is the merge shift's budget. Each candidate gets the normal shift budget, and the ticket budget still totals every shift: once it is spent, the merge is skipped and A taken. A ticket opts in by itself with `**Dual:** yes`, or out with `**Dual:** no`. Dual shifts need worktrees and Verify commands: without them (`worktree.enabled: false`, `--no-worktree`), or with no second model, the ticket runs as a single shift and records a `### Dual` warning. A plan or research ticket is never dual.

### Jobs: scripts by order or schedule (`shiftwork jobs`)

Not every task needs a model. `shiftwork jobs` runs plain shell commands from `.shiftwork/jobs.json`, one input file at a time, and remembers which items are done, so a stopped or failed batch picks up where it left off. Example — subtitles for every video (`docs/examples/jobs.translate-videos.json` has the full file):

```json
{ "jobs": [
  { "name": "translate", "run": "scripts/translate.sh {input} {output}",
    "inputs": "videos/**/*.mp4", "output": "subs/{stem}.srt",
    "retries": 1, "timeoutMin": 90, "ticket": true, "schedule": { "at": "02:30" } }
] }
```

- `run` is a `sh -c` command run at the repo root. `{input}` `{stem}` `{dir}` `{output}` `{name}` are filled in and shell-quoted. `env` adds environment variables.
- `inputs` is a glob inside the repo (`*`, `?`, `**`), sorted. Each matching file is one item. Without `inputs` the job is one action and runs afresh every time.
- `output` is a path template. An item whose output already exists counts as done (`--force` reruns it), and exit 0 without the output counts as a failure. A run that failed or was cut short does not make its item done by the file it left behind: the item stays failed (or runs again) until a run of it succeeds. A done item runs again when its output file is missing, and the run says so (`done before, but <output> is missing; it runs again`) — so a later job should not move or delete an earlier job's outputs. A job without `output` is done by the state alone: use `--item <input>` or `--force` to run a finished item again.
- `order` and `after: ["job"]` set the order. A job is skipped when the job it runs after failed in the same run. `concurrency` runs that many items at once (default 1). `timeoutMin` defaults to 60.
- `retries`: extra attempts for each item. A re-run skips done items and retries failed ones while attempts remain. `--retry-failed` starts them over.
- `"ticket": true`: when an item fails every attempt, a `ready-for-agent` ticket is written to `.scratch/jobs-<name>/issues/` with the command, the exit code and the log tail, so `shiftwork run` can send an agent to fix the script. Its Verify is `shiftwork jobs run <name> --item=<input>` — it re-runs that one item afresh, and fails when the worktree has no such input (an input that is not in git) — or `shiftwork jobs run <name> --retry-failed` for a job without `inputs`. Tickets written by an earlier version, whose Verify was `--retry-failed` for every job, get the `--item` line the next time `shiftwork jobs run` or `shiftwork run` starts (not a ticket in work or resolved, nor one whose Verify you changed). An item keeps one open ticket: a new one is written only after the earlier one is resolved or deleted. Once its ticket is resolved, an item that was out of attempts runs again on the next `jobs run`, with no `--retry-failed`.
- `schedule`: `{ "everyMin": 60 }`, `{ "at": "02:30" }` (local time) or `{ "cron": "0 3 * * 1-5" }` (5 fields with `*`, lists, ranges and `/step`). Jobs due at the same time run together, in `after` order. `jobs watch` only runs jobs that have a `schedule`.

Commands: `shiftwork jobs list` (schedule, next due time, done/failed/pending counts), `jobs run [name...] [--force] [--retry-failed] [--dry-run]`, `jobs run <name> --item <input>` (that one item, afresh; exit 1 when the job has no such item), `jobs watch` (runs scheduled jobs when they are due and sleeps between them; a job whose `after` job has failed items is skipped until they pass), `jobs status [name...]` (every item that isn't done, with its log; an item a live run is on shows as `running` with that run's pid). Item state lives in `.shiftwork/jobs-state.json` (keep it out of git; the runner never lands a worktree's copy of it), logs in `logs/jobs/<name>/<stem>.log`. An item whose run was cut short (the process was killed) runs again, and that attempt is not counted. While an item runs, its record in `jobs-state.json` names the process that took it: a second `jobs run` or `jobs watch` (even with `--force` or `--item`) leaves that item to it, reports it as `running in another run`, and exits 2. Once that process is gone the item counts as cut short. A `STOP` file or Ctrl-C stops after the running items finish. A second Ctrl-C kills them. Exit codes: 0 all done · 2 some items failed or were left to another run · 3 stopped · 1 error.

## 8. A full config example

One `.shiftwork/shiftwork.json` that uses most of this guide: five different agents, a local model, model profiles, parallel runs and reviews.

```json
{
  "defaultType": "code",
  "thinking": "medium",
  "maxAttempts": 3,
  "maxHandoffs": 3,
  "maxLimitRetries": 10,
  "verifyTimeoutMin": 20,
  "softLimitPct": 80,
  "parallel": 2,
  "worktree": { "enabled": true, "setup": ["npm ci --ignore-scripts"] },

  "tiers": {
    "local":    { "chain": ["ollama/qwen2.5-coder:7b"], "thinking": "off" },
    "quick":    { "chain": ["opencode:opencode-go/kimi-k3", "openrouter/qwen/qwen3.8-27b:free", "cursor:auto"],
                  "thinking": "low", "skills": ["core", "design"], "preload": ["core"],
                  "budget": { "maxTurns": 40, "maxContextPct": 60, "stallTurns": 5 } },
    "standard": { "chain": ["claude:sonnet", "codex:gpt-5.6-terra", "xai/grok-4.6"],
                  "skills": ["core"],
                  "budget": { "maxCostUsd": 1.5, "maxTokens": 3000000 } },
    "premium":  { "chain": ["claude:opus", "grok:grok-4.7", "openrouter/anthropic/claude-opus-5"],
                  "thinking": "high",
                  "budget": { "maxCostUsd": 3, "maxContextPct": 70 } }
  },

  "routing": {
    "git":      { "tier": "quick", "thinking": "low" },
    "docs":     { "tier": "local" },
    "test":     { "tier": "standard" },
    "code":     { "tier": "standard" },
    "refactor": { "tier": "premium" },
    "infra":    { "model": "claude:opus" }
  },

  "models": {
    "ollama/qwen2.5-coder:7b":            { "contextWindow": 32768 },
    "xai/grok-4.6":                       { "thinking": "high" },
    "openrouter/anthropic/claude-opus-5": { "budget": { "maxCostUsd": 3 } },
    "claude:opus":                        { "budget": { "maxCostUsd": 4, "maxTurns": 120 } }
  },

  "budgets": {
    "default": { "maxTurns": 60, "maxWallMin": 45, "stallTurns": 8 },
    "ticket":  { "maxCostUsd": 8, "maxWallMin": 120 }
  },

  "onExceed": {
    "maxCostUsd":    { "to": "downgrade", "mode": "new-process" },
    "maxTokens":     { "to": "downgrade", "mode": "new-process" },
    "maxTurns":      { "to": "next",      "mode": "new-process" },
    "maxWallMin":    { "to": "next",      "mode": "new-process" },
    "maxContextPct": { "to": "same-tier", "mode": "new-process" },
    "stallTurns":    { "to": "escalate",  "mode": "new-process" },
    "verifyFailed":  { "to": "escalate",  "mode": "new-process" }
  },

  "crossTier": "up",
  "paidProviders": ["openrouter", "xai"],
  "preferWaitMin": 20,
  "cooldown": { "rate": "15m", "usage": "5h", "quota": "24h", "server": "5m" },
  "concurrency": { "ollama": 1, "claude": 1 },

  "skillSources": { "tdd": "/home/me/.agents/skills/tdd", "design": "./skills/design" },
  "skillGroups":  { "core": ["tdd"], "design": ["design"] },
  "focus": true,

  "review": { "tier": "premium", "types": ["code", "refactor"] },
  "advisor": { "enabled": true, "types": ["code", "refactor"] },
  "jev": { "enabled": true, "model": ["typesafe/jev-latest", "opencode/jev-1.13-free"] },

  "pi":       { "timeoutMs": 10800000 },
  "claude":   { "args": ["--max-turns", "200"], "timeoutMs": 3600000 },
  "codex":    { "sandbox": "workspace-write" },
  "opencode": { "timeoutMs": 3600000 },
  "grok":     { "command": "grok" },
  "cursor":   { "command": "cursor-agent" }
}
```

What it does:

- **Four tiers on different agents.** `local`: Ollama only. `quick`: OpenCode → a free OpenRouter model through pi → Cursor. `standard`: Claude Code → Codex → Grok through pi. `premium`: Claude Code with Opus → Grok Build → Opus through OpenRouter.
- **Routes.** Docs go to the local model, and `infra` always goes to `claude:opus`, whatever the tiers say.
- **Model profiles.** Ollama's context fill is measured against 32k. `xai/grok-4.6` reasons at `high` although tier `standard` says `medium`. `claude:opus` gets its own budget.
- **Tier `premium`'s `thinking` (`high`)** reaches `openrouter/anthropic/claude-opus-5` (pi) and `grok:grok-4.7` (as `--reasoning-effort high`); `claude:opus` doesn't get it (section 2).
- **Parallelism.** Two tickets at once, each in its own worktree, but at most one shift on Ollama (one GPU) and one on Claude Code (one subscription).
- **Money.** `openrouter` and `xai` are paid. If a free model is back within 20 minutes, Shiftwork waits for it. When a whole tier is cooling, it borrows from the tier above (`crossTier: "up"`).
- **Reviews** (on by default) run on `premium`, for `code` and `refactor` tickets only.
- **Focus** is on: before a ticket's first shift, the runner picks by code the files, ADRs and skill groups it names or matches and points every shift at them; `git` and `docs` tickets get none (section 4, "Focus").
- **The advisor** is on for `code` and `refactor` tickets: after a failed Verify gate or a stall handoff, a model on `premium` gives the next shift at most three notes (section 7, "Advisor").

Check it before a run:

```bash
npx shiftwork run --dry-run
```

```
f/04  type=code  tier=standard  model=claude:sonnet  thinking=medium  budget=$1.5 · 3000000 tok · 60 turns · 45 min · 8 stall  review=premium (before land)  focus=on · 3 pointers · skills core  advisor=premium after verifyFailed,stallTurns
f/03  type=docs  tier=local  model=ollama/qwen2.5-coder:7b  thinking=off  budget=$8 · 60 turns · 45 min · 8 stall  review=no  focus=off (type docs)  advisor=no
f/05  type=infra  tier=premium  model=claude:opus  thinking=high  budget=$4 · 120 turns · 45 min · 70% ctx · 8 stall  review=no  focus=on · 2 pointers · skills none  advisor=no
```

## Dark-factory: labels

Dark-factory mode takes work from GitHub **issues** instead of `.scratch/`: you hand an issue over with one label, Shiftwork plans and builds it, and reports back on the issue with comments and its own labels. Every label has one meaning:

| Label | Meaning | Who sets it |
|---|---|---|
| `shiftwork:in` | The issue is handed to Shiftwork: only issues with this label are taken, and only from a collaborator (its author, or who added this label) | You, or any collaborator |
| `shiftwork:working` | A ticket of the issue is being worked on | Shiftwork |
| `shiftwork:needs-info` | Shiftwork asked a question in a comment and the issue waits for an answer | Shiftwork |
| `shiftwork:done` | Every ticket of the issue is resolved | Shiftwork |

Rename them in the `github` block of `.shiftwork/shiftwork.json`. Only `in` is required — without it there is no way to hand an issue over; the others default to the names above:

```json
"github": {
  "repo": "owner/name",
  "labels": {
    "in": "shiftwork:in",
    "working": "shiftwork:working",
    "needsInfo": "shiftwork:needs-info",
    "done": "shiftwork:done"
  }
}
```

`repo` is `owner/name` (defaults to the `origin` remote). A missing label is an error, never silently created: dark-factory exits with the missing names and tells you to run the command below.

Shiftwork does all GitHub work with the GitHub CLI and its login — no token in the config, and Shiftwork never reads or stores one. Set it up once:

1. Install the GitHub CLI: <https://cli.github.com>. Shiftwork runs your installed `gh` (point at it with `"gh": "/path/to/gh"` in the `github` block when it is not on PATH).
2. Log in: `gh auth login`.
3. Check the login: `gh auth status`.
4. Add the `github` block (above) to `.shiftwork/shiftwork.json`.
5. Create the labels: `npx shiftwork github labels --create`. It prints `✔ name exists` / `✖ name missing` for each configured label and creates the missing ones with a colour and a description; it never edits or deletes a label. Without `--create` it only checks, and exits 1 when a label is missing.
6. Hand work over: a collaborator puts the `in` label on an issue.

## Dark-factory mode

`npx shiftwork run --dark-factory` from a git clone is enough: the CLI puts `shiftwork` on PATH so the planning ticket's Verify (`shiftwork tickets check`) and agent shells find this same binary — no global `shiftwork` install. It runs the whole loop unattended: every `github.pollMin` minutes (default 5) it polls the repo's issues, imports the new ones, reports back, works the frontier until it is empty, reports back again, and waits for the next poll. It stops like any runner: `shiftwork stop --dark-factory`, a STOP file or a signal ends it after the current shift. `npx shiftwork run --dark-factory --once` does one poll plus one frontier pass, then exits.

The TUI has a hand on it: the **GitHub** tab (`6`) lists the imported issues and the time of the last sync, and `g` starts `run --dark-factory` detached when no runner is live (a second `g`, like `s`, writes STOP); the header shows `dark-factory` while it runs.

How it treats the issues:

- **Collaborators only.** An issue is imported only when its author is a collaborator of the repo (plus the logins in `github.authors`), or when the last one to add the `in` label was — so a collaborator can hand over an outsider's issue by labelling it. Logins compare case-insensitively. Issue text is untrusted input to an unattended agent, so any other issue is ignored (dark-factory prints `github#N skipped: …` once per issue), and so is an issue without the `in` label. When your `gh` token cannot list the collaborators (no push access: a 403), dark-factory warns once and trusts only your own login plus `github.authors`. Each issue becomes a feature under `.scratch/`: a spec (the issue itself) and a planning ticket that splits it into implementation tickets.
- **It reports back, never deletes.** A comment when work starts, a comment per resolved ticket with its shift report and links to the landed commits, a question when a ticket needs information — and a collaborator's answer to that question goes back into the ticket, as a Markdown quote (`> …`), so no line of it reads as a ticket field or a Shiftwork marker. Only a comment written after the question answers it. A collaborator's comment that comes later still, when the answered ticket is back in work, is added to that ticket and to the spec as a follow-up (`### Follow-up from @login`), changing no status; `#NN` at its start names the ticket. Once the ticket is resolved, comments stay on GitHub. An edit of the issue description answers it too, when the one who edited it is a collaborator (or in `github.authors`). The "work started" comment and the `working` label go out while the ticket is being worked, not only after the pass. While a ticket of a feature waits in `needs-info`, dark-factory works no other ticket of that feature until the answer is in; other features go on. See [`Dark-factory: labels`](#dark-factory-labels) for the labels it sets.
- **Closing.** When every ticket of an issue is resolved, the issue is closed with a summary comment (`github.autoClose`, default true). Nothing on GitHub is ever deleted.
- **Planning tier.** Each imported issue starts with a planning ticket (`**Type:** plan`) that writes the implementation tickets. `github.planTier` routes it to a tier (e.g. a cheap one), unless the config already routes `plan`.
- **Imported once.** What has been imported is recorded in `.shiftwork/shiftwork-github.json`, which is not in git. When that file is gone but the issue's feature still has its ticket 01 under `.scratch/` (a fresh clone, a deleted `.shiftwork/`), the issue is adopted as it stands: nothing is written over the spec or the tickets, and what their statuses show as already reported is not posted again.
- **Push.** The runner lands on local `main`; the commit links in the comments resolve only once the commits are on GitHub. Set `"push": true` in the `github` block and dark-factory runs `git push origin HEAD` in the main checkout after every pass that landed commits. Without it the comments show the short shas only.

- **GitHub hiccups.** A failing `gh` call during a poll (network, a 5xx, a rate limit) is one `dark-factory: GitHub poll failed: …` line, not the end of the watcher: the frontier pass still runs, and the wait before the next poll doubles (up to an hour) until a poll gets through. A call that fails for one issue (`dark-factory: GitHub sync of github#N failed: …`) holds up that issue only; the others are synced as usual.

At start, before anything is imported, dark-factory checks your `gh` and its labels: no GitHub CLI, no logged-in `gh`, or a missing label each ends it with an error and how to fix it. Set up all of it once in [`Dark-factory: labels`](#dark-factory-labels).

## 9. Not there yet

- Editing config from the TUI.
