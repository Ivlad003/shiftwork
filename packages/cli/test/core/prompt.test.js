import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ADVISOR_PROMPT, ADVISOR_WRAP_UP_PROMPT, buildAdvisorPrompt, buildFocusCallPrompt, buildShiftPrompt, FOCUS_CALL_PROMPT, FOCUS_WRAP_UP_PROMPT } from "../../src/core/prompt.js";

const ticket = (type) => ({
	feature: "f",
	number: "01",
	title: "Do the thing",
	path: "/repo/.scratch/f/issues/01-do.md",
	type,
	verify: ["npm test"],
});

test("a plan ticket is told to write tickets and leave product code alone", () => {
	const prompt = buildShiftPrompt(ticket("plan"), { root: "/repo", attempt: 1 });

	assert.match(prompt, /^Plan Shiftwork ticket f\/01/);
	assert.match(prompt, /Do not edit product code/);
	assert.match(prompt, /files under \.scratch\/ are the whole change/);
	assert.match(prompt, /A failing verify gate is not a reason to invent a ticket/);
	assert.doesNotMatch(prompt, /implementation task/);
	assert.doesNotMatch(prompt, /Make the code changes/);
});

test("any other ticket is still an implementation task", () => {
	const prompt = buildShiftPrompt(ticket("code"), { root: "/repo", attempt: 1 });

	assert.match(prompt, /^Implement Shiftwork ticket f\/01/);
	assert.match(prompt, /This is an implementation task, not a request for a plan/);
});

test("a plan ticket is told the tracker's absolute issues directory, not the worktree's copy", () => {
	const prompt = buildShiftPrompt(ticket("plan"), { root: "/repo", attempt: 1 });

	assert.match(prompt, /- Write new tickets in: \/repo\/\.scratch\/f\/issues\//);
	assert.doesNotMatch(buildShiftPrompt(ticket("code"), { root: "/repo", attempt: 1 }), /Write new tickets in/);
});

/** A temp repo with feature `f` and, when asked, its `.scratch/f/research.md`. */
function repoWithResearch(withResearch) {
	const root = mkdtempSync(join(tmpdir(), "sw-prompt-"));
	mkdirSync(join(root, ".scratch", "f", "issues"), { recursive: true });
	if (withResearch) writeFileSync(join(root, ".scratch", "f", "research.md"), "# Research\n");
	const at = (type) => ({ ...ticket(type), path: join(root, ".scratch", "f", "issues", "02-do.md") });
	return { root, at };
}

test("an implementation shift is pointed at research.md when the feature has one", () => {
	const { root, at } = repoWithResearch(true);
	const prompt = buildShiftPrompt(at("code"), { root, attempt: 1 });

	assert.match(prompt, /- Research: \.scratch\/f\/research\.md \(read it if you need background\)/);
});

test("the research line follows the spec path: absolute in a worktree", () => {
	const { root, at } = repoWithResearch(true);
	const prompt = buildShiftPrompt(at("code"), { root, attempt: 1, absolute: true });

	assert.ok(prompt.includes(`- Research: ${join(root, ".scratch", "f", "research.md")}`));
});

test("no research line when the feature has no research.md", () => {
	const { root, at } = repoWithResearch(false);

	assert.doesNotMatch(buildShiftPrompt(at("code"), { root, attempt: 1 }), /Research:/);
	assert.doesNotMatch(buildShiftPrompt(at("plan"), { root, attempt: 1 }), /Research:/);
});

test("a plan shift is pointed at research.md too when it exists", () => {
	const { root, at } = repoWithResearch(true);

	assert.match(buildShiftPrompt(at("plan"), { root, attempt: 1 }), /- Research: \.scratch\/f\/research\.md/);
});

test("a research ticket is told to write findings to research.md, not product code", () => {
	const { root, at } = repoWithResearch(false);
	const prompt = buildShiftPrompt(at("research"), { root, attempt: 1 });

	assert.match(prompt, /^Research for Shiftwork ticket f\/01/);
	assert.match(prompt, /- Write findings to: \.scratch\/f\/research\.md/);
	assert.match(prompt, /Do not edit product code/);
	assert.match(prompt, /sources, facts, decisions and open questions/);
	assert.doesNotMatch(prompt, /implementation task/);
	assert.doesNotMatch(prompt, /- Research:/);
});

test("a research ticket in a worktree writes to the tracker's research.md by absolute path", () => {
	const { root, at } = repoWithResearch(true);
	const prompt = buildShiftPrompt(at("research"), { root, attempt: 2, absolute: true });

	assert.ok(prompt.includes(`- Write findings to: ${join(root, ".scratch", "f", "research.md")}`));
	assert.match(prompt, /never the copy of \.scratch\/ inside a worktree/);
});

test("frozen globs are named in the shift prompt as paths not to change", () => {
	const prompt = buildShiftPrompt(ticket("code"), { root: "/repo", attempt: 2, frozen: ["test/**", "package.json"] });
	assert.match(prompt, /- Frozen paths: `test\/\*\*` · `package\.json` — do not change files matching them/);
	assert.doesNotMatch(buildShiftPrompt(ticket("code"), { root: "/repo", attempt: 1 }), /Frozen/);
});

test("the worker prompt documents the needs-research marker beside needs-info", async () => {
	const { WORKER_PROMPT } = await import("../../src/core/prompt.js");
	assert.match(WORKER_PROMPT, /<shiftwork:needs-research reason="[^"]*"\/>/);
	assert.match(WORKER_PROMPT, /reading/);
	assert.match(WORKER_PROMPT, /only a human has/);
	assert.ok(WORKER_PROMPT.indexOf("needs-info") < WORKER_PROMPT.indexOf("needs-research"), "next to needs-info");
});

// Skill groups in plan prompts (focus-and-advisor ticket 04): a plan shift writes tickets'
// Skills lines, so it sees the configured groups, at most 1500 characters of them.

const skill = (name, description, missing = false) => ({ source: name, name, description, path: missing ? `/missing/${name}` : `/skills/${name}/SKILL.md`, missing });
const catalog = (...groups) => ({ groups: groups.map(([name, skills]) => ({ name, skills })), warnings: [] });

/** The catalog part of a prompt: from the skill groups header up to the `+group` sentence. */
function catalogPart(prompt) {
	const lines = prompt.split("\n");
	const start = lines.findIndex((line) => line.startsWith("- Skill groups for **Skills:** lines"));
	const end = lines.findIndex((line) => line.startsWith("- A `+group` limits a pi shift"));
	assert.ok(start >= 0 && end > start, `no catalog part in:\n${prompt}`);
	return lines.slice(start, end).join("\n");
}

test("a plan prompt lists every skill group with its skills' one-line descriptions, and the +group warning", () => {
	const groups = catalog(
		["core", [skill("tdd", "Test-driven development: red, green, refactor."), skill("grilling", "")]],
		["design", [skill("ux", "Review a design."), skill("gone", "never shown", true)]],
		["empty", []],
	);
	const prompt = buildShiftPrompt(ticket("plan"), { root: "/repo", attempt: 1, catalog: groups });

	const part = catalogPart(prompt);
	assert.equal(
		part,
		[
			"- Skill groups for **Skills:** lines (space-separated `+group` / `-group`):",
			"  - core: tdd — Test-driven development: red, green, refactor.; grilling",
			"  - design: ux — Review a design.",
			"  - empty",
		].join("\n"),
	);
	// A missing skill is never named, and no path is ever shown.
	assert.doesNotMatch(prompt, /gone|\/skills\//);
	assert.doesNotMatch(part, /shiftwork skills/, "the whole catalog fits: no rest line");
	assert.match(prompt, /^- A `\+group` limits a pi shift to the tier's groups plus that group\b.*$/m);
	// After the tracker's issues directory, before the attempt line.
	assert.ok(prompt.indexOf("- Write new tickets in:") < prompt.indexOf("- Skill groups for"));
	assert.ok(prompt.indexOf("- A `+group`") < prompt.indexOf("- This is attempt 1."));
});

test("a plan prompt keeps the catalog part at or under 1500 characters with 40 groups, and still lists every group", () => {
	const long = "Use this skill when the ticket asks for something this group covers; it explains the steps, the checks and the pitfalls in detail. ".repeat(3).trim();
	const name = (i) => `group-${String(i).padStart(2, "0")}`;
	const groups = catalog(...Array.from({ length: 40 }, (_, i) => [name(i + 1), [skill(`skill-${i + 1}-a`, long), skill(`skill-${i + 1}-b`, long)]]));

	const part = catalogPart(buildShiftPrompt(ticket("plan"), { root: "/repo", attempt: 1, catalog: groups }));

	assert.ok(part.length <= 1500, `catalog part is ${part.length} characters`);
	for (let i = 1; i <= 40; i++) assert.match(part, new RegExp(`^  - ${name(i)}(?::|$)`, "m"), `${name(i)} listed`);
	assert.match(part, /\n  … run `shiftwork skills` for the rest$/);
	// Too many for descriptions: the skill-name lists share the room, each group keeps the start of its own.
	assert.match(part, /^  - group-01: skill-1-a; /m);
	assert.match(part, /^  - group-40: skill-40-a; /m);
});

test("a catalog too long for its descriptions keeps every skill name; a short description stays whole, longer ones are cut", () => {
	const long = "x".repeat(400);
	const groups = catalog(["small", [skill("s", "Short and whole.")]], ...Array.from({ length: 6 }, (_, i) => [`big${i}`, [skill(`b${i}`, long), skill(`c${i}`, "")]]));

	const part = catalogPart(buildShiftPrompt(ticket("plan"), { root: "/repo", attempt: 1, catalog: groups }));

	assert.ok(part.length <= 1500, `catalog part is ${part.length} characters`);
	assert.match(part, /^  - small: s — Short and whole\.$/m);
	for (let i = 0; i < 6; i++) assert.match(part, new RegExp(`^  - big${i}: b${i} — x+…; c${i}$`, "m"));
	assert.match(part, /for the rest$/);
});

test("a catalog whose group names alone pass 1500 characters lists the first groups that fit", () => {
	const groups = catalog(...Array.from({ length: 100 }, (_, i) => [`a-rather-long-skill-group-name-${i}`, [skill("s", "d")]]));

	const part = catalogPart(buildShiftPrompt(ticket("plan"), { root: "/repo", attempt: 1, catalog: groups }));

	assert.ok(part.length <= 1500, `catalog part is ${part.length} characters`);
	assert.match(part, /^  - a-rather-long-skill-group-name-0$/m);
	assert.doesNotMatch(part, /name-99/);
	assert.match(part, /for the rest$/);
});

test("a code, research or untyped prompt never lists skill groups, nor a plan prompt without groups", () => {
	const groups = catalog(["core", [skill("tdd", "Test-driven development.")]]);
	for (const type of ["code", "research", undefined]) {
		const prompt = buildShiftPrompt(ticket(type), { root: "/repo", attempt: 1, catalog: groups });
		assert.doesNotMatch(prompt, /Skill groups|`\+group`|shiftwork skills/, `type ${type}`);
	}
	for (const none of [undefined, catalog()]) {
		assert.doesNotMatch(buildShiftPrompt(ticket("plan"), { root: "/repo", attempt: 1, catalog: none }), /Skill groups|`\+group`/);
	}
});

// Focus in the shift prompt (focus-and-advisor ticket 07): the runner's pointers for an `on`
// arm, after the research line and before the plan's tickets line, at most 1200 characters.

const FOCUS = ["- Skill: tdd — /skills/tdd/SKILL.md (read it before you start)", "- Read: src/a.js — named in the ticket", "- Vocabulary: CONTEXT.md"];
const READ_LINE =
	"- Before your first edit, read the pointers you need and state in two or three lines which files you will change and how you will prove it.";

/** The focus section of a prompt: from its header to its last indented line. */
function focusPart(prompt) {
	const lines = prompt.split("\n");
	const start = lines.findIndex((line) => line.startsWith("- Focus ("));
	assert.ok(start >= 0, `no focus section in:\n${prompt}`);
	let end = start + 1;
	while (end < lines.length && lines[end].startsWith("    ")) end++;
	return lines.slice(start, end).join("\n");
}

test("focus lines become a section naming the focus file, after the research line, then the line about reading the pointers", () => {
	const { root, at } = repoWithResearch(true);
	const path = join(root, ".scratch", "f", "focus", "02.md");
	const prompt = buildShiftPrompt(at("code"), { root, attempt: 1, focusLines: FOCUS, focusPath: path });

	const section = [`- Focus (chosen by the runner from the ticket's text; also in ${path}):`, ...FOCUS.map((line) => `    ${line}`), READ_LINE].join("\n");
	assert.ok(prompt.includes(`- Research: .scratch/f/research.md (read it if you need background)\n${section}\n- This is attempt 1.`), prompt);
});

test("a plan or research shift gets the focus section, before the plan's tickets line, but not the line about its first edit", () => {
	const { root, at } = repoWithResearch(true);
	const plan = buildShiftPrompt(at("plan"), { root, attempt: 1, focusLines: FOCUS, focusPath: "/abs/focus/02.md" });
	const research = buildShiftPrompt(at("research"), { root, attempt: 1, focusLines: FOCUS });

	for (const prompt of [plan, research]) {
		assert.match(focusPart(prompt), /    - Read: src\/a\.js — named in the ticket$/m);
		assert.ok(!prompt.includes(READ_LINE), prompt);
	}
	assert.ok(plan.indexOf("- Focus (") > plan.indexOf("- Research:") && plan.indexOf("- Focus (") < plan.indexOf("- Write new tickets in:"), plan);
	assert.ok(research.indexOf("- Focus (") > research.indexOf("- Write findings to:"), research);
	// No stored focus file: the header names none.
	assert.match(research, /^- Focus \(chosen by the runner from the ticket's text\):$/m);
});

test("no focus lines, or an empty list, leave the prompt byte-identical", () => {
	const { root, at } = repoWithResearch(true);
	for (const type of ["code", "plan", "research"]) {
		const plain = buildShiftPrompt(at(type), { root, attempt: 2, absolute: true });
		assert.equal(buildShiftPrompt(at(type), { root, attempt: 2, absolute: true, focusLines: [] }), plain);
		assert.equal(buildShiftPrompt(at(type), { root, attempt: 2, absolute: true, focusLines: [], focusPath: "/abs/focus/02.md" }), plain);
		assert.doesNotMatch(plain, /Focus|pointers you need/);
	}
});

test("the focus section stays at or under 1200 characters, its lines whole and in order", () => {
	const lines = Array.from({ length: 12 }, (_, i) => `- Read: src/${String(i).padStart(2, "0")}-${"x".repeat(130)}.js — named in the ticket`);
	const prompt = buildShiftPrompt(ticket("code"), { root: "/repo", attempt: 1, focusLines: lines, focusPath: "/repo/.scratch/f/focus/01.md" });

	const part = focusPart(prompt);
	assert.ok(part.length <= 1200, `focus section is ${part.length} characters`);
	const kept = part.split("\n").slice(1);
	assert.ok(kept.length > 0 && kept.length < lines.length);
	assert.deepEqual(kept, lines.slice(0, kept.length).map((line) => `    ${line}`));
	assert.ok(prompt.includes(`${part}\n${READ_LINE}`));
});

// The focus call (focus-and-advisor ticket 19, design §3.14): a short model step writes the
// ticket's approach; the worker's focus section points at it, never at its text.

const APPROACH_ITEM =
	"- Approach: written by a model that read the code before a worker shift of this ticket; it is in the focus file. Weigh it; it may be wrong.";
const CHECK_LINE =
	"- Before your first edit, check the approach against the code and state in two or three lines which files you will change and how you will prove it.";

test("with an approach, the focus section starts with the approach item and the check line replaces the read line", () => {
	const { root, at } = repoWithResearch(true);
	const path = join(root, ".scratch", "f", "focus", "02.md");
	const prompt = buildShiftPrompt(at("code"), { root, attempt: 1, focusLines: FOCUS, focusPath: path, approach: true });

	const section = [`- Focus (chosen by the runner from the ticket's text; also in ${path}):`, `    ${APPROACH_ITEM}`, ...FOCUS.map((line) => `    ${line}`), CHECK_LINE].join("\n");
	assert.ok(prompt.includes(`${section}\n- This is attempt 1.`), prompt);
	assert.ok(!prompt.includes(READ_LINE), prompt);
	// Without an approach the prompt is as before.
	const plain = buildShiftPrompt(at("code"), { root, attempt: 1, focusLines: FOCUS, focusPath: path });
	assert.equal(buildShiftPrompt(at("code"), { root, attempt: 1, focusLines: FOCUS, focusPath: path, approach: false }), plain);
	assert.ok(plain.includes(READ_LINE) && !plain.includes(CHECK_LINE) && !plain.includes("- Approach:"));
	// A plan shift gets the item, but no line about its first edit.
	const plan = buildShiftPrompt(at("plan"), { root, attempt: 1, focusLines: FOCUS, focusPath: path, approach: true });
	assert.ok(plan.includes(`    ${APPROACH_ITEM}`) && !plan.includes(CHECK_LINE) && !plan.includes(READ_LINE), plan);
});

test("FOCUS_CALL_PROMPT gives the rules, the three markers and the wrap-up text it will be sent, and forbids running Verify, tests or builds", () => {
	assert.match(FOCUS_CALL_PROMPT, /^# Shiftwork focus\n/);
	assert.match(FOCUS_CALL_PROMPT, /Change no files, the ticket included\. No commits, no branches, no network, no installs\./);
	assert.match(FOCUS_CALL_PROMPT, /Do not run the Verify commands, tests or builds: no setup ran in this directory/);
	assert.ok(FOCUS_CALL_PROMPT.includes('<shiftwork:approach text="one to five sentences"/>'));
	assert.ok(FOCUS_CALL_PROMPT.includes('<shiftwork:read path="repo/relative/path" why="a few words"/>'));
	assert.ok(FOCUS_CALL_PROMPT.includes('<shiftwork:skill group="name"/>'));
	assert.ok(FOCUS_CALL_PROMPT.includes(`when the runner sends "${FOCUS_WRAP_UP_PROMPT}", write your markers now.`));
	assert.equal(FOCUS_WRAP_UP_PROMPT, "Time is almost up: write your focus markers now.");
});

test("buildFocusCallPrompt names the ticket by absolute path, its Verify commands, its text, the starting points, the catalog, the ADRs and CONTEXT.md, and ends with the marker line", () => {
	const { root, at } = repoWithResearch(true);
	const prompt = buildFocusCallPrompt(at("code"), {
		root,
		head: "# Title\n\nDo the thing.",
		verify: ["npm test", "node --test a.js"],
		pointers: [{ path: "src/a.js", why: "named in the ticket" }],
		catalog: catalog(["core", [skill("tdd", "Test-driven development.")]]),
		adrs: [{ path: "docs/adr/0001-x.md", title: "Use X" }],
		context: "CONTEXT.md",
	});
	const lines = prompt.split("\n");
	assert.equal(lines[0], "Write the approach for Shiftwork ticket f/01: Do the thing");
	assert.ok(lines.includes(`- Ticket: ${join(root, ".scratch", "f", "issues", "02-do.md")} (do not edit it)`), prompt);
	assert.ok(lines.includes(`- Spec: ${join(root, ".scratch", "f", "spec.md")}`), prompt);
	assert.ok(lines.includes(`- Research: ${join(root, ".scratch", "f", "research.md")}`), prompt);
	assert.ok(lines.includes("- Verify commands (read them; do not run them): `npm test` · `node --test a.js`"), prompt);
	assert.ok(prompt.includes('- Ticket text (above "## Comments", at most 2500 characters):\n```\n# Title\n\nDo the thing.\n```'), prompt);
	assert.ok(prompt.includes("- Starting points the runner found by code (check them; they may be wrong):\n    - src/a.js — named in the ticket"), prompt);
	assert.ok(prompt.includes("- Skill groups (for your skill markers; only when one clearly applies):\n  - core: tdd — Test-driven development."), prompt);
	assert.ok(prompt.includes("- ADRs (decisions; read one when the ticket touches it):\n    - docs/adr/0001-x.md — Use X"), prompt);
	assert.ok(lines.includes(`- Vocabulary: ${join(root, "CONTEXT.md")}`), prompt);
	assert.equal(lines.at(-1), "- End with your focus markers, one per line.");
	assert.doesNotMatch(prompt, /Skill groups for \*\*Skills:\*\*/, "the plan prompt's header is replaced");
});

test("buildFocusCallPrompt stays at or under 12 000 characters with every part at its largest, and keeps the ticket's absolute path", () => {
	const groups = catalog(...Array.from({ length: 40 }, (_, i) => [`group-${i}`, [skill(`skill-${i}`, "d".repeat(300))]]));
	const prompt = buildFocusCallPrompt(ticket("code"), {
		root: "/repo",
		head: "h".repeat(20_000),
		verify: Array.from({ length: 50 }, (_, i) => `npm test -- ${i} ${"v".repeat(100)}`),
		pointers: Array.from({ length: 40 }, (_, i) => ({ path: `src/${i}-${"p".repeat(300)}.js`, why: "w".repeat(300) })),
		catalog: groups,
		adrs: Array.from({ length: 200 }, (_, i) => ({ path: `docs/adr/${String(i).padStart(4, "0")}-x.md`, title: "t".repeat(300) })),
		context: "CONTEXT.md",
	});
	assert.ok(prompt.length <= 12_000, `prompt is ${prompt.length} characters`);
	assert.ok(prompt.includes("- Ticket: /repo/.scratch/f/issues/01-do.md (do not edit it)"));
	assert.ok(!prompt.includes("h".repeat(2501)), "the ticket text is cut to 2500 characters");
	assert.equal(prompt.split("\n").filter((line) => line.startsWith("    - src/")).length, 6, "at most six starting points");
	assert.ok(prompt.endsWith("- End with your focus markers, one per line."));
});

test("buildFocusCallPrompt names an OpenSpec item by its tasks.md, the proposal and the runner record's section", () => {
	const item = { feature: "add-x", number: "1.2", title: "Write the parser", path: "/repo/openspec/changes/add-x/.shiftwork.md", verify: ["npm test"] };
	const prompt = buildFocusCallPrompt(item, { root: "/repo", head: "- [ ] 1.2 Write the parser" });
	assert.match(prompt, /^Write the approach for Shiftwork ticket add-x\/1\.2: Write the parser$/m);
	assert.match(prompt, /^- Ticket: item 1\.2 of \/repo\/openspec\/changes\/add-x\/tasks\.md$/m);
	assert.match(prompt, /^- Proposal: \/repo\/openspec\/changes\/add-x\/proposal\.md$/m);
	assert.match(prompt, /^- Runner record: \/repo\/openspec\/changes\/add-x\/\.shiftwork\.md, section "## 1\.2" \(shift reports; do not edit it\)$/m);
	assert.doesNotMatch(prompt, /^- Spec:/m);
	assert.match(prompt, /- Ticket text \(the tasks\.md item and the start of proposal\.md, at most 2500 characters\):\n```\n- \[ \] 1\.2 Write the parser\n```/);
});

// The advisor's prompts (focus-and-advisor ticket 09, design §4.2-4.3).

const advised = {
	feature: "f",
	number: "03",
	title: "Fix the gate",
	path: "/repo/.scratch/f/issues/03-fix.md",
	verify: ["npm test"],
};

test("ADVISOR_PROMPT gives the rules, the marker and the wrap-up text it will be sent", () => {
	assert.match(ADVISOR_PROMPT, /^# Shiftwork advisor\n/);
	assert.ok(ADVISOR_PROMPT.includes('<shiftwork:advice severity="critical|concern|nit" note="one or two sentences"/>'));
	assert.ok(ADVISOR_PROMPT.includes(`when the runner sends "${ADVISOR_WRAP_UP_PROMPT}", stop reading and give your notes now.`));
	assert.match(ADVISOR_PROMPT, /Change no files, the ticket included, and make no commits/);
	assert.match(ADVISOR_PROMPT, /Silence is fine/);
	assert.match(ADVISOR_PROMPT, /nit: minor \(the runner drops nits\)/);
	assert.equal(ADVISOR_WRAP_UP_PROMPT, "Time is almost up: stop reading and give your notes now, as markers.");
});

test("buildAdvisorPrompt stays at or under 16 000 characters with every part at its largest, keeping the last 20 tool lines and the ticket's absolute path", () => {
	const tools = Array.from({ length: 200 }, (_, i) => ({ type: "tool", name: "bash", input: `npm test -- step-${String(i).padStart(3, "0")} ${"y".repeat(200)}` }));
	const diff = Array.from({ length: 1000 }, (_, i) => `+line ${i} ${"d".repeat(40)}`).join("\n");
	assert.ok(diff.length >= 50_000);
	const prompt = buildAdvisorPrompt(advised, {
		root: "/repo",
		head: `# 03: Fix the gate\n${"h".repeat(10_000)}`,
		focusPath: ".scratch/f/focus/03.md",
		reason: { kind: "verifyFailed", cmd: "npm test", code: 1 },
		last: { model: "grok:grok-4.6", thinking: "medium", turns: 38, wallMin: 12 },
		failing: `${"f".repeat(3990)}LAST-LINE!`,
		diff,
		tools,
		target: "main",
	});

	assert.ok(prompt.length <= 16_000, `advisor prompt is ${prompt.length} characters`);
	assert.match(prompt, /^Advise the next shift of Shiftwork ticket f\/03: Fix the gate$/m);
	assert.match(prompt, /^- Ticket: \/repo\/\.scratch\/f\/issues\/03-fix\.md \(its "## Comments" hold the shift reports and earlier advice\)$/m);
	assert.match(prompt, /^- Spec: \/repo\/\.scratch\/f\/spec\.md$/m);
	assert.match(prompt, /^- Focus: \/repo\/\.scratch\/f\/focus\/03\.md$/m);
	assert.match(prompt, /^- Why the last shift ended: verify gate failed at `npm test` \(exit 1\)$/m);
	assert.match(prompt, /^- Last shift: grok:grok-4\.6 \(medium\), 38 turns, 12m 0s$/m);
	// The last 20 tool lines, newest last, each at most 120 characters (plus the indent).
	const toolLines = prompt.split("\n").filter((line) => line.startsWith("    bash: "));
	assert.equal(toolLines.length, 20);
	assert.ok(toolLines[0].includes("step-180") && toolLines[19].includes("step-199"), toolLines.join("\n"));
	assert.ok(toolLines.every((line) => line.length <= 4 + 120));
	assert.ok(!prompt.includes("step-179"));
	// The ticket text is cut to 2500 characters, the failing output keeps its end, the diff gets what is left.
	const head = prompt.match(/- Ticket text \(above "## Comments", at most 2500 characters\):\n```\n([\s\S]*?)\n```/);
	assert.ok(head && head[1].length <= 2500 && head[1].startsWith("# 03: Fix the gate"), head?.[1].length);
	const failing = prompt.match(/- Failing output, last 2000 characters:\n```\n([\s\S]*?)\n```/);
	assert.ok(failing && failing[1].length <= 2000 && failing[1].endsWith("LAST-LINE!"));
	const branch = prompt.match(/- Branch diff, committed by the runner \(`git diff main\.\.\.HEAD`\):\n```\n([\s\S]*?)\n```/);
	assert.ok(branch && branch[1].length <= 8000 && branch[1].startsWith("+line 0 "), branch?.[1].length);
	assert.match(branch[1], /… \(cut; `git diff main\.\.\.HEAD` has the rest\)$/);
	assert.ok(prompt.endsWith("- End with your advice markers, or none."));
});

test("buildAdvisorPrompt at the 16 000-character cap: the diff gets only what the other parts leave, its command below 400 characters, and the tail always survives", () => {
	const tools = Array.from({ length: 200 }, (_, i) => ({ type: "tool", name: "bash", input: `npm test -- step-${String(i).padStart(3, "0")} ${"y".repeat(300)}` }));
	const diff = Array.from({ length: 1000 }, (_, i) => `+line ${i} ${"d".repeat(40)}`).join("\n");
	const earlier = Array.from({ length: 7 }, (_, i) => ({ severity: "concern", note: `note ${i}`, shift: i + 1, when: "after", trigger: "verifyFailed" }));
	const largest = (focusPath) =>
		buildAdvisorPrompt(
			{ ...advised, title: "T".repeat(300) },
			{
				root: "/repo",
				head: `# 03: Fix the gate\n${"h".repeat(10_000)}`,
				focusPath,
				reason: { kind: "verifyFailed", cmd: "c".repeat(800), code: 1 },
				last: { model: "grok:grok-4.6", thinking: "medium", turns: 38, wallMin: 12, error: "e".repeat(5000) },
				failing: `${"f".repeat(3990)}LAST-LINE!`,
				diff,
				tools,
				earlier,
				target: "main",
			},
		);
	const branchOf = (prompt) => prompt.match(/- Branch diff, committed by the runner \(`git diff main\.\.\.HEAD`\):\n```\n([\s\S]*?)\n```\n/)?.[1];
	const tail = (prompt) => {
		const lines = prompt.split("\n");
		assert.equal(lines.filter((line) => line.startsWith("    bash: ")).length, 20);
		assert.ok(lines.some((line) => line.startsWith("    bash: npm test -- step-199 ")));
		assert.match(prompt, /^- Earlier advice on this ticket: 7 notes under "### Advice — … after shift 1", .* and "… after shift 5" and others; do not repeat them\.$/m);
		assert.ok(prompt.endsWith("\n- End with your advice markers, or none."), prompt.slice(-200));
	};

	// Every part at its largest adds up past the cap: the diff is cut to fill it exactly.
	const prompt = largest(".scratch/f/focus/03.md");
	assert.equal(prompt.length, 16_000);
	const room = branchOf(prompt)?.length;
	assert.ok(room >= 400 && room < 8000, `diff body is ${room} characters`);
	assert.match(branchOf(prompt), /… \(cut; `git diff main\.\.\.HEAD` has the rest\)$/);
	assert.match(prompt, /^- Why the last shift ended: verify gate failed at `c+…$/m);
	assert.match(prompt, /^- Last shift: grok:grok-4\.6 \(medium\), 38 turns, 12m 0s; ended with error: e+…$/m);
	tail(prompt);

	// A longer focus path takes its characters from the diff, down to the 400-character floor.
	const atFloor = largest(`.scratch/f/focus/03${"p".repeat(room - 400)}.md`);
	assert.equal(atFloor.length, 16_000);
	assert.equal(branchOf(atFloor)?.length, 400);
	tail(atFloor);

	// One character less and the diff is not worth sending: the prompt names its command instead.
	const below = largest(`.scratch/f/focus/03${"p".repeat(room - 399)}.md`);
	assert.equal(branchOf(below), undefined);
	assert.match(below, /^- Branch diff: committed by the runner; read it with `git diff main\.\.\.HEAD`\.$/m);
	assert.ok(below.length <= 16_000, `advisor prompt is ${below.length} characters`);
	tail(below);

	// Only a path longer than any real one passes the cap now: the prompt is cut to it.
	assert.equal(largest(`.scratch/f/focus/${"p".repeat(20_000)}.md`).length, 16_000);
});

test("buildAdvisorPrompt: a frozen-path reason names the files and has no failing-output part; a shift error joins the Last shift line", () => {
	const prompt = buildAdvisorPrompt(advised, {
		root: "/repo",
		reason: { kind: "frozen", files: ["packages/core/test/fixtures/a.json", "test/b.js"] },
		last: { model: "claude:sonnet", thinking: "high", turns: 4, wallMin: 0.8, error: "backend exited with code 1\nstack line" },
		failing: "this output must not appear",
	});

	assert.match(
		prompt,
		/^- Why the last shift ended: frozen paths changed: packages\/core\/test\/fixtures\/a\.json, test\/b\.js — the gate passed, but the branch changed what it measures$/m,
	);
	assert.doesNotMatch(prompt, /Failing output|this output must not appear/);
	assert.match(prompt, /^- Last shift: claude:sonnet \(high\), 4 turns, 48s; ended with error: backend exited with code 1$/m);
	assert.doesNotMatch(prompt, /stack line/);
	// No diff text: the prompt names the command instead.
	assert.match(prompt, /^- Branch diff: committed by the runner; read it with `git diff <target branch>\.\.\.HEAD`\.$/m);
	assert.doesNotMatch(prompt, /Ticket text|Last tool calls|Earlier advice/);
});

test("buildAdvisorPrompt: the stall, budget and verify reasons, and the earlier advice not to repeat", () => {
	const reasonOf = (reason) => buildAdvisorPrompt(advised, { root: "/repo", reason }).match(/^- Why the last shift ended: (.*)$/m)[1];
	assert.equal(reasonOf({ kind: "stallTurns", current: 8 }), "stalled — 8 turns without changing the code or its failures");
	assert.equal(reasonOf({ kind: "maxTurns", current: 40, limit: 40 }), "budget maxTurns 40 / 40");
	// The meter's wall minutes are floats: rounded as sideCallBudget's reason rounds them.
	assert.equal(reasonOf({ kind: "maxWallMin", current: 12.016666666, limit: 12 }), "budget maxWallMin 12.02 / 12");
	// Cost to four decimals, as shift reports write it, trailing zeros trimmed: a sub-cent cost is not 0.
	assert.equal(reasonOf({ kind: "maxCostUsd", current: 0.5, limit: 0.456 }), "budget maxCostUsd 0.5 / 0.456");
	assert.equal(reasonOf({ kind: "maxCostUsd", current: 0.00412345, limit: 0.01 }), "budget maxCostUsd 0.0041 / 0.01");
	assert.equal(reasonOf({ kind: "maxWallMin", current: 0.004, limit: 0.5 }), "budget maxWallMin 0 / 0.5");
	assert.equal(reasonOf({ kind: "verifyFailed" }), "verify gate failed");
	assert.equal(reasonOf("handoff after\na note"), "handoff after a note");

	const earlier = [
		{ severity: "critical", note: "a", shift: 1, when: "after", trigger: "verifyFailed" },
		{ severity: "concern", note: "b", shift: 1, when: "after", trigger: "verifyFailed" },
		{ severity: "concern", note: "c", shift: 2, when: "after", trigger: "stallTurns" },
	];
	const prompt = buildAdvisorPrompt(advised, { root: "/repo", earlier, diff: "+x", target: "main" });
	assert.match(prompt, /^- Earlier advice on this ticket: 3 notes under "### Advice — … after shift 1" and "… after shift 2"; do not repeat them\.$/m);
	assert.match(prompt, /^- Branch diff, committed by the runner \(`git diff main\.\.\.HEAD`\):\n```\n\+x\n```$/m);
	assert.match(buildAdvisorPrompt(advised, { root: "/repo", earlier: earlier.slice(0, 1) }), /: 1 note under "### Advice — … after shift 1"; do not/);
	// A failing tail that holds a fence gets a longer one, so the output cannot close it.
	const fenced = buildAdvisorPrompt(advised, { root: "/repo", reason: { kind: "verifyFailed", cmd: "npm test", code: 1 }, failing: "a\n```\nb" });
	assert.match(fenced, /- Failing output, last 2000 characters:\n````\na\n```\nb\n````/);
});

test("buildAdvisorPrompt: an OpenSpec item names its tasks.md item, proposal.md and its section of the runner's .shiftwork.md", () => {
	const item = {
		feature: "add-x",
		number: "1.2",
		title: "Write the parser",
		path: "/repo/openspec/changes/add-x/.shiftwork.md",
		specPath: "/repo/openspec/changes/add-x/proposal.md",
		verify: ["openspec validate add-x"],
	};
	const prompt = buildAdvisorPrompt(item, { root: "/repo", head: "- [ ] 1.2 Write the parser\n  Verify: `npm test`" });

	assert.match(prompt, /^Advise the next shift of Shiftwork ticket add-x\/1\.2: Write the parser$/m);
	assert.match(prompt, /^- Ticket: item 1\.2 of \/repo\/openspec\/changes\/add-x\/tasks\.md$/m);
	assert.match(prompt, /^- Proposal: \/repo\/openspec\/changes\/add-x\/proposal\.md$/m);
	assert.match(prompt, /^- Runner record: \/repo\/openspec\/changes\/add-x\/\.shiftwork\.md, section "## 1\.2" \(shift reports and earlier advice\)$/m);
	assert.doesNotMatch(prompt, /^- Spec:/m);
	assert.match(prompt, /- Ticket text \(the tasks\.md item and the start of proposal\.md, at most 2500 characters\):\n```\n- \[ \] 1\.2 Write the parser\n  Verify: `npm test`\n```/);
});

// Advice after a failed gate (focus-and-advisor ticket 11): the runner writes `### Advice` blocks,
// and a shift prompt points at the last call's notes while they are pending.

test("WORKER_PROMPT names ### Advice and ### Focus beside ### Shift among the headings a worker must not write", async () => {
	const { WORKER_PROMPT } = await import("../../src/core/prompt.js");
	assert.match(WORKER_PROMPT, /never write headings that start with "### Shift", "### Advice" or "### Focus" \(the runner writes those\)/);
});

test("pending advice adds one line after the reopen line, naming the advice point and the branch diff; a critical note adds its sentence", () => {
	const plain = buildShiftPrompt(ticket("code"), { root: "/repo", attempt: 2, reopenedByReview: true });
	const prompt = buildShiftPrompt(ticket("code"), { root: "/repo", attempt: 2, reopenedByReview: true, advice: { shift: 2, critical: 0, target: "main" } });
	const line =
		'- Advice: a second model read the last shift\'s work; its notes are under "### Advice — … after shift 2" in the Comments. Weigh them; they may be wrong. The earlier work is committed on this branch (`git diff main...HEAD`).';
	const lines = prompt.split("\n");
	assert.equal(lines[lines.findIndex((l) => l.startsWith("- The last review of this work ended in reopen")) + 1], line);
	assert.deepEqual(lines.filter((l) => l !== line), plain.split("\n"), "nothing else changes");
	const critical = buildShiftPrompt(ticket("code"), { root: "/repo", attempt: 2, advice: { shift: 3, critical: 1, target: "trunk" } });
	assert.match(critical, /after shift 3" in the Comments\. Weigh them; they may be wrong\. The earlier work is committed on this branch \(`git diff trunk\.\.\.HEAD`\)\. Address the critical note first, or say under "### Notes" why it does not apply\.\n/);
	assert.doesNotMatch(buildShiftPrompt(ticket("code"), { root: "/repo", attempt: 2 }), /- Advice:/);
});
