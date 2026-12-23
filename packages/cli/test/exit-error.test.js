import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyError } from "../src/core/index.js";
import { createClaudeBackend } from "../src/claude-backend.js";
import { createCodexBackend } from "../src/codex-backend.js";
import { createCursorBackend } from "../src/cursor-backend.js";
import { createGrokBackend } from "../src/grok-backend.js";
import { createOpencodeBackend } from "../src/opencode-backend.js";
import { exitError } from "../src/spawn-agent.js";

// The runner keeps a shift's last error. A CLI that reports a provider limit in its stream and
// then exits non-zero must not have that limit replaced by its exit code and stderr tail: the
// runner would see no limit, cool nothing and count a failed attempt.

const STDERR = "Error: process exited\n    at main (cli.js:12:3)";

/** A CLI that prints `lines` as its JSON stream, writes STDERR and exits 1. */
async function failedShift(command, create, lines) {
	const binDir = await mkdtemp(join(tmpdir(), "sw-exit-bin-"));
	const cwd = await mkdtemp(join(tmpdir(), "sw-exit-"));
	await writeFile(
		join(binDir, command),
		`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("status")) { console.log("✓ Logged in as test@example.com"); process.exit(0); }
if (args.includes("--list-models")) { console.log("auto - Auto (default)"); process.exit(0); }
for (const line of ${JSON.stringify(lines)}) console.log(JSON.stringify(line));
process.stderr.write(${JSON.stringify(`${STDERR}\n`)});
process.exitCode = 1;
`,
	);
	await chmod(join(binDir, command), 0o755);
	try {
		const backend = create({ command, env: { PATH: `${binDir}:${process.env.PATH}`, CURSOR_API_KEY: "" } });
		const shift = await backend.startShift({ cwd, route: { model: "m", skills: { paths: [], preload: [], restricted: false } }, prompt: "Do the ticket.", systemPrompt: "You are a test worker." });
		const events = [];
		for await (const event of shift.events) {
			events.push(event);
			if (event.type === "end") break;
		}
		await shift.close?.();
		return events;
	} finally {
		await rm(binDir, { recursive: true, force: true });
	}
}

const cases = [
	["claude", createClaudeBackend, [{ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 3600 } }], "usage"],
	["codex", createCodexBackend, [{ type: "turn.failed", error: { message: "usage_limit_reached" } }], "usage"],
	["opencode", createOpencodeBackend, [{ type: "error", error: { message: "GoUsageLimitError: Go usage limit exceeded" } }], "usage"],
	["cursor-agent", createCursorBackend, [{ type: "error", message: "You've hit the rate limit for your plan." }], "rate"],
	["grok", createGrokBackend, [{ type: "error", message: "You've run out of credits. Purchase credits to keep using Grok Build." }], "quota"],
];

for (const [command, create, lines, kind] of cases) {
	test(`${command}: a limit reported in the stream is still the shift's last error after a non-zero exit`, { timeout: 30_000 }, async () => {
		const events = await failedShift(command, create, lines);

		const last = events.filter((e) => e.type === "error").at(-1);
		assert.ok(last, "an error event");
		assert.equal(classifyError(last.message)?.kind, kind, last.message);
		assert.match(last.message, /Error: process exited/, "the exit's own message is kept beside it");
		assert.deepEqual(events.at(-1), { type: "end", stopReason: "error" });
	});
}

test("exitError: the exit message alone without a stream error, or when it already says the same", () => {
	assert.equal(exitError(null, "codex exited with code 1"), "codex exited with code 1");
	assert.equal(exitError("usage limit reached", "fatal: usage limit reached (retry later)"), "fatal: usage limit reached (retry later)");
	assert.equal(exitError("usage limit reached", "codex exited with code 1"), "usage limit reached\ncodex exited with code 1");
});
