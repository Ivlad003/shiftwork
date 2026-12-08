# Spec: Focus and advisor

**Status:** agreed 2026-12-06 (operator decisions in "Decisions" below)

Source: operator request, 2026-12-06: "Давай пропрацюємо фічу фокус, для задач відбираються скіли і контекст іде підготовка перед роботою + додати advisor як в omp sh". In short: before work starts on a ticket, pick its skills and context and prepare; and add an advisor like omp.sh has.

Vocabulary: `CONTEXT.md`, plus the new terms below (ticket 01 adds them). The full design, with `file:line` evidence, is `design.md` in this directory, and the tickets' § numbers refer to it. Upstream CLI facts on live input and resume are in `upstream-facts.md`.

## Problem Statement

- **Every shift starts cold.** The shift prompt names the ticket, the spec, `research.md` and the Verify commands (`prompt.js:92-149`). The worker then finds the relevant code, ADRs and skills by itself, and every fresh handoff starts that search again.
- **The skill set is fixed, and mistakes surface late.**
  - A shift gets its tier's skill groups, adjusted by the ticket's `**Skills:**` line.
  - Plan shifts can't see which groups exist. An invented group passes the plan gate and fails only at the first routing, which sends the ticket to needs-info (`planner.js:521-525`, `runner.js:86-92`).
  - `+core, -git` reads as the group `core,`.
  - Shift reports do not record which skills a shift had.
- **No second opinion after a failure.** After a failed verify gate or a stall, the next shift sees the failing output and the handoff note, and nothing else. omp.sh has an advisor model that reviews the worker's turns; Shiftwork has none.

## Solution

Two features, both off until the config turns them on. Each can be measured before it reaches prompts.

- **Focus (code; with `focus.call`, plus one model call, design §3.14).**
  - **When:** each time the runner takes a ticket, after Jev and before the dual round and the worktree.
  - **What it picks:**
    - up to 2 skill groups, matched against a **skill catalog** read from `SKILL.md` frontmatter;
    - up to 6 **context pointers**: paths the ticket names, files that define the identifiers it names, resolved blockers, relevant ADRs, `CONTEXT.md`.
  - **What it writes:** the runner-owned **focus file** `.scratch/<feature>/focus/<NN>.md`.
  - **What the worker gets:** the pointers in every shift's prompt (at most 1200 characters), plus one line asking the shift to read what it needs and state which files it will change and how it will prove it.
  - A matched skill is only a pointer. It never preloads anything and never restricts the route.
- **Focus call (a model step before the work; the operator's choice, D8).**
  - **When:** with `focus.call` on, after code focus and before the first shift of a claim.
  - **What it does:** one short call (12 turns, 5 minutes) in a throwaway worktree reads the ticket and the code.
  - **What it writes:** the ticket's **approach** (one to five sentences: which files, how Verify proves it, what to watch for), up to six reads, and up to two skill groups.
  - **What the runner does with it:** validates the output into the focus file and points every worker shift at it.
  - **Reuse:** the result, even an empty one, is cached by its inputs: the ticket text above Comments, the ADR names, the skill catalog, the focus block's matching settings (`maxPointers`, `maxSkills`, `skills`) and `.shiftwork/shiftwork-focus.md`. So a reopen with unchanged inputs costs nothing. A call that errors or is stopped stores nothing.
  - **Safety:** the call runs in a throwaway worktree. Ticket edits are reverted and the ticket's branch and worktree are reset, and either drops the call's output. A STOP during the call stops the claim. A failed call leaves code focus on its own (design §3.14).
- **Advisor (a second model, between shifts).**
  - **When:** at an **advice point**, a place where the runner has already decided to start another shift. That is after a failed verify gate or frozen-path hit, after a stall handoff, and (opt-in) after a budget handoff.
  - **How:** one **advisor call** through the backend seam on its own tier, with its own provider slot and budget, like the review shift. The runner puts the facts in the prompt: ticket text, failing output, branch diff, last tool calls.
  - **What comes back:** at most three one-line **advice notes** (`critical`, `concern`; nits dropped) under `### Advice`. The next shift that actually works gets one line pointing at them.
  - **Guard:** before the call the runner commits the branch, pins HEAD and keeps the ticket's files. After it, it writes them back, rewinds the branch and discards worktree changes. So the advisor can never decide resolution (ADR-0003).
  - It works the same on all six backends.
- **Zero-cost fixes first.**
  - `tickets check` rejects unknown and comma-separated `**Skills:**` groups.
  - Plan shifts see the catalog.
  - `shiftwork skills` prints it.
  - Shift reports record the route's skill groups.
  - pi `swapModel` no longer stalls a shift that already settled. This bug turned up during the design.
- **Measurement.** `shadow` and a stable-hash `sample` record machine-readable arms (`- Focus:` on worker reports, `- Arm:` in advice blocks). `shiftwork reflect --ab` compares them.
- **Optional phase 3, only after the A/B shows a gain:**
  - a classifier skill pick;
  - read-only advisor routes;
  - live advice steered into running pi shifts, the closest to omp's per-turn advisor.

## How the request maps to the design

| The request | The design |
|---|---|
| Skills are picked for each ticket | Skill catalog plus matching by code; the ticket's `**Skills:**` line still wins. A classifier pick is optional phase 3 (ticket 15) |
| Context is picked | Up to 6 context pointers, as paths with reasons, never copied text (RESEARCH.md: pointers, not copies) |
| A preparation before the work | The focus call: a model reads the ticket and the code and writes the approach into the focus file. Each shift then checks it and states which files it will change before the first edit. Heavy preparation still has the research ticket (`Type: research`, gh-10) |
| An advisor like omp.sh | omp's severity levels, at most a few notes, emission guard, "weigh, don't obey", and an advisor-only instructions file. It runs between shifts on every backend. omp's per-turn live review comes only on pi, in optional phase 3 (decisions D10, D11) |

## New terms

Defined in `design.md` §2 and §11. Ticket 01 adds them to `CONTEXT.md`.

- **Focus**
- **Focus file**
- **Context pointer**
- **Focus call**
- **Approach**
- **Skill catalog**
- **Advisor**
- **Advisor call**
- **Advice point**
- **Advice note**

The severities are `critical`, `concern` and `nit`. "Blocker" is already the glossary's word for a ticket dependency.

## User Stories

1. As an operator, I want each shift pointed at the files, ADRs and skills its ticket is about, so that a fresh context spends fewer turns finding them.
2. As an operator, I want code focus to cost no model call, the focus call to be a separate setting, and both off until I turn them on, so that upgrading changes no prompt.
3. As an operator, I want the focus written to a file next to the ticket, so that I can see what a shift was pointed at.
3a. As an operator, I want a model that has read the code to write each ticket's approach before the first shift, so that the worker starts with an approach it can check instead of a blank page.
4. As a planning shift, I want to see the configured skill groups, so that the `**Skills:**` lines I write name real groups.
5. As an operator, I want `tickets check` to catch unknown or comma-separated skill groups, so that a typo doesn't send a ticket to needs-info at its first routing.
6. As an operator, I want a second model to look at a failed attempt before the next shift starts, so that a wrong assumption isn't repeated.
7. As an operator, I want advisor spend counted in the ticket budget and limited per call, per ticket and per run, so that it can't run away.
8. As an operator, I want the advisor unable to change the ticket, its branch or its worktree, so that only the verify gate decides resolution.
9. As an operator, I want shadow and sample modes and `reflect --ab`, so that I can see whether focus and the advisor help before I pay for them everywhere.
10. As an operator in dark-factory mode, I want ticket text imported from GitHub unable to turn either feature on, so that untrusted text can't start paid calls.

## Implementation Decisions

- **Insertion points:**
  - Focus: `workTicket` after `classifyUntyped` (design §3.1).
  - Advice points: after a failed gate (after the STOP check), and in the fresh-handoff branch (design §4.1).
- **Arms:** one precedence rule for both features.
  - A flag (`--no-focus`, `--no-advisor`), an absent block or `enabled: false` always gives off.
  - A ticket's `**Focus:**` / `**Advisor:**` line (`on|off|shadow`, bold form only) can narrow an enabled block or force `on` inside it.
  - This departs on purpose from the `**Dual:** yes` precedent (design §3.1).
- **Core stays backend-free (ADR-0004).**
  - Focus and the advice filter are pure modules: `focus.js`, `skills.js`, `advice.js`.
  - Symbol search, diff text, HEAD pin and rewind are workspace methods in `git.js`.
  - The advisor uses the backend seam.
- **Notes reach a fresh shift (ADR-0005).**
  - Resuming a finished CLI conversation is not used: it carries dead ends forward, and Claude reports cumulative cost after a resume.
  - Live input on CLI backends would need four different transports.
- **Advisor safety:**
  - The commit, pin, snapshot, restore, rewind and discard guard (design §4.3).
  - Notes are flattened to one line and quarantined (design §4.5).
  - If the undo fails, the claim ends at needs-info. This is the only place the advisor fails closed.
- **Spend:**
  - A per-call budget of 12 turns and 6 minutes.
  - `maxCalls: 3` per ticket, counted from the ticket's own `### Advice` headings, so the count survives a new claim.
  - `maxCallsPerRun: 20` per frontier pass, reserved before the first `await`.
  - The call is skipped when it would leave the next shift no room in the ticket budget.
- **Notes at a hard limit:** `runShift` gains `drainOnAbort` and reads on for up to 2 s after it aborts an advisor call, so a reply that is already on its way is kept (design §4.6, ticket 18).
- **Tests:** both features are off in raw and validated configs unless a test turns them on, so the positional fake-backend scripts keep their indexes (design §4.12).

## Decisions

The operator decided these on 2026-12-06. The full table, with what the design recommended, is in `design.md` §8.

- **D8: a model step that prepares each ticket. Chosen: yes**, as the focus call (design §3.14, ticket 19). The design had recommended code focus only.
- **D10, D11: when the advisor speaks. Chosen: between shifts**, as recommended. Live advice on pi stays optional phase 3, at the operator's call. Live input and resume on the CLI backends are not used.
- **D1, D4: in this repo. Chosen: both features fully on**, with no shadow or sample period (ticket 20). The design had recommended a sample. So `reflect --ab` has no control arm here until a `sample` is set.
- **Not asked; the recommended defaults stand:** D2, D3, D5, D6, D7, D12, D13, D14.
- **Still open: D9, adding `skillSources` to this repo.** Until it lists skills, neither code focus nor the focus call can point at skills here.

## Phases and tickets

- **Phase 0, zero spend:** 01-04.
- **Phase 1:**
  - focus: 05-08, then the focus call, 19;
  - the advisor at advice points: 18, 10, 09, 11, 12, 13;
  - turning both on in this repo: 20.
- **Phase 2, measurement:** 14.
- **Phase 3, optional:** 15-17, only when the operator moves them to ready-for-agent.

On 2026-12-07 the operator moved phases 0-2 (01-14, 18-20) to ready-for-agent. Phase 3 (15-17) stays `needs-triage`.

<!-- shiftwork:tickets:start -->
| NN | title | status | last route |
| -- | ----- | ------ | ---------- |
| 01 | Record focus and the advisor in CONTEXT.md and ADR-0008 | resolved |  |
| 02 | pi: an in-place swap continues a shift that already settled | resolved |  |
| 03 | Skill catalog, `shiftwork skills`, and the route's skill groups in shift reports | resolved |  |
| 04 | Skill groups for plan shifts, and `tickets check` validates Skills lines | resolved |  |
| 05 | Focus builder: context pointers and skill matches by code | resolved |  |
| 06 | Focus and advisor settings, and tracker support (head, focus file, snapshot and restore) | resolved |  |
| 07 | Focus in the runner: focus file, prompt section, report line | resolved |  |
| 08 | Focus: symbol pointers through git grep, dry-run column, docs | resolved |  |
| 09 | Advisor: config, arm, prompts and the note filter | resolved |  |
| 10 | Workspace: diff text, symbol search, HEAD pin and rewind | resolved |  |
| 11 | Advice point after a failed verify gate | resolved |  |
| 12 | Advice points on handoffs, and the advisor's limits | resolved |  |
| 13 | Advisor in the CLI and the guides | resolved |  |
| 14 | `shiftwork reflect --ab`: do focus and the advisor help | resolved |  |
| 15 | Skill pick by classifier, cached in the focus file (phase 3, optional) | needs-triage |  |
| 16 | Read-only advisor routes, decided before the backend starts (phase 3, optional) | needs-triage |  |
| 17 | Live advice on pi shifts (phase 3, optional) | needs-triage |  |
| 18 | runShift: tool events, a STOP text per request, and reading on after an abort | resolved |  |
| 19 | Focus call: a short model step writes the ticket's approach before work | resolved |  |
| 20 | Turn on focus (with the focus call) and the advisor in this repo | resolved |  |
<!-- shiftwork:tickets:end -->

## Out of Scope

- Resuming a finished conversation, or live input, on the CLI backends (D11).
- Counting the review shift in the ticket budget (D6), and `drainOnAbort` for review calls (design §7, risk 18).
- Relative `skillSources` paths inside backends (D12).
- Several named advisors, and advice on shifts that are going well (omp has both).

## Further Notes

- **Upstream facts** (`upstream-facts.md`):
  - Every CLI backend can resume a finished conversation by id: `claude -p --resume`, `codex exec resume`, `opencode run --session`, `grok -p --resume`, cursor `--resume`.
  - Live input mid-turn exists on pi today. Claude, Codex and OpenCode have it only through other transports: `--input-format stream-json`, `codex app-server` and the v2 API. Grok and Cursor have none.
  - The design uses neither (D11).
- **Precedents it follows:**
  - the review shift: its own tier, slot, budget and log slot;
  - dual shifts: run-state labels and log slots;
  - gh-9's "a separate node with a fresh context".
