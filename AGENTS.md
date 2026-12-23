# Shiftwork

Autonomous coding agents working in shifts: a fresh context per ticket, and a handoff to another model when a budget or provider limit runs out. Design: `RESEARCH.md` (Ukrainian); vocabulary: `CONTEXT.md`; decisions: `docs/adr/`.

## Repo

- npm workspaces monorepo with two packages. `packages/cli` is the one published package, `shiftwork` (ADR-0009): the CLI (`bin`, `src`), the core (`src/core`, exported as `shiftwork/core`, no pi/OpenCode deps: it imports only `node:` modules and its own files, and `test/core/boundary.test.js` keeps it so) and the pi extension (`src/pi`, with its skill in `skills/`). `packages/opencode` is the `opencode-shiftwork` stub.
- Plain ESM JavaScript with hand-written `.d.ts` in the core and the CLI. The pi extension is TypeScript, loaded by pi directly. No build step.
- Release: raise `version` in `packages/cli/package.json` and `VERSION` in `packages/cli/src/core/index.js` together, refresh `package-lock.json`, and push to `main`. `.github/workflows/publish.yml` runs the tests and publishes every package whose version is not on npm yet.
- Tests use `node --test`. Run everything with `npm test` at the root.
- Node >= 22. No new runtime dependencies without a reason written in the ticket.

## Agent skills

### Issue tracker

Local markdown under `.scratch/<feature>/`, one file per ticket, with the Shiftwork lines `Type`/`Model`/`Skills`/`Budget`/`Verify`. See `docs/agents/issue-tracker.md`.

### Triage labels

The default five roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`), plus the runner's `claimed` and `resolved`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the root. See `docs/agents/domain.md`.
