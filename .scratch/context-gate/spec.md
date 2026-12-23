# Spec: context gate — rules assembled per ticket

**Status:** implemented 2026-12-23 (commit b778a97), written up after the fact; no tickets

Source: operator requests, 2026-12-22 and 2026-12-23. First a design note on a "two-file" scheme for dynamic skills (a static `SKILL.md` that tells the agent to run a command, and a source the command assembles the rules from) with "Давай це пропрацюємо"; then "з чим його краще повязати з моїх проектів shiftwork, keylang"; then "Додай context-gate в shiftwork". In short: a skill's rules should be picked for the task and the files at hand, and Shiftwork should do the picking for its shifts.

Vocabulary: `CONTEXT.md` (the term **Context gate**). How to use it: `docs/guide.md`, "Rules assembled per ticket: the context gate". This spec was written after the code, from the session that built it: there is no `design.md` and no ticket.

## Problem Statement

- **A preloaded skill is the same text for every ticket.** A tier's `preload` pastes the whole `SKILL.md` into every shift's starting context (`loadPreload` in each backend). A billing skill then gives the Stripe rules and the checkout-form rules to a ticket that touches neither, and its bug-fix rules to a ticket that adds a feature.
- **A loader skill costs the shift a step it can skip or get wrong.** The other way to keep a skill small is a loader: a `SKILL.md` with no rules that says "find the files you will change, then run `node gate.mjs render <skill> --task … --files …`". The agent must notice the skill, pick the files and run the command before its first edit. A weak or hurried model edits first.
- **The agent does not know what the runner knows.** The ticket's routed type (`bug`, `docs`), its tier, the attempt number and the files the branch already changed are the runner's facts. A rule such as "for a bug, write the failing test first" can only be selected by them.

## Solution

One config block, off until the config turns it on:

```json
"contextGate": { "enabled": true, "skills": ["billing"] }
```

- **Where it applies.** A skill source named in `contextGate.skills` that the shift's tier **preloads**. A source the tier only grants is untouched: the shift sees the loader in its skill list and runs the command itself, as before.
- **When.** Before every worker shift, and before each dual candidate's shift. Never for a review shift, an advisor call or a focus call.
- **What the runner asks.** In the ticket's worktree, without a shell:

  ```
  <command> render <skill> --json --task <ticket text> --files <a,b> --set type=bug --set tier=quick …
  ```

  - `--task`: the ticket's title and its text above Comments, without the lines the runner reads for itself (`Status`, `Type`, `Model`, `Skills`, `Budget`, `Verify`, `Frozen`, `Focus`, `Advisor`, `Dual`, `Blocked by`); at most 4000 characters.
  - `--files`, at most 40, each once: the files the ticket's branch has changed so far, then the paths the ticket names, then the focus pointers that are code (`named`, `symbol`, `call`) when focus is on for the ticket. Absolute paths and paths under `.scratch/` are left out.
  - `--set`: `runner=shiftwork`, `type`, `tier`, `backend`, `provider`, `model`, `attempt`, `feature`, and `dual` for a dual candidate.
- **What comes back.** One JSON object: `{ "text": "<the rules>", "included": ["money"], "skipped": [{ "id": "stripe" }] }`, or `{ "error": "…", "text": "<the whole rule set>" }` when the command fell back to everything.
- **What the shift gets.** The runner writes the text to a file of its own outside the repo, under a heading that names the files it was assembled for and the parts left out, and ends it with the command for files outside that list (with the same `--set` facts). That file takes the loader's place in `route.skills.preload`, so every backend pastes it as it pasted the loader. The granted skill list does not change.
- **What the operator sees.** One line in the shift report, after `- Skills:`: `- Context gate: billing: money, idempotency, bugfix (1 file, 1679 chars)`.
- **Failure.** It fails open, per skill. A missing command, a non-zero exit, a timeout, output that is not the JSON object, no rules, or more than `maxChars` leaves the loader preloaded, and the line says why: `- Context gate: billing: failed (<reason>), loader preloaded`. No shift is stopped by it.

The command itself is not part of Shiftwork. Any program that answers that command line with that JSON is a context gate; the repo that turns the block on commits its own.

## User Stories

1. As an operator, I want a shift to start with only the rules its ticket needs, so that a small model's context is not spent on rules about other files.
2. As an operator, I want the runner to assemble those rules itself, so that a shift cannot skip the step or pick the wrong files.
3. As an operator, I want rules that depend on what the runner knows (a bug ticket, a second attempt, the quick tier), so that "write the failing test first" reaches bug tickets only.
4. As an operator, I want the shift report to say which parts a shift got, so that I can tell a missing rule from an ignored one.
5. As an operator, I want a broken or slow command to cost nothing but that one render, so that turning the block on cannot stop the frontier.
6. As an operator, I want the block off until I turn it on, so that upgrading changes no prompt.
7. As a shift whose work reaches files nobody foresaw, I want the command that gets the rules for them, with the same facts, so that my own render selects the same parts.

## Implementation Decisions

- **The block is `contextGate`, never `gate`.** In this repo's vocabulary the gate is the verify gate (ADR-0003). `CONTEXT.md` lists "gate", "dynamic skill" and "rules engine" as words to avoid for it.
- **Only preloaded sources are rendered.** `preload` already means "in the starting context without the agent asking". Rendering a granted-only skill would put text into shifts whose tier never asked for it.
- **The loader's path is swapped inside the route, and no backend changed.** All six backends read `route.skills.preload` through their own `loadPreload`; a file with the rules where the loader was needs nothing from them. The rendered file lives in `<os tmp>/shiftwork-context-gate/<hash of the repo root>/<feature>-<NN>[-<dual>]-<source>.md`, outside the worktree so it can never be committed, and is rewritten before each shift.
- **Core builds, the CLI spawns (ADR-0004).**
  - `packages/core/src/context-gate.js` is pure but for writing the rendered file: `contextGateSources`, `contextGateRequest`, `formatContextGate`, `contextGateLines`, `applyContextGate`.
  - The render function is injected into `runFrontier` as `contextGate`, like `verify`.
  - `packages/cli/src/context-gate.js` (`renderContextGate`) runs the command: no shell, its own process group, registered with `signal-stop.js` so a stop kills it, `GATE_NO_LOG=1` in its environment, killed at `timeoutSec`.
- **Fails open, always.** The rules are an input to a shift, never a runner decision, as with focus and the advisor (ADR-0008). Only the verify gate decides resolution.
- **Reasons are redacted.** A failed render's reason goes through `failureReason(error, root)` and is cut to 160 characters, since report lines can reach GitHub.
- **The task is the ticket without the runner's own lines.** `**Verify:** npm test` must not read as a ticket about tests, and a file a `Verify` or `Frozen` line names is not what the work is about, so the named paths are read from the same stripped text. `**What to build:**` stays: it is the ticket's content.
- **The branch's changed files come first.** A retry or a handoff knows more than the first shift did, so its render asks about more files.
- **Facts are plain words in the shift's own command.** The command at the end of the rendered text repeats the facts as `--set key=value`; a key or value that is not a plain word (`[\w./:@+-]`) is left out of a line meant for a shell.
- **Config:** `enabled` (default `false`), `skills` (keys of `skillSources`, at least one while enabled), `command` (an array, or a string split on spaces; default `["node", "gate.mjs"]`), `timeoutSec` (20), `maxChars` (20000). Unknown fields are errors. A raw, unvalidated config gets the same defaults in `applyContextGate`.
- **Tests:** the block is off in every existing test config, so the positional fake-backend scripts keep their indexes.

## What was checked

- Unit tests for the core module and the config block, runner tests (a render per shift, a failed render, the block off), CLI tests that spawn a real command, and an end-to-end `shiftwork run` with a scripted pi provider and a stand-in command. The whole suite passed at the commit: 1461 tests, 0 failures, 11 skipped.
- One live shift, 2026-12-23: `shiftwork run --once` on a throwaway repo with a real context gate, a bug ticket about one file, `codex:gpt-6.3-astra`, in a real worktree. The prompt Codex received held the assembled rules (three parts of five) where the loader would have been; the ticket resolved and landed; the agent's summary named the payments the bug could have touched, which only the `type=bug` part asks for.
- That run found one defect, fixed before the commit: the command at the end of the rules carried no facts, so the agent's own render (it ran one for the new test file) lost the bug-fix part.

## Out of Scope

- **The command itself.** The compiler used in the live run (`gate.mjs`, a chain-builder source format, `render`/`explain`/`test`/`build`) is a prototype outside this repo, with no repository or package of its own yet.
- **Review shifts, advisor calls and focus calls.** They get no render.
- **Granted-only skills.** The agent runs the loader itself.
- **A native-rules target.** The runner's render includes every selected part inline; it passes no `--harness`, so nothing is left to a harness's own path rules.
- **An MCP transport** for the command.

## Further Notes

- **Not done, and nobody decided against it:**
  - `shiftwork skills` and `run --dry-run` do not show which sources are context-gate skills or what a ticket would get.
  - The rendered files in the OS temp directory are never removed.
  - No ADR. The decisions above that would belong in one: the name, preloaded sources only, fail open, the route swap.
  - The live run was one ticket on one backend. Nothing measures whether a shift does better with assembled rules than with the whole skill; `reflect --ab` knows nothing of the block.
- **Seen in the live run, not acted on:** the agent also ran the command for the ticket file. The rendered text now says the ticket and other files under `.scratch/` need no rules; no shift has run since to show whether that is enough.
- **Precedents it follows:** `verify` as an injected dependency; focus and the advisor as inputs that fail open (ADR-0008); the `- Skills:` report line (focus-and-advisor ticket 03).
