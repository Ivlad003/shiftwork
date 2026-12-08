# 14: `shiftwork reflect --ab`: do focus and the advisor help

**What to build:** `reflect.js` (`:348-372`) gains `--ab`.
- **Focus arms** from every worker report's `- Focus:` line (on / shadow / control; arms marked `(ticket)` left out). Per arm: tickets, first-attempt resolve rate, shifts per ticket, reopen rate, cost per resolved ticket.
- **Advisor arms** from the `- Arm:` line of each `### Advice` block (on / shadow / control; `(ticket)` left out). Only tickets with at least one advice point count; a ticket's arm is its first advice point's. Per arm, measured from the first advice point on: resolved without a later needs-info, shifts and cost after it (shift Usage plus Advice Usage), and reopen rate. First-attempt rate is not reported for the advisor: it is decided before any advice point.
- **Ticket cost** everywhere in `--ab` also counts the `- Usage:` lines of `### Focus — … before shift N` blocks (the focus call, design.md §3.14, ticket 19), so a ticket's cost includes its focus calls. The block format is fixed by the design, so this works before ticket 19 lands.
- With no shadow, sample or control arm, as in this repo while both features are fully on (decisions D1, D4), `--ab` says that there is nothing to compare, and how to set `sample` to get a comparison.
- It warns when an arm has fewer than 20 tickets.
- **Pointer use** from the focus files and the shift logs (no new runtime event): the share of pointed paths that appear in the shift's tool inputs.
- Step mining (`:239`) and pointer use skip `attempt-advice*`, `attempt-review*` and `attempt-focus*` logs, so advisor, review and focus-call reads are never credited to worker shifts. A focus call reads the very files it then names, so counting its log would make pointer use confirm itself.
- `--write` adds the section to the reflection file.

Design: `.scratch/focus-and-advisor/design.md`; the § numbers in this ticket refer to it.

**Blocked by:** 07, 11

**Status:** resolved
**Type:** code
**Verify:** `node --test packages/cli/test/reflect.test.js` · `npm test`

- [x] Tickets with `- Focus: on` and `- Focus: control` reports land in separate focus arms, each with its rates; a `- Focus: on (ticket)` ticket is in neither
- [x] A ticket with no `### Advice` block is in no advisor arm; a ticket whose first block says `- Arm: control · not called` is in the control arm; shifts before that block are not counted for it
- [x] An arm with fewer than 20 tickets prints the noise warning
- [x] Cost after the first advice point includes the `### Advice` blocks' Usage lines
- [x] A ticket whose Comments hold a `### Focus — … before shift 1` block with `- Usage: … $0.0100 …` costs $0.0100 more than the same ticket without it
- [x] When every report says `- Focus: on` and every advice block `- Arm: on`, `--ab` prints the nothing-to-compare message and names `focus.sample` / `advisor.sample`
- [x] A focus file pointing at `src/a.js` plus a worker log whose tool inputs read `src/a.js` gives pointer use 1/1; the same read in `attempt-advice.jsonl` or `attempt-focus.jsonl` gives 0/1
- [x] Step mining ignores tool calls in `attempt-review.jsonl`, `attempt-advice.jsonl` and `attempt-focus.jsonl`

### Notes

- Worked outside the runner (Claude Code, 2026-12-08), with two independent reviews per round; passed after 3 rounds.
- `shiftwork reflect --ab` adds an A/B section; `--write` saves it. Focus arms come from the `- Focus:` report lines; advisor arms from the `- Arm:` line of a ticket's first `### Advice — … after shift N` block, counted from that block on. Arms forced by a ticket line are left out and counted.
- Measures (the ticket left them open): first-attempt resolve rate, shifts per ticket, reopen rate, cost per resolved ticket; for the advisor, resolved with no later needs-info, shifts and cost after the advice point.
- Fewer than two arms: a nothing-to-compare message naming `focus.sample` / `advisor.sample`; an arm with fewer than 20 tickets gets a noise warning.
- Pointer use: the share of focus-file paths a ticket's worker tool calls name. Step mining and pointer use skip `attempt-advice*`, `attempt-review*` and `attempt-focus*` logs.
- Only the scratch tracker is read, as before.
