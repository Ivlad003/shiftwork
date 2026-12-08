import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	abTicket,
	buildAb,
	buildReflection,
	collectShiftLogs,
	collectTickets,
	findRepeatedSteps,
	findVerifyFailures,
	formatAb,
	formatReflection,
	normalizeCommand,
	parseShiftLog,
	pointedPaths,
	pointerUse,
	reflect,
	stepOf,
	suggestScript,
	writeReflection,
} from "../src/reflect.js";

const NOW = new Date("2026-10-04T12:00:00Z");

// `reflect` reads the user's shiftwork.json as `run` does: never the real one in these tests.
process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `shiftwork-reflect-test-no-agent-dir-${process.pid}`);

/** A shift log as createShiftLogger writes it: a start record, then the shift's events. */
function shiftLog(commands, { at = "2026-10-03T10:00:00.000Z", name = "bash" } = {}) {
	const lines = [{ at, type: "start", backend: "claude", model: "claude/haiku", attempt: 1 }];
	for (const command of commands) lines.push({ at, type: "tool", name, input: command });
	lines.push({ at, type: "turn", usage: { totalTokens: 10 } }, { at, type: "end", stopReason: "stop" });
	return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

const shift = (ticket, commands, n = 1) => ({ id: `${ticket}/attempt-${n}.jsonl`, ticket, steps: commands.map((c) => stepOf({ type: "tool", name: "bash", input: c })) });

test("normalizeCommand strips paths, numbers, hashes and quoted args to a template", () => {
	assert.equal(normalizeCommand("node --test packages/cli/test/reflect.test.js packages/cli/test/git.test.js"), "node --test <path>");
	assert.equal(normalizeCommand("git commit -m 'Fix the thing'"), "git commit -m <str>");
	assert.equal(normalizeCommand(`git commit -m "Other message"`), "git commit -m <str>");
	assert.equal(normalizeCommand("git show 4547f46"), "git show <sha>");
	assert.equal(normalizeCommand("sed -n 120,180p src/runner.js"), "sed -n <n> <path>");
	assert.equal(normalizeCommand("head -50 README.md"), "head -<n> <path>");
	assert.equal(normalizeCommand("  npm   test  "), "npm test");
	assert.equal(normalizeCommand("cd /work/repo && npm test"), "npm test", "a leading cd is where, not what");
	assert.equal(normalizeCommand("bash -lc 'npm run lint'"), "npm run lint", "a shell wrapper is unwrapped");
	assert.equal(normalizeCommand("npx vitest --reporter=dot src/a.test.ts"), "npx vitest --reporter=dot <path>");
});

test("stepOf keeps shell tool calls only", () => {
	assert.deepEqual(stepOf({ type: "tool", name: "Bash", input: "npm test" }), { template: "npm test", example: "npm test" });
	assert.equal(stepOf({ type: "tool", name: "shell", input: "git status" }).template, "git status");
	assert.equal(stepOf({ type: "tool", name: "Read", input: "src/a.js" }), null);
	assert.equal(stepOf({ type: "tool", name: "bash", input: "" }), null);
	assert.equal(stepOf({ type: "text", text: "hi" }), null);
});

test("parseShiftLog reads the start time and the shell steps; bad lines are skipped", () => {
	const text = `${shiftLog(["npm test", "git status"])}not json\n${JSON.stringify({ type: "tool", name: "Write", input: "a.txt" })}\n`;
	const parsed = parseShiftLog(text);
	assert.equal(parsed.at, "2026-10-03T10:00:00.000Z");
	assert.deepEqual(
		parsed.steps.map((s) => s.template),
		["npm test", "git status"],
	);
	assert.deepEqual(parsed.inputs, ["npm test", "git status", "a.txt"], "every tool call's input, shell or not, for pointer use");
});

test("findRepeatedSteps finds commands and sequences repeated across at least min shifts, ranked by occurrences × shifts", () => {
	const shifts = [
		shift("feat/01", ["npm install", "node --test a.test.js", "git add -A", "git commit -m 'one'"]),
		shift("feat/02", ["node --test b.test.js", "git add -A", "git commit -m 'two'"]),
		shift("feat/03", ["ls", "git add -A", "git commit -m 'three'", "node --test c.test.js"]),
		shift("feat/03", ["node --test c.test.js", "node --test d.test.js"], 2),
		shift("other/01", ["npm install"]),
	];
	const found = findRepeatedSteps(shifts, { min: 3 });
	const templates = found.map((c) => c.steps.join(" && "));
	assert.ok(templates.includes("git add -A && git commit -m <str>"), "the pair repeated in 3 shifts");
	assert.ok(!templates.includes("git add -A"), "a step always seen inside a longer sequence is reported as the sequence");
	assert.ok(!templates.includes("git commit -m <str>"));
	assert.ok(templates.includes("node --test <path>"));
	assert.ok(!templates.includes("npm install"), "2 shifts < min 3");
	assert.ok(!templates.includes("ls"), "trivial lookups are not scripts");
	assert.ok(!templates.includes("node --test <path> && node --test <path>"), "a step repeated with itself is not a sequence");

	const node = found.find((c) => c.steps.join(" && ") === "node --test <path>");
	assert.equal(node.occurrences, 5);
	assert.equal(node.shifts, 4);
	assert.equal(node.score, 20);
	assert.deepEqual(node.tickets, ["feat/01", "feat/02", "feat/03"]);
	assert.ok(node.examples.length >= 1 && node.examples.length <= 3);
	assert.equal(found[0], node, "ranked by score");

	assert.deepEqual(findRepeatedSteps(shifts, { min: 5 }), []);
});

test("findVerifyFailures spots the same failing command across attempts", () => {
	const tickets = [
		{
			id: "feat/01",
			text: "# 01\n\n## Comments\n\n### Shift 1\n- Verify: failed at `npm test` (exit 1)\n\n### Shift 2\n- Verify: failed at `npm test` (exit 1)\n\n### Shift 3\n- Verify: passed\n",
		},
		{ id: "feat/02", text: "# 02\n\n## Comments\n\n### Shift 1\n- Verify: failed at `npm run lint` (exit 2)\n" },
		{ id: "feat/03", text: "# 03\n\nBody mentions - Verify: failed at `npm test` outside comments\n\n## Comments\n\n### Shift 1\n- Verify: failed at `npm test` (exit 1)\n" },
	];
	assert.deepEqual(findVerifyFailures(tickets), [{ command: "npm test", failures: 3, tickets: ["feat/01", "feat/03"] }]);
	// An OpenSpec item's `## N.M` section is all Comments, with no heading of its own: collectTickets gives it as `comments`.
	const section = "## 1.1\n\n### Shift 1\n- Verify: failed at `npm run lint` (exit 2)\n\n### Shift 2\n- Verify: failed at `npm run lint` (exit 2)\n";
	assert.deepEqual(findVerifyFailures([{ id: "c/1.1", text: section, comments: section }]), [{ command: "npm run lint", failures: 2, tickets: ["c/1.1"] }]);
});

test("suggestScript names a script after the steps and writes a skeleton with the varying parts as arguments", () => {
	const s = suggestScript({ steps: ["git add -A", "git commit -m <str>"], examples: [["git add -A", "git commit -m 'x'"]], occurrences: 3, shifts: 3, tickets: ["a/01"] });
	assert.equal(s.name, "git-add-commit");
	assert.equal(s.path, "scripts/git-add-commit.sh");
	assert.match(s.skeleton, /^#!\/usr\/bin\/env bash/);
	assert.match(s.skeleton, /set -euo pipefail/);
	assert.match(s.skeleton, /git add -A\ngit commit -m "\$1"/);
	assert.match(s.skeleton, /usage: scripts\/git-add-commit\.sh <str>/);
	assert.equal(suggestScript({ steps: ["<path>"], examples: [], occurrences: 3, shifts: 3, tickets: [] }).name, "step");
});

test("buildReflection + formatReflection: a ranked report with templates, examples, tickets and a script per suggestion", () => {
	const shifts = ["a/01", "a/02", "b/01"].map((t) => shift(t, ["npm run build", "node --test x.test.js"]));
	const report = buildReflection({ shifts, tickets: [], min: 3, now: NOW });
	assert.equal(report.shiftsScanned, 3);
	assert.equal(report.candidates.length, 1);
	assert.equal(report.candidates[0].suggestion.name, "npm-run-build-node-test");
	const md = formatReflection(report);
	assert.match(md, /^# Shiftwork reflection — 2026-10-04/);
	assert.match(md, /npm run build && node --test <path>/);
	assert.match(md, /a\/01, a\/02, b\/01/);
	assert.match(md, /scripts\/npm-run-build-node-test\.sh/);
	assert.match(md, /```bash/);

	const empty = formatReflection(buildReflection({ shifts: [], tickets: [], min: 3, now: NOW }));
	assert.match(empty, /No step repeated/);
});

async function repo() {
	const root = await mkdtemp(join(tmpdir(), "shiftwork-reflect-"));
	const write = async (path, text) => {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), text);
	};
	return { root, write };
}

test("collectShiftLogs reads logs/<feature>/<NN>/attempt-*.jsonl and honours --since", async () => {
	const { root, write } = await repo();
	try {
		await write("logs/feat/01/attempt-1.jsonl", shiftLog(["npm test"]));
		await write("logs/feat/01/attempt-1.2.jsonl", shiftLog(["npm test"]));
		await write("logs/feat/02/attempt-2-a.jsonl", shiftLog(["npm test"], { at: "2026-09-01T00:00:00.000Z" }));
		await write("logs/runner-2026.log", "not a shift log\n");
		const all = await collectShiftLogs(root, { now: NOW });
		assert.deepEqual(all.map((s) => s.id).sort(), ["feat/01/attempt-1.2.jsonl", "feat/01/attempt-1.jsonl", "feat/02/attempt-2-a.jsonl"]);
		assert.equal(all.find((s) => s.id === "feat/01/attempt-1.jsonl").ticket, "feat/01");
		const recent = await collectShiftLogs(root, { now: NOW, sinceDays: 7 });
		assert.deepEqual(recent.map((s) => s.ticket), ["feat/01", "feat/01"]);
		assert.deepEqual(await collectShiftLogs(join(root, "nowhere"), { now: NOW }), []);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("writeReflection saves the report and files a ready-for-agent automate feature, one ticket per top suggestion", async () => {
	const { root } = await repo();
	try {
		const shifts = ["a/01", "a/02", "b/01"].map((t) => shift(t, ["npm run build", "make deploy-preview"]));
		shifts.push(...["c/01", "c/02", "c/03"].map((t) => shift(t, ["docker compose up -d", "ls"])));
		const report = buildReflection({ shifts, tickets: [], min: 3, now: NOW });
		const written = await writeReflection(root, report, { now: NOW });

		assert.equal(written.reportPath, join(root, ".scratch", "reflections", "2026-10-04.md"));
		assert.match(await readFile(written.reportPath, "utf8"), /npm run build && make deploy-preview/);

		assert.match(written.feature, /^automate-/);
		const featureDir = join(root, ".scratch", written.feature);
		const spec = await readFile(join(featureDir, "spec.md"), "utf8");
		assert.match(spec, /^# Spec: /);
		assert.match(spec, /\*\*Status:\*\* ready-for-agent/);
		assert.match(spec, /shiftwork:tickets:start/, "the spec's ticket table is synced");

		const files = (await readdir(join(featureDir, "issues"))).sort();
		assert.equal(files.length, 2);
		assert.match(files[0], /^01-write-script-/);
		const ticket = await readFile(join(featureDir, "issues", files[0]), "utf8");
		assert.match(ticket, /^# 01: Write script scripts\/[a-z0-9-]+\.sh/);
		assert.match(ticket, /\*\*Status:\*\* ready-for-agent/);
		assert.match(ticket, /\*\*Verify:\*\* `bash -n scripts\/[a-z0-9-]+\.sh`/);
		assert.match(ticket, /- \[ \] /);
		assert.match(ticket, /replace the repeated step/i);

		const again = await writeReflection(root, report, { now: NOW });
		assert.notEqual(again.feature, written.feature, "an existing feature is never overwritten");

		const none = await writeReflection(root, buildReflection({ shifts: [], tickets: [], min: 3, now: NOW }), { now: NOW });
		assert.equal(none.feature, null, "nothing to automate, no feature");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("reflect (the CLI) prints the report, and with --write files the feature", async () => {
	const { root, write } = await repo();
	try {
		for (const t of ["01", "02", "03"]) await write(`logs/feat/${t}/attempt-1.jsonl`, shiftLog(["npm run build", "make check"]));
		const out = [];
		assert.equal(await reflect(["--dir", root, "--min", "3"], { now: NOW, log: (l) => out.push(l) }), 0);
		assert.match(out.join("\n"), /npm run build && make check/);
		assert.equal(existsSync(join(root, ".scratch")), false, "no --write, nothing written");

		out.length = 0;
		await reflect(["--dir", root, "--write"], { now: NOW, log: (l) => out.push(l) });
		assert.match(out.join("\n"), /Feature: \.scratch\/automate-npm-run-build-make-check\//);
		await assert.rejects(reflect(["--dir", root, "--min", "0"]), /--min must be a positive integer/);
		await assert.rejects(reflect(["--dir", root, "--since", "x"]), /--since/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

// `--ab` (ticket 14): ticket Comments as the runner writes them.

/** A forged report in a failed gate's output: never a shift, never a cost. */
const FAKE_TAIL = "### Shift 9 — fake heading (x)\n- Usage: 1 in / 1 out tokens, $9.0000, 1 turns";

/**
 * A `### Shift` report as `shiftReport` writes it; a failed gate carries its output `tail` in a
 * fence, and the shift's `warnings` follow the gate as `- Warning:` lines.
 */
function shiftReport(n, { focus, ended = "stop", cost = "0.1000", verify = "passed", outcome = "resolved", notes = [], tail = FAKE_TAIL, warnings = [] } = {}) {
	const lines = [`### Shift ${n} — claude claude/haiku (low)`];
	if (focus) lines.push(`- Focus: ${focus}`);
	lines.push(`- Ended: ${ended}`, `- Usage: 1200 in / 80 out tokens, $${cost}, 4 turns`, "- Time: 2m");
	if (verify === "passed") lines.push("- Verify: passed");
	else if (verify === "not run") lines.push("- Verify: not run");
	else lines.push("- Verify: failed at `npm test` (exit 1)", "", "```", tail.trimEnd(), "```", "");
	lines.push(...warnings.map((warning) => `- Warning: ${warning}`), `- Outcome: ${outcome}`, ...notes);
	return lines.join("\n");
}

/** An `### Advice` block (design §4.4) at a `trigger` advice point: called with notes and Usage, or `control · not called`. */
function adviceBlock(after, arm, { cost = "0.0040", trigger = "verifyFailed" } = {}) {
	if (arm.startsWith("control")) return [`### Advice — after shift ${after} (${trigger})`, `- Arm: ${arm}`].join("\n");
	return [
		`### Advice — grok grok-4.7 (high) after shift ${after} (${trigger})`,
		`- Arm: ${arm}`,
		"- critical: prompt.test.js:44 expects the Research line before the attempt line.",
		`- Usage: 5800 in / 310 out tokens, $${cost}, 3 turns`,
		"- Time: 48s",
	].join("\n");
}

/** A review (formatReviewComment) whose gate failed, its output `tail` in a fence, then its `after` lines (none: it ends at its fence). */
const redReview = (tail, after = []) =>
	["### Review — claude claude/opus (high)", "- Verdict: reopen — the gate is red", "- Time: 3m", "- Verify: failed at `npm test` (exit 1)", "", "```", tail, "```", ...after].join("\n");

const ticketText = (status, ...blocks) => `# 01: A ticket\n\n**Status:** ${status}\n**Type:** code\n\n## Comments\n\n${blocks.join("\n\n")}\n`;
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);
const ON = "on · 2 pointers · skills none · .scratch/a/focus/01.md";
const CONTROL = "control · 1 pointers · skills none · .scratch/a/focus/03.md";

test("--ab focus arms: on and control tickets land in separate arms with their rates; an `on (ticket)` ticket is in neither", () => {
	const tickets = [
		// on: resolved at the first attempt.
		{ id: "a/01", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: ON, cost: "0.1000" })) },
		// on: a failed gate, then resolved.
		{
			id: "a/02",
			status: "resolved",
			text: ticketText("resolved", shiftReport(1, { focus: ON, verify: "failed", outcome: "new attempt" }), shiftReport(2, { focus: ON, cost: "0.2000" })),
		},
		// control: needs-info after a failed gate.
		{
			id: "a/03",
			status: "needs-info",
			text: ticketText("needs-info", shiftReport(1, { focus: CONTROL, cost: "0.0500", verify: "failed", outcome: "needs-info: verify gate failed after 1 attempts" })),
		},
		// control: the gate passed, a review reopened it, then resolved.
		{
			id: "a/04",
			status: "resolved",
			text: ticketText(
				"resolved",
				shiftReport(1, { focus: CONTROL, cost: "0.0500", outcome: "verify passed; review before landing" }),
				"### Review — claude claude/opus (high)\n- Verdict: reopen — the test does not cover the error path\n- Time: 3m",
				shiftReport(2, { focus: CONTROL, cost: "0.0500" }),
			),
		},
		// A ticket line forced the arm: left out.
		{ id: "a/05", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: "on (ticket) · 2 pointers · skills none · .scratch/a/focus/05.md" })) },
		// No focus line at all (focus off for it), and a failed focus: in no arm.
		{ id: "a/06", status: "resolved", text: ticketText("resolved", shiftReport(1)) },
		{ id: "a/07", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: "failed (EACCES: permission denied)" })) },
	];
	assert.deepEqual(abTicket(tickets[4]).focus, { arm: "on", forced: true });
	assert.equal(abTicket(tickets[5]).focus, null);
	assert.equal(abTicket(tickets[6]).focus, null);
	assert.equal(abTicket(tickets[2]).shifts, 1, "a `### Shift` heading inside the gate's output is not a shift");
	close(abTicket(tickets[2]).cost, 0.05);

	const ab = buildAb({ tickets });
	const arms = Object.fromEntries(ab.focus.arms.map((a) => [a.arm, a]));
	assert.deepEqual(Object.keys(arms), ["on", "control"]);
	assert.equal(arms.on.tickets, 2);
	assert.equal(arms.on.firstAttempt, 1);
	assert.equal(arms.on.resolved, 2);
	assert.equal(arms.on.shifts, 3);
	assert.equal(arms.on.reopened, 0);
	close(arms.on.cost, 0.4);
	assert.equal(arms.control.tickets, 2);
	assert.equal(arms.control.firstAttempt, 0, "a reopen is no first-attempt resolve");
	assert.equal(arms.control.resolved, 1);
	assert.equal(arms.control.reopened, 1);
	close(arms.control.cost, 0.15);
	assert.equal(ab.focus.forced, 1);

	const md = formatAb(ab).join("\n");
	assert.match(md, /\| on \| 2 \| 50% \(1\/2\) \| 1\.5 \| 0% \(0\/2\) \| \$0\.2000 \|/);
	assert.match(md, /\| control \| 2 \| 0% \(0\/2\) \| 1\.5 \| 50% \(1\/2\) \| \$0\.1500 \|/);
	assert.match(md, /Left out: 1 ticket whose arm a ticket line forced/);
	assert.doesNotMatch(md.split("### Advisor")[0], /Nothing to compare/, "two arms: something to compare");
});

test("--ab first-attempt resolve: a ticket that went to needs-info on the way (a budget stop, answered, then resolved) is not one", () => {
	const stopped = {
		id: "a/11",
		status: "resolved",
		text: ticketText(
			"resolved",
			shiftReport(1, { focus: ON, verify: "not run", outcome: "new attempt" }),
			// The runner's budget stop, then the operator's answer, then the shift that resolved it.
			"- Branch kept: shiftwork/a-11\n- Stopped: ticket budget exhausted (maxTurns 80 / 80)",
			"Answer: keep the old parser and add the flag beside it.",
			shiftReport(2, { focus: ON }),
		),
	};
	const clean = { id: "a/12", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: ON })) };
	const read = abTicket(stopped);
	assert.equal(read.needsInfo, true);
	assert.equal(read.failedGate, false, "no gate failed and no review reopened it: only the needs-info rules it out");
	assert.equal(read.reopened, false);
	assert.equal(abTicket(clean).needsInfo, false);

	const ab = buildAb({ tickets: [stopped, clean] });
	assert.equal(ab.focus.arms.length, 1);
	const [on] = ab.focus.arms;
	assert.equal(on.tickets, 2);
	assert.equal(on.resolved, 2);
	assert.equal(on.firstAttempt, 1, "a ticket that needed a human did not resolve at its first try");
	assert.match(formatAb(ab).join("\n"), /\| on \| 2 \| 50% \(1\/2\) \| 1\.5 \|/);
});

test("--ab: an unresolved ticket is in its arms but never resolved or resolved at the first attempt, however clean its shifts", () => {
	// Its gate passed and its review before landing is still running: claimed, with nothing against it.
	const reviewing = { id: "a/40", status: "claimed", text: ticketText("claimed", shiftReport(1, { focus: ON, outcome: "verify passed; review before landing" })) };
	const clean = { id: "a/41", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: ON })) };
	const read = abTicket(reviewing);
	assert.deepEqual([read.resolved, read.failedGate, read.reopened, read.needsInfo], [false, false, false, false]);
	const focus = buildAb({ tickets: [reviewing, clean] });
	const [on] = focus.focus.arms;
	assert.deepEqual([on.tickets, on.resolved, on.firstAttempt], [2, 1, 1]);
	assert.match(formatAb(focus).join("\n").split("### Advisor")[0], /\| on \| 2 \| 50% \(1\/2\) \| 1\.0 \| 0% \(0\/2\) \| \$0\.2000 \|/);
	// An arm with no resolved ticket has no cost per resolved ticket.
	const stuck = { id: "a/42", status: "needs-info", text: ticketText("needs-info", shiftReport(1, { focus: CONTROL, verify: "failed", outcome: "needs-info: verify gate failed after 1 attempts" })) };
	assert.match(formatAb(buildAb({ tickets: [clean, stuck] })).join("\n").split("### Advisor")[0], /\| control \| 1 \| 0% \(0\/1\) \| 1\.0 \| 0% \(0\/1\) \| — \|/);

	// After the advice point: a passing shift whose review is still running, and a shift a STOP file
	// ended (back to ready-for-agent). Neither went to needs-info, and neither is resolved.
	const advised = (id, status, last) => ({ id, status, text: ticketText(status, shiftReport(1, { verify: "failed", outcome: "new attempt" }), adviceBlock(1, "on"), last) });
	const tickets = [
		advised("b/10", "claimed", shiftReport(2, { outcome: "verify passed; review before landing" })),
		advised("b/11", "ready-for-agent", shiftReport(2, { ended: "STOP file", verify: "not run", outcome: "stopped: STOP file" })),
		advised("b/12", "resolved", shiftReport(2)),
	];
	for (const ticket of tickets) assert.equal(abTicket(ticket).advice.needsInfo, false, ticket.id);
	const advisor = buildAb({ tickets });
	const [advisorOn] = advisor.advisor.arms;
	assert.deepEqual([advisorOn.arm, advisorOn.tickets, advisorOn.resolved, advisorOn.shifts], ["on", 3, 1, 3]);
	// Cost after / ticket is over every ticket of the arm, resolved or not: 3 × ($0.0040 advice + $0.1000 shift) / 3.
	assert.match(formatAb(advisor).join("\n").split("### Advisor")[1], /\| on \| 3 \| 33% \(1\/3\) \| 1\.0 \| \$0\.1040 \| 0% \(0\/3\) \|/);
});

test("--ab: a passing gate on a branch that changed its frozen paths is a failed attempt", () => {
	const frozen = {
		id: "a/19",
		status: "resolved",
		text: ticketText("resolved", shiftReport(1, { focus: ON, outcome: "new attempt", notes: ["- Frozen paths changed: test/a.test.js"] }), shiftReport(2, { focus: ON })),
	};
	// The same two shifts without the frozen-path hit (a handoff, say): no failed attempt.
	const handedOff = { ...frozen, id: "a/20", text: ticketText("resolved", shiftReport(1, { focus: ON, outcome: "new attempt" }), shiftReport(2, { focus: ON })) };
	assert.equal(abTicket(frozen).failedGate, true);
	assert.equal(abTicket(handedOff).failedGate, false);
	const [on] = buildAb({ tickets: [frozen, handedOff] }).focus.arms;
	assert.deepEqual([on.tickets, on.resolved, on.firstAttempt], [2, 2, 1]);
});

test("--ab: the failed gate of a shift a budget cut short and handed on is no failed attempt, as the runner counts none", () => {
	// As in a real ticket: the shift ran out of wall time, the runner ran the gate on the half-done
	// work anyway, it failed, and the handoff note sent the ticket to the next shift, which resolved it.
	const budget = (n) => shiftReport(n, { focus: ON, ended: "budget", verify: "failed", outcome: "new attempt", tail: "[shiftwork] timed out after 10 min (verifyTimeoutMin)" });
	const runnerNote = (n) =>
		[
			`### Handoff — shift ${n}, grok:grok-4.6 → claude/haiku, reason: budget.maxWallMin (22.26 / 20)`,
			"- Last output:",
			"",
			"```",
			"Unit tests passed. Next I'll run the full `npm test` gate.",
			"```",
			"",
			"- Diff stat:",
			"",
			"```",
			" packages/cli/test/cli-path.test.js | 58 ++++++++++++++++++++++++++----",
			" 1 file changed, 51 insertions(+), 7 deletions(-)",
			"```",
			"",
			"- Verify failure: `npm test` (exit 124)",
		].join("\n");
	const budgetEnded = { id: "a/26", status: "resolved", text: ticketText("resolved", `${budget(1)}\n${runnerNote(1)}`, shiftReport(2, { focus: ON, cost: "0.2000" })) };
	// The agent wrote its own `### Handoff` note at the soft limit: the runner writes none.
	const agentNote = "### Handoff\nDone: the parser. Left: the flag's tests.";
	const agentEnded = {
		id: "a/27",
		status: "resolved",
		text: ticketText("resolved", agentNote, shiftReport(1, { focus: ON, ended: "agent-handoff", verify: "failed", outcome: "new attempt" }), shiftReport(2, { focus: ON, cost: "0.2000" })),
	};
	// The same failed gate on a shift that ran to its end: a failed attempt.
	const ranOut = { id: "a/28", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: ON, verify: "failed", outcome: "new attempt" }), shiftReport(2, { focus: ON, cost: "0.2000" })) };
	for (const ticket of [budgetEnded, agentEnded]) {
		const read = abTicket(ticket);
		assert.deepEqual([read.shifts, read.failedGate, read.needsInfo], [2, false, false], ticket.id);
		close(read.cost, 0.3);
	}
	assert.equal(abTicket(ranOut).failedGate, true);
	const [on] = buildAb({ tickets: [budgetEnded, agentEnded, ranOut] }).focus.arms;
	assert.deepEqual([on.tickets, on.resolved, on.firstAttempt], [3, 3, 2]);

	// A handoff past maxHandoffs still sends it to needs-info; a frozen-path hit still fails the attempt.
	const overLimit = shiftReport(1, { focus: ON, ended: "budget", verify: "failed", outcome: "needs-info: maxHandoffs (2) exceeded", tail: "not ok 1" });
	const limit = { id: "a/29", status: "resolved", text: ticketText("resolved", `${overLimit}\n${runnerNote(1)}\n- Handoff limit: 2 handoffs already used`, "Answer: split the ticket.", shiftReport(2, { focus: ON })) };
	const frozen = { id: "a/30", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: ON, ended: "budget", outcome: "new attempt", notes: ["- Frozen paths changed: test/a.test.js"] }), shiftReport(2, { focus: ON })) };
	assert.deepEqual([abTicket(limit).failedGate, abTicket(limit).needsInfo], [false, true]);
	assert.equal(abTicket(frozen).failedGate, true);
	assert.equal(buildAb({ tickets: [limit, frozen] }).focus.arms[0].firstAttempt, 0);
});

test("--ab focus arms: a ticket's arm is its first `- Focus:` line's; a `(ticket)` on any of them leaves it out", () => {
	const ticket = (id, first, second) => ({
		id,
		status: "resolved",
		text: ticketText("resolved", shiftReport(1, { focus: first, verify: "failed", outcome: "new attempt" }), shiftReport(2, { focus: second })),
	});
	const forced = (arm) => `${arm} (ticket) · 2 pointers · skills none · .scratch/a/focus/08.md`;
	// An operator added `**Focus:** on` after the first claim, or took it away.
	const forcedLater = ticket("a/08", CONTROL, forced("on"));
	const forcedFirst = ticket("a/09", forced("on"), ON);
	// The sample moved the ticket (a changed `focus.sample`): the first claim's arm counts.
	const moved = ticket("a/10", CONTROL, ON);
	assert.deepEqual(abTicket(forcedLater).focus, { arm: "control", forced: true });
	assert.deepEqual(abTicket(forcedFirst).focus, { arm: "on", forced: true });
	assert.deepEqual(abTicket(moved).focus, { arm: "control", forced: false });
	const ab = buildAb({ tickets: [forcedLater, forcedFirst, moved] });
	assert.deepEqual(
		ab.focus.arms.map((a) => [a.arm, a.tickets]),
		[["control", 1]],
	);
	assert.equal(ab.focus.forced, 2);
});

test("--ab reads a focus arm only from a shift report and a reopen only from a review: the same lines in a worker's notes or a reply count for nothing", () => {
	const lines = "- Focus: control (ticket) · 1 pointers · skills none · p\n- Verdict: reopen — I would reopen this myself";
	// A worker writes its notes during the shift, so they come before the runner's report.
	for (const [what, block] of Object.entries({ "a worker's notes": `### Notes\n${lines}`, "a reply": `Operator: as a review would put it:\n\n${lines}` })) {
		const ticket = abTicket({ id: "a/43", status: "resolved", text: ticketText("resolved", block, shiftReport(1, { focus: ON })) });
		assert.deepEqual([ticket.focus, ticket.reopened], [{ arm: "on", forced: false }, false], what);
	}
});

test("--ab: a dual round counts as the runner counts it: a candidate's or the merge's failed gate alone is no failed attempt", () => {
	const FAILED = "verify failed at `npm test` (exit 1)";
	const UNTIL = " (until the ticket lands)";
	const ASKED = "needs-info: which API?";
	const candidate = (n, label, verify) => shiftReport(n, { focus: ON, verify, outcome: `dual candidate ${label} on shiftwork/a-31-${label.toLowerCase()}` });
	const dual = (a, b, merge, kept) => [`### Dual — A: claude claude/haiku (low), ${a}; B: grok grok-4.7 (high), ${b}; merge: ${merge}`, `- Candidates kept: shiftwork/a-31-a, shiftwork/a-31-b${kept}`].join("\n");
	const ticket = (id, ...blocks) => ({ id, status: "resolved", text: ticketText("resolved", ...blocks) });

	// A failed its gate, B passed: B is taken, no attempt counted.
	const oneFailed = ticket("a/31", candidate(1, "A", "failed"), candidate(2, "B", "passed"), dual(FAILED, "verify passed", "skipped — only B passed its gate", UNTIL));
	// Both passed, the merge failed its gate: it is dropped and A taken, no attempt counted.
	const mergeFailed = ticket(
		"a/32",
		candidate(1, "A", "passed"),
		candidate(2, "B", "passed"),
		shiftReport(3, { verify: "failed", outcome: "dual merge of A and B from shiftwork/a-32-a" }),
		dual("verify passed", "verify passed", `claude claude/opus (high), ${FAILED}; took A`, UNTIL),
	);
	// Neither passed: a failed attempt; the next one starts from the target.
	const neither = ticket("a/33", candidate(1, "A", "failed"), candidate(2, "B", "failed"), dual(FAILED, FAILED, "skipped — neither passed its gate", `${UNTIL}; the next attempt starts from the target`), shiftReport(3, { focus: ON }));
	// Both asked: the ticket went to needs-info, with no failed attempt; answered, then resolved.
	const asked = ticket("a/34", candidate(1, "A", "not run"), candidate(2, "B", "not run"), dual(ASKED, ASKED, "skipped — neither passed its gate", ""), "Answer: the v2 API.", shiftReport(3, { focus: ON }));
	// One asked beside a failed gate, on the last attempt: a failed attempt, and needs-info.
	const lastAttempt = ticket("a/35", candidate(1, "A", "not run"), candidate(2, "B", "failed"), dual(ASKED, FAILED, "skipped — neither passed its gate", ""), "Answer: the v2 API.", shiftReport(3, { focus: ON }));
	// A resolved round, then a frozen-path hit: its note is a comment of its own, under the `### Dual` block.
	const frozen = ticket("a/36", candidate(1, "A", "passed"), candidate(2, "B", "failed"), dual("verify passed", FAILED, "skipped — only A passed its gate", UNTIL), "- Frozen paths changed: test/a.test.js", shiftReport(3, { focus: ON }));
	// A stopped round keeps its candidates: no needs-info.
	const stopped = ticket("a/37", candidate(1, "A", "passed"), candidate(2, "B", "passed"), dual("verify passed", "verify passed", "stopped before it started", ""), shiftReport(3, { focus: ON }));
	const read = (t) => {
		const { shifts, failedGate, needsInfo } = abTicket(t);
		return { shifts, failedGate, needsInfo };
	};
	assert.deepEqual(read(oneFailed), { shifts: 2, failedGate: false, needsInfo: false });
	assert.deepEqual(read(mergeFailed), { shifts: 3, failedGate: false, needsInfo: false });
	assert.deepEqual(read(neither), { shifts: 3, failedGate: true, needsInfo: false });
	assert.deepEqual(read(asked), { shifts: 3, failedGate: false, needsInfo: true });
	assert.deepEqual(read(lastAttempt), { shifts: 3, failedGate: true, needsInfo: true });
	assert.deepEqual(read(frozen), { shifts: 3, failedGate: true, needsInfo: false });
	assert.deepEqual(read(stopped), { shifts: 3, failedGate: false, needsInfo: false });

	const [on] = buildAb({ tickets: [oneFailed, mergeFailed, neither, asked, lastAttempt, frozen, stopped] }).focus.arms;
	assert.deepEqual([on.tickets, on.resolved, on.firstAttempt], [7, 7, 3]);
});

test("--ab: each line the runner writes when a ticket goes to needs-info marks it; a research rollback's kept branch does not", () => {
	const review = (verdict) => `### Review — claude claude/opus (high)\n- Verdict: ${verdict}\n- Time: 3m\n- Verify: passed`;
	const signals = {
		"a blocked handoff": "### Handoff blocked\n- Reason: ticket budget exhausted (maxTurns 80 / 80)",
		"a needs-info outcome": shiftReport(1, { verify: "failed", outcome: "needs-info: verify gate failed after 2 attempts" }),
		"a budget stop": "- Stopped: ticket budget exhausted (maxTurns 80 / 80)",
		"a review that kept rejecting it": "- Review rejected it 3 times; branch shiftwork/a-21 kept",
		"a review with no verdict": `${review("none — two review shifts gave no verdict")}\n<shiftwork:needs-info reason="two review shifts gave no verdict"/>`,
		"a kept branch": "- Branch kept: shiftwork/a-21",
		// After an accepted before-land review, a landing that fails writes its notes and nothing else.
		"a landing that failed after the review": `${review("accept — covers the ticket")}\n\n- Landed: merge conflict in the target; branch shiftwork/a-21 kept (Command failed: git merge -q --no-ff)`,
		"a gate that failed on the branch rebased onto a moved target": `${review("accept — covers the ticket")}\n\n- Target moved to abc1234: branch rebased onto it, verify gate re-run: failed at \`npm test\` (1)`,
		"a target that kept moving": `${review("accept — covers the ticket")}\n\n${["abc1234", "bcd2345"].map((c) => `- Target moved to ${c}: branch rebased onto it, verify gate re-run: passed`).join("\n")}`,
	};
	for (const [what, block] of Object.entries(signals)) {
		const ticket = abTicket({ id: "a/21", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: ON, verify: "not run", outcome: "new attempt" }), block, shiftReport(2, { focus: ON })) });
		assert.equal(ticket.needsInfo, true, what);
	}
	const quiet = {
		"a research rollback": shiftReport(1, { verify: "not run", outcome: "needs-research: which parser to keep → a/22", notes: ["- Branch kept: shiftwork/a-21"] }),
		"a new attempt": shiftReport(1, { verify: "failed", outcome: "new attempt" }),
		"an accepting review": review("accept — covers the ticket"),
		"a landing after a moved target": `${review("accept — covers the ticket")}\n\n- Target moved to abc1234: branch rebased onto it, verify gate re-run: passed\n- Landed: merged shiftwork/a-21 into main`,
		"a landing conflict redone on the new target": `${review("accept — covers the ticket")}\n\n- Landed: merge conflict in src/a.js with the landed abc1234; branch shiftwork/a-21 kept\n- Landing conflict with src/a.js; redone on top of abc1234`,
	};
	for (const [what, block] of Object.entries(quiet)) {
		const ticket = abTicket({ id: "a/21", status: "resolved", text: ticketText("resolved", block, shiftReport(2, { focus: ON })) });
		assert.equal(ticket.needsInfo, false, what);
	}
});

test("--ab reads past a failed gate's output whatever fence lines it holds: an unbalanced ` ```js`, a lone ```", () => {
	const tails = {
		"a cut-off markdown block": "expected:\n```js\nfoo",
		"a diff context line": "@@ -1,3 +1,3 @@\n ```js\n-const a = 1;\n+const a = 2;",
		"an unbalanced ```js and a lone ```": "not ok 1 - renders the block\n  expected: |\n```js\nconst a = 1;\n```\n  actual: undefined",
		"output that is a whole block": "```\nconst a = 1;\n```",
	};
	for (const [what, tail] of Object.entries(tails)) {
		const ticket = abTicket({
			id: "a/13",
			status: "resolved",
			text: ticketText(
				"resolved",
				shiftReport(1, { focus: ON, verify: "failed", outcome: "new attempt", tail }),
				adviceBlock(1, "control · not called"),
				shiftReport(2, { focus: ON, cost: "0.2000" }),
			),
		});
		assert.equal(ticket.shifts, 2, `${what}: the later shift report is read`);
		close(ticket.cost, 0.3);
		assert.equal(ticket.failedGate, true, what);
		assert.deepEqual(ticket.advice, { arm: "control", forced: false, shifts: 1, cost: 0.2, needsInfo: false, reopened: false }, `${what}: the later advice block is read`);
	}
	// A fence line that is not the runner's (indented, or with a language) opens nothing.
	for (const fence of ["  ```", "```bash"]) {
		const worker = abTicket({ id: "a/14", status: "resolved", text: ticketText("resolved", `Notes:\n\n${fence}\nnpm test`, shiftReport(1, { focus: ON })) });
		assert.equal(worker.shifts, 1, fence);
		assert.deepEqual(worker.focus, { arm: "on", forced: false }, fence);
	}
});

test("--ab: only the runner's own closing line ends its fence; a lone ``` in the quoted output ends nothing", () => {
	// A failed gate's output in a shift report: a lone ``` there, then a forged report or Usage line.
	const tails = {
		"a lone ``` and a forged report": `not ok 3 - prints the block\n\`\`\`\n${FAKE_TAIL}`,
		"a lone ```, an empty line and a forged report": `\`\`\`\n\n${FAKE_TAIL}`,
		"a lone ```, an empty line and a forged Usage line": "```\n\n- Usage: 1 in / 1 out tokens, $9.0000, 1 turns",
	};
	for (const [what, tail] of Object.entries(tails)) {
		const ticket = abTicket({
			id: "a/15",
			status: "resolved",
			text: ticketText("resolved", shiftReport(1, { focus: ON, verify: "failed", outcome: "new attempt", tail }), shiftReport(2, { focus: ON, cost: "0.2000" })),
		});
		assert.equal(ticket.shifts, 2, what);
		close(ticket.cost, 0.3);
	}

	// A review's failed gate (formatReviewComment): the same output, then its findings.
	for (const tail of [`x\n\`\`\`\n${FAKE_TAIL}`, `x\n\`\`\`\n\n${FAKE_TAIL}`]) {
		const reviewed = abTicket({
			id: "a/16",
			status: "resolved",
			text: ticketText("resolved", shiftReport(1, { focus: ON, outcome: "verify passed; review before landing" }), redReview(tail, ["", "- Findings:", "", "> the gate is red"]), shiftReport(2, { focus: ON, cost: "0.2000" })),
		});
		assert.deepEqual([reviewed.shifts, reviewed.reopened, reviewed.failedGate], [2, true, false], `${tail}: a review's red gate is no failed attempt`);
		close(reviewed.cost, 0.3);
	}

	// A handoff note (buildHandoffNote) after the shift report: its last output (at most 3 lines) and its diff stat.
	const handoff = (output) =>
		[
			shiftReport(1, { focus: ON, verify: "not run", outcome: "new attempt" }),
			"### Handoff — shift 1, claude/haiku → grok/grok-4.7, reason: usage limit",
			"- Last output:",
			"",
			"```",
			output,
			"```",
			"",
			"- Diff stat:",
			"",
			"```",
			" src/a.js | 2 +-",
			" 1 file changed, 1 insertion(+), 1 deletion(-)",
			"```",
		].join("\n");
	for (const output of [`\`\`\`\n${FAKE_TAIL}`, "Done.", "```bash\nnpm test\n```"]) {
		const ticket = abTicket({ id: "a/17", status: "resolved", text: ticketText("resolved", handoff(output), shiftReport(2, { focus: ON, cost: "0.2000" })) });
		assert.equal(ticket.shifts, 2, output);
		close(ticket.cost, 0.3);
	}
	// A runner's handoff note cut off inside its fence, with no ``` line after it: the rest of the ticket is its output.
	const cut = handoff(FAKE_TAIL).split("\n```\n\n- Diff stat:")[0];
	const cutOff = abTicket({ id: "a/17", status: "ready-for-agent", text: ticketText("ready-for-agent", cut) });
	assert.equal(cutOff.shifts, 1);
	close(cutOff.cost, 0.1);

	// A fence someone else wrote (with a language, or under a line of text), closed after an empty line: no runner fence, nothing skipped.
	for (const notes of ["Ran it myself:\n```bash\nnpm test\n\n```", "Output:\n```\nok\n\n```", "Output:\n\n```\nok\n\n```"]) {
		const ticket = abTicket({ id: "a/18", status: "resolved", text: ticketText("resolved", notes, shiftReport(1, { focus: ON }), shiftReport(2, { focus: ON, cost: "0.2000" })) });
		assert.equal(ticket.shifts, 2, notes);
		close(ticket.cost, 0.3);
	}
});

test("--ab reads past a gate's fence followed by a `- Warning:` line, in a shift report and in a review", () => {
	const warning = "missing skill path: /home/me/.agents/skills/tdd/SKILL.md";
	// A route with a missing preloaded skill warns on every shift it runs; the handoff to another route's shift does not.
	const shifts = abTicket({
		id: "a/38",
		status: "resolved",
		text: ticketText(
			"resolved",
			shiftReport(1, { focus: ON, verify: "failed", outcome: "new attempt", warnings: [warning] }),
			shiftReport(2, { focus: ON, cost: "0.2000", verify: "failed", outcome: "new attempt" }),
			shiftReport(3, { focus: ON, cost: "0.4000" }),
		),
	});
	assert.deepEqual([shifts.shifts, shifts.failedGate], [3, true]);
	close(shifts.cost, 0.7);

	// formatReviewComment writes the review shift's warnings after its gate, then its findings.
	const landing = (n, cost) => shiftReport(n, { focus: ON, cost, outcome: "verify passed; review before landing" });
	const reviews = abTicket({
		id: "a/39",
		status: "resolved",
		text: ticketText(
			"resolved",
			landing(1, "0.1000"),
			redReview(FAKE_TAIL, ["", `- Warning: ${warning}`, "- Findings:", "", "> the gate is red"]),
			landing(2, "0.2000"),
			redReview(FAKE_TAIL, ["", "- Findings:", "", "> the gate is still red"]),
			shiftReport(3, { focus: ON, cost: "0.4000" }),
		),
	});
	assert.deepEqual([reviews.shifts, reviews.reopened, reviews.failedGate], [3, true, false]);
	close(reviews.cost, 0.7);
});

test("--ab: a review that ends at its fence closes there, not at a later report's fence", () => {
	const landing = shiftReport(1, { focus: ON, outcome: "verify passed; review before landing" });
	// No findings, warnings or follow-up: the next comment follows its closing fence. A free-text one, then a failed shift and a passing one.
	const endsAtFence = abTicket({
		id: "a/23",
		status: "resolved",
		text: ticketText(
			"resolved",
			landing,
			redReview(FAKE_TAIL),
			"Operator: please also cover the error path.",
			shiftReport(2, { focus: ON, cost: "0.2000", verify: "failed", outcome: "new attempt", tail: "not ok 2" }),
			shiftReport(3, { focus: ON, cost: "0.4000" }),
		),
	});
	assert.deepEqual([endsAtFence.shifts, endsAtFence.failedGate, endsAtFence.reopened], [3, true, true]);
	close(endsAtFence.cost, 0.7);

	// The next comment as the runner writes it after a review: the next shift's report, or the landing's notes. A lone ``` in the output ends nothing.
	for (const next of [shiftReport(2, { focus: ON, cost: "0.2000" }), `- Landed: merged shiftwork/a-23 into main\n\n${shiftReport(2, { focus: ON, cost: "0.2000" })}`]) {
		const ticket = abTicket({ id: "a/23", status: "resolved", text: ticketText("resolved", landing, redReview(`x\n\`\`\`\n${FAKE_TAIL}`), next) });
		assert.equal(ticket.shifts, 2, next);
		close(ticket.cost, 0.3);
	}
	// A review that is the ticket's last comment closes at the fence followed by nothing, past a lone ``` in its output.
	const last = abTicket({ id: "a/23", status: "ready-for-agent", text: ticketText("ready-for-agent", landing, redReview(`x\n\`\`\`\n${FAKE_TAIL}`)) });
	assert.deepEqual([last.shifts, last.reopened], [1, true]);
	close(last.cost, 0.1);

	// The quoted output is at most 4000 characters (verify.js): a closing fence further on is never this gate's, however it is followed.
	const passing = Array.from({ length: 30 }, (_, i) => shiftReport(i + 2, { focus: ON, cost: "0.0100" }));
	assert.ok(passing.join("\n\n").length > 4000);
	const far = abTicket({
		id: "a/24",
		status: "resolved",
		text: ticketText("resolved", landing, redReview(FAKE_TAIL), "Operator: one more round.", ...passing, redReview("not ok 2", ["", "- Findings:", "", "> still red"])),
	});
	assert.equal(far.shifts, 31);
	close(far.cost, 0.1 + 30 * 0.01);
});

test("--ab: a runner fence opens only in the runner's own block; a gate a worker quotes under `### Notes` hides nothing", () => {
	const gate = (n, cost) => shiftReport(n, { focus: ON, cost, verify: "failed", outcome: "new attempt", tail: "not ok 1" });
	const quotes = {
		"a gate in the runner's words, then prose": ["### Notes", "- Verify: failed at `npm test` (exit 1)", "", "```", "not ok 1 - old failure", "```", "", "I fixed the parser; the gate passes locally."].join("\n"),
		"a gate in the runner's words, never closed": ["### Notes", "- Verify: failed at `npm test` (exit 1)", "", "```", "not ok 1 - old failure", "", "I fixed the parser."].join("\n"),
		"a last output never closed": ["### Notes", "- Last output:", "", "```", "Done."].join("\n"),
		"a diff stat never closed": ["### Handoff", "- Diff stat:", "", "```", " src/a.js | 2 +-"].join("\n"),
	};
	for (const [what, notes] of Object.entries(quotes)) {
		const ticket = abTicket({ id: "a/25", status: "resolved", text: ticketText("resolved", gate(1, "0.1000"), notes, gate(2, "0.2000"), shiftReport(3, { focus: ON, cost: "0.3000" })) });
		assert.equal(ticket.shifts, 3, what);
		close(ticket.cost, 0.6);
	}
});

test("reflect --ab on an OpenSpec tracker: each item reads only its own `## N.M` section of the change's .shiftwork.md", async () => {
	const { root, write } = await repo();
	const focusOf = (arm, item) => `${arm} · 1 pointers · skills none · openspec/changes/c/.shiftwork-focus/${item}.md`;
	const state = [
		"# Shiftwork: c",
		"",
		'<!-- Shiftwork state for the OpenSpec change "c": one `## N.M` section per task of tasks.md. -->',
		"",
		"## 1.1",
		"",
		shiftReport(1, { focus: focusOf("on", "1.1"), cost: "0.1000" }),
		"",
		"## 1.2",
		"",
		shiftReport(1, { focus: focusOf("control", "1.2"), cost: "0.3000", verify: "failed", outcome: "new attempt" }),
		"",
		adviceBlock(1, "control · not called"),
		"",
		shiftReport(2, { focus: focusOf("control", "1.2"), cost: "0.2000" }),
		"",
	].join("\n");
	try {
		await write("openspec/changes/c/proposal.md", "# Proposal\n\nTwo items.\n");
		await write("openspec/changes/c/tasks.md", "## 1. Work\n\n- [x] 1.1 First\n- [x] 1.2 Second\n");
		await write("openspec/changes/c/.shiftwork.md", state);
		await write("openspec/changes/c/.shiftwork-focus/1.1.md", "# Focus — c/1.1: First\n\n- Read: src/a.js — named in the ticket\n");
		await write("logs/c/1.1/attempt-1.jsonl", readLog("src/a.js"));

		// The shared file has no `## Comments` heading: as a ticket's whole text it holds no reports.
		assert.equal(abTicket({ id: "c/1.1", status: "resolved", text: state }).shifts, 0);

		const tickets = await collectTickets(root, { focus: true });
		assert.deepEqual(tickets.map((t) => [t.id, t.status]), [["c/1.1", "resolved"], ["c/1.2", "resolved"]]);
		assert.doesNotMatch(tickets[0].comments, /control/, "1.1 never reads 1.2's reports");
		assert.doesNotMatch(tickets[1].comments, /focus\/1\.1\.md/, "1.2 never reads 1.1's reports");
		assert.match(tickets[0].focusText, /- Read: src\/a\.js/);
		const [first, second] = tickets.map(abTicket);
		assert.deepEqual([first.focus, first.shifts, first.advice], [{ arm: "on", forced: false }, 1, null]);
		close(first.cost, 0.1);
		assert.deepEqual([second.focus, second.shifts, second.advice?.arm], [{ arm: "control", forced: false }, 2, "control"]);
		close(second.cost, 0.5);

		const out = [];
		assert.equal(await reflect(["--dir", root, "--ab"], { now: NOW, log: (l) => out.push(l) }), 0);
		const [focus, advisor] = out.join("\n").split("### Advisor");
		assert.match(focus, /\| on \| 1 \| 100% \(1\/1\) \| 1\.0 \| 0% \(0\/1\) \| \$0\.1000 \|/);
		assert.match(focus, /\| control \| 1 \| 0% \(0\/1\) \| 2\.0 \| 0% \(0\/1\) \| \$0\.5000 \|/);
		assert.doesNotMatch(focus, /Nothing to compare/);
		assert.match(focus, /Pointer use: 100% \(1\/1\) of the paths in 1 ticket's focus file .*; on 100% \(1\/1\)\./);
		assert.match(advisor, /\| control \| 1 \| 100% \(1\/1\) \| 1\.0 \| \$0\.2000 \| 0% \(0\/1\) \|/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("reflect on an OpenSpec tracker lists an item's repeated verify failures", async () => {
	const { root, write } = await repo();
	try {
		await write("openspec/changes/c/proposal.md", "# Proposal\n\nOne item.\n");
		await write("openspec/changes/c/tasks.md", "## 1. Work\n\n- [ ] 1.1 First\n");
		const failed = (n) => shiftReport(n, { verify: "failed", outcome: "new attempt", tail: "not ok 1" });
		await write("openspec/changes/c/.shiftwork.md", `# Shiftwork: c\n\n## 1.1\n\n${failed(1)}\n\n${failed(2)}\n`);
		const out = [];
		await reflect(["--dir", root], { now: NOW, log: (l) => out.push(l) });
		assert.match(out.join("\n"), /## Repeated verify failures\n\n- `npm test` failed 2 times: c\/1\.1/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("reflect reads the config as `run` does: the user's shiftwork.json under the repo's picks the tracker", async () => {
	const { root, write } = await repo();
	const agentDir = await mkdtemp(join(tmpdir(), "shiftwork-reflect-agent-"));
	const writeUser = (config) => writeFile(join(agentDir, "shiftwork.json"), JSON.stringify(config));
	const ids = async () => (await collectTickets(root, { agentDir })).map((t) => t.id);
	try {
		// Both trackers: `.scratch/` wins unless a config says otherwise.
		await write(".scratch/feat/spec.md", "# Spec: feat\n\n**Status:** ready-for-agent\n");
		await write(".scratch/feat/issues/01-a.md", ticketText("resolved", shiftReport(1, { focus: ON })));
		await write("openspec/changes/c/proposal.md", "# Proposal\n\nOne item.\n");
		await write("openspec/changes/c/tasks.md", "## 1. Work\n\n- [x] 1.1 First\n");
		await write("openspec/changes/c/.shiftwork.md", `# Shiftwork: c\n\n## 1.1\n\n${shiftReport(1, { focus: CONTROL })}\n`);
		assert.deepEqual(await ids(), ["feat/01"], "no config: the tracker is detected");

		// The tracker set in the user's config only.
		await writeUser({ model: "claude/haiku", tracker: "openspec" });
		assert.deepEqual(await ids(), ["c/1.1"]);
		const out = [];
		await reflect(["--dir", root, "--ab"], { now: NOW, log: (l) => out.push(l), agentDir });
		assert.match(out.join("\n"), /\| control \| 1 \|/);
		assert.doesNotMatch(out.join("\n"), /\| on \| 1 \|/, "the .scratch ticket is not read");

		// The tracker in the repo's config, the model in the user's: valid only together.
		await writeUser({ model: "claude/haiku" });
		await write(".shiftwork/shiftwork.json", JSON.stringify({ tracker: "openspec" }));
		assert.deepEqual(await ids(), ["c/1.1"]);
		// A broken user config: the repo's alone, if valid alone; else the tracker is detected.
		await writeFile(join(agentDir, "shiftwork.json"), "{ not json");
		assert.deepEqual(await ids(), ["feat/01"]);
		await write(".shiftwork/shiftwork.json", JSON.stringify({ model: "claude/haiku", tracker: "openspec" }));
		assert.deepEqual(await ids(), ["c/1.1"]);
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("--ab advisor arms: from the first advice point on; no advice block, no arm", () => {
	// No `### Advice` block: in no advisor arm.
	const none = abTicket({ id: "b/01", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: ON })) });
	assert.equal(none.advice, null);

	// Control: the shift before the block is not counted for it.
	const control = abTicket({
		id: "b/02",
		status: "resolved",
		text: ticketText("resolved", shiftReport(1, { cost: "0.3000", verify: "failed", outcome: "new attempt" }), adviceBlock(1, "control · not called"), shiftReport(2, { cost: "0.1000" })),
	});
	assert.deepEqual(control.advice, { arm: "control", forced: false, shifts: 1, cost: 0.1, needsInfo: false, reopened: false });
	close(control.cost, 0.4);

	// A stall handoff and a budget handoff are advice points too (`advisor.on`, design §4.4): a ticket's
	// arm is its first block's, whatever its trigger, and is counted from that block on.
	const stalled = abTicket({
		id: "b/10",
		status: "resolved",
		text: ticketText(
			"resolved",
			shiftReport(1, { cost: "0.3000", ended: "budget", verify: "not run", outcome: "new attempt" }),
			adviceBlock(1, "control · not called", { trigger: "stallTurns" }),
			shiftReport(2, { cost: "0.1000", verify: "failed", outcome: "new attempt" }),
			adviceBlock(2, "on", { cost: "0.0060" }),
			shiftReport(3, { cost: "0.2000" }),
		),
	});
	assert.deepEqual([stalled.advice.arm, stalled.advice.shifts], ["control", 2]);
	close(stalled.advice.cost, 0.1 + 0.006 + 0.2);
	const budgeted = abTicket({
		id: "b/11",
		status: "resolved",
		text: ticketText(
			"resolved",
			shiftReport(1, { cost: "0.3000", ended: "budget", verify: "not run", outcome: "new attempt" }),
			adviceBlock(1, "on", { cost: "0.0050", trigger: "budget" }),
			shiftReport(2, { cost: "0.1000" }),
		),
	});
	assert.deepEqual([budgeted.advice?.arm, budgeted.advice?.shifts], ["on", 1]);
	close(budgeted.advice.cost, 0.005 + 0.1);

	// On: the advice block's Usage counts in the cost after it; a needs-info after it, then resolved.
	const on = abTicket({
		id: "b/03",
		status: "resolved",
		text: ticketText(
			"resolved",
			shiftReport(1, { cost: "0.3000", verify: "failed", outcome: "new attempt" }),
			adviceBlock(1, "on", { cost: "0.0040" }),
			shiftReport(2, { cost: "0.1000", verify: "failed", outcome: "needs-info: verify gate failed after 2 attempts", notes: ["- Branch kept: shiftwork/b-03"] }),
			adviceBlock(2, "on", { cost: "0.0060" }),
			shiftReport(3, { cost: "0.2000" }),
		),
	});
	assert.equal(on.advice.arm, "on");
	assert.equal(on.advice.shifts, 2);
	close(on.advice.cost, 0.004 + 0.1 + 0.006 + 0.2);
	assert.equal(on.advice.needsInfo, true);

	// A forced arm, at any advice point, leaves the ticket out.
	const forced = abTicket({ id: "b/04", status: "resolved", text: ticketText("resolved", shiftReport(1, { verify: "failed", outcome: "new attempt" }), adviceBlock(1, "on (ticket)"), shiftReport(2)) });
	assert.equal(forced.advice.forced, true);
	// A later one too: an operator added `**Advisor:** on` after a control advice point.
	const forcedLater = {
		id: "b/09",
		status: "resolved",
		text: ticketText(
			"resolved",
			shiftReport(1, { verify: "failed", outcome: "new attempt" }),
			adviceBlock(1, "control · not called"),
			shiftReport(2, { verify: "failed", outcome: "new attempt" }),
			adviceBlock(2, "on (ticket)"),
			shiftReport(3),
		),
	};
	assert.deepEqual([abTicket(forcedLater).advice.arm, abTicket(forcedLater).advice.forced], ["control", true]);
	const later = buildAb({ tickets: [forcedLater] }).advisor;
	assert.deepEqual([later.arms, later.forced], [[], 1]);

	// A live call (`during shift`) is no advice point; a needs-info before the first advice point is not "later".
	const liveTicket = {
		id: "b/05",
		status: "resolved",
		text: ticketText(
			"resolved",
			shiftReport(1, { verify: "failed", outcome: "needs-info: asked", notes: ["- Branch kept: shiftwork/b-05"] }),
			"### Advice — grok grok-4.7 (high) during shift 2 (live)\n- Arm: shadow\n- Usage: 10 in / 1 out tokens, $0.0010, 1 turns",
			adviceBlock(2, "shadow"),
			shiftReport(3),
		),
	};
	const live = abTicket(liveTicket);
	assert.equal(live.needsInfo, true);
	assert.equal(live.advice.arm, "shadow");
	assert.equal(live.advice.needsInfo, false);
	close(live.advice.cost, 0.004 + 0.1);
	close(live.cost, 0.1 + 0.001 + 0.004 + 0.1);
	// In its arm, it is resolved with no later needs-info: the ticket's earlier one does not count.
	const liveArms = buildAb({ tickets: [liveTicket] }).advisor.arms;
	assert.deepEqual(
		liveArms.map((a) => [a.arm, a.tickets, a.resolved]),
		[["shadow", 1, 1]],
	);
	assert.match(formatAb(buildAb({ tickets: [liveTicket] })).join("\n").split("### Advisor")[1], /\| shadow \| 1 \| 100% \(1\/1\) \|/);

	const ab = buildAb({
		tickets: [
			{ id: "b/01", status: "resolved", text: ticketText("resolved", shiftReport(1)) },
			{ id: "b/02", status: "resolved", text: ticketText("resolved", shiftReport(1, { verify: "failed", outcome: "new attempt" }), adviceBlock(1, "control · not called"), shiftReport(2)) },
			{
				id: "b/03",
				status: "resolved",
				text: ticketText("resolved", shiftReport(1, { verify: "failed", outcome: "new attempt" }), adviceBlock(1, "on"), shiftReport(2, { notes: ["- Stopped: ticket budget exhausted (maxTurns 80 / 80)"] }), shiftReport(3)),
			},
			{ id: "b/04", status: "resolved", text: ticketText("resolved", shiftReport(1, { verify: "failed", outcome: "new attempt" }), adviceBlock(1, "on (ticket)"), shiftReport(2)) },
		],
	});
	const arms = Object.fromEntries(ab.advisor.arms.map((a) => [a.arm, a]));
	assert.deepEqual(Object.keys(arms), ["on", "control"]);
	assert.equal(arms.control.tickets, 1);
	assert.equal(arms.control.resolved, 1);
	assert.equal(arms.on.resolved, 0, "a `- Stopped:` needs-info after the advice point");
	close(arms.on.cost, 0.004 + 0.1 + 0.1);
	assert.equal(ab.advisor.forced, 1);
	const md = formatAb(ab).join("\n").split("### Advisor")[1];
	assert.match(md, /No first-attempt rate/);
	assert.match(md, /\| on \| 1 \| 0% \(0\/1\) \| 2\.0 \| \$0\.2040 \| 0% \(0\/1\) \|/);
	assert.match(md, /\| control \| 1 \| 100% \(1\/1\) \| 1\.0 \| \$0\.1000 \| 0% \(0\/1\) \|/);

	// Reopens count from the first advice point on, and a ticket's arm is its first advice point's.
	const review = "### Review — claude claude/opus (high)\n- Verdict: reopen — the test does not cover the error path\n- Time: 3m";
	const landing = { outcome: "verify passed; review before landing" };
	// A review reopens it after the first advice point.
	const reopenAfter = {
		id: "b/06",
		status: "resolved",
		text: ticketText("resolved", shiftReport(1, { verify: "failed", outcome: "new attempt" }), adviceBlock(1, "on"), shiftReport(2, landing), review, shiftReport(3)),
	};
	// A review reopens it before its first advice point: a reopen for the ticket, none for the advisor.
	const reopenBefore = {
		id: "b/07",
		status: "resolved",
		text: ticketText("resolved", shiftReport(1, landing), review, shiftReport(2, { verify: "failed", outcome: "new attempt" }), adviceBlock(2, "control · not called"), shiftReport(3)),
	};
	// Its first advice point is control, its second on: the ticket is in the control arm.
	const mixed = {
		id: "b/08",
		status: "resolved",
		text: ticketText(
			"resolved",
			shiftReport(1, { verify: "failed", outcome: "new attempt" }),
			adviceBlock(1, "control · not called"),
			shiftReport(2, { verify: "failed", outcome: "new attempt" }),
			adviceBlock(2, "on"),
			shiftReport(3),
		),
	};
	const after = abTicket(reopenAfter);
	assert.equal(after.reopened, true);
	assert.equal(after.advice.reopened, true, "the review came after the first advice point");
	const before = abTicket(reopenBefore);
	assert.equal(before.reopened, true);
	assert.equal(before.advice.reopened, false, "the review came before the first advice point");
	const { cost: mixedCost, ...mixedAdvice } = abTicket(mixed).advice;
	assert.deepEqual(mixedAdvice, { arm: "control", forced: false, shifts: 2, needsInfo: false, reopened: false });
	close(mixedCost, 0.1 + 0.004 + 0.1);

	const reopens = buildAb({ tickets: [reopenAfter, reopenBefore, mixed] });
	const reopenArms = Object.fromEntries(reopens.advisor.arms.map((a) => [a.arm, a]));
	assert.deepEqual(Object.keys(reopenArms), ["on", "control"]);
	assert.equal(reopenArms.on.tickets, 1, "the ticket whose later advice point says on is not in the on arm");
	assert.equal(reopenArms.on.reopened, 1);
	assert.equal(reopenArms.control.tickets, 2);
	assert.equal(reopenArms.control.reopened, 0, "a reopen before the first advice point is not counted");
	const reopenMd = formatAb(reopens).join("\n").split("### Advisor")[1];
	assert.match(reopenMd, /\| on \| 1 \| 100% \(1\/1\) \| 2\.0 \| \$0\.2040 \| 100% \(1\/1\) \|/);
	assert.match(reopenMd, /\| control \| 2 \| 100% \(2\/2\) \| 1\.5 \| \$0\.1520 \| 0% \(0\/2\) \|/);
});

test("--ab warns when an arm has fewer than 20 tickets", () => {
	const ticket = (i, focus) => ({ id: `c/${i}`, status: "resolved", text: ticketText("resolved", shiftReport(1, { focus })) });
	const tickets = [...Array.from({ length: 20 }, (_, i) => ticket(i, ON)), ...[20, 21, 22].map((i) => ticket(i, CONTROL))];
	const md = formatAb(buildAb({ tickets })).join("\n");
	assert.match(md, /Warning: the control arm has 3 tickets; with fewer than 20 tickets per arm a difference is mostly noise/);
	assert.doesNotMatch(md, /the on arm has/, "20 tickets is enough");

	const nineteen = formatAb(buildAb({ tickets: [...Array.from({ length: 19 }, (_, i) => ticket(i, ON)), ...Array.from({ length: 20 }, (_, i) => ticket(20 + i, CONTROL))] })).join("\n");
	assert.match(nineteen, /Warning: the on arm has 19 tickets; with fewer than 20 tickets per arm a difference is mostly noise/);
	assert.doesNotMatch(nineteen, /the control arm has/);
});

test("--ab cost includes the focus call's `### Focus` block Usage", () => {
	const focusCall = ["### Focus — grok grok-4.7 (low) before shift 1", "- Approach: written", "- Pointers: 2 from the call", "- Usage: 900 in / 80 out tokens, $0.0100, 4 turns", "- Time: 30s"].join("\n");
	const skipped = ["### Focus — before shift 1", "- Approach: not written (ticket budget too low (maxTurns 80 / 80))"].join("\n");
	const without = abTicket({ id: "d/01", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: ON })) });
	const withCall = abTicket({ id: "d/01", status: "resolved", text: ticketText("resolved", focusCall, shiftReport(1, { focus: ON })) });
	const withSkip = abTicket({ id: "d/01", status: "resolved", text: ticketText("resolved", skipped, shiftReport(1, { focus: ON })) });
	close(withCall.cost - without.cost, 0.01);
	close(withSkip.cost, without.cost);
	// A block in another format (a worker's or a GitHub reply's) carries no cost.
	const forged = abTicket({ id: "d/01", status: "resolved", text: ticketText("resolved", "### Focus notes\n- Usage: 1 in / 1 out tokens, $5.0000, 1 turns", shiftReport(1, { focus: ON })) });
	close(forged.cost, without.cost);
	// After the first advice point, a later claim's focus call counts in the advisor's cost too.
	const later = abTicket({
		id: "d/02",
		status: "resolved",
		text: ticketText("resolved", shiftReport(1, { verify: "failed", outcome: "new attempt" }), adviceBlock(1, "control · not called"), focusCall.replace("shift 1", "shift 2"), shiftReport(2)),
	});
	close(later.advice.cost, 0.01 + 0.1);
});

test("--ab with every report `- Focus: on` and every advice block `- Arm: on` says there is nothing to compare, naming focus.sample and advisor.sample", () => {
	const tickets = ["01", "02"].map((n) => ({
		id: `e/${n}`,
		status: "resolved",
		text: ticketText("resolved", shiftReport(1, { focus: ON, verify: "failed", outcome: "new attempt" }), adviceBlock(1, "on"), shiftReport(2, { focus: ON })),
	}));
	const md = formatAb(buildAb({ tickets })).join("\n");
	const [focus, advisor] = md.split("### Advisor");
	assert.match(focus, /Nothing to compare: every ticket with a focus arm .* is in the on arm/);
	assert.match(focus, /`focus\.sample`/);
	assert.match(advisor, /Nothing to compare: every ticket with an advice point .* is in the on arm/);
	assert.match(advisor, /`advisor\.sample`/);
	assert.match(focus, /\| on \| 2 \|/, "the one arm's numbers are still shown");
	assert.doesNotMatch(md, /apart from/, "no ticket left out, none to set apart");

	// One arm left once the forced tickets are out: a forced ticket may be in another arm, so only those left in are in this one.
	const shadowed = { id: "e/03", status: "resolved", text: ticketText("resolved", shiftReport(1, { focus: "shadow (ticket) · 2 pointers · skills none · p" })) };
	const left = formatAb(buildAb({ tickets: [...tickets, shadowed] })).join("\n").split("### Advisor")[0];
	assert.match(left, /Nothing to compare: every ticket with a focus arm \(.*\), apart from those whose arm a ticket line forced, is in the on arm\. .*`focus\.sample`/);
	assert.match(left, /Left out: 1 ticket whose arm a ticket line forced\./);

	const empty = formatAb(buildAb({ tickets: [] })).join("\n");
	assert.match(empty, /Nothing to compare: no ticket has a focus arm/);
	assert.match(empty, /Nothing to compare: no ticket has an advice point/);
	assert.match(empty, /`advisor\.sample`/);
});

test("--ab when a ticket line forced every arm says so, with no `sample` hint: a ticket line's arm wins over sample", () => {
	const tickets = ["01", "02"].map((n) => ({
		id: `e/${n}`,
		status: "resolved",
		text: ticketText(
			"resolved",
			shiftReport(1, { focus: "on (ticket) · 2 pointers · skills none · p", verify: "failed", outcome: "new attempt" }),
			adviceBlock(1, "shadow (ticket)"),
			shiftReport(2, { focus: "on (ticket) · 2 pointers · skills none · p" }),
		),
	}));
	const [focus, advisor] = formatAb(buildAb({ tickets })).join("\n").split("### Advisor");
	assert.match(focus, /Nothing to compare: a ticket line forced the arm of every ticket with a focus arm .*, so all of them are left out\./);
	assert.match(advisor, /Nothing to compare: a ticket line forced the arm of every ticket with an advice point .*, so all of them are left out\./);
	for (const section of [focus, advisor]) {
		assert.doesNotMatch(section, /no ticket has|\.sample/);
		assert.match(section, /Left out: 2 tickets whose arm a ticket line forced/);
	}
});

test("pointedPaths reads a focus file's pointers and skills; pointerUse needs a whole path in a tool input", () => {
	const focusFile = [
		"---",
		"shiftwork-focus: 1",
		"ticket: f/03",
		"inputs: 3f9a1c2b",
		"arm: on",
		"skills: [tdd]",
		"pointers: 4",
		"dropped: 0",
		"---",
		"# Focus — f/03: A title",
		"Chosen by code from the ticket's text. The ticket, its Comments and the code decide.",
		"",
		"- Skill: tdd — /home/me/.agents/skills/tdd/SKILL.md (matched: failing, test)",
		// A focus call's reads come first, marked after the path (`mergeFocus` in focus.js); the reason is left off when it does not fit.
		"- Read: src/c.js (focus call) — the parser the ticket changes",
		"- Read: src/d.js (focus call)",
		"- Read: src/a.js — named in the ticket",
		"- Built on: /repo/.scratch/f/issues/02-review.md — resolved blocker; its Comments say what was learned",
		"- Read: docs/adr/0003-verify-gate.md — ADR: verify, gate",
		"- Vocabulary: CONTEXT.md",
	].join("\n");
	assert.deepEqual(pointedPaths(focusFile), [
		"/home/me/.agents/skills/tdd/SKILL.md",
		"src/c.js",
		"src/d.js",
		"src/a.js",
		"/repo/.scratch/f/issues/02-review.md",
		"docs/adr/0003-verify-gate.md",
		"CONTEXT.md",
	]);
	assert.deepEqual(pointedPaths(null), []);

	assert.deepEqual(pointerUse(["src/a.js"], ["/work/wt/src/a.js"]), { used: 1, pointed: 1 });
	assert.deepEqual(pointerUse(["src/a.js"], ["src/a.json", "lib/xsrc/a.js", "src/a.js.map"]), { used: 0, pointed: 1 }, "only the whole path counts");
	assert.deepEqual(pointerUse(["/repo/.scratch/f/issues/02-review.md"], ["sed -n 1,40p .scratch/f/issues/02-review.md"], "/repo"), { used: 1, pointed: 1 }, "a root path also by its relative form");
	assert.deepEqual(pointerUse(["src/a.js", "CONTEXT.md"], []), { used: 0, pointed: 2 });
	// A relative pointer names its file from the root (or a worktree), never a file of the same name in a subdirectory: a monorepo's packages/cli/README.md is not README.md.
	assert.deepEqual(
		pointerUse(["README.md", "CONTEXT.md", "src/a.js", "/repo/.scratch/f/issues/02-review.md"], ["packages/cli/README.md", "cat docs/CONTEXT.md", "/repo/lib/src/a.js", "/repo/packages/x/.scratch/f/issues/02-review.md"], "/repo"),
		{ used: 0, pointed: 4 },
	);
	// An absolute pointer stands alone: under another directory, or after ./, it is another file.
	assert.deepEqual(pointerUse(["/home/me/.agents/skills/tdd/SKILL.md"], ["cat /work/wt//home/me/.agents/skills/tdd/SKILL.md .//home/me/.agents/skills/tdd/SKILL.md"], "/repo"), { used: 0, pointed: 1 });
	assert.deepEqual(
		pointerUse(
			["README.md", "CONTEXT.md", "src/a.js", "src/b.js", "src/c.js"],
			["/repo/README.md", "sed -n 1,20p ./CONTEXT.md", "/home/me/.cache/shiftwork/worktrees/repo-1a2b3c4d/f-03/src/a.js", "git show HEAD:src/b.js", '{"path":"src/c.js","limit":40}'],
			"/repo",
		),
		{ used: 5, pointed: 5 },
		"at the root checkout, after ./, in a worktree outside the root, after a : or a quote",
	);

	// Many rejected names (a monorepo's subdirectories) before the one that counts: each costs only its own head, not the text before it.
	const inputs = Array.from({ length: 800 }, (_, i) => `cd /home/me/.cache/shiftwork/worktrees/repo-1a2b3c4d/f-03 && sed -n 1,80p packages/p${i}/README.md /repo/packages/p${i}/CONTEXT.md`);
	const start = performance.now();
	assert.deepEqual(pointerUse(["README.md", "CONTEXT.md"], [...inputs, "cat ./README.md"], "/repo"), { used: 1, pointed: 2 });
	const took = performance.now() - start;
	assert.ok(took < 1000, `took ${Math.round(took)} ms`);
});

test("buildAb pointer use: a forced ticket counts in all and in no arm; a ticket with no worker shift log is not measured", () => {
	const focusText = "# Focus — g: A ticket\n\n- Read: src/a.js — named in the ticket\n";
	const ticket = (id, focus) => ({ id, status: "resolved", text: ticketText("resolved", shiftReport(1, { focus })), focusText });
	// g/04's focus file names no path: no pointer to measure, though its worker shift read files.
	const nothing = { ...ticket("g/04", ON), focusText: "---\nshiftwork-focus: 1\n---\n# Focus — g/04: A ticket\n\nNothing found.\n" };
	const tickets = [ticket("g/01", ON), ticket("g/02", "on (ticket) · 1 pointers · skills none · p"), ticket("g/03", CONTROL), nothing];
	// g/03's only log is an advisor's (left out of the worker shifts): nothing to measure, not 0 used.
	const use = buildAb({ tickets, shifts: [{ ticket: "g/01", inputs: ["src/a.js"] }, { ticket: "g/02", inputs: ["src/a.js"] }, { ticket: "g/04", inputs: ["src/a.js"] }] }).focus.pointerUse;
	assert.deepEqual([use.used, use.pointed, use.tickets], [2, 2, 2]);
	assert.deepEqual(use.arms, { on: { used: 1, pointed: 1, tickets: 1 } });
});

/** A scratch repo with one resolved ticket in the focus `on` arm whose focus file points at `src/a.js`. */
async function focusRepo() {
	const r = await repo();
	await r.write(".scratch/feat/spec.md", "# Spec: feat\n\n**Status:** ready-for-agent\n");
	await r.write(".scratch/feat/issues/01-a.md", ticketText("resolved", shiftReport(1, { focus: "on · 1 pointers · skills none · .scratch/feat/focus/01.md" })));
	await r.write(".scratch/feat/focus/01.md", "---\nshiftwork-focus: 1\n---\n# Focus — feat/01: A ticket\n\n- Read: src/a.js — named in the ticket\n");
	return r;
}

const readLog = (path, { name = "read" } = {}) => shiftLog([path], { name });

test("reflect --ab: pointer use counts a worker shift's read of a pointed path, never an advisor's or a focus call's", async () => {
	for (const [file, expected] of [
		["attempt-1.jsonl", "100% (1/1)"],
		["attempt-advice.jsonl", "0% (0/1)"],
		["attempt-focus.jsonl", "0% (0/1)"],
		["attempt-review.jsonl", "0% (0/1)"],
	]) {
		const { root, write } = await focusRepo();
		try {
			// Beside a side call's read of the pointed path, the ticket's worker shift reads something else.
			if (file !== "attempt-1.jsonl") await write("logs/feat/01/attempt-1.jsonl", readLog("src/b.js"));
			await write(`logs/feat/01/${file}`, readLog("src/a.js"));
			const out = [];
			assert.equal(await reflect(["--dir", root, "--ab"], { now: NOW, log: (l) => out.push(l) }), 0);
			const text = out.join("\n");
			assert.match(text, /## A\/B: focus and the advisor/);
			assert.ok(text.includes(`- Pointer use: ${expected} of the paths in 1 ticket's focus file named in a worker shift's tool inputs; on ${expected}.`), `${file}: ${text.split("Pointer use")[1]?.split("\n")[0]}`);
			assert.deepEqual((await collectShiftLogs(root, { now: NOW })).map((s) => s.id), ["feat/01/attempt-1.jsonl"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
	// With a side call's log alone, the ticket had no worker shift: no pointer use to measure.
	const { root, write } = await focusRepo();
	try {
		await write("logs/feat/01/attempt-advice.jsonl", readLog("src/b.js"));
		const out = [];
		await reflect(["--dir", root, "--ab"], { now: NOW, log: (l) => out.push(l) });
		assert.match(out.join("\n"), /Pointer use: no focus file names a path for a ticket with worker shift logs\./);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("step mining ignores tool calls in attempt-review, attempt-advice and attempt-focus logs", async () => {
	const { root, write } = await repo();
	try {
		for (const t of ["01", "02", "03"]) {
			for (const side of ["review", "advice", "focus", "advice.2", "focus.2"]) await write(`logs/feat/${t}/attempt-${side}.jsonl`, shiftLog(["npm run build", "make check"]));
			await write(`logs/feat/${t}/attempt-1.jsonl`, shiftLog(["git status"]));
		}
		const shifts = await collectShiftLogs(root, { now: NOW });
		assert.deepEqual(shifts.map((s) => s.id).sort(), ["feat/01/attempt-1.jsonl", "feat/02/attempt-1.jsonl", "feat/03/attempt-1.jsonl"]);
		const out = [];
		await reflect(["--dir", root, "--min", "3"], { now: NOW, log: (l) => out.push(l) });
		assert.doesNotMatch(out.join("\n"), /npm run build|make check/);
		assert.match(out.join("\n"), /Scanned 3 shift logs/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("reflect --ab --write adds the A/B section to the reflection file; without --ab there is none", async () => {
	const { root, write } = await focusRepo();
	try {
		await write("logs/feat/01/attempt-1.jsonl", readLog("src/a.js"));
		const out = [];
		await reflect(["--dir", root], { now: NOW, log: (l) => out.push(l) });
		assert.doesNotMatch(out.join("\n"), /A\/B/, "no --ab, no section");

		await reflect(["--dir", root, "--ab", "--write"], { now: NOW, log: () => {} });
		const saved = await readFile(join(root, ".scratch", "reflections", "2026-10-04.md"), "utf8");
		assert.match(saved, /^# Shiftwork reflection — 2026-10-04/);
		assert.match(saved, /## A\/B: focus and the advisor/);
		assert.match(saved, /### Focus\n\n\| Arm \|/);
		assert.match(saved, /\| on \| 1 \| 100% \(1\/1\) \| 1\.0 \| 0% \(0\/1\) \| \$0\.1000 \|/);
		assert.match(saved, /Pointer use: 100% \(1\/1\)/);
		assert.match(saved, /### Advisor/);
		assert.doesNotMatch(saved, /--since/, "no window, no window line");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("reflect --ab --since: the arm tables cover every ticket, pointer use only the window's logs, and the section says so", async () => {
	const { root, write } = await focusRepo();
	try {
		// The ticket's only worker log is 3 days old: outside a 1-day window, inside a 7-day one. Its
		// review, an hour ago, read the pointed path too: never pointer use, inside the window or not.
		await write("logs/feat/01/attempt-1.jsonl", shiftLog(["src/a.js"], { name: "read", at: "2026-10-01T12:00:00.000Z" }));
		await write("logs/feat/01/attempt-review.jsonl", shiftLog(["src/a.js"], { name: "read", at: "2026-10-04T11:00:00.000Z" }));
		const run = async (since) => {
			const out = [];
			await reflect(["--dir", root, "--ab", "--since", since], { now: NOW, log: (l) => out.push(l) });
			return out.join("\n");
		};
		const day = await run("1");
		assert.ok(day.includes("With `--since 1`, the arm tables still cover every ticket: only pointer use is limited to the shift logs of the last 1 day."), day);
		assert.match(day, /\| on \| 1 \| 100% \(1\/1\) \|/, "the ticket is in its arm whatever the window");
		assert.match(day, /Pointer use: no focus file names a path for a ticket with worker shift logs\./);
		const week = await run("7");
		assert.ok(week.includes("only pointer use is limited to the shift logs of the last 7 days."), week);
		assert.match(week, /Pointer use: 100% \(1\/1\)/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
