# 15: Skill pick by classifier, cached in the focus file (phase 3, optional)

**What to build:**
- `focus.skills: "classify"` (plus `focus.model`, defaulting to `jev.model`) uses an injected `pickSkills(ticket, catalog) → { groups, usage, model } | null`, passed to `runFrontier` the way `classifyTicket` is.
- It is built in a new `packages/cli/src/focus-classifier.js` on Jev's runtime (`jev.js:52-70`), with one `bool` question per group.
- It is threaded at `bin/shiftwork.js:494-504` and `dark-factory.js:184-194`.
- The pick, its model and its `inputs` go into the focus file's frontmatter. A later claim with equal `inputs` reuses it after checking every group against `config.skillGroups`.
- Usage goes into `ticketUsage`.
- When a focus call (ticket 19) picked groups, `pickSkills` is not called: the order is the ticket's line, then the focus call's picks, then the classifier, then matching (design §3.14).
- `null` or an error falls back to code matching, with `skills` marked `matched (classifier unavailable)` in the report line.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

Phase 3, optional: start this only when the operator moves it to ready-for-agent (decision D10). `shiftwork reflect --ab` (ticket 14) can show whether it is worth it only after a shadow or sample period; this repo runs both features fully on.

**Blocked by:** 07, 19

**Status:** needs-triage
**Type:** code
**Verify:** `node --test packages/cli/test/focus-classifier.test.js packages/core/test/runner.test.js packages/core/test/config.test.js` · `npm test`

- [ ] `focus-classifier.test.js` (new, offline, injected `classify`): `bool` true for `design` and false for `core` gives `["design"]`; an error result gives `null`
- [ ] `runner.test.js`: a `pickSkills` stub's group appears as a skill pointer and its tokens count in a ticket `maxTokens` budget; a throwing stub falls back to matching
- [ ] A second claim with unchanged inputs makes no `pickSkills` call; a cached group that is no longer configured is dropped; a ticket with a `**Skills:**` line never calls it, nor does a claim whose focus call picked groups
