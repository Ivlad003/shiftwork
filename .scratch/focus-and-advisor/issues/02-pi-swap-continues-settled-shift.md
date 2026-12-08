# 02: pi: an in-place swap continues a shift that already settled

**What to build:** `swapModel` (`packages/cli/src/pi-backend.js:226-234`) sends `client.followUp(…)`, which only adds to pi's pending input once pi has settled. A swap on the last turn then leaves the shift idle until its wall-clock limit, because the old epoch's `end` is dropped (`pi-backend.js:209`). The fix:
- Send the continue text with `client.prompt(text, undefined, "followUp")`. It is delivered while pi streams and starts a new pi turn when pi is idle. Confirm the `prompt` signature in the located pi (`^0.99.1`).
- Move `epoch += 1` to after `setModel` and `setThinkingLevel` resolve, just before that prompt. Today it comes first (`:227`), so an `agent_settled` that arrives during `setModel` carries the new epoch and ends the shift before the continue prompt.
- Add an `options.RpcClient` test seam beside `:131`. `createPiBackend` calls `locatePi` when it is built (`:96`), and the default `isolateExtensions: "auto"` runs `pi --list-models` (`:110-115`). So the offline test passes `root` pointing at a temporary directory whose `package.json` names `@earendil-works/pi-coding-agent` with a `bin`, plus `isolateExtensions: true`.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** None (can start immediately)

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/cli/test/pi-backend.test.js` · `npm test`

- [x] With an injected RpcClient stub and a fake pi package root, `swapModel` calls `prompt` with `"followUp"` as its third argument and never calls `followUp`; no `pi --list-models` runs
- [x] With the stub settled (`agent_settled` already emitted), a `swapModel` followed by the stub's next `agent_settled` yields a second `end` event from the shift's events
- [x] An `agent_settled` the stub emits while its `setModel` is still pending does not end the shift: the shift's next `end` comes only after the continue prompt's own `agent_settled`
- [x] The existing real-pi swap test still passes, or is skipped, as today, where pi is not installed

### Notes

- Worked outside the runner (Claude Code, 2026-12-07), with two independent reviews per round; passed after a follow-up round.
- `swapModel` sends `prompt(text, undefined, "followUp")`, not a bare `follow_up`: queued while pi streams, a new run when pi has settled.
- Settles from before the swap are dropped by epoch. An old run's settle that lands during the continue prompt's round trip is dropped by number (`settles` / `startedRuns` / `staleSettle`), so the shift's next `end` is the continue run's own.
- A continue prompt that an extension handles while pi is idle (no run started) makes `swapModel` throw, so the runner hands off fresh.
- Open: `RESEARCH.md` (the in-place handoff row, RPC column) still describes `set_model` → `follow_up` «continue».
