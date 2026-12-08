# 01: Record focus and the advisor in CONTEXT.md and ADR-0008

**What to build:**
- Add the ten glossary entries of §11 to `CONTEXT.md`, in the sections named there.
- Write `docs/adr/0008-focus-and-advisor.md` from §10, in the shape of ADR-0007. It records the operator's choices of 2026-12-06 (§8): the focus call as the model step before the work, the advisor between shifts, and both features fully on in this repo.
- Link it from `llms.txt` and run `npm run llms`.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** None (can start immediately)

**Status:** resolved
**Type:** docs
**Verify:** `grep -q '^\*\*Advice point\*\*:' CONTEXT.md` · `grep -q '^\*\*Focus file\*\*:' CONTEXT.md` · `grep -q '^\*\*Focus call\*\*:' CONTEXT.md` · `grep -q '^\*\*Approach\*\*:' CONTEXT.md` · `test -s docs/adr/0008-focus-and-advisor.md` · `node --test packages/cli/test/llms.test.js`

- [x] `CONTEXT.md` defines Focus, Focus file, Context pointer, Focus call, Approach, Skill catalog, Advisor, Advisor call, Advice point and Advice note, each with an `_Avoid_` line
- [x] No new entry uses a word in the sense another entry lists it under `_Avoid_` (a defined term used as itself, such as Claim, Backend, Provider or Budget, is fine), no severity is called "blocker", and the Advisor entry avoids "orchestrator"
- [x] ADR-0008 has the decision, the considered options with reasons, and the consequences, and names ADR-0003, 0004, 0005 and 0006
- [x] `llms.txt` links ADR-0008 and `llms.test.js` passes

### Notes

- Worked outside the runner (Claude Code, 2026-12-07), with two independent reviews per round; review passed after 3 rounds.
- `CONTEXT.md` gains the ten terms in the sections §11 names. Frontier's misplaced `_Avoid_` line (it sat under Paused feature) was moved back under Frontier.
- `docs/adr/0008-focus-and-advisor.md` follows ADR-0007's shape and records the operator's choices of 2026-12-06 (D8; D10, D11; D1, D4), including a considered option for a shadow or sample period first.
- `llms.txt` links ADR-0008, and the missing ADR-0007 link too: the new test checks that every ADR is linked under its title.
- The tests for CONTEXT.md and the ADR live in `packages/cli/test/llms.test.js`, the only test file the ticket names.
