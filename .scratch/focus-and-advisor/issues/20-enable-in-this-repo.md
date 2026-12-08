# 20: Turn on focus (with the focus call) and the advisor in this repo

**What to build:** On 2026-12-06 the operator chose to turn both features fully on in this repo, with no shadow or sample period (decisions D1 and D4). Add to `.shiftwork/shiftwork.json`:

```json
"focus": { "enabled": true, "call": true, "tier": "standard" },
"advisor": { "enabled": true }
```

- **`focus.tier` is `standard`.** The default would be the weakest tier, `quick`, but every model in its chain is an unprefixed ref, which goes to pi, and pi is not installed in this checkout. The focus call would then never find a model. `standard` starts with `grok:grok-4.6`.
- **The advisor keeps its default tier**, the strongest one: `premium` (`grok:grok-4.7`, then `claude:claude-opus-5-5`). When the worker's model is the first of that chain, that model is blocked, so the advice is a second opinion.
- **No `shadow` and no `sample`.** So `shiftwork reflect --ab` has no control arm here until one is set.
- **`skillSources` are not added**, because decision D9 is still open. Skill pointers stay empty here.

Design: `.scratch/focus-and-advisor/design.md`. The § numbers in this ticket refer to it: §3.14 for the focus call, §4 for the advisor, §8 for the decisions.

**Blocked by:** 19

**Status:** resolved
**Type:** code
**Verify:** `node --input-type=module -e "import { readFileSync } from 'node:fs'; import { validateConfig } from './packages/core/src/index.js'; const c = validateConfig(JSON.parse(readFileSync('.shiftwork/shiftwork.json', 'utf8'))); if (!(c.focus?.enabled && c.focus?.call && c.focus?.tier === 'standard' && c.focus?.budget?.maxTurns === 12 && c.focus?.budget?.maxWallMin === 5 && c.advisor?.enabled && c.advisor?.tier === 'premium' && c.advisor?.on?.join() === 'verifyFailed,stallTurns' && c.advisor?.maxCalls === 3)) process.exit(1);"` · `npm test`

- [x] `.shiftwork/shiftwork.json` has the `focus` and `advisor` blocks above, and nothing else in it changed
- [x] The validated config has focus enabled, with the call on the `standard` tier and its default budget filled in, and the advisor enabled on `premium` after `verifyFailed` and `stallTurns`, with `maxCalls: 3`. These are values only the validators fill in, so the Verify gate fails until `checkFocus` and `checkAdvisor` exist
- [x] `shiftwork run --dry-run` prints the review line and the advisor start line naming `premium` after `verifyFailed, stallTurns`, and the output is quoted under `### Notes`. Ticket lines are not required, because the frontier may be empty; tickets 08 and 13 cover the `focus=` and `advisor=` columns

### Notes

- Worked outside the runner (Claude Code, 2026-12-08), with two independent reviews; passed on the first round.
- `.shiftwork/shiftwork.json` gets the two blocks, between `review` and `models`; nothing else in the file changed. The Verify check exits 0.
- No test file: a permanent test of this repo's own config would also lock in the operator's settings (a later `sample` would break the suite). The Verify line is the acceptance test.
- Not checked: whether the grok and claude CLIs are installed and signed in here. If they are not, the focus call is skipped (code focus works on its own) and advisor calls are skipped through `providerFailure`; neither blocks a ticket.
- `skills none` is expected until decision D9 (`skillSources`) is made. With `sample: 1` and no `shadow`, `reflect --ab` has no control arm here.
- `shiftwork run --dry-run`, before tickets 11, 12, 19 and 20 were closed:

```
shiftwork: review · premium for types code, refactor, test
shiftwork: advisor · premium tier after verifyFailed, stallTurns · at most 3 per ticket
focus-and-advisor/11  type=code  tier=standard  model=grok:grok-4.6  thinking=medium  budget=40 turns · 20 min · 80% ctx  review=premium (before land)  focus=on · 6 pointers · skills none  advisor=premium after verifyFailed,stallTurns  Advice point after a failed verify gate
```
