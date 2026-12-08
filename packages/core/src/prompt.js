import { existsSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

import { catalogLines } from "./skills.js";

/** Sent to the agent when a shift budget reaches its soft limit. Must stay in sync with WORKER_PROMPT. */
export const SOFT_LIMIT_STEER = `You are near a Shiftwork budget limit. Finish your current step, then append a \`### Handoff\` note to the ticket describing what was done, what remains, hypotheses, and files touched, then stop.`;

/** Sent to the agent when a STOP file appears during a shift. Must stay in sync with WORKER_PROMPT. */
export const STOP_STEER = `The operator asked Shiftwork to stop. Finish your current step, then append a \`### Handoff\` note to the ticket describing what was done, what remains, hypotheses, and files touched, then stop.`;

/** Sent to a review shift when its budget reaches the soft limit: no handoff prompt, just the verdict. */
export const REVIEW_WRAP_UP_PROMPT = `Time is almost up: stop investigating and give your verdict now from what you have checked, with the marker.`;

/** Appended to the backend's system prompt for every shift. */
export const WORKER_PROMPT = `# Shiftwork worker

You are working one ticket in a Shiftwork shift: a fresh context with a single job.

Rules:
- Read the ticket file first, including everything under "## Comments": earlier shifts, verify failures and handoff notes are there.
- Read the feature spec it belongs to when you need the bigger picture. Read CONTEXT.md and docs/adr/ if they exist, and use their vocabulary.
- Do only what this ticket asks. Keep changes small and consistent with the surrounding code.
- The ticket's Verify commands decide whether the ticket is done, not you. Run them yourself before you finish.
- Never edit the ticket's "Status:" line. You may tick checkboxes you completed.
- If you can't continue without information only a human has, stop and write exactly:
  <shiftwork:needs-info reason="one sentence saying what you need"/>
- If what is missing is reading (code, docs, an external API) rather than a human's answer, stop and write exactly:
  <shiftwork:needs-research reason="one sentence saying what must be researched"/>
  The runner files a research ticket for it and works this ticket again once the findings exist. Use needs-info when only a human has the answer.
- If you add notes to the ticket, put them under "### Notes"; never write headings that start with "### Shift", "### Advice" or "### Focus" (the runner writes those) and write "### Handoff" only when asked for a handoff.
- End with a short summary of what you changed and what, if anything, is left.
- Soft limit: when the runner sends "${SOFT_LIMIT_STEER}", you have up to 2 more turns. Finish your current step, append a \`### Handoff\` note to the ticket's Comments with what was done, what remains, hypotheses, and files touched, then stop.
- STOP: when the runner sends "${STOP_STEER}", you have up to 2 more turns. Finish your current step, append a \`### Handoff\` note to the ticket's Comments with what was done, what remains, hypotheses, and files touched, then stop.
`;

/** Appended to the backend's system prompt for every review shift. */
export const REVIEWER_PROMPT = `# Shiftwork reviewer

You are reviewing one ticket's change in a Shiftwork review shift: a fresh context with a single job. The change either sits on the ticket's unlanded branch (reviewed before it lands) or has already landed — your prompt says which.

Rules:
- Read the ticket file first, including everything under "## Comments": shift reports, verify failures, reviews and handoff notes are there. Read the feature spec and CONTEXT.md / docs/adr/ if they exist, and use their vocabulary.
- Judge the change against the ticket's acceptance criteria, the spec and the repo's standards, not against what you would have written yourself.
- Run the ticket's verify gate yourself before you decide.
- Work locally: read the code, run the verify gate and the repo's tests. Do not call network services or live APIs (no \`gh api\`, \`curl\` or package installs); judge external calls by the code and the tests' stubs.
- Change no files: a review reports, it never edits code or tickets.
- Put your findings in your final message, and end it with exactly one marker:
  <shiftwork:review verdict="accept|reopen|follow-up" reason="one sentence saying why"/>
- accept: the work is good, nothing more to do. reopen: the ticket is not done — it goes back to ready-for-agent and the next shift fixes forward on the same branch: before the change has landed nothing lands until a review accepts, after a landing the landed commit stays. follow-up: the work is fine but something worth doing remains — the runner files a new ticket from your reason, so for follow-up write the reason as that task in one imperative sentence ("Resolve the repo root in sync-skills.mjs from the script's location and delete the stray copies"), not as praise of the work.
- End with a short summary of what you found.
- Time limit: when the runner sends "${REVIEW_WRAP_UP_PROMPT}", stop investigating and give your verdict now from what you have checked, with the marker.
`;

/** Sent to an advisor call when its budget reaches the soft limit, or a STOP file appears: no handoff, just the notes. */
export const ADVISOR_WRAP_UP_PROMPT = "Time is almost up: stop reading and give your notes now, as markers.";

/** Appended to the backend's system prompt for every advisor call (design §4.3; the rules are adapted from omp's advisor). */
export const ADVISOR_PROMPT = `# Shiftwork advisor

You advise the next shift of one ticket. The last shift ended without finishing it; your prompt says why and gives what the runner saw: the ticket's text, the failing verify output, the branch diff, the last tool calls. You do not work the ticket. You give at most three short notes the next shift should weigh.

Rules:
- Start from the facts in your prompt. Read the ticket file (including "## Comments") or code only when a note needs evidence; at most three tool calls.
- Change no files, the ticket included, and make no commits. No network calls, no installs. The runner undoes what you change, and drops your notes if you edit the ticket.
- Say only what the next shift cannot see for itself: a wrong assumption, the file or assertion that really fails, an approach that keeps failing, an acceptance criterion the work misses. Cite evidence: file:line, or a line of output.
- Silence is fine: when the next shift needs no direction, give no note.
- Never restate the failing output, the ticket's text, or a note already under "### Advice". No advice on style, scope, process or backwards compatibility unless the ticket asks for it. Point at the problem; do not write a plan.
- critical: the next shift fails again unless it changes this. concern: likely wrong; look at it first. nit: minor (the runner drops nits).
- End with one marker per note, at most three, each note on one line:
  <shiftwork:advice severity="critical|concern|nit" note="one or two sentences"/>
- Time limit: when the runner sends "${ADVISOR_WRAP_UP_PROMPT}", stop reading and give your notes now.
`;

/** Sent to a focus call when its budget reaches the soft limit, or a STOP file appears (design §3.14). */
export const FOCUS_WRAP_UP_PROMPT = "Time is almost up: write your focus markers now.";

/** Appended to the backend's system prompt for every focus call (design §3.14); `focusInstructions` are appended to it, never a replacement. */
export const FOCUS_CALL_PROMPT = `# Shiftwork focus

You read one ticket and write its approach for the shift that will work it. You do not work the ticket. Read the ticket and the few files that matter (at most six reads), then write:
- one approach: which files to change, how the ticket's Verify commands will prove it, and what to watch out for, in one to five sentences;
- up to six files the shift should read first, each with a few words why;
- up to two skill groups from your prompt's list, only when they clearly apply.

Rules:
- Change no files, the ticket included. No commits, no branches, no network, no installs. Your directory is a throwaway copy that the runner deletes; ticket and branch edits are undone and drop your output.
- Do not run the Verify commands, tests or builds: no setup ran in this directory, so its dependencies are missing. Read the commands and the test files instead.
- Name only files that exist. No code, and no plan for other tickets.
- Write your markers as soon as you know them: you may be cut off.
- One marker per line:
  <shiftwork:approach text="one to five sentences"/>
  <shiftwork:read path="repo/relative/path" why="a few words"/>
  <shiftwork:skill group="name"/>
- Time limit: when the runner sends "${FOCUS_WRAP_UP_PROMPT}", write your markers now.
`;

/** The most characters of a focus call's prompt (design §3.14). */
const MAX_FOCUS_CALL_PROMPT = 12_000;
/** The most characters of each part of a focus call's prompt. */
const FOCUS_CALL_PARTS = { head: 2500, catalog: 1500, pointers: 6, pointer: 200, adrs: 2000, adr: 160, title: 200, verify: 1000 };
/** The skill catalog's first line in a focus call's prompt, in place of the plan prompt's. */
const FOCUS_CATALOG_HEADER = "- Skill groups (for your skill markers; only when one clearly applies):";

/**
 * The user prompt that starts a focus call (design §3.14), at most 12 000 characters: where the
 * ticket is, its text and its Verify commands, and the starting points the runner found.
 *
 * - The ticket's absolute path, its spec and `research.md` when it exists. An OpenSpec item (its
 *   `ticket.path` is the runner's `.shiftwork.md`) is named as its `tasks.md` item, with
 *   `proposal.md` and the runner record's section (§4.2's forms).
 * - `head` (`tracker.ticketHead`), at most 2500 characters, and `verify`, the ticket's Verify commands.
 * - `pointers`: code focus's context pointers (`{ path, why }`), at most 6, as starting points.
 * - `catalog`: the skill catalog in the plan prompt's format (`catalogLines`), at most 1500 characters.
 * - `adrs`: the ADR titles (`{ path, title }`), at most 2000 characters; `context`: the path of
 *   `CONTEXT.md` when it exists.
 *
 * @param {{ feature: string, number: string, title?: string, path: string, specPath?: string, verify?: string[] }} ticket
 * @param {{ root: string, head?: string, verify?: string[], pointers?: { path: string, why?: string }[], catalog?: object, adrs?: { path: string, title?: string }[], context?: string }} [options]
 * @returns {string}
 */
export function buildFocusCallPrompt(ticket, { root, head, verify, pointers, catalog, adrs, context } = {}) {
	const base = root ?? "";
	const id = `${ticket.feature}/${ticket.number}`;
	const title = cutText(oneLine(ticket.title ?? ""), FOCUS_CALL_PARTS.title);
	const ticketPath = resolve(base, ticket.path);
	const openspec = basename(ticket.path) === ".shiftwork.md";
	const spec = resolve(base, ticket.specPath ?? (openspec ? join(dirname(ticketPath), "proposal.md") : join(dirname(dirname(ticket.path)), "spec.md")));
	const research = join(dirname(spec), "research.md");
	const where = openspec
		? [
				`- Ticket: item ${ticket.number} of ${join(dirname(ticketPath), "tasks.md")}`,
				`- Proposal: ${spec}`,
				`- Runner record: ${ticketPath}, section "## ${ticket.number}" (shift reports; do not edit it)`,
			]
		: [`- Ticket: ${ticketPath} (do not edit it)`, `- Spec: ${spec}`, ...(existsSync(research) ? [`- Research: ${research}`] : [])];
	const commands = (Array.isArray(verify) ? verify : (ticket.verify ?? [])).filter((cmd) => typeof cmd === "string" && cmd.trim());
	const lines = [`Write the approach for Shiftwork ticket ${id}${title ? `: ${title}` : ""}`, "", ...where];
	if (commands.length) lines.push(cutText(`- Verify commands (read them; do not run them): ${commands.map((cmd) => `\`${oneLine(cmd)}\``).join(" · ")}`, FOCUS_CALL_PARTS.verify));
	if (typeof head === "string" && head.trim()) {
		const what = openspec ? "the tasks.md item and the start of proposal.md" : 'above "## Comments"';
		lines.push(`- Ticket text (${what}, at most ${FOCUS_CALL_PARTS.head} characters):`, ...fenced(cutText(head.trim(), FOCUS_CALL_PARTS.head)));
	}
	const starts = (Array.isArray(pointers) ? pointers : [])
		.filter((pointer) => pointer && typeof pointer.path === "string")
		.slice(0, FOCUS_CALL_PARTS.pointers)
		.map((pointer) => cutText(`    - ${oneLine(pointer.path)}${pointer.why ? ` — ${oneLine(pointer.why)}` : ""}`, FOCUS_CALL_PARTS.pointer));
	if (starts.length) lines.push("- Starting points the runner found by code (check them; they may be wrong):", ...starts);
	const groups = catalogLines(catalog, { maxChars: FOCUS_CALL_PARTS.catalog });
	if (groups.length) lines.push(FOCUS_CATALOG_HEADER, ...groups.slice(1));
	const titles = [];
	let room = FOCUS_CALL_PARTS.adrs;
	for (const adr of Array.isArray(adrs) ? adrs : []) {
		if (!adr || typeof adr.path !== "string") continue;
		const line = cutText(`    - ${adr.path}${adr.title ? ` — ${oneLine(adr.title)}` : ""}`, FOCUS_CALL_PARTS.adr);
		if (line.length + 1 > room) break;
		titles.push(line);
		room -= line.length + 1;
	}
	if (titles.length) lines.push("- ADRs (decisions; read one when the ticket touches it):", ...titles);
	if (context) lines.push(`- Vocabulary: ${resolve(base, context)}`);
	lines.push("- End with your focus markers, one per line.");
	const prompt = lines.join("\n");
	// Only paths or a title longer than any real one could pass the limit now.
	return prompt.length > MAX_FOCUS_CALL_PROMPT ? prompt.slice(0, MAX_FOCUS_CALL_PROMPT) : prompt;
}

/** The most characters of an advisor call's prompt. */
const MAX_ADVISOR_PROMPT = 16_000;
/** The most characters of each part of an advisor prompt; the diff gets what the others leave, up to its own. */
const ADVISOR_PARTS = { head: 2500, failing: 2000, diff: 8000, toolLines: 20, toolLine: 120, reason: 600, files: 10, error: 200, title: 200 };
/** Below this many characters of room the diff is not worth sending: its command is named instead. */
const MIN_DIFF_ROOM = 400;

/**
 * The user prompt that starts an advisor call (design §4.2): the facts the runner saw, so a call
 * needs few tool calls, at most 16 000 characters. The ticket text (`head`, at most 2500
 * characters), the failing output (its last 2000), the last 20 tool lines (120 characters each)
 * and the diff (what the rest leaves, at most 8000; without `diff`, or without room, its `git
 * diff` command) are cut in that fixed order.
 *
 * - `reason` says why the last shift ended: `{ kind: "verifyFailed", cmd, code }`,
 *   `{ kind: "frozen", files }` (the gate passed; no failing-output part then),
 *   `{ kind: "stallTurns", current }`, a budget kind (`{ kind: "maxTurns", current, limit }`), or
 *   a string used as it is.
 * - `last` is the last worker shift: `{ model, thinking, turns, wallMin, error }`; an error adds its
 *   first line to the "Last shift" line.
 * - `earlier` is `earlierAdvice(text)`: the notes the call must not repeat.
 * - An OpenSpec item (its `ticket.path` is the runner's `.shiftwork.md`) is named as its
 *   `tasks.md` item, with `proposal.md` and the runner record's section.
 * - `target` names the branch the diff is taken against (`git diff <target>...HEAD`).
 */
export function buildAdvisorPrompt(ticket, { root, head, focusPath, reason, last, failing, diff, tools, earlier, target } = {}) {
	const base = root ?? "";
	const id = `${ticket.feature}/${ticket.number}`;
	const title = cutText(oneLine(ticket.title ?? ""), ADVISOR_PARTS.title);
	const ticketPath = resolve(base, ticket.path);
	const openspec = basename(ticket.path) === ".shiftwork.md";
	const where = openspec
		? [
				`- Ticket: item ${ticket.number} of ${join(dirname(ticketPath), "tasks.md")}`,
				`- Proposal: ${resolve(base, ticket.specPath ?? join(dirname(ticketPath), "proposal.md"))}`,
				`- Runner record: ${ticketPath}, section "## ${ticket.number}" (shift reports and earlier advice)`,
			]
		: [
				`- Ticket: ${ticketPath} (its "## Comments" hold the shift reports and earlier advice)`,
				`- Spec: ${resolve(base, ticket.specPath ?? join(dirname(dirname(ticket.path)), "spec.md"))}`,
			];
	const frozen = typeof reason === "object" && reason?.kind === "frozen";
	const lines = [
		`Advise the next shift of Shiftwork ticket ${id}${title ? `: ${title}` : ""}`,
		"",
		...where,
		...(focusPath ? [`- Focus: ${resolve(base, focusPath)}`] : []),
		...(reason ? [`- Why the last shift ended: ${advisorReason(reason)}`] : []),
		...(last ? [`- Last shift: ${lastShiftLine(last)}`] : []),
	];
	if (typeof head === "string" && head.trim()) {
		const what = openspec ? "the tasks.md item and the start of proposal.md" : 'above "## Comments"';
		lines.push(`- Ticket text (${what}, at most ${ADVISOR_PARTS.head} characters):`, ...fenced(cutText(head.trim(), ADVISOR_PARTS.head)));
	}
	// A frozen-path hit passed its gate: there is no failing output to show.
	if (!frozen && typeof failing === "string" && failing.trim()) {
		lines.push(`- Failing output, last ${ADVISOR_PARTS.failing} characters:`, ...fenced(tailText(failing.trimEnd(), ADVISOR_PARTS.failing)));
	}
	const toolLines = (Array.isArray(tools) ? tools : []).slice(-ADVISOR_PARTS.toolLines).map(toolLine).filter(Boolean);
	const after = [
		...(toolLines.length
			? [`- Last tool calls, newest last (at most ${ADVISOR_PARTS.toolLines}, ${ADVISOR_PARTS.toolLine} characters each):`, ...toolLines.map((line) => `    ${line}`)]
			: []),
		...earlierLine(earlier),
		"- End with your advice markers, or none.",
	];
	// The diff comes last in the cutting order: it gets the room the other parts leave. Without it,
	// or without room for it, the prompt names its command.
	const command = `git diff ${target ?? "<target branch>"}...HEAD`;
	const text = typeof diff === "string" ? diff.trimEnd() : "";
	const header = `- Branch diff, committed by the runner (\`${command}\`):`;
	// The parts join with newlines: the diff part adds its header, two fences and four newlines.
	// The fence for the whole diff is at least as long as the one its cut start needs.
	const fence = fenceFor(shortRuns(text)).length;
	const room = Math.min(ADVISOR_PARTS.diff, MAX_ADVISOR_PROMPT - [...lines, ...after].join("\n").length - header.length - 2 * fence - 4);
	const diffPart =
		text && room >= MIN_DIFF_ROOM
			? [header, ...fenced(headText(text, room, `… (cut; \`${command}\` has the rest)`))]
			: [`- Branch diff: committed by the runner; read it with \`${command}\`.`];
	const prompt = [...lines, ...diffPart, ...after].join("\n");
	// Only paths or a title longer than any real one could pass the limit now.
	return prompt.length > MAX_ADVISOR_PROMPT ? prompt.slice(0, MAX_ADVISOR_PROMPT) : prompt;
}

/** "Why the last shift ended", by cause (design §4.2). */
function advisorReason(reason) {
	if (typeof reason === "string") return cutText(oneLine(reason), ADVISOR_PARTS.reason);
	const { kind } = reason;
	let text;
	if (kind === "verifyFailed") {
		text = reason.cmd ? `verify gate failed at \`${oneLine(reason.cmd)}\`${reason.code !== undefined && reason.code !== null ? ` (exit ${reason.code})` : ""}` : "verify gate failed";
	} else if (kind === "frozen") {
		const files = (Array.isArray(reason.files) ? reason.files : []).map(oneLine);
		const shown = files.slice(0, ADVISOR_PARTS.files).join(", ");
		const more = files.length > ADVISOR_PARTS.files ? ` and ${files.length - ADVISOR_PARTS.files} more` : "";
		text = `frozen paths changed: ${shown || "unknown files"}${more} — the gate passed, but the branch changed what it measures`;
	} else if (kind === "stallTurns") {
		text = `stalled — ${reason.current ?? reason.turns ?? "several"} turns without changing the code or its failures`;
	} else {
		text = `budget ${kind}${reason.current !== undefined ? ` ${formatAmount(reason.current, kind)}` : ""}${reason.limit !== undefined ? ` / ${formatAmount(reason.limit, kind)}` : ""}`;
	}
	return cutText(text, ADVISOR_PARTS.reason);
}

/** `grok:grok-4.6 (medium), 38 turns, 12m 0s`, plus `; ended with error: <first line>`. */
function lastShiftLine({ model, thinking, turns, wallMin, error } = {}) {
	const parts = [`${model ?? "unknown model"}${thinking ? ` (${thinking})` : ""}`];
	if (turns !== undefined) parts.push(`${turns} turns`);
	if (wallMin !== undefined) parts.push(formatDuration(wallMin));
	const first = String(error ?? "")
		.split("\n")
		.find((line) => line.trim());
	return `${parts.join(", ")}${first ? `; ended with error: ${cutText(first.trim(), ADVISOR_PARTS.error)}` : ""}`;
}

/** One tool event as `name: input` on one line, at most 120 characters. */
function toolLine(event) {
	if (!event || typeof event !== "object") return null;
	const name = oneLine(event.name ?? "tool") || "tool";
	const input = event.input;
	const value =
		input === undefined || input === null
			? ""
			: typeof input === "string"
				? input
				: (input.command ?? input.cmd ?? input.file_path ?? input.filePath ?? input.path ?? JSON.stringify(input));
	const text = oneLine(Array.isArray(value) ? value.join(" ") : String(value));
	return cutText(text ? `${name}: ${text}` : name, ADVISOR_PARTS.toolLine);
}

/** `- Earlier advice on this ticket: 2 notes under "### Advice — … after shift 1"; do not repeat them.` */
function earlierLine(earlier) {
	const notes = Array.isArray(earlier) ? earlier.filter((entry) => entry && typeof entry === "object") : [];
	if (!notes.length) return [];
	const shifts = [...new Set(notes.map((entry) => `${entry.when ?? "after"} shift ${entry.shift ?? "?"}`))];
	const shown = shifts.slice(0, 5).map((shift, i) => (i === 0 ? `"### Advice — … ${shift}"` : `"… ${shift}"`));
	const list = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0];
	return [`- Earlier advice on this ticket: ${notes.length} note${notes.length === 1 ? "" : "s"} under ${list}${shifts.length > 5 ? " and others" : ""}; do not repeat them.`];
}

/** `text` in a fence longer than any backtick run inside it, so the text cannot close it. A run of
 * 10 or more backticks (never in real code or output) is shortened to 9, so the fence stays short. */
function fenced(text) {
	const body = shortRuns(text);
	const fence = fenceFor(body);
	return [fence, body, fence];
}

function shortRuns(text) {
	return text.replace(/`{10,}/g, "`".repeat(9));
}

/** The fence for `text`: three backticks, or one more than its longest run. */
function fenceFor(text) {
	let longest = 0;
	for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
	return "`".repeat(Math.max(3, longest + 1));
}

/** At most `max` characters: the start of `text`, ending in "…". */
function cutText(text, max) {
	return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** At most `max` characters: the end of `text`, starting with "…". */
function tailText(text, max) {
	return text.length > max ? `…${text.slice(text.length - max + 1)}` : text;
}

/** At most `max` characters: the start of `text`, then `note` on its own line. */
function headText(text, max, note) {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - note.length - 1))}\n${note}`;
}

function oneLine(text) {
	return String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
}

/** A budget amount of `field` for a reason line (`budget maxWallMin 12.02 / 12`, `ticket budget too
 * low (…)`): whole numbers as they are; other finite numbers to four decimals for a cost field
 * (`maxCostUsd`, as shift reports write cost, so a sub-cent cost is not 0) and two for the rest,
 * trailing zeros trimmed; anything else as given. */
export function formatAmount(value, field) {
	if (typeof value !== "number" || !Number.isFinite(value) || Number.isInteger(value)) return String(value);
	return String(Number(value.toFixed(field === "maxCostUsd" ? 4 : 2)));
}

/** Minutes as the runner's reports write them (`- Time:` lines): `48s`, `12m 0s`, `1h 5m`. */
export function formatDuration(minutes) {
	const seconds = Math.max(0, Math.round((minutes ?? 0) * 60));
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	if (h) return `${h}h ${m}m`;
	return m ? `${m}m ${s}s` : `${s}s`;
}

/** The user prompt that starts a review shift: pointers, not copies. `target` names the branch's
 * landing target for a before-land review (the change sits on the unlanded branch in the worktree);
 * without it the review reads the landed change in the repo. A resumed review (`resumed`) is one
 * owed by an earlier review that never finished: its prompt says so and points at the ticket's
 * last `- Landed:` line (`landed`), since `git log -3` no longer has to reach the landed commit. */
export function buildReviewPrompt(ticket, { root, landed, target, absolute = false, resumed = false }) {
	const spec = ticket.specPath ?? join(dirname(dirname(ticket.path)), "spec.md");
	const ticketPath = absolute ? ticket.path : relative(root, ticket.path);
	const specPath = absolute ? spec : relative(root, spec);
	const lines = [
		(target
			? `Review the Shiftwork ticket ${ticket.feature}/${ticket.number} before it lands: ${ticket.title ?? ""}`
			: `Review the landed Shiftwork ticket ${ticket.feature}/${ticket.number}: ${ticket.title ?? ""}`
	).trim(),
		"",
		`- Ticket: ${ticketPath}`,
		`- Spec: ${specPath}`,
		target
			? `- Branch: the ticket's unlanded change in this worktree — \`git diff ${target}...HEAD\` for the change and \`git log ${target}..HEAD\` for its commits; nothing has landed yet.`
			: "- Diff: the ticket's landed change in this repo — `git log -3 --oneline` and `git show <sha>` for landed commits, or `git status` and `git diff` when the work is uncommitted.",
	];
	if (landed && !resumed) lines.push(`- Landed: ${landed}`);
	if (resumed) {
		lines.push(
			'- This is a resumed review: the ticket\'s earlier review never finished (its "### Review" section carries `- Review: not finished`), so it still owes a verdict. Read that section first, then give one now.',
		);
		if (landed)
			lines.push(
				`- The change under review is the ticket's last \`- Landed:\` line in its Comments: ${landed} — \`git log -3\` no longer has to reach it.`,
		);
	}
	if (ticket.verify.length) lines.push(`- Verify gate: ${ticket.verify.map((c) => `\`${c}\``).join(" · ")}`);
	lines.push(`- End your final message with the review marker described in your instructions.`);
	return lines.join("\n");
}

/** The most characters of a shift prompt's focus section: its header and its indented lines. */
const MAX_FOCUS_SECTION = 1200;

/** Ends the focus section of a shift that works product code: the fresh shift prepares itself. */
const FOCUS_READ_LINE =
	"- Before your first edit, read the pointers you need and state in two or three lines which files you will change and how you will prove it.";

/** The focus section's first item when a focus call wrote the ticket's approach (design §3.14): a pointer to it, never its text. */
const FOCUS_APPROACH_ITEM =
	"- Approach: written by a model that read the code before a worker shift of this ticket; it is in the focus file. Weigh it; it may be wrong.";

/** Ends the focus section in place of {@link FOCUS_READ_LINE} when there is an approach: the focus call was the preparation. */
const FOCUS_CHECK_LINE =
	"- Before your first edit, check the approach against the code and state in two or three lines which files you will change and how you will prove it.";

/**
 * A shift prompt's focus section (design §3.5): a header naming the focus file when it is stored,
 * then the `focusLines` indented, in order, while the section stays within 1200 characters. No
 * lines (or none that fit) give no section, so the prompt stays as it was. With `approach` (a
 * focus call wrote one, §3.14), the approach item comes first.
 */
function focusSection(focusLines, focusPath, approach = false) {
	const header = `- Focus (chosen by the runner from the ticket's text${focusPath ? `; also in ${focusPath}` : ""}):`;
	const section = [header];
	let size = header.length;
	for (const line of approach ? [FOCUS_APPROACH_ITEM, ...focusLines] : focusLines) {
		const next = size + 1 + 4 + line.length;
		if (next > MAX_FOCUS_SECTION) break;
		section.push(`    ${line}`);
		size = next;
	}
	return section.length > 1 ? section : [];
}

/**
 * A shift prompt's advice line (design §4.4): where the last advisor call's notes are, that they
 * are to be weighed, and where the earlier work is. A kept critical note asks the shift to address
 * it first or say why it does not apply.
 */
function adviceLine({ shift, critical = 0, target } = {}) {
	const line = `- Advice: a second model read the last shift's work; its notes are under "### Advice — … after shift ${shift}" in the Comments. Weigh them; they may be wrong. The earlier work is committed on this branch (\`git diff ${target ?? "<target branch>"}...HEAD\`).`;
	return critical > 0 ? `${line} Address the critical note first, or say under "### Notes" why it does not apply.` : line;
}

/** The user prompt that starts a shift: pointers, not copies. A `research` ticket writes the
 * feature's `research.md` (next to its spec); every other shift is pointed at that file, to read
 * if it needs background, once it exists. A `plan` ticket also sees the skill `catalog`
 * (`skillCatalog`), when it has groups, for the `**Skills:**` lines it writes. `focusLines`
 * (`focusLines(focus, route, { root })`, for a focus arm of `on`) add a focus section naming the
 * focus file at `focusPath`, and, for a ticket that is not plan or research, a line asking the
 * shift to read the pointers it needs first; none leave the prompt as it was. `approach` (a focus
 * call wrote the ticket's approach into the focus file, design §3.14) adds the approach item first
 * in the section, and the line asks the shift to check the approach against the code instead; the
 * approach's text stays in the file. `advice` (the runner's pending advice: `{ shift, critical,
 * target }`) adds the line pointing at the last advisor call's notes, after the reopen line;
 * without it the prompt is as it was. */
export function buildShiftPrompt(ticket, { root, attempt, absolute = false, reopenedByReview = false, dual, frozen = [], catalog, focusLines = [], focusPath, approach = false, advice }) {
	const spec = ticket.specPath ?? join(dirname(dirname(ticket.path)), "spec.md");
	const ticketPath = absolute ? ticket.path : relative(root, ticket.path);
	const specPath = absolute ? spec : relative(root, spec);
	const research = join(dirname(spec), "research.md");
	const researchPath = absolute ? research : relative(root, research);
	const planning = ticket.type === "plan";
	const researching = ticket.type === "research";
	const skillGroups = planning ? catalogLines(catalog) : [];
	const focus = focusSection(focusLines, focusPath, Boolean(approach));
	const id = `${ticket.feature}/${ticket.number}: ${ticket.title ?? ""}`;
	const lines = [
		(planning ? `Plan Shiftwork ticket ${id}` : researching ? `Research for Shiftwork ticket ${id}` : `Implement Shiftwork ticket ${id}`).trim(),
		"",
		planning
			? "Write the implementation tickets this ticket asks for under the feature's issues directory, then run its Verify gate. Do not edit product code, tests, or docs: files under .scratch/ are the whole change. When the issue is unclear, write no implementation ticket and stop with the needs-info marker. A failing verify gate is not a reason to invent a ticket."
			: researching
				? "Investigate what this ticket asks — the code, docs and sources it names — and write your findings to the research file below: sources, facts, decisions and open questions, so later shifts can read it instead of redoing the reading. Do not edit product code, tests, or docs: files under .scratch/ are the whole change. Run its Verify gate, then end with a short summary."
				: "Make the code changes the ticket asks for by editing files in this repository, run its Verify gate, then end with a short summary. This is an implementation task, not a request for a plan.",
		"",
		`- Ticket: ${ticketPath}`,
		`- Spec: ${specPath}`,
		// A research ticket writes the tracker's research.md; every other shift reads it if needed.
		...(researching
			? [`- Write findings to: ${researchPath}${absolute ? " (the tracker's copy, by absolute path — never the copy of .scratch/ inside a worktree)" : ""}`]
			: existsSync(resolve(root ?? "", research))
				? [`- Research: ${researchPath} (read it if you need background)`]
				: []),
		// Focus: the files, ADRs and skills the runner picked for this ticket. A plan or research
		// shift's work is tracker files: it gets the pointers, not the line about its first edit.
		...(focus.length ? [...focus, ...(planning || researching ? [] : [approach ? FOCUS_CHECK_LINE : FOCUS_READ_LINE])] : []),
		// A worktree's .scratch/ is excluded from its commits and removed with it: new tickets
		// written there vanish. The tracker's own issues directory, by absolute path, keeps them.
		...(planning
			? [`- Write new tickets in: ${resolve(root ?? "", dirname(ticket.path))}/ (the tracker's issues directory, by absolute path — never the copy of .scratch/ inside a worktree)`]
			: []),
		// The groups a ticket's Skills line may name: an invented one sends the ticket to needs-info
		// at its first routing. One `+group` restricts the whole shift (planner `resolveSkills`).
		...(skillGroups.length
			? [
					...skillGroups,
					"- A `+group` limits a pi shift to the tier's groups plus that group (pi then drops every other skill it would find), so add one only when the ticket needs that group.",
				]
			: []),
		...(absolute
			? [
					"- You are in this ticket's own git worktree. Read and update the ticket at the path above, never the copy of .scratch/ inside the worktree.",
				]
			: []),
		`- This is attempt ${attempt}.${attempt > 1 ? " Earlier attempts failed; read the ticket's Comments before you start." : ""}`,
		...(reopenedByReview
			? [
					'- The last review of this work ended in reopen: its findings are under "### Review" in the ticket\'s Comments — read them and address every one of them.',
			]
			: []),
		// Advice: a second model's notes on the last failed attempt, kept until a shift works with them.
		...(advice ? [adviceLine(advice)] : []),
		// A dual-shift candidate: another model works the same ticket at the same time, so the
		// ticket file is the runner's alone — two agents writing it would clobber each other.
		...(dual
			? [
					`- Dual shift: you are candidate ${dual} of two; another model works this same ticket in parallel in its own worktree, and the runner merges the two solutions. Do not edit the ticket file (no checkboxes, no notes): the runner records both shifts.`,
				]
			: []),
	];
	if (ticket.verify.length) lines.push(`- Verify gate: ${ticket.verify.map((c) => `\`${c}\``).join(" · ")}`);
	// Frozen paths: what the gate measures stays as it was — a branch that changed one never resolves.
	if (frozen.length)
		lines.push(
			`- Frozen paths: ${frozen.map((g) => `\`${g}\``).join(" · ")} — do not change files matching them; the runner fails an attempt whose branch changed one, even with the gate passing. Restore any you changed.`,
		);
	return lines.join("\n");
}

/** The user prompt that starts a dual-shift merge shift (ADR-0007): pointers to both candidates'
 * branches, not copies of their diffs. The worktree starts from `base` (the better-verified
 * candidate's branch); `target` is the branch the ticket lands into. */
export function buildMergePrompt(ticket, { root, target, base, candidates }) {
	const spec = ticket.specPath ?? join(dirname(dirname(ticket.path)), "spec.md");
	const into = target ?? "the target branch";
	const lines = [
		`Merge two solutions of Shiftwork ticket ${ticket.feature}/${ticket.number}: ${ticket.title ?? ""}`.trim(),
		"",
		"Two models worked this ticket in parallel, each on its own branch, and both passed its Verify gate. Combine the best of both into one solution in this worktree: read both diffs, keep what each does better, drop what duplicates or conflicts, then run the Verify gate and end with a short summary of what you took from each candidate. Do not edit the ticket's Status line.",
		"",
		`- Ticket: ${resolve(root ?? "", ticket.path)}`,
		`- Spec: ${resolve(root ?? "", spec)}`,
		...candidates.flatMap((c) => [
			`- Candidate ${c.label} (${c.model}): branch \`${c.branch}\` — \`git diff ${into}...${c.branch}\`; ${c.verify}`,
			...(c.stat ? c.stat.split("\n").map((line) => `    ${line}`) : []),
		]),
		`- This worktree starts from candidate ${base}'s branch: its work is already here. Read and update the ticket at the path above, never the copy of .scratch/ inside the worktree.`,
	];
	if (ticket.verify.length) lines.push(`- Verify gate: ${ticket.verify.map((c) => `\`${c}\``).join(" · ")}`);
	return lines.join("\n");
}
