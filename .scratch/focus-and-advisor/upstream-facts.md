> Collected on 2026-12-06 for the focus and advisor design (decision D11, tickets 16-17). Paths under `/private/tmp/...` were temporary local copies of upstream sources and docs; they are not kept. The upstream commits are named where cited.

# Upstream facts: can an advisor talk to a running shift, or continue a finished one?

**Scope and method.**
- Read-only. Nothing in the repo was changed.
- Installed on this machine:
  - `claude` 2.1.332
  - `opencode` v2.2.5
  - `omp` 19.4.3 (the omp.sh fork of pi)
- Not installed: `codex`, `cursor-agent`/`agent`, `grok`, `pi`.
- Read-only `--help` output was used for the installed CLIs. For the rest I used official docs and upstream source.
- Copies I fetched (scratch only):
  - `/private/tmp/claude-501/s/706776483432/scratchpad/design/upstream-src/`
    - `pi/`: earendil-works/pi @ `38884a8`, v1.8.0
    - `pi-v0.99.1/`
    - `omp/`: can1357/oh-my-pi @ `d3a4450`
    - `codex/`: openai/codex @ `57a86aa`
  - `/private/tmp/claude-501/s/706776483432/scratchpad/design/upstream-docs/`
    - Claude SDK and CLI reference, the OpenCode OpenAPI spec, Grok docs, archived Cursor docs.
- "Session" and "run" below are the upstream tools' own words for their stored conversation and their single agent loop. They are not Shiftwork terms.

---

## 1. Claude Code in `-p` mode

**Live input: yes, with `--input-format stream-json --output-format stream-json`.**
- Each stdin line is an `SDKUserMessage`: `{"type":"user","message":{"role":"user","content":…},"parent_tool_use_id":null}`.
- `--help`: `--input-format … "stream-json" (realtime streaming input)`.
- CLI reference example: `claude -p --input-format stream-json --output-format stream-json --verbose`.
- **Confirmed.**

**When a message is delivered depends on its `priority` field** (`claude-sdk-typescript.md:1792, 1811-1815`):
- `"next"` or no field: Claude reads it in the same turn, once the running tool calls finish. If the turn ends first, it starts the next turn. This matches pi's `steer`.
- `"later"`: held until the turn ends, then sent as a new turn. This matches pi's `follow_up`.
- `"now"`: interrupts the turn. With `origin:{kind:"human"}`, running shell commands, subagents and MCP calls move to the background instead.
- The streaming-input guide says the same: "A message you send during tool calls reaches Claude after those tool calls finish."
- `--max-turns` keeps a queued message queued; it then starts a new turn (`cli-reference.md:108`).
- **Confirmed.**

**Interrupting a turn.**
- The SDK's `interrupt()` sends an `interrupt` control request over stdin. Messages sent before it still reach Claude after the interrupted turn ends.
- `cancel_queued:true` drops them; this needs the `interrupt_cancel_queued_v1` capability (`claude-sdk-typescript.md:705, 954, 2181`).
- The docs mention "a client that drives the CLI's control protocol directly", but the raw stdin control format is otherwise documented only through the SDK.
- Writing the `control_request` lines without the SDK: **likely**.
- Whether a raw client must send `initialize` first: **unknown**.
  - The error `initialize_not_first` exists (`:2121`).
  - The CLI reference example sends no `initialize`.

**Lifecycle with streamed input.**
- One `result` line is emitted per turn.
- The process exits only after stdin closes and the last turn ends, plus a wait of up to 10 minutes for background work (headless doc, "Background tasks at exit").
- `--replay-user-messages` echoes your stdin messages back on stdout, as an acknowledgment.

**What Shiftwork needs for this (from code):**
- `spawn-agent.js:53` sets stdin to `"ignore"`. It would need a piped stdin.
- The claude mapper treats `result` as `end`, and the runner stops at the first `end` (`runner.js:2243`). With live input, `result` would have to mean "turn over", not "shift over", until the runner closes stdin.

**Resume a finished session: yes, `claude -p --resume <session_id> "<prompt>"`.**
- Headless doc: `session_id=$(claude -p … --output-format json | jq -r '.session_id'); claude -p "Continue that review" --resume "$session_id"`.
- `--resume` searches the current project, its git worktrees, then every project on the machine (`cli-reference.md:129`).
- `--fork-session` gives the resumed session a new id. Without it, the original id is reused.
- Sessions are saved today: `claude-backend.js:59-73` passes no `--no-session-persistence`. Only capturing the id is missing.
- **Confirmed.**

**Two resume caveats (confirmed):**
- **Cost.** After `--resume` or `--continue`, `total_cost_usd` is the whole conversation's total, earlier runs included (headless doc). The current mapper turns `result` into a `cost` event, so a resumed shift would count earlier spend twice.
- **System prompt.** It is recorded on the first request and reused on resume until compaction, even if the flags change (`cli-reference.md:176-180`). A resume cannot swap the worker prompt; an advisor note has to go in the user prompt.
- Also re-supply the temporary `--plugin-dir` and `--dangerously-skip-permissions` on resume (`claude-backend.js:59-71`).

**`--continue`: usable, but risky.**
- `claude -p --continue` loads the most recent conversation in the current directory, `-p` sessions included (`cli-reference.md:81`).
- A review shift in the same worktree could be "most recent". Use `--resume <id>`.
- **Confirmed.**

**What `system/init` carries** (`SDKSystemMessage`, `claude-sdk-typescript.md:2128-2166`):
- `session_id`, `uuid`, `cwd`, `model`, `tools`, `mcp_servers`, `permissionMode`, `slash_commands`, `skills`, `plugins`, `plugin_errors?`, `claude_code_version`, `capabilities?`.
- It is the first event unless hook or plugin-install events come before it (headless doc, "Read session metadata").
- `session_id` is also on `assistant` (`:1728`) and `result` (`:1862-1872`).
- The repo fixture has it too (`packages/cli/test/fixtures/claude-stream.jsonl:1`).
- Simpler option: choose the id up front with `--session-id <uuid>` (`--help`).
- **Confirmed.**

## 2. Codex CLI

**Resume: yes, `codex exec resume <SESSION_ID> "<prompt>"` or `codex exec resume --last "<prompt>"`.**
- Docs (developers.openai.com redirects to learn.chatgpt.com/docs/non-interactive-mode): Codex "reuses the session's working directory, workspace roots, and sandbox permissions."
- Source `codex-rs/exec/src/cli.rs:206, 238-266`:
  - The id is a UUID or a thread name.
  - `--last` filters by cwd unless `--all` is given.
  - `-` reads the prompt from stdin.
- Most exec flags are `global = true`, so they work after `resume`: `--json`, `-o`, `--output-schema`, `--ephemeral`, `--skip-git-repo-check` (`cli.rs:63-111`).
- Sessions are saved today: `codex-backend.js:65-74` passes no `--ephemeral`.
- **Confirmed.**

**Where the id appears.**
- The first `--json` line: `{"type":"thread.started","thread_id":"…"}`.
- It comes from `session_configured.thread_id` (`event_processor_with_jsonl_output.rs:420-421`).
- The official TS SDK stores `parsed.thread_id` and runs `codex exec … resume <threadId>` (`sdk/typescript/src/thread.ts:107`, `exec.ts:173-174`).
- The repo fixture shows it (`codex-stream.jsonl:1`).
- **Confirmed.**

**Live input: not with `codex exec`.**
- The prompt is read once, from argv or stdin (`cli.rs:113-116`).
- **Confirmed.**

**Live input: yes with `codex app-server`, which is a different transport.**
- JSON-RPC over stdio (JSONL), with an `initialize`/`initialized` handshake first.
- Methods:
  - `thread/start`
  - `thread/resume`: "reopen an existing thread by id"
  - `turn/start`
  - `turn/steer`: "append user input to the active in-flight turn … without creating a new turn"
  - `turn/interrupt`: ends the turn with `turn/completed` status `interrupted`
- Source: `docs learn.chatgpt.com/docs/app-server`. **Confirmed** that the methods exist.

**When a steer is delivered (from source):**
- The steered input is queued on the turn (`core/src/session/turn_input.rs:1089-1195`).
- It is rejected on review or compact turns, and when an `expectedTurnId` does not match (`:1129-1150`).
- It is drained into history before the next model request of the same turn (`core/src/session/turn.rs:545-567`).
- A step that carries a preempt token cancels the in-flight model request as soon as user input arrives (`turn.rs:2151-2156`, `input_queue.rs:424-446`). When steps carry that token is not documented.
- Delivery at the next model request: **likely**.
- Mid-stream preemption: **likely**, conditional.

## 3. OpenCode (installed v2.2.5)

**Resume: yes, `opencode run --session <id>`.**
- `--help`: "Session ID to continue, or to create if it does not exist".
- Also `--continue/-c` ("Continue the last session") and `--fork`.
- Whether `--continue` is scoped to the cwd: **unknown**.
- Whether a self-chosen id is accepted for "create": **unknown**.
- **Confirmed** for `--session`.

**Where the id appears.**
- `sessionID` is on every `--format json` line (`opencode-stream.jsonl:1-4`).
- **Confirmed.**

**Live input: yes, through the v2 server API.**
- The published OpenAPI spec (`opencode.ai/docs/openapi.json`, "Experimental HttpApi surface") has `POST /api/session/{sessionID}/prompt` with:
  - `delivery: "steer" | "queue"`. "steer delivers before the agent's next model call, even mid-work. queue waits until the agent finishes its current work… Sending defaults to steer."
  - `resume:false`: adds the message to the inbox without starting the agent.
- It "returns once the message is queued". On an idle session it starts the agent, so posting a prompt also continues a finished session in the server.
- Related endpoints:
  - `POST …/interrupt`: `resume=true` continues pending steer items.
  - `POST /api/experimental/session/{id}/wait`
  - `GET …/inbox`
  - `GET /api/experimental/session/{id}/log?follow`
- The installed binary contains `"/api/session/:sessionID/prompt"`, `/interrupt`, `/inbox` and `delivery:"steer"` (checked with `grep -a`).
- **Confirmed** for the API.

**Reaching the session a shift started.**
- `opencode run` connects to a shared **background service** by default (`--help`: `--standalone` "Run with a private server instead of the background service").
- `opencode api <METHOD path>` sends a request to "the running server".
- So the runner could post `opencode api POST /api/session/<sessionID>/prompt -d '{"text":…,"delivery":"steer"}'` into the session that `opencode run` created: **likely**.
- Whether the `opencode run` client keeps streaming while it processes a steered message, and when it exits: **unknown**.
- `opencode serve` (v2 API and web server, `--port`, `--hostname`, `--stdio`) is the self-hosted alternative.
- Old v1 paths such as `/session/:id/message`, `prompt_async` and `GET /event` are not in the v2 spec.

## 4. Cursor agent CLI

- **Product status.**
  - cursor.com/cli shows the banner "Cursor is now Grok Build" and an install script on x.ai.
  - Every `cursor.com/docs/cli/*` page returns 308 to `docs.grok.com/build/…`.
  - Current Cursor-specific docs no longer exist. Evidence below is from Wayback snapshots of 2026-07-10 and 2026-07-13. The docs name the command `agent`, not `cursor-agent`.
- **Resume.**
  - `--resume [chatId]`.
  - `--continue`, an alias for `--resume=-1`.
  - `agent resume` (latest chat), `agent ls`, and `agent create-chat` ("Create a new empty chat and return its ID"), which lets the runner create the id up front.
  - Source: archived `/docs/cli/reference/parameters`. **Likely** (archived, product being rebranded).
- **Session id.**
  - Archived `/docs/cli/reference/output-format`: `system/init` has `"session_id":"<uuid>"`. So do `assistant` events and `result` (`{…,"session_id","request_id"}`).
  - The repo fixture's `system/init` has no `session_id` (`cursor-stream.jsonl:1`). It was trimmed or recorded with an older version.
  - **Likely.**
- **Live input.**
  - None in `-p` mode: no `--input-format` in the archived flags.
  - A hidden `agent acp` mode exists ("Start ACP server mode (advanced, hidden command)"). The ACP limits in item 5 apply.
  - **Likely.**

## 5. Grok Build CLI (xAI)

- **Resume.**
  - `-r, --resume [<ID>]`, `-c, --continue`, `--fork-session`.
  - `-s, --session-id <UUID>` "Use a specific UUID for a new session"; it does not resume.
  - "Headless runs are saved as sessions… Sessions work the same in the TUI, headless mode, and over ACP."
  - The docs show `grok -p … --output-format json | jq -r '.sessionId'`, then `-r`.
  - Sources: `docs.grok.com/build/cli/reference.md:39-42`, `headless-scripting.md:19-27`, `features/sessions.md:5-23`.
  - **Confirmed.**
- **Session id.**
  - `.sessionId` in `--output-format json`.
  - Not present in the `streaming-json` fixture (`grok-stream.jsonl`, the `end` line has none).
  - Best option: the runner chooses it with `-s <uuid>`.
  - **Confirmed.**
- **Server or ACP mode.**
  - `grok agent stdio` runs Grok as an ACP agent: JSON-RPC over stdio with `initialize`, `authenticate`, `session/new`, `session/prompt`, and `session/update` notifications. No other server mode is documented.
  - Source: `headless-scripting.md:44-163`. **Confirmed.**
- **Live input over ACP.**
  - The ACP spec allows `session/cancel` during a turn. "Once a prompt turn completes, the Client may send another `session/prompt`."
  - The spec does not mention mid-turn steering or queuing.
  - Source: agentclientprotocol.com/protocol/prompt-turn.
  - So ACP gives "continue between turns" plus cancel, not steer: **confirmed**.
  - Whether Grok supports ACP `session/load`: **unknown**.

## 6. pi RPC

Primary evidence is upstream pi, which is what the repo drives (`@earendil-works/pi-coding-agent >=0.99.0`). I checked v1.8.0 and v0.99.1; both behave the same, except that `agent_settled` has no `aborted` flag in 0.99.1.

**When `steer` is delivered: after the current assistant message's tool calls all finish, before the next model call.**
- It does not interrupt or skip a running tool.
- The loop polls the steering list after `turn_end`; that is the only poll inside a running turn (`packages/agent/src/agent-loop.ts:296-305`).
- If the last message had no tool calls, a pending steer keeps pi's loop going.
- Docs: `rpc-commands.md:26, 48`.
- **Confirmed.**

**When `follow_up` is delivered: only when the loop would exit**, i.e. no tool calls and no steering left (`agent-loop.ts:310-317`; `rpc-commands.md:72`).
- **Confirmed.**

**A `prompt` sent after `agent_settled` starts a new pi run on the same process, with the same in-memory transcript.**
- Not streaming, so `_startRun` runs (`core/agent-session.ts:2200-2251, 1980-2025`). `--no-session` only disables the file.
- A prompt sent *while* `agent_settled` is being emitted is deferred and runs right after (`:2201-2204`).
- **Confirmed.**

**A `follow_up` or `steer` sent after `agent_settled` only enqueues; it starts no pi run.**
- Path: `_queueUserInput` → `_queueFollowUp`/`_queueSteer` → `agent.followUp`/`agent.steer` (`agent-session.ts:2388-2478`; `agent/src/agent.ts:307-315`).
- The response is `disposition:"queued"`. A test covers this on an idle session (`test/rpc-prompt-response-semantics.test.ts:371-403`).
- The message waits for the next pi run.
- Only extension-side `sendCustomMessage({triggerTurn:true})` and `sendUserMessage` start a pi run when idle (`agent-session.ts:2544-2549, 2595-2625`).
- **Confirmed.**

**Consequence for current code (likely race).**
- `swapModel` calls `client.followUp("Continue the ticket…")` (`pi-backend.js:233`). That works while the pi run is still streaming.
- If the in-place swap fires on the last turn and pi settles before the follow-up arrives:
  - the follow-up only enqueues;
  - the old-epoch `end` has already been dropped (`pi-backend.js:209`);
  - so the shift sits idle until the wall-clock limit.
- Fix: `client.prompt(text, undefined, "followUp")`. It enqueues while streaming and starts a pi run when idle (`agent-session.ts:2232-2248`).

**RPC `abort` alone, during a pi run: yes, `agent_settled` is emitted, and before the `abort` response.**
- What happens:
  - `abort()` sets `_agentRunAbortRequested` and aborts.
  - It then awaits idle. Idle is resolved inside `_emitAgentSettled`, which `_startRun` calls in its `finally` with `aborted:true` (v1.x).
  - rpc-mode answers only after that.
- Evidence: `agent-session.ts:2664-2674, 2017-2024, 1165-1187`; `modes/rpc/rpc-mode.ts:447-450`.
- With no pi run active, `abort` emits no `agent_settled`.
- Queued steer and follow-up messages are not cleared by abort; they wait for the next pi run. The docs wording "abort continues queued messages" (`rpc-commands.md:128`) is ambiguous.
- **Confirmed** for settle. **Likely** for the queue detail.

**Other pi facts.**
- `RpcClient` adds `--mode rpc` itself (`modes/rpc/rpc-client.ts:82`). **Confirmed.**
- An in-process extension can keep a pi run going: the `agent_before_settle` boundary returns `continue` (`agent-session.ts:2124-2146`).
- Resume after the process exits needs a saved session (`--session <id>`, `--session-id`, `--continue`; `cli/args.ts:356-363`). Shiftwork passes `--no-session`, so after exit: no.

**omp, the fork: divergent, not a drop-in for the pi backend.**
- It has no `agent_settled` frame; it uses `session_settled` and `prompt_result` (`omp docs/rpc.md:1110`).
- It adds provider "live steering" into the streaming response, plus `interruptMode: immediate` (a cooperative signal to foreground tools) (`omp docs/rpc.md:1317-1342`; `packages/agent/src/live-steering.ts:1-9`).
- It adds `abort_and_restore_queue` and `abort_and_deliver_queue` (`rpc.md:464-484`).
- The omp advisor's interrupt behaviour depends on these, so it cannot be copied one-to-one onto upstream pi.

## 7. Cheap one-shot model call from the cli package without pi

There is no in-repo path today without pi. Jev (`jev.js:52-70`) needs:
- pi located by `locatePi({root: config.pi.root})` (`pi-backend.js:16-58`; `dist/index.js` of `@earendil-works/pi-coding-agent`);
- its `ModelRuntime.create({refreshOnCreate:false, allowModelNetwork:false, authPath})`, with auth at `$PI_CODING_AGENT_DIR` or `~/.pi/agent/auth.json`;
- `getModelOfType("classifier", …)` for a catalog classifier model (default `typesafe/jev-latest`, `jev.js:17`), then `classify(model, {state:{task}, questions})`;
- the task text, capped at 16,000 characters (`jev.js:84`).

Any failure returns `null` (`jev.js:39-43`), so without pi the classifier quietly does nothing.

**New facts that settle the critic's open point:**
- pi classifier questions can be `choice`, `score` or `bool` (`packages/ai/src/types.ts:710-728`; also in v0.99.1).
  - A `bool` question per skill group would suit skill selection.
- `ClassifierResult.usage` carries cost (`types.ts:766-770`). Jev ignores it.
- `ModelRuntime` also has `complete` / `completeSimple` for plain chat completions (`core/model-runtime.ts:741, 788`).
  - That gives a pi-only one-shot advisor call. Confirmed in v1.8.0; not checked in 0.99.x.

**Options without pi.** Each would run through the existing `runAgent` helper (`spawn-agent.js:200-211`), which has a timeout and bounded output.

| Backend | Command | Confidence |
|---|---|---|
| Claude | `claude -p --tools "" --output-format json --json-schema '<schema>' --no-session-persistence --model <cheap> --max-budget-usd <x> "<prompt>"` | Confirmed (flags in local `--help`) |
| Codex | `codex exec --ephemeral --output-schema <file> -o <file> --sandbox read-only -m <m> "<prompt>"` | Likely (`cli.rs:63-111`) |
| OpenCode | `opencode run --format json -m <m> [--agent <no-tools agent>] "<prompt>"` | Likely |
| Grok | `grok -p --output-format json --no-plan --no-subagents --disable-web-search` | Likely |
| Cursor | `-p` with `--mode`/`--plan` | Likely |
| Ollama (local models only) | `POST /api/chat` through built-in `fetch`; `ollama.js` already calls Ollama's HTTP API for discovery | Likely |

Notes on these options:
- **Claude:** returns `structured_output` and `total_cost_usd`. `--bare` would start faster but needs `ANTHROPIC_API_KEY` (no OAuth).
- **Codex:** tools can only be limited by the sandbox, not removed.
- **OpenCode:** the v2 API also has `POST /api/session/{id}/generate` ("Generate text from session context"); its semantics are unknown.
- **Grok:** no structured output is documented.
- **Ollama:** no new dependency, but local models only.
- **All of them:** the current probes already run a tiny-prompt one-shot on every backend, but with tools enabled. For example, the claude probe passes `--dangerously-skip-permissions`.

---

## Summary table

| Backend | Live input into a running shift | Resume a finished session | How to get the session id |
|---|---|---|---|
| **pi** (RPC) | **Yes, today.** `steer` lands after the current tool calls, before the next model call. `follow_up` lands when pi would stop. Both are pointless after settle. *Confirmed* | **Same process only:** `prompt` after `agent_settled` starts a new pi run with the in-memory transcript (`follow_up`/`steer` only enqueue). After exit, no (`--no-session`). *Confirmed* | Not needed; `get_state.sessionId` if wanted |
| **claude** | **Yes, with a new transport:** `-p --input-format stream-json` on a piped stdin. `priority` `next`≈steer, `later`≈follow-up, `now`=interrupt. One `result` per turn. *Confirmed*; raw control requests *likely* | `claude -p --resume <id> "<prompt>"` (sessions already saved). Watch the cumulative `total_cost_usd` and the frozen system prompt. *Confirmed* | `system/init.session_id` (also on `assistant`/`result`), or set it up front with `--session-id <uuid>`. *Confirmed* |
| **codex** | No with `codex exec`. **Yes with `codex app-server`** (`turn/steer`, lands before the next model request; `turn/interrupt`). New transport. *Confirmed* exists; timing *likely* | `codex exec resume <thread_id> "<prompt>"` (or `--last`, cwd-scoped). *Confirmed* | `thread.started.thread_id`, the first JSONL line. *Confirmed* |
| **opencode** | **Yes, through the v2 API:** `POST /api/session/<id>/prompt` with `delivery:"steer"` (before the next model call, even mid-work) or `"queue"`. *Confirmed*. Reaching the `opencode run` session through the background service / `opencode api`: *likely*; `run` client lifecycle *unknown* | `opencode run --session <id> "<prompt>"`, or POST a prompt to the idle session. *Confirmed* | `sessionID` on every `--format json` line. *Confirmed* |
| **cursor** | No in `-p`. A hidden `agent acp` gives turn-by-turn input plus cancel only. *Likely* (product now Grok Build) | `--resume <chatId>` / `--continue`. *Likely* | `session_id` in `system/init`, `assistant`, `result` (archived docs; missing from the repo fixture), or `agent create-chat`. *Likely* |
| **grok** | No in `-p`. ACP `grok agent stdio`: a new `session/prompt` only after the turn completes, plus `session/cancel`. No steer. *Confirmed* | `grok -p --resume <id> "<prompt>"` (headless runs are saved). *Confirmed* | Choose it with `-s/--session-id <uuid>`, or read `.sessionId` from `--output-format json` (not in the streaming-json fixture). *Confirmed* |

**Findings to carry into the design:**
1. **Resume is available now on every CLI backend.** None of them disables session saving today. Only id capture or pre-assignment is missing.
2. **Mid-turn live input** exists only on pi (today), Claude (stream-json stdin), Codex (app-server) and OpenCode (v2 API). Cursor and Grok offer only "between turns".
3. **There is a latent `swapModel` follow-up race in `pi-backend.js:233`** (item 6).
4. **Claude resume reports cumulative cost.**
5. **omp is not RPC-compatible with the pi backend.**
