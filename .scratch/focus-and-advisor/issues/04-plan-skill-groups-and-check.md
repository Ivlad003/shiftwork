# 04: Skill groups for plan shifts, and `tickets check` validates Skills lines

**What to build:**
- `buildShiftPrompt` (`prompt.js:92`) takes `catalog`. On `Type: plan` tickets only, when groups are configured, it adds:
  - `- Skill groups for **Skills:** lines: …`: names with one-line descriptions, at most 1500 characters, then "… run `shiftwork skills` for the rest";
  - one sentence: a `+group` limits a pi shift to the tier's groups plus that group.
- The runner passes the catalog at `runner.js:798`.
- `checkFeatureTickets` (`tickets-check.js:68`) takes optional `skillGroups` and reports:
  - `<f>/<NN>: unknown skill group "<g>"`;
  - `<f>/<NN>: separate Skills tokens with spaces, not commas`.
- `tickets check` loads the config to pass them (`bin/shiftwork.js:282-288`), skipping this validation when the config fails to load.
- The plan checklist (`github-import.js:211`) names `shiftwork skills`.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 03

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/prompt.test.js packages/core/test/runner.test.js packages/cli/test/tickets-check.test.js packages/cli/test/github-import.test.js` · `npm test`

- [x] `prompt.test.js`: a plan prompt lists every group and keeps the catalog part at or under 1500 characters with 40 groups; a code prompt never has the line
- [x] `runner.test.js`: a `Type: plan` ticket with `skillGroups` / `skillSources` configured starts a shift whose prompt names the groups
- [x] `tickets-check.test.js`: `**Skills:** +nosuch` fails with the unknown-group problem; `+core, -git` fails with the comma problem; known groups pass; without `skillGroups` nothing is validated
- [x] `github-import.test.js`: the plan ticket's checklist mentions `shiftwork skills`

### Notes

- Worked outside the runner (Claude Code, 2026-12-07), with two independent reviews; passed after 1 round.
- Plan prompts get the skill-group catalog (`catalogLines` in `skills.js`, at most 1500 characters, cut in order: descriptions, skill-name lists, last groups) when `skillGroups` is set. Code, research and untyped prompts never get it.
- `shiftwork tickets check` loads the config and reports unknown skill groups and comma-separated Skills tokens; a ticket with either does not count toward `--min`. If the config does not load, the Skills check is skipped.
- The GitHub-import plan checklist says when to write a `**Skills:**` line.
- `catalogLines` is exported from `skills.js` only (not from `index.js`), for ticket 19's focus-call prompt.
