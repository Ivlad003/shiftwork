import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { loadTickets } from "../src/core/index.js";

import {
	globFiles,
	globToRegExp,
	itemCommand,
	itemVars,
	jobCounts,
	jobsCommand,
	loadJobs,
	nextCron,
	nextDue,
	orderJobs,
	parseCron,
	readState,
	refreshFailureTickets,
	runJobs,
	shellQuote,
	validateJobs,
	watchJobs,
} from "../src/jobs.js";

const bin = fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));
const quiet = () => {};

async function repo(files = {}, jobs) {
	const root = await mkdtemp(join(tmpdir(), "sw-jobs-"));
	for (const [path, body] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), body);
	}
	if (jobs) {
		await mkdir(join(root, ".shiftwork"), { recursive: true });
		await writeFile(join(root, ".shiftwork", "jobs.json"), JSON.stringify({ jobs }));
	}
	return root;
}

/** Run a ticket's Verify command the way the runner's gate does: `sh -c` in `cwd`, with `shiftwork` on PATH. */
async function gate(command, cwd) {
	const dir = await mkdtemp(join(tmpdir(), "sw-jobs-bin-"));
	await writeFile(join(dir, "shiftwork"), `#!/bin/sh\nexec "${process.execPath}" "${bin}" "$@"\n`, { mode: 0o755 });
	return promisify(execFile)("sh", ["-c", command], { cwd, env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` } }).then(
		({ stdout }) => ({ code: 0, stdout, stderr: "" }),
		(error) => ({ code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
	);
}

/** Wait until `path` is there: a handshake by file, not a guessed time. Throws when `child` ends without having made it. */
async function appears(path, child) {
	let ended = false;
	child.once("exit", () => {
		ended = true;
	});
	while (!existsSync(path)) {
		if (ended) throw new Error(`the process ended and left no ${path}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

// ---------- validation ----------

test("validateJobs fills defaults", () => {
	const { jobs } = validateJobs({ jobs: [{ name: "a", run: "echo hi" }] });
	assert.deepEqual(
		{ ...jobs[0] },
		{ name: "a", run: "echo hi", inputs: null, output: null, order: 0, concurrency: 1, timeoutMin: 60, retries: 0, schedule: null, after: [], env: {}, ticket: false, index: 0 },
	);
});

test("validateJobs lists every problem", () => {
	assert.throws(
		() =>
			validateJobs({
				jobs: [
					{ name: "a", run: "x {input}", concurrency: 0, bogus: 1 },
					{ name: "a", run: "" },
					{ name: "b", run: "x", after: ["nope"], schedule: { at: "25:00" } },
					{ name: "c", run: "x", inputs: "../etc/*" },
				],
			}),
		(error) => {
			for (const part of ['unknown key "bogus"', '"concurrency" must be an integer >= 1', "uses {input}/{stem}/{dir} but the job has no \"inputs\"", 'duplicate name "a"', '"run" must be a non-empty', 'unknown job "nope"', '"schedule.at"', "inside the repo"]) {
				assert.ok(error.message.includes(part), `missing: ${part}\n${error.message}`);
			}
			return true;
		},
	);
	assert.throws(() => validateJobs({}), /expected \{ "jobs"/);
});

test("validateJobs rejects an after cycle", () => {
	assert.throws(
		() =>
			validateJobs({
				jobs: [
					{ name: "a", run: "x", after: ["b"] },
					{ name: "b", run: "x", after: ["a"] },
				],
			}),
		/cycle/,
	);
});

// ---------- ordering ----------

test("orderJobs: after wins over order, then order, then file position", () => {
	const { jobs } = validateJobs({
		jobs: [
			{ name: "publish", run: "x", order: 1, after: ["translate"] },
			{ name: "translate", run: "x", order: 5 },
			{ name: "clean", run: "x", order: 1 },
			{ name: "fetch", run: "x" },
		],
	});
	assert.deepEqual(
		orderJobs(jobs).map((j) => j.name),
		["fetch", "clean", "translate", "publish"],
	);
});

// ---------- glob ----------

test("globToRegExp handles * ? **", () => {
	assert.ok(globToRegExp("videos/*.mp4").test("videos/a.mp4"));
	assert.ok(!globToRegExp("videos/*.mp4").test("videos/sub/a.mp4"));
	assert.ok(globToRegExp("videos/**/*.mp4").test("videos/a.mp4"));
	assert.ok(globToRegExp("videos/**/*.mp4").test("videos/x/y/a.mp4"));
	assert.ok(globToRegExp("v?.txt").test("v1.txt"));
	assert.ok(!globToRegExp("v?.txt").test("v12.txt"));
	assert.ok(globToRegExp("a.b").test("a.b") && !globToRegExp("a.b").test("axb"));
});

test("globFiles walks the repo, sorted, skipping .git and node_modules", async () => {
	const root = await repo({
		"videos/b.mp4": "",
		"videos/a.mp4": "",
		"videos/a.txt": "",
		"videos/deep/c.mp4": "",
		"node_modules/x/d.mp4": "",
		".git/e.mp4": "",
	});
	assert.deepEqual(await globFiles(root, "videos/*.mp4"), ["videos/a.mp4", "videos/b.mp4"]);
	assert.deepEqual(await globFiles(root, "videos/**/*.mp4"), ["videos/a.mp4", "videos/b.mp4", "videos/deep/c.mp4"]);
	assert.deepEqual(await globFiles(root, "**/*.mp4"), ["videos/a.mp4", "videos/b.mp4", "videos/deep/c.mp4"]);
	assert.deepEqual(await globFiles(root, "missing/*.mp4"), []);
	await assert.rejects(globFiles(root, "/etc/*"), /inside the repo/);
});

// ---------- placeholders ----------

test("shellQuote leaves safe words and quotes the rest", () => {
	assert.equal(shellQuote("videos/a.mp4"), "videos/a.mp4");
	assert.equal(shellQuote("my file.mp4"), "'my file.mp4'");
	assert.equal(shellQuote("it's; rm -rf /"), `'it'\\''s; rm -rf /'`);
	assert.equal(shellQuote(""), "''");
});

test("itemVars and itemCommand fill and quote placeholders", () => {
	const job = validateJobs({ jobs: [{ name: "tr", run: "ffmpeg -i {input} {output} # {stem} {dir} {name} {other}", inputs: "v/*.mp4", output: "out/{stem}.srt" }] }).jobs[0];
	assert.deepEqual(itemVars(job, "v/my clip.mp4"), { name: "tr", input: "v/my clip.mp4", stem: "my clip", dir: "v", output: "out/my clip.srt" });
	assert.equal(itemCommand(job, "v/my clip.mp4"), "ffmpeg -i 'v/my clip.mp4' 'out/my clip.srt' # 'my clip' v tr {other}");
});

// ---------- schedule ----------

const local = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();

test("nextDue everyMin: now when never run, else lastRun + everyMin", () => {
	const now = local(2026, 1, 1, 10, 0);
	assert.equal(nextDue({ everyMin: 30 }, null, now), now);
	assert.equal(nextDue({ everyMin: 30 }, new Date(now).toISOString(), now), now + 30 * 60_000);
});

test("nextDue at: today when the time is ahead, tomorrow once run", () => {
	const now = local(2026, 1, 1, 1, 0);
	assert.equal(nextDue({ at: "02:30" }, null, now), local(2026, 1, 1, 2, 30));
	assert.equal(nextDue({ at: "02:30" }, local(2026, 1, 1, 2, 30), now), local(2026, 1, 2, 2, 30));
	// The minute itself counts when it never ran.
	assert.equal(nextDue({ at: "02:30" }, null, local(2026, 1, 1, 2, 30)), local(2026, 1, 1, 2, 30));
});

test("parseCron and nextCron: lists, ranges, steps, dow", () => {
	const every15 = parseCron("*/15 * * * *");
	assert.equal(nextCron(every15, local(2026, 1, 1, 10, 7)).getTime(), local(2026, 1, 1, 10, 15));
	const weekdays = parseCron("0 9 * * 1-5");
	// 2026-01-03 is a Saturday: next is Monday the 5th.
	assert.equal(nextCron(weekdays, local(2026, 1, 3, 12, 0)).getTime(), local(2026, 1, 5, 9, 0));
	const sunday = parseCron("30 4 * * 7");
	assert.equal(nextCron(sunday, local(2026, 1, 1, 0, 0)).getTime(), local(2026, 1, 4, 4, 30));
	const firstOfMonth = parseCron("0 0 1 2,3 *");
	assert.equal(nextCron(firstOfMonth, local(2026, 1, 15, 0, 0)).getTime(), local(2026, 2, 1, 0, 0));
	assert.equal(nextDue({ cron: "0 12 * * *" }, null, local(2026, 1, 1, 13, 0)), local(2026, 1, 2, 12, 0));
	assert.throws(() => parseCron("* * *"), /5 fields/);
	assert.throws(() => parseCron("60 * * * *"), /out of range/);
	assert.throws(() => parseCron("a * * * *"), /bad minute/);
});

// ---------- running ----------

test("runJobs runs items, writes logs and state, and a re-run skips done ones", async () => {
	const root = await repo({ "in/a.txt": "A", "in/b c.txt": "B" }, [
		{ name: "copy", run: "mkdir -p out && cat {input} > {output} && echo copied {stem}", inputs: "in/*.txt", output: "out/{stem}.out" },
	]);
	const first = await runJobs(root, { log: quiet });
	assert.equal(first.code, 0);
	assert.equal(await readFile(join(root, "out/b c.out"), "utf8"), "B");
	assert.match(await readFile(join(root, "logs/jobs/copy/b c.log"), "utf8"), /copied b c/);
	const state = await readState(root);
	assert.equal(state.jobs.copy.items["in/a.txt"].status, "done");
	assert.equal(state.jobs.copy.items["in/a.txt"].attempts, 1);

	const lines = [];
	const second = await runJobs(root, { log: (l) => lines.push(l) });
	assert.equal(second.code, 0);
	assert.match(lines.join("\n"), /2 done · 0 to run/);
});

test("an item whose output exists counts as done unless --force", async () => {
	const root = await repo({ "in/a.txt": "A", "out/a.out": "old" }, [{ name: "copy", run: "cp {input} {output}", inputs: "in/*.txt", output: "out/{stem}.out" }]);
	await runJobs(root, { log: quiet });
	assert.equal(await readFile(join(root, "out/a.out"), "utf8"), "old");
	await runJobs(root, { log: quiet, force: true });
	assert.equal(await readFile(join(root, "out/a.out"), "utf8"), "A");
});

test("exit 0 without the output is a failure", async () => {
	const root = await repo({ "in/a.txt": "A" }, [{ name: "lazy", run: "true", inputs: "in/*.txt", output: "out/{stem}.out" }]);
	const { code } = await runJobs(root, { log: quiet });
	assert.equal(code, 2);
	assert.match(await readFile(join(root, "logs/jobs/lazy/a.log"), "utf8"), /was not written/);
});

test("failed items retry up to retries, then stay failed until --retry-failed", async () => {
	const root = await repo({ "in/a.txt": "" }, [{ name: "flaky", run: "echo x >> count; exit 1", inputs: "in/*.txt", retries: 2 }]);
	const first = await runJobs(root, { log: quiet });
	assert.equal(first.code, 2);
	assert.equal((await readFile(join(root, "count"), "utf8")).trim().split("\n").length, 3);
	assert.equal((await readState(root)).jobs.flaky.items["in/a.txt"].attempts, 3);
	// No attempts left: a plain re-run doesn't run it, but still reports the failure.
	const second = await runJobs(root, { log: quiet });
	assert.equal(second.code, 2);
	assert.equal((await readFile(join(root, "count"), "utf8")).trim().split("\n").length, 3);
	await runJobs(root, { log: quiet, retryFailed: true });
	assert.equal((await readFile(join(root, "count"), "utf8")).trim().split("\n").length, 6);
});

test("a re-run retries a failed item that has attempts left, and skips done ones", async () => {
	const root = await repo({ "in/a.txt": "", "in/b.txt": "" }, [{ name: "j", run: "echo {stem} >> ran", inputs: "in/*.txt", retries: 1 }]);
	const items = {
		"in/a.txt": { status: "done", attempts: 1 },
		"in/b.txt": { status: "failed", attempts: 1, code: 1 },
	};
	await writeFile(join(root, ".shiftwork/jobs-state.json"), JSON.stringify({ jobs: { j: { items } } }));
	assert.equal((await runJobs(root, { log: quiet })).code, 0);
	assert.equal((await readFile(join(root, "ran"), "utf8")).trim(), "b");
	assert.equal((await readState(root)).jobs.j.items["in/b.txt"].attempts, 2);
});

test("an item whose run was cut short runs again, and is not reported as failed", async () => {
	const root = await repo({ "in/a.txt": "", "in/b.txt": "" }, [{ name: "j", run: "echo {stem} >> ran", inputs: "in/*.txt", retries: 1, ticket: true }]);
	// What a killed runner leaves: the attempt counted, its result never written (b was on its last attempt).
	const items = {
		"in/a.txt": { status: "running", attempts: 1, startedAt: "2026-01-01T00:00:00.000Z", log: "logs/jobs/j/a.log" },
		"in/b.txt": { status: "running", attempts: 2, startedAt: "2026-01-01T00:00:00.000Z", log: "logs/jobs/j/b.log" },
	};
	await writeFile(join(root, ".shiftwork/jobs-state.json"), JSON.stringify({ jobs: { j: { items } } }));
	const lines = [];
	const { code } = await runJobs(root, { log: (l) => lines.push(l) });
	assert.equal(code, 0, lines.join("\n"));
	assert.equal(await readFile(join(root, "ran"), "utf8"), "a\nb\n");
	assert.doesNotMatch(lines.join("\n"), /failed/);
	const state = await readState(root);
	// The cut-short attempt is redone, not counted twice.
	assert.deepEqual(
		["in/a.txt", "in/b.txt"].map((key) => [state.jobs.j.items[key].status, state.jobs.j.items[key].attempts]),
		[
			["done", 1],
			["done", 2],
		],
	);
	assert.equal((await loadTickets(root)).length, 0);
});

test("a job after a failed job is skipped", async () => {
	const root = await repo({}, [
		{ name: "first", run: "exit 3" },
		{ name: "second", run: "touch second", after: ["first"] },
	]);
	const { code, summary } = await runJobs(root, { log: quiet });
	assert.equal(code, 2);
	assert.ok(summary.find((s) => s.name === "second").skipped);
	assert.ok(!existsSync(join(root, "second")));
});

test("concurrency runs items at once", async () => {
	const root = await repo({ "in/a.txt": "", "in/b.txt": "", "in/c.txt": "" }, [{ name: "par", run: "sleep 0.4", inputs: "in/*.txt", concurrency: 3 }]);
	const started = Date.now();
	await runJobs(root, { log: quiet });
	assert.ok(Date.now() - started < 1100, `took ${Date.now() - started} ms`);
});

test("a timeout kills the item", async () => {
	const root = await repo({}, [{ name: "slow", run: "sleep 5", timeoutMin: 0.005 }]);
	const { code } = await runJobs(root, { log: quiet });
	assert.equal(code, 2);
	assert.equal((await readState(root)).jobs.slow.items._.code, 124);
});

test("a STOP file stops the run (exit 3)", async () => {
	const root = await repo({ "in/a.txt": "", "in/b.txt": "" }, [{ name: "s", run: "touch STOP; echo {stem} >> ran", inputs: "in/*.txt" }]);
	const { code } = await runJobs(root, { log: quiet });
	assert.equal(code, 3);
	assert.equal((await readFile(join(root, "ran"), "utf8")).trim(), "a");
});

test("dry-run prints commands and changes nothing", async () => {
	const root = await repo({ "in/x y.txt": "" }, [{ name: "d", run: "touch {input}.done", inputs: "in/*.txt" }]);
	const lines = [];
	const { code } = await runJobs(root, { log: (l) => lines.push(l), dryRun: true });
	assert.equal(code, 0);
	assert.match(lines.join("\n"), /would run: touch 'in\/x y\.txt'\.done/);
	assert.ok(!existsSync(join(root, ".shiftwork/jobs-state.json")));
});

test("ticket: true writes a ready-for-agent ticket once an item fails every attempt", async () => {
	const root = await repo({ "videos/clip.mp4": "" }, [{ name: "translate", run: "echo boom-from-script >&2; exit 7", inputs: "videos/*.mp4", ticket: true }]);
	await runJobs(root, { log: quiet });
	const tickets = (await loadTickets(root)).filter((t) => t.feature === "jobs-translate");
	assert.equal(tickets.length, 1);
	assert.equal(tickets[0].status, "ready-for-agent");
	const body = await readFile(tickets[0].path, "utf8");
	assert.match(body, /exited 7/);
	assert.match(body, /boom-from-script/);
	assert.match(body, /\*\*Verify:\*\* `shiftwork jobs run translate --item=videos\/clip\.mp4`/);
	assert.match(body, /- \[ \]/);
	assert.match(await readFile(join(root, ".scratch/jobs-translate/spec.md"), "utf8"), /shiftwork:tickets:start/);
	// Not again on the next run.
	await runJobs(root, { log: quiet, retryFailed: true });
	assert.equal((await loadTickets(root)).filter((t) => t.feature === "jobs-translate").length, 1);
});

test("a failing item keeps one open ticket: not one per run, nor per --force", async () => {
	const root = await repo({ "in/a.txt": "" }, [
		{ name: "nightly", run: "exit 1", ticket: true },
		{ name: "batch", run: "exit 1", inputs: "in/*.txt", ticket: true },
	]);
	const statuses = async (feature) => (await loadTickets(root)).filter((t) => t.feature === feature).map((t) => t.status);
	// A job without inputs starts afresh on every run: its ticket stays on record all the same.
	await runJobs(root, { log: quiet });
	await runJobs(root, { log: quiet });
	await runJobs(root, { log: quiet, force: true });
	assert.deepEqual(await statuses("jobs-nightly"), ["ready-for-agent"]);
	assert.deepEqual(await statuses("jobs-batch"), ["ready-for-agent"]);
	assert.match((await readState(root)).jobs.nightly.items._.ticket, /jobs-nightly\/issues\/01-/);
	// Once that ticket is resolved, a failure is news again: one new ticket, then no more.
	const [first] = (await loadTickets(root)).filter((t) => t.feature === "jobs-nightly");
	await writeFile(first.path, (await readFile(first.path, "utf8")).replace("**Status:** ready-for-agent", "**Status:** resolved"));
	await runJobs(root, { log: quiet, names: ["nightly"] });
	await runJobs(root, { log: quiet, names: ["nightly"] });
	assert.deepEqual(await statuses("jobs-nightly"), ["resolved", "ready-for-agent"]);
});

test("an item out of attempts runs again once its failure ticket is resolved, without --retry-failed", async () => {
	const root = await repo({ "in/a.txt": "", "convert.sh": "exit 7\n" }, [
		{ name: "batch", run: "sh convert.sh {input} {output}", inputs: "in/*.txt", output: "out/{stem}.out", ticket: true },
	]);
	assert.equal((await runJobs(root, { log: quiet })).code, 2);
	// Out of attempts, its ticket still open: a plain run leaves it alone.
	const idle = await runJobs(root, { log: quiet });
	assert.equal(idle.summary[0].skipped, 1);

	// The ticket is worked: the script is fixed and the ticket resolved.
	await writeFile(join(root, "convert.sh"), 'mkdir -p out && echo done > "$2"\n');
	const [ticket] = (await loadTickets(root)).filter((t) => t.feature === "jobs-batch");
	await writeFile(ticket.path, (await readFile(ticket.path, "utf8")).replace("**Status:** ready-for-agent", "**Status:** resolved"));

	const again = await runJobs(root, { log: quiet });
	assert.equal(again.code, 0);
	assert.equal(again.summary[0].skipped, 0);
	assert.equal((await readState(root)).jobs.batch.items["in/a.txt"].status, "done");
});

test("an item that failed, or was cut short, is not done because it left an output file behind", async () => {
	const jobs = [{ name: "convert", run: "sh convert.sh {input} {output}", inputs: "in/*.txt", output: "out/{stem}.out" }];
	// The script writes half its output, then fails.
	const root = await repo({ "in/a.txt": "", "in/b.txt": "", "convert.sh": 'mkdir -p out && echo half > "$2"\ncase "$1" in *b.txt) exit 3 ;; esac\n' }, jobs);
	assert.equal((await runJobs(root, { log: quiet })).code, 2);
	assert.equal(await readFile(join(root, "out", "b.out"), "utf8"), "half\n");

	// Out of attempts: still failed on the next plain run, not "done" by its leftover file.
	const again = await runJobs(root, { log: quiet });
	assert.equal(again.code, 2);
	assert.deepEqual({ done: again.summary[0].done, failed: again.summary[0].failed }, { done: 1, failed: 1 });
	assert.equal((await jobCounts(root, (await loadJobs(root))[0], await readState(root))).failed, 1);

	// A run killed mid-item left a "running" record and half a file: the item runs again.
	await writeFile(join(root, "convert.sh"), 'mkdir -p out && echo whole > "$2"\n');
	const state = await readState(root);
	state.jobs.convert.items["in/b.txt"] = { status: "running", attempts: 1, log: "logs/jobs/convert/b.log" };
	await writeFile(join(root, ".shiftwork", "jobs-state.json"), JSON.stringify(state));
	assert.equal((await runJobs(root, { log: quiet })).code, 0);
	assert.equal(await readFile(join(root, "out", "b.out"), "utf8"), "whole\n");

	// An output with no record of a run behind it still counts as done.
	const fresh = await repo({ "in/a.txt": "", "out/a.out": "by hand\n", "convert.sh": "exit 9\n" }, jobs);
	assert.equal((await runJobs(fresh, { log: quiet })).code, 0);
});

test("a second run leaves an item to the live run that took it, with --force and --item too", async () => {
	// The item's first run waits for `release`. A second run of it would return at once, its line left in `ran`.
	const run = "echo {stem} >> ran; if [ -f started ]; then exit 0; fi; touch started; while [ ! -f release ]; do sleep 0.05; done";
	const root = await repo({ "in/a.txt": "" }, [{ name: "pay", run, inputs: "in/*.txt" }]);
	const first = promisify(execFile)(process.execPath, [bin, "jobs", "run", "--dir", root]);
	const pid = first.child.pid;
	try {
		await appears(join(root, "started"), first.child);
		const taken = (await readState(root)).jobs.pay.items["in/a.txt"];
		assert.deepEqual([taken.status, taken.attempts, taken.owner], ["running", 1, { pid }]);

		const lines = [];
		const second = await runJobs(root, { log: (l) => lines.push(l) });
		assert.equal(second.code, 2, lines.join("\n"));
		assert.equal(second.summary[0].busy, 1);
		assert.ok(lines.includes("jobs: pay: 1 item(s) · 0 done · 0 to run · 1 running in another run (left to it)"), lines.join("\n"));
		assert.ok(lines.includes(`jobs: pay: in/a.txt: running in another run (pid ${pid}); left to it`), lines.join("\n"));
		// Run it afresh, whatever its state: but not out of the hands of a run that is at it.
		assert.equal((await runJobs(root, { log: quiet, force: true })).code, 2);
		assert.equal((await runJobs(root, { log: quiet, names: ["pay"], item: "in/a.txt" })).code, 2);
		const dry = await runJobs(root, { log: (l) => lines.push(l), dryRun: true });
		assert.equal(dry.summary[0].toRun, 0);
		assert.doesNotMatch(lines.join("\n"), /would run/);
		// A second process, as the audit started it.
		const other = await promisify(execFile)(process.execPath, [bin, "jobs", "run", "--dir", root]).catch((error) => error);
		assert.equal(other.code, 2, other.stdout + other.stderr);
		assert.match(other.stdout, /^jobs: pay: 0 done · 0 failed · 1 running in another run$/m);

		lines.length = 0;
		assert.equal(await jobsCommand(["status", "--dir", root], { log: (l) => lines.push(l) }), 0);
		assert.match(lines[0], /^pay: 0\/1 done · 0 failed · 0 pending · 1 running · last run /);
		assert.equal(lines[1], `  running   in/a.txt · 1 attempt(s) · pid ${pid} · logs/jobs/pay/a.log`);
		lines.length = 0;
		await jobsCommand(["list", "--dir", root], { log: (l) => lines.push(l) });
		assert.match(lines[0], /items: 0\/1 done · 0 failed · 0 pending · 1 running$/);

		assert.equal(await readFile(join(root, "ran"), "utf8"), "a\n");
		assert.deepEqual((await readState(root)).jobs.pay.items["in/a.txt"].owner, { pid }, "the record is still the first run's");
	} finally {
		await writeFile(join(root, "release"), "");
		await first.catch(() => {});
	}
	assert.match((await first).stdout, /^jobs: pay: 1 done · 0 failed$/m);
	assert.equal(await readFile(join(root, "ran"), "utf8"), "a\n");
	const record = (await readState(root)).jobs.pay.items["in/a.txt"];
	assert.deepEqual([record.status, record.attempts, record.owner], ["done", 1, undefined]);
	const lines = [];
	assert.equal((await runJobs(root, { log: (l) => lines.push(l) })).code, 0);
	assert.match(lines.join("\n"), /1 done · 0 to run$/);
});

test("two runs started at once run every item once between them", async () => {
	const root = await repo({ "in/a.txt": "", "in/b.txt": "", "in/c.txt": "" }, [{ name: "j", run: "echo {stem} >> ran", inputs: "in/*.txt" }]);
	await Promise.all([runJobs(root, { log: quiet }), runJobs(root, { log: quiet })]);
	assert.deepEqual((await readFile(join(root, "ran"), "utf8")).trim().split("\n").sort(), ["a", "b", "c"]);
	const { items } = (await readState(root)).jobs.j;
	assert.deepEqual(
		Object.values(items).map((r) => [r.status, r.attempts, r.owner]),
		Array(3).fill(["done", 1, undefined]),
	);
	// With two at a time in each run as well.
	const wide = await repo({ "in/a.txt": "", "in/b.txt": "", "in/c.txt": "", "in/d.txt": "" }, [{ name: "j", run: "echo {stem} >> ran", inputs: "in/*.txt", concurrency: 2 }]);
	await Promise.all([runJobs(wide, { log: quiet }), runJobs(wide, { log: quiet }), runJobs(wide, { log: quiet })]);
	assert.deepEqual((await readFile(join(wide, "ran"), "utf8")).trim().split("\n").sort(), ["a", "b", "c", "d"]);
});

test("an item whose owner is gone, or that an earlier version left running with no owner, runs again", async () => {
	const root = await repo({ "in/a.txt": "", "in/b.txt": "", "in/c.txt": "" }, [{ name: "j", run: "echo {stem} >> ran", inputs: "in/*.txt", retries: 1 }]);
	const gone = promisify(execFile)(process.execPath, ["-e", ""]);
	await gone;
	const items = {
		// The process that took it has ended.
		"in/a.txt": { status: "running", attempts: 1, startedAt: "2026-01-01T00:00:00.000Z", owner: { pid: gone.child.pid }, log: "logs/jobs/j/a.log" },
		// This very pid, but no item this process is running: what a killed run leaves where every run
		// starts as the same pid (a container). It was on its last attempt.
		"in/b.txt": { status: "running", attempts: 2, startedAt: "2026-01-01T00:00:00.000Z", owner: { pid: process.pid }, log: "logs/jobs/j/b.log" },
		// As 0.5.0 and earlier wrote it: nobody named.
		"in/c.txt": { status: "running", attempts: 1, startedAt: "2026-01-01T00:00:00.000Z", log: "logs/jobs/j/c.log" },
	};
	await writeFile(join(root, ".shiftwork/jobs-state.json"), JSON.stringify({ jobs: { j: { items } } }));
	const lines = [];
	await jobsCommand(["status", "--dir", root], { log: (l) => lines.push(l) });
	assert.equal(lines[0], "j: 0/3 done · 0 failed · 3 pending");
	const { code, summary } = await runJobs(root, { log: (l) => lines.push(l) });
	assert.equal(code, 0, lines.join("\n"));
	assert.equal(summary[0].busy, 0);
	assert.ok(lines.includes("jobs: j: 3 item(s) · 0 done · 3 to run"), lines.join("\n"));
	assert.equal(await readFile(join(root, "ran"), "utf8"), "a\nb\nc\n");
	const state = await readState(root);
	// The cut-short attempts are redone, not counted twice, and a finished item names no owner.
	assert.deepEqual(
		Object.values(state.jobs.j.items).map((r) => [r.status, r.attempts, r.owner]),
		[
			["done", 1, undefined],
			["done", 2, undefined],
			["done", 1, undefined],
		],
	);
});

test("a done item whose output is gone runs again, and the run says so", async () => {
	const root = await repo({ "in/a.txt": "A", "in/b.txt": "B" }, [{ name: "copy", run: "mkdir -p out && cp {input} {output} && echo {stem} >> ran", inputs: "in/*.txt", output: "out/{stem}.txt" }]);
	assert.equal((await runJobs(root, { log: quiet })).code, 0);
	await rm(join(root, "out/a.txt"));

	const lines = [];
	const log = (l) => lines.push(l);
	assert.equal(await jobsCommand(["status", "--dir", root], { log }), 0);
	assert.match(lines[0], /^copy: 1\/2 done · 0 failed · 1 pending · last run /);
	assert.equal(lines[1], "  pending   in/a.txt · 1 attempt(s) · exit 0 · logs/jobs/copy/a.log · done before, output out/a.txt is missing: runs again");
	lines.length = 0;
	await runJobs(root, { log, dryRun: true });
	assert.deepEqual(lines, [
		"jobs: copy: 2 item(s) · 1 done · 1 to run (1 done before, output missing)",
		"jobs: copy: in/a.txt: done before, but out/a.txt is missing; it runs again",
		"  would run: mkdir -p out && cp in/a.txt out/a.txt && echo a >> ran",
	]);
	lines.length = 0;
	assert.equal((await runJobs(root, { log })).code, 0);
	assert.deepEqual(lines.slice(0, 3), [
		"jobs: copy: 2 item(s) · 1 done · 1 to run (1 done before, output missing)",
		"jobs: copy: in/a.txt: done before, but out/a.txt is missing; it runs again",
		"jobs: copy: in/a.txt (attempt 1/1)",
	]);
	assert.equal(await readFile(join(root, "out/a.txt"), "utf8"), "A");
	assert.equal(await readFile(join(root, "ran"), "utf8"), "a\nb\na\n");
	lines.length = 0;
	await runJobs(root, { log });
	assert.deepEqual(lines, ["jobs: copy: 2 item(s) · 2 done · 0 to run"]);
});

test("without an output the state alone says an item is done, and the help says how to run it again", async () => {
	const root = await repo({ "in/a.txt": "" }, [{ name: "send", run: "echo {stem} >> ran", inputs: "in/*.txt" }]);
	await runJobs(root, { log: quiet });
	const lines = [];
	await runJobs(root, { log: (l) => lines.push(l) });
	assert.deepEqual(lines, ["jobs: send: 1 item(s) · 1 done · 0 to run"]);
	assert.equal(await readFile(join(root, "ran"), "utf8"), "a\n");
	lines.length = 0;
	assert.equal(await jobsCommand(["--help"], { log: (l) => lines.push(l) }), 0);
	assert.match(lines.join("\n").replace(/\s+/g, " "), /one with an "output" runs again when that file is gone; one without is done by the record in \.shiftwork\/jobs-state\.json alone, until --item or --force runs it again/);
	await runJobs(root, { log: quiet, names: ["send"], item: "in/a.txt" });
	await runJobs(root, { log: quiet, force: true });
	assert.equal(await readFile(join(root, "ran"), "utf8"), "a\na\na\n");
});

test("failure tickets an earlier version wrote get the gate that re-runs their item", async () => {
	const jobs = [
		{ name: "translate", run: "exit 1", inputs: "videos/*.mp4", ticket: true },
		{ name: "nightly", run: "exit 1", ticket: true },
	];
	const root = await repo({ "videos/a.mp4": "", "videos/b.mp4": "", "videos/c.mp4": "", "videos/my clip.mp4": "" }, jobs);
	await runJobs(root, { log: quiet });
	const paths = Object.fromEntries((await loadTickets(root)).map((t) => [t.title, t.path]));
	// As 0.3.0 wrote them: every failure ticket's gate was `--retry-failed`.
	const oldGate = "shiftwork jobs run translate --retry-failed";
	const asBefore = async (title, edit = (text) => text) => {
		const text = await readFile(paths[title], "utf8");
		await writeFile(paths[title], edit(text.replaceAll(/shiftwork jobs run translate --item=(?:'[^']*'|\S+?)(?=`)/g, oldGate)));
	};
	const report = "\n## Comments\n\n### Shift 1 — pi glm-5.3 (medium)\n- Verify: failed at `shiftwork jobs run translate --retry-failed` (exit 2)\n- Outcome: new attempt\n";
	await asBefore("Fix job translate: videos/my clip.mp4 fails", (text) => text + report);
	await asBefore("Fix job translate: videos/a.mp4 fails", (text) => text.replace("**Status:** ready-for-agent", "**Status:** claimed"));
	await asBefore("Fix job translate: videos/b.mp4 fails", (text) => text.replace("**Status:** ready-for-agent", "**Status:** resolved"));
	// Someone gave this one a gate of their own: it is theirs.
	await asBefore("Fix job translate: videos/c.mp4 fails", (text) => text.replace(`**Verify:** \`${oldGate}\``, "**Verify:** `npm test`"));
	const before = Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([title, path]) => [title, await readFile(path, "utf8")])));

	const lines = [];
	await runJobs(root, { log: (line) => lines.push(line), names: ["nightly"] });

	const clip = await readFile(paths["Fix job translate: videos/my clip.mp4 fails"], "utf8");
	assert.match(clip, /^\*\*Verify:\*\* `shiftwork jobs run translate --item='videos\/my clip\.mp4'`$/m);
	assert.match(clip, /^- \[ \] `shiftwork jobs run translate --item='videos\/my clip\.mp4'` exits 0/m);
	assert.ok(clip.endsWith(report), "the shift reports under ## Comments stay as written");
	assert.equal(lines.filter((line) => /Verify now re-runs its item/.test(line)).length, 1);
	for (const title of ["Fix job translate: videos/a.mp4 fails", "Fix job translate: videos/b.mp4 fails", "Fix job translate: videos/c.mp4 fails", "Fix job nightly: nightly fails"]) {
		assert.equal(await readFile(paths[title], "utf8"), before[title], title);
	}
	// Once is enough.
	assert.deepEqual(await refreshFailureTickets(root), []);
});

test("shiftwork run updates an earlier failure ticket before any shift can take it", async () => {
	const root = await repo({ "videos/a.mp4": "" }, [{ name: "translate", run: "exit 1", inputs: "videos/*.mp4", ticket: true }]);
	await runJobs(root, { log: quiet });
	const [ticket] = await loadTickets(root);
	// As an earlier version wrote it, and parked so the run below has nothing to work.
	const old = (await readFile(ticket.path, "utf8")).replaceAll("--item=videos/a.mp4", "--retry-failed").replace("**Status:** ready-for-agent", "**Status:** needs-triage");
	await writeFile(ticket.path, old);
	await writeFile(join(root, ".shiftwork", "shiftwork.json"), JSON.stringify({ model: "prov/model-a" }));

	// The tickets are updated before the backends are set up, so the run's own end does not
	// matter here: nothing to do with pi installed, an error without it.
	const agentDir = await mkdtemp(join(tmpdir(), "sw-agent-"));
	const { stdout } = await promisify(execFile)(process.execPath, [bin, "run", "--dir", root, "--no-worktree"], { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } }).catch((error) => error);

	assert.match(stdout, /jobs-translate\/issues\/01-[^\n]*: Verify now re-runs its job item \(--item\)/);
	assert.match(await readFile(ticket.path, "utf8"), /^\*\*Verify:\*\* `shiftwork jobs run translate --item=videos\/a\.mp4`$/m);
});

test("a failure ticket keeps $-patterns of the command as written", async () => {
	const run = "echo '$&' '$1' '$$' \"$'\" > /dev/null; exit 1";
	const root = await repo({}, [{ name: "money", run, ticket: true }]);
	await runJobs(root, { log: quiet });
	const body = await readFile((await loadTickets(root))[0].path, "utf8");
	assert.ok(body.includes(`- Command: \`${run}\``), body);
	assert.doesNotMatch(body, /It works/);
	assert.equal(body.match(/^\*\*Status:\*\*/gm).length, 1);
});

test("a failure ticket's Verify re-runs its item where there is no jobs state, and fails when the item is not there", async () => {
	const jobs = [{ name: "translate", run: "sh convert.sh {input}", inputs: "videos/*.mp4", ticket: true }];
	const broken = 'echo "$1" >> ran\ncase "$1" in *clip*) exit 7 ;; esac\n';
	const fixed = 'echo "$1" >> ran\n';
	const ran = async (dir) => (await readFile(join(dir, "ran"), "utf8")).trim().split("\n");
	const root = await repo({ "videos/a.mp4": "", "videos/my clip.mp4": "", "convert.sh": broken }, jobs);
	assert.equal((await runJobs(root, { log: quiet })).code, 2);
	const [ticket] = (await loadTickets(root)).filter((t) => t.feature === "jobs-translate");

	// The gate runs in the ticket's git worktree: committed files only, so no jobs state, and no
	// input that is not in git. Nothing to re-run is a failed gate, not a passed one.
	const bare = await repo({ "convert.sh": fixed }, jobs);
	const missing = await gate(ticket.verify[0], bare);
	assert.equal(missing.code, 1, missing.stdout + missing.stderr);
	assert.match(missing.stderr, /no item "videos\/my clip\.mp4"/);
	assert.deepEqual(ticket.verify, ["shiftwork jobs run translate --item='videos/my clip.mp4'"]);

	// With the input there, it re-runs that item and no other, and passes only once the item does.
	const worktree = await repo({ "videos/a.mp4": "", "videos/my clip.mp4": "", "convert.sh": broken }, jobs);
	assert.equal((await gate(ticket.verify[0], worktree)).code, 2);
	await writeFile(join(worktree, "convert.sh"), fixed);
	assert.equal((await gate(ticket.verify[0], worktree)).code, 0);
	assert.deepEqual(await ran(worktree), ["videos/my clip.mp4", "videos/my clip.mp4"]);

	// In the main checkout (no worktrees) it re-runs the item whatever the state says, and leaves the rest alone.
	await writeFile(join(root, "convert.sh"), fixed);
	assert.equal((await gate(ticket.verify[0], root)).code, 0);
	assert.equal((await gate(ticket.verify[0], root)).code, 0);
	assert.deepEqual(await ran(root), ["videos/a.mp4", "videos/my clip.mp4", "videos/my clip.mp4", "videos/my clip.mp4"]);
	const { items } = (await readState(root)).jobs.translate;
	assert.deepEqual([items["videos/a.mp4"].status, items["videos/my clip.mp4"].status], ["done", "done"]);
	assert.equal(items["videos/my clip.mp4"].ticket, ".scratch/jobs-translate/issues/01-fix-job-translate-videos-my-clip-mp4-fails.md");
	assert.equal((await loadTickets(root)).filter((t) => t.feature === "jobs-translate").length, 1);
	await assert.rejects(runJobs(root, { item: "videos/a.mp4", log: quiet }), /--item needs exactly one job name/);
});

test("watchJobs runs due scheduled jobs and sleeps until the next", async () => {
	const root = await repo({}, [
		{ name: "tick", run: "echo t >> ticks", schedule: { everyMin: 10 } },
		{ name: "manual", run: "touch manual" },
	]);
	let clock = local(2026, 1, 1, 10, 0);
	const slept = [];
	const code = await watchJobs(root, {
		log: quiet,
		now: () => clock,
		sleep: async (ms) => {
			slept.push(ms);
			clock += ms;
		},
		pollMs: 60_000,
		maxRounds: 4,
	});
	assert.equal(code, 0);
	// round 1 runs, round 2 sleeps 10 min, round 3 runs, round 4 sleeps.
	assert.equal((await readFile(join(root, "ticks"), "utf8")).trim().split("\n").length, 2);
	assert.equal(slept.reduce((a, b) => a + b, 0), 20 * 60_000);
	assert.ok(!existsSync(join(root, "manual")));
});

test("watchJobs stops on STOP with exit 3", async () => {
	const root = await repo({ STOP: "" }, [{ name: "tick", run: "true", schedule: { everyMin: 1 } }]);
	assert.equal(await watchJobs(root, { log: quiet }), 3);
});

test("watchJobs does not start a job while its after job has failed", async () => {
	const root = await repo({}, [
		// Fails on its first two runs.
		{ name: "first", run: "if [ -f twice ]; then echo ok > result; exit 0; fi; if [ -f once ]; then touch twice; else touch once; fi; echo failed > result; exit 1", schedule: { everyMin: 10 } },
		{ name: "second", run: "cat result >> second", schedule: { everyMin: 10 }, after: ["first"] },
	]);
	let clock = local(2026, 1, 1, 10, 0);
	const lines = [];
	const code = await watchJobs(root, {
		// An item takes 5 s, so from the second pass on the two jobs come due in different rounds.
		log: (line) => {
			lines.push(line);
			if (line.includes("(attempt ")) clock += 5000;
		},
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
		pollMs: 60_000,
		maxRounds: 7,
	});
	assert.equal(code, 2);
	// 10:00 both due: first fails, second is skipped, and is not left due to start alone in the
	// next round. 10:10 first fails, second comes due 5 s later and is skipped again. 10:20 first
	// passes, then second runs.
	assert.equal(await readFile(join(root, "second"), "utf8"), "ok\n", lines.join("\n"));
	assert.equal(lines.filter((line) => line.includes("second: skipped")).length, 2, lines.join("\n"));
});

// ---------- CLI ----------

test("jobsCommand list and status report counts", async () => {
	const root = await repo({ "in/a.txt": "", "in/b.txt": "" }, [{ name: "j", run: "[ {stem} = a ]", inputs: "in/*.txt", schedule: { at: "02:30" } }]);
	const lines = [];
	assert.equal(await jobsCommand(["run", "--dir", root], { log: quiet }), 2);
	assert.equal(await jobsCommand(["list", "--dir", root], { log: (l) => lines.push(l) }), 0);
	assert.match(lines.join("\n"), /j {2}\[daily at 02:30\] {2}next: .* items: 1\/2 done · 1 failed · 0 pending/);
	lines.length = 0;
	assert.equal(await jobsCommand(["status", "--dir", root], { log: (l) => lines.push(l) }), 2);
	assert.match(lines.join("\n"), /exhausted in\/b\.txt · 1 attempt\(s\) · exit 1 · logs\/jobs\/j\/b\.log/);
});

test("integration: shiftwork jobs run via the bin, exit codes 0 / 2 / 1", async () => {
	const root = await repo({ "videos/one.mp4": "1", "videos/two.mp4": "2" }, [
		{ name: "translate", run: "mkdir -p out && sh -c 'cat \"$1\" > \"$2\"' _ {input} {output}", inputs: "videos/*.mp4", output: "out/{stem}.srt", order: 1 },
		{ name: "index", run: "ls out > out/index.txt", after: ["translate"], order: 0 },
	]);
	const run = (args) =>
		promisify(execFile)(process.execPath, [bin, "jobs", ...args, "--dir", root]).then(
			({ stdout }) => ({ code: 0, stdout }),
			(error) => ({ code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
		);
	const ok = await run(["run"]);
	assert.equal(ok.code, 0, ok.stdout + ok.stderr);
	assert.equal(await readFile(join(root, "out/two.srt"), "utf8"), "2");
	assert.match(await readFile(join(root, "out/index.txt"), "utf8"), /one\.srt/);
	await writeFile(join(root, ".shiftwork/jobs.json"), JSON.stringify({ jobs: [{ name: "bad", run: "exit 1" }] }));
	assert.equal((await run(["run"])).code, 2);
	await writeFile(join(root, ".shiftwork/jobs.json"), JSON.stringify({ jobs: [{ name: "bad" }] }));
	const invalid = await run(["run"]);
	assert.equal(invalid.code, 1);
	assert.match(invalid.stderr, /"run" must be a non-empty/);
});
