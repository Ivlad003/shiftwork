import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { compareTicketNumbers, formatTicketsTable, loadConfig, loadTrackerConfig, openRepoTracker } from "../src/core/index.js";
import { collectDashboardState, renderDashboard } from "../src/dashboard.js";
import { featureGraph } from "../src/graph.js";
import { reduceKey } from "../src/tui-controls.js";

// Audit finding 7: every reader of tickets lists what the runner works. The runner
// (`run --dry-run`, `openRepoTracker(root, config)`) is the reference; `status`, `tui --once`
// (the dashboard) and `graph` are checked against it in a repo with only `.scratch/`, one with
// only OpenSpec, and one with both where the config says `"tracker": "openspec"`.
// `/shift` in pi is checked in test/pi/shift-command.test.js.

const bin = fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));
const now = new Date("2026-12-23T12:00:00Z");

/** Run the CLI with its own empty pi agent dir: `{ code, stdout, stderr }`, never a throw. */
async function cli(agentDir, args) {
	return promisify(execFile)(process.execPath, [bin, ...args], { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } }).then(
		({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
		(error) => ({ code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
	);
}

const scratchTicket = (n, title, blockedBy = "None") => `# ${n}: ${title}\n\n**Blocked by:** ${blockedBy}\n\n**Status:** ready-for-agent\n\n- [ ] It works\n`;

/** A repo root with the given trackers, a config the runner loads, and an empty agent dir. */
async function repo({ scratch = false, openspec = false, config = {} } = {}) {
	const root = await mkdtemp(join(tmpdir(), "sw-readers-"));
	const agentDir = await mkdtemp(join(tmpdir(), "sw-readers-agent-"));
	if (scratch) {
		await mkdir(join(root, ".scratch", "legacy", "issues"), { recursive: true });
		await writeFile(join(root, ".scratch", "legacy", "issues", "01-first.md"), scratchTicket("01", "Legacy first"));
		await writeFile(join(root, ".scratch", "legacy", "issues", "02-second.md"), scratchTicket("02", "Legacy second", "01"));
	}
	if (openspec) {
		await mkdir(join(root, "openspec", "changes", "refund"), { recursive: true });
		await writeFile(join(root, "openspec", "changes", "refund", "proposal.md"), "# Refund\n\n## Why\n\nCustomers ask for their money back.\n");
		await writeFile(join(root, "openspec", "changes", "refund", "tasks.md"), "## 1. Refunds\n\n- [ ] 1.1 Add the refund endpoint\n- [ ] 1.2 Wire the refund button\n");
	}
	await mkdir(join(root, ".shiftwork"), { recursive: true });
	await writeFile(join(root, ".shiftwork", "shiftwork.json"), JSON.stringify({ model: "fake/model", ...config }));
	return { root, agentDir };
}

const SITUATIONS = [
	{ name: "only .scratch", make: () => repo({ scratch: true }), tickets: ["legacy/01", "legacy/02"], frontier: ["legacy/01"], features: ["legacy"], absent: "refund" },
	{ name: "only OpenSpec", make: () => repo({ openspec: true }), tickets: ["refund/1.1", "refund/1.2"], frontier: ["refund/1.1"], features: ["refund"], absent: "legacy" },
	{
		name: 'both, with "tracker": "openspec"',
		make: () => repo({ scratch: true, openspec: true, config: { tracker: "openspec" } }),
		tickets: ["refund/1.1", "refund/1.2"],
		frontier: ["refund/1.1"],
		features: ["refund"],
		absent: "legacy",
	},
];

const keyOf = (t) => `${t.feature}/${t.number}`;

/** What the runner would work: the tickets its tracker lists, and the frontier `run --dry-run` prints. */
async function runnerView({ root, agentDir }) {
	const tracker = await openRepoTracker(root, await loadConfig(root, agentDir));
	const dryRun = await cli(agentDir, ["run", "--dry-run", "--dir", root]);
	assert.equal(dryRun.code, 0, dryRun.stderr);
	const frontier = [...dryRun.stdout.matchAll(/^(\S+\/\S+) {2}type=/gm)].map((m) => m[1]);
	return { tickets: (await tracker.list()).map(keyOf), frontier };
}

for (const situation of SITUATIONS) {
	test(`${situation.name}: the runner is the reference`, async () => {
		const view = await runnerView(await situation.make());
		assert.deepEqual(view.tickets, situation.tickets);
		assert.deepEqual(view.frontier, situation.frontier);
	});

	test(`${situation.name}: status lists the runner's tickets and frontier`, async () => {
		const made = await situation.make();
		const runner = await runnerView(made);
		const { code, stdout, stderr } = await cli(made.agentDir, ["status", "--dir", made.root]);

		assert.equal(code, 0, stderr);
		const rows = [...stdout.matchAll(/^([→ ]) (\S+\/\S+) {2}\[/gm)];
		assert.deepEqual(rows.map((m) => m[2]), runner.tickets);
		assert.deepEqual(rows.filter((m) => m[1] === "→").map((m) => m[2]), runner.frontier);
	});

	test(`${situation.name}: tui --once shows the runner's frontier`, async () => {
		const made = await situation.make();
		const runner = await runnerView(made);
		const { code, stdout, stderr } = await cli(made.agentDir, ["tui", "--once", "--dir", made.root]);

		assert.equal(code, 0, stderr);
		const line = stdout.split("\n").find((l) => l.startsWith("Frontier: "));
		assert.equal(line, `Frontier: ${runner.frontier.join(" · ")} (${runner.frontier.length} ready of ${runner.tickets.length})`);
	});

	test(`${situation.name}: the dashboard state holds the runner's tickets and frontier`, async () => {
		const made = await situation.make();
		const runner = await runnerView(made);
		const state = await collectDashboardState(made.root, { now, agentDir: made.agentDir });

		assert.deepEqual(state.tickets.map(keyOf), runner.tickets);
		assert.deepEqual(state.frontier.map(keyOf), runner.frontier);
	});

	test(`${situation.name}: graph draws the runner's tickets, and none of the other tracker's`, async () => {
		const made = await situation.make();
		const runner = await runnerView(made);
		for (const feature of situation.features) {
			const { code, stdout, stderr } = await cli(made.agentDir, ["graph", feature, "--dir", made.root]);
			assert.equal(code, 0, stderr);
			const drawn = [...stdout.matchAll(/^ {2}t\w+\["(\S+) /gm)].map((m) => `${feature}/${m[1]}`);
			assert.deepEqual(drawn, runner.tickets.filter((key) => key.startsWith(`${feature}/`)));
		}
		const other = await cli(made.agentDir, ["graph", situation.absent, "--dir", made.root]);
		assert.equal(other.code, 1);
		assert.match(other.stderr, new RegExp(`${situation.absent}: no tickets found`));
	});
}

test("graph: an OpenSpec change is a chain of its tasks, each node id a plain word", async () => {
	const made = await repo({ openspec: true });
	const { code, stdout, stderr } = await cli(made.agentDir, ["graph", "refund", "--dir", made.root]);

	assert.equal(code, 0, stderr);
	assert.equal(stderr, "");
	const rows = stdout.split("\n");
	assert.ok(rows.includes('  t1_1["1.1 Add the refund endpoint · ready"]:::ready'), stdout);
	assert.ok(rows.includes('  t1_2["1.2 Wire the refund button · ready"]:::ready'), stdout);
	assert.ok(rows.includes("  t1_1 --> t1_2"), stdout);
});

test("featureGraph: dotted task numbers sort by their parts, 1.2 before 1.10", () => {
	const task = (number, blockedBy = []) => ({ feature: "c", number, title: `Task ${number}`, status: "ready-for-agent", blockedBy });
	const graph = featureGraph([task("1.10", ["1.2"]), task("2.1", ["1.10"]), task("1.2", ["1.1"]), task("1.1")], "c");

	const nodes = graph.split("\n").filter((row) => row.includes('["')).map((row) => row.trim().split("[")[0]);
	assert.deepEqual(nodes, ["t1_1", "t1_2", "t1_10", "t2_1"]);
	const edges = graph.split("\n").filter((row) => row.includes("-->")).map((row) => row.trim());
	assert.deepEqual(edges, ["t1_1 --> t1_2", "t1_2 --> t1_10", "t1_10 --> t2_1"]);
});

test("status and tui --once name the OpenSpec files when the OpenSpec tracker has no tasks", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-readers-empty-"));
	const agentDir = await mkdtemp(join(tmpdir(), "sw-readers-agent-"));
	await mkdir(join(root, "openspec", "changes"), { recursive: true });

	const status = await cli(agentDir, ["status", "--dir", root]);
	assert.equal(status.code, 0, status.stderr);
	assert.match(status.stdout, /^No tickets found in openspec\/changes\/<change>\/tasks\.md$/m);

	const frame = await cli(agentDir, ["tui", "--once", "--dir", root]);
	assert.equal(frame.code, 0, frame.stderr);
	assert.match(frame.stdout, /^Tickets: none \(openspec\/changes\/<change>\/tasks\.md\)$/m);
});

test("a config that does not load leaves the readers on the auto-detected tracker", async () => {
	// No model and no tier: the runner refuses this config, the readers still list the tickets.
	const made = await repo({ openspec: true });
	await writeFile(join(made.root, ".shiftwork", "shiftwork.json"), "{}");

	const status = await cli(made.agentDir, ["status", "--dir", made.root]);
	assert.equal(status.code, 0, status.stderr);
	assert.match(status.stdout, /→ refund\/1\.1/);
	const state = await collectDashboardState(made.root, { now, agentDir: made.agentDir });
	assert.deepEqual(state.frontier.map(keyOf), ["refund/1.1"]);
	const graph = await cli(made.agentDir, ["graph", "refund", "--dir", made.root]);
	assert.equal(graph.code, 0, graph.stderr);
});

test("a config that does not load still picks the tracker: with .scratch beside it, \"tracker\": \"openspec\" is honoured", async () => {
	// No model and no tier: the runner refuses this config; what it says of the tracker still holds.
	const made = await repo({ scratch: true, openspec: true });
	await writeFile(join(made.root, ".shiftwork", "shiftwork.json"), JSON.stringify({ tracker: "openspec" }));
	await assert.rejects(loadConfig(made.root, made.agentDir));
	assert.deepEqual(await loadTrackerConfig(made.root, made.agentDir), { tracker: "openspec" });

	const status = await cli(made.agentDir, ["status", "--dir", made.root]);
	assert.match(status.stdout, /→ refund\/1\.1/);
	assert.doesNotMatch(status.stdout, /legacy/);
	const state = await collectDashboardState(made.root, { now, agentDir: made.agentDir });
	assert.deepEqual([state.tracker, state.frontier.map(keyOf)], ["openspec", ["refund/1.1"]]);
	assert.equal((await cli(made.agentDir, ["graph", "refund", "--dir", made.root])).code, 0);
	assert.equal((await cli(made.agentDir, ["graph", "legacy", "--dir", made.root])).code, 1);

	// A file that is not JSON, or a tracker that is no tracker, picks nothing: the one on disk is read.
	await writeFile(join(made.root, ".shiftwork", "shiftwork.json"), "{ not json");
	assert.deepEqual(await loadTrackerConfig(made.root, made.agentDir), {});
	await writeFile(join(made.root, ".shiftwork", "shiftwork.json"), JSON.stringify({ tracker: "jira" }));
	assert.deepEqual(await loadTrackerConfig(made.root, made.agentDir), {});
	// A config that loads is given whole.
	await writeFile(join(made.root, ".shiftwork", "shiftwork.json"), JSON.stringify({ model: "fake/model", tracker: "scratch" }));
	assert.deepEqual(await loadTrackerConfig(made.root, made.agentDir), await loadConfig(made.root, made.agentDir));
});

test("ticket numbers sort part by part: the status table lists an OpenSpec task 1.2 before 1.10", () => {
	const numbers = ["1.10", "2.1", "1.2", "1.1", "1.11"];
	assert.deepEqual([...numbers].sort(compareTicketNumbers), ["1.1", "1.2", "1.10", "1.11", "2.1"]);
	assert.deepEqual(["10", "02", "1", "03"].sort(compareTicketNumbers), ["1", "02", "03", "10"]);
	const table = formatTicketsTable(numbers.map((number) => ({ number, title: `T${number}`, status: "ready-for-agent" })));
	assert.deepEqual([...table.matchAll(/^\| (\d[\d.]*) /gm)].map((m) => m[1]), ["1.1", "1.2", "1.10", "1.11", "2.1"]);
});

test("the TUI's a and o on an OpenSpec row open the change's own files, not the runner's state file", async () => {
	const made = await repo({ scratch: true, openspec: true, config: { tracker: "openspec" } });
	const state = await collectDashboardState(made.root, { now, agentDir: made.agentDir });
	const idle = { run: null, features: [], featureFilter: null, notice: null, dryRun: null };

	// a reads the file here, in the reader; o opens the same file in the browser page.
	for (const [key, type, where] of [["a", "read", ""], ["o", "annotate", " in the browser"]]) {
		const onChange = reduceKey(idle, key, state);
		assert.deepEqual(onChange.effects, [{ type, path: join("openspec", "changes", "refund", "proposal.md") }]);
		assert.equal(onChange.state.notice, `opening refund's proposal${where}…`);
		const onTask = reduceKey(reduceKey(idle, "down", state).state, key, state);
		assert.deepEqual(onTask.effects, [{ type, path: join(made.root, "openspec", "changes", "refund", "tasks.md") }]);
	}
});

test("dashboard: an OpenSpec task's details read its own section of .shiftwork.md, never another task's", async () => {
	const made = await repo({ scratch: true, openspec: true, config: { tracker: "openspec" } });
	await writeFile(
		join(made.root, "openspec", "changes", "refund", ".shiftwork.md"),
		[
			"# Shiftwork: refund",
			"",
			"## 1.1",
			"",
			"**Status:** needs-info",
			"",
			"### Shift 1 — pi fake/m1 (low)",
			"- Outcome: new attempt",
			"",
			"### Shift 2 — pi fake/m2 (medium)",
			"- Outcome: needs-info: which payment provider refunds go through",
			"",
			"## 1.2",
			"",
			"**Status:** ready-for-agent",
			"",
			"### Shift 1 — pi fake/other (high)",
			"- Outcome: new attempt",
			"",
		].join("\n"),
	);

	const first = await collectDashboardState(made.root, { now, agentDir: made.agentDir, view: { details: "refund/1.1" } });
	assert.equal(first.ticketDetails.ticket.title, "Add the refund endpoint");
	assert.equal(first.ticketDetails.shift[0], "### Shift 2 — pi fake/m2 (medium)");
	assert.equal(first.ticketDetails.reason, "which payment provider refunds go through");
	const frame = renderDashboard({ ...first, details: "refund/1.1" }).join("\n");
	assert.match(frame, /refund\/1\.1 · Add the refund endpoint · \? needs you/);
	assert.match(frame, /Reason: which payment provider refunds go through/);
	assert.match(frame, /Verify: openspec validate refund/);
	assert.doesNotMatch(frame, /fake\/other/);

	const second = await collectDashboardState(made.root, { now, agentDir: made.agentDir, view: { details: "refund/1.2" } });
	assert.deepEqual(second.ticketDetails.shift, ["### Shift 1 — pi fake/other (high)", "- Outcome: new attempt"]);
});

test("dashboard: an OpenSpec task with no .shiftwork.md yet opens its details without a report", async () => {
	const made = await repo({ openspec: true });

	const state = await collectDashboardState(made.root, { now, agentDir: made.agentDir, view: { details: "refund/1.2" } });
	assert.equal(state.ticketDetails.ticket.number, "1.2");
	assert.deepEqual(state.ticketDetails.shift, []);
	const frame = renderDashboard({ ...state, details: "refund/1.2" }).join("\n");
	assert.match(frame, /refund\/1\.2 · Wire the refund button · ⧗ waits 1\.1/);
	assert.match(frame, /Blocked by: 1\.1/);
	assert.doesNotMatch(frame, /Last shift report/);
});
