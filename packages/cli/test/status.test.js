import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const bin = fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));
const parallelRunState = fileURLToPath(new URL("./fixtures/parallel-run-state.json", import.meta.url));
const exec = async (args, env = {}) => {
	const agentDir = await mkdtemp(join(tmpdir(), "sw-agent-"));
	return promisify(execFile)(process.execPath, [bin, ...args], { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...env } });
};

async function repo(tickets) {
	const root = await mkdtemp(join(tmpdir(), "sw-cli-"));
	for (const [rel, body] of Object.entries(tickets)) {
		const [feature, file] = rel.split("/");
		await mkdir(join(root, ".scratch", feature, "issues"), { recursive: true });
		await writeFile(join(root, ".scratch", feature, "issues", file), body);
	}
	return root;
}

const t = (n, title, extra = "") => `# ${n}: ${title}\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n${extra}\n`;

test("status works with no tickets, no config and no state file", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-status-empty-"));
	const { stdout, stderr } = await exec(["status", "--dir", root]);

	assert.equal(stderr, "");
	assert.match(stdout, /No tickets found/);
	assert.match(stdout, /Active claims: none/);
	assert.match(stdout, /Cooldowns: none/);
});

test("status shows the frontier, active claims and cooldowns", async () => {
	const root = await repo({
		"f/01-a.md": t("01", "First"),
		"f/02-b.md": t("02", "Second"),
	});
	await mkdir(join(root, ".scratch", ".claims"), { recursive: true });
	await writeFile(
		join(root, ".scratch", ".claims", "f--01.lock"),
		JSON.stringify({ pid: process.pid, token: "test", at: new Date().toISOString() }),
	);
	await mkdir(join(root, ".shiftwork"), { recursive: true });
	await writeFile(
		join(root, ".shiftwork", "shiftwork-state.json"),
		JSON.stringify({ cooldowns: [{ provider: "fake/provider", until: new Date(Date.now() + 5 * 60 * 1000).toISOString(), kind: "rate" }] }),
	);

	const { stdout, stderr } = await exec(["status", "--dir", root]);

	assert.equal(stderr, "");
	assert.match(stdout, /→ f\/01/);
	assert.match(stdout, /f\/01.*pid\s+\d+.*age/);
	assert.match(stdout, /Active claims:\s*\n  f\/01\s+pid/);
	assert.match(stdout, /Cooldowns:\s*\n  fake\/provider \(rate\)/);
	assert.match(stdout, /remaining/);
});

test("status marks a paused feature and keeps its tickets off the frontier", async () => {
	const root = await repo({
		"a/01-a.md": t("01", "A"),
		"b/01-b.md": t("01", "B"),
	});
	await mkdir(join(root, ".scratch", "a"), { recursive: true });
	await writeFile(join(root, ".scratch", "a", "spec.md"), "# Spec: A\n\n**Status:** paused\n");

	const { stdout, stderr } = await exec(["status", "--dir", root]);

	assert.equal(stderr, "");
	assert.match(stdout, /\ba {2}⏸ paused/);
	assert.doesNotMatch(stdout, /→ a\/01/);
	assert.match(stdout, /→ b\/01/);
	assert.match(stdout, /1 ready of 2 tickets/);
});

test("status lists every running shift of a parallel: 2 run (fixture from a real run)", async () => {
	const root = await repo({
		"parallel/01-first.md": t("01", "First"),
		"parallel/02-second.md": t("02", "Second"),
	});
	const fixture = JSON.parse(await readFile(parallelRunState, "utf8"));
	// The fixture was captured while two shifts ran; this process stands in for the
	// runner pid so the child `status` process sees the run as live.
	for (const runner of fixture.runners) runner.pid = process.pid;
	await mkdir(join(root, ".shiftwork"), { recursive: true });
	await writeFile(join(root, ".shiftwork", "shiftwork-run.json"), JSON.stringify(fixture));

	const { stdout, stderr } = await exec(["status", "--dir", root]);

	assert.equal(stderr, "");
	assert.match(stdout, /Running shifts:\s*\n  parallel\/01\s+pid \d+\s+shift 1 · attempt 1 · fake\/m1/);
	assert.match(stdout, /  parallel\/02\s+pid \d+\s+shift 1 · attempt 1 · fake\/m1/);
});

test("status lists an advisor call as advisor call next to its ticket's worker shift", async () => {
	const root = await repo({ "f/01-a.md": t("01", "First") });
	await mkdir(join(root, ".shiftwork"), { recursive: true });
	const ticket = { feature: "f", number: "01", title: "First" };
	await writeFile(
		join(root, ".shiftwork", "shiftwork-run.json"),
		JSON.stringify({
			runners: [
				{
					pid: process.pid,
					running: true,
					workers: [
						{ ticket, attempt: 1, shift: 2, model: "fake/m1" },
						{ ticket, attempt: "advice", shift: "advice", model: "adv/a1" },
					],
				},
			],
		}),
	);

	const { stdout } = await exec(["status", "--dir", root]);

	assert.match(stdout, /Running shifts:\s*\n  f\/01\s+pid \d+\s+shift 2 · attempt 1 · fake\/m1\n  f\/01\s+pid \d+\s+advisor call · adv\/a1\n/);
	assert.doesNotMatch(stdout, /shift advice/);
});

test("status prints a per-feature table with last route", async () => {
	const root = await repo({
		"orch/01-a.md": `${t("01", "First")}\n## Comments\n\n### Shift 1 — fake fake/m1 (low)\n- Ended: ok\n`,
		"orch/02-b.md": t("02", "Second"),
		"other/01-c.md": t("01", "Other"),
	});

	const { stdout, stderr } = await exec(["status", "--dir", root]);

	assert.equal(stderr, "");
	assert.match(stdout, /orch[\s\S]*\|\s*NN\s*\|\s*title\s*\|\s*status\s*\|\s*last route\s*\|/);
	assert.match(stdout, /\|\s*01\s*\|\s*First\s*\|\s*ready-for-agent\s*\|\s*fake\/m1\s*\|/);
	assert.match(stdout, /\|\s*02\s*\|\s*Second\s*\|\s*ready-for-agent\s*\|\s*\|/);
	assert.match(stdout, /other[\s\S]*\|\s*01\s*\|\s*Other\s*\|\s*ready-for-agent\s*\|/);
});

test("status starts with the queue in one line, before the frontier and the table", async () => {
	const root = await repo({
		"f/01-base.md": t("01", "Base", "**Verify:** `npm test`"),
		"f/02-next.md": "# 02: Next\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n**Verify:** `npm test`\n",
		"f/03-ask.md": "# 03: Ask\n\n**Blocked by:** None (can start immediately)\n\n**Status:** needs-info\n",
		"g/01-done.md": "# 01: Done\n\n**Blocked by:** None (can start immediately)\n\n**Status:** resolved\n",
	});
	const { stdout } = await exec(["status", "--dir", root]);
	const lines = stdout.split("\n");
	assert.equal(lines[0], "4 tickets · 1 ready · 1 blocked · 1 needs-info · 1 resolved");
	assert.ok(stdout.indexOf("→ f/01") < stdout.indexOf("| NN | title |"), "the frontier comes before the tables");
	assert.doesNotMatch(stdout, /no Verify/, "every open ticket here has a Verify line");
});

test("status marks an open ticket with no Verify line, and says what the mark means once", async () => {
	const root = await repo({
		"f/01-bare.md": t("01", "Bare"),
		"f/02-checked.md": t("02", "Checked", "**Verify:** `npm test`"),
		"f/03-done.md": "# 03: Done\n\n**Blocked by:** None (can start immediately)\n\n**Status:** resolved\n",
	});
	const { stdout } = await exec(["status", "--dir", root]);
	assert.match(stdout, /^→ f\/01 {2}\[ready-for-agent\] {2}Bare {2}\(no Verify\)$/m);
	assert.match(stdout, /^→ f\/02 {2}\[ready-for-agent\] {2}Checked$/m);
	assert.doesNotMatch(stdout, /Done {2}\(no Verify\)/, "a resolved ticket needs no gate any more");
	assert.equal(stdout.split("\n").filter((line) => line.startsWith("(no Verify): the shift ends needs-info")).length, 1);
});

test("status says when a STOP file would end a run at once", async () => {
	const root = await repo({ "f/01-base.md": t("01", "Base") });
	assert.doesNotMatch((await exec(["status", "--dir", root])).stdout, /STOP file/);
	await writeFile(join(root, "STOP"), "stop\n");
	assert.match((await exec(["status", "--dir", root])).stdout, /STOP file in the repo root: a run stops at once while it is there \(delete STOP to run\)/);
});
