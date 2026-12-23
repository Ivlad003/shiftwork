import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// `shiftwork status | head -1`: the reader takes what it wants and closes the pipe. That is a
// normal early end, not an error: no raw EPIPE on stderr, exit code 0 (so `set -o pipefail`
// passes). No shell here: the test is the reader, and closes its end after the first chunk.

const bin = fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));

/** Run the CLI, close its stdout after the first chunk, and wait for it to exit. */
async function closeEarly(args) {
	const agentDir = await mkdtemp(join(tmpdir(), "sw-agent-"));
	const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: ["ignore", "pipe", "pipe"] });
	let read = 0;
	let stderr = "";
	child.stdout.once("data", (chunk) => {
		read = chunk.length;
		child.stdout.destroy();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const [code, signal] = await new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (...result) => resolve(result));
	});
	return { code, signal, stderr, read };
}

test("status into a reader that closes early ends quietly with exit code 0", { timeout: 60_000 }, async () => {
	// Far more output than a pipe holds, so the CLI is still writing when the reader leaves.
	const root = await mkdtemp(join(tmpdir(), "sw-epipe-"));
	const issues = join(root, ".scratch", "big", "issues");
	await mkdir(issues, { recursive: true });
	const title = "A ticket with a title long enough to fill the pipe ".repeat(6).trim();
	for (let n = 1; n <= 400; n++) {
		const number = String(n).padStart(3, "0");
		await writeFile(join(issues, `${number}-ticket.md`), `# ${number}: ${title}\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n`);
	}

	const { code, signal, stderr, read } = await closeEarly(["status", "--dir", root]);

	assert.ok(read > 0, "the reader got nothing before it closed");
	assert.doesNotMatch(stderr, /EPIPE/);
	assert.equal(stderr, "");
	assert.equal(signal, null);
	assert.equal(code, 0);
});
