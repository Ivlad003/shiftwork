# 08: Focus: symbol pointers through git grep, dry-run column, docs

**What to build:**
- The runner passes up to five backticked identifiers from the head to `workspace.grepFiles` (from ticket 10) when present. `buildFocus` adds `- Read: <file> — defines or uses \`x\``.
- `dry-run.js`:
  - `collectDryRunLines` (`:79-90`) passes `root` and its listed tickets into `dryRunFrontier` (`:8-23`);
  - `formatDryRunLine(ticket, route, columns)` takes `{ review, dual, focus, advisor }`; a string or `undefined` third argument keeps today's meaning;
  - a `focus=<arm> · N pointers · skills …` column from the same builder, without symbols and writing nothing.
- Docs:
  - focus sections in `docs/guide.md` (next to "Skills per tier", `:188`) and `docs/guide.uk.md`;
  - the config keys in `skills/shiftwork/references/config.md`;
  - the `**Focus:**` line (bold form) in `references/tickets.md` and `docs/agents/issue-tracker.md`;
  - then `npm run sync-skills` and `npm run llms`.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 07, 10

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/runner.test.js packages/cli/test/init-dry-run.test.js packages/cli/test/skill.test.js packages/cli/test/llms.test.js` · `npm test`

- [x] `runner.test.js`: a ticket naming `` `runShift` ``, with a fake workspace whose `grepFiles` returns `src/runner.js`, gets a `- Read: src/runner.js` pointer; a workspace without `grepFiles` gets none and no error
- [x] `init-dry-run.test.js`: with focus on, the dry-run line shows `focus=on · … pointers`, and the ticket file and the `focus/` directory are unchanged
- [x] Existing dry-run tests that call `formatDryRunLine` with two strings pass unchanged
- [x] `skill.test.js` and `llms.test.js` pass after the docs edits

### Notes

- Worked outside the runner (Claude Code, 2026-12-08), with two independent reviews per round; passed after 3 rounds.
- `symbolWords(head)` takes up to five code-like backticked identifiers (an inner capital, `_` or `$`; at least 3 characters). The runner calls `workspace.grepFiles([word])` once per identifier, in parallel, so each pointer can name its identifier; this departs from §3.8's single `git grep`. A workspace without `grepFiles`, or one that throws, gives no symbol pointers.
- `focusSummary(focus, label)` builds the summary text for both the report line and the dry-run column.
- Dry run: `focus=` column (`<arm> · N pointers · skills …`, `nothing found`, `off (<why>)`, `failed (<reason>)`), nothing when focus is off in the config or under `--no-focus`. It writes nothing and greps nothing, so its pointer count can be lower than a run's. `formatDryRunLine` takes an object `{ review, dual, focus, advisor }`; the old string form still works.
- Docs: a Focus section in `docs/guide.md` and `docs/guide.uk.md`, the `focus` keys in `references/config.md`, the `**Focus:**` line in `references/tickets.md` and `docs/agents/issue-tracker.md`; skills synced and llms regenerated.
