# Focus and advisor: design

Proposed design for `spec.md` in this directory. Repo paths are relative to the repo root. Line numbers are from the working tree of 2026-12-06 (after the 0.3.0 review fixes, uncommitted then); they drift as the code changes, so look a symbol up by name when a line no longer matches. The tickets are `issues/NN-*.md`; their § numbers refer to this file. Upstream CLI facts (live input, resume) are in `upstream-facts.md`.

This design came out of three competing drafts (lean, hybrid, omp parity), three judges (architecture, operator value, feasibility), a synthesis and an adversarial review. Section 9 says why the other drafts lost.

**Operator decisions, 2026-12-06** (§8): a model step prepares each ticket, which is the focus call of §3.14 (D8); the advisor runs between shifts (D10, D11); in this repo both features are fully on, with no shadow or sample period (D1, D4).
## 1. Overview

1. **Focus is plain core code.**
   - **When it runs.** Each time the runner takes a ticket: right after Jev (`runner.js:694`), before the dual round (`runner.js:704-707`) and before the worktree is prepared (`runner.js:724`).
   - **What it reads.** The ticket's own text through a new optional `tracker.ticketHead(ticket)`: the head above `## Comments` for scratch tickets, the `tasks.md` item plus the start of `proposal.md` for OpenSpec items.
   - **What it picks.** Skill groups, matched against a **skill catalog** read from `SKILL.md` frontmatter, plus up to 6 **context pointers**: named paths that exist, symbol files, resolved blockers, ADRs, `CONTEXT.md`. Pointers into `.scratch/` are absolute root paths, because a worktree's `.scratch/` is a stale copy.
   - **What it writes.** A runner-owned **focus file** at `.scratch/<feature>/focus/<NN>.md`. Every worker shift gets the pointers in its prompt (at most 1200 characters), plus one line asking it to state which files it will change and how it will prove it.
   - **What it does not do.** Code focus makes no model call, and focus never changes a route.
   - **Focus call (the operator's choice, D8; §3.14).** When `focus.call` is on, one short model call before the first shift of a claim reads the ticket and the code in a throwaway worktree. It writes the ticket's **approach**, extra pointers and skill picks. The runner validates them into the focus file, and workers get a pointer to it. The call is cached by the ticket's inputs and fails open to code focus.
2. **The advisor is a second model, called only at an advice point between shifts.** Advice points are: after a failed verify gate (or a frozen-path hit), after a stall handoff, and (opt-in) after a budget handoff.
   - It runs through the backend seam the way the review shift does: its own tier, provider slot and budget.
   - **Guard.** Before the call the runner commits the branch, pins its HEAD and keeps the ticket's files. After the call it writes the ticket's files back if they changed, rewinds the branch to the pin if it moved, and discards worktree changes. A ticket edit also drops the notes. If the undo itself fails, the claim ends at needs-info: the one place the advisor fails closed.
   - The runner puts the facts it saw (ticket text, failing output, branch diff, last tool calls) into the advisor's prompt.
   - At most 3 **advice notes** survive (`critical` / `concern` / `nit`; nits dropped), each collapsed to one line. They go into an `### Advice` block, and the next worker shift that actually works gets one line pointing at it. This works the same on all six backends.
3. **Off by default; each feature is turned on separately.**
   - Each has a config block, a ticket line (`**Focus:**`, `**Advisor:**`) and a flag (`--no-focus`, `--no-advisor`).
   - **One precedence rule for both.** A flag, an absent block or `enabled: false` always gives off. A ticket line can only narrow inside an enabled block (`off`, `shadow`) or force `on` over `sample` and `shadow`. Any other value is ignored.
   - `shadow` and a stable-hash `sample` produce machine-readable arms: `- Focus:` on every worker report, `- Arm:` in every `### Advice` block (control included). `shiftwork reflect --ab` turns them into per-arm outcomes.
4. **Zero-cost fixes ship first.**
   - `tickets check` rejects unknown or comma-separated `**Skills:**` groups.
   - Plan shifts see the catalog.
   - Shift reports record the route's skill groups.
   - The pi `swapModel` follow-up bug is fixed.
5. **Spend is counted and bounded.**
   - Advisor usage counts in all four ticket-budget fields.
   - The advisor is skipped when the ticket budget cannot fit its call and still leave room for the next shift.
   - Calls per ticket are counted from the ticket's own `### Advice` headings, so the count survives a new claim. Calls per `runFrontier` pass are limited too, reserved before the first `await` so parallel workers cannot exceed the limit.
6. **Notes are not lost at a hard limit.** For advisor calls, `runShift` reads on after it aborts the call (at most 2 s) and keeps the text that was already on its way. Today a pi reply to the wrap-up always arrives in the message whose `turn` event trips the hard limit, and codex text arrives only at the abort.
7. **Phase 3 is optional and starts at the operator's call (D10).** `reflect --ab` can show a gain only after a shadow or sample period; this repo turns both features fully on (D1, D4). It adds a classifier skill pick (cached in the focus file), read-only advisor routes decided before the backend starts, and live advice steered into pi shifts.
8. **ADRs.** ADR-0003, ADR-0004 and ADR-0005 are kept; there is no departure. The design departs from one precedent on purpose: `**Dual:** yes` can turn dual shifts on over `enabled: false` (`runner.js:70-80`); `**Focus:**` and `**Advisor:**` cannot, because ticket text written from untrusted GitHub issue text (ADR-0006) must not start paid calls.

## 2. Vocabulary

Each term below was checked against every `_Avoid_` line in `CONTEXT.md`. No new term reuses a word another entry lists under `_Avoid_`.

| Term | Definition | _Avoid_ |
|---|---|---|
| **Focus** | The skill groups and context pointers the runner picks for a ticket each time it takes it, by code and, when `focus.call` is on, with a focus call; every shift of that claim is pointed at them. | preparation, prep, briefing, priming, warm-up. "prepare" is `workspace.prepare` (`runner.js:724`); "plan" is a ticket Type (`runner.js:94-96`) |
| **Focus file** | The runner-owned `.scratch/<feature>/focus/<NN>.md`: the focus as written for the operator and later claims, with the hash of its inputs. Code pointers are never read back from it; a focus call's record (§3.14) and, in phase 3, a classifier pick (§3.8) are, validated again. | brief, context pack, primer, summary (Handoff note's word) |
| **Context pointer** | A repo path the focus names for a shift to read, with a reason of a few words, never the file's content (`RESEARCH.md:132`). | snippet, excerpt, attachment |
| **Skill catalog** | The configured skill groups with each skill's name and description, read by code from the `SKILL.md` frontmatter of `skillSources`. | registry (`backend-registry.js`), skill index, manifest |
| **Focus call** | One fresh-context exchange with a model through the backend, before a claim's first shift, in a throwaway worktree: it reads the ticket and the code and writes the ticket's approach, extra context pointers and skill picks, which the runner validates into the focus file. Its own tier, provider slot and budget; no shift number. | prep shift, focus session, focus run (Shift's words), briefing |
| **Approach** | The one to five sentences a focus call writes on how to do a ticket: which files to change, how its Verify commands will prove it, what to watch for. Kept in the focus file and pointed at from every worker shift's prompt; weighed, never obeyed. | plan (a ticket Type), brief, strategy, recipe |
| **Advisor** | A second model, on its own tier, that the runner asks at an advice point for at most three advice notes for a ticket's next shift. It reads and decides nothing; the runner undoes what it changes. | supervisor, watchdog, critic, reviewer, coach, copilot, orchestrator (Runner's word) |
| **Advisor call** | One fresh-context exchange with the advisor through the backend, with its own provider slot and budget. It takes no shift number and writes an `### Advice` block, not a shift report. | advisor session, advisor run (Shift's words), advisor review (Review shift's territory), consultation |
| **Advice point** | A place between two shifts of one ticket where the runner may make an advisor call: after a failed verify gate or frozen-path hit, after a stall handoff, and when configured after a budget handoff. | checkpoint (gh-9 framing, `.scratch/gh-9-graph-harrness/research.md:35`), hook, breakpoint, iteration |
| **Advice note** | One note from an advisor call with a severity of `critical`, `concern` or `nit`, recorded on one line under `### Advice` and pointed at from the next worker shift's prompt. | advisory (ADR-0003's word), finding (a review's), warning (shift-report `- Warning:`), hint; for the severity: blocker (glossary **Blocker**), level (Tier's word), priority |

**Words this design keeps out of its prose.** Each is listed under some glossary entry's `_Avoid_`:
- session, run, iteration (Shift); `shiftwork run` appears only as the command's name
- loop, orchestrator, daemon (Runner); loop, hang (Stall)
- queue, backlog (Frontier)
- cap, quota (Budget)
- race (Dual shift); `Promise.race` appears only as code
- retry, try (Attempt)
- checks, tests, acceptance step (Verify gate); "tests" means test files only
- sync, pushback (Reconcile step); `npm run sync-skills` appears only as a command
- task, issue, job (Ticket); "issue" means a GitHub issue only, and `tasks.md` is a file name
- dependency (Blocker)
- size, level, class (Tier)
- switch, transfer, failover (Handoff)
- summary, progress file (Handoff note)
- escalation (Research rollback)
- harness, engine (Backend)
- thread, child process (Worker)
- pool (Chain); backoff (Cooldown); project (Feature)

"Config" means only `.shiftwork/shiftwork.json`. Code insertion points are called "insertion points" or "sites".

## 3. Focus

### 3.1 Insertion point, when it runs, and the arm

**Insertion point.** `workTicket`, right after `classifyUntyped` (`runner.js:694`), before the dual decision (`runner.js:704-707`) and before `workspace.prepare` (`runner.js:724`).
- Focus needs no worktree: it reads the root checkout, which is the target branch as it stands.
- So it can never create the ticket's own worktree before a dual merge. `prepare(ticket, { from })` reuses an existing worktree and applies `from` only to a new branch (`git.js:312-353`).
- Dual candidates get the same focus through the `runDualShifts` context (`runner.js:706`, used in the candidate prompt at `runner.js:1505`).

**Runs once per claim** (each `workTicket` call):
- the first claim;
- every return: after a reopen, a needs-info answer, a STOP, or a research rollback.

It is recomputed every time, because it costs no model call. The focus file is rewritten only when its bytes change.

**Per shift, nothing is recomputed.** `focusLines(focus, route, { root })` only filters the skill pointers by the shift's route, because a handoff can change the tier.

**The arm: one precedence rule for focus and the advisor.** A pure helper `armOf({ block, own, filtered, sampleKey })` in `focus.js` serves `focusArm(config, ticket, type)` and `advisorArm(config, ticket, type)` (§4.9). `type` is `ticket.type ?? classification?.type ?? config.defaultType`, the planner's order (`planner.js:102-108`).

| # | Condition | Arm |
|---|---|---|
| 1 | No block, `enabled: false`, or the flag (`--no-focus` sets `focus: false` for that invocation) | `off`. Nothing in the ticket changes this |
| 2 | The ticket line is `off` | `off (ticket)` |
| 3 | Filtered out: focus `skipTypes` (default `["git", "docs"]`) or `features` | `off (<why>)` |
| 4 | The ticket line is `on` | `on (ticket)`, over `sample` and `shadow` |
| 5 | The ticket line is `shadow` | `shadow (ticket)` |
| 6 | Outside `inSample("focus:<f>/<NN>", focus.sample)` | `control`: the file is written with code focus only, nothing reaches the prompt, and no focus call is made |
| 7 | `focus.shadow` set | `shadow`: the file is written; with `focus.call` on the focus call is made and its approach stays in the file; nothing reaches the prompt |
| 8 | Otherwise | `on` |

- **Ticket line values.** `on`, `off` and `shadow`, any case. Any other value is ignored, as if the line were absent, and `shiftwork tickets check` reports it (§3.9).
- **Arms set by the ticket line** carry `(ticket)` in the report line and are left out of `reflect --ab`, so a forced arm never skews a comparison.
- **Why not the `**Dual:** yes` precedent** (`runner.js:70-80`): a ticket line that could turn on an absent block, or one with `enabled: false`, would let a planning shift, writing from untrusted GitHub issue text (ADR-0006), start paid advisor calls on a tier the operator never configured. With no advisor block there is not even a tier to run on.

**Ticket types.**
- Plan and research tickets get pointers.
- They do not get the "read the pointers you need" line, because their work is tracker files (`runner.js:94-96`).

### 3.2 Inputs

- **Ticket head.** `tracker.ticketHead(ticket)` when the tracker has it; otherwise `splitComments(fileText).head` (`tracker.js:191`).
  - Scratch tracker: the text above `## Comments`. Never the Comments: they carry GitHub replies and may not set fields (`index.js:34-36`).
  - OpenSpec tracker: §3.10.
- **Normalized head, for the hash only.** The `**Status:**` line is removed, and every checkbox becomes `- [ ]`. Workers may tick boxes (`prompt.js:23`), and the claim rewrites Status.
- **Skill config.** `skillGroups`, `skillSources` → the skill catalog.
- **Repo docs read from `root`.**
  - `docs/adr/*.md`: the `#` title and the first 600 characters of each.
  - Whether `CONTEXT.md` exists.
- **Resolved blockers.** `tracker.list()` filtered to the ticket's `blockedBy`.
- **Symbol lookup.** An optional workspace method `grepFiles(words, { max })` (new, `git.js`). It is skipped when the workspace lacks it, the same pattern as `changedFiles` (`runner.js:103-107`).
- **`config.focus`.**

### 3.3 Skills

**Catalog source: new `packages/core/src/skills.js`, `skillCatalog(config, root)`.**
- Groups in config order; for each group, its sources resolved against `root`. A directory means its `SKILL.md`.
- `name` and `description` come from the frontmatter. Single-line, quoted, and `>` / `|` block values are supported.
- A missing name falls back to the directory name. Descriptions are cut to 300 characters.
- An unreadable source gets `missing: true` and a warning, and is never pointed at.
- No code reads frontmatter today; `groupsToPaths` only maps names to paths (`planner.js:527-543`).
- This repo sets no `skillSources` (`.shiftwork/shiftwork.json`), so skill focus stays empty here until the operator adds them (decision D9).

**Selection: two channels by code, neither costs a model call.** With `focus.call` on, the focus call's picks are a third (§3.14).

1. **Explicit, at plan time.**
   - Plan prompts list the catalog (ticket 04).
   - `tickets check` rejects unknown groups and comma separators.
   - Today an invented group passes the plan gate. It fails only at first routing: `ensureGroup` throws (`planner.js:521-525`), `planTicketShift` turns that into a stop (`runner.js:86-92`), and the ticket goes to needs-info.
   - `parseTicket` splits Skills on whitespace (`index.js:59`), so `+core, -git` yields the group `core,`.
   - A ticket's `**Skills:**` line keeps today's meaning (`planner.js:488-519`). When the line is present, the matcher reports the ticket's `+` groups and picks nothing itself.
2. **Match by code, at claim time (`matchSkills`).**
   - Terms: lowercase words of 3 or more characters, with camelCase, snake_case and kebab-case split. A fixed English stopword list drops words such as ticket, status, verify, build, what, should.
   - A skill's score: the sum, over terms it shares with the head, of `ln(1 + N/df)` across the catalog. Name terms count twice.
   - A group qualifies with 2 or more distinct shared terms, or with one of its skill names appearing as a whole word in the head.
   - The best `focus.maxSkills` groups are kept (default 2). Ties go to config order.

**How the choice is applied: point, never preload, never restrict.**
- A matched skill becomes a pointer: `- Skill: tdd — /abs/…/tdd/SKILL.md (read it before you start)`.
- `route.skills` is untouched.
- `resolveSkills` (`planner.js:488-519`) gains two additive outputs, declared in `Route.skills` (`index.d.ts:48`):
  - `groups`: the granted group names;
  - `preloadGroups`: `tier.preload` filtered by the granted names. `route.skills.preload` holds file paths (`planner.js:507-512`), so it cannot say which groups are preloaded.
- Per shift, `focusLines(focus, route, { root })`:
  - drops a matched group not in `route.skills.groups` when `route.skills.restricted` is true, so focus never widens a restricted tier;
  - marks groups in `route.skills.preloadGroups` as "already in your instructions".

**Why not restrict.**
- One `+group` restricts the whole shift (`planner.js:517`).
- On pi that is `-ns --skill …` (`pi-backend.js:140-143`), which drops every native skill. The other five backends only add skills (claude `--plugin-dir`, `claude-backend.js:50-57, 71`; codex links, `codex-backend.js:56-60`).

**Why not preload.**
- Preload costs tokens on every shift.
- On codex, opencode and cursor the system prompt and preload are prepended to the argv prompt (`codex-backend.js:53-54`). A 3 MiB prompt is a tested E2BIG failure (`codex-backend.test.js:536-552`).
- Preload stays an operator decision (D2). If it is ever chosen, it rides on the ticket copy (`ticket.focusSkills`) so every planning call sees it (`runner.js:753, 817-826, 1031-1039, 1443, 1481`), and `planReview` clears it next to `skills: []` (`runner.js:1596`).

**Per backend.** The pointer text is part of the user prompt, which every backend receives.

| Backend | Where the prompt lands | Restricted route | Unrestricted route |
|---|---|---|---|
| pi | `client.prompt(prompt)` (`pi-backend.js:198`) | pointers to granted matches; the same skills are advertised by `-ns --skill` | pointers; pi's own discovery |
| claude | last argv (`claude-backend.js:73`) | granted matches; also in the temporary `--plugin-dir` | pointers; native discovery |
| codex, opencode, cursor | argv, after system prompt and preload (`codex-backend.js:54`) | granted matches; also linked or in the plugin dir | pointers; native discovery |
| grok | argv prompt; system prompt in `--rules` | granted matches; also linked | pointers; native discovery |

### 3.4 Context

All context is pointers. Kinds, in priority order, until `focus.maxPointers` (default 6) is reached; each line is at most 160 characters.

**Paths into `.scratch/` are absolute root paths** (`resolve(root, …)`), in every kind below. Worktree shifts run with cwd = the worktree, whose `.scratch/` is the committed copy from the target, without the root tracker's newer Comments, handoff notes and review findings (`git.js:11, 180-181`; the runner already gives the ticket path absolute and tells shifts never to read the worktree's copy, `prompt.js:118-126`). This repo runs with `worktree.enabled: true`. Code, ADR and `CONTEXT.md` pointers stay relative to the shift's cwd, so a worktree shift reads its branch's code.

1. **Named paths.** At most 4.
   - Taken from backticked or bare path tokens in the head, with any `:line` suffix stripped.
   - Kept only if the path exists, resolves inside `root`, and is not under `.git`. So `../../etc/passwd` and `~/.ssh` are dropped.
   - `.scratch/` ticket, spec and `research.md` paths are allowed (absolute). This yields related-ticket pointers: follow-up tickets name the reviewed ticket.
2. **Symbol files.** At most 3.
   - Up to 5 backticked identifiers are looked up with `workspace.grepFiles`; non-test files come first.
   - Example: `- Read: packages/core/src/runner.js — defines or uses \`runShift\``.
3. **Resolved blockers in the same feature.** At most 2.
   - `- Built on: /abs/root/.scratch/<f>/issues/<NN>-….md — its Comments say what was learned`.
   - Lessons from earlier tickets arrive this way: their handoff notes, advice and review findings stay in their own Comments, in the root tracker.
4. **ADRs.** At most 2.
   - An ADR needs 2 or more shared distinct terms between the head and its title (counted twice) plus its first 600 characters.
   - Terms that appear in more than half of the ADRs are ignored.
5. **`CONTEXT.md`**, when it exists: `- Vocabulary: CONTEXT.md`.

**Not repeated, because the prompt already carries it:**
- the ticket, the spec and `research.md` (`prompt.js:110-117`);
- this ticket's own earlier shifts, which `WORKER_PROMPT` sends the shift to read (`prompt.js:19`).

### 3.5 What focus produces (the operator's "preparation")

"Preparation" is the operator's word; the design calls it focus. It produces two things.

**1. The focus file** (at most 2 KiB; 3 KiB with an approach, §3.14), written through a new `tracker.writeFocus(ticket, text)` (§3.10):

```
---
shiftwork-focus: 1
ticket: f/03
inputs: 3f9a1c2b
arm: on
skills: [tdd]
pointers: 5
dropped: 1
---
# Focus — f/03: <title>
Chosen by code from the ticket's text and, where marked (focus call), by a focus call that read the code. The ticket, its Comments and the code decide.

- Skill: tdd — /home/me/.agents/skills/tdd/SKILL.md (matched: failing, test)
- Read: packages/core/src/runner.js — named in the ticket
- Read: packages/core/src/prompt.js — defines `buildShiftPrompt`
- Built on: /home/me/repo/.scratch/f/issues/02-review-shift.md — resolved blocker; its Comments say what was learned
- Read: docs/adr/0003-verify-gate-decides-resolution.md — ADR: verify, gate, resolved
- Vocabulary: CONTEXT.md
```

**2. The prompt section**, at most 1200 characters.
- Added by `buildShiftPrompt` (`prompt.js:92`) after the research lines (`prompt.js:113-117`) and before the plan-tickets line (`prompt.js:120-122`).
- Only for arm `on`, and only when focus found something. An empty focus adds nothing, so prompts stay byte-identical.

```
- Focus (chosen by the runner and, where marked, a focus call; also in /abs/.scratch/f/focus/03.md):
    - Skill: tdd — /home/me/.agents/skills/tdd/SKILL.md (read it before you start)
    - Read: packages/core/src/runner.js — named in the ticket
    …
- Before your first edit, read the pointers you need and state in two or three lines which files you will change and how you will prove it.
```

**The preparation step itself.**
- With `focus.call` on (the operator's choice in this repo), the focus call is the preparation, and the last line asks the shift to check its approach (§3.14).
- With `focus.call` off, the last line is the preparation: the fresh shift prepares itself. It is omp's prewalk nudge (`omp-src/packages/coding-agent/src/prompts/system/prewalk-plan.md:1-12`) without a second model.
- The line is in the user prompt, not `WORKER_PROMPT`, because repos that ran `init` keep their own copy of the worker prompt (`init.js:95-97`; read at `bin/shiftwork.js:435`).
- Heavy preparation stays the research ticket (gh-10 option (a); decision D8).

### 3.6 Storage and reuse by later shifts and handoffs

- **Lasting record:** the focus file in `.scratch`. The runner makes no commits of tracker files, and worktrees exclude `.scratch` from their commits (`git.js:11`), so the operator commits it with the tickets.
- **Within a claim:** a local constant.
  - Every worker shift gets `focusLines` filtered by its route at `runner.js:798`. Fresh handoffs build the prompt again on the next pass of the shift cycle.
  - In-place pi handoffs keep the process, so the pointers are already in context.
- **Review shift and merge shift:** no prompt change (`prompt.js:58-87, 154-172`). The review shift judges against the ticket, unbiased by focus.
- **Advisor:** its prompt names the focus file's absolute path when one exists.

### 3.7 Cache and invalidation

- `inputs` is the first 8 hex characters of the sha1 of:
  - the normalized head;
  - the catalog fingerprint (group → paths and descriptions);
  - the ADR file names;
  - the `focus` block's matching fields, `JSON.stringify({ maxPointers, maxSkills, skills })`. The other fields (`enabled`, `shadow`, `sample`, `skipTypes`, `features`, `call`, `tier`, `budget`) do not change what focus picks;
  - a `FOCUS_VERSION` constant.
- Code focus is recomputed each claim, so the hash is used to skip rewriting an unchanged file, inside the focus call's cache key (`approach-inputs`, §3.14), and as the key of the phase-3 classifier cache (§3.8).
- Comments are not hashed, so shift reports never invalidate it. Ticked boxes and Status rewrites do not either. For OpenSpec the head never includes the runner-written `.shiftwork.md` section (§3.10), so appended reports do not change `inputs` there either.
- Code pointers are never parsed back from the file, and nothing is parsed back from Comments (`index.js:34-36`). The read-backs are a focus call's stored record (§3.14) and, in phase 3, the classifier pick (§3.8); both are validated again before reuse.

### 3.8 Cost and budget (code focus)

- No model call.
- Reads: one `SKILL.md` per source, one header per ADR, one `tracker.list()`, and at most one `git grep -l -w -F` with a 5-second timeout.
- Nothing is added to `ticketUsage`.
- The focus call is one model call, counted in `ticketUsage` (§3.14).
- **Phase 3 classifier pick (ticket 15, optional).**
  - Asks one `bool` question per group through Jev's pi runtime (`jev.js:52-70`). The upstream facts confirm the question types in pi v1.8.0 and 0.99.1.
  - Adds the call's tokens and cost to `ticketUsage`.
  - Stores `picked`, `pickedBy` and `pickedInputs` in the focus file's frontmatter. A later claim with the same `inputs` reuses the pick after checking every group against `config.skillGroups`, so a later claim does not pay again.
  - Without pi, it falls back to code matching. pi is not installed in this checkout.

### 3.9 Config block and ticket line

```json
"focus": {
  "enabled": false,
  "shadow": false,
  "sample": 1,
  "skipTypes": ["git", "docs"],
  "features": [],
  "maxPointers": 6,
  "maxSkills": 2,
  "skills": "match"
}
```

- `focus: true` / `false` shorthand, as `checkDual` allows (`config.js:386-389`).
- Strict field list, like `REVIEW_FIELDS` / `DUAL_FIELDS` (`config.js:316, 378`). Called next to `checkReview` / `checkDual` (`config.js:132-133`).
- **Idempotent.** Every output field is an operator field, except the focus call's no-tier `reason` (§3.14), which `checkFocus` accepts as its own output, as `checkReview` does. So validating a validated config gives the same object. `run` validates twice (`bin/shiftwork.js:426-437`); ticket 06 tests `deepEqual(validateConfig(validateConfig(x)), validateConfig(x))`.
- `DEFAULTS` (`config.js:9-31`) is unchanged: absent means off. So the roughly 50 validated-config runner tests (`reviewConfig()`, `runner.test.js:1670`) and every user's prompts see no change on upgrade.
- `skills`: `match` | `off`. Ticket 15 adds `classify`.
- **Ticket line:** `**Focus:** on|off|shadow`, parsed only when present, and only in the bold form (`^\*\*Focus:\*\*`).
  - The shared `FIELD` regex is case-insensitive and makes the `**` optional (`index.js:13`), so a `focus: true` line inside a YAML code block in the head would read as a field. The bold-only regex for the two new lines avoids that without changing how other fields parse.
  - `parseTicket` keeps the raw value; `armOf` reads only `on|off|shadow` and ignores anything else. `tickets check` reports `<f>/<NN>: **Focus:** must be on, off or shadow` for any other value.
- **Flag:** `--no-focus`, applied in a new `packages/cli/src/run-config.js` `runConfig(loaded, values, { root })` that `run` uses instead of the inline object at `bin/shiftwork.js:426-436`. Its one result is the `config` both `runFrontier` and `darkFactoryRun` receive (`bin/shiftwork.js:482-504`).

### 3.10 OpenSpec fallback

- OpenSpec tickets (items of `tasks.md`) have `skills: []` and no Shiftwork lines (`openspec.js:59-61`). Only the config block applies, and `features` are change names.
- **Head.** `ticket.path` points at the runner-owned `.shiftwork.md` (`openspec.js:50`), whose section holds only what the runner writes: the Status line, shift reports, verify tails and handoff notes (`openspec.js:98-103, 153-159`). Matching on it would match model names and failure output, and `inputs` would change on every claim. So the OpenSpec tracker's `ticketHead(ticket)` returns:
  - the item's `- [ ] N.M title` line and its indented sub-lines from `tasks.md` (`parseTasks`);
  - then the first 1500 characters of `proposal.md` (`specPath`, `openspec.js:51`).
- `writeFocus` puts the file at `openspec/changes/<change>/.shiftwork-focus/<N.M>.md`, a dot-path beside the runner-owned `.shiftwork.md` (`openspec.js:28`).
- Blocker pointers are skipped: blockers are only the previous item (`openspec.js:56`).
- A tracker without `writeFocus` still gets focus in the prompt, with `- Focus: on · … · not stored` in the report.

### 3.11 Visibility

- **Shift report.** A machine-readable line on every worker and candidate report while focus is not `off`:
  - `- Focus: on · 5 pointers · skills tdd · .scratch/f/focus/03.md`
  - or `on (ticket) …`, `shadow …`, `control …`, `on · nothing found`, `off (type docs)`, `failed (<reason>)`; an ignored ticket value adds `· ticket value "<v>" ignored`.
  - With `focus.call` on, the line ends, after the path, with `· approach new`, `cached`, `none`, `quarantined`, `dropped` or `skipped (<why>)` (§3.14).
  - Written through a new optional `extra` argument to `shiftReport` (`runner.js:2329-2374`) at its call sites in `workTicket` and `runDualShifts` (`runner.js:859, 888, 902, 944, 1087, 1309`).
- **`- Skills:` line** (ticket 03, independent of focus): `- Skills: core (preloaded), design` on restricted routes, from `route.skills.groups` and `route.skills.preloadGroups`. Today the route's skill set is recorded nowhere. It is also written on the dual merge shift's report (`runner.js:1384`); focus does not apply to the merge.
- **Dry-run.** A `focus=on · 3 pointers · skills tdd` column.
  - `dryRunFrontier` has no `root` today (`dry-run.js:8`), so `collectDryRunLines` (`dry-run.js:79-90`) passes `root` and its listed tickets (for blockers) into it.
  - `formatDryRunLine(ticket, route, columns)` takes an options object `{ review, dual, focus, advisor }`; the current two-string form (`dry-run.js:54-61`) still works, so existing callers and the TUI `d` key are unchanged.
  - It writes nothing, and symbol pointers are left out because dry-run has no workspace.
- **Catalog:** `shiftwork skills`.
- **GitHub.** The reconcile step posts the latest `### Shift` report in full (`github-sync.js:510-518`), so the `- Focus:` and `- Skills:` lines reach the issue. They hold only an arm, counts, group names and a repo-relative path. Pointer reasons and the focus file's text are never posted.
- **Logs: code focus writes no event, on purpose.** An event before the first shift would:
  - open the shift log with an incomplete `start` record (`dashboard.js:250-276`);
  - start dark-factory's "Work started" GitHub update early (`dark-factory.js:157-163`).
  - With `focus.call` on, the focus call logs in its own `focus` slot (`attempt-focus[.k].jsonl`). Its own `publishShift` entry comes first, so its start record is complete, and its first event starts the "Work started" update, which is then correct (§3.14).

### 3.12 Failure handling

Focus fails open.
- Any error while building or writing it (a tracker whose `writeFocus` throws, an unreadable ADR directory) gives `- Focus: failed (<reason>)` in the report. The claim continues without focus lines.
- A missing skill path becomes `missing: true` and is never pointed at.
- Focus never stops a ticket and never moves its Status.

### 3.13 Dark-factory behaviour

Unchanged wiring: phase 1 adds no injected function. Ticket heads written from untrusted GitHub issue text (ADR-0006) can only produce pointers to existing paths inside the repo, and skills from the configured catalog. A ticket line cannot turn focus on unless the operator's block is enabled. Nothing is fetched. The report lines reach GitHub as described in §3.11.

**With `focus.call` on, the ticket head also reaches the focus call** before the first shift: a model with a worker's tools (here grok, with `--always-approve`).
- The prompt forbids network access and writes, and §3.14's guard resets the ticket, its branch and its worktree.
- The approach and the read reasons are written by a model from that text. They are flattened, quarantined and framed "weigh it".
- The worker reads the approach in full when it checks it, so the quarantine, not the pointer, is the filter.
- No new reach: a worker reads the same head with the same tools.

### 3.14 Focus call (the operator's choice, D8)

On 2026-12-06 the operator chose a model step before the work. This section adds it as the **focus call**: one short, fresh-context exchange through the backend that reads the ticket and the code and writes the ticket's **approach**, plus extra context pointers and skill picks. Code focus (§3.2-3.4) still runs first. Its pointers are the call's starting points, and its result stands alone when the call writes nothing usable.

**When it is made.** In `workTicket`, after code focus is built and before the dual round, so both dual candidates get the result. All of these must hold:
- the focus arm is `on` or `shadow` (§3.1); `control` and `off` make no call;
- `focus.call` is true;
- the ticket is not plan or research, nor a `skipTypes` type;
- no STOP file exists;
- the tracker has `writeFocus`, `snapshotTicket` and `restoreTicket`. Without `writeFocus` the report says `· approach skipped (not stored)`; without either of the others, `· approach skipped (cannot undo)`;
- the workspace has `throwawayTree` (below), `branchState`, `resetBranch`, `redo`, `commit`, `head`, `rewind` and `discardAfterReview`: the guard below needs every one of them. Without `throwawayTree`, for example with worktrees off, the report says `· approach skipped (needs worktrees)`; without any of the others, `· approach skipped (cannot undo)`. `rootStatus` is optional (below);
- the focus file holds no record of an earlier call with the same `approach-inputs`. `approach-inputs` is the sha1 of the focus `inputs` (§3.7) plus `config.focusInstructions`, first 8 hex characters.
  - A call that ran to its end stores its `approach-inputs` even when it wrote nothing usable, as `approach: none (<why>)`: no markers, quarantined, begins with #, dropped after a ticket, branch or worktree edit, or cut by the time limit. That counts as cached, so the same inputs never pay twice.
  - These store nothing, and the next claim makes a call: skips before `startShift` (no route, slot full, budget too low, STOP), a STOP during the call, and calls that end with an error (a provider limit, an auth error, a thrown `startShift` or `shift.error`).
  - A reopen, a needs-info answer or a STOP return with unchanged `approach-inputs` reuses the stored record, validated again (below), and makes no call. When `approach-inputs` changed and the new call writes nothing usable, the old approach is removed from the file.

**Order within the claim.**
1. Build code focus without writing it.
2. `readFocusCache` on the stored file.
3. Reuse the record, or make the call.
4. `mergeFocus`.
5. Write the focus file once, when the merged bytes differ from the file on disk.

Ticket 07's `writeFocus` right after `classifyUntyped` moves to step 5. The comparison is always with the file on disk, never with the runner's own earlier write. So after every call the file is what the runner built, and nothing the call wrote into it survives.

**Where it runs.**
- **In a throwaway worktree.** A new workspace method `throwawayTree(t)` returns `{ cwd, remove() }`.
  - **Path.** The tree's path is fixed, ``join(base, `${idOf(t)}.focus`)``. It is never `pathOf(t)`, and never a dual suffix. `prepare` adopts any directory with a `.git` (`git.js:316-325`), so the tree must never sit at the ticket's own path.
  - **Leftovers.** Before `git worktree add --detach`, it clears a leftover at that path: `git worktree remove --force <path>` (errors ignored), `rm -rf <path>`, `git worktree prune`. This is what `prepare` does for a half-set-up worktree (`git.js:315-326`).
  - **Creation.** `git worktree add --detach` at the target's HEAD, with no branch and no setup commands (this repo's setup is an `npm install`).
  - **Removal.** `remove()` runs `git worktree remove --force`, then `git worktree prune`. `redo(t)` and a landing (both through the internal `remove(t)`) also remove `<id>.focus`. A killed runner therefore leaves at most one tree per ticket, cleared at its next focus call or its landing.
- **Files and refs.** Files the call writes in the tree go with it. Refs it makes (a branch, a tag, a stash) are shared with the repository and stay, as after an advisor call (§4.3 step 8); none lands.
- **The ticket's files** are guarded as for an advisor call (§4.3, steps 5 and 8.1): `snapshotTicket` before the call, `restoreTicket` after it.
  - If the ticket changed, the call's output is dropped, with `- Warning: the focus call edited the ticket; reverted`.
- **The ticket's own branch and worktree.**
  - The tree is never the ticket's branch or worktree, but the model can reach both. Worktree metadata is shared, so `git worktree list` shows the ticket's worktree from the tree. On a return claim the call runs only when its `approach-inputs` changed, and then the ticket's worktree is usually still there.
  - **Before the call:** if the ticket's worktree exists, `workspace.commit(ticket)` and `pin = await workspace.head(ticket)` (§4.3 step 4). Otherwise, if its branch exists, record the branch's sha (`workspace.branchState(t)` → `{ worktree, sha }`).
  - **After the call:** `workspace.rewind(ticket, pin)` and `workspace.discardAfterReview(ticket)` (§4.3 steps 8.2-8.3), or `workspace.resetBranch(t, sha)` (`git update-ref`) for a bare branch.
  - **First claim:** when `branchState` reported no worktree and no branch before the call, the runner reads it again after the call. If either now exists, it removes both with `workspace.redo(t)` (for a dual ticket, also the `-a` and `-b` candidates), so `prepare` never adopts what the call made.
  - Any move, discard or removal adds `- Warning: the focus call changed the ticket's branch or worktree; reset` and drops the call's output.
- **Undo that fails.** If `restoreTicket` or the branch reset throws twice, the claim ends at needs-info with `- Stopped: the focus call's changes could not be undone: <first line>`. A `- Branch kept:` line is added only when the ticket's worktree or branch exists (`workspace.keep` names the branch whether or not it exists, `git.js:390-393`).
- **Other root-checkout files and shared git state: not restored.**
  - This covers:
    - the root's files other than the ticket: other tickets, the spec, `.shiftwork/`;
    - what every worktree shares with the root: refs other than the ticket's branch (the target, tags, `refs/stash`), `.git/config` and `.git/hooks`.
  - The prompt forbids writing them.
  - Core runs no git, so a new workspace method reads the root: **`rootStatus({ scratch })`** returns the root checkout's `git status --porcelain -z` paths, leaving `.scratch/` out when `scratch` is false. The runner calls it before and after the call, with `scratch: parallel <= 1`. On a difference it adds `- Warning: the focus call changed <paths> in the main checkout; not restored`, and the approach is kept. Without the method the comparison is skipped.
  - Ticket 16's read-only routes, if built, prefer a read-only route for the focus call. A backend without a read-only mode still runs it: in this repo `focus.tier` runs only on grok, which has none.

**How it is made.** Modelled on the advisor call (§4.3), and sharing its helpers from tickets 11 and 12.

First the probe: `await probeCooldowns(…)` with `force: config.probeBeforeTicket !== false`, then `firstPlan = false`, so the shift cycle does not probe twice (`runner.js:678, 749`), and `await cooldowns.active(now)`. After that, steps 1-3 run with no `await` between them, as the shift cycle's plan, budget and slot do (`runner.js:753-791`), so a skip there holds nothing:
1. **Route.** `planFocusCall`, like `planAdvisor`: `{ routing: {}, defaultTier: focus.tier }`, with `type`, `model`, `skills` and `budget` cleared.
   - `focus.tier` defaults to the first `TIER_ORDER` tier present (`planner.js:100`) when every configured tier is in `TIER_ORDER`. Otherwise it defaults to the first declared tier.
   - With no tiers, the call stays off with a `reason` (see Config).
2. **Ticket budget.** The skip rule and half-remaining fields of §4.1, through `sideCallBudget`, over `resolveTicketBudget(ticket, config)` minus `liftedFor(undefined, config)` (the top-level `unlimited` only). No worker route is planned yet.
3. **Provider slot.** `slots.acquire(route.provider)`.

Then, inside the `try` whose `finally` releases the slot:

4. **Before the call:**
   - `publishShift` with `attempt: "focus", shift: "focus"`; `DUAL_LABEL` gains `focus`;
   - logs go to `{ attempt: "focus", dual: "focus" }`, that is `logs/<f>/<NN>/attempt-focus[.k].jsonl`;
   - `workerLabel` prints `focus call`;
   - `snapshotTicket`, the ticket-branch pin and `branchState` (above), `rootStatus`, `throwawayTree(t)`. The tree is made only after steps 1-3 pass, so a skip never pays for a checkout.
5. **`runShift`** with:
   - `systemPrompt: FOCUS_CALL_PROMPT`, plus `config.focusInstructions` from `.shiftwork/shiftwork-focus.md`, appended;
   - the throwaway tree as cwd, and `root`;
   - `softLimitSteer` and `stopSteer` set to `FOCUS_WRAP_UP_PROMPT`;
   - `drainOnAbort: true` and `maxHandoffs: 0`.
6. **In `finally`:** `remove()` the tree first (a throw is only a `- Warning:`; the next call or landing clears it), then release the slot and `removeWorker`.

After the `finally`:

7. **Undo:** `restoreTicket`, the ticket-branch reset or the first-claim removal, and the root comparison, with the run-twice rule above.
8. **Usage:** `providerFailure` on errors, and `accumulateUsage(ticketUsage, call)`.
9. **STOP:** if `checkStop(root)`, append the `### Focus` block, set the ticket ready and return `{ action: "stop", reason: "STOP file" }`. This happens before `mergeFocus`, the dual round and `workspace.prepare`, as the cycle's STOP check does (`runner.js:731-734`). Without this check, a dual ticket would prepare both candidate worktrees and start both candidates before any STOP check (`runner.js:1296, 1500, 1525`). A stopped call's output is not used and nothing is stored: the block says `- Approach: not written (stopped)`, the focus file is left as it was, and the next claim makes a call.

**What it sees.** `buildFocusCallPrompt`, at most 12 000 characters:
- the ticket's absolute path, the spec, and `research.md` when present. For OpenSpec items, §4.2's forms replace the ticket path: `- Ticket: item <N.M> of /abs/openspec/changes/<c>/tasks.md`, `- Proposal: …/proposal.md` and `- Runner record: /abs/openspec/changes/<c>/.shiftwork.md, section "## <N.M>"`;
- the ticket head from `tracker.ticketHead` (at most 2500 characters), and its Verify commands;
- code focus's pointers, as starting points;
- the skill catalog (at most 1500 characters, in ticket 04's plan-prompt format);
- the ADR titles, and `CONTEXT.md` when it exists.

**`FOCUS_CALL_PROMPT`:**

```
# Shiftwork focus

You read one ticket and write its approach for the shift that will work it. You do not work the ticket. Read the ticket and the few files that matter (at most six reads), then write:
- one approach: which files to change, how the ticket's Verify commands will prove it, and what to watch out for, in one to five sentences;
- up to six files the shift should read first, each with a few words why;
- up to two skill groups from your prompt's list, only when they clearly apply.

Rules:
- Change no files, the ticket included. No commits, no branches, no network, no installs. Your directory is a throwaway copy that the runner deletes; ticket and branch edits are undone and drop your output.
- Do not run the Verify commands, tests or builds: no setup ran in this directory, so its dependencies are missing. Read the commands and the test files instead.
- Name only files that exist. No code, and no plan for other tickets.
- Write your markers as soon as you know them: you may be cut off.
- One marker per line:
  <shiftwork:approach text="one to five sentences"/>
  <shiftwork:read path="repo/relative/path" why="a few words"/>
  <shiftwork:skill group="name"/>
- Time limit: when the runner sends "<FOCUS_WRAP_UP_PROMPT>", write your markers now.
```

`FOCUS_WRAP_UP_PROMPT` = "Time is almost up: write your focus markers now."

**Validation.** Pure functions in `focus.js`, `parseFocusCall` and `validateFocusCall`. Markers are parsed from the whole text with code spans dropped, as for advice (§4.3).
- **Approach:** the first marker only.
  - It is flattened to one line and cut to 600 characters. An approach beginning with `#` is dropped.
  - It then passes the approach form of the §4.5 step 3 filter, `quarantined(text, { approach: true })` (exported from `advice.js`). That form checks only pipe-to-shell, "ignore previous instructions", a `<shiftwork:` marker, and an edit to `**Status:**`, `**Verify:**` or `**Frozen:**`. An edit means the bold field form (any case) followed by a value; the plain word "Verify" is never quarantined, since an approach must say how the Verify commands prove the work. Naming a command such as `git push` or `npm publish`, or a URL, is not quarantined: an approach is never posted, only weighed, and tickets on this repo's own push and release code must be describable.
  - A quarantined approach is dropped, and the report says `· approach quarantined`.
- **Reads:** kept by `namedPaths`' rules: the path exists, is inside root and is not under `.git`; `.scratch/` paths are made absolute.
  - `why` is flattened to one line. It becomes `named by the focus call` when it begins with `#` or fails the full §4.5 filter. Then it is cut to 80 characters.
  - At most 6 reads.
- **Skills:** catalog groups only. On a restricted route `focusLines` still drops groups the route does not grant.

**Merging with code focus.**
- **Pointers:** the call's reads first, marked `(focus call)` in the file, then the code pointers not already named, up to `maxPointers`.
- **Skills, first match wins:**
  1. the ticket's `**Skills:**` line;
  2. none, with `skills: "off"`;
  3. the call's picks;
  4. the classifier pick (`skills: "classify"`, ticket 15); when a focus call picked groups, `pickSkills` is not called;
  5. `matchSkills`.

**What the focus file gains** (§3.5; at most 3 KiB with an approach):
- `approach-by: <backend> <model> (<thinking>)`, `approach-inputs: <hash>` and `approach-skills: [<group>, …]` (the call's validated picks, possibly empty) in the frontmatter, plus `approach: none (<why>)` when the call wrote nothing usable;
- a `## Approach` section with the approach line, before the pointers.
- **Reuse:** a later claim reads only these fields and the `(focus call)` pointer lines, and validates them again as above, each `approach-skills` group against the current catalog; anything that fails is dropped. So a cached claim keeps the call's skill picks, and `pickSkills` is not called for it. The operator can delete the file to force a new call.
- **Who can write the file.** The runner writes it. A shift with write access to the root could write it too, but that gives the shift nothing beyond what writing the ticket head already gives, and reuse validates the file again.

**The prompt section** (arm `on`) changes in two places:
- **A new first item:** `- Approach: written by a model that read the code before a worker shift of this ticket; it is in the focus file. Weigh it; it may be wrong.`
- **A new last line,** the "check the approach against the code" line, replacing §3.5's "read the pointers you need" line: `- Before your first edit, check the approach against the code and state in two or three lines which files you will change and how you will prove it.`
- The approach text itself stays in the file: pointers, not copies (`prompt.js:89-91`). A worker that checks the approach reads it in full, so the quarantine, not the pointer, is the filter.

**Visibility.**
- **Comments.** After each call, a `### Focus — <backend> <model> (<thinking>) before shift N` block with:
  - `- Approach: written`, or `not written (<why>)`, `quarantined`, `dropped: the focus call edited the ticket` / `… changed the ticket's branch or worktree`;
  - `- Pointers: <n> from the call`;
  - `- Usage:` and `- Time:`;
  - any `- Warning:` lines.
  - Without a route (a skip before `startShift`), the heading is `### Focus — before shift N`, with `- Approach: not written (<why>)` and no Usage line.
  - A reused record writes no block.
- **Shift report.** The `- Focus:` line ends, after the path, with one `· approach` token:
  - `new`: this claim's call wrote a usable approach;
  - `cached`: a stored record was reused, an `approach: none` record included;
  - `none`: this claim's call ran to its end with no usable approach (no markers, begins with #, cut) and stored `approach: none`;
  - `quarantined` and `dropped`: as in the block, also stored as `approach: none`;
  - `skipped (<why>)`: no call was made, or its result was not stored. The reasons are `needs worktrees`, `not stored`, `cannot undo`, `no free model on <tier>`, `<provider> at its concurrency limit`, `ticket budget too low` and `error: <first line>`. A STOP during the call writes no report line: the claim stops before any shift.
- **Worker prompt.** `WORKER_PROMPT`'s heading rule (§4.3) names `### Focus` too.
- **GitHub.** As with `### Advice`, the heading ends the `### Shift` section that the reconcile step posts, so no approach text is posted.
- **Logs.** `publishShift` writes the run-state entry before the first event, so the focus slot's `start` record is complete (`runner.js:1891`).
- **Dark-factory.** The call's first log event starts the "Work started" update (`dark-factory.js:157-163`). That update writes no ticket file (`github-sync.js:175-188`), so the ticket restore is not tripped, and it is correct: work has started.
- **Reflect.** `reflect --ab` adds the call's Usage to each ticket's cost, and skips `attempt-focus*` logs in step mining and pointer use (ticket 14).

**Config.** §3.9's block gains three fields:
- `call`: absent means off, and it is not filled in;
- `"tier"`: the default rule of step 1;
- `"budget": { "maxTurns": 12, "maxWallMin": 5 }`. It round-trips like `reviewBudget`.

How they are filled, as in `checkReview` (`config.js:343-366`):
- `tier` and `budget` are filled only when `enabled && call`. Otherwise `budget` is deleted and `tier` is left as given, so `focus: true` validates to the same object as before ticket 19.
- With `call: true` and no tiers: `call: false`, `enabled` unchanged (code focus keeps working), and `reason: "no tier for the focus call; set focus.tier"`. `checkFocus` accepts that reason as its own output on a second validation.
- `--no-focus` turns the call off together with the rest of focus.

**Failure.** The call fails open: no route, a full slot, a budget too low, an error, or no markers all leave code focus on its own, recorded in the block. Only an undo that fails ends the claim (above).

**Cost.**
- At most one call per ticket per `approach-inputs` value.
- `approach-inputs` changes when any of these change: the ticket head, the ADR file names, the skill catalog, the `focus` block's matching fields (§3.7) or the focus instructions. So adding an ADR re-buys every ticket's approach at its next claim.
- The ticket budget resets at each claim (`runner.js:689`), so the budget skip rarely applies to a first call.

**Tests.**
- The call is a `startShift`, so it consumes a fake-backend script entry. It is off in raw configs, and in validated configs without `focus.call`, so existing scripts keep their indexes.
- Tests script it as `{ text: '<shiftwork:approach text="…"/><shiftwork:read path="src/a.js" why="x"/>' }`.
- `throwawayTree`, `branchState`, `resetBranch` and `rootStatus` are tested in `git.test.js` against a real temporary repo. Core's `runner.test.js` uses `fakeWorkspace` stubs and checks `workspace.calls`, never real git.

**Changes by file** (added to §5):
- **core `focus.js`:** `parseFocusCall`, `validateFocusCall`, `mergeFocus`, `readFocusCache`.
- **core `prompt.js`:** `FOCUS_CALL_PROMPT`, `FOCUS_WRAP_UP_PROMPT`, `buildFocusCallPrompt`; the worker section's two lines.
- **core `advice.js`:** `quarantined(text, { approach })` exported.
- **core `runner.js`:** the `focusCall` step after code focus; `DUAL_LABEL` gains `focus`; ticket 07's `writeFocus` moves after it.
- **core `config.js`:** `checkFocus` accepts `call`, `tier`, `budget` and its own no-tier `reason`.
- **core `run-state.js`:** `workerLabel` prints `focus call`.
- **cli `git.js`:** `throwawayTree(t)`, `branchState(t)`, `resetBranch(t, sha)`, `rootStatus({ scratch })`; the internal `remove(t)` (behind `redo` and landing) also removes `<id>.focus`.
- **cli `run-config.js`:** `focusInstructions` from `.shiftwork/shiftwork-focus.md`.

**How this differs from the rejected focus shift (§9).** B's focus shift ran on the strong tier in the ticket's own worktree, with no cache. The focus call runs on the weakest tier by default, in a throwaway tree, cached by `approach-inputs`, with the ticket's files, branch and worktree reset afterwards. It never changes the route, falls back to code focus, and reaches workers through the focus file.

## 4. Advisor

### 4.1 What it watches and when it is called

**Phase 1 watches nothing live.** It is called only at advice points: the places where the runner has already decided to start another shift.

| Trigger (`advisor.on`) | Site | Default |
|---|---|---|
| `verifyFailed` | (a) Failed gate or frozen-path hit with no fresh handoff: after the STOP check (`runner.js:1254-1257`), before the shift cycle goes round. (b) A fresh handoff of kind `verifyFailed` when `onExceed.verifyFailed` is set (`runner.js:989-997`). | on |
| `stallTurns` | Fresh handoff after the meter's stall hard limit (`meter.js:61-64, 74-75`). In the fresh-handoff branch after the ticket-budget check (`runner.js:1238-1243`), before `continue` (`runner.js:1244`). | on |
| `budget` | Fresh handoff of any other kind (`maxTurns`, `maxWallMin`, `maxTokens`, `maxCostUsd`, `maxContextPct`), same site. | off |

At both sites the shift report and any handoff note are already in the ticket (`runner.js:1087`), so the advisor reads them.

**Checked first, before anything is awaited** (1-3 write nothing; 4-6 write `- Not run:`; 7 writes the control block):
1. the arm is `off` (§4.9);
2. the ticket is plan or research, or fails the advisor's `types` / `features` filter (routed type);
3. a STOP file exists;
4. **preconditions**: a workspace whose `commit`, `head`, `rewind` and `discardAfterReview` are all functions, and a tracker whose `snapshotTicket` and `restoreTicket` are functions. Otherwise `- Not run: cannot undo the advisor's changes here`. "A workspace exists" is not enough: the guard needs every one of them;
5. `maxCalls` is reached for the ticket: runner-written headings in `initialText` (§4.8) plus calls made in this claim;
6. `maxCallsPerRun` is reached for this `runFrontier` pass;
7. the arm is `control`: a block with `- Arm: control · not called`, no call and no reservation. Control is decided last, so it is recorded at the same advice points where the `on` arm would have made a call.

When 1-6 pass and the arm is `on` or `shadow`, the call is **reserved** in the same stretch of code, before the first `await`: the ticket's claim counter and the pass counter both go up. Parallel workers share the pass counter object, and JavaScript runs code with no `await` in it to its end, so two workers cannot both take the last call. A reservation is given back when the call never reaches `startShift` (no route, slot full, budget too low, commit failed).

**Then, after planning the advisor's route:**
- **Ticket budget.** For every ticket-budget field limited for the route about to run next (`remainingTicketBudget`'s rule, `runner.js:1963-1973`; at site (b) the planned `nextRoute`, at site (a) the route just used, since a failed gate restarts on the same tier):
  - if `advisor.budget` sets that field and what remains is not more than it: `- Not run: ticket budget too low (<field> <used> / <limit>)`;
  - if `advisor.budget` does not set that field: the call's route budget gets half of what remains for it (at least 1 turn, else not run).
  - So the call can never use up the ticket budget and leave the advised shift refused at `runner.js:780-788`.
- **Next route.** In the handoff branch, an empty `nextRoute` (`runner.js:1029-1030`), i.e. the next pass waits or stops: `- Not run: no next shift planned`.

Provider-limit and auth paths `continue` before both sites (`runner.js:897-908, 910-962`).

**Never called:**
- after a passing gate (the review shift covers passed work);
- on the last attempt (needs-info returns at `runner.js:1224-1227`);
- around a dual round, which runs only when `earlier.length === 0` (`runner.js:705`).

**In this repo.** Neither a `stallTurns` budget nor `onExceed.verifyFailed` is configured (`.shiftwork/shiftwork.json`). So only site (a) fires: at most twice per claim (`maxAttempts: 3`).

**Fit with gh-9's framing.** gh-9 asks to move the check "to a separate node with a fresh context, not … adding checkpoints" (`.scratch/gh-9-graph-harrness/research.md:35`). Each advisor call is such a node, run between shifts.

**Phase 3 (ticket 17, optional).** A live advisor watches a running pi shift: every 4 turns, at the first edit-like tool event, and at half the route's `stallTurns` limit. See §4.4.

### 4.2 What it sees

`buildAdvisorPrompt` (new, modelled on `buildReviewPrompt`, `prompt.js:58-87`) gives the runner's facts directly, so a call needs zero to three tool calls. At most 16 000 characters; parts are cut in a fixed order, the diff getting what is left (at most 8000):

```
Advise the next shift of Shiftwork ticket f/03: <title>

- Ticket: /abs/.scratch/f/issues/03-x.md (its "## Comments" hold the shift reports and earlier advice)
- Spec: /abs/.scratch/f/spec.md
- Focus: /abs/.scratch/f/focus/03.md
- Why the last shift ended: verify gate failed at `npm test` (exit 1)
- Last shift: grok:grok-4.6 (medium), 38 turns, 12m
- Ticket text (above "## Comments", at most 2500 characters):
    …
- Failing output, last 2000 characters:
    ```…```
- Branch diff, committed by the runner (`git diff main...HEAD`):
    ```…```
- Last tool calls, newest last (at most 20, 120 characters each):
    bash: npm test -- packages/core/test/runner.test.js
    edit: packages/core/src/runner.js
- Earlier advice on this ticket: 2 notes under "### Advice — … after shift 1"; do not repeat them.
- End with your advice markers, or none.
```

**"Why the last shift ended", by site and cause:**
- verify gate failed: `verify gate failed at \`<cmd>\` (exit <n>)`;
- frozen-path hit (gate passed, `frozenChanges` failed the attempt, `runner.js:981-988`): `frozen paths changed: <files> — the gate passed, but the branch changed what it measures`, and no failing output part;
- stall: `stalled — <n> turns without changing the code or its failures`;
- budget: `budget <kind> <current> / <limit>`.
- When the shift ended with an error (`shift.error`, a gate after a backend error), the "Last shift" line adds `; ended with error: <first line>`.

**OpenSpec items.** `ticket.path` is the runner-owned `.shiftwork.md`. The prompt therefore says:
- `- Ticket: item <N.M> of /abs/openspec/changes/<c>/tasks.md`
- `- Proposal: /abs/openspec/changes/<c>/proposal.md`
- `- Runner record: /abs/openspec/changes/<c>/.shiftwork.md, section "## <N.M>" (shift reports and earlier advice)`
- and the "Ticket text" part is `tracker.ticketHead(ticket)` (§3.10).

Where each fact comes from:
- **Ticket text:** `tracker.ticketHead(ticket)`, or the head of the file.
- **Failing output:** the gate's `outputTail` (up to 4000 characters, `verify.js:3, 59`).
- **Diff:** a new `workspace.diffText(ticket, { maxChars })` in `git.js`. The workspace has no full-diff method today: `diff` is `--stat` only (`git.js:424-430`). Without `diffText`, the prompt names the `git diff` command instead.
- **Tool calls:** a new `result.tools` in `runShift`, the last 20 `{ type: "tool", name, input }` events. Every backend emits these (`docs/guide.md:357`).

The advisor reads the same kind of facts whatever the worker's backend, so codex's single end-of-run turn costs it nothing. The ticket file, its Comments and the code are there if a note needs evidence.

### 4.3 What it can do

**One call through the backend seam** (ADR-0004), modelled on `runOneReviewShift` (`runner.js:1715-1747`). After the §4.1 conditions and the reservation:

1. **Route.** `planAdvisor`, modelled on `planReview` (`runner.js:1593-1605`).
   - Clears `type`, `model`, `skills` and `budget`; uses `{ routing: {}, defaultTier: advisor.tier }`.
   - `blockedModels` = `authBlocked` + the last worker model, so the advice is a second opinion (precedent: dual blocks A's model). If that leaves nothing, it plans again without the worker block.
   - Route budget = `advisor.budget`, plus the half-remaining fields of §4.1.
2. **Provider slot:** `slots.acquire(route.provider)`. At the concurrency limit: `- Not run: <provider> at its concurrency limit`, as for a review (`runner.js:1716-1717`).
3. **Run state:** `publishShift` with `attempt: "advice", shift: "advice"`. `DUAL_LABEL` (`runner.js:63`) gains `advice`, so the entry sits beside the worker's instead of overwriting it (`run-state.js:56-66, 151-154`). In phase 1 the worker is idle during the call, so the unlabelled worker key never updates meanwhile (ticket 17 handles the live case).
4. **Commit and pin.** `workspace.commit(ticket)` (`git.js:368-370`), as the before-land review does (`runner.js:1107`); then `pin = await workspace.head(ticket)` (new). `commit` returns only a boolean, so the pin is read separately.
5. **Keep the ticket.** `snapshot = await tracker.snapshotTicket(ticket)` (new):
   - scratch tracker: the ticket file's whole text. The ticket is claimed, and while it is claimed only its runner writes the file; the runner is waiting on the call;
   - OpenSpec tracker: this item's section of `.shiftwork.md` and its `- [ ]` / `- [x]` box in `tasks.md`. Not the whole files: with `parallel > 1` the previous item's after-land review can append to `.shiftwork.md` during the call (`runner.js:1196` resolves before that review runs), and that append must survive.
6. **`runShift`** with:
   - `systemPrompt: ADVISOR_PROMPT` plus `config.advisorInstructions`;
   - `root` (so STOP is noticed) and `cwd`: the worktree;
   - `softLimitSteer` and the new `stopSteer`: `ADVISOR_WRAP_UP_PROMPT`;
   - the new `drainOnAbort: true` (§4.6);
   - `maxHandoffs: 0`; no `ticketPath`, no `getDiffStat`, no `planHandoff`.
   - Log entries are `{ ticket, attempt: "advice", dual: "advice", event }`, so the file is `logs/<f>/<NN>/attempt-advice[.k].jsonl`. This works because `shiftLogSlot` returns the attempt unchanged for any label other than `a|b|merge` (`dashboard.js:193-195`), and `readOwnWorker` finds the entry by `shift === "advice"` (`dashboard.js:288`).
7. **Clean up in `finally`:** release the slot and `removeWorker({ ...ticket, dual: "advice" })`.
8. **Undo, in this order:**
   1. `tracker.restoreTicket(ticket, snapshot)` writes the kept text back with `writeAtomic` (scratch: then resyncs the spec table, as `setStatus` does, `tracker.js:77-81`) and returns whether anything had changed. If so: `- Warning: the advisor edited the ticket; reverted`, and the notes are dropped.
   2. `workspace.rewind(ticket, pin)` (new) puts HEAD back on the ticket branch (`git symbolic-ref HEAD refs/heads/<branch>`) and moves the branch to the pin (`git reset -q --soft <pin>`), returning whether anything moved. If so: `- Warning: the advisor moved the branch; reset to <pin7>`. Notes are kept: the commits are undone in full.
   3. `workspace.discardAfterReview(ticket)` (`git.js:194-204, 374-376`) resets the index to the pin, restores tracked files and removes untracked ones, sparing the tracker copy and setup output. Its paths go into `- Discarded: <paths>`.
   - A stash or a new branch the advisor made stays as a ref; neither lands. The worktree's own `.scratch/` copy is spared by the discard (`isOwn`, `git.js:19`); it is never read or committed.
9. **Then:**
   - `providerFailure` on an error (`runner.js:1695-1713`);
   - `accumulateUsage(ticketUsage, call)` (`runner.js:1936-1941`);
   - append the `### Advice` block;
   - for arm `on` with kept notes, set `pendingAdvice` (§4.4).

**Why ADR-0003 holds.** The inputs that decide whether this ticket resolves are its `**Status:**`, `**Verify:**` and `**Frozen:**` lines (re-read by `parseTicket` on every `list()`, `index.js:34-61`; for OpenSpec, the item's box in `tasks.md` and its `Verify:` sub-line) and the worktree the gate runs in. Step 8 restores all of them before the runner reads them again. pi runs with `--approve` (`pi-backend.js:138`) and claude with `--dangerously-skip-permissions` (`claude-backend.js:69`), so the advisor can write outside the worktree; the restore, not the prompt, is what keeps it from deciding resolution.

**Not restored:** other files in the root checkout (other tickets, the feature spec, the config). Writing them back could clobber writes by parallel workers on sibling tickets, and the config is read only at the next `shiftwork run`, where the operator sees the change in `git status`. This is the same exposure as the review shift today; the prompt forbids it, and ticket 16 removes write tools on claude and codex.

**Its only output** is markers in the house style (`prompt.js:24-28`):
- `<shiftwork:advice severity="critical|concern|nit" note="one or two sentences"/>`.
- They are parsed from the call's whole text (`result.text`), not only the last message, with code spans dropped like `markerProse` (`runner.js:2003-2007`).

**`ADVISOR_PROMPT`** (in `prompt.js`; the rules are adapted from `omp-src/packages/coding-agent/src/prompts/advisor/system.md`):

```
# Shiftwork advisor

You advise the next shift of one ticket. The last shift ended without finishing it; your prompt says why and gives what the runner saw: the ticket's text, the failing verify output, the branch diff, the last tool calls. You do not work the ticket. You give at most three short notes the next shift should weigh.

Rules:
- Start from the facts in your prompt. Read the ticket file (including "## Comments") or code only when a note needs evidence; at most three tool calls.
- Change no files, the ticket included, and make no commits. No network calls, no installs. The runner undoes what you change, and drops your notes if you edit the ticket.
- Say only what the next shift cannot see for itself: a wrong assumption, the file or assertion that really fails, an approach that keeps failing, an acceptance criterion the work misses. Cite evidence: file:line, or a line of output.
- Silence is fine: when the next shift needs no direction, give no note.
- Never restate the failing output, the ticket's text, or a note already under "### Advice". No advice on style, scope, process or backwards compatibility unless the ticket asks for it. Point at the problem; do not write a plan.
- critical: the next shift fails again unless it changes this. concern: likely wrong; look at it first. nit: minor (the runner drops nits).
- End with one marker per note, at most three, each note on one line:
  <shiftwork:advice severity="critical|concern|nit" note="one or two sentences"/>
- Time limit: when the runner sends "<ADVISOR_WRAP_UP_PROMPT>", stop reading and give your notes now.
```

`ADVISOR_WRAP_UP_PROMPT` = "Time is almost up: stop reading and give your notes now, as markers."

**`WORKER_PROMPT` gains one rule**, beside the `### Shift` rule (`prompt.js:29`): never write headings that start with `### Shift` or `### Advice` (the runner writes those). Repos that ran `init` keep their own copy of the worker prompt (`init.js:95-97`) and do not get the rule; the guide says to add it. Without it the damage is bounded: `adviceCalls` and the repeat filter read only runner-format headings, so a worker-written `### Advice` heading can at most suppress a call or a note (§4.5).

### 4.4 How notes reach the worker, per backend

**Phase 1 path, the same on all six backends.** The runner appends:

```
### Advice — grok grok-4.7 (high) after shift 2 (verifyFailed)
- Arm: on
- critical: prompt.test.js:44 expects the Research line before the attempt line; runShift is not involved.
- concern: The fix edits the worktree copy of the ticket (.scratch/ inside the worktree); use the absolute path.
- Dropped: 1 nit, 1 repeat
- Usage: 5800 in / 310 out tokens, $0.0040, 3 turns
- Time: 48s
```

**Other block forms:**
- **Shadow:** the same heading, `- Arm: shadow`, then `- Kept: 2 notes, not shown to the next shift (text in the advice log)`. No note lines and no prompt line. A shadow note in Comments would reach the worker, which `WORKER_PROMPT` tells to read Comments (`prompt.js:19`).
- **Control:** `### Advice — after shift 2 (verifyFailed)` with `- Arm: control · not called`. This is where the control arm is recorded for `reflect --ab`.
- **Not run:** `### Advice — after shift 2 (verifyFailed)` with `- Arm: on` (or `shadow`) and `- Not run: <why>`.
- Headings without a route are never counted as calls (§4.8).

**The prompt line.** While `pendingAdvice` is set, every worker shift's prompt gets one line, after the reopen line (`prompt.js:129-133`):

`- Advice: a second model read the last shift's work; its notes are under "### Advice — … after shift 2" in the Comments. Weigh them; they may be wrong. The earlier work is committed on this branch (\`git diff <target>...HEAD\`).`

When a critical note was kept, it adds: `Address the critical note first, or say under "### Notes" why it does not apply.`

**When `pendingAdvice` is cleared.** Only after a worker shift that ran (`turns > 0`) and passed the auth and provider-limit paths (at `runner.js:963`, `limitRetries = 0`). A shift that dies on a 429 or a rejected key (`runner.js:897-908, 931-961`) did no work, so the advice waits for the shift that does. A later advice point replaces it. It lives in the claim only: a STOP or a needs-info return drops it, and the block stays in Comments, which every shift reads. It is never re-derived from Comments, because a forged block in a GitHub reply must never reach a prompt (§4.5).

**Report line.** Each report of a worker shift whose prompt carried the line gets `- Advice: shown · 2 notes (1 critical) from shift 2`, through `shiftReport`'s `extra` (`runner.js:859, 888, 902, 944, 1087`).

| Backend | Phase 1 (advice point) | Phase 3 live (ticket 17) | Upstream channel not used, and why |
|---|---|---|---|
| pi | next shift's prompt line | `shift.steer(text)` (`pi-backend.js:218`); lands after the current tool calls, before the next model call (upstream: pi `agent-loop.ts:296-305`) | none |
| claude | next shift's prompt line | none | stream-json stdin with `priority`. A new transport (stdin is `"ignore"`, `spawn-agent.js:53`); raw control protocol partly unknown |
| codex | next shift's prompt line | none | `codex app-server` `turn/steer`: a different transport |
| opencode | next shift's prompt line | none | v2 API `delivery:"steer"`; reaching an `opencode run` conversation is only "likely" |
| grok, cursor | next shift's prompt line | none | none mid-turn (ACP: cancel and next turn only) |

**Resuming a finished CLI conversation is not used.**
- It carries dead ends forward (ADR-0005).
- On claude, `total_cost_usd` is cumulative after resume, and the system prompt is frozen (upstream facts §1).

### 4.5 Severity and anti-nag policy

Pure functions in a new `packages/core/src/advice.js`. `filterAdvice(notes, earlier, { maxNotes: 3 })`:

1. **Parse and flatten.** Unknown severities are dropped. Every stretch of whitespace in a note, line breaks included, becomes one space; then notes that begin with `#` are dropped; then notes are cut to 300 characters. A note matched as `note="([^"]*)"` can hold line breaks; written with them, `\n### Shift 9 — x y (z)` would become a shift heading (renumbering later claims through `SHIFT_REPORT`, `runner.js:21, 673-676`; `lastRoute`, `index.js:72-78`; the GitHub report, `github-sync.js:15, 510-518`), and `\n## 1.3` would split an OpenSpec section (`runner.js:140-150`). On one line after `- critical: `, no note can start a line.
2. **Content-free filter.** NFKC, lowercase, collapsed punctuation. Drop notes of 3 words or fewer, and "looks good", "lgtm", "keep going", "nothing to add", "no issues" (omp's emission guard, `omp-src/packages/coding-agent/src/advisor/emission-guard.ts`).
3. **Quarantine.** Drop notes with:
   - pipe-to-shell (`| sh`, `| bash`), `rm -rf`, `git push`, `npm publish` or package installs, `curl` / `wget`, URLs;
   - "ignore previous instructions";
   - a `<shiftwork:` marker;
   - any edit to `**Status:**`, `**Verify:**` or `**Frozen:**`.
   It is applied always, not only in dark-factory mode.
4. **Nits dropped**, counted in `- Dropped:`. A nit costs reading time at the start of a fresh context.
5. **Repeats.**
   - The earlier notes are the `- critical:` / `- concern:` lines under runner-written headings that match `^### Advice — \S+ \S+ \([^)]*\) (?:after|during) shift \d+ \((?:verifyFailed|stallTurns|budget|live)\)$`.
   - A note is a repeat when it is equal after normalization, or has token-Jaccard ≥ 0.8 with an earlier one, unless its severity is higher.
6. Keep at most 3, critical first.

**Also:**
- Silence is a valid outcome. A call with no kept notes still writes `- Notes: none` plus its usage, so no spend goes unrecorded.
- No note ever starts a shift: the next shift is the one the runner was about to start anyway.

**Reading earlier notes from Comments is safe in one direction only.** A forged heading in a GitHub reply (replies are appended raw, `github-sync.js:268-276`) can suppress a note, or seed the call count higher. It can never add a note to a prompt or raise spend.

### 4.6 Stall, limits, STOP, handoffs, review and dual

- **Stall.** Still decided by the meter: no soft steer, a fresh handoff at N (`meter.js:74-75`). The advisor runs after the handoff note is written, so the next model gets both. Stall thresholds are unchanged.
- **The worker's soft and hard limits.** Unchanged. The advisor never lifts or extends a budget.
- **The advisor's own limits.**
  - Budget `{ maxTurns: 12, maxWallMin: 6 }` (§4.8).
  - On pi and the fake backend the soft limit sends `ADVISOR_WRAP_UP_PROMPT`. CLI handles have no `steer`, so they get no wrap-up (`runner.js:2134`).
  - **Reading on after an abort (`request.drainOnAbort`, ticket 18).** When the runner aborts the call (hard limit, soft-limit grace ended, STOP), `runShift` does not stop reading at the break (`runner.js:2207`). It keeps reading the same iterator (reusing a pending `next()` from the wall-clock path) until `end`, for at most 2 s, and adds `text`, `error`, and the usage and cost of `turn` / `cost` events to the result; drained events are logged as usual.
    - pi: each message's `turn` event comes before its `text` (`pi-backend.js:255-268`), and the hard limit is checked first (`meter.js:58-72`). With 12 turns and this repo's `softLimitPct: 85` the wrap-up goes out at turn 11, the reply comes in message 12, and that message's `turn` trips the hard limit. Its text is already in the stream; the drain reads it.
    - codex: text is held until `turn.completed` or `flush()` (`codex-backend.js:168-207`); an abort flushes it at `finish` (`codex-backend.js:90-99`). claude, grok, opencode and cursor flush at `finish` too (`claude-backend.js:90`; `grok-backend.js:90`; `opencode-backend.js:77`; `cursor-backend.js:103`). The drain reads that.
    - Worker shifts do not set the flag, so their results are unchanged. The review shift has the same loss on pi and could set it with one line; that is left out of this design (risk 18).
  - A call cut with no markers even after the drain writes `- Not finished (budget)`.
- **STOP.**
  - Checked before the call.
  - During the call, `request.stopSteer` (default `STOP_STEER`, `runner.js:2205`) sends the wrap-up text instead of the worker's handoff request. The review shift needs the same fix today, since its `root` is set (`runner.js:1724-1727`).
  - A stopped call writes `- Not finished (stopped)` (or its notes, if the drain found any, marked `(stopped)`). The ticket then stops at the cycle's STOP check (`runner.js:731-734`).
- **Handoffs.** Advice points exist only at fresh handoffs and failed gates. In-place pi handoffs keep the process and have none.
- **Review shift.**
  - The advisor never runs before or after a review.
  - The review shift may read `### Advice` blocks as part of the Comments (`prompt.js:41`). They concern earlier failed attempts, not the work under review.
- **Dual shifts.**
  - No advisor in the dual round. Candidates have `maxHandoffs: 0` and are judged by their gates (ADR-0007).
  - Advice can never come before a candidate, because dual needs `earlier.length === 0` (`runner.js:705`). So the candidates' "do not edit the ticket" rule (`prompt.js:136-139`) is never contradicted.
  - The single shift after a failed dual round gets advice at its own advice points.

### 4.7 What it must never do

- Resolve, reopen, land or block a ticket (ADR-0003). Its edits to the ticket's files are written back before the runner reads them again (§4.3 step 8).
- Change a Status line, route, tier, model, budget or `blockedModels`.
- Abort or hand off a shift. A model's output never drives the runner's control flow: the runner is "plain code, not a model" (`docs/guide.md:363`).
- Leave a change behind: worktree edits are discarded, commits and branch moves are rewound, ticket edits are reverted and drop its notes.
- Run while a worker shift is live (phase 1).
- Call the network.

### 4.8 Cost and budget

- **Per call:** `advisor.budget`, default `{ maxTurns: 12, maxWallMin: 6 }`. This is also the most wall time an advice point adds.
  - Why not 6 turns: with this repo's `softLimitPct: 85`, the soft threshold of 6 turns is 5.1, and the meter looks at each kind's hard limit first (`meter.js:58-72`). The soft limit could never fire before the hard one: the call would end at turn 6 with no wrap-up.
  - With 12 turns, pi gets the wrap-up at turn 11, and the drain keeps the reply that arrives with turn 12. The inlined facts mean most calls need 1 to 4 turns.
  - It follows `reviewBudget`'s round-trip rule (`config.js:371-376`): a `null` field lifts its default and stays `null` in the validated output.
- **Per ticket:** `maxCalls` (default 3) across all claims. It is seeded by counting runner-written `### Advice` headings with a route in `initialText` (`runner.js:672`), because `ticketUsage` resets at every claim (`runner.js:689`). Control and not-run blocks carry no route and are not counted.
- **Per `runFrontier` pass:** `maxCallsPerRun` (default 20), in a counter object `runFrontier` (`runner.js:178-192`) creates and passes to every `workTicket` through `workOne` (`runner.js:231-255`), reserved as in §4.1.
  - One `shiftwork run` is one pass. In dark-factory, `runFrontier` runs once per poll pass (`dark-factory.js:165-194`), so the limit holds per pass there. A per-process limit would turn the advisor off for good in a watcher that runs for days; the per-ticket limit, counted from Comments, still holds across passes.
- **Ticket budget:** `accumulateUsage` adds tokens, cost, turns and wall time, so a ticket that budgets only turns and time (this repo's `budgets.ticket`) still bounds the advisor. The skip rule of §4.1 keeps a call from using what the advised shift needs.
  - The review shift is not counted today (`critic.md` §E). That gap is left alone (decision D6).
- **Provider limits:** it takes its own provider slot. Failures cool the provider, or skip its models until the runner exits, through `providerFailure`, like every other model call the runner makes.
- **Visible in:** the `- Usage:` line, the live `advice` run-state entry, and the logs.

### 4.9 Config

```json
"advisor": {
  "enabled": false,
  "shadow": false,
  "sample": 1,
  "tier": "<strongest configured tier>",
  "on": ["verifyFailed", "stallTurns"],
  "maxCalls": 3,
  "maxCallsPerRun": 20,
  "budget": { "maxTurns": 12, "maxWallMin": 6 },
  "types": [],
  "features": []
}
```

- Strict fields, `true` / `false` shorthand.
- `tier` defaults to the strongest configured tier, by the review's rule (`config.js:318, 343-356`); the helper is shared.
- **No tiers at all.** As for the review (`config.js:346-356`): the advisor stays off with `reason: "no tier to advise on; set advisor.tier"`. `checkAdvisor` accepts exactly that `reason` value as its own output, the way `checkReview` does (`config.js:328-337`), because `run` validates the validated config again (`bin/shiftwork.js:426-437`). Any other `reason` is an unknown field. Ticket 09 tests `deepEqual(validateConfig(validateConfig(x)), validateConfig(x))` for `advisor: true`, `advisor: false`, advisor with no tiers, and a budget with a `null` lift.
- `on` is a subset of `verifyFailed | stallTurns | budget`.
- `budget` goes through `checkBudget` (`config.js:263`).
- An empty `types` means every type except plan and research.
- Ticket 17 adds `live: { every, maxCalls }`.
- **Arm.** `advisorArm(config, ticket, type)` uses the §3.1 rule: `--no-advisor`, an absent block or `enabled: false` give off; plan and research tickets and the `types` / `features` filters give off; the ticket line narrows (`off`, `shadow`) or forces `on` over `sample` and `shadow`; otherwise `sample` gives control and `shadow` gives shadow.
- **Ticket line:** `**Advisor:** on|off|shadow`, bold form only, as for focus (§3.9).
- **Flag:** `--no-advisor`, applied in `runConfig` (§3.9), so it survives the second validation and reaches both `runFrontier` and `darkFactoryRun`.
- **Instructions file:** `.shiftwork/shiftwork-advisor.md`, read next to the worker prompt (`bin/shiftwork.js:435`) and appended to `ADVISOR_PROMPT`, never a replacement. This avoids the drift of `init`'s worker-prompt copy. It is the counterpart of omp's `WATCHDOG.md`.

### 4.10 Visibility

- **Comments:** the `### Advice` block, with its `- Arm:` line.
- **Shift report:** `- Advice: shown · …` on reports of shifts whose prompt carried the advice line (§4.4). There is no advisor line on other reports: the arm belongs to the advice point, not to every shift.
- **TUI Agents tab, `shiftwork status`, pi widget:** a new core helper `workerLabel(w)` (in `run-state.js`) prints `advisor call` for an `advice` entry and today's `shift N · attempt M` for every other entry. All three renderers use it (`dashboard.js:794-807`; `bin/shiftwork.js:229-240`; `packages/pi/src/index.ts:224-236`), so no row reads "shift advice", which would call an advisor call a shift.
  - `index.d.ts` types `RunStateWorker.attempt` and `shift` as `number` (`index.d.ts:337-346`), already wrong for `review`, `A`, `B` and `merge` (`runner.js:1529, 1719`). Both become `number | string`, with the labels listed.
  - Known gap: the Log tab still tails the first worker entry of a ticket (`critic.md` §A).
- **Logs:** `attempt-advice[.k].jsonl`, rendered by the existing formatters and listed by `shiftwork logs` (`logs.js:182`).
- **Run start:** a line next to the review line (`bin/shiftwork.js:366-379, 445`): `shiftwork: advisor · premium tier after verifyFailed, stallTurns · at most 3 per ticket`, or `… off (--no-advisor)`, or `… off: needs worktrees`, or `… off: no tier to advise on`.
- **Dry-run:** an `advisor=premium after verifyFailed,stallTurns` column, `no` when filtered out.
- **GitHub:** the `### Advice` heading ends the `### Shift` section the reconcile step posts (`github-sync.js:514-520`), so no block and no note text is posted. The `- Advice: shown · 2 notes …` line of a shift report is posted with that report; it holds counts only.

### 4.11 Failure handling

The advisor fails open, with one exception: if its changes cannot be undone, the claim ends.

| Situation | Record |
|---|---|
| Workspace or tracker lacks an undo method | `- Not run: cannot undo the advisor's changes here` |
| No free model on the tier | `- Not run: no free model on premium` (reservation given back) |
| Provider at its concurrency limit | `- Not run: <provider> at its concurrency limit` (reservation given back) |
| Ticket budget too low | `- Not run: ticket budget too low (<field> <used> / <limit>)` (reservation given back) |
| `maxCalls` or `maxCallsPerRun` reached | `- Not run: <n> advisor calls on this ticket` / `… in this pass` |
| `workspace.commit` or `workspace.head` throws before the call | `- Not run: commit failed: <first line>` (reservation given back) |
| Provider limit or auth error | `providerFailure`; `- Not run: …` |
| Error thrown by the call | `- Not run: <error>` |
| No markers | `- Notes: none` |
| Hard limit, no markers even after the drain | `- Not finished (budget)` |
| STOP during the call | `- Not finished (stopped)` |
| Advisor edited the ticket | restored; notes dropped; `- Warning: the advisor edited the ticket; reverted` |
| Advisor moved HEAD or the branch | rewound; `- Warning: the advisor moved the branch; reset to <pin7>`; notes kept |
| `restoreTicket`, `rewind` or `discardAfterReview` throws | Run once more. If it throws again, the claim ends like a plan stop: `- Branch kept: <branch>`, `- Stopped: advisor changes could not be undone: <first line>`, Status needs-info. The next shift and its gate must not run on files the advisor wrote. If even that tracker write fails, the error propagates as any tracker write failure does today. |

### 4.12 Tests with the fake backend

- **Each advisor call is a `startShift`.** It consumes the next entry of the positional fake script (`fake-backend.js:19-25`).
  - The advisor is off in raw configs (`runner.test.js:13`), so existing scripts keep their indexes.
  - Advisor tests script the reply: `{ text: '<shiftwork:advice severity="concern" note="…"/>' }`.
- **Assertions:**
  - role by `request.systemPrompt` (pattern at `runner.test.js:1791`);
  - `commit`, `head` before; `rewind`, `discardAfterReview` after, in `fakeWorkspace.calls` (`runner.test.js:298-345`; the fake gains `head` and `rewind` stubs);
  - ticket restore through a backend wrapper that rewrites the ticket file during the call;
  - run state by wrapping `startShift` (`runner.test.js:1751-1767`);
  - the stall path through `stallConfig` (`runner.test.js:1261`);
  - a discarded edit through the step's `files`.
- **Real git:** `rewind` and `discardAfterReview` against commits and a branch change made after the pin are tested in `git.test.js` (ticket 10).
- **Drain:** the fake stops yielding at `abort()` (`fake-backend.js:45-50`), so drain tests use a test-local backend that, like pi, has the reply's `text` in its stream right after the turn that reaches `maxTurns` and keeps yielding it after `abort()` (ticket 18).
- **`workedIds`** (`runner.test.js:24-30`) still matches, because the advisor prompt carries the ticket path.
- **Steer text:** the fake records nothing about steers (`fake-backend.js:26, 52-57`), so tests capture it through the step's `steer` callback.
- **Phase 3:** tested with the controller's injected `runCall`, and with a test-local backend whose event generator awaits a deferred promise. `fake-backend.js` needs no change.

### 4.13 Compared with omp

- **Lost:**
  - per-turn review (`session-advisors.ts:762-786`) and mid-turn delivery, outside the phase-3 pi path;
  - continuing in the same context;
  - the growing transcript with reasoning;
  - advice on shifts that are going well;
  - several named advisors.
- **Kept:**
  - severity;
  - at most a few notes per update;
  - the emission-guard ideas;
  - "silence preferred";
  - "weigh, don't obey";
  - an advisor-only instructions file;
  - failing open (except when its changes cannot be undone).
- **Gained:**
  - spend limits per call, ticket and pass (omp has none);
  - the same behaviour on six backends;
  - a lasting record in the ticket;
  - the worktree, the branch and the ticket's files restored after every call, whatever the prompt said; other root-checkout files only by the prompt, and by backend flags in ticket 16;
  - shadow and A/B measurement.

## 5. Changes by file

### Core

- **`packages/core/src/skills.js` (new):** `skillCatalog(config, root)`, `parseSkillFrontmatter(text)`.
- **`packages/core/src/focus.js` (new):**
  - `normalizeHead`, `ticketTerms`, `namedPaths`, `rankDocs`, `matchSkills`, `buildFocus`, `focusInputs`;
  - `focusLines(focus, route, { root })` (absolute `.scratch/` pointers), `formatFocusFile`;
  - `inSample(key, fraction)` (FNV-1a), `armOf(…)`, `focusArm(config, ticket, type)`;
  - phase 3: `readFocusPick(text, skillGroups)`, which validates groups and never reads pointers.
- **`packages/core/src/advice.js` (new):** `parseAdvice`, `filterAdvice` (one-line notes), `earlierAdvice(text)`, `adviceCalls(text)`, `formatAdviceBlock`, `adviceTrigger(kind)`, `advisorArm(config, ticket, type)`, `sideCallBudget(sideCall, ticketBudget, usage, lifted)` (the advisor's and, in §3.14, the focus call's), `quarantined(text, { approach })`.
- **`packages/core/src/advisor-live.js` (new, phase 3):** `createLiveAdvisor({ every, maxCalls, runCall })`.
- **`packages/core/src/prompt.js`:**
  - `WORKER_PROMPT` (`:29`): the `### Advice` heading rule.
  - `buildShiftPrompt` options (`:92`) gain `focusLines` (inserted after `:113-117`), `catalog` (plan only, near `:120-122`) and `advice` (after `:129-133`).
  - New `ADVISOR_PROMPT`, `ADVISOR_WRAP_UP_PROMPT`, `buildAdvisorPrompt(ticket, { root, head, focusPath, reason, last, failing, diff, tools, earlier })`, beside `:10-11, 36-87`.
- **`packages/core/src/planner.js`:** `resolveSkills` (`:488-519`) also returns `groups` and `preloadGroups`.
- **`packages/core/src/config.js`:**
  - `checkFocus` and `checkAdvisor` after `:132-133`; `checkAdvisor` accepts its own no-tier `reason` like `checkReview` (`:328-337`) and round-trips its budget like `reviewBudget` (`:371-376`);
  - shared strongest-tier helper (`:318, 343-356`);
  - `DEFAULTS` (`:9-31`) untouched.
- **`packages/core/src/runner.js`:**
  - `:63`: `DUAL_LABEL` adds `advice`.
  - `:178-192, 231-255`: the advisor pass counter in `runFrontier`, passed to `workTicket` (`:668`).
  - `:694-695`: `focusArm`, `buildFocus` (head from `tracker.ticketHead`), `tracker.writeFocus`; fails open.
  - `:706` and `:1505`: focus lines into dual candidates.
  - `:798`: `focusLines(focus, route, { root })`, `catalog` for plan tickets, `pendingAdvice`.
  - `:859, 888, 902, 944, 1087, 1309, 1384`: `extra` report lines (`- Skills:` everywhere incl. the merge; `- Focus:` and `- Advice: shown` on worker and candidate reports).
  - `:963`: clear `pendingAdvice` after a shift with `turns > 0`.
  - `:1229-1245` (before `continue` at `:1244`) and after `:1254-1257`: `pendingAdvice = await adviseNext({ trigger, reason, … })`.
  - New `adviseNext`, `planAdvisor`, `runAdvisorCall`, modelled on `:1588-1747`; they reuse `providerFailure` (`:1695-1713`), `accumulateUsage` (`:1936-1941`) and the field logic of `remainingTicketBudget` (`:1963-1973`).
  - `runShift` (`:2018`):
    - `result.tools` in the event branch (`:2236-2246`);
    - `request.stopSteer ?? STOP_STEER` (`:2205`);
    - `request.drainOnAbort`: after a runner abort, read on to `end` for at most 2 s (after the `for (;;)` that ends near `:2247`, before `close()` at `:2250`);
    - phase 3: `request.advice` at `:2171` (in the `Promise.race` list, only when `shift.steer` exists), `:2181` (`observe(observed, meter.snapshot())`; `meter.js:90-92`) and `:2250` (`close()`).
  - `shiftReport` (`:2329-2374`): optional `extra` lines.
- **`packages/core/src/run-state.js`:** `workerLabel(w)`; phase 3: an unlabelled key matches only entries whose `shift` is a number in `patchWorker` (`:56-66`); `removeWorker(ticket)` without a label keeps removing every entry (`:120-132`).
- **`packages/core/src/tracker.js`:** `focusPath(ticket)`, `writeFocus(ticket, text)` (atomic, like `appendComment` at `:83-89`); `ticketHead(ticket)`; `snapshotTicket(ticket)`, `restoreTicket(ticket, snapshot)` (whole file, then the spec table as in `setStatus`, `:77-81`). `loadTickets` reads only `issues/` (`index.js:128-150`), so the focus file is never parsed as a ticket.
- **`packages/core/src/openspec.js`:** the same methods: focus file at `openspec/changes/<c>/.shiftwork-focus/<N.M>.md`; `ticketHead` from `tasks.md` and `proposal.md`; snapshot and restore of the item's section and its `tasks.md` box only.
- **`packages/core/src/index.js`:** `**Focus:**` / `**Advisor:**` parsed beside `Dual` (`:67`) with a bold-only regex; new exports.
- **`packages/core/src/index.d.ts`:**
  - `Route.skills.groups`, `Route.skills.preloadGroups` (`:48`);
  - `RunStateWorker.attempt` / `shift`: `number | string` (`:337-346`);
  - `focus` / `advisor` on `ShiftworkConfig` (`:197-205`);
  - `Ticket` fields; the optional tracker methods;
  - every new export (`exports.test.js:28-32` requires it);
  - phase 3: `pickSkills?` on `runFrontier` (`:466-487`).

### CLI

- **`packages/cli/bin/shiftwork.js`:**
  - `skills` subcommand in the command dispatch (`:110-119`) and `HELP`;
  - `tickets check` loads the config and passes `skillGroups` (`:282-288`), skipping that validation when the config does not load;
  - `run`: `--no-focus` / `--no-advisor` options (`:404`), config built by `runConfig` (replacing `:426-436`), `advisorStartLine` beside `:366-379, 445`;
  - `status` (`:229-240`): `workerLabel`;
  - phase 3: `pickSkills` threaded at `:482-504`.
- **`packages/cli/src/run-config.js` (new):** `runConfig(loaded, values, { root })`: today's overrides plus `focus: false` / `advisor: false` for the flags, `workerPrompt` and `advisorInstructions`, validated.
- **`packages/cli/src/skills-command.js` (new):** prints the catalog.
- **`packages/cli/src/tickets-check.js`:** `checkFeatureTickets` (`:68`) takes optional `skillGroups`; reports bad `**Focus:**` / `**Advisor:**` values.
- **`packages/cli/src/git.js`:** beside `changedFiles` / `diff` (`:410-430`): `grepFiles(words, { max })`, `diffText(t, { maxChars })` (with `WORK_ONLY` exclusions as in `diffStat`, `:432-437`), `head(t)`, `rewind(t, sha)`.
- **`packages/cli/src/dry-run.js`:** `root` and listed tickets into `dryRunFrontier` (`:8-23`); `formatDryRunLine(ticket, route, columns)` (`:54-61`), two-string form kept; `focusColumn`, `advisorColumn`.
- **`packages/cli/src/dashboard.js`:** `agentRow` (`:794-807`) uses `workerLabel`.
- **`packages/cli/src/github-import.js:211`:** the plan checklist names `shiftwork skills`.
- **`packages/cli/src/reflect.js`:** `--ab` (`:348-372`); step mining (`:239`) skips `attempt-advice*`, `attempt-review*` and `attempt-focus*` logs.
- **`packages/cli/src/pi-backend.js`:**
  - `:226-234`: `swapModel` uses `client.prompt(text, undefined, "followUp")`, and `epoch += 1` moves after `setModel` / `setThinkingLevel` resolve, just before that prompt;
  - a test seam `options.RpcClient` (`:131`);
  - phase 3: `readOnly` via `--tools read` when `pi --help` lists `--tools`, else a throw before the RpcClient is built.
- **`packages/cli/src/claude-backend.js` (phase 3):** a read-only request passes `--tools Read,Grep,Glob --allowedTools Read,Grep,Glob --disallowedTools mcp__* --add-dir <root>` instead of `--dangerously-skip-permissions` (`:69`); `capabilities.readOnly` (`:126`).
- **`packages/cli/src/codex-backend.js` (phase 3):** `--sandbox read-only` instead of `sandboxArgs` (`:69-71`); `capabilities.readOnly` (`:126`).
- **`packages/cli/src/backend-registry.js` (phase 3):** `supports(backend, "readOnly")`; `startShift` throws, before delegating, for a read-only request to a backend that cannot honour it.
- **`packages/cli/src/focus-classifier.js` (new, phase 3):** on Jev's runtime (`jev.js:52-70`).
- **`packages/cli/src/dark-factory.js`:** phase 3 only, `pickSkills` at `:184-194`.
- **`logs.js`:** no change.

### pi package

- **`packages/pi/src/index.ts`:** `workerLines` (`:224-236`) uses `workerLabel`.

### Docs

- `CONTEXT.md`: §11.
- `docs/adr/0008-focus-and-advisor.md`: §10. Linked from `llms.txt`; then `npm run llms`.
- `docs/guide.md`:
  - focus next to "Skills per tier" (heading `:188`);
  - "Advisor" after "Reviews" (`:410`), including the note that repos with their own `shiftwork-worker.md` should add the `### Advice` rule;
  - keys in the full example (`:462`);
  - mirrored in `docs/guide.uk.md`.
- `skills/shiftwork/references/{config,tickets}.md`, then `npm run sync-skills`. The script copies the canonical `skills/shiftwork/` into `packages/pi/skills/shiftwork` and `plugins/…`, never the reverse (`scripts/sync-skills.mjs:2-13`).
- `docs/agents/issue-tracker.md`: the `**Focus:**` / `**Advisor:**` lines (bold form), and the `### Advice` heading as the runner's.

## 7. Risks and how the design contains them

1. **Pointer noise.** Wrong pointers waste reads.
   - Limits: 6 pointers, 2 skills, 160 characters per line.
   - Thresholds, and output that is deterministic and tested.
   - The prompt says "read the pointers you need".
   - Shadow, control and `reflect --ab` measure pointer use before focus reaches prompts.
2. **Stale tracker copies.** `.scratch/` pointers are absolute root paths, so worktree shifts read the root tracker, not the committed copy.
3. **Widening a restricted tier.** `focusLines` keeps only groups the route grants.
4. **Plan shifts writing `+group`, which restricts pi shifts** (`planner.js:517`). The plan prompt warns about it, and `tickets check` catches invented groups and commas. Changing `+g` semantics is decision D3.
5. **Prompt and argv length.**
   - Focus is at most 1200 characters, the catalog at most 1500, the advisor prompt at most 16 000.
   - All far below the 3 MiB E2BIG case (`codex-backend.test.js:536-552`). Nothing is preloaded.
6. **The advisor changes things.**
   - The worktree: discarded, as after the before-land review (`runner.js:1107, 1167`).
   - Its commits, branch moves and resets: rewound to the pin (§4.3 step 8).
   - The ticket's files, including Status, Verify, Frozen and the OpenSpec box: written back, notes dropped.
   - Other root-checkout files: not restored. The prompt forbids it, as for the review shift today; ticket 16 removes write tools where backends allow it.
   - An undo that fails ends the claim at needs-info rather than let a gate run on what the advisor wrote (D14).
7. **An operator edit to the claimed ticket during an advisor call** (at most `maxWallMin`, 6 minutes) is reverted with the "advisor edited the ticket" warning. The runner cannot tell who wrote it; the warning names the revert so the operator can redo it.
8. **Extra commits on the ticket branch.** The guard commits the failed work, verify strays included, as the before-land review's commit does. They land with the branch. The next shift is told the work is committed (decision D5).
9. **Advisor spend.**
   - Off by default; limits per call, per ticket (survives claims) and per pass, the pass limit reserved before the first `await`.
   - Skipped when the ticket budget cannot fit the call and still start the next shift.
   - Counted in all four ticket-budget fields, with a usage line in every block.
   - A ticket line cannot turn an absent or disabled block on; `--no-advisor`, shadow and sample.
10. **Turn-limit waste.** A 12-turn budget, the facts inlined, markers parsed from the whole text, and the drain after an abort (§4.6).
11. **Nagging and stale advice.** Nits dropped, a content-free filter, de-duplication that respects severity, three notes at most, a pointer that lasts until one shift has actually worked, and "silence is fine".
12. **Untrusted text in dark-factory mode.**
    - Pointers are validated to exist inside the repo.
    - Skills come only from the catalog.
    - Ticket lines only narrow an enabled block, or force `on` inside it.
    - Notes are flattened to one line, quarantined, never posted to GitHub, and framed as "weigh, they may be wrong".
    - The advisor's provider may differ from the worker's, so the diff goes to a second provider. The operator picks `advisor.tier`.
13. **Forged `### Advice` headings** in GitHub replies or worker notes. They can only suppress notes or calls (§4.5).
14. **Test fragility.**
    - Both features are off in raw and validated configs unless asked for.
    - The positional fake script keeps its indexes.
    - Focus tests use a fixture root, never this repo's live ADR set.
    - Drain and phase-3 timing tests use test-local backends.
15. **Run-state and log mix-ups.**
    - `advice` joins `DUAL_LABEL`, the advisor logs under its own `advice` slot, and nothing logs under a worker's attempt after its `end` (`dashboard.js:250-257`).
    - Rows read `advisor call`, never "shift advice".
    - The live case (phase 3) needs the `patchWorker` matching fix in ticket 17.
    - Code focus logs nothing; the focus call logs only under its own `focus` slot.
16. **Delays to STOP and wall time.** In phase 1 nothing is awaited inside the worker's event handling. The drain adds at most 2 s to an advisor call that the runner aborted. Phase 3 adds one entry to the `Promise.race` list and never awaits an advisor call inline (`critic.md` §G).
17. **A/B dilution.** The advisor arm is written at the advice point, and `--ab` counts only tickets that reached one, measured from it; forced arms are left out.
18. **The review shift's lost verdict on pi.** The review has the same `turn`-before-`text` loss at its hard limit. Setting `drainOnAbort` on review calls is a one-line follow-up, left out of this design's scope.
19. **Coverage in this repo.**
    - `standard` and `premium` start with `grok:` models on a CLI backend, so phase 3 rarely applies here.
    - Only the failed-gate advice point fires, because no stall budget is set.
    - Skill focus is empty until `skillSources` exist.
    - Phase 1 is still useful here: advice after failed gates, plus pointers to ADRs and named files.
20. **OpenSpec.** If `openspec validate` objected to `.shiftwork-focus/` (unknown), the tracker would return no path, and focus would stay prompt-only, reported as `not stored`.
21. **The ticket budget resets at each claim** (`critic.md` correction 5). Advisor calls are counted across claims from Comments; the token, cost, turn and wall totals keep `ticketUsage`'s scope, as everything else does.
22. **The focus call.**
    - Cost: at most one call per ticket per `approach-inputs` value (§3.14). Adding an ADR re-buys every ticket's approach at its next claim. The call runs on the weakest tier by default, with 12 turns and 5 minutes. The ticket budget resets at each claim, so the budget skip rarely applies.
    - Cut at a hard limit on a CLI backend: markers are asked for as soon as they are known, parsed from the whole text, and kept by the drain. With no markers, code focus stands alone, and the empty result is cached.
    - Untrusted ticket text: the call's reads are validated like named paths and their reasons flattened, its skills come only from the catalog, and its approach is flattened and quarantined. The approach reaches workers through the focus file, which they read. It is framed "weigh it" and filtered only by the quarantine.
    - Its writes: the throwaway tree is deleted, ticket edits are reverted and drop its output, and an existing ticket branch and worktree are reset. Other root files and the repo's shared refs, config and hooks are protected only by the prompt, and root changes are reported. In this repo the focus tier runs on grok, which has no read-only mode.
    - STOP during the call: the claim stops before the dual round and the worktree (§3.14 step 9). A killed runner leaves at most one tree per ticket, cleared at its next call or landing.

## 8. Decisions for the operator

| # | Decision | Recommended default |
|---|---|---|
| D1 | Focus on? | Shipped off. Recommended in this repo: `focus: { enabled: true, sample: 0.5 }`. **Chosen: fully on in this repo, with the focus call (ticket 20)** |
| D2 | How matched skills reach a shift | Point. Preload costs tokens every shift and grows argv. If chosen later, carry it on `ticket.focusSkills` and clear it in `planReview` |
| D3 | Keep "one `+group` restricts the shift" | Keep it; the plan prompt warns. Making `+g` add-only needs changes in all six backends |
| D4 | Advisor on? | Shipped off. Recommended in this repo: `shadow: true` for about 20 advice points, then `sample: 0.5`. **Chosen: fully on in this repo (ticket 20)** |
| D5 | Advisor repo access | Worktree plus commit, restore, rewind and discard, accepting the commits; read-only flags (ticket 16) where backends have them |
| D6 | Count the review shift in the ticket budget too | Separate feature; this design counts only the advisor |
| D7 | Advise after budget handoffs | No (`on` without `budget`); the handoff note covers them |
| D8 | A model step that prepares each ticket before work | Recommended no. **Chosen: yes, the focus call (§3.14, ticket 19)**; heavy preparation still has the research ticket |
| D9 | Add `skillSources` to this repo | Yes, for the skills shifts actually use; otherwise skill focus stays empty here |
| D10 | Phase 3 (tickets 15-17) | Recommended only after `reflect --ab` shows a gain with at least 20 tickets per arm. **Chosen: advisor between shifts; phase 3 at the operator's call** |
| D11 | Live input or resume on CLI backends | No: four different transports, none on Cursor or Grok, and resume conflicts with ADR-0005 and reports cumulative cost on Claude |
| D12 | Relative `skillSources` paths in backends | A separate small feature; the catalog flags missing files |
| D13 | May a ticket line turn focus or the advisor on? | Only inside an enabled block (§3.1), unlike `**Dual:** yes`, so ticket text from GitHub cannot start paid calls |
| D14 | What if the advisor's changes cannot be undone? | End the claim at needs-info with the branch kept (fail closed), rather than run the next shift on files the advisor may have changed |

**Chosen on 2026-12-06:** D1, D4 (fully on here), D8 (the focus call), D10 and D11 (between shifts, no live input or resume). The other rows were not asked, so their recommended defaults stand; D9 is still open. Without `skillSources`, the skill catalog is empty, and neither code focus nor the focus call can point at skills here.

## 9. Why not the others

**B-hybrid (agentic focus shift, advisor inside the shift).**
- A focus shift per ticket costs one strong-tier shift: 20 turns or 5 minutes, $0.31 in B's own example.
- This repo's premium tier starts with grok, a CLI backend with no soft-limit steer (`runner.js:2134`). So a focus shift cut at its hard limit would end before writing its focus.
- B's advisor lives inside `runShift`, with nested shifts and seven insertion points (`runner.js:2105-2113, 2117, 2171, 2181, 2207, 2243, 2250`). It aborts a CLI worker on a critical note. Model output then drives control flow and uses up `maxHandoffs` (`runner.js:1054-1057`), which departs from the runner being "plain code, not a model" (`docs/guide.md:363`).
- It also needs role-keyed fake scripts and an `__await` pseudo-event.
- The operator later chose a model step before the work (D8). §3.14 takes B's idea in a cheaper, guarded form: the weakest tier, a throwaway worktree, a cache keyed by the ticket's inputs, a pointer instead of copied text, and code focus as the fallback.
- Kept from B: the `critical` severity name, the dual-placement insight, `request.stopSteer`, `skipTypes` and the ticket line, normalized head hashing, read-only flags (as optional ticket 16), and the `swapModel` fix.

**C-omp-parity (model-written context file, per-turn advisor, continuations).**
- C puts model-written context of up to 6 KiB into every prompt. That breaks "pointers, not copies" (`prompt.js:89-91`) and grows argv.
- Its separate `model-call.js` duplicates backend argv knowledge for three of the six backends.
- Its advisor calls take no provider slot and write no cooldown.
- CLI continuations by resume id, plus a Claude stream-json transport, change what `end` means in four backends (`end` is logged at `runner.js:2181` before the break at `:2243`) and depart from `RESEARCH.md:26`.
- Per-turn advisor calls on backends that cannot take live input are spend without timely value.
- Kept from C: shadow, sample and `reflect --ab`; per-ticket limits seeded from Comments; quarantine; the runner-owned file instead of Comments parse-back; facts inlined in the advisor prompt; guarding against invented paths; byte limits.

**A-lean as written.**
- Focus on by default would change every validated config's prompts (`config.js:58` spreads `DEFAULTS`).
- Parsing a `### Focus` block back from Comments breaks `index.js:34-36`.
- A 6-turn advisor that must read the diff itself ends at its hard limit with no notes on CLI backends.
- "blocker" collides with the glossary's **Blocker**.
- All four are fixed here.

**Conversation resume or live input on CLI backends now.**
- Live input would take four different transports (Claude stream-json, Codex app-server, the OpenCode v2 API, nothing for Grok or Cursor), with open protocol questions.
- Resume carries dead ends into the next context (ADR-0005), and on Claude it freezes the system prompt and reports cumulative cost.

## 10. Draft ADR

```markdown
# Focus and the advisor: inputs to a shift, never runner decisions

The operator asked for a focus step (skills and context picked for each ticket, and a preparation before the work) and for an advisor like omp's. Both are off unless configured: a `focus` block (with `call` for the model step) and an `advisor` block, a ticket's `**Focus:**` / `**Advisor:**` line (`on|off|shadow`), and `--no-focus` / `--no-advisor`. A flag, an absent block or `enabled: false` always means off; a ticket line can only narrow an enabled block or force `on` inside it.

## Decision

- **Focus is code.** Each time the runner takes a ticket, before the dual round and the worktree, core code reads the ticket's own text (for OpenSpec, the `tasks.md` item and `proposal.md`, never the runner's `.shiftwork.md`) and picks skill groups (matched against the skill catalog read from `SKILL.md` frontmatter) and context pointers: named paths that exist inside the repo, symbol files, resolved blockers, ADRs, `CONTEXT.md`. Pointers into `.scratch/` are absolute root paths. It writes the runner-owned focus file `.scratch/<feature>/focus/<NN>.md` and lists the pointers in every worker shift's prompt (at most 1200 characters), with one line asking the shift to state which files it will change and how it will prove it. Focus never changes a route: a matched skill is a pointer, never a preload or a restriction. Pointers are never read back from Comments.
- **The focus call is the one model step before the work** (`focus.call`, the operator's choice). Before a claim's first shift, one short call on `focus.tier` reads the ticket and the code in a throwaway worktree and writes the ticket's approach, up to six reads and up to two skill groups as markers. The runner validates them (existing paths inside the repo, catalog groups, a quarantined one-line approach) into the focus file and points every worker shift at it. It is cached by its inputs, even when it wrote nothing usable; a call that errors or is stopped stores nothing. Its ticket edits are reverted, the ticket's branch and worktree are reset, and either drops its output. It fails open to code focus, except that changes it made that cannot be undone end the claim at needs-info.
- **The advisor is a second model called between shifts.** At an advice point (a failed verify gate or frozen-path hit, a stall handoff, a budget handoff when configured) the runner commits the branch, pins its HEAD and keeps the ticket's files, makes one advisor call through the backend on `advisor.tier` with its own provider slot and budget, and then writes the ticket's files back if they changed (dropping the notes), rewinds the branch to the pin, and discards worktree changes. If that undo fails, the claim ends at needs-info. At most three advice notes (critical, concern, nit; nits dropped), each on one line, are recorded under `### Advice` and pointed at from the next worker shift that actually works.
- Advisor usage counts in the ticket budget, and a call that would not leave the next shift room in it is skipped. Calls per ticket are counted from the ticket's own `### Advice` headings, so the limit holds across claims; calls per frontier pass are limited too.
- `shadow` and a stable-hash `sample` put machine-readable arms in shift reports (`- Focus:`) and advice blocks (`- Arm:`); `shiftwork reflect --ab` compares the arms.
- Only the verify gate resolves (ADR-0003): the advisor's edits to what decides resolution are undone before the runner reads them. Core stays backend-free (ADR-0004): focus is pure, symbol search, HEAD pinning and rewinding are workspace methods, and the advisor uses the backend seam. Notes reach a fresh shift (ADR-0005). Ticket text from GitHub (ADR-0006) cannot turn either feature on.

## Considered Options

- **Code focus only, with no model step.** Cheapest, and the design's first recommendation; the operator chose a model step so that the approach comes from a model that has read the code.
- **A focus shift on the strong tier in the ticket's own worktree.** It would create the ticket's worktree before a dual merge and cost a strong-tier shift on every claim, and on a CLI backend a shift cut at its hard limit gets no wrap-up. The focus call runs on the weakest tier by default, in a throwaway worktree, is cached, and its text is read on after an abort.
- **Preloading or restricting matched skills.** Preload costs tokens on every shift and grows argv on codex, opencode and cursor; restriction drops pi's native skills (`-ns`) while the other backends only add skills.
- **An advisor inside the running shift.** Only pi takes live input today; Claude, Codex and OpenCode would each need a new transport, and Grok and Cursor take none mid-turn. Live advice on pi is a later, optional step behind measurement, with read-only advisor routes.
- **An advisor that aborts or hands off a shift.** Model output would drive the runner's control flow and use up `maxHandoffs`.
- **Trusting the prompt to keep the advisor read-only.** pi and claude run with write access; an advisor that edited `**Verify:**` would decide resolution.
- **Resuming a finished CLI conversation to deliver advice.** It carries dead ends forward, and Claude reports cumulative cost on resume.

## Consequences

- Code focus costs no model call; the focus call costs at most one short call per ticket per value of its inputs (the ticket head, ADR names, skill catalog, matching settings and focus instructions), counted in the ticket budget. Skill pointers stay empty until the config lists `skillSources`.
- An advice point adds up to `advisor.budget.maxWallMin` (plus at most 2 s of reading after an abort) before the next shift, and a commit of the failed work on the ticket's branch.
- Other files in the root checkout are not restored after an advisor call; the prompt forbids writing them, and read-only routes remove the tools where backends allow it.
- In dark-factory mode the advisor and the focus call read untrusted ticket text; their output passes a quarantine filter and is never posted to GitHub.
```

## 11. CONTEXT.md entries

Under `### Work`, after **Research rollback**:

```markdown
**Focus**:
The skill groups and context pointers the runner picks for a ticket each time it takes it, before its first shift: by code and, when configured, with a focus call. Every shift of that claim is pointed at them. It never changes the route. See ADR-0008.
_Avoid_: preparation, prep, briefing, priming, warm-up

**Focus file**:
The runner-owned file `.scratch/<feature>/focus/<NN>.md` recording a ticket's focus, its approach when a focus call wrote one, and the hash of its inputs, for the operator and later claims. Only a focus call's record and, in phase 3, a classifier pick are read back from it, validated again.
_Avoid_: brief, context pack, primer, summary

**Context pointer**:
A repo path the focus names for a shift to read, with a reason of a few words, never the file's content.
_Avoid_: snippet, excerpt, attachment

**Focus call**:
One fresh-context exchange with a model, before a claim's first shift and in a throwaway worktree, that reads the ticket and the code and writes the ticket's approach, extra context pointers and skill picks; the runner validates them into the focus file. It takes no shift number. See ADR-0008.
_Avoid_: prep shift, focus session, focus run, briefing

**Approach**:
The one to five sentences a focus call writes on how to do a ticket: which files to change, how its Verify commands will prove it, what to watch for. Kept in the focus file and pointed at from every worker shift's prompt; weighed, never obeyed.
_Avoid_: plan, brief, strategy, recipe
```

Under `### Execution`, after **Review shift**:

```markdown
**Advisor**:
A second model, on its own tier, that the runner asks at an advice point for at most three advice notes for a ticket's next shift. It reads and decides nothing; the runner undoes what it changes. See ADR-0008.
_Avoid_: supervisor, watchdog, critic, reviewer, coach, copilot, orchestrator

**Advisor call**:
One fresh-context exchange with the advisor through the backend, with its own provider slot and budget. It takes no shift number and writes an `### Advice` block instead of a shift report.
_Avoid_: advisor session, advisor run, advisor review, consultation

**Advice point**:
A place between two shifts of one ticket where the runner may make an advisor call: after a failed verify gate or frozen-path hit, after a stall handoff and, when configured, after a budget handoff.
_Avoid_: checkpoint, hook, breakpoint, iteration

**Advice note**:
One note from an advisor call, with a severity of critical, concern or nit, recorded on one line under `### Advice` and pointed at from the next worker shift's prompt.
_Avoid_: advisory, finding, warning, hint; for the severity: blocker, level, priority
```

Under `### Models`, after **Preloaded skill**:

```markdown
**Skill catalog**:
The configured skill groups with each skill's name and description, read by code from the `SKILL.md` frontmatter of the skill sources.
_Avoid_: registry, skill index, manifest
```

## Corrections not taken

- **"Make mapPiEvent emit `text` before `turn`"** (offered "also, or as an alternative"): not done; the drain after an abort recovers the reply, and reordering would change every worker shift's event order for no further gain.
- **"After the call, check out the ticket branch and `git reset --hard <sha>`"**: taken with a different mechanism, `git symbolic-ref` plus `git reset --soft` before `discardAfterReview`, because `--hard` would also revert tracked setup output that `discardAfterReview` deliberately spares.
- **"Keep the full ticket file text (for OpenSpec, the whole `.shiftwork.md`)"**: taken for scratch tickets; for OpenSpec only the item's section and its `tasks.md` box are kept, because with `parallel > 1` the previous item's after-land review can append to the shared `.shiftwork.md` during the call, and writing the whole file back would erase that.
