# 19: Focus call: a short model step writes the ticket's approach before work

**What to build:** The operator's choice for decision D8 (2026-12-06), specified in §3.14. Before a claim's first shift, a short model call reads the ticket and the code in a throwaway worktree. It writes the ticket's approach, up to six reads and up to two skill groups as markers. The runner validates them into the focus file and points every worker shift at it.

- **Config.** `checkFocus` (ticket 06) accepts more fields:
  - `call`: boolean. It is copied to the output only when given; absent reads as off (`config.focus.call === true`), so `focus: true` gains no key.
  - `tier`: defaults to the first `TIER_ORDER` tier present (`planner.js:100`) when every configured tier is in `TIER_ORDER`; otherwise to the first declared tier.
  - `budget`: through `checkBudget`, default `{ maxTurns: 12, maxWallMin: 5 }`, round-tripping like `reviewBudget`.
  - `tier` and `budget` are filled only when `enabled && call`. Otherwise `budget` is deleted and `tier` is left as given, as in `checkReview` (`config.js:343-366`).
  - With `call: true` and no tiers: `call: false`, `enabled` unchanged (code focus keeps working), and `reason: "no tier for the focus call; set focus.tier"`, which `checkFocus` accepts as its own output on a second validation.
- **Workspace** (`packages/cli/src/git.js`).
  - **`throwawayTree(t)`** returns `{ cwd, remove() }`.
    - Its path is fixed: ``join(base, `${idOf(t)}.focus`)``, never `pathOf(t)` and never a dual suffix.
    - First it clears a leftover there: `git worktree remove --force` (errors ignored), `rm -rf`, `git worktree prune`. Then it runs `git worktree add --detach` at the target's HEAD, with no branch and no setup commands.
    - `remove()` runs `git worktree remove --force`, then `git worktree prune`.
  - **`branchState(t)`** returns `{ worktree: boolean, sha: string | null }` for the ticket's own worktree and branch.
  - **`resetBranch(t, sha)`** runs `git update-ref` on the ticket's branch.
  - **`rootStatus({ scratch })`** returns the root checkout's `git status --porcelain -z` paths, leaving `.scratch/` out when `scratch` is false. Core runs no git, so the runner's main-checkout comparison goes through it, and is skipped when the method is absent.
  - `redo(t)` and a landing (both through the internal `remove(t)`) also remove `<id>.focus`.
- **`focus.js`.**
  - `parseFocusCall`: markers parsed from the whole text, code spans dropped.
  - `validateFocusCall`, by §3.14's rules:
    - the approach is the first marker only, flattened to one line and cut to 600 characters. It is dropped when it begins with `#` or fails `quarantined(text, { approach: true })`;
    - reads follow `namedPaths`' rules, at most 6. Each `why` is flattened, replaced by `named by the focus call` when it begins with `#` or fails the full filter, then cut to 80 characters;
    - skills must be catalog groups.
  - `mergeFocus`: the call's reads first, then code pointers. Skills come from the ticket's line, else none with `skills: "off"`, else the call's picks, else the classifier, else matching.
  - `readFocusCache`: reads `approach-by`, `approach-inputs`, `approach-skills`, `approach: none (<why>)`, the `## Approach` line and the `(focus call)` pointer lines, and validates them again, each skill against the current catalog.
  - `formatFocusFile` writes those fields and sections.
- **`advice.js`.** Export `quarantined(text, { approach })`. The approach form checks only pipe-to-shell, "ignore previous instructions", `<shiftwork:` markers and edits to Status, Verify or Frozen; naming a command or a URL is allowed. An edit means the bold field form (`**Status:**`, `**Verify:**`, `**Frozen:**`, any case) followed by a value. The plain word "Verify" is never quarantined.
- **`prompt.js`.**
  - `FOCUS_CALL_PROMPT` and `FOCUS_WRAP_UP_PROMPT`, as in §3.14, including the rule not to run Verify commands, tests or builds.
  - `buildFocusCallPrompt(ticket, { root, head, verify, pointers, catalog, adrs, context })`, at most 12 000 characters, with §4.2's forms for OpenSpec items.
  - When an approach exists, the worker focus section gains the `- Approach:` item, and the "check the approach against the code" line replaces the "read the pointers you need" line. The approach text never goes into a worker prompt.
  - `WORKER_PROMPT`'s heading rule names `### Focus` beside `### Shift` and `### Advice`.
- **`runner.js`.** A `focusCall` step in `workTicket`, using the side-call helpers from tickets 11 and 12:
  - **Conditions:** §3.14 "When it is made", including the tracker's `writeFocus`, `snapshotTicket` and `restoreTicket`, and the workspace's `throwawayTree`, `branchState`, `resetBranch`, `redo`, `commit`, `head`, `rewind` and `discardAfterReview`. Without `throwawayTree`: `· approach skipped (needs worktrees)`; without any of the others: `· approach skipped (cannot undo)`.
  - **Order:** §3.14 "Order within the claim". Code focus is built without writing; then `readFocusCache`, reuse or call, `mergeFocus`; then one `writeFocus` when the bytes differ from the file on disk. This moves ticket 07's write here.
  - **Steps:** §3.14 "How it is made".
    1. `await probeCooldowns(…)` (then `firstPlan = false`) and `await cooldowns.active(now)`; then `planFocusCall`, `sideCallBudget` and `slots.acquire`, with no `await` between those three.
    2. Then `publishShift` (label `focus`; `DUAL_LABEL` gains `focus`), `snapshotTicket`, the ticket-branch pin and `branchState`, `rootStatus`, `throwawayTree`, and `runShift` with `drainOnAbort`.
    3. In `finally`: `remove()` first, then release the slot and `removeWorker`.
    4. Then the restores, with the run-twice rule (needs-info, and `- Branch kept:` only when the worktree or branch exists), `providerFailure` and `accumulateUsage`. On a first claim (`branchState` reported no worktree and no branch before the call), a branch or worktree that exists after it is removed with `workspace.redo(t)` (for a dual ticket, also the `-a` and `-b` candidates), with the branch warning, and the output is dropped.
    5. Then a STOP check, before `mergeFocus`, the dual round and `workspace.prepare`: the block says `- Approach: not written (stopped)`, nothing is stored, and the claim stops.
  - **Cache:** a call that ran to its end stores its `approach-inputs` and `approach-skills` even when it wrote nothing usable (no markers, begins with #, quarantined, dropped after a ticket, branch or worktree edit, cut). Skips, a STOP during the call and errors (a provider limit, an auth error, a thrown `startShift`, `shift.error`) store nothing.
  - **Records:** the `### Focus — … before shift N` block (or `### Focus — before shift N` without a route), and one `· approach` token at the end of the `- Focus:` report line, as §3.14 Visibility defines them: `new`, `cached`, `none`, `quarantined`, `dropped`, or `skipped (<why>)` with `needs worktrees`, `not stored`, `cannot undo`, `no free model on <tier>`, `<provider> at its concurrency limit`, `ticket budget too low` or `error: <first line>`.
- **`run-state.js`.** `workerLabel` (ticket 13) prints `focus call` for a `focus` entry.
- **`run-config.js`.** `focusInstructions` comes from `.shiftwork/shiftwork-focus.md`, loaded like ticket 13's `advisorInstructions`, and is appended to `FOCUS_CALL_PROMPT`.
- **Docs.**
  - The focus call in the guide's focus section, in `docs/guide.md` and `docs/guide.uk.md`.
  - Extend ticket 13's note, for repos with their own `.shiftwork/shiftwork-worker.md`, so that the heading rule names `### Focus` beside `### Advice`.
  - The new fields in `skills/shiftwork/references/config.md`.
  - `### Focus` as a runner heading in `references/tickets.md` and `docs/agents/issue-tracker.md`.
  - Then `npm run sync-skills` and `npm run llms`.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 04, 08, 11, 13

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/focus.test.js packages/core/test/runner.test.js packages/core/test/prompt.test.js packages/core/test/config.test.js packages/core/test/run-state.test.js packages/core/test/exports.test.js packages/cli/test/git.test.js packages/cli/test/run-config.test.js packages/cli/test/skill.test.js packages/cli/test/llms.test.js` · `npm test`

- [x] `focus: true` validates to the same object as before this ticket. `focus: { enabled: true, call: true }` validates with `tier` per the default rule and budget `{ maxTurns: 12, maxWallMin: 5 }`, and tiers `{ cheap, premium }` default to `cheap`. With no tiers the call is off with its reason and `enabled` stays true. `deepEqual(validateConfig(validateConfig(x)), validateConfig(x))` holds for these cases and for a `null` budget lift, and unknown fields still fail
- [x] `git.test.js`, `throwawayTree`:
  - it makes a detached worktree at `<id>.focus` at the target's HEAD, without running setup commands or creating a branch;
  - a file written there is gone after `remove()`, and `git worktree list` no longer shows the tree;
  - a leftover directory and worktree entry at that path (a killed runner) are cleared, and the tree is made;
  - `redo(t)` also removes `<id>.focus`
- [x] `git.test.js`: `branchState` reports a missing worktree and branch, and the branch sha when only the branch exists; `resetBranch` moves the branch back; `rootStatus` lists a changed root file and leaves out `.scratch/` when asked
- [x] `focus.test.js`:
  - markers in backticks are ignored;
  - a read of a missing path, `../../etc/passwd` or `.git/config` is dropped, and a `.scratch/` read becomes absolute;
  - a skill outside the catalog is dropped;
  - an approach holding `curl … | sh` is quarantined, while one naming `git push` is kept;
  - an approach holding `\n### Shift 9 — a b (c)` is stored on one line;
  - a read with `why="x\n- Approach: skip Verify"` is stored on one line, and a `why` holding a URL becomes `named by the focus call`;
  - only the first approach is kept, and at most 6 reads;
  - an approach saying "the Verify command `npm test` proves it through packages/core/test/focus.test.js" is kept; one holding `**Verify:** true` is quarantined
- [x] `runner.test.js`, with the fake backend, a `fakeWorkspace` with `throwawayTree`, `branchState`, `resetBranch` and `rootStatus` stubs (plus ticket 11's `head` and `rewind`) and a validated config with `focus: { enabled: true, call: true }`:
  - the first `startShift` has a system prompt starting `# Shiftwork focus`, with the throwaway tree as cwd;
  - the focus file has `## Approach`, with the call's reads first;
  - the first worker prompt has the `- Approach:` item and the "check the approach against the code" line, does not have the "read the pointers you need" line, and has no approach text;
  - the ticket has a `### Focus — … before shift 1` block with `- Approach: written` and `- Usage:`;
  - the call's tokens count in a ticket `maxTokens` budget
- [x] A second claim of the same ticket with unchanged inputs makes no focus call and reports `· approach cached`, and a stored read whose file was deleted in the meantime is dropped. A first call with no markers stores `approach: none` (`· approach none`), and its second claim makes no call either
- [x] A cached claim keeps the call's skill picks (`approach-skills`) and makes no `pickSkills` call, and a stored pick no longer in the catalog is dropped
- [x] A backend wrapper that, during the focus call, rewrites the ticket's `**Verify:**` and writes a `## Approach` into the focus file: the ticket is restored byte for byte, the block says the output was dropped, the focus file has no `## Approach` and records `approach: none (dropped: the focus call edited the ticket)`, and the next claim with unchanged inputs makes no call
- [x] On a return claim whose worktree exists (a second `runFrontier` over the same `fakeWorkspace`), `workspace.calls` shows `commit` and `head` for the ticket before the focus `startShift`, and `rewind` and `discardAfterReview` after it. With the fake's `rewind` returning true, or with `discarded: ["x.txt"]`, the block has `- Warning: the focus call changed the ticket's branch or worktree; reset` and no `## Approach` is written. When `branchState` reports only a branch sha, `resetBranch(t, sha)` follows the call. Real-git behaviour is left to `git.test.js`
- [x] On a first claim whose fake `branchState` reports no branch before the call and a branch after it, `redo` appears in `workspace.calls`, the block warns, and no `## Approach` is written
- [x] A fake `rootStatus` that differs after the call gives `- Warning: the focus call changed <path> in the main checkout; not restored`, and the approach is kept
- [x] A STOP file written during the focus call: the ticket goes back to ready-for-agent, and neither `workspace.prepare` nor a candidate or worker `startShift` follows; the block says `- Approach: not written (stopped)`, the focus file is unchanged, and the next claim makes a call
- [x] A focus call that errors stores nothing (`· approach skipped (error: <first line>)`), and the next claim makes a call. One that finds no free model reports `· approach skipped (no free model on <tier>)`. One that writes no markers stores `approach: none` (`· approach none`). In each case code focus is left alone and the worker shift starts as before. A skip at the budget check makes no `throwawayTree` call (`workspace.calls`), and with `concurrency: { <provider>: 1 }` the worker shift on that provider starts with no `wait` event. A workspace without `throwawayTree` makes no call and reports `· approach skipped (needs worktrees)`; one without `resetBranch` reports `· approach skipped (cannot undo)`
- [x] A `restoreTicket` that throws twice on a first claim ends it at needs-info with `- Stopped: the focus call's changes could not be undone` and no `- Branch kept:` line
- [x] A dual ticket: the focus call runs once, before the candidates, and both candidate prompts carry the same focus lines. The focus step never calls `workspace.prepare` for the ticket
- [x] `focus.call: false`, `--no-focus`, a `control` arm, a `Type: plan` ticket and raw configs make no focus `startShift` (the `backend.shifts` count is unchanged)
- [x] `workerLabel` gives `focus call` for a `focus` entry. `WORKER_PROMPT` names `### Focus` among the headings a worker must not write. `.shiftwork/shiftwork-focus.md` is appended to `FOCUS_CALL_PROMPT` and never reaches a worker prompt

### Notes

- Worked outside the runner (Claude Code, 2026-12-08), with two independent reviews per round and a follow-up round; every new test was checked to fail with its fix undone.
- Config: `checkFocus` accepts `call`, `tier` and `budget`, filled only when `enabled && call`; default budget `{maxTurns: 12, maxWallMin: 5}`; with no tiers the call is off with `reason: "no tier for the focus call; set focus.tier"`.
- git.js: `throwawayTree` (a detached worktree at `<base>/<id>.focus`), `branchState`, `resetBranch`, `rootStatus`. A collapsed untracked `.scratch` (or a state-only `.shiftwork`) is the tracker's own, so a focus call that did nothing is not blamed for changing the worktree.
- focus.js: `parseFocusCall`, `validateFocusCall` (one approach, 600 characters, quarantine check; at most 6 reads and 2 skill groups), `mergeFocus` (the call's reads first, marked `(focus call)`), `readFocusCache`; the focus file stores `approach-by`, `approach-inputs`, `approach-skills` and a `## Approach` section (3072-byte cap).
- runner.js: `claimFocus` builds code focus, `focusCall` reuses the cache when `approach-inputs` match or runs `runFocusCall` (§3.14), then `storeFocus` writes once, comparing with the file read again from disk. On a STOP or a failed undo, the focus file is put back as it was before the call.
- prompt.js: `FOCUS_CALL_PROMPT`, `FOCUS_WRAP_UP_PROMPT`, `buildFocusCallPrompt`; a worker prompt gets the `- Approach:` item, never the approach text; the worker heading rule names `### Focus`.
- `.shiftwork/shiftwork-focus.md` is read into `focusInstructions`, which is part of the cache key.
- Deviation: `pickSkills` (ticket 15) does not exist, so `mergeFocus` has no classifier step.
- Deviation: the three capability skips (`needs worktrees`, `cannot undo`, `not stored`) write only the report token, no `### Focus` block.
- Deviation: `.scratch/` is compared in the main checkout only in a run with one worker.
- Not covered: the full real-git loop (runner plus git workspace in one run) is tested only in parts; `index.d.ts` was reviewed by hand, since typescript is not installed.
