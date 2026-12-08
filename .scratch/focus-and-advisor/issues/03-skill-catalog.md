# 03: Skill catalog, `shiftwork skills`, and the route's skill groups in shift reports

**What to build:**
- New `packages/core/src/skills.js` with `skillCatalog(config, root)`:
  - groups in config order, sources resolved against `root` (a directory means its `SKILL.md`);
  - frontmatter `name` / `description` (single-line, quoted, `>` / `|`), the directory name as fallback, descriptions cut to 300 characters;
  - `missing: true` and a warning for an unreadable file.
- `resolveSkills` (`planner.js:488-519`) also returns `groups` (the granted names) and `preloadGroups` (`tier.preload` filtered by the granted names); both declared in `Route.skills` (`index.d.ts:48`).
- `shiftReport` (`runner.js:2329`) gains an optional `extra` lines argument. On restricted routes the runner passes `- Skills: <groups>` with `(preloaded)` marks from `preloadGroups`, at every call site including the dual merge's report (`runner.js:1384`).
- New `packages/cli/src/skills-command.js` behind `shiftwork skills [--dir]`: each group, its skills and descriptions, missing paths, and the tiers that grant or preload it. With no groups it prints "no skill groups configured".
- Export and declare everything.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 01

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/skills.test.js packages/core/test/planner.test.js packages/core/test/runner.test.js packages/core/test/exports.test.js packages/cli/test/skills-command.test.js` · `npm test`

- [x] `skills.test.js` (new): a folded `description: >` and a quoted one-line description both parse; a missing path gives `missing: true` and a warning; a relative source resolves against root
- [x] `planner.test.js`: `route.skills.groups` is the tier's groups plus the ticket's `+` groups minus its `-` groups; `route.skills.preloadGroups` is the tier's preload minus a group the ticket removed
- [x] `runner.test.js` (fake backend): a restricted route's report has `- Skills: core (preloaded), design`; a dual merge on a restricted route has the line too; an unrestricted route's report has no Skills line, and raw-config reports are unchanged
- [x] `skills-command.test.js` (new, spawns `bin/shiftwork.js` like `status.test.js`): prints groups, skills, descriptions and granting tiers; prints the empty message with exit 0 when nothing is configured

### Notes

- Worked outside the runner (Claude Code, 2026-12-07), with two independent reviews per round; passed after 2 rounds.
- `skillCatalog(config, root)` and `parseSkillFrontmatter(text)` in the new `packages/core/src/skills.js`, exported from core. Descriptions are cut to 300 characters; an unreadable file is `missing: true` with a warning.
- `resolveSkills` also returns `groups` and `preloadGroups`. Shift reports on restricted routes get `- Skills: core (preloaded), design` after the Type line (`- Skills: none` when no group is granted), at all 7 report sites.
- `shiftwork skills [--dir <path>]` (`packages/cli/src/skills-command.js`). With no config file at all it prints the empty message and exits 0.
- Tests cover the report line at 4 of the 7 sites (main, STOP, dual candidates, dual merge).
