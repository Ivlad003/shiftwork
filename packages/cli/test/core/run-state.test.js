import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openRunState, openTracker, runFrontier, workerLabel } from "../../src/core/index.js";
import { fakeBackend, fileVerify } from "./fake-backend.js";
import { makeRepo, ticket } from "./helpers.js";

const config = { model: "fake/m1", thinking: "low", maxAttempts: 2 };

test("a run publishes the current ticket, shift, model and budget use", async () => {
	const root = await makeRepo({ "f/01-a.md": ticket("01", "A", { extra: "**Verify:** `done.txt`" }) });
	const seen = [];
	const state = openRunState(root);
	const backend = fakeBackend([
		{
			files: { "done.txt": "ok" },
			text: "Implemented.",
			usage: { input: 100, output: 20, totalTokens: 120 },
			costUsd: 0.25,
		},
	]);
	// Sample the state from the outside while the shift runs: at start, and again
	// after the turn events, before the worker entry is removed.
	const backendWithProbe = {
		...backend,
		async startShift(request) {
			seen.push(await state.read());
			return backend.startShift(request);
		},
	};
	const verifyWithProbe = async (commands, cwd) => {
		// The turn events' usage writes are queued: wait for them to land before sampling.
		for (let i = 0; i < 200; i++) {
			const s = await state.read();
			if (s?.workers?.[0]?.usage?.turns === 1) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		seen.push(await state.read());
		return fileVerify()(commands, cwd);
	};

	await runFrontier({ root, tracker: openTracker(root), backend: backendWithProbe, verify: verifyWithProbe, config, options: {} });

	const during = seen[0];
	assert.equal(during.live, true);
	assert.equal(during.pid, process.pid);
	assert.equal(during.workers.length, 1);
	const worker = during.workers[0];
	assert.equal(worker.ticket.number, "01");
	assert.equal(worker.ticket.feature, "f");
	assert.equal(worker.shift, 1);
	assert.equal(worker.attempt, 1);
	assert.equal(worker.model, "fake/m1");
	assert.equal(worker.thinking, "low");

	const worked = seen.at(-1);
	assert.equal(worked.workers[0].usage.turns, 1);
	assert.equal(worked.workers[0].usage.tokens, 120);
	assert.equal(worked.workers[0].usage.costUsd, 0.25);

	const after = await state.read();
	assert.equal(after.running, false);
	assert.equal(after.live, false);
	assert.deepEqual(after.summary, { resolved: 1, needsInfo: 0, reopened: 0 });
	assert.deepEqual(after.workers, []);
	assert.ok(after.updatedAt >= after.startedAt);
});

test("a stopped run records why it stopped", async () => {
	const root = await makeRepo({ "f/01-a.md": ticket("01", "A", { extra: "**Verify:** `done.txt`" }) });
	const { writeFile } = await import("node:fs/promises");
	await writeFile(`${root}/STOP`, "");

	await runFrontier({ root, tracker: openTracker(root), backend: fakeBackend([]), verify: fileVerify(), config, options: {} });

	const state = await openRunState(root).read();
	assert.equal(state.stoppedReason, "STOP file");
	assert.equal(state.running, false);
});

test("reading a run state that was never written gives null", async () => {
	const root = await makeRepo({});
	assert.equal(await openRunState(root).read(), null);
});

test("clear forgets the run", async () => {
	const root = await makeRepo({});
	const state = openRunState(root);
	await state.update({ pid: process.pid, running: true });
	assert.equal((await state.read()).live, true);
	await state.clear();
	assert.equal(await state.read(), null);
});

test("a second runner's entry survives another runner's updates", async () => {
	const root = await makeRepo({});
	const state = openRunState(root);
	// Two live runner processes, like a second `shiftwork run` in the same repo.
	const children = [1, 2].map(() => spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]));
	const worker = (n) => ({
		ticket: { feature: "f", number: n, title: `T${n}` },
		attempt: 1,
		shift: 1,
		model: "fake/m1",
		usage: { tokens: 0, costUsd: 0, turns: 0, contextPct: 0 },
	});
	try {
		await state.update({ pid: children[0].pid, running: true, startedAt: new Date().toISOString(), workers: [worker("01")] });
		await state.update({ pid: children[1].pid, running: true, startedAt: new Date().toISOString(), workers: [worker("02")] });

		const both = await state.read();
		assert.equal(both.live, true);
		assert.equal(both.runners.length, 2);
		assert.deepEqual(
			both.workers.map((w) => w.ticket.number).sort(),
			["01", "02"],
			"the merged view lists every live runner's workers",
		);

		// One runner finishing must not clobber the other's entry.
		await state.update({ pid: children[0].pid, running: false, finishedAt: new Date().toISOString(), workers: [], stoppedReason: "STOP file", summary: { resolved: 1, needsInfo: 0, reopened: 0 } });
		const after = await state.read();
		assert.equal(after.live, true);
		assert.deepEqual(after.workers.map((w) => w.ticket.number), ["02"]);
		assert.equal(after.pid, children[1].pid);
	} finally {
		for (const child of children) child.kill();
	}
});

test("a worker entry is patched per ticket and removed when it settles", async () => {
	const root = await makeRepo({});
	const state = openRunState(root);
	await state.update({ pid: process.pid, running: true, workers: [] });
	const t = (n) => ({ feature: "f", number: n });

	await state.updateWorker(t("01"), { ticket: { ...t("01"), title: "One" }, attempt: 1, shift: 2, model: "fake/m1" });
	await state.updateWorker(t("02"), { ticket: { ...t("02"), title: "Two" }, attempt: 1, shift: 1, model: "fake/m2" });
	// The second publish of the same ticket patches its entry, it does not add one.
	await state.updateWorker(t("01"), { usage: { tokens: 10, costUsd: 0, turns: 1, contextPct: 0 } });

	const read = await state.read();
	assert.equal(read.workers.length, 2);
	const one = read.workers.find((w) => w.ticket.number === "01");
	assert.equal(one.shift, 2);
	assert.equal(one.usage.tokens, 10);

	await state.removeWorker(t("01"));
	assert.deepEqual((await state.read()).workers.map((w) => w.ticket.number), ["02"]);
});

test("dual candidates of one ticket are separate workers; removing the ticket removes them all", async () => {
	const root = await makeRepo({});
	const state = openRunState(root);
	await state.update({ pid: process.pid, running: true, workers: [] });
	const a = { feature: "f", number: "01", dual: "A" };
	const b = { feature: "f", number: "01", dual: "B" };

	await state.updateWorker(a, { ticket: { feature: "f", number: "01" }, attempt: 1, shift: "A", model: "grok:grok-4.6" });
	await state.updateWorker(b, { ticket: { feature: "f", number: "01" }, attempt: 1, shift: "B", model: "claude:haiku" });
	await state.updateWorker(a, { usage: { tokens: 5, costUsd: 0, turns: 1, contextPct: 0 } });

	const read = await state.read();
	assert.deepEqual(read.workers.map((w) => [w.shift, w.model]), [["B", "claude:haiku"], ["A", "grok:grok-4.6"]]);
	assert.equal(read.workers.find((w) => w.shift === "A").usage.tokens, 5);

	await state.removeWorker(b);
	assert.deepEqual((await state.read()).workers.map((w) => w.shift), ["A"]);
	await state.updateWorker(b, { ticket: { feature: "f", number: "01" }, attempt: 1, shift: "B", model: "claude:haiku" });
	await state.removeWorker({ feature: "f", number: "01" });
	assert.deepEqual((await state.read()).workers, []);
});

test("workerLabel: an advisor call's entry reads advisor call, every other entry shift N · attempt M", async () => {
	assert.equal(workerLabel({ attempt: "advice", shift: "advice", model: "adv/a1" }), "advisor call");
	assert.equal(workerLabel({ attempt: 1, shift: 2, model: "fake/m1" }), "shift 2 · attempt 1");
	// The other labelled entries keep today's form, and a missing number reads as 1 or the stand-in given.
	assert.equal(workerLabel({ attempt: 1, shift: "A" }), "shift A · attempt 1");
	assert.equal(workerLabel({ attempt: "review", shift: "review" }), "shift review · attempt review");
	assert.equal(workerLabel({}), "shift 1 · attempt 1");
	assert.equal(workerLabel({ attempt: 2 }, "?"), "shift ? · attempt 2");
	assert.equal(workerLabel(undefined), "shift 1 · attempt 1");

	// An advisor call's entry as the runner publishes it, next to the worker's own entry of the ticket.
	const root = await makeRepo({});
	const state = openRunState(root);
	await state.update({ pid: process.pid, running: true, workers: [] });
	await state.updateWorker({ feature: "f", number: "01" }, { ticket: { feature: "f", number: "01" }, attempt: 1, shift: 2, model: "fake/m1" });
	await state.updateWorker({ feature: "f", number: "01", dual: "advice" }, { ticket: { feature: "f", number: "01" }, attempt: "advice", shift: "advice", model: "adv/a1" });
	assert.deepEqual((await state.read()).workers.map((w) => workerLabel(w)), ["shift 2 · attempt 1", "advisor call"]);
});

test("workerLabel: a focus call's entry reads focus call, beside the ticket's own entry", async () => {
	assert.equal(workerLabel({ attempt: "focus", shift: "focus", model: "fake/q1" }), "focus call");
	assert.equal(workerLabel({ attempt: 1, shift: "focus" }), "focus call", "the label decides, not the attempt");
	const root = await makeRepo({});
	const state = openRunState(root);
	await state.update({ pid: process.pid, running: true, workers: [] });
	// As the runner publishes it: the focus call's own entry first, gone before the first shift's.
	await state.updateWorker({ feature: "f", number: "01", dual: "focus" }, { ticket: { feature: "f", number: "01" }, attempt: "focus", shift: "focus", model: "fake/q1" });
	assert.deepEqual((await state.read()).workers.map((w) => workerLabel(w)), ["focus call"]);
	await state.removeWorker({ feature: "f", number: "01", dual: "focus" });
	await state.updateWorker({ feature: "f", number: "01" }, { ticket: { feature: "f", number: "01" }, attempt: 1, shift: 1, model: "fake/m1" });
	assert.deepEqual((await state.read()).workers.map((w) => workerLabel(w)), ["shift 1 · attempt 1"]);
});

test("a legacy single-runner run state still reads as one runner with one worker", async () => {
	const root = await makeRepo({});
	await mkdir(join(root, ".shiftwork"), { recursive: true });
	await writeFile(
		join(root, ".shiftwork", "shiftwork-run.json"),
		JSON.stringify({
			pid: process.pid,
			running: true,
			startedAt: new Date().toISOString(),
			ticket: { feature: "f", number: "01", title: "Old", path: "/old/01.md" },
			attempt: 2,
			shift: 3,
			model: "fake/m1",
			usage: { tokens: 5, costUsd: 0.1, turns: 1, contextPct: 0 },
		}),
	);

	const read = await openRunState(root).read();
	assert.equal(read.live, true);
	assert.equal(read.runners.length, 1);
	assert.equal(read.workers.length, 1);
	assert.equal(read.workers[0].ticket.number, "01");
	assert.equal(read.workers[0].shift, 3);
});

test("one failed write does not stop the writes after it", async () => {
	const root = await makeRepo({});
	const state = openRunState(root);
	await state.update({ pid: process.pid, running: true, startedAt: new Date().toISOString() });

	// The state file's place is taken by a directory: this write cannot land.
	const { rename, rm } = await import("node:fs/promises");
	await rename(state.path, `${state.path}.aside`);
	await mkdir(state.path);
	await state.update({ running: true, feature: "lost" });
	await rm(state.path, { recursive: true });
	await rename(`${state.path}.aside`, state.path);

	await state.update({ running: false, finishedAt: new Date().toISOString() });
	const read = await openRunState(root).read();
	assert.equal(read.running, false, "the update after the failed one is written");
	assert.ok(read.finishedAt);
});

test("a run that starts sweeps out the runs that are over: summary is not every run ever", async () => {
	const root = await makeRepo({});
	const gone = await new Promise((resolve) => {
		const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
		child.on("exit", () => resolve(child.pid));
	});
	const state = openRunState(root);
	// Two earlier runs: one finished cleanly, one whose process died mid-run.
	await mkdir(join(root, ".shiftwork"), { recursive: true });
	await writeFile(
		state.path,
		JSON.stringify({
			runners: [
				{ pid: gone, running: false, startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T01:00:00Z", summary: { resolved: 3, needsInfo: 1, reopened: 0 } },
				{ pid: gone + 1_000_000, running: true, startedAt: "2026-01-02T00:00:00Z", summary: { resolved: 2, needsInfo: 0, reopened: 0 } },
			],
		}),
	);
	assert.equal((await state.read()).summary.resolved, 5);

	await state.update({ pid: process.pid, running: true, startedAt: new Date().toISOString(), summary: { resolved: 0, needsInfo: 0, reopened: 0 } });
	await state.update({ summary: { resolved: 1, needsInfo: 0, reopened: 0 } });

	const read = await state.read();
	assert.deepEqual(read.runners.map((r) => r.pid), [process.pid]);
	assert.deepEqual(read.summary, { resolved: 1, needsInfo: 0, reopened: 0 });
});

test("announcing a runner that already wrote its own entry adds only the log file: its workers stay", async () => {
	const root = await makeRepo({});
	const state = openRunState(root);
	const since = new Date(Date.now() - 1000).toISOString();
	// The runner (here: this process) was quicker than the process that started it.
	await state.update({ running: true, startedAt: new Date().toISOString(), summary: { resolved: 1, needsInfo: 0 } });
	await state.updateWorker({ feature: "f", number: "01" }, { ticket: { feature: "f", number: "01" }, shift: 1 });

	await state.announce({ pid: process.pid, running: true, startedAt: new Date().toISOString(), workers: [], summary: { resolved: 0, needsInfo: 0 }, logFile: "logs/runner.log" }, { since });

	const read = await state.read();
	assert.equal(read.workers.length, 1, "the runner's worker is not wiped");
	assert.equal(read.summary.resolved, 1);
	assert.equal(read.logFile, "logs/runner.log");

	// A runner that has written nothing yet is announced whole; so is one whose entry is an older run's.
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
	try {
		await state.update({ pid: child.pid, running: true, startedAt: "2020-01-01T00:00:00.000Z", workers: [{ ticket: { feature: "old", number: "09" } }] });
		await state.announce({ pid: child.pid, running: true, startedAt: new Date().toISOString(), workers: [], logFile: "logs/new.log" }, { since });
		const entry = (await state.read()).runners.find((r) => r.pid === child.pid);
		assert.deepEqual([entry.workers, entry.logFile], [[], "logs/new.log"]);
	} finally {
		child.kill();
	}
});

