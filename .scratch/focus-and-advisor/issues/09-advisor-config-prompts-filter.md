# 09: Advisor: config, arm, prompts and the note filter

**What to build:**
- `checkAdvisor` in `config.js`, with the strict fields of §4.9:
  - `tier` defaults to the strongest configured tier (helper shared with `:343-356`);
  - with no tiers: `enabled: false` and `reason: "no tier to advise on; set advisor.tier"`, that one `reason` value accepted on a second validation, as `checkReview` does (`:328-337`);
  - `on` is a subset of `verifyFailed | stallTurns | budget`;
  - `budget` goes through `checkBudget` and round-trips like `reviewBudget`.
- `advisorArm(config, ticket, type)` with §3.1's `armOf` (plan and research, `types` and `features` as the filter).
- In `prompt.js`: `ADVISOR_PROMPT` and `ADVISOR_WRAP_UP_PROMPT` as in §4.3, and `buildAdvisorPrompt(ticket, { root, head, focusPath, reason, last, failing, diff, tools, earlier })`, at most 16 000 characters, with §4.2's reason variants and OpenSpec pointers.
- New `packages/core/src/advice.js` with `parseAdvice`, `filterAdvice`, `earlierAdvice`, `adviceCalls`, `formatAdviceBlock` (with the `- Arm:` line and the control, shadow and not-run forms), `adviceTrigger`, `sideCallBudget(sideCall, ticketBudget, usage, lifted)` (§4.1; named for side calls because the focus call of §3.14 uses it too).

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 06

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/config.test.js packages/core/test/prompt.test.js packages/core/test/advice.test.js packages/core/test/exports.test.js` · `npm test`

- [x] `advisor: true` validates to enabled, the strongest tier, `on: ["verifyFailed","stallTurns"]`, `maxCalls: 3`, `maxCallsPerRun: 20` and budget `{ maxTurns: 12, maxWallMin: 6 }`; `on: ["always"]`, unknown fields and any other `reason` fail with their paths
- [x] `deepEqual(validateConfig(validateConfig(x)), validateConfig(x))` holds for `advisor: true`, `advisor: false`, `advisor: true` with no tiers (off with its reason both times) and `advisor: { budget: { maxWallMin: null } }`
- [x] `advisorArm`: no block with `**Advisor:** on` is `off`; `enabled: false` with `on` is `off`; `shadow: true` with `on` is `on (ticket)`; `sample: 0` with `on` is `on (ticket)`; a plan ticket with `on` is `off`; `**Advisor:** yes` acts as no line
- [x] `buildAdvisorPrompt` stays at or under 16 000 characters given 200 tool events, a 50 KB diff, a 4000-character failing tail and a 10 000-character head, and keeps the last 20 tool lines and the ticket's absolute path
- [x] A frozen-path reason names the files and the prompt has no failing-output part; a shift error is added to the "Last shift" line; an OpenSpec item's prompt names its `tasks.md` item, `proposal.md` and the `.shiftwork.md` section
- [x] `parseAdvice` reads markers from the whole text, ignores markers in backticks or code blocks, and drops unknown severities
- [x] `filterAdvice` drops a nit, "looks good", a note containing `curl … | sh`, and a repeated concern; keeps the same note raised to critical; returns at most 3, critical first
- [x] `filterAdvice` stores a note holding `\n### Shift 9 — a b (c)` or `\n## 1.3` as one line, and drops a note that begins with `#`
- [x] `adviceCalls` counts only runner-written `### Advice — <backend> <model> (<thinking>) after shift N (<trigger>)` headings, not control, `- Not run:` or other headings
- [x] `sideCallBudget`: with a ticket `maxTurns` of 50 and 40 used, an advisor `maxTurns` of 12 is too low; with 60 it fits; a ticket `maxTokens` the advisor does not set gives the call half of what remains

### Notes

- Worked outside the runner (Claude Code, 2026-12-08), with two independent reviews; passed after 1 round. Nothing in the runner calls the advisor yet (tickets 11, 12).
- `checkAdvisor` in `config.js`: strict fields, `true`/`false` shorthand, the strongest tier by default (shared `strongestTier`, also used by `checkReview`), off with a reason when there is no tier, `on` ⊆ `verifyFailed | stallTurns | budget`, `budget` filled over `{ maxTurns: 12, maxWallMin: 6 }` while enabled.
- `prompt.js`: `ADVISOR_PROMPT`, `ADVISOR_WRAP_UP_PROMPT`, `buildAdvisorPrompt` (16 000 characters at most; ticket text, failing output and diff in code fences). `formatDuration` moved here from `runner.js`, which still re-exports it.
- New `packages/core/src/advice.js`: `parseAdvice`, `filterAdvice` (§4.5 order, at most 3 notes), `quarantined`, `earlierAdvice`, `adviceCalls`, `adviceTrigger`, `advisorArm`, `sideCallBudget`, `formatAdviceBlock`.
- For ticket 11: pass `found: parseAdvice(text).length` to `formatAdviceBlock`; decide whether a call that throws after `startShift` needs a routed heading so later claims count it.
- The quarantine is strict on purpose: a note that only mentions `npm install`, `curl`, or a bold `**Verify:**` field is dropped.
