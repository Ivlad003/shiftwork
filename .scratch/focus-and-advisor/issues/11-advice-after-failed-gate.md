# 11: Advice point after a failed verify gate

**What to build:** In `workTicket`, after a failed attempt or frozen-path hit (after the STOP check at `runner.js:1254-1257`), run `adviseNext` when §4.1 allows it:
1. The §4.1 conditions and the reservation (ticket count seeded with `adviceCalls(initialText)`; a pass counter object created in `runFrontier` and passed through `workOne`).
2. `planAdvisor`, modelled on `planReview` (`:1593-1605`), with the last worker model blocked first.
3. Provider slot; `publishShift` with label `advice`; `DUAL_LABEL` (`:63`) gains `advice`.
4. `workspace.commit`, `workspace.head` (the pin), `tracker.snapshotTicket`.
5. `runShift` with `ADVISOR_PROMPT`, `root`, the worktree as cwd, `softLimitSteer` and `stopSteer` set to the wrap-up text, `drainOnAbort: true`, `maxHandoffs: 0`, and log entries `{ attempt: "advice", dual: "advice" }`.
6. Undo: `tracker.restoreTicket` (notes dropped if it changed), `workspace.rewind`, `workspace.discardAfterReview`; on a throw, once more, then the needs-info stop of §4.11.
7. `providerFailure`, `accumulateUsage`, then the `### Advice` block with its `- Arm:` line.

Also:
- The advisor prompt carries the ticket head, the reason (§4.2), the failing tail, `result.tools` and `workspace.diffText` when present.
- For arm `on`, `pendingAdvice` puts the `- Advice:` line in worker prompts until a shift with `turns > 0` passes the auth and limit paths (`:963`); such shifts' reports get `- Advice: shown · …`.
- `WORKER_PROMPT` (`prompt.js:29`) forbids `### Advice` headings beside `### Shift`.
- `index.d.ts`: `RunStateWorker.attempt` / `shift` become `number | string`.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 09, 10, 18

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/runner.test.js packages/core/test/prompt.test.js packages/core/test/exports.test.js` · `npm test`

- [x] Fake backend, `fakeWorkspace`, `advisor: true`, a failing first shift: the second `startShift` has a system prompt starting `# Shiftwork advisor`, the worktree as cwd and the advisor tier's model; `workspace.calls` shows `commit` and `head` before it and `rewind` and `discardAfterReview` after it
- [x] The ticket gets one `### Advice — … after shift 1 (verifyFailed)` block with `- Arm: on` and the kept notes; the third `startShift` prompt has `- Advice:` and its report `- Advice: shown`; a fourth shift's prompt does not
- [x] The first shift after the advice ends with a 429 (provider-limit path): the next worker prompt still has `- Advice:`
- [x] The advisor prompt contains the ticket head, the failing gate's output tail and at most 20 tool lines from the first shift; after a frozen-path hit it names the frozen files instead
- [x] A backend wrapper that rewrites the ticket's `**Verify:**` to `true` during the advisor call: before the next shift the ticket file is byte-identical to before the call, the block says `- Warning: the advisor edited the ticket; reverted` with no note lines, and the next gate runs the original commands
- [x] A `restoreTicket` that throws twice ends the claim at needs-info with `- Stopped: advisor changes could not be undone`, and no further worker shift starts
- [x] With a raw config, a passing gate, no workspace, a workspace without `rewind` (block says `- Not run: cannot undo the advisor's changes here`), a `Type: plan` ticket or `**Advisor:** off`, no advisor `startShift` happens (`backend.shifts` count)
- [x] With `sample: 0` the block says `- Arm: control · not called` and no advisor `startShift` happens; with `shadow: true` it says `- Arm: shadow` and `- Kept: …` with no note lines, and the next prompt has no `- Advice:` line
- [x] An advisor step that errors appends `- Not run: <error>`, and the next worker shift starts as before; while the advisor runs, run state holds both the worker entry and an `advice` entry
- [x] `WORKER_PROMPT` names `### Advice` among the headings a worker must not write

### Notes

- Worked outside the runner (Claude Code, 2026-12-08), with two independent reviews per round and later follow-up rounds; every new test was checked to fail with its fix undone.
- After a failed gate or a frozen-path hit (trigger `verifyFailed`), `workTicket` calls `adviseNext`. The checks of design §4.1 run before any await; an `on` or `shadow` call is reserved in `maxCalls` and `maxCallsPerRun` in the same synchronous stretch and given back when the call never reaches `startShift`. The next route is planned only after those checks, so with the advisor off a failed attempt does no extra work.
- `runAdvisorCall`: route from `planAdvisor` (auth-blocked models and the last worker model blocked; after a pi in-place swap, the swap's target), provider slot, commit, pin, ticket snapshot, `runShift` with `ADVISOR_PROMPT`, the wrap-up text for the soft limit and STOP, `drainOnAbort`, no handoffs. Ticket, spec and focus paths are absolute, so `run --dir <relative>` works.
- Undo: restore the ticket, rewind, discard; each step runs once more on an error, then the claim ends at needs-info with `- Branch kept:` and `- Stopped:`. A restore that needed a retry counts as a possible edit, so its notes are dropped.
- Design over ticket wording: an advisor call that errors writes `- Not run: <error>`; that block does not count toward `maxCalls` on later claims, but its usage counts in the ticket budget. When the advisor edited the ticket, the block shows `- Notes: none` and `- Dropped: N for the ticket edit`.
- The failure reason in reports goes through the new core `failureReason` (repo paths made relative, the home directory as `~`, also with a trailing slash in `$HOME`); the dry run uses the same helper.
- Also here: the review shift now gets `REVIEW_WRAP_UP_PROMPT` on a STOP, not `STOP_STEER` (design §4.6; ticket 18 left it open).
- Known limit: an advisor call can overrun the ticket's wall-clock budget by up to the 2 s drain.
