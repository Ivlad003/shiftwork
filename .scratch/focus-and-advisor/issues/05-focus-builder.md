# 05: Focus builder: context pointers and skill matches by code

**What to build:** New pure module `packages/core/src/focus.js`:
- `normalizeHead` (drops the Status line, unticks checkboxes);
- `ticketTerms`;
- `matchSkills(terms, catalog, { max, ticketSkills })` (IDF overlap and threshold as in §3.3);
- `namedPaths(head, root)` (drops `:line`, keeps only existing paths inside root and outside `.git`);
- `rankDocs(terms, adrs)`;
- `buildFocus({ head, root, catalog, adrs, blockers, symbolFiles, config })` → `{ skills, pointers, dropped, inputs }`, with §3.4's order, `maxPointers`, lines at or under 160 characters, and every `.scratch/` pointer as an absolute root path;
- `focusLines(focus, route, { root })` (drops ungranted groups on restricted routes; marks `route.skills.preloadGroups`);
- `formatFocusFile`;
- `inSample(key, fraction)`.

No runner change. Tests use a temporary root with a fixture `docs/adr/` directory, never this repo's live ADRs: their number changes (ticket 01 adds ADR-0008) and with it the more-than-half term filter.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 03

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/focus.test.js packages/core/test/exports.test.js` · `npm test`

- [x] In a temporary root containing `src/a.js`, a head naming `src/a.js:12` and `../../etc/passwd` gives one named-path pointer, `src/a.js`, and `dropped: 1`
- [x] With a fixture of three ADRs, a head about "the verify gate decides that a ticket is resolved" points at the verify-gate ADR only; an unrelated head points at none; a term present in two of the three ADRs counts for none of them; there are never more than `maxPointers` pointers
- [x] A head naming `.scratch/f/issues/02-x.md` and a resolved blocker 02 both give `<root>/.scratch/f/issues/02-x.md` as an absolute path; `src/a.js` stays relative
- [x] `matchSkills` picks the group sharing the head's terms, returns at most `max`, returns none under the threshold, and returns `core` without matching when the ticket has `**Skills:** +core`
- [x] `inputs` is unchanged when only the Status line or a checkbox changes, and changes when the head text changes; the same input always gives the same file text
- [x] `focusLines` on a restricted route leaves out a matched group not in `route.skills.groups`, and marks one in `route.skills.preloadGroups`
- [x] `inSample` is stable for one key; fraction 0 never samples and 1 always does

### Notes

- Worked outside the runner (Claude Code, 2026-12-07/08), with two independent reviews per round; passed after three follow-up rounds.
- New pure module `packages/core/src/focus.js`: `normalizeHead`, `ticketTerms`, `matchSkills` (IDF overlap with name terms counted twice, 2-term threshold or a whole-word skill name outside field labels and stopwords, a ticket's `**Skills:**` groups taken as they are), `namedPaths`, `rankDocs` (title terms twice, first 600 characters, terms in more than half the ADRs ignored), `buildFocus`, `focusLines` (1200 characters, one line per skill path), `formatFocusFile` (at most `maxBytes`, 2048 by default), `inSample`, `readAdrs`, `focusInputs`.
- `buildFocus` hashes the raw head, so its `inputs` equal `focusInputs` for the same head.
- Lines stay at or under 160 characters; a path too long for a line gives no line and is not counted as dropped.
