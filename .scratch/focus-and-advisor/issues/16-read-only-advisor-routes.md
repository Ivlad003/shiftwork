# 16: Read-only advisor routes, decided before the backend starts (phase 3, optional)

**What to build:** A `request.readOnly` flag, decided before anything is spawned or prompted (pi sends the prompt inside `startShift`, `pi-backend.js:198`; the CLIs get it in argv at spawn, `claude-backend.js:73`, `codex-backend.js:73`):
- **Core:** before `startShift`, the advisor asks `backend.supports?.(route.backend, "readOnly")`. On `false` it plans again with that model blocked; with none left, `- Not run: no read-only route`. A refusal is never a provider failure: no cooldown is written.
- **Registry** (`backend-registry.js`): `supports(backend, "readOnly")` (claude, codex: true; pi: true when its help lists `--tools`; grok, opencode, cursor: false). `startShift` throws, before delegating, for a read-only request to a backend that cannot honour it.
- **claude:** `--tools Read,Grep,Glob --allowedTools Read,Grep,Glob --disallowedTools mcp__* --add-dir <root>` instead of `--dangerously-skip-permissions` (`claude-backend.js:69`). `--add-dir` lets it read the ticket in the root checkout, outside the worktree cwd; `--tools` does not affect MCP tools, hence `--disallowedTools` (upstream claude CLI reference).
- **codex:** `--sandbox read-only` instead of `sandboxArgs` (`codex-backend.js:69-71`).
- **pi:** `--tools read` when `pi --help` lists `--tools` (read once, cached); otherwise a throw before the RpcClient is built.
- Each reports `capabilities.readOnly: true` when it applied the flag.
- Phase-1 advisor calls ask for `readOnly` where supported. The commit, restore, rewind and discard guard stays.
- The focus call (ticket 19) asks for `readOnly` too, but never fails for lack of one. `planFocusCall` prefers the first model whose backend supports it; with none, it runs on the tier's first model as before, under §3.14's guard. In this repo `focus.tier` runs only on grok, which has no read-only mode. `--add-dir <root>` lets a read-only claude call read the ticket from the throwaway tree.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

Phase 3, optional: start this only when the operator moves it to ready-for-agent (decision D10). `shiftwork reflect --ab` (ticket 14) can show whether it is worth it only after a shadow or sample period; this repo runs both features fully on.

**Blocked by:** 11, 19

**Status:** needs-triage
**Type:** code
**Verify:** `node --test packages/cli/test/claude-backend.test.js packages/cli/test/codex-backend.test.js packages/cli/test/pi-backend.test.js packages/cli/test/backend-registry.test.js packages/core/test/runner.test.js` · `npm test`

- [ ] A claude `readOnly` request's argv has `--tools Read,Grep,Glob`, `--allowedTools Read,Grep,Glob`, `--disallowedTools mcp__*` and `--add-dir <root>`, and no `--dangerously-skip-permissions`; a normal request's argv is unchanged
- [ ] A codex `readOnly` request passes `--sandbox read-only` and none of the other sandbox flags
- [ ] pi passes `--tools read` when a stubbed help output lists it; when it does not, `startShift` throws and the RpcClient stub is never constructed
- [ ] `backend-registry.test.js` (new; `createBackend({ pi: { root: <fake pi package>, isolateExtensions: true } })`, since the pi adapter locates pi when it is built): a `readOnly` request routed to grok throws without the grok adapter's `startShift` being called; `supports("grok", "readOnly")` is false and `supports("claude", "readOnly")` is true
- [ ] `runner.test.js`: an advisor tier whose first model's backend does not support `readOnly` runs the advisor on the second; with none, `- Not run: no read-only route` and no cooldown written
- [ ] `runner.test.js`: a focus tier whose first model's backend does not support `readOnly` and whose second does runs the focus call on the second, with `readOnly`; a tier with no read-only model runs it on the first model without `readOnly`, and its `### Focus` block says `- Approach: written` (the fake call's scripted approach), with no `not written` line
