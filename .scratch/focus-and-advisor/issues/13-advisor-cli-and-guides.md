# 13: Advisor in the CLI and the guides

**What to build:**
- `shiftwork run --no-advisor` through `runConfig` (`advisor: false`).
- `.shiftwork/shiftwork-advisor.md` read into `config.advisorInstructions` in `runConfig` and appended to `ADVISOR_PROMPT`.
- `advisorStartLine` beside `reviewStartLine` (`bin/shiftwork.js:366-379`, printed at `:445`).
- An `advisor=` dry-run column (`advisor=no` when filtered out).
- `workerLabel` in core, used by `agentRow` (`dashboard.js:794-807`), `shiftwork status` (`bin/shiftwork.js:229-240`) and the pi widget (`packages/pi/src/index.ts:224-236`).
- Help text.
- Docs:
  - "Advisor" after "Reviews" (`docs/guide.md:410`) and in `docs/guide.uk.md`, with the note about the `### Advice` rule for repos with their own worker prompt;
  - `references/config.md`;
  - the `**Advisor:**` line (bold form) and the `### Advice` heading in `references/tickets.md` and `docs/agents/issue-tracker.md`;
  - then `npm run sync-skills` and `npm run llms`.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 08, 12

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/cli/test/init-dry-run.test.js packages/cli/test/run-config.test.js packages/core/test/runner.test.js packages/core/test/run-state.test.js packages/cli/test/skill.test.js packages/cli/test/llms.test.js` · `npm test`

- [x] `run --no-advisor --dry-run` prints `shiftwork: advisor off (--no-advisor)`; with the advisor on, the start line names the tier and the triggers; with no tiers it prints `advisor off: no tier to advise on`
- [x] `run-config.test.js`: `--no-advisor` over a loaded config with `advisor: true` gives `advisor.enabled === false`, unchanged by a second validation; `run` hands that one object to both `runFrontier` and `darkFactoryRun`
- [x] The dry-run line shows `advisor=premium after verifyFailed,stallTurns`, and `advisor=no` for a ticket the `types` filter leaves out
- [x] `config.advisorInstructions` appears after `ADVISOR_PROMPT` in the advisor's system prompt and never in a worker's
- [x] `workerLabel` gives `advisor call` for an `advice` entry and `shift 2 · attempt 1` for a worker entry
- [x] `skill.test.js` and `llms.test.js` pass after the docs edits

### Notes

- Worked outside the runner (Claude Code, 2026-12-08), with two independent reviews per round; passed after 2 rounds.
- `run --no-advisor`; `runConfig` reads `.shiftwork/shiftwork-advisor.md` into `config.advisorInstructions`, which reach only the advisor's system prompt. `startRun` (in `run-config.js`) hands one config object to `runFrontier` or `darkFactoryRun`.
- Start line: `shiftwork: advisor · <tier> tier after <points> · at most <n> per ticket` (plus filters, shadow, sample), or `advisor off (--no-advisor)`, `advisor off: needs worktrees`, `advisor off: <reason>`.
- Dry run: `advisor=<tier> after <points>` with the arm when it is not plain `on`, `advisor=no` for a filtered ticket, no column when the advisor is off for the run or worktrees are off.
- `workerLabel` in core (`advisor call` for an advice entry), used by the TUI, `shiftwork status` and the pi widget. pi-shiftwork must ship with the next shiftwork-core.
- Docs: an Advisor section in both guides, the `advisor` key in `references/config.md`, `**Advisor:**` and `### Advice` in `references/tickets.md` and `docs/agents/issue-tracker.md`.
