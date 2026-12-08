# 06: Focus and advisor settings, and tracker support (head, focus file, snapshot and restore)

**What to build:**
- `checkFocus` in `config.js`, after `:133`:
  - strict fields `enabled | shadow | sample | skipTypes | features | maxPointers | maxSkills | skills`;
  - `true` / `false` shorthand; absent stays off; idempotent under a second validation;
  - `DEFAULTS` untouched.
- `parseTicket` (`index.js:51-68`) reads `**Focus:**` and `**Advisor:**` only when present and only in the bold form, keeping the raw value.
- `armOf` and `focusArm(config, ticket, type)` → `off | on | shadow | control`, each with its source, by §3.1's table.
- Tracker methods, for both trackers:
  - `focusPath` / `writeFocus`: `.scratch/<f>/focus/<NN>.md`; OpenSpec `openspec/changes/<c>/.shiftwork-focus/<N.M>.md`;
  - `ticketHead`: scratch, the head above `## Comments`; OpenSpec, the item's `tasks.md` block plus the first 1500 characters of `proposal.md` (§3.10);
  - `snapshotTicket` / `restoreTicket`: scratch, the whole file (restore resyncs the spec table); OpenSpec, the item's `.shiftwork.md` section and its `tasks.md` box only. `restoreTicket` returns whether anything had changed.
- `checkFeatureTickets` reports a `**Focus:**` or `**Advisor:**` value other than `on`, `off`, `shadow`.
- Declare everything.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 05

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/core/test/config.test.js packages/core/test/parse-ticket.test.js packages/core/test/focus.test.js packages/core/test/tracker.test.js packages/core/test/openspec.test.js packages/core/test/exports.test.js packages/cli/test/tickets-check.test.js` · `npm test`

- [x] `focus: true` validates to the §3.9 defaults with `enabled: true`; `focus: { nosuch: 1 }` fails with `focus.nosuch: unknown focus field`; a config without the block validates with no `focus` key; `deepEqual(validateConfig(validateConfig(x)), validateConfig(x))` holds for `focus: true`, `focus: false` and `focus: { sample: 0.5 }`
- [x] `**Focus:** shadow` and `**Advisor:** off` parse to `focus` / `advisor`; tickets without them have neither key; a `focus: true` line inside a fenced YAML block in the head gives no `focus` key
- [x] `focusArm` follows §3.1: no block with `**Focus:** on` is `off`; `enabled: false` (as `--no-focus` sets) with `on` is `off`; an enabled block with `shadow: true` and `on` is `on (ticket)`; `sample: 0` with `on` is `on (ticket)`; `sample: 0` without a line is `control`; `**Focus:** maybe` acts as no line; a `docs` ticket with `on` is `off` under the default `skipTypes`
- [x] `writeFocus` for `.scratch/f/issues/03-x.md` writes `.scratch/f/focus/03.md`, and `list()` / `frontier()` are unchanged; the OpenSpec item 1.2 writes `.shiftwork-focus/1.2.md`
- [x] OpenSpec `ticketHead` for item 1.2 holds its `tasks.md` line and indented `Verify:` sub-line and the start of `proposal.md`, and none of the `.shiftwork.md` section's shift reports
- [x] Scratch `restoreTicket` after a rewrite of `**Verify:**` and `**Status:**` gives back the file byte for byte and returns true; an untouched file returns false
- [x] OpenSpec `restoreTicket` undoes an edit to section 1.2 and a ticked 1.2 box, while a comment appended to section 1.1 after the snapshot survives
- [x] `tickets check` reports `<f>/<NN>: **Focus:** must be on, off or shadow` for `**Focus:** maybe`

### Notes

- Worked outside the runner (Claude Code, 2026-12-07), with two independent reviews per round; passed after 3 rounds.
- `checkFocus` validates the `focus` block (§3.9 defaults; in the object form `enabled` defaults to false; `call`, `tier` and `budget` stay unknown until ticket 19). No block means no `focus` key.
- `parseTicket` reads bold `**Focus:**` / `**Advisor:**` from the head only. `armOf` and `focusArm` follow §3.1; the arm carries a `label` in the report form.
- Trackers: `ticketHead`, `focusPath`, `writeFocus`, `snapshotTicket`, `restoreTicket` for scratch and OpenSpec. The OpenSpec snapshot covers the item's whole `tasks.md` block (box plus sub-lines, so a rewritten `Verify:` is restored), and the whole `tasks.md` when the item's line is gone.
- `tickets check` reports a `**Focus:**` / `**Advisor:**` value other than on, off or shadow.
- Open nits: the on/off/shadow set is defined in both core and cli; rare double edits around an OpenSpec block can duplicate lines on restore.
