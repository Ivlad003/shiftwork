# 07: Focus in the runner: focus file, prompt section, report line

**What to build:** In `workTicket`, right after `classifyUntyped` (`runner.js:694`), when `focusArm` is not `off`:
1. Read the head with `tracker.ticketHead` (falling back to the file's head); build the catalog, ADR list, resolved blockers and focus.
2. `writeFocus` when the bytes differ from the file on disk (always compared with the file on disk, never with the runner's own earlier write). Ticket 19 later moves this write after the focus call.
3. On any error, set the report line to `failed (<reason>)` and continue.

Then:
- For arm `on` with a non-empty focus, `buildShiftPrompt` gets `focusLines(focus, route, { root })`: at `runner.js:798`, and through the `runDualShifts` context (`:706`) at `:1505`. The "read the pointers you need" line (§3.5) is added for tickets that are not plan or research tickets.
- Every worker and candidate report gets `- Focus: <arm> · <n> pointers · skills <g…|none> · <path>`.
- New `packages/cli/src/run-config.js` `runConfig(loaded, values, { root })`, used by `run` in place of the inline object at `bin/shiftwork.js:426-436`; `--no-focus` sets `focus: false`.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 06

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/runner.test.js packages/core/test/prompt.test.js packages/cli/test/run-config.test.js` · `npm test`

- [x] Validated config with `focus: true` and a fake backend: `.scratch/<f>/focus/<NN>.md` exists, the first prompt has the `- Focus` section with its pointers and the "read the pointers you need" line, and the report has `- Focus: on · N pointers`
- [x] With a `fakeWorkspace` (cwd is not root), a ticket blocked by a resolved 02 gets `- Built on: <root>/.scratch/<f>/issues/02-….md`, the absolute root path
- [x] Raw configs (`runner.test.js:13`) and `**Focus:** off` give prompts byte-identical to `buildShiftPrompt` without focus, and no `- Focus:` line
- [x] `shadow` (and `sample: 0`, reported as `control`) writes the file, adds nothing to the prompt, and reports the arm
- [x] A tracker whose `writeFocus` throws gives `- Focus: failed (…)`, and the ticket resolves as it would without focus
- [x] A dual ticket's two candidate prompts carry the same focus lines, and the focus step never calls `workspace.prepare`
- [x] `run-config.test.js` (new): `runConfig` with `--no-focus` over a loaded config with `focus: true` gives `focus.enabled === false`, and validating that result again gives the same object

### Notes

- Worked outside the runner (Claude Code, 2026-12-07/08), with two independent reviews per round; passed after 3 rounds (one test-quality item went to ticket 08's follow-up).
- `claimFocus` in `runner.js` runs on every claim, before the dual round and `workspace.prepare`: arm from `focusArm` with the ticket's type, else Jev's, else the default; head from `tracker.ticketHead`; catalog, `readAdrs`, resolved blockers; `buildFocus`; `writeFocus` only when the bytes on disk differ. Any error gives `failed (<first line>)` and the claim goes on without focus.
- Arm `on` passes `focusLines` (filtered by each shift's route, and each dual candidate's) and the focus-file path into `buildShiftPrompt`. The prompt section is capped at 1200 characters, header and indent included; with no lines the prompt is byte-identical to before.
- `- Focus: <arm> · <n> pointers · skills <groups|none> · <path>` on the five worker report sites and dual-candidate reports (not the merge report). No line for an `off` arm (the checklist; §3.11 also lists `off (type docs)`).
- `run --no-focus` via the new `packages/cli/src/run-config.js` (`runConfig`), which now holds `run`'s config overrides.
