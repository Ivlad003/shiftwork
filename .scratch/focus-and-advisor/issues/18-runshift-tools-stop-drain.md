# 18: runShift: tool events, a STOP text per request, and reading on after an abort

**What to build:** In `runShift` (`packages/core/src/runner.js:2018`):
- `result.tools`: the last 20 `{ type: "tool", name, input }` events (`:2236-2246`).
- `request.stopSteer ?? STOP_STEER` where the STOP steer is sent (`:2205`).
- `request.drainOnAbort`: after the `for (;;)` breaks on a runner abort (a hard limit through `freshHandoff`, the soft-limit grace ending, `finishStop`), keep reading the same iterator, reusing a `next()` still pending from the wall-clock path, until `end` or 2 s. Add `text` to `text` / `lastText`, `error` to `error`, and `turn` / `cost` usage and cost to the result; log drained events as usual. Without the flag nothing changes.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** None (can start immediately)

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/runner.test.js packages/cli/test/codex-backend.test.js` · `npm test`

- [x] A test-local backend with `maxTurns: 3` whose reply `text` follows the third `turn` event and is still yielded after `abort()`: with `drainOnAbort` the result's text holds the reply; without it, it does not (worker results unchanged)
- [x] A wall-clock abort on a backend that yields its text only after `abort()` (as codex's `flush()` does): with `drainOnAbort` the text is in the result
- [x] A backend that never yields `end` after `abort()` ends the drain within about 2 s
- [x] With `stopSteer` set, a STOP file during the shift sends that text (captured by the step's `steer` callback), not `STOP_STEER`
- [x] A shift with 25 tool events returns the last 20 in `result.tools`
- [x] `codex-backend.test.js`: a codex shift aborted mid-turn yields that turn's text before its `end`

### Notes

- Worked outside the runner (Claude Code, 2026-12-07), with two independent reviews per round; review passed after 2 rounds.
- `runShift` (exported from `runner.js` for tests, not from `index.js`) keeps the last 20 tool events in `result.tools`, sends `request.stopSteer ?? STOP_STEER` on a STOP, and with `drainOnAbort` reads on after a runner abort until `end` or 2 s.
- Runner aborts that drain: hard limit, end of the soft-limit grace, finishStop, and the abort after an agent's handoff note. The drain reuses a `next()` still pending from a wall-clock abort, and keeps the text of the event the loop broke on.
- Drained turns add usage and cost but not `result.turns`; drained tool events are not added to `result.tools`.
- Open, no owner: the review shift still gets `STOP_STEER` on a STOP (design §4.6 says it needs `stopSteer: REVIEW_WRAP_UP_PROMPT`).
