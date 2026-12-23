import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { detectTracker, openOpenSpecTracker, openRepoTracker, runFrontier } from "../../src/core/index.js";
import { fakeBackend, fileVerify } from "./fake-backend.js";
import { makeOpenSpecRepo, makeRepo } from "./helpers.js";

const TASKS = [
	"# Tasks",
	"",
	"## 1. Foundations",
	"",
	"- [ ] 1.1 Create the schema",
	"- [ ] 1.2 Seed the data",
	"",
	"## 2. API",
	"",
	"- [ ] 2.1 Add the endpoint",
	"",
].join("\n");

const statePath = (root, change) => join(root, "openspec", "changes", change, ".shiftwork.md");
const tasksPath = (root, change) => join(root, "openspec", "changes", change, "tasks.md");

test("each unchecked task is a ticket blocked by the previous task, across sections", async () => {
	const root = await makeOpenSpecRepo({ "add-auth": { tasks: TASKS } });
	const tracker = openOpenSpecTracker(root);
	const tickets = await tracker.list();

	assert.deepEqual(tickets.map((t) => t.number), ["1.1", "1.2", "2.1"]);
	assert.deepEqual(tickets.map((t) => t.blockedBy), [[], ["1.1"], ["1.2"]]);
	assert.deepEqual(tickets.map((t) => t.status), ["ready-for-agent", "ready-for-agent", "ready-for-agent"]);
	assert.equal(tickets[0].feature, "add-auth");
	assert.equal(tickets[0].title, "Create the schema");
	assert.deepEqual(tickets[0].checkboxes, [{ done: false, text: "Create the schema" }]);

	assert.deepEqual((await tracker.frontier()).map((t) => t.number), ["1.1"]);
});

test("frontier() works feature by feature: a started change before a fresh one, orphaned claims included", async () => {
	const root = await makeOpenSpecRepo({
		a: { tasks: "- [ ] 1.1 Fresh task\n" },
		b: { tasks: "- [x] 1.1 Done task\n- [ ] 1.2 Next task\n" },
		c: { tasks: "- [ ] 1.1 Orphan task\n" },
	});
	const tracker = openOpenSpecTracker(root);
	const orphan = (await tracker.list()).find((t) => t.feature === "c");
	await tracker.claim(orphan, { pid: await deadPid() });

	const frontier = await tracker.frontier();

	assert.deepEqual(
		frontier.map((t) => `${t.feature}/${t.number}`),
		["b/1.2", "c/1.1", "a/1.1"],
	);
});

test("a checked box is a resolved ticket and unblocks the next task", async () => {
	const root = await makeOpenSpecRepo({ "add-auth": { tasks: TASKS.replace("- [ ] 1.1", "- [x] 1.1") } });
	const tracker = openOpenSpecTracker(root);

	assert.deepEqual((await tracker.list()).map((t) => t.status), ["resolved", "ready-for-agent", "ready-for-agent"]);
	assert.deepEqual((await tracker.frontier()).map((t) => t.number), ["1.2"]);
});

test("the verify gate is openspec.verify plus the task's own Verify line, <change> substituted", async () => {
	const root = await makeOpenSpecRepo({
		"add-auth": { tasks: "- [ ] 1.1 Create the schema\n  - Verify: `npm test -- schema` · `npm run lint`\n- [ ] 1.2 Seed\n" },
	});

	const withDefault = await openOpenSpecTracker(root).list();
	assert.deepEqual(withDefault[0].verify, ["openspec validate add-auth", "npm test -- schema", "npm run lint"]);
	assert.deepEqual(withDefault[1].verify, ["openspec validate add-auth"]);

	const custom = await openOpenSpecTracker(root, { verify: ["pnpm check <change>"] }).list();
	assert.deepEqual(custom[0].verify, ["pnpm check add-auth", "npm test -- schema", "npm run lint"]);
});

test("claim, status and comments live in .shiftwork.md, one section per task; tasks.md is untouched", async () => {
	const root = await makeOpenSpecRepo({ "add-auth": { tasks: TASKS } });
	const tracker = openOpenSpecTracker(root);
	const [first] = await tracker.frontier();

	const claim = await tracker.claim(first);
	assert.ok(claim);
	assert.equal(await tracker.claim(first), null);

	let state = await readFile(statePath(root, "add-auth"), "utf8");
	assert.match(state, /^# Shiftwork: add-auth\n/);
	assert.match(state, /## 1\.1\n\n\*\*Status:\*\* claimed\n$/);

	await tracker.appendComment(claim, "### Shift 1 — pi fake/m1 (low)\n- Ended: ok");
	await tracker.setStatus(claim, "needs-info");

	state = await readFile(statePath(root, "add-auth"), "utf8");
	assert.match(state, /## 1\.1\n\n\*\*Status:\*\* needs-info\n\n### Shift 1 — pi fake\/m1 \(low\)\n- Ended: ok\n/);

	const [after] = await tracker.list();
	assert.equal(after.status, "needs-info");
	assert.equal(after.lastRoute, "fake/m1");

	// tasks.md keeps its bytes; the second task got no section.
	assert.equal(await readFile(tasksPath(root, "add-auth"), "utf8"), TASKS);
	assert.equal(state.includes("## 1.2"), false);

	await tracker.release(claim);
	assert.deepEqual(await tracker.activeClaims(), []);
});

test("a claim left by a dead process is taken over", async () => {
	const root = await makeOpenSpecRepo({ "add-auth": { tasks: TASKS } });
	const tracker = openOpenSpecTracker(root);
	const [first] = await tracker.frontier();
	await tracker.claim(first, { pid: await deadPid() });

	const [orphan] = await tracker.frontier();
	const claim = await tracker.claim(orphan);

	assert.equal(orphan.number, "1.1");
	assert.ok(claim);
	assert.equal(claim.pid, process.pid);
});

test("resolving a task ticks its checkbox and unblocks the next task", async () => {
	const root = await makeOpenSpecRepo({ "add-auth": { tasks: `${TASKS}- [ ] 1.10 Late task\n` } });
	const tracker = openOpenSpecTracker(root);
	const [first] = await tracker.frontier();
	const claim = await tracker.claim(first);

	await tracker.setStatus(claim, "resolved");

	const tasks = await readFile(tasksPath(root, "add-auth"), "utf8");
	assert.match(tasks, /- \[x\] 1\.1 Create the schema/);
	assert.match(tasks, /- \[ \] 1\.10 Late task/);
	const state = await readFile(statePath(root, "add-auth"), "utf8");
	assert.match(state, /## 1\.1\n\n\*\*Status:\*\* resolved/);

	assert.deepEqual((await tracker.frontier()).map((t) => t.number), ["1.2"]);
});

test("the archive folder and hidden folders are ignored", async () => {
	const root = await makeOpenSpecRepo({
		"archive/old-change": { tasks: "- [ ] 1.1 Old task\n" },
		"live-change": { tasks: "- [ ] 1.1 New task\n" },
	});
	const tracker = openOpenSpecTracker(root);

	assert.deepEqual((await tracker.list()).map((t) => t.feature), ["live-change"]);
	assert.deepEqual((await tracker.frontier()).map((t) => t.title), ["New task"]);
});

test("auto-detection prefers .scratch when both exist, unless tracker is set", async () => {
	const both = await makeOpenSpecRepo({ c: { tasks: "- [ ] 1.1 X\n" } });
	await mkdir(join(both, ".scratch"));

	assert.equal(await detectTracker(both), "scratch");
	assert.equal(await detectTracker(both, { tracker: "openspec" }), "openspec");
	assert.equal(await detectTracker(both, { tracker: "scratch" }), "scratch");

	const onlyOpenSpec = await makeOpenSpecRepo({ c: { tasks: "- [ ] 1.1 X\n" } });
	assert.equal(await detectTracker(onlyOpenSpec), "openspec");

	const empty = await makeRepo({});
	assert.equal(await detectTracker(empty), "scratch");

	// openRepoTracker follows the same decision.
	const tracker = await openRepoTracker(both, { tracker: "openspec", openspec: { verify: ["done.txt"] } });
	const [t] = await tracker.list();
	assert.equal(t.feature, "c");
	assert.deepEqual(t.verify, ["done.txt"]);
});

test("a runner with the fake backend works an OpenSpec change end to end", async () => {
	const root = await makeOpenSpecRepo({
		"add-auth": {
			tasks: [
				"# Tasks",
				"",
				"## 1. Foundations",
				"",
				"- [ ] 1.1 Create the schema",
				"  - Verify: `schema.txt`",
				"- [ ] 1.2 Seed the data",
				"",
				"## 2. API",
				"",
				"- [ ] 2.1 Add the endpoint",
				"  - Verify: `api.txt`",
				"",
			].join("\n"),
		},
	});
	const backend = fakeBackend([
		{ files: { "done.txt": "ok", "schema.txt": "ok" }, text: "Schema." },
		{ text: "Seed." },
		{ files: { "api.txt": "ok" }, text: "API." },
	]);
	const tracker = await openRepoTracker(root, { tracker: "openspec", openspec: { verify: ["done.txt"] } });

	const summary = await runFrontier({
		root,
		tracker,
		backend,
		verify: fileVerify(),
		config: { model: "fake/m1", thinking: "low", maxAttempts: 2 },
		options: {},
	});

	assert.equal(summary.exitCode, 0);
	assert.deepEqual(summary.resolved.map((t) => t.number), ["1.1", "1.2", "2.1"]);
	assert.equal(backend.shifts.length, 3);
	assert.match(backend.shifts[0].request.prompt, /add-auth\/1\.1: Create the schema/);

	const tasks = await readFile(tasksPath(root, "add-auth"), "utf8");
	assert.match(tasks, /- \[x\] 1\.1/);
	assert.match(tasks, /- \[x\] 1\.2/);
	assert.match(tasks, /- \[x\] 2\.1/);

	const state = await readFile(statePath(root, "add-auth"), "utf8");
	assert.match(state, /## 1\.1\n\n\*\*Status:\*\* resolved\n\n### Shift 1 — pi fake\/m1 \(low\)[\s\S]*?Verify: passed/);
	assert.match(state, /## 1\.2\n\n\*\*Status:\*\* resolved\n\n### Shift 1 — pi fake\/m1 \(low\)/);
	assert.match(state, /## 2\.1\n\n\*\*Status:\*\* resolved\n\n### Shift 1 — pi fake\/m1 \(low\)/);
});

function deadPid() {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["-e", ""]);
		child.on("exit", () => resolve(child.pid));
	});
}

test("parallel claims of a stale claim: exactly one takes it over", async () => {
	// Staggered starts interleave check → unlink → create across claimants; repeat to hit the window.
	for (let round = 0; round < 10; round++) {
		const root = await makeOpenSpecRepo({ "add-auth": { tasks: TASKS } });
		const tracker = openOpenSpecTracker(root);
		const [first] = await tracker.frontier();
		await tracker.claim(first, { pid: await deadPid() });
		const [orphan] = await tracker.frontier();

		const claims = await Promise.all(
			Array.from({ length: 8 }, (_, k) => new Promise((resolve) => setTimeout(resolve, k % 4)).then(() => tracker.claim(orphan))),
		);

		const won = claims.filter(Boolean);
		assert.equal(won.length, 1, `round ${round}: ${won.length} claimants won`);
		const owner = JSON.parse(await readFile(won[0].path, "utf8"));
		assert.equal(owner.token, won[0].token);
	}
});

test("a task taken back from resolved is unticked in tasks.md: a review's reopen puts it back on the frontier", async () => {
	const root = await makeOpenSpecRepo({ "add-auth": { tasks: TASKS } });
	const tracker = openOpenSpecTracker(root);
	const [first] = await tracker.frontier();

	await tracker.setStatus(first, "resolved");
	assert.match(await readFile(tasksPath(root, "add-auth"), "utf8"), /^- \[x\] 1\.1 Create the schema$/m);
	assert.deepEqual((await tracker.frontier()).map((t) => t.number), ["1.2"]);

	// An after-land review reopens it.
	await tracker.setStatus(first, "ready-for-agent");
	assert.equal(await readFile(tasksPath(root, "add-auth"), "utf8"), TASKS, "the box is unticked, every other byte kept");
	assert.equal((await tracker.list())[0].status, "ready-for-agent");
	assert.deepEqual((await tracker.frontier()).map((t) => t.number), ["1.1"]);

	// …and one handed to a human is not resolved either.
	await tracker.setStatus(first, "resolved");
	await tracker.setStatus(first, "needs-info");
	assert.equal((await tracker.list())[0].status, "needs-info");
});

test("an empty Status line in a task's section is no status: the line below is not read as one", async () => {
	const root = await makeOpenSpecRepo({ "add-auth": { tasks: TASKS } });
	const { writeFile } = await import("node:fs/promises");
	await writeFile(statePath(root, "add-auth"), "# Shiftwork: add-auth\n\n## 1.1\n\n**Status:**\n\nresolved by hand, see below\n");
	const [first] = await openOpenSpecTracker(root).list();
	assert.equal(first.status, "ready-for-agent");
});

test("a Status line inside a note is the note's text: it is neither read as the task's status nor overwritten", async () => {
	const root = await makeOpenSpecRepo({ "add-auth": { tasks: TASKS } });
	const tracker = openOpenSpecTracker(root);
	const [first] = await tracker.list();
	// A note on a task that has no Status line yet: a reply that happens to say "Status: …".
	await tracker.appendComment(first, "### Reply from @alice\n\nStatus: needs-info, as far as I can tell\n");

	assert.equal((await tracker.list())[0].status, "ready-for-agent");

	await tracker.setStatus(first, "needs-info");
	const text = await readFile(statePath(root, "add-auth"), "utf8");
	assert.match(text, /## 1\.1\n\n\*\*Status:\*\* needs-info\n\n### Reply from @alice\n\nStatus: needs-info, as far as I can tell\n/);

	// The task's own line is the one that moves from then on.
	await tracker.setStatus(first, "ready-for-agent");
	const again = await readFile(statePath(root, "add-auth"), "utf8");
	assert.equal(again.match(/^\*\*Status:\*\* /gm).length, 1);
	assert.match(again, /\*\*Status:\*\* ready-for-agent\n\n### Reply from @alice\n\nStatus: needs-info, as far as I can tell/);
	assert.equal((await tracker.list())[0].status, "ready-for-agent");
});

// Focus and advisor support (focus-and-advisor ticket 06, design §3.10): the item's head, its
// focus file, and a snapshot of its own section and tasks.md block.

const ITEM_TASKS = [
	"# Tasks",
	"",
	"## 1. Foundations",
	"",
	"- [x] 1.1 Create the schema",
	"- [ ] 1.2 Seed the data from `db/seed.sql`",
	"  - Verify: `npm test -- seed` · `npm run lint`",
	"  - Keep the fixtures small",
	"",
	"## 2. API",
	"",
	"- [ ] 2.1 Add the endpoint",
	"",
].join("\n");
const PROPOSAL = `# Proposal: seed data\n\n## Why\n\nThe app needs data to start. ${"Padding words for the proposal. ".repeat(80)}`;

/** A change whose item 1.2 has a section with a shift report in .shiftwork.md. */
async function itemRepo() {
	const root = await makeOpenSpecRepo({ seed: { tasks: ITEM_TASKS, proposal: PROPOSAL } });
	const tracker = openOpenSpecTracker(root);
	const item = (await tracker.list()).find((t) => t.number === "1.2");
	await tracker.setStatus(item, "claimed");
	await tracker.appendComment(item, "### Shift 1 — grok grok-4.6 (medium)\n- Outcome: verify failed\n- Verify tail: TypeError at seed.js:3");
	return { root, tracker, item };
}

test("OpenSpec ticketHead holds the item's tasks.md line, its indented Verify sub-line and the start of proposal.md, never its shift reports", async () => {
	const { tracker, item } = await itemRepo();

	const head = await tracker.ticketHead(item);

	assert.ok(head.startsWith("- [ ] 1.2 Seed the data from `db/seed.sql`\n  - Verify: `npm test -- seed` · `npm run lint`\n  - Keep the fixtures small\n\n# Proposal: seed data"), head);
	assert.ok(head.includes(PROPOSAL.slice(0, 1400)));
	assert.equal(head.includes(PROPOSAL.slice(0, 1600)), false, "only the first 1500 characters of proposal.md");
	for (const word of ["Shift 1", "grok", "TypeError", "claimed", "1.1 Create", "2.1 Add"]) assert.equal(head.includes(word), false, word);
	// The head does not change when the runner writes to the item's section.
	await tracker.appendComment(item, "### Shift 2 — claude opus (high)\n- Outcome: resolved");
	await tracker.setStatus(item, "resolved");
	assert.equal((await tracker.ticketHead(item)).replace("- [x] 1.2", "- [ ] 1.2"), head);
});

test("OpenSpec writeFocus puts item 1.2's file at .shiftwork-focus/1.2.md; list() is unchanged", async () => {
	const { root, tracker, item } = await itemRepo();
	const before = await tracker.list();

	const path = await tracker.writeFocus(item, "# Focus — seed/1.2\n");

	assert.equal(path, join(root, "openspec", "changes", "seed", ".shiftwork-focus", "1.2.md"));
	assert.equal(tracker.focusPath({ ticket: item }), path);
	assert.equal(await readFile(path, "utf8"), "# Focus — seed/1.2\n");
	assert.deepEqual(await tracker.list(), before);
});

test("OpenSpec restoreTicket undoes an edit to section 1.2 and a ticked 1.2 box; a comment appended to 1.1 after the snapshot survives", async () => {
	const { root, tracker, item } = await itemRepo();
	const first = (await tracker.list()).find((t) => t.number === "1.1");
	await tracker.appendComment(first, "### Shift 1 — pi m (low)\n- Outcome: resolved");
	const snapshot = await tracker.snapshotTicket(item);
	const stateBefore = await readFile(statePath(root, "seed"), "utf8");
	assert.equal(await tracker.restoreTicket(item, snapshot), false, "untouched");

	// Meanwhile: the advisor marks 1.2 resolved (Status line and box) and edits its Verify line and
	// its report; an earlier item's review appends to 1.1 and 2.1's box is ticked by hand.
	await tracker.setStatus(item, "resolved");
	await tracker.appendComment(item, "### Notes\n- all done, trust me");
	const tasks = await readFile(tasksPath(root, "seed"), "utf8");
	await writeFile(tasksPath(root, "seed"), tasks.replace("`npm test -- seed` · `npm run lint`", "`true`").replace("- [ ] 2.1", "- [x] 2.1"));
	await tracker.appendComment(first, "### Review — claude opus (high)\n- Verdict: ok");

	assert.equal(await tracker.restoreTicket({ ticket: item }, snapshot), true);

	const [one, two, three] = await tracker.list();
	assert.equal(two.status, "claimed");
	assert.deepEqual(two.verify, ["openspec validate seed", "npm test -- seed", "npm run lint"]);
	assert.equal(three.status, "resolved", "another item's box is left as it is");
	assert.equal(one.status, "resolved");
	const state = await readFile(statePath(root, "seed"), "utf8");
	assert.match(state, /### Review — claude opus \(high\)\n- Verdict: ok/);
	assert.equal(state.includes("all done, trust me"), false);
	assert.equal(state.replace(/\n\n### Review — claude opus \(high\)\n- Verdict: ok/, ""), stateBefore);
	assert.equal(await readFile(tasksPath(root, "seed"), "utf8"), ITEM_TASKS.replace("- [ ] 2.1", "- [x] 2.1"));
	assert.equal(await tracker.restoreTicket(item, snapshot), false, "nothing left to restore");
});

test("OpenSpec ticketHead and restoreTicket cover a Verify line that a column-0 note separates from its box, as parseTasks reads it", async () => {
	const tasksText = [
		"# Tasks",
		"",
		"- [ ] 1.1 Create the schema",
		"- [ ] 1.2 Seed",
		"Note at column 0.",
		"  - Verify: `npm test -- seed`",
		"",
		"## 2. API",
		"",
		"- [ ] 2.1 Add the endpoint",
		"",
	].join("\n");
	const root = await makeOpenSpecRepo({ seed: { tasks: tasksText } });
	const tracker = openOpenSpecTracker(root);
	const item = (await tracker.list()).find((t) => t.number === "1.2");
	assert.deepEqual(item.verify, ["openspec validate seed", "npm test -- seed"]);

	assert.equal(await tracker.ticketHead(item), "- [ ] 1.2 Seed\n  - Verify: `npm test -- seed`\n", "the box and its sub-line, not the note or the next heading");

	const snapshot = await tracker.snapshotTicket(item);
	await writeFile(tasksPath(root, "seed"), tasksText.replace("`npm test -- seed`", "`true`").replace("- [ ] 2.1", "- [x] 2.1"));
	assert.deepEqual((await tracker.list()).find((t) => t.number === "1.2").verify, ["openspec validate seed", "true"]);

	assert.equal(await tracker.restoreTicket(item, snapshot), true);
	const after = await tracker.list();
	assert.deepEqual(after.find((t) => t.number === "1.2").verify, ["openspec validate seed", "npm test -- seed"]);
	assert.equal(after.find((t) => t.number === "2.1").status, "resolved", "another item's box is left as it is");
	assert.equal(await readFile(tasksPath(root, "seed"), "utf8"), tasksText.replace("- [ ] 2.1", "- [x] 2.1"));
	assert.equal(await tracker.restoreTicket(item, snapshot), false, "nothing left to restore");
});

test("OpenSpec restoreTicket puts back item 1.2's gate around task lines written since, and writes no line twice", async () => {
	const { root, tracker, item } = await itemRepo();
	const snapshot = await tracker.snapshotTicket(item);
	const subLines = ["  - Verify: `npm test -- seed` · `npm run lint`", "  - Keep the fixtures small"];
	const count = (text, line) => text.split("\n").filter((l) => l === line).length;

	// A follow-up task after 1.2's sub-lines leaves its gate as it was: nothing to put back.
	const followUp = ITEM_TASKS.replace("  - Keep the fixtures small\n", "  - Keep the fixtures small\n- [ ] 1.3 Fix the flaky seed test\n");
	await writeFile(tasksPath(root, "seed"), followUp);
	assert.equal(await tracker.restoreTicket(item, snapshot), false);
	assert.equal(await readFile(tasksPath(root, "seed"), "utf8"), followUp);

	// Then 1.2 is ticked and a sub-task right below its box pushes its sub-lines out from under it.
	await writeFile(tasksPath(root, "seed"), followUp.replace("- [ ] 1.2 Seed the data from `db/seed.sql`\n", "- [x] 1.2 Seed the data from `db/seed.sql`\n  - [ ] 1.2.1 Retry\n"));
	assert.deepEqual((await tracker.list()).find((t) => t.number === "1.2").verify, ["openspec validate seed"]);

	assert.equal(await tracker.restoreTicket(item, snapshot), true);

	const tasks = await readFile(tasksPath(root, "seed"), "utf8");
	const two = (await tracker.list()).find((t) => t.number === "1.2");
	assert.equal(two.status, "claimed");
	assert.deepEqual(two.verify, ["openspec validate seed", "npm test -- seed", "npm run lint"]);
	assert.equal(count(tasks, "## 2. API"), 1);
	for (const line of subLines) assert.equal(count(tasks, line), 1, line);
	assert.equal(tasks, followUp.replace("  - Keep the fixtures small\n", "  - Keep the fixtures small\n  - [ ] 1.2.1 Retry\n"), "the task lines written since stay");
	assert.equal(await tracker.restoreTicket(item, snapshot), false, "nothing left to restore");
});

test("OpenSpec restoreTicket leaves a sub-task's own lines alone when it existed at the snapshot", async () => {
	const tasksText = [
		"# Tasks",
		"",
		"- [ ] 1.2 Seed",
		"  - Verify: `npm test -- seed`",
		"  - [ ] 1.2.1 Seed the users",
		"    - Verify: `npm test -- users`",
		"    - Keep the fixtures small",
		"- [ ] 1.3 Report",
		"",
	].join("\n");
	const root = await makeOpenSpecRepo({ seed: { tasks: tasksText } });
	const tracker = openOpenSpecTracker(root);
	const item = (await tracker.list()).find((t) => t.number === "1.2");
	const snapshot = await tracker.snapshotTicket(item);

	await writeFile(tasksPath(root, "seed"), tasksText.replace("- [ ] 1.2 Seed", "- [x] 1.2 Seed").replace("`npm test -- seed`", "`true`"));

	assert.equal(await tracker.restoreTicket(item, snapshot), true);
	assert.equal(await readFile(tasksPath(root, "seed"), "utf8"), tasksText);
	assert.deepEqual((await tracker.list()).find((t) => t.number === "1.2.1").verify, ["openspec validate seed", "npm test -- users"]);

	// A sub-task written right below the box since: 1.2's Verify line comes back above it, once.
	await writeFile(tasksPath(root, "seed"), tasksText.replace("- [ ] 1.2 Seed\n", "- [x] 1.2 Seed\n  - [ ] 1.2.0 Retry\n"));
	assert.equal(await tracker.restoreTicket(item, snapshot), true);
	assert.equal(await readFile(tasksPath(root, "seed"), "utf8"), tasksText.replace("  - Verify: `npm test -- seed`\n", "  - Verify: `npm test -- seed`\n  - [ ] 1.2.0 Retry\n"));
	const after = await tracker.list();
	assert.deepEqual(after.find((t) => t.number === "1.2").verify, ["openspec validate seed", "npm test -- seed"]);
	assert.deepEqual(after.find((t) => t.number === "1.2.1").verify, ["openspec validate seed", "npm test -- users"]);
});

test("OpenSpec restoreTicket removes a section the item did not have, and writes tasks.md back whole when the item's line is gone", async () => {
	const root = await makeOpenSpecRepo({ seed: { tasks: ITEM_TASKS } });
	const tracker = openOpenSpecTracker(root);
	const item = (await tracker.list()).find((t) => t.number === "1.2");
	const snapshot = await tracker.snapshotTicket(item);

	await tracker.appendComment(item, "### Notes\n- written during the call");
	await writeFile(tasksPath(root, "seed"), ITEM_TASKS.replace("- [ ] 1.2 Seed", "- [x] 1.3 Seed"));

	assert.equal(await tracker.restoreTicket(item, snapshot), true);
	assert.equal((await readFile(statePath(root, "seed"), "utf8")).includes("## 1.2"), false);
	assert.equal(await readFile(tasksPath(root, "seed"), "utf8"), ITEM_TASKS);
});
