# 10: Workspace: diff text, symbol search, HEAD pin and rewind

**What to build:** In `createGitWorkspace` (`packages/cli/src/git.js`), beside `changedFiles` / `diff` (`:410-430`):
- `diffText(t, { maxChars = 8000 })`: `git diff --stat` and then the patch of `<target>...HEAD`, followed by uncommitted changes (`git diff HEAD`), with the tracker and setup output excluded as in `diffStat` (`:432-437`), truncated with a marker line.
- `grepFiles(words, { max = 3 })`: `git grep -l -w -F` in `root`, excluding `.scratch/`, with a 5-second timeout and non-test files first.
- `head(t)`: the worktree's `HEAD` sha.
- `rewind(t, sha)`: when HEAD is not on `shiftwork/<id>` or not at `sha`, `git symbolic-ref HEAD refs/heads/<branch>` then `git reset -q --soft <sha>`; returns whether anything moved. It never touches the working tree, so `discardAfterReview` (`:194-204`) then does the cleaning and keeps sparing setup output.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** None (can start immediately)

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/cli/test/git.test.js` · `npm test`

- [x] In a temporary repo with a committed branch change and an uncommitted edit, `diffText` contains both hunks and no `.scratch/` path
- [x] A diff larger than `maxChars` is cut to at most `maxChars` characters and ends with a truncation line
- [x] `grepFiles(["runShift"])` returns the defining file before its test file, skips `.scratch/`, and returns `[]` for an unknown word
- [x] After `commit` and `head`, a further commit in the worktree is undone: `rewind` returns true, `git log` ends at the pin, and after `discardAfterReview` the tree equals the pinned commit
- [x] After `git checkout -b other` and a commit there, `rewind` puts HEAD back on the ticket branch at the pin
- [x] A tracked file changed by a setup command survives `rewind` plus `discardAfterReview`; `rewind` with nothing moved returns false

### Notes

- Worked outside the runner (Claude Code, 2026-12-07), with two independent reviews per round; passed after follow-up rounds.
- New workspace methods: `diffText` (committed stat and patch, then the uncommitted stat and patch, tracker copy and setup output left out, unquoted paths, cut at `maxChars`), `grepFiles` (one flat list of at most `max` paths, non-test files first, 5 s timeout), `head`, `rewind`.
- `rewind` aborts a stopped rebase or autostash merge, quits other half-done operations, then moves the branch back with `update-ref` + `symbolic-ref`. It returns true when HEAD was off the branch or the pin before or after the aborts. Setup's created files are taken out of the index before an abort, so the abort cannot delete them.
- `discardAfterReview` keeps sparing setup output after a rewind.
- Open nits: no test covers the 5 s `grepFiles` timeout; ticket 08 calls `grepFiles` once per identifier, since it returns one flat list.
