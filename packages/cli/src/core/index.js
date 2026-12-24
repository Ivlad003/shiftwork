import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { splitComments } from "./tracker.js";

export const VERSION = "0.5.1";

/** Statuses a runner may pick up or treat as finished. */
export const READY = "ready-for-agent";
export const CLAIMED = "claimed";
export const RESOLVED = "resolved";

// A field's value stays on its own line: an empty `**Verify:**` is no field — neither the line
// below it nor its own closing `**` (the lookahead keeps that from being read as the value).
const FIELD = (name) => new RegExp(`^[ \\t]*(?:\\*\\*)?${name}:(?:\\*\\*)?(?!\\*\\*)[ \\t]*(\\S.*?)[ \\t]*$`, "im");

function field(text, name) {
	const match = text.match(FIELD(name));
	if (!match) return undefined;
	return match[1].replace(/<!--.*?-->/g, "").trim() || undefined;
}

// `**Focus:**` and `**Advisor:**` are read in their bold form only. `FIELD` makes the `**`
// optional, so a `focus: true` line in a YAML block of the head would read as a field, and these
// two lines turn on paid calls (design §3.9). The raw value is kept; the arm reads on|off|shadow.
const BOLD_FIELD = (name) => new RegExp(`^[ \\t]*\\*\\*${name}:\\*\\*[ \\t]*(\\S.*?)[ \\t]*$`, "im");

function boldField(text, name) {
	const match = text.match(BOLD_FIELD(name));
	if (!match) return undefined;
	return match[1].replace(/<!--.*?-->/g, "").trim() || undefined;
}

function list(value, separator = /[,·]/) {
	if (!value) return [];
	return value
		.split(separator)
		.map((item) => item.trim().replace(/^`|`$/g, ""))
		.filter(Boolean);
}

/**
 * Parse one ticket in the mattpocock-skills local tracker format, plus the
 * optional Shiftwork lines `Type`, `Model`, `Skills`, `Budget`, `Verify`, `Frozen` (and `Dual`,
 * `**Focus:**` and `**Advisor:**`, only when present; the last two in their bold form only).
 */
export function parseTicket(markdown, path = "") {
	// The ticket is what stands above `## Comments`. Comments hold shift reports, reviews and
	// replies from outside (a GitHub issue thread): none of them may set a field — a reply
	// with a `Verify:` line would otherwise become a command the gate runs.
	const head = splitComments(markdown).head;
	const heading = head.match(/^#\s+(\d+)\s*:\s*(.+)$/m);
	const fileNumber = basename(path).match(/^(\d+)-/)?.[1];
	const number = heading?.[1] ?? fileNumber;

	const focus = boldField(head, "Focus");
	const advisor = boldField(head, "Advisor");
	const blocked = field(head, "Blocked by");
	const blockedBy = !blocked || /^none\b/i.test(blocked) ? [] : (blocked.match(/\d+/g) ?? []).map(pad);

	const checkboxes = [...head.matchAll(/^\s*- \[( |x|X)\]\s+(.+)$/gm)].map((m) => ({
		done: m[1] !== " ",
		text: m[2].trim(),
	}));

	return {
		path,
		number: number ? pad(number) : undefined,
		title: heading?.[2]?.trim(),
		status: field(head, "Status")?.toLowerCase(),
		blockedBy,
		type: field(head, "Type"),
		model: field(head, "Model"),
		skills: list(field(head, "Skills"), /\s+/),
		budget: field(head, "Budget"),
		verify: commands(field(head, "Verify")),
		// `**Frozen:**` globs: paths this ticket's shifts may not change (its gate's anchor).
		frozen: globs(field(head, "Frozen")),
		checkboxes,
		lastRoute: lastRoute(markdown),
		// `**Dual:** yes|no`: this ticket's own opt-in to (or out of) dual shifts (ADR-0007).
		...(field(head, "Dual") ? { dual: field(head, "Dual") } : {}),
		// `**Focus:**` / `**Advisor:** on|off|shadow`: the ticket's own arm, which only narrows an
		// enabled block or forces `on` inside it (design §3.1). Raw value; absent when the line is.
		...(focus ? { focus } : {}),
		...(advisor ? { advisor } : {}),
	};
}

/** Model of the latest runner shift report: `### Shift N — <backend> <model> (<thinking>)`. */
function lastRoute(markdown) {
	let model;
	for (const match of markdown.matchAll(/^### Shift \d+ — \S+ (\S+) \([^)]*\)$/gm)) {
		model = match[1];
	}
	return model;
}

/** Verify commands: the backtick-quoted spans; without backticks, split on "·". */
function commands(value) {
	if (!value) return [];
	const quoted = [...value.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
	return quoted.length ? quoted : list(value, /·/);
}

/** Frozen globs: the backtick-quoted spans; without backticks, split on "·" or ",". */
function globs(value) {
	if (!value) return [];
	const quoted = [...value.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
	return quoted.length ? quoted : list(value, /[·,]/);
}

function pad(number) {
	return String(Number(number)).padStart(2, "0");
}

/** Tickets that are ready for an agent and whose blockers are all resolved, lowest number first. */
export function frontier(tickets) {
	// Blockers are ticket numbers within the same feature.
	const key = (feature, number) => `${feature ?? ""}/${number}`;
	const status = new Map(tickets.map((t) => [key(t.feature, t.number), t.status]));
	return tickets
		.filter(
			(t) =>
				// A paused feature's spec (`**Status:** paused`) keeps all of its tickets off the frontier.
				!t.featurePaused && t.status === READY && t.blockedBy.every((n) => status.get(key(t.feature, n)) === RESOLVED),
		)
		.sort((a, b) => Number(a.number) - Number(b.number) || String(a.feature).localeCompare(String(b.feature)));
}

/**
 * Order the frontier feature by feature: the feature of the ticket last worked
 * (`current`) first, then started features (a `resolved` or `claimed` ticket)
 * before not started ones, then feature name, then ticket number. Pure.
 */
export function orderFrontier(frontier, tickets, { current = null } = {}) {
	const started = new Set(tickets.filter((t) => t.status === CLAIMED || t.status === RESOLVED).map((t) => t.feature));
	return [...frontier].sort(
		(a, b) =>
			Number(b.feature === current) - Number(a.feature === current) ||
			Number(started.has(b.feature)) - Number(started.has(a.feature)) ||
			String(a.feature).localeCompare(String(b.feature)) ||
			Number(a.number) - Number(b.number),
	);
}

/** Read every `.scratch/<feature>/issues/*.md` under `root`. */
export async function loadTickets(root = process.cwd()) {
	const scratch = join(root, ".scratch");
	let features;
	try {
		features = await readdir(scratch, { withFileTypes: true });
	} catch {
		return [];
	}
	const tickets = [];
	for (const feature of features.filter((f) => f.isDirectory())) {
		// The feature's spec Status is read once per load: `paused` marks every ticket of it.
		const paused = await isSpecPaused(join(scratch, feature.name, "spec.md"));
		const issuesDir = join(scratch, feature.name, "issues");
		let files;
		try {
			files = await readdir(issuesDir);
		} catch {
			continue;
		}
		for (const file of files.filter((f) => f.endsWith(".md")).sort()) {
			const path = join(issuesDir, file);
			tickets.push({ feature: feature.name, ...(paused ? { featurePaused: true } : {}), ...parseTicket(await readFile(path, "utf8"), path) });
		}
	}
	return tickets;
}

/** Whether a feature spec's `**Status:**` line is `paused`; a missing spec never pauses. */
async function isSpecPaused(specPath) {
	try {
		return field(await readFile(specPath, "utf8"), "Status")?.toLowerCase() === "paused";
	} catch {
		return false;
	}
}
export { applyStatusLine, compareTicketNumbers, formatTicketsTable, openTracker, setSpecStatus } from "./tracker.js";
export { detectTracker, openOpenSpecTracker, openRepoTracker, parseTasks } from "./openspec.js";
export { openCooldowns } from "./cooldowns.js";
export { isAlive, lockPath, withLock } from "./lock.js";
export { isShiftworkFile, LEGACY_DIR, LEGACY_HINT, legacyFiles, SHIFTWORK_DIR, shiftworkPath, stateDir } from "./paths.js";
export { noRunState, openRunState, workerLabel } from "./run-state.js";
export {
	ADVISOR_PROMPT,
	ADVISOR_WRAP_UP_PROMPT,
	buildAdvisorPrompt,
	buildFocusCallPrompt,
	buildMergePrompt,
	buildReviewPrompt,
	buildShiftPrompt,
	FOCUS_CALL_PROMPT,
	FOCUS_WRAP_UP_PROMPT,
	REVIEWER_PROMPT,
	WORKER_PROMPT,
} from "./prompt.js";
export { chosenTicket, decideNext, reviewWhen, runFrontier, shouldDual, shouldReview, ticketSection } from "./runner.js";
export {
	GITHUB_LABEL_DEFAULTS,
	GITHUB_LABELS_IN_REQUIRED,
	LIMIT_NAMES,
	loadConfig,
	loadTrackerConfig,
	normalizeUnlimited,
	THINKING_LEVELS,
	validateConfig,
} from "./config.js";
export {
	BACKENDS,
	chooseHandoffMode,
	cooldownKey,
	liftedFor,
	parseModelRef,
	planShift,
	resolveTicketBudget,
	skillsForModel,
	TIER_ORDER,
} from "./planner.js";
export { applyProfileContext, createMeter } from "./meter.js";
export { classifyError, cooldownMs, DEFAULT_COOLDOWN_MS } from "./classify.js";
export { parseSkillFrontmatter, skillCatalog, skillName } from "./skills.js";
export { applyContextGate, contextGateLines, contextGateRequest, contextGateSources, formatContextGate } from "./context-gate.js";
export {
	armOf,
	buildFocus,
	focusArm,
	focusInputs,
	focusLines,
	focusSummary,
	formatFocusFile,
	inSample,
	matchSkills,
	mergeFocus,
	namedPaths,
	normalizeHead,
	parseFocusCall,
	rankDocs,
	readAdrs,
	readFocusCache,
	symbolWords,
	ticketTerms,
	validateFocusCall,
} from "./focus.js";
export { adviceCalls, adviceTrigger, advisorArm, earlierAdvice, filterAdvice, formatAdviceBlock, parseAdvice, quarantined, sideCallBudget } from "./advice.js";
export { failureReason } from "./redact.js";
