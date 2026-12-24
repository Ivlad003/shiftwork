import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	advisorArm,
	buildFocus,
	chosenTicket,
	detectTracker,
	failureReason,
	focusArm,
	focusSummary,
	frontier,
	loadConfig,
	openCooldowns,
	openRepoTracker,
	planShift,
	readAdrs,
	reviewWhen,
	shiftworkPath,
	shouldDual,
	shouldReview,
	skillCatalog,
	validateConfig,
} from "./core/index.js";
import { worktreesOn } from "./git.js";
import { createJevClassifier } from "./jev.js";
import { emptyFrontierLines, needsManualCheck, NO_VERIFY_HINT } from "./queue-summary.js";

/**
 * Plan each frontier ticket, classifying untyped ones, and print the route. Spends nothing besides
 * classify, and writes nothing.
 *
 * `root`, the tickets the tracker listed (`listed`, for a ticket's blockers) and the `tracker`
 * (for `ticketHead`) are what the focus column reads; without `root` it reads the current
 * directory. `worktrees` says whether tickets run in worktrees, which the advisor column needs
 * (default: unless the config sets `worktree.enabled: false`; `collectDryRunLines` asks git).
 *
 * With nothing to plan it says why the frontier is empty and what would fill it
 * (`emptyFrontierLines`: from `listed`, the live `claims`, the tracker's `kind` and the
 * `--feature` filter). A ticket with no verify gate gets `verify=manual`, explained once under
 * the listing. `detail: true` (one chosen ticket, `--ticket`) adds the gate's commands under the
 * route.
 */
export async function dryRunFrontier({ root, tickets, listed = [], tracker, config, cooldowns = [], classifyTicket, log = console.log, worktrees, claims = [], kind, feature, detail = false }) {
	if (!tickets.length) {
		log("Nothing to do: the frontier is empty.");
		for (const line of emptyFrontierLines({ tickets: listed, frontier: [], claims }, { feature, tracker: kind })) log(line);
	}
	// The skill catalog and the ADRs, read once for every ticket's focus column.
	const shared = {};
	const manual = tickets.filter(needsManualCheck);
	for (const ticket of tickets) {
		const classification = await classifyUntyped(ticket, config, classifyTicket);
		// One ticket the planner refuses (an unknown skill group, a model outside the config) is one
		// line saying why — the run would turn it to needs-info — and never the end of the listing.
		let route;
		try {
			route = planShift({ ticket, config, classification, cooldowns });
		} catch (error) {
			log(`${ticket.feature}/${ticket.number}  no route: ${String(error?.message ?? error).split("\n")[0]}  ${ticket.title ?? ""}`.trimEnd());
			continue;
		}
		// A waiting route prints no columns: its focus is read when it routes.
		const focus = route.wait ? undefined : await focusColumn(config, ticket, { root, listed, tracker, classification, shared });
		log(formatDryRunLine(ticket, route, { review: reviewColumn(config, ticket, route), dual: dualColumn(config, ticket, route), focus, advisor: advisorColumn(config, ticket, route, { worktrees }), verify: needsManualCheck(ticket) ? "manual" : undefined }));
		if (detail && !needsManualCheck(ticket)) log(`  verify: ${ticket.verify.join(" · ")}`);
	}
	// Said before a shift is paid for: without a gate the runner cannot resolve the ticket itself.
	if (manual.length) log(`verify=manual (${manual.map((t) => `${t.feature}/${t.number}`).join(", ")}): no Verify commands, so ${NO_VERIFY_HINT}`);
}

/** The review column of a dry-run line: the review tier and where it runs, "no",
 * or nothing when reviews are off. */
export function reviewColumn(config, ticket, route) {
	const review = config.review;
	if (!review?.enabled) return undefined;
	if (!shouldReview(config, { ...ticket, type: route.type })) return "no";
	return `${review.tier ?? "-"} (${reviewWhen(config) === "after-land" ? "after land" : "before land"})`;
}

/** The dual column of a dry-run line (ADR-0007): the two candidates and where they merge, or
 * nothing when the ticket runs single. Worktrees and a second model are checked at run time. */
export function dualColumn(config, ticket, route) {
	if (!shouldDual(config, { ...ticket, type: ticket.type ?? route.type })) return undefined;
	const dual = config.dual ?? {};
	const merge = `merge ${dual.mergeTier ?? "review tier"}`;
	if (dual.models?.length === 2) return `${dual.models[0]} + ${dual.models[1]} → ${merge}`;
	if (dual.tiers?.length === 2) return `tiers ${dual.tiers[0]} + ${dual.tiers[1]} → ${merge}`;
	return `usual route + next provider → ${merge}`;
}

/**
 * The advisor column of a dry-run line (design §4.10): the advisor's tier and the advice points
 * that call it, `premium after verifyFailed,stallTurns`, with the arm after it when that is not
 * the config's plain `on` (`· shadow`, `· control`, `· on (ticket)`, `· shadow (ticket)`); `no`
 * for a ticket the advisor leaves out (a plan or research ticket, the `types` / `features`
 * filters, `**Advisor:** off`); nothing when the advisor is off for the run (absent, `enabled:
 * false`, no tier, `--no-advisor`, an empty `on`), as the start line says, and nothing without
 * worktrees (`worktrees: false`: `--no-worktree`, `worktree.enabled: false`, or unset outside a
 * git repo), which the advisor's undo needs (`advisor off: needs worktrees` at start). An ignored ticket value adds
 * `· ticket value "<v>" ignored`. The arm is the one the run would take, by the route's type.
 *
 * @param {Record<string, any>} config
 * @param {{ feature?: string, number?: string, type?: string, advisor?: string }} ticket
 * @param {{ type?: string }} route
 * @param {{ worktrees?: boolean }} [options] default: unless the config sets `worktree.enabled: false`
 * @returns {string | undefined}
 */
export function advisorColumn(config, ticket, route, { worktrees } = {}) {
	const advisor = config.advisor;
	if (!advisor?.enabled || !advisor.on?.length) return undefined;
	if (!(worktrees ?? config.worktree?.enabled !== false)) return undefined;
	// The type the runner gives the arm at an advice point: the route's, else the ticket's own.
	const arm = advisorArm(config, ticket, route?.type ?? ticket.type ?? config.defaultType);
	const ignored = arm.ignored !== undefined ? ` · ticket value "${arm.ignored}" ignored` : "";
	if (arm.arm === "off") return `no${ignored}`;
	const points = `${advisor.tier ?? "-"} after ${advisor.on.join(",")}`;
	return `${arm.label === "on" ? points : `${points} · ${arm.label}`}${ignored}`;
}

/**
 * The focus column of a dry-run line (design §3.11): what focus would pick for the ticket, by the
 * same builder the runner uses, as the `- Focus:` report line says it without the focus file's
 * path: `<arm> · <n> pointers · skills <groups|none>`, or `<arm> · nothing found`; `off (<why>)`
 * for a ticket the block's filters or its `**Focus:** off` leave out; `failed (<reason>)` when it
 * cannot be read, its reason as the runner's report line gives it (core's `failureReason`), and the other
 * tickets' lines print as usual; nothing when focus is off in the config (absent, `enabled:
 * false` or `--no-focus`). An ignored ticket value adds `· ticket value "<v>" ignored`.
 *
 * It writes nothing, and it has no symbol pointers: a dry run has no workspace to search with, so
 * the run's count can be higher. `shared` keeps the skill catalog and the ADRs between tickets.
 *
 * @param {Record<string, any>} config
 * @param {Record<string, any>} ticket
 * @param {{ root?: string, listed?: Record<string, any>[], tracker?: { ticketHead?: (t: object) => Promise<string> }, classification?: { type?: string } | null, shared?: { catalog?: Promise<object>, adrs?: Promise<object[]> } }} [options]
 * @returns {Promise<string | undefined>}
 */
export async function focusColumn(config, ticket, { root = process.cwd(), listed = [], tracker, classification, shared = {} } = {}) {
	// The type the runner gives the arm: the ticket's own, else Jev's, else the default.
	const arm = focusArm(config, ticket, ticket.type ?? classification?.type ?? config.defaultType);
	if (arm.arm === "off" && arm.source === "config") return undefined;
	const ignored = arm.ignored !== undefined ? ` · ticket value "${arm.ignored}" ignored` : "";
	if (arm.arm === "off") return `${arm.label}${ignored}`;
	try {
		// The whole file is fine as a head: focus reads only the text above `## Comments`.
		const head = typeof tracker?.ticketHead === "function" ? await tracker.ticketHead(ticket) : await readFile(ticket.path, "utf8");
		const blockers = ticket.blockedBy?.length ? listed.filter((t) => t.feature === ticket.feature && ticket.blockedBy.includes(t.number)) : [];
		// One after the other: a second read never fails unawaited behind a first that threw.
		shared.catalog ??= skillCatalog(config, root);
		const catalog = await shared.catalog;
		shared.adrs ??= readAdrs(root);
		const adrs = await shared.adrs;
		return `${focusSummary(buildFocus({ head, root, catalog, adrs, blockers, config, ticket }), arm.label)}${ignored}`;
	} catch (error) {
		return `failed (${failureReason(error, root)})${ignored}`;
	}
}

export async function classifyUntyped(ticket, config, classifyTicket) {
	if (ticket.type || !classifyTicket || config.jev?.enabled === false) return undefined;
	try {
		return (await classifyTicket(ticket)) ?? null;
	} catch {
		return null;
	}
}

/** The optional columns of a dry-run line, in the order they print. */
const COLUMNS = ["review", "dual", "focus", "advisor", "verify"];

/**
 * One dry-run line: the ticket's route, then its `review=`, `dual=`, `focus=`, `advisor=` and
 * `verify=` columns, each left out when undefined, then its title. A waiting route prints when it
 * frees up.
 *
 * `columns` is `{ review, dual, focus, advisor, verify }` (`verify` is `manual` for a ticket with
 * no verify gate, else left out). A string or undefined in its place keeps the older form: the
 * review column third and the dual column fourth.
 *
 * @param {{ feature: string, number: string, type?: string, title?: string }} ticket
 * @param {Record<string, any>} route
 * @param {{ review?: string, dual?: string, focus?: string, advisor?: string, verify?: string } | string} [columns]
 * @param {string} [dual] the dual column, in the older form only
 * @returns {string}
 */
export function formatDryRunLine(ticket, route, columns, dual) {
	if (route.wait) {
		return `${ticket.feature}/${ticket.number}  wait until ${new Date(route.wait).toISOString()}  ${ticket.title ?? ""}`;
	}
	const values = columns !== null && typeof columns === "object" ? columns : { review: columns, dual };
	const source = ticket.type ? "" : route.typeSource === "jev" ? " (jev)" : " (default)";
	const parts = COLUMNS.filter((name) => values[name] !== undefined).map((name) => `  ${name}=${values[name]}`);
	return `${ticket.feature}/${ticket.number}  type=${route.type}${source}  tier=${route.tier ?? "-"}  model=${route.ref ?? route.model}  thinking=${route.thinking}  budget=${formatBudget(route.budget)}${parts.join("")}  ${ticket.title ?? ""}`;
}

const BUDGET_PARTS = [
	["maxCostUsd", (v) => `$${v}`],
	["maxTokens", (v) => `${v} tok`],
	["maxTurns", (v) => `${v} turns`],
	["maxWallMin", (v) => `${v} min`],
	["maxContextPct", (v) => `${v}% ctx`],
	["stallTurns", (v) => `${v} stall`],
];

/**
 * The dry-run of `shiftwork run` as an array of lines: what each frontier ticket would
 * route to. Used by the CLI (`run --dry-run`) and the TUI's `d` key. Pass a ready
 * `config` to skip loading `.shiftwork/shiftwork.json`; `agentDir` keeps the jev classifier
 * away from the user's real pi agent dir in tests; `worktrees: false` (no worktrees for the run:
 * `--no-worktree`, `worktree.enabled: false`, or unset outside a git repo) leaves out the advisor
 * column. Without `worktrees` it is decided as the run decides it (`worktreesOn`), no flags given.
 *
 * `ticket` (`--ticket <feature>/<NN>`) plans that one ticket, checked as the run checks it
 * (core's `chosenTicket`): one that is not on the frontier rejects with the run's own reason,
 * so the plan never shows work the run would refuse.
 */
export async function collectDryRunLines(root, { feature, ticket, config, agentDir, worktrees } = {}) {
	agentDir ??= process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	config ??= validateConfig({
		...(await loadConfig(root, agentDir)),
		workerPrompt: readOptional(shiftworkPath(root, "shiftwork-worker.md")),
	});
	worktrees ??= await worktreesOn(root, config);
	const tracker = await openRepoTracker(root, config);
	const chosen = ticket ? await chosenTicket(tracker, ticket) : null;
	// Every ticket the tracker lists: a ticket's blockers for its focus column, and what an empty plan explains.
	const listed = await tracker.list();
	const tickets = chosen ? [chosen] : (await tracker.frontier()).filter((t) => !feature || t.feature === feature);
	const cooldowns = await openCooldowns(root).active();
	const lines = chosen ? [] : pausedFeatures(listed.filter((t) => !feature || t.feature === feature)).map((f) => `${f}: paused, skipped`);
	await dryRunFrontier({
		root,
		tickets,
		listed,
		tracker,
		config,
		cooldowns,
		classifyTicket: createJevClassifier({ config, agentDir }),
		log: (line) => lines.push(line),
		worktrees,
		// Only an empty plan reads these: who holds a ticket, and which tracker's words to use.
		claims: tickets.length ? [] : await tracker.activeClaims(),
		kind: tickets.length ? undefined : await detectTracker(root, config),
		feature,
		detail: Boolean(chosen),
	});
	return lines;
}

/** Paused features with a ticket the frontier would offer were the feature not paused:
 * the source of the `<feature>: paused, skipped` dry-run line, once per feature. */
function pausedFeatures(tickets) {
	// The frontier without the pause marks: what would run were the features resumed.
	const ready = new Set(frontier(tickets.map(({ featurePaused: _paused, ...ticket }) => ticket)).map((t) => t.feature));
	return [...new Set(tickets.filter((t) => t.featurePaused && ready.has(t.feature)).map((t) => t.feature))].sort();
}

function readOptional(path) {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export function formatBudget(budget) {
	if (!budget) return "-";
	const parts = [];
	for (const [key, fmt] of BUDGET_PARTS) {
		if (budget[key] !== undefined && budget[key] !== null) parts.push(fmt(budget[key]));
	}
	return parts.length ? parts.join(" · ") : "-";
}
