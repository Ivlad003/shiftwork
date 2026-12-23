import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, openRepoTracker, openTracker, READY, RESOLVED, ticketSection } from "./core/index.js";
import { TAIL_CHARS } from "./verify.js";

/**
 * `shiftwork reflect`: mine the shift logs (logs/<feature>/<NN>/attempt-*.jsonl) for shell steps
 * agents keep retyping across shifts, and suggest a script for each; with `--ab`, compare the arms
 * of focus and the advisor from the tickets' Comments. The analysis is pure; the file reading and
 * writing sit at the edges.
 */

const SHELL_TOOL = /bash|shell|command|exec|terminal/i;
/** Lookups an agent does to read, not to act: never worth a script on their own. */
const TRIVIAL = new Set(["ls", "pwd", "cat", "head", "tail", "grep", "rg", "find", "echo", "sed", "wc", "cd", "which", "tree", "awk", "less", "stat", "file"]);
const MAX_EXAMPLES = 3;
const EXAMPLE_CHARS = 200;

/** A shell command as a template: quoted args `<str>`, paths `<path>`, numbers `<n>`, hashes `<sha>`. */
export function normalizeCommand(command) {
	let text = String(command ?? "").trim();
	const wrapped = text.match(/^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/);
	if (wrapped) text = wrapped[2].trim();
	// A leading `cd <dir> &&` says where, not what.
	while (/^cd\s+\S+\s*(&&|;)\s*/.test(text)) text = text.replace(/^cd\s+\S+\s*(&&|;)\s*/, "");
	text = text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, " <str> ");
	const tokens = text.split(/\s+/).filter(Boolean).map(normalizeToken);
	// `node --test a.js b.js` and `node --test a.js` are the same step.
	return tokens.filter((t, i) => !(t.startsWith("<") && t === tokens[i - 1])).join(" ");
}

function normalizeToken(token) {
	if (/^<(str|path|n|sha)>$/.test(token)) return token;
	const flag = token.match(/^(--?[A-Za-z][\w-]*=)(.+)$/);
	if (flag) return `${flag[1]}${normalizeToken(flag[2])}`;
	if (/^-\d+$/.test(token)) return "-<n>";
	if (token.startsWith("-")) return token;
	if (/^[0-9a-f]{7,40}$/.test(token) && /\d/.test(token)) return "<sha>";
	if (/^[\d.,:-]+[a-z]?$/i.test(token) && /\d/.test(token)) return "<n>";
	if (token.includes("/") || /\.[A-Za-z][\w]{0,5}$/.test(token) || /[*?]/.test(token)) return "<path>";
	return token;
}

/** The shell step of a logged event, or null: only shell tool calls are steps a script can take. */
export function stepOf(event) {
	if (event?.type !== "tool" || !SHELL_TOOL.test(String(event.name ?? ""))) return null;
	const example = String(event.input ?? "").trim();
	if (!example) return null;
	const template = normalizeCommand(example);
	return template ? { template, example } : null;
}

/**
 * One shift log's start time, its shell steps and the inputs of all its tool calls (shell or not:
 * a read's file path too), in order. Lines that don't parse are skipped.
 */
export function parseShiftLog(text) {
	let at = null;
	const steps = [];
	const inputs = [];
	for (const line of String(text).split("\n")) {
		if (!line.trim()) continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		at ??= record?.at ?? null;
		const step = stepOf(record);
		if (step) steps.push(step);
		if (record?.type === "tool" && record.input !== undefined && record.input !== null && String(record.input).trim()) inputs.push(String(record.input));
	}
	return { at, steps, inputs };
}

const isTrivial = (template) => TRIVIAL.has(template.split(" ")[0]);

/**
 * Commands and runs of 2..maxN consecutive commands repeated in at least `min` different shifts.
 * `shifts`: [{ id, ticket, steps: [{ template, example }] }]. Ranked by occurrences × shifts.
 */
export function findRepeatedSteps(shifts, { min = 3, maxN = 4 } = {}) {
	const grams = new Map();
	for (const shift of shifts) {
		const steps = shift.steps.filter(Boolean);
		for (let n = 1; n <= maxN; n++) {
			for (let i = 0; i + n <= steps.length; i++) {
				const run = steps.slice(i, i + n);
				const templates = run.map((s) => s.template);
				if (isTrivial(templates[0]) || isTrivial(templates.at(-1))) continue;
				if (n > 1 && templates.every((t) => t === templates[0])) continue;
				const key = templates.join("\n");
				let gram = grams.get(key);
				if (!gram) grams.set(key, (gram = { steps: templates, occurrences: 0, shiftIds: new Set(), ticketIds: new Set(), examples: [] }));
				gram.occurrences++;
				gram.shiftIds.add(shift.id);
				gram.ticketIds.add(shift.ticket);
				const example = run.map((s) => s.example.slice(0, EXAMPLE_CHARS));
				if (gram.examples.length < MAX_EXAMPLES && !gram.examples.some((e) => e.join("\n") === example.join("\n"))) gram.examples.push(example);
			}
		}
	}
	const frequent = [...grams.values()].filter((g) => g.shiftIds.size >= min);
	// A run always seen inside a longer frequent run is reported as that longer run.
	const kept = frequent.filter(
		(g) => !frequent.some((longer) => longer.steps.length > g.steps.length && longer.occurrences >= g.occurrences && contains(longer.steps, g.steps)),
	);
	return kept
		.map((g) => ({
			steps: g.steps,
			occurrences: g.occurrences,
			shifts: g.shiftIds.size,
			score: g.occurrences * g.shiftIds.size,
			tickets: [...g.ticketIds].sort(),
			examples: g.examples,
		}))
		.sort((a, b) => b.score - a.score || b.steps.length - a.steps.length || a.steps.join().localeCompare(b.steps.join()));
}

function contains(haystack, needle) {
	for (let i = 0; i + needle.length <= haystack.length; i++) {
		if (needle.every((t, j) => haystack[i + j] === t)) return true;
	}
	return false;
}

/**
 * The same verify command failing again and again, from the tickets' Comments
 * (`- Verify: failed at \`cmd\``): those below the `## Comments` heading of `text`, or `comments`
 * when the ticket has no heading of its own (an OpenSpec item's `## N.M` section, see
 * {@link collectTickets}). `tickets`: [{ id, text, comments? }]. Commands that failed at least twice.
 */
export function findVerifyFailures(tickets) {
	const byCommand = new Map();
	for (const ticket of tickets) {
		const comments = ticket.comments ?? commentsOf(ticket.text);
		if (!comments) continue;
		for (const match of comments.matchAll(/Verify: failed at `([^`]+)`/g)) {
			const command = match[1];
			let entry = byCommand.get(command);
			if (!entry) byCommand.set(command, (entry = { command, failures: 0, tickets: new Set() }));
			entry.failures++;
			entry.tickets.add(ticket.id);
		}
	}
	return [...byCommand.values()]
		.filter((e) => e.failures >= 2)
		.map((e) => ({ command: e.command, failures: e.failures, tickets: [...e.tickets].sort() }))
		.sort((a, b) => b.failures - a.failures || a.command.localeCompare(b.command));
}

/** A script name, path and bash skeleton for a repeated step; placeholders become arguments. */
export function suggestScript(candidate) {
	const words = [];
	for (const template of candidate.steps) {
		const stepWords = template
			.split(" ")
			.filter((t) => !t.startsWith("<") && !/^-[^-]/.test(t))
			.map((t) => t.replace(/^--/, "").replace(/=.*$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""))
			.filter(Boolean)
			.slice(0, 3);
		for (const word of stepWords) if (!words.includes(word)) words.push(word);
	}
	let name = "";
	for (const word of words) {
		if (name && name.length + word.length + 1 > 40) break;
		name = name ? `${name}-${word}` : word;
	}
	name ||= "step";
	const path = `scripts/${name}.sh`;
	const args = [];
	const body = candidate.steps.map((template) =>
		template.replace(/<(str|path|n|sha)>/g, (_, kind) => {
			args.push(`<${kind}>`);
			return `"$${args.length}"`;
		}),
	);
	const lines = [
		"#!/usr/bin/env bash",
		`# ${name}: a step agents repeated ${candidate.occurrences} times in ${candidate.shifts} shifts (shiftwork reflect).`,
	];
	if (candidate.tickets?.length) lines.push(`# Seen in: ${candidate.tickets.join(", ")}`);
	lines.push("set -euo pipefail", "");
	if (args.length) lines.push(`[ $# -ge ${args.length} ] || { echo "usage: ${path} ${args.join(" ")}" >&2; exit 2; }`, "");
	lines.push(...body);
	return { name, path, skeleton: `${lines.join("\n")}\n` };
}

// `--ab` (design §3.1, §4.4, §7 risk 17): per-arm outcomes of focus and the advisor, read from what
// the runner already writes (the `- Focus:` lines of shift reports, the `- Arm:` lines of `### Advice`
// blocks, the `- Usage:` lines), plus the focus files and the shift logs for pointer use.

/** An arm with fewer tickets than this gets the noise warning. */
const AB_MIN_TICKETS = 20;
/** The arms `--ab` compares, in the order it prints them. Arms a ticket line forced are left out. */
const AB_ARMS = ["on", "shadow", "control"];

/** A runner-written shift report: `### Shift N — <backend> <model> (<thinking>)`. */
const SHIFT_HEADING = /^### Shift \d+ — \S+ \S+ \([^)]*\)$/;
/** An `### Advice` block (design §4.4) in its called, control and not-run forms; `after shift` marks an advice point, `during shift` a live call. */
const ADVICE_HEADING = /^### Advice — (?:\S+ \S+ \([^)]*\) )?(after|during) shift \d+ \((?:verifyFailed|stallTurns|budget|live)\)$/;
/** A focus call's `### Focus` block (design §3.14): with its route, or `### Focus — before shift N` when it was skipped. */
const FOCUS_HEADING = /^### Focus — (?:\S+ \S+ \([^)]*\) )?before shift \d+$/;
/** A review shift's comment (`formatReviewComment` in runner.js): `### Review — <backend> <model> (<thinking>)`. */
const REVIEW_HEADING = /^### Review — /;
/** A handoff note (`buildHandoffNote` in runner.js): `### Handoff — shift N, <from> → <to>, reason: <why>`. */
const HANDOFF_HEADING = /^### Handoff — shift \d+, /;
const HANDOFF_BLOCKED = /^### Handoff blocked\s*$/;
const USAGE_COST = /^- Usage: .*?\$(\d+(?:\.\d+)?)/;
/**
 * A failed attempt: a shift report's failed gate (not a dual round's or a fresh handoff's, below),
 * or a passing gate on a branch that changed its frozen paths.
 */
const FAILED_GATE = /^- Verify: failed\b/;
const FROZEN_HIT = /^- Frozen paths changed: /;
/**
 * A shift a budget cut short and handed on fresh: `- Ended: budget`, or `agent-handoff` when the
 * agent wrote its own note at the soft limit. The runner still runs its gate (the shift may have
 * finished the work), but a failed one is no failed attempt: a handoff counts none (runner.js).
 */
const FRESH_HANDOFF = /^- Ended: (?:budget|agent-handoff)(?:,|$)/;
/**
 * A dual round's shift report (ADR-0007), a candidate's or the merge's: its gate alone is no
 * failed attempt, since a candidate that passes is taken and a merge that fails is dropped. The
 * round's `### Dual` block says what counted.
 */
const DUAL_OUTCOME = /^- Outcome: dual /;
/** A dual round in which neither candidate passed its gate: a failed attempt, unless every candidate asked for information. */
const DUAL_NEITHER = /^### Dual — .*; merge: skipped — neither passed its gate$/;
/** A candidate's part of a `### Dual —` heading, `<label>: <backend> <model> (<thinking>), <gate>`; group 1 when its gate is a question. */
const DUAL_PART = /(?:— |; )[A-Z]: \S+ \S+ \([^)]*\), (needs-info: )?/g;
/** Under such a round, candidates kept with no `(until the ticket lands)`: the ticket went to needs-info. */
const CANDIDATES_KEPT = /^- Candidates kept: (?!.*\(until the ticket lands\))/;
const REOPEN = /^- Verdict: reopen\b/;
/** Lines the runner writes when it sends a ticket to needs-info. */
const NEEDS_INFO_LINE = /^- (?:Outcome: needs-info\b|Stopped: |Review rejected it \d+ times|Verdict: none\b)/;
/** `- Branch kept:` goes with needs-info, except beside a research rollback, where the ticket waits on a research ticket instead. */
const BRANCH_KEPT = /^- Branch kept: /;
const NEEDS_RESEARCH = /^- Outcome: needs-research\b/;
/**
 * A landing's notes (`landResolvedBranch` in runner.js): `- Landed: <message>`, after a `- Target
 * moved to …` line per rebase onto a moved target. With no `- Landed: merged …` (`land()`'s message
 * when the branch merged, git.js) and no landing conflict redone on the new target, the landing
 * failed and the ticket went to needs-info: after a before-land review, these notes are all the
 * runner writes about it.
 */
const LANDING_NOTE = /^- (?:Landed: |Target moved to )/;
const LANDED = /^- Landed: merged /;
const LANDING_REDONE = /^- Landing conflict with .*; redone on top of /;
/** A focus file's context pointer, `- Read: <path> — <why>` (also `Built on`, `Vocabulary`), and skill, `- Skill: <name> — <path> (<why>)`. */
const POINTER_LINE = /^- (?:Read|Built on|Vocabulary): (.+?)(?: — .*)?$/;
const SKILL_LINE = /^- Skill: .+? — (.+?)(?: \([^()]*\))?$/;

/** The fence line the runner writes around output it quotes (a failed gate's tail, a handoff's last output and diff stat). */
const RUNNER_FENCE = "```";
/** Two lines above a failed gate's fence, an empty line between, in a shift report or a review. */
const GATE_LABEL = /^- Verify: failed at `.*` \(exit [^)]*\)$/;
/** Two lines above a handoff note's fences: its last output and its diff stat. */
const HANDOFF_LABEL = /^- (?:Last output|Diff stat):$/;
/**
 * A failed gate's quoted output is at most its last TAIL_CHARS characters (verify.js), so its
 * closing fence starts at most this many characters after the line below the opening one (the
 * line break before it, and a little slack).
 */
const GATE_REACH = TAIL_CHARS + 1 + 8;
/** In a shift report, the runner's line after a failed gate's closing fence and an empty line: a warning or the outcome. */
const AFTER_GATE_IN_SHIFT = /^- (?:Warning|Outcome): /;
/** In a review, the same: a warning, the findings, a follow-up or the no-verdict tag. */
const AFTER_GATE_IN_REVIEW = /^(?:- (?:Warning: |Findings:|Follow-up: )|<shiftwork:needs-info )/;
/**
 * A review that ends at its closing fence: the next comment, after the empty line, as the runner
 * writes it after a review: a heading, the landing's notes, a kept branch.
 */
const AFTER_REVIEW = /^(?:#{1,3} |- (?:Discarded after review: |Target moved to |Landed: |Branch kept: |Review rejected it ))/;
/** A handoff note quotes at most this many lines of the shift's last output (`buildHandoffNote` in runner.js). */
const HANDOFF_TAIL_LINES = 3;

/** A ticket file's text below its `## Comments` heading, or null when it has none. */
function commentsOf(text) {
	const source = String(text ?? "");
	const heading = /^## Comments\s*$/m.exec(source);
	return heading ? source.slice(heading.index + heading[0].length) : null;
}

/**
 * A ticket's Comments as blocks: each `### ` heading with its lines up to the next heading, and a
 * heading-less block for lines before the first. Lines inside the runner's code fences (a failed
 * gate's output, a handoff's last output) are left out, so that output can never start a block or
 * add a line to one.
 *
 * Only the runner's fences count, and only in its own blocks: a line that is exactly ``` after an
 * empty line under a gate's `- Verify: failed at …` line in a shift report or a review, or under a
 * `- Last output:` or `- Diff stat:` line in a handoff note. Any other fence (` ```bash`, a ```
 * under a line of text, a gate a worker quotes under `### Notes`) opens nothing. Where a runner's
 * fence closes is read from what the runner writes around it ({@link fenceEnd}), since the quoted
 * output is any text, cut anywhere: its own fence lines, a lone ``` included, never end it.
 */
function commentBlocks(comments) {
	if (comments == null) return [];
	const lines = String(comments).replace(/\r\n?/g, "\n").split("\n");
	let block = { heading: "", lines: [] };
	const blocks = [block];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const end = line === RUNNER_FENCE && lines[i - 1] === "" ? fenceEnd(lines, i, block.heading) : -1;
		if (end > i) i = end;
		else if (/^#{1,3} /.test(line)) blocks.push((block = { heading: line.startsWith("### ") ? line.trimEnd() : "", lines: [] }));
		else block.lines.push(line);
	}
	return blocks.map(readBlock);
}

/**
 * The index of the line that closes the runner's fence opened at `lines[open]` in a block under
 * `heading`, or -1 when no runner fence opens there. By what the runner writes around the output
 * it quotes:
 *
 * - a failed gate's tail, in a shift report or a review: of the ``` lines within
 *   {@link GATE_REACH} of the opening fence, the first followed by nothing or by an empty line and
 *   the runner's next line ({@link AFTER_GATE_IN_SHIFT}, {@link AFTER_GATE_IN_REVIEW}); in a
 *   review, which may end at its fence, else the first followed by an empty line and the next
 *   comment ({@link AFTER_REVIEW}); else the first. None there: the runner never wrote this fence;
 * - a handoff note's last output: the last ``` line within the {@link HANDOFF_TAIL_LINES} lines
 *   it quotes and the closing line after them, else the first ``` line;
 * - a handoff note's diff stat: the first ``` line.
 *
 * A handoff note's fence with no ``` line after it runs to the end.
 */
function fenceEnd(lines, open, heading) {
	const label = lines[open - 2] ?? "";
	const isFence = (i) => lines[i] === RUNNER_FENCE;
	if (GATE_LABEL.test(label) && (SHIFT_HEADING.test(heading) || REVIEW_HEADING.test(heading))) {
		const fences = [];
		for (let i = open + 1, reach = 0; i < lines.length && reach <= GATE_REACH; reach += lines[i].length + 1, i++) if (isFence(i)) fences.push(i);
		const closes = (next) => (i) => lines.slice(i + 1).every((line) => !line.trim()) || (lines[i + 1] === "" && next.test(lines[i + 2] ?? ""));
		for (const next of SHIFT_HEADING.test(heading) ? [AFTER_GATE_IN_SHIFT] : [AFTER_GATE_IN_REVIEW, AFTER_REVIEW]) {
			const end = fences.find(closes(next));
			if (end !== undefined) return end;
		}
		return fences[0] ?? -1;
	}
	if (HANDOFF_LABEL.test(label) && HANDOFF_HEADING.test(heading)) {
		if (label === "- Last output:") {
			for (let i = Math.min(open + HANDOFF_TAIL_LINES + 1, lines.length - 1); i > open; i--) if (isFence(i)) return i;
		}
		for (let i = open + 1; i < lines.length; i++) if (isFence(i)) return i;
		return lines.length;
	}
	return -1;
}

/** What `--ab` reads from one block of Comments. Only runner-format shift, advice and focus blocks carry cost. */
function readBlock({ heading, lines }) {
	const advice = heading.match(ADVICE_HEADING);
	const kind = SHIFT_HEADING.test(heading) ? "shift" : advice ? "advice" : FOCUS_HEADING.test(heading) ? "focus" : REVIEW_HEADING.test(heading) ? "review" : "other";
	const has = (pattern) => lines.some((line) => pattern.test(line));
	let cost = 0;
	if (kind === "shift" || kind === "advice" || kind === "focus") {
		for (const line of lines) cost += Number(line.match(USAGE_COST)?.[1] ?? 0);
	}
	const neither = DUAL_NEITHER.test(heading);
	const parts = neither ? [...heading.matchAll(DUAL_PART)] : [];
	const allAsked = parts.length > 0 && parts.every((part) => part[1]);
	return {
		kind,
		point: advice?.[1] === "after",
		cost,
		focus: kind === "shift" ? firstArm(lines, "Focus") : null,
		arm: kind === "advice" ? firstArm(lines, "Arm") : null,
		// A frozen-path hit after a dual round is a comment of its own, under the `### Dual` block.
		failedGate: (kind === "shift" && has(FAILED_GATE) && !has(DUAL_OUTCOME) && !has(FRESH_HANDOFF)) || has(FROZEN_HIT) || (neither && !allAsked),
		reopen: kind === "review" && has(REOPEN),
		needsInfo:
			HANDOFF_BLOCKED.test(heading) ||
			has(NEEDS_INFO_LINE) ||
			(has(BRANCH_KEPT) && !has(NEEDS_RESEARCH)) ||
			(has(LANDING_NOTE) && !has(LANDED) && !has(LANDING_REDONE)) ||
			(neither && has(CANDIDATES_KEPT)),
	};
}

/** The arm of the first `- <label>: <arm>` line (on, shadow or control), and whether a ticket line forced it (`(ticket)`). */
function firstArm(lines, label) {
	const pattern = new RegExp(`^- ${label}: (on|shadow|control)( \\(ticket\\))?(?= ·|\\s*$)`);
	for (const line of lines) {
		const match = line.match(pattern);
		if (match) return { arm: match[1], forced: Boolean(match[2]) };
	}
	return null;
}

/**
 * What `--ab` reads from one ticket's Comments: those below the `## Comments` heading of `text`, or
 * `comments`, the Comments as they are when the ticket has no heading of its own (an OpenSpec item's
 * `## N.M` section of the change's shared `.shiftwork.md`):
 *
 * - `cost`: the dollars of every `- Usage:` line of its shift reports, `### Advice` blocks and
 *   `### Focus` blocks (focus calls, design §3.14); `shifts`: its `### Shift` reports;
 *   `failedGate`: a failed attempt, as the runner counts one: a shift report with a failed gate
 *   (a dual round's candidates and merge aside: there, a round in which neither candidate passed
 *   and not both asked for information; and a shift a budget cut short and handed on fresh, whose
 *   gate the runner runs but counts no attempt for), or a frozen-path hit; `reopened`: a review's
 *   `- Verdict: reopen`; `needsInfo`: it went to needs-info at least once (a worker's question, a
 *   budget stop, a gate that kept failing, a landing that failed, both dual candidates asking), so
 *   a human had to step in.
 * - `focus`: the arm of its first `- Focus:` line that names one (on, shadow or control; a
 *   `failed (…)` line names none), or null. `forced` when any of its `- Focus:` lines says
 *   `(ticket)`: a ticket line chose the arm.
 * - `advice`: from its first advice point on, the first `### Advice — … after shift N (…)` block
 *   with an `- Arm:` line, or null when it has none: the arm there, `forced` as for focus over every
 *   block, then counted from that block on: the shifts reported after it, the cost (the block's own
 *   Usage included), whether a needs-info followed, and whether a review reopened it.
 *
 * Only runner-format headings count; lines in the runner's code fences are not read.
 *
 * @param {{ id?: string, status?: string, text?: string, comments?: string }} ticket
 */
export function abTicket({ id, status, text, comments } = {}) {
	const blocks = commentBlocks(comments ?? commentsOf(text));
	let focus = null;
	let focusForced = false;
	let first = -1;
	let adviceForced = false;
	blocks.forEach((block, i) => {
		if (block.focus) {
			focus ??= block.focus.arm;
			focusForced ||= block.focus.forced;
		}
		if (block.point && block.arm) {
			if (first < 0) first = i;
			adviceForced ||= block.arm.forced;
		}
	});
	const shiftsOf = (list) => list.filter((block) => block.kind === "shift").length;
	const costOf = (list) => list.reduce((sum, block) => sum + block.cost, 0);
	const after = first < 0 ? [] : blocks.slice(first);
	return {
		id,
		resolved: status === RESOLVED,
		shifts: shiftsOf(blocks),
		cost: costOf(blocks),
		failedGate: blocks.some((block) => block.failedGate),
		reopened: blocks.some((block) => block.reopen),
		needsInfo: blocks.some((block) => block.needsInfo),
		focus: focus && { arm: focus, forced: focusForced },
		advice:
			first < 0
				? null
				: {
						arm: blocks[first].arm.arm,
						forced: adviceForced,
						shifts: shiftsOf(after),
						cost: costOf(after),
						needsInfo: after.some((block) => block.needsInfo),
						reopened: after.some((block) => block.reopen),
					},
	};
}

/**
 * The paths a focus file points at (design §3.5): its `- Read:`, `- Built on:` and `- Vocabulary:`
 * context pointers and the SKILL.md path of each `- Skill:` line, each once, in order. A focus
 * call's `(focus call)` mark is not part of a path.
 *
 * @param {string | null | undefined} text
 * @returns {string[]}
 */
export function pointedPaths(text) {
	const paths = [];
	for (const raw of String(text ?? "").split(/\r?\n/)) {
		const line = raw.trimEnd();
		const match = line.match(SKILL_LINE) ?? line.match(POINTER_LINE);
		const path = match?.[1].replace(/\s*\(focus call\)$/, "").trim();
		if (path && !paths.includes(path)) paths.push(path);
	}
	return paths;
}

/**
 * How many of a ticket's pointed paths its worker shifts used: a path is used when the input of
 * one of their tool calls names it (a read's file path, a shell command's argument). An absolute
 * path under `root` (a `.scratch/` pointer) is also named by its root-relative form.
 *
 * A path is named whole, as the path of a file: `src/a.json` and `src/xa.js` do not name
 * `src/a.js`. An absolute path stands alone (after the input's start, a space, a quote, `=` and
 * the like). A relative one may also follow `./`, `root` itself, or an absolute directory outside
 * `root` (a worktree, `/wt/src/a.js`; anywhere when no `root` is given), but never another
 * directory: `lib/src/a.js` and `<root>/lib/src/a.js` are other files, so a monorepo's
 * `packages/cli/README.md` does not name a root `README.md`.
 *
 * @param {string[]} pointed
 * @param {string[]} inputs the tool inputs of the ticket's worker shift logs
 * @param {string} [root]
 * @returns {{ used: number, pointed: number }}
 */
export function pointerUse(pointed, inputs, root) {
	const text = (inputs ?? []).map(String).join("\n");
	const paths = pointed ?? [];
	return { used: paths.filter((path) => pathForms(path, root).some((form) => namesPath(text, form, root))).length, pointed: paths.length };
}

function pathForms(path, root) {
	const rel = root && isAbsolute(path) ? underRoot(path, root) : null;
	return rel ? [path, rel] : [path];
}

/** `path` relative to `root`, with `/` separators ("" for `root` itself), or null when it is outside `root`. */
function underRoot(path, root) {
	const rel = relative(resolve(root), resolve(path));
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel.split(sep).join("/");
}

/** A character that ends a path in a tool input: whitespace, a quote, `=`, `:` and the like. */
const PATH_STOP = /[\s'"`=:,;|&<>()]/;

/**
 * The path characters just before `end`: before a match, the directories of its path (empty when
 * the match starts the path). It scans back from `end`, so a match costs only its own head, not
 * the whole text before it.
 */
function pathHead(text, end) {
	let start = end;
	while (start > 0 && !PATH_STOP.test(text[start - 1])) start--;
	return text.slice(start, end);
}

function namesPath(text, path, root) {
	const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	for (const match of text.matchAll(new RegExp(`(?<![\\w.-])${escaped}(?![\\w-]|\\.\\w)`, "g"))) {
		const head = pathHead(text, match.index);
		if (head === "") return true;
		if (isAbsolute(path)) continue;
		if (head === "./") return true;
		if (!isAbsolute(head)) continue;
		// An absolute directory: the root checkout itself, or one outside it (a worktree); never one of its own subdirectories.
		const rel = root ? underRoot(head, root) : null;
		if (rel === null || rel === "") return true;
	}
	return false;
}

/**
 * The A/B section's numbers (`reflect --ab`), per arm of each feature; tickets whose arm a ticket
 * line forced are left out of the arms and counted in `forced`.
 *
 * - **Focus**, for every ticket with a focus arm: tickets, resolved at the first attempt (resolved,
 *   with no failed attempt, no reopen and no needs-info on the way), resolved, shifts, reopened, and
 *   cost (for cost per resolved ticket: the arm's whole cost over its resolved tickets).
 * - **Advisor**, for every ticket with an advice point, measured from its first: tickets, resolved
 *   with no needs-info after it, shifts after it, cost after it, reopened after it. No first-attempt
 *   rate: the first attempt is decided before any advice point.
 * - **Pointer use** (`focus.pointerUse`), for every ticket whose focus file names a path and which
 *   has a worker shift log in `shifts`: the pointed paths that its worker shifts' tool inputs name
 *   ({@link pointerUse}), in all and per focus arm (a forced ticket only in all). A ticket with no
 *   worker shift log (only an advisor's, a review's or a focus call's, or none in the `--since`
 *   window) has no pointer use to measure. Advisor, review and focus-call logs are not in
 *   `shifts`, so their reads are never counted.
 *
 * @param {{ tickets?: { id: string, status?: string, text?: string, focusText?: string | null }[], shifts?: { ticket: string, inputs?: string[] }[], root?: string }} options
 */
export function buildAb({ tickets = [], shifts = [], root } = {}) {
	const read = tickets.map((ticket) => ({ ticket, ab: abTicket(ticket) }));
	const inputs = new Map();
	for (const shift of shifts) {
		if (!inputs.has(shift.ticket)) inputs.set(shift.ticket, []);
		inputs.get(shift.ticket).push(...(shift.inputs ?? []));
	}
	const pointers = { used: 0, pointed: 0, tickets: 0, arms: {} };
	const addUse = (into, use) => {
		into.used += use.used;
		into.pointed += use.pointed;
		into.tickets += 1;
	};
	for (const { ticket, ab } of read) {
		const pointed = pointedPaths(ticket.focusText);
		if (!pointed.length || !inputs.has(ticket.id)) continue;
		const use = pointerUse(pointed, inputs.get(ticket.id), root);
		addUse(pointers, use);
		if (ab.focus && !ab.focus.forced) addUse((pointers.arms[ab.focus.arm] ??= { used: 0, pointed: 0, tickets: 0 }), use);
	}

	const byArm = (key, stats) =>
		AB_ARMS.map((arm) => {
			const members = read.map(({ ab }) => ab).filter((ab) => ab[key] && !ab[key].forced && ab[key].arm === arm);
			return { arm, tickets: members.length, ...stats(members) };
		}).filter((arm) => arm.tickets > 0);
	const count = (list, test) => list.filter(test).length;
	const total = (list, value) => list.reduce((sum, ab) => sum + value(ab), 0);
	return {
		focus: {
			arms: byArm("focus", (list) => ({
				firstAttempt: count(list, (ab) => ab.resolved && !ab.failedGate && !ab.reopened && !ab.needsInfo),
				resolved: count(list, (ab) => ab.resolved),
				shifts: total(list, (ab) => ab.shifts),
				reopened: count(list, (ab) => ab.reopened),
				cost: total(list, (ab) => ab.cost),
			})),
			forced: count(read, ({ ab }) => ab.focus?.forced),
			pointerUse: pointers,
		},
		advisor: {
			arms: byArm("advice", (list) => ({
				resolved: count(list, (ab) => ab.resolved && !ab.advice.needsInfo),
				shifts: total(list, (ab) => ab.advice.shifts),
				reopened: count(list, (ab) => ab.advice.reopened),
				cost: total(list, (ab) => ab.advice.cost),
			})),
			forced: count(read, ({ ab }) => ab.advice?.forced),
		},
	};
}

const share = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}% (${part}/${whole})` : "—");
const usd = (amount) => `$${amount.toFixed(4)}`;
const ticketCount = (n) => `${n} ticket${n === 1 ? "" : "s"}`;

/**
 * The A/B section of the reflection (`--ab`), as Markdown lines. `sinceDays` (`--since`) limits
 * only the shift logs, so only pointer use: the section says so.
 */
export function formatAb(ab, { sinceDays = null } = {}) {
	const lines = [
		"## A/B: focus and the advisor",
		"",
		"Arms from the `- Focus:` lines of shift reports and the `- Arm:` lines of `### Advice` blocks; arms a ticket line forced (`(ticket)`) are left out. A ticket's cost adds the `- Usage:` lines of its shift reports, `### Advice` blocks and `### Focus` blocks.",
		"",
	];
	if (sinceDays != null) {
		lines.push(
			`With \`--since ${sinceDays}\`, the arm tables still cover every ticket: only pointer use is limited to the shift logs of the last ${sinceDays} day${sinceDays === 1 ? "" : "s"}.`,
			"",
		);
	}
	lines.push("### Focus", "");
	const focus = ab.focus;
	if (focus.arms.length) {
		lines.push(
			"| Arm | Tickets | First-attempt resolve | Shifts / ticket | Reopen | Cost / resolved ticket |",
			"| --- | ---: | ---: | ---: | ---: | ---: |",
			...focus.arms.map(
				(a) => `| ${a.arm} | ${a.tickets} | ${share(a.firstAttempt, a.tickets)} | ${(a.shifts / a.tickets).toFixed(1)} | ${share(a.reopened, a.tickets)} | ${a.resolved ? usd(a.cost / a.resolved) : "—"} |`,
			),
			"",
		);
	}
	lines.push(...armNotes("focus", focus, "a focus arm (a `- Focus:` line on a shift report)"));
	const use = focus.pointerUse;
	if (use.pointed) {
		const arms = AB_ARMS.filter((arm) => use.arms[arm]).map((arm) => `${arm} ${share(use.arms[arm].used, use.arms[arm].pointed)}`);
		lines.push(
			`- Pointer use: ${share(use.used, use.pointed)} of the paths in ${use.tickets === 1 ? "1 ticket's focus file" : `${use.tickets} tickets' focus files`} named in a worker shift's tool inputs${arms.length ? `; ${arms.join(", ")}` : ""}.`,
		);
	} else {
		lines.push("- Pointer use: no focus file names a path for a ticket with worker shift logs.");
	}
	lines.push("", "### Advisor", "");
	const advisor = ab.advisor;
	if (advisor.arms.length) {
		lines.push(
			"Measured from each ticket's first advice point on. No first-attempt rate: the first attempt is decided before any advice point.",
			"",
			"| Arm | Tickets | Resolved, no later needs-info | Shifts after / ticket | Cost after / ticket | Reopen after |",
			"| --- | ---: | ---: | ---: | ---: | ---: |",
			...advisor.arms.map(
				(a) => `| ${a.arm} | ${a.tickets} | ${share(a.resolved, a.tickets)} | ${(a.shifts / a.tickets).toFixed(1)} | ${usd(a.cost / a.tickets)} | ${share(a.reopened, a.tickets)} |`,
			),
			"",
		);
	}
	lines.push(...armNotes("advisor", advisor, "an advice point (an `### Advice` block)"), "");
	return lines;
}

/**
 * Under a feature's table: nothing to compare with fewer than two arms, the noise warning, the
 * forced tickets left out. When a ticket line forced every arm, `sample` cannot help (a ticket
 * line's arm wins over it, design §3.1), so no hint.
 */
function armNotes(feature, { arms, forced }, what) {
	const notes = [];
	if (!arms.length && forced) {
		notes.push(`Nothing to compare: a ticket line forced the arm of every ticket with ${what}, so all of them are left out.`, "");
	} else if (arms.length < 2) {
		// A forced ticket may be in another arm (`shadow (ticket)`): only the tickets left in are in this one.
		const where = !arms.length
			? `no ticket has ${what}`
			: forced
				? `every ticket with ${what}, apart from those whose arm a ticket line forced, is in the ${arms[0].arm} arm`
				: `every ticket with ${what} is in the ${arms[0].arm} arm`;
		notes.push(
			`Nothing to compare: ${where}. To get a comparison, set \`${feature}.sample\` in .shiftwork/shiftwork.json to a share between 0 and 1 (for example 0.5): the tickets outside the sample form the control arm.`,
			"",
		);
	}
	for (const arm of arms) {
		if (arm.tickets < AB_MIN_TICKETS) notes.push(`- Warning: the ${arm.arm} arm has ${ticketCount(arm.tickets)}; with fewer than ${AB_MIN_TICKETS} tickets per arm a difference is mostly noise.`);
	}
	if (forced) notes.push(`- Left out: ${ticketCount(forced)} whose arm a ticket line forced.`);
	return notes;
}

/**
 * The whole reflection: ranked candidates with a script each, and repeated verify failures; with
 * `ab` (a {@link buildAb} result, `--ab`), its A/B section too.
 */
export function buildReflection({ shifts, tickets = [], min = 3, sinceDays = null, now = new Date(), ab = null }) {
	return {
		date: now.toISOString().slice(0, 10),
		min,
		sinceDays,
		shiftsScanned: shifts.length,
		candidates: findRepeatedSteps(shifts, { min }).map((c) => ({ ...c, suggestion: suggestScript(c) })),
		verifyFailures: findVerifyFailures(tickets),
		ab,
	};
}

const code = (text) => (String(text).includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``);

/** The reflection as Markdown, for the terminal and `.scratch/reflections/<date>.md`. */
export function formatReflection(report) {
	const since = report.sinceDays == null ? "" : ` from the last ${report.sinceDays} day${report.sinceDays === 1 ? "" : "s"}`;
	const lines = [
		`# Shiftwork reflection — ${report.date}`,
		"",
		`Scanned ${report.shiftsScanned} shift log${report.shiftsScanned === 1 ? "" : "s"}${since}. Shell steps repeated in at least ${report.min} different shifts, ranked by occurrences × shifts.`,
		"",
	];
	if (!report.candidates.length) lines.push(`No step repeated in at least ${report.min} shifts.`, "");
	report.candidates.forEach((c, i) => {
		lines.push(
			`## ${i + 1}. ${code(c.steps.join(" && "))} — score ${c.score}`,
			"",
			`- Occurrences: ${c.occurrences} in ${c.shifts} shifts`,
			`- Tickets: ${c.tickets.join(", ")}`,
			"- Examples:",
			...c.examples.map((e) => `  - ${code(e.join(" && "))}`),
			`- Suggested script: \`${c.suggestion.path}\``,
			"",
			"```bash",
			c.suggestion.skeleton.trimEnd(),
			"```",
			"",
		);
	});
	if (report.verifyFailures.length) {
		lines.push("## Repeated verify failures", "");
		for (const f of report.verifyFailures) lines.push(`- ${code(f.command)} failed ${f.failures} times: ${f.tickets.join(", ")}`);
		lines.push("");
	}
	if (report.ab) lines.push(...formatAb(report.ab, { sinceDays: report.sinceDays }));
	return lines.join("\n");
}

/**
 * The logs of calls that are not worker shifts: an advisor call (`attempt-advice*`), a review shift
 * (`attempt-review*`) and a focus call (`attempt-focus*`). Their reads and commands are never
 * credited to worker shifts: not in step mining, and not in pointer use, where a focus call, which
 * reads the very files it then names, would confirm its own pointers.
 */
const SIDE_LOG = /^attempt-(?:advice|review|focus)/;

/**
 * Every worker shift log under `root/logs/<feature>/<NN>/attempt-*.jsonl` (advisor, review and
 * focus-call logs left out), as { id, ticket, at, steps, inputs }; `sinceDays` keeps the logs that
 * started in the last that many days.
 */
export async function collectShiftLogs(root, { sinceDays = null, now = new Date() } = {}) {
	const logs = join(root, "logs");
	const cutoff = sinceDays == null ? null : now.getTime() - sinceDays * 86_400_000;
	const shifts = [];
	for (const feature of await dirs(logs)) {
		for (const number of await dirs(join(logs, feature))) {
			const dir = join(logs, feature, number);
			const files = (await readdir(dir).catch(() => [])).filter((f) => /^attempt-.+\.jsonl$/.test(f) && !SIDE_LOG.test(f)).sort();
			for (const file of files) {
				const path = join(dir, file);
				const { at, steps, inputs } = parseShiftLog(await readFile(path, "utf8"));
				const time = at ? Date.parse(at) : (await stat(path)).mtimeMs;
				if (cutoff != null && !(time >= cutoff)) continue;
				shifts.push({ id: `${feature}/${number}/${file}`, ticket: `${feature}/${number}`, at, steps, inputs });
			}
		}
	}
	return shifts;
}

async function dirs(path) {
	try {
		return (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
	} catch {
		return [];
	}
}

/**
 * Every ticket of the repo's tracker (`.scratch/` or OpenSpec, as `shiftwork run` picks it) as
 * { id, status, text }, for the verify-failure scan and `--ab`. `text` is the ticket's own part of
 * its file: an OpenSpec item's `## N.M` section of the change's shared `.shiftwork.md`, which is
 * all Comments and has no `## Comments` heading, so such an item also has it as `comments`. With
 * `focus`, each also has `focusText`: its focus file's text, or null when it has none. The config
 * is read as `run` reads it: the repo's over the user's `shiftwork.json` in `agentDir` (by default
 * `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`).
 */
export async function collectTickets(root, { focus = false, agentDir } = {}) {
	agentDir ??= process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	// A broken config stops `shiftwork run`, not a reflection: the repo's alone, else the tracker is detected.
	const config = await loadConfig(root, agentDir)
		.catch(() => loadConfig(root))
		.catch(() => ({}));
	const tracker = await openRepoTracker(root, config);
	const tickets = await tracker.list();
	return Promise.all(
		tickets.map(async (t) => {
			const file = await readFile(t.path, "utf8").catch(() => "");
			// The file whole unless it holds the ticket's own `## N.M` section (a shared file).
			const text = ticketSection(file, t);
			const ticket = { id: `${t.feature}/${t.number}`, status: t.status, text, ...(text !== file && { comments: text }) };
			if (!focus) return ticket;
			const path = typeof tracker.focusPath === "function" ? tracker.focusPath(t) : null;
			return { ...ticket, focusText: path ? await readFile(path, "utf8").catch(() => null) : null };
		}),
	);
}

/**
 * Save the report to `.scratch/reflections/<date>.md` and file a ready-for-agent feature
 * `.scratch/automate-<name>/` with one ticket per top suggestion. No candidates, no feature.
 */
export async function writeReflection(root, report, { top = 5 } = {}) {
	const scratch = join(root, ".scratch");
	const reportPath = join(scratch, "reflections", `${report.date}.md`);
	await mkdir(join(scratch, "reflections"), { recursive: true });
	await writeFile(reportPath, `${formatReflection(report)}\n`);

	const chosen = report.candidates.slice(0, top);
	if (!chosen.length) return { reportPath, feature: null, tickets: [] };

	const base = `automate-${chosen[0].suggestion.name}`;
	let feature = base;
	for (let k = 2; existsSync(join(scratch, feature)); k++) feature = `${base}-${k}`;
	const issues = join(scratch, feature, "issues");
	await mkdir(issues, { recursive: true });

	const spec = [
		`# Spec: Automate the steps agents repeat (${report.date})`,
		"",
		`**Status:** ${READY}`,
		"",
		`Source: \`shiftwork reflect\` — .scratch/reflections/${report.date}.md`,
		"",
		"## Problem",
		"",
		`Agents retyped the same shell steps in at least ${report.min} different shifts. Each ticket below writes one script for one repeated step and points agents at it, so the next shifts run the script instead of rebuilding the step.`,
		"",
		"## Steps",
		"",
		...chosen.map((c) => `- ${code(c.steps.join(" && "))} → \`${c.suggestion.path}\` (${c.occurrences}× in ${c.shifts} shifts)`),
		"",
	].join("\n");
	await writeFile(join(scratch, feature, "spec.md"), spec);

	const tickets = [];
	for (const [i, c] of chosen.entries()) {
		const number = String(i + 1).padStart(2, "0");
		const { path: script } = c.suggestion;
		const title = `Write script ${script}`;
		const step = c.steps.join(" && ");
		const text = [
			`# ${number}: ${title}`,
			"",
			`**What to build:** Write \`${script}\` that automates the step ${code(step)} — repeated ${c.occurrences} times in ${c.shifts} shifts (${c.tickets.join(", ")}) — and replace the repeated step: tell agents to run the script instead.`,
			"",
			"**Blocked by:** None (can start immediately)",
			"",
			`**Status:** ${READY}`,
			"**Type:** code",
			`**Verify:** \`bash -n ${script}\` · \`test -x ${script}\``,
			"",
			`- [ ] \`${script}\` exists, is executable and runs the step end to end`,
			"- [ ] The parts that varied between shifts (`<path>`, `<str>`, `<n>`, `<sha>`) are arguments, with a usage line",
			"- [ ] AGENTS.md (or the worker prompt) tells agents to run the script for this step",
			"",
			"## Context",
			"",
			"Examples from the shift logs:",
			"",
			...c.examples.map((e) => `- ${code(e.join(" && "))}`),
			"",
			"Skeleton (from `shiftwork reflect`):",
			"",
			"```bash",
			c.suggestion.skeleton.trimEnd(),
			"```",
			"",
		].join("\n");
		const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
		const path = join(issues, `${number}-${slug}.md`);
		await writeFile(path, text);
		tickets.push({ feature, number, title, path });
	}
	// Setting the status it already has syncs the spec's ticket table.
	await openTracker(root).setStatus(tickets[0], READY);
	return { reportPath, feature, tickets };
}

/**
 * `shiftwork reflect [--since <days>] [--min <n>] [--write] [--ab] [--dir <path>]`. `--ab` adds the
 * A/B section: focus and advisor outcomes per arm, and pointer use; `--write` saves it too.
 * `agentDir`: where the user's `shiftwork.json` is (see {@link collectTickets}).
 */
export async function reflect(argv, { cwd = process.cwd(), now = new Date(), log = console.log, agentDir } = {}) {
	const { values } = parseArgs({
		args: argv,
		options: {
			since: { type: "string" },
			min: { type: "string" },
			write: { type: "boolean" },
			ab: { type: "boolean" },
			dir: { type: "string" },
		},
	});
	const min = values.min === undefined ? 3 : Number(values.min);
	if (!Number.isInteger(min) || min < 1) throw new Error(`--min must be a positive integer, got "${values.min}"`);
	const sinceDays = values.since === undefined ? null : Number(values.since);
	if (sinceDays !== null && !(sinceDays > 0)) throw new Error(`--since must be a positive number of days, got "${values.since}"`);
	const root = values.dir ?? cwd;
	const shifts = await collectShiftLogs(root, { sinceDays, now });
	const tickets = await collectTickets(root, { focus: values.ab === true, agentDir });
	const ab = values.ab ? buildAb({ tickets, shifts, root }) : null;
	const report = buildReflection({ shifts, tickets, min, sinceDays, now, ab });
	log(formatReflection(report));
	if (values.write) {
		const written = await writeReflection(root, report);
		log(`Report: ${written.reportPath}`);
		if (written.feature) log(`Feature: .scratch/${written.feature}/ (${written.tickets.length} ticket${written.tickets.length === 1 ? "" : "s"}, ready-for-agent)`);
	}
	return 0;
}
