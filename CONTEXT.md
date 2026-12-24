# Shiftwork

Shiftwork works a queue of tickets with autonomous coding agents. Each ticket gets fresh context, and work passes from model to model when a budget or provider limit runs out.

## Language

### GitHub watch

**Dark-factory mode**:
The `shiftwork run --dark-factory` loop that polls GitHub, imports collaborators' issues, works the frontier and reports back, without an operator picking each ticket. See ADR-0006.
_Avoid_: autopilot, unattended mode

**Planning ticket**:
The first ticket of an imported GitHub feature (`01-plan.md`), which reads the issue and splits it into the tickets that follow.
_Avoid_: triage ticket, import ticket

**Reconcile step**:
The pass that reports imported features' progress back to their GitHub issues with comments, labels and closing, never deleting.
_Avoid_: sync, pushback

### Work

**Feature**:
A named body of work with one spec and a set of tickets, kept together in one directory of the tracker.
_Avoid_: epic, project

**Spec**:
The document describing what a feature must achieve, from the user's point of view.
_Avoid_: PRD, design doc

**Ticket**:
One vertical slice of a feature, small enough to finish in a single fresh context, with its own acceptance criteria.
_Avoid_: task, issue, job

**Blocker**:
A ticket that must be resolved before another ticket may start.
_Avoid_: dependency, prerequisite

**Frontier**:
The tickets that are ready for an agent and whose blockers are all resolved, outside **paused features**. The runner works it feature by feature: it stays on the current feature while that feature has a ready ticket.
_Avoid_: queue, backlog, next tasks

**Paused feature**:
A feature whose spec has `**Status:** paused` (`shiftwork feature pause`): none of its tickets is on the frontier until it is resumed.
_Avoid_: frozen, disabled feature

**Claim**:
A runner's exclusive hold on a ticket while it works on it, so no other runner takes the same ticket.
_Avoid_: lock, assignment

**Verify gate**:
The ticket's commands whose success, and nothing else, decides that the ticket is resolved.
_Avoid_: tests, checks, acceptance step

**Frozen path**:
A path a ticket's shifts may not change, so its verify gate measures what it measured before (a ticket's `**Frozen:**` globs plus the config's `frozen` list). A passing gate on a branch that changed one is a failed attempt.
_Avoid_: protected file, locked path

**Research rollback**:
An implementation shift ending with `<shiftwork:needs-research reason="…"/>`: the runner files a research ticket in the feature and blocks the ticket on it, once per ticket, with no human in between. A research ticket's own marker files nothing: it is needs-info.
_Avoid_: research request, escalation

**Focus**:
The skill groups and context pointers the runner picks for a ticket each time it takes it, before its first shift: by code and, when configured, with a focus call. Every shift of that claim is pointed at them. It never changes the route. See ADR-0008.
_Avoid_: preparation, prep, briefing, priming, warm-up

**Focus file**:
The runner-owned file `.scratch/<feature>/focus/<NN>.md` recording a ticket's focus, its approach when a focus call wrote one, and the hash of its inputs, for the operator and later claims. Only a focus call's record and, in phase 3, a classifier pick are read back from it, validated again.
_Avoid_: brief, context pack, primer, summary

**Context pointer**:
A repo path the focus names for a shift to read, with a reason of a few words, never the file's content.
_Avoid_: snippet, excerpt, attachment

**Focus call**:
One fresh-context exchange with a model, before a claim's first shift and in a throwaway worktree, that reads the ticket and the code and writes the ticket's approach, extra context pointers and skill picks; the runner validates them into the focus file. It takes no shift number. See ADR-0008.
_Avoid_: prep shift, focus session, focus run, briefing

**Approach**:
The one to five sentences a focus call writes on how to do a ticket: which files to change, how its Verify commands will prove it, what to watch for. Kept in the focus file and pointed at from every worker shift's prompt; weighed, never obeyed.
_Avoid_: plan, brief, strategy, recipe

### Execution

**Runner**:
The Shiftwork process that works the frontier until nothing is left or a limit stops it.
_Avoid_: orchestrator, daemon, loop

**Worker**:
One running shift of a parallel run: the runner works one ticket per worker, up to its `parallel` count.
_Avoid_: thread, job, child process

**Shared-state lock**:
The runner's short hold on `.shiftwork/shiftwork.lock` around every read-modify-write of the shared state — cooldowns, the run state, the spec table — so parallel shifts and a second runner never lose an update. Stale when the pid holding it is gone.
_Avoid_: mutex, semaphore, claim

**Backend**:
The agent program that carries out a shift: pi, Claude Code, Codex, OpenCode, Grok Build or Cursor.
_Avoid_: harness, engine, agent, provider

**Shift**:
A continuous stretch of work on one ticket by one model in one context.
_Avoid_: iteration, run, session

**Attempt**:
All the shifts on a ticket between two runs of its verify gate. An attempt fails when the gate fails.
_Avoid_: try, retry

**Landing conflict**:
A branch that no longer lands because a parallel ticket landed first: it is rebased onto the new target and its gate re-run, and a conflicting rebase is redone on top of it in a fresh worktree.
_Avoid_: merge clash, collision

**Review shift**:
One shift in a fresh context on its own tier, judging a ticket's change and ending with a verdict: accept, reopen or follow-up. A follow-up files one new ticket, and the review of that ticket files none. By default it runs on the unlanded branch, in the ticket's worktree, before anything lands; `review.when: "after-land"` moves it after the landing. It judges and changes nothing: before a landing only the commit it was given lands, and only when the verify gate passes on that commit after the verdict.
_Avoid_: code review, QA pass, checker

**Advisor**:
A second model, on its own tier, that the runner asks at an advice point for at most three advice notes for a ticket's next shift. It reads and decides nothing; the runner undoes what it changes. See ADR-0008.
_Avoid_: supervisor, watchdog, critic, reviewer, coach, copilot, orchestrator

**Advisor call**:
One fresh-context exchange with the advisor through the backend, with its own provider slot and budget. It takes no shift number and writes an `### Advice` block instead of a shift report.
_Avoid_: advisor session, advisor run, advisor review, consultation

**Advice point**:
A place between two shifts of one ticket where the runner may make an advisor call: after a failed verify gate or frozen-path hit, after a stall handoff and, when configured, after a budget handoff.
_Avoid_: checkpoint, hook, breakpoint, iteration

**Advice note**:
One note from an advisor call, with a severity of critical, concern or nit, recorded on one line under `### Advice` and pointed at from the next worker shift's prompt.
_Avoid_: advisory, finding, warning, hint; for the severity: blocker, level, priority

**Dual shift**:
A ticket's first round worked by two **candidate** shifts on two models, each in its own worktree and through its own verify gate, then combined by one **merge shift** when both pass. See ADR-0007.
_Avoid_: pair run, double run, race

**Handoff**:
Passing a ticket from one shift to the next, together with a handoff note. An **in-place handoff** keeps the context and swaps the model. A **fresh handoff** starts a new context.
_Avoid_: switch, transfer, failover

**Handoff note**:
The short written account in the ticket of what was done, what remains and what was learned, left for the next shift.
_Avoid_: summary, progress file

**Stall**:
A shift that keeps working without changing the code or its failures.
_Avoid_: loop, hang

### Models

**Provider**:
The vendor whose API serves a model, such as Anthropic, OpenAI, xAI, OpenRouter or OpenCode.
_Avoid_: backend, vendor account

**Tier**:
A named capability class of models with its own chain, usually quick, standard and premium (any name works, e.g. `local`).
_Avoid_: level, class, size

**Route**:
The backend, model, thinking level and skill set chosen for a shift.
_Avoid_: config, profile, preset

**Chain**:
The ordered list of models, from different providers, that a tier falls back through.
_Avoid_: fallback list, pool

**Annotation**:
A reader's typed mark on a markdown document for an agent to act on: a comment, a question, a delete, a verify, an unclear or a replace, with the lines and the quoted text it is about, or a note on the whole document. Made in the page `shiftwork annotate` opens, or in the TUI's reader.
_Avoid_: review (that is the review shift), review comment, feedback, markup, highlight

**Annotations block**:
The part of a document that holds its annotations: one block at its end between `<!-- shiftwork:annotations -->` markers, under `## Comments` in a ticket. An agent acts on an item and deletes it; an empty block is deleted. The same markers inside a fenced code block are an example of a block, not one.
_Avoid_: review file, sidecar, comments (those are a ticket's `## Comments`)

**Reader**:
The TUI's view of one markdown document, in place of a tab's list: its source lines, numbered, with its annotations under the lines they are about. Annotations are made there with the keyboard and written to the annotations block at once; it needs no server and no browser.
_Avoid_: viewer, pager, preview, annotate page (that is the browser page of `shiftwork annotate`)

**Embedding model**:
The model that turns text into vectors for the search by meaning of `shiftwork annotate`, named in the config's `embeddings`. It ranks places in the markdown files; it works no shift and is in no tier.
_Avoid_: RAG model, search model, model (alone, that is a shift's model)

**Skill group**:
A named set of skills that is granted together.
_Avoid_: bundle, pack

**Preloaded skill**:
A skill whose full instructions go into the shift's starting context, instead of being left for the model to load itself.
_Avoid_: inlined skill, forced skill

**Context gate**:
A command in the repo that assembles a skill's rules for one ticket, from the ticket's text, the files it touches and what the runner knows about the shift. Where a tier preloads such a skill, the runner runs the command and preloads the rules it gives.
_Avoid_: gate (that is the verify gate), dynamic skill, rules engine

**Skill catalog**:
The configured skill groups with each skill's name and description, read by code from the `SKILL.md` frontmatter of the skill sources.
_Avoid_: registry, skill index, manifest

### Limits

**Budget**:
A limit Shiftwork sets on a shift or a ticket: tokens, cost, turns, time, context fill or stalled turns. The **soft limit** asks the agent to write a handoff note; the **hard limit** ends the shift.
_Avoid_: quota, cap

**Provider limit**:
A limit imposed by the provider: a rate limit that clears in minutes, or a usage limit that clears in hours or at the next billing period.
_Avoid_: budget, quota error

**Cooldown**:
The period during which a provider is skipped by every runner after it hit a provider limit.
_Avoid_: ban, backoff
