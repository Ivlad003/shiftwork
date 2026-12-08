# 12: Advice points on handoffs, and the advisor's limits

**What to build:**
- Call `adviseNext` in the fresh-handoff branch too (`runner.js:1229-1245`, after the ticket-budget check, before `continue`), when `adviceTrigger(freshHandoff.kind)` is in `advisor.on` and the planned next route is set.
- Enforce:
  - `maxCalls`, seeded by `adviceCalls(initialText)` (`:672`) plus this claim's calls;
  - `maxCallsPerRun`, per `runFrontier` pass, reserved before the first `await` and given back when the call never reaches `startShift`;
  - the ticket-budget rule of §4.1 through `sideCallBudget`, against the route about to run next;
  - `providerFailure` on errors.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 11

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/runner.test.js` · `npm test`

- [x] Stall test (`stallConfig`, `runner.test.js:1261`): an advisor call with trigger `stallTurns` runs between the stalled shift and the next one, whose prompt has `- Advice:`
- [x] With `on: ["verifyFailed"]` a `maxTurns` handoff makes no advisor call; with `on: ["budget"]` it does
- [x] A ticket whose Comments already hold three runner-written advice blocks gets no advisor call (`maxCalls: 3`)
- [x] Ticket `maxTurns: 50` with 40 used and advisor `maxTurns: 12`: the block says `- Not run: ticket budget too low (maxTurns 40 / 50)` and the next worker shift still starts; with ticket `maxTurns: 60` the call runs and its turns count in the ticket's total
- [x] `parallel: 2`, `maxCallsPerRun: 1`, two tickets reaching advice points together: exactly one advisor `startShift`; when the first advisor route finds no free model, the other ticket still gets the call
- [x] A STOP file written during the advisor call delivers the wrap-up text (captured by the step's `steer` callback), not `STOP_STEER`, records `- Not finished (stopped)`, and returns the ticket to ready-for-agent
- [x] An advisor error that `classify` reads as a provider limit cools the advisor's provider, as after a worker shift

### Notes

- Worked outside the runner (Claude Code, 2026-12-08), with two independent reviews per round; the follow-up test gaps were closed in later rounds.
- A fresh handoff is an advice point too: `workTicket`'s fresh-handoff branch calls `adviseNext` with `adviceTrigger(freshHandoff.kind)`, the planned next route and the failing tail. Both advice sites share one `advise(point)` closure; the failed-gate site behaves as before.
- `handoffAdviceReason` reads the meter's `budget.<kind> (<current> / <limit>)` reason, so the advisor prompt says `stalled — 2 turns …` or `budget maxTurns 2 / 2`.
- Design over ticket wording: an empty `nextRoute` writes `- Not run: no next shift planned` and gives the reservation back (design §4.1), so the skip shows in the ticket. With the control arm, such a handoff still records a control block.
- The advisor's route gets the halved budget from `sideCallBudget`; an advisor call that ends with an error still adds its usage to the ticket. Both have tests.
- After a pi in-place swap, the advisor blocks and names the swap's target, the model that did the failed work.
- The `maxCalls`, `maxCallsPerRun`, ticket-budget and `providerFailure` rules were built in ticket 11; this ticket adds the handoff site and the acceptance tests.
