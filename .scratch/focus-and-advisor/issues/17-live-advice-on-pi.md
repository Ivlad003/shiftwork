# 17: Live advice on pi shifts (phase 3, optional)

**What to build:** `advisor.live: { every: 4, maxCalls: 3 }`. A pure controller `createLiveAdvisor` in `packages/core/src/advisor-live.js`:
- `observe(event, snapshot)` triggers every `every` turns, at the first edit-like tool event, and at `ceil(stallTurns / 2)` when the route has a stall limit.
- At most one call is in flight.
- Results pass `filterAdvice`.
- `next()` resolves with steer text for `concern` / `critical`. A `concern` within 3 turns of a delivered note is held; `critical` is exempt.
- `close()` cancels the in-flight call and returns undelivered notes.

In `runShift`:
- `request.advice.next()` joins the `Promise.race` list (`runner.js:2171`) only when `shift.steer` exists;
- `observe` runs after `log` (`:2181`) with `meter.snapshot()` (`meter.js:90-92`);
- `close` runs in `finally` (`:2250`).
- A winning note is steered unless the soft limit or STOP has fired. Then it is only recorded.

`workTicket` supplies `runCall`: a read-only route (ticket 16), no commit or discard, the worker's worktree, a delta prompt, its own slot, and log entries under the `advice` slot (`{ attempt: "advice", dual: "advice" }`). At shift end the runner appends `### Advice — … during shift N (live)`.

**Run state.** With the worker live, `patchWorker` finds an entry with `sameWorker`, which for an unlabelled key matches any entry of the ticket, and moves it to the end (`run-state.js:56-66, 151-154`). Two worker turns in a row would overwrite the advice entry and then duplicate it. So in `patchWorker` an unlabelled key matches only entries whose `shift` is a number; `removeWorker(ticket)` without a label keeps removing every entry (`run-state.js:120-132`, used at `runner.js:253`).

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

Phase 3, optional: start this only when the operator moves it to ready-for-agent (decision D10). `shiftwork reflect --ab` (ticket 14) can show whether it is worth it only after a shadow or sample period; this repo runs both features fully on.

**Blocked by:** 02, 12, 16

**Status:** needs-triage
**Type:** code
**Verify:** `node --test packages/core/test/advisor-live.test.js packages/core/test/run-state.test.js packages/core/test/runner.test.js` · `npm test`

- [ ] `advisor-live.test.js` (new, injected `runCall`): `every: 4` triggers at turns 4 and 8 and at the first `edit` tool event; never two calls in flight; a nit never resolves `next()`
- [ ] `run-state.test.js`: interleaved updates (worker, advice, worker, worker, advice) leave exactly one worker entry and one advice entry, each with its own latest fields; `removeWorker(ticket)` without a label still removes both
- [ ] `runner.test.js` with a test-local backend whose events wait on a deferred promise: a concern returned between turns 4 and 5 is steered once, as text starting `Shiftwork advisor — concern`; the live call's events are in `attempt-advice.jsonl`
- [ ] After the soft limit or a STOP file, a returned note is recorded in the live block and not steered
- [ ] A backend handle without `steer` makes no live calls; a tier with no read-only route makes none and records `- Not run: no read-only route`
