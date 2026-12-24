import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyFrontierLines, firstTicketLines, formatQueueSummary, formatStatusSummary, needsManualCheck, queueSummary } from "../src/queue-summary.js";

const ticket = (feature, number, status, extra = {}) => ({ feature, number, status, title: `T${number}`, blockedBy: [], verify: ["npm test"], ...extra });

/** A queue with one ticket of every kind the summary counts. */
function mixed() {
	const tickets = [
		ticket("pay", "01", "resolved"),
		ticket("pay", "02", "ready-for-agent"),
		ticket("pay", "03", "ready-for-agent", { blockedBy: ["02"] }),
		ticket("pay", "04", "needs-info"),
		ticket("pay", "05", "claimed"),
		ticket("docs", "01", "ready-for-human"),
		ticket("docs", "02", "needs-triage"),
		ticket("docs", "03", "wontfix"),
		ticket("old", "01", "ready-for-agent", { featurePaused: true }),
	];
	return {
		tickets,
		frontier: [tickets[1]],
		claims: [],
		run: { live: true, pid: 7, workers: [{ ticket: { feature: "pay", number: "05" }, model: "m1" }] },
	};
}

test("queueSummary counts every ticket once, by what the queue is waiting for", () => {
	const counts = queueSummary(mixed());
	assert.deepEqual(counts, { total: 9, done: 1, working: 1, next: 1, waits: 1, needsYou: 1, human: 1, triage: 1, paused: 1, wontfix: 1 });
	assert.equal(counts.done + counts.working + counts.next + counts.waits + counts.needsYou + counts.human + counts.triage + counts.paused + counts.wontfix, counts.total);
});

test("queueSummary narrows to one feature", () => {
	assert.deepEqual(queueSummary(mixed(), { feature: "pay" }), { total: 5, done: 1, working: 1, next: 1, waits: 1, needsYou: 1, human: 0, triage: 0, paused: 0, wontfix: 0 });
	assert.equal(queueSummary(mixed(), { feature: "nope" }).total, 0);
	assert.equal(queueSummary(null).total, 0);
});

test("formatQueueSummary reads like a feature row and leaves the zero parts out", () => {
	assert.equal(formatQueueSummary(queueSummary(mixed(), { feature: "pay" })), "1/5 done · 1 next · 1 working · 1 waits · 1 needs you");
	assert.equal(formatQueueSummary({ total: 8, done: 3, working: 0, next: 2, waits: 2, needsYou: 2, human: 0, triage: 0, paused: 0, wontfix: 0 }), "3/8 done · 2 next · 2 wait · 2 need you");
	assert.equal(formatQueueSummary(queueSummary({ tickets: [] })), "0/0 done");
});

test("formatStatusSummary speaks the tracker's statuses, total first", () => {
	assert.equal(
		formatStatusSummary(queueSummary(mixed())),
		"9 tickets · 1 ready · 1 being worked · 1 blocked · 1 needs-info · 1 ready-for-human · 1 needs-triage · 1 paused · 1 wontfix · 1 resolved",
	);
	assert.equal(formatStatusSummary(queueSummary({ tickets: [ticket("f", "01", "resolved")] })), "1 ticket · 1 resolved");
});

test("needsManualCheck: only a ticket with Verify commands can be resolved by the runner", () => {
	assert.equal(needsManualCheck({ verify: ["npm test"] }), false);
	assert.equal(needsManualCheck({ verify: [] }), true);
	assert.equal(needsManualCheck({}), true);
});

test("firstTicketLines is a ticket the tracker reads as ready, with a Verify line", () => {
	const lines = firstTicketLines();
	assert.equal(lines[0], "# 01: <what to build, in one line>");
	assert.ok(lines.includes("**Status:** ready-for-agent"));
	assert.ok(lines.some((line) => line.startsWith("**Verify:** `")));
	assert.deepEqual(
		firstTicketLines("  ").filter(Boolean).map((line) => line.slice(0, 2)),
		lines.filter(Boolean).map(() => "  "),
		"an indent goes on the lines that have text, not the empty ones",
	);
});

test("emptyFrontierLines: no tickets yet shows the first ticket's file", () => {
	const text = emptyFrontierLines({ tickets: [], frontier: [] }).join("\n");
	assert.match(text, /No tickets yet\. Write the first one to \.scratch\/<feature>\/issues\/01-<slug>\.md:/);
	assert.match(text, /\*\*Status:\*\* ready-for-agent/);
	assert.match(text, /"shiftwork run --dry-run" shows the route/);
	assert.match(emptyFrontierLines({ tickets: [] }, { tracker: "openspec" }).join("\n"), /No tasks yet: .*openspec\/changes\/<change>\/tasks\.md/);
});

test("emptyFrontierLines names each reason nothing is ready, and the next step for it", () => {
	const tickets = [
		ticket("pay", "01", "needs-info"),
		ticket("pay", "02", "ready-for-agent", { blockedBy: ["01"] }),
		ticket("pay", "03", "ready-for-agent", { blockedBy: ["09"] }),
		ticket("docs", "01", "needs-triage"),
		ticket("docs", "02", "ready-for-human"),
		ticket("old", "01", "ready-for-agent", { featurePaused: true }),
	];
	const lines = emptyFrontierLines({ tickets, frontier: [], claims: [] });
	const text = lines.join("\n");
	assert.match(text, /Feature old is paused: "shiftwork feature resume old" puts its tickets back\./);
	assert.match(text, /2 wait for a blocker: pay\/02 ← 01 \(needs-info\), pay\/03 ← 09 \(no such ticket\)\. They start once the blocker is resolved\./);
	assert.match(text, /1 needs your answer \(needs-info\): pay\/01\. Reply under its ## Comments, then set \*\*Status:\*\* ready-for-agent\./);
	assert.match(text, /1 for a human to do \(ready-for-human\): docs\/02\./);
	assert.match(text, /1 not triaged: docs\/01\. Set \*\*Status:\*\* ready-for-agent when an agent may take it\./);
	assert.equal(lines.at(-1), '  "shiftwork status" lists every ticket.');
});

test("emptyFrontierLines: a finished queue says so, and a live shift is named", () => {
	assert.deepEqual(emptyFrontierLines({ tickets: [ticket("f", "01", "resolved"), ticket("f", "02", "resolved")], frontier: [] }), ["  All 2 tickets are resolved."]);
	assert.deepEqual(emptyFrontierLines({ tickets: [ticket("f", "01", "resolved")], frontier: [] }), ["  The one ticket is resolved."]);
	assert.deepEqual(emptyFrontierLines({ tickets: [ticket("f", "01", "resolved"), ticket("f", "02", "wontfix")], frontier: [] }), ["  All 2 tickets are resolved or wontfix."]);
	const working = { tickets: [ticket("f", "01", "claimed")], frontier: [], claims: [{ ticket: { feature: "f", number: "01" }, pid: 4242 }] };
	assert.match(emptyFrontierLines(working).join("\n"), /1 being worked now: f\/01\./);
});

test("emptyFrontierLines under --feature speaks of that feature only", () => {
	const tickets = [ticket("pay", "01", "needs-info"), ticket("docs", "01", "resolved")];
	assert.deepEqual(emptyFrontierLines({ tickets, frontier: [] }, { feature: "docs" }), ["  The one ticket is resolved."]);
	assert.deepEqual(emptyFrontierLines({ tickets, frontier: [] }, { feature: "nope" }), ['  No tickets in feature nope: "shiftwork status" lists the features that have some.']);
	assert.doesNotMatch(emptyFrontierLines({ tickets, frontier: [] }, { feature: "pay" }).join("\n"), /docs/);
});

test("emptyFrontierLines lists at most four tickets of a kind, then how many more", () => {
	const tickets = ["01", "02", "03", "04", "05", "06"].map((n) => ticket("f", n, "needs-info"));
	assert.match(emptyFrontierLines({ tickets, frontier: [] }).join("\n"), /6 need your answer \(needs-info\): f\/01, f\/02, f\/03, f\/04 \+2 more\. Reply under their ## Comments/);
});
