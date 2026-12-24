export declare const VERSION: string;
export declare const READY: "ready-for-agent";
export declare const CLAIMED: "claimed";
export declare const RESOLVED: "resolved";

export interface Ticket {
	path: string;
	/** Spec of the feature, when it isn't the sibling spec.md of the mattpocock tracker (OpenSpec: proposal.md). */
	specPath?: string;
	feature?: string;
	number?: string;
	title?: string;
	status?: string;
	/** True when the feature's spec.md Status is `paused`: the ticket is kept off the frontier. */
	featurePaused?: boolean;
	blockedBy: string[];
	type?: string;
	model?: string;
	skills: string[];
	budget?: string;
	/** `**Dual:** yes|no`: the ticket's own opt-in to (or out of) dual shifts; absent when the line is. */
	dual?: string;
	/**
	 * `**Focus:** on|off|shadow`, read in its bold form only, the raw value kept: the ticket's own
	 * focus arm, which only narrows an enabled `focus` block or forces `on` inside it. Any other
	 * value is ignored by the arm. Absent when the line is.
	 */
	focus?: string;
	/** `**Advisor:** on|off|shadow`, as `focus` for the advisor. Absent when the line is. */
	advisor?: string;
	verify: string[];
	/** `**Frozen:**` globs: paths this ticket's shifts may not change; `[]` when the line is absent. */
	frozen: string[];
	checkboxes: { done: boolean; text: string }[];
	/** Model of the latest shift report, when one exists. */
	lastRoute?: string;
}

export interface TicketClassification {
	type: string;
	complexity?: string;
}

export interface Route {
	backend: string;
	type: string;
	typeSource?: "ticket" | "jev" | "default";
	tier?: string;
	/** Model id as the backend takes it, without the `claude:`/`codex:`/… prefix. */
	model: string;
	/** The model as written in the config or ticket, prefix included: `claude:sonnet`, `anthropic/claude-sonnet-4-5`. */
	ref: string;
	/** Provider part of the model reference (`anthropic` for `anthropic/claude-sonnet-4-5`); the cooldown key's provider. */
	provider: string;
	thinking: string;
	skills: {
		paths: string[];
		preload: string[];
		warnings: string[];
		restricted: boolean;
		/** The granted skill group names: the tier's groups, plus the ticket's `+` groups, minus its `-` groups. */
		groups: string[];
		/** The tier's `preload` groups that are granted (`preload` holds their file paths). */
		preloadGroups: string[];
	};
	budget: Budget;
	onExceed: Record<string, { to?: string; mode?: string }>;
	contextWindow?: number;
}

export declare function parseTicket(markdown: string, path?: string): Ticket;
export declare function frontier<T extends Ticket>(tickets: T[]): T[];
/**
 * The order the frontier is worked, feature by feature: the `current` feature
 * first, then started features (a `resolved` or `claimed` ticket) before not
 * started ones, then feature name, then ticket number. Pure.
 */
export declare function orderFrontier<T extends Ticket>(frontier: T[], tickets: T[], options?: { current?: string | null }): T[];
export declare function loadTickets(root?: string): Promise<(Ticket & { feature: string })[]>;
/** Every candidate model is cooling or its provider is full: re-plan at `wait`. */
export interface PlanWait {
	wait: Date;
}
/** No eligible model is left (e.g. every model excluded as stalled): `stop` says why. */
export interface PlanStop {
	stop: string;
}
export type Plan = Route | PlanWait | PlanStop;

export declare function planShift(options: {
	ticket: Ticket;
	config: Record<string, unknown>;
	history?: Record<string, unknown>;
	cooldowns?: Cooldown[];
	now?: Date | number;
	classification?: TicketClassification | null;
	/** Providers at their `concurrency` cap: skipped like cooling ones, without a cooldown. */
	fullProviders?: string[];
}): Plan;
/**
 * The key a provider limit cools: the model ref itself for free models (`…:free`), else its provider.
 */
export declare function cooldownKey(ref: string): string;
export declare const TIER_ORDER: readonly string[];
export declare function parseModelRef(ref: string): { backend: "pi" | "claude" | "codex" | "opencode" | "grok" | "cursor"; model: string; provider: string };
export declare function skillsForModel(
	model: string,
	config: Record<string, unknown>,
): { tier: string | undefined; skills: Route["skills"] };

/** One skill of the skill catalog: a `skillSources` entry, read from its SKILL.md frontmatter. */
export interface CatalogSkill {
	/** The `skillSources` name. */
	source: string;
	/** The frontmatter `name`, else the skill's directory name. */
	name: string;
	/** The frontmatter `description` on one line, at most 300 characters; "" when absent. */
	description: string;
	/** Absolute path of the skill file (a directory source means its SKILL.md); null for a source name `skillSources` lacks. */
	path: string | null;
	/** True when the file cannot be read or the source is unknown (with a warning): never pointed at. */
	missing: boolean;
}

/** The skill catalog: the configured skill groups in config order, each with its skills. */
export interface SkillCatalog {
	groups: { name: string; skills: CatalogSkill[] }[];
	warnings: string[];
}

/**
 * Read the skill catalog from the `SKILL.md` frontmatter of `skillSources`: groups in config
 * order, sources resolved against `root` (default: the cwd), a directory meaning its SKILL.md.
 */
export declare function skillCatalog(config: Record<string, unknown>, root?: string): Promise<SkillCatalog>;
/**
 * The top-level string fields of a SKILL.md frontmatter block: single-line, quoted and `>` / `|`
 * block values; `{}` without a frontmatter block.
 */
export declare function parseSkillFrontmatter(text: string): Record<string, string>;
/** The name a skill gives itself: its `SKILL.md` frontmatter `name`, else its directory's name. `target` is a skill file or directory. */
export declare function skillName(target: string): Promise<string>;

/** What the runner asks a context-gate render: the ticket as the task, the files the work is known to touch, and the facts only the runner knows. */
export interface ContextGateRequest {
	/** The ticket's title and head, without its field lines; at most 4000 characters. */
	task: string;
	/** Root-relative, at most 40: the branch's changed files, the paths the ticket names, the focus pointers that are code. */
	files: string[];
	/** `runner`, `type`, `tier`, `backend`, `provider`, `model`, `attempt`, `feature`, and `dual` for a dual-shift candidate. */
	facts: Record<string, string>;
}
/** A render's answer: the rules, and which parts they are made of. `error` with a text: the gate's own fallback, its whole rule set. */
export interface ContextGateResult {
	text: string;
	included?: string[];
	skipped?: { id: string; why?: string }[];
	error?: string;
}
/** The render function `runFrontier` is given as `contextGate` (the CLI's runs `contextGate.command`); it throws when it fails. */
export type ContextGateRender = (
	request: ContextGateRequest & { skill: string; cwd: string; command: string[]; timeoutMs: number },
) => Promise<ContextGateResult>;
/** One skill's render as a shift reports it. */
export interface ContextGateOutcome {
	source?: string;
	skill: string;
	ok: boolean;
	included?: string[];
	files?: number;
	chars?: number;
	error?: string;
}
/** The context-gate skills among a route's preloaded skills, in config order; none with the block off. */
export declare function contextGateSources(config: Record<string, unknown>, route: { skills?: { preload?: string[] } } | undefined): { source: string; path: string }[];
export declare function contextGateRequest(options: {
	ticket: { feature?: string; number?: string; title?: string };
	head?: string;
	root: string;
	route?: Record<string, unknown>;
	attempt?: number;
	changed?: string[];
	focus?: { pointers?: { kind: string; path: string }[] } | null;
	dual?: string;
}): ContextGateRequest;
/** A render's rules as a shift's preloaded text: what they were assembled from, the rules, and the command for files outside that list. */
export declare function formatContextGate(options: {
	skill: string;
	ticket: { feature?: string; number?: string };
	result: ContextGateResult;
	files: string[];
	command: string[];
	/** The runner's facts, repeated as `--set` in the command for other files. */
	facts?: Record<string, string>;
}): string;
/** The `- Context gate:` report line of a shift's renders; none when nothing was rendered. */
export declare function contextGateLines(outcomes: ContextGateOutcome[]): string[];
/**
 * A shift's route with its context-gate skills rendered for the ticket: each rendered file takes
 * its loader's place among the route's preloaded paths. Fails open per skill, and never throws.
 */
export declare function applyContextGate<R extends { skills?: { preload?: string[] } }>(options: {
	root: string;
	cwd?: string;
	ticket: { feature?: string; number?: string; title?: string };
	head?: string;
	config: Record<string, unknown>;
	route: R;
	attempt?: number;
	changed?: string[];
	focus?: { pointers?: { kind: string; path: string }[] } | null;
	dual?: string;
	render?: ContextGateRender;
	log?: (event: Record<string, unknown>) => void;
}): Promise<{ route: R; lines: string[] }>;

/** One skill group focus points a ticket at: from its `**Skills:**` line, matched by code, or picked by a focus call. */
export interface FocusSkill {
	group: string;
	by: "ticket" | "match" | "call";
	/** The ticket's terms the group's skills share, best first; `[]` for a Skills-line group. */
	matched: string[];
	/** The group's match score; 0 for a Skills-line group. */
	score: number;
	/** At most 3 of the group's readable skills: for a matched group the ones that matched, best first; a skill named in the head first. */
	skills: { name: string; path: string; matched: string[] }[];
}

/** One context pointer: a repo path for a shift to read, with a reason of a few words. */
export interface FocusPointer {
	/** `call`: a read of a focus call's (design §3.14), marked `(focus call)` in its file line. */
	kind: "named" | "symbol" | "blocker" | "adr" | "vocabulary" | "call";
	/** An absolute root path for a `.scratch/` path; relative to the root otherwise. */
	path: string;
	/** The reason; "" for `CONTEXT.md`. */
	why: string;
	/** The pointer as its focus-file line, at most 160 characters. */
	line: string;
}

/** A ticket's focus by code, with a focus call's record merged in when there is one ({@link mergeFocus}). */
export interface Focus {
	skills: FocusSkill[];
	pointers: FocusPointer[];
	/** Named paths left out: missing, outside the root or under `.git`. */
	dropped: number;
	/** The hash of what focus picks from: 8 hex characters. */
	inputs: string;
	/** A focus call's record, as the focus file stores it (design §3.14); absent for code focus alone. */
	approach?: FocusApproach;
}

/** A focus call's record in a focus file (design §3.14): `approach-by`, `approach-inputs`, `approach-skills` and the approach or why there is none. */
export interface FocusApproach {
	/** `<backend> <model> (<thinking>)` of the call. */
	by: string;
	/** The call's cache key: 8 hex characters of the sha1 of the focus `inputs` and the focus instructions. */
	inputs: string;
	/** The call's validated skill picks, possibly none. */
	skills: string[];
	/** The approach, one line of at most 600 characters; null when the call wrote nothing usable. */
	text: string | null;
	/**
	 * Why there is no approach: from `validateFocusCall`, `no markers`, `no approach marker`,
	 * `empty approach`, `begins with #` or `quarantined`; from the runner, `dropped: …`,
	 * `cut by the time limit` or `cut by its <kind> limit` (`maxTurns`, `maxTokens`, …);
	 * `nothing usable` when a record gives no reason ({@link mergeFocus}).
	 */
	none?: string;
}

/** A focus call's record as the runner keeps and stores it (design §3.14). */
export interface FocusCallRecord {
	by: string;
	inputs: string;
	/** The validated approach; null when there is none. */
	approach: string | null;
	/** Why there is no approach, when there is none. */
	none?: string;
	/** The validated reads: root-relative paths (`.scratch/` ones absolute), each reason at most 80 characters. */
	reads: { path: string; why: string }[];
	/** The validated skill picks: catalog groups, at most 2. */
	skills: string[];
}

/** One ADR as focus reads it: its root-relative path, `#` title and first 600 characters. */
export interface FocusAdr {
	path: string;
	title?: string;
	text?: string;
}

/** A ticket's head without its `Status:` line and with every checkbox unticked: what `inputs` hashes. */
export declare function normalizeHead(head: string): string;
/** The distinct lowercase terms of a text (3+ characters, case styles split, stopwords dropped), in order. */
export declare function ticketTerms(text: string): string[];
/**
 * The skill groups a ticket's terms point at, best first, at most `max` (default 2): the ticket's
 * `**Skills:**` groups when `ticketSkills` is not empty, else matched by IDF overlap.
 */
export declare function matchSkills(
	terms: string[],
	catalog: Pick<SkillCatalog, "groups"> | undefined,
	options?: { max?: number; ticketSkills?: string[]; head?: string },
): FocusSkill[];
/** The existing files inside `root` (not under `.git`) a head names, root-relative, and how many path words were dropped. */
export declare function namedPaths(head: string, root: string): { paths: string[]; dropped: number };
/** The ADRs that share 2 or more distinct terms with the ticket, best first. */
export declare function rankDocs(terms: string[], adrs: FocusAdr[]): { path: string; title: string; matched: string[]; score: number }[];
/** Every `docs/adr/*.md` under `root` but a README, by file name: path, title and first 600 characters. */
export declare function readAdrs(root: string): Promise<{ path: string; title: string; text: string }[]>;
/** The focus `inputs` hash: normalized head, catalog fingerprint, ADR file names and the focus block's matching fields. */
export declare function focusInputs(options: {
	head: string;
	catalog?: Pick<SkillCatalog, "groups">;
	adrs?: FocusAdr[];
	config?: Record<string, unknown>;
}): string;
/** A ticket's focus by code: skill groups, context pointers (at most `focus.maxPointers`), `dropped` and `inputs`. */
export declare function buildFocus(options: {
	head: string;
	root: string;
	catalog?: Pick<SkillCatalog, "groups">;
	adrs?: FocusAdr[];
	/**
	 * The ticket's blockers; only resolved ones are pointed at. Each `path` is the tracker's:
	 * absolute, or relative to the process cwd (as a relative `root` makes it), not to `root`.
	 */
	blockers?: { path: string; status?: string }[];
	/** Files `workspace.grepFiles` found (relative to `root`), with the identifiers they were found by when known. */
	symbolFiles?: (string | { path: string; words?: string[] })[];
	config?: Record<string, unknown>;
	/**
	 * The ticket: its own file, spec and research.md are never pointed at. Its paths are the
	 * tracker's: absolute, or relative to the process cwd, not to `root`. `skills` is its
	 * `**Skills:**` line as the tracker parsed it (`[]` for an OpenSpec item); the line is read
	 * from `head` only when it is absent.
	 */
	ticket?: { path: string; specPath?: string; skills?: string[] };
}): Focus;
/**
 * The focus as prompt lines for one shift (at most `maxChars`, default 1200): a restricted route
 * keeps only the groups it grants; preloaded groups are marked; `.scratch/` pointers are absolute.
 */
export declare function focusLines(
	focus: Pick<Focus, "skills" | "pointers">,
	route: { skills?: Partial<Route["skills"]> } | undefined,
	options: { root: string; maxChars?: number },
): string[];
/**
 * The identifiers a head names in backticks (Comments left out), at most 5, each once, in order:
 * code-like ones only (an inner capital, or a `_` or `$` inside), for `workspace.grepFiles`.
 */
export declare function symbolWords(head: string): string[];
/** What a focus found after the arm's label: `<label> · <n> pointers · skills <groups|none>`, or `<label> · nothing found`. */
export declare function focusSummary(focus: Pick<Focus, "skills" | "pointers">, label: string): string;
/**
 * The focus file's text: frontmatter, heading and one line per skill and pointer, at most
 * `maxBytes` UTF-8 bytes (default 2048; 3072 with an approach): past it, whole lines go from the
 * end of the pointers, then of the skills. The frontmatter and heading always stay.
 */
export declare function formatFocusFile(
	focus: Focus,
	options?: { ticket?: { feature?: string; number?: string; title?: string }; arm?: string; maxBytes?: number },
): string;
/**
 * The markers in a focus call's whole text (design §3.14), in order, code blocks and backtick spans
 * left out: each approach's text, each read's path and reason, each skill group; `markers` counts them.
 */
export declare function parseFocusCall(text: string): { approaches: string[]; reads: { path: string; why: string }[]; skills: string[]; markers: number };
/**
 * A focus call's markers validated (design §3.14): the first approach only, flattened and cut to 600
 * characters, dropped when it begins with `#` or fails `quarantined(text, { approach: true })`;
 * reads by {@link namedPaths}' rules, at most 6, each reason flattened, made `named by the focus
 * call` when it begins with `#` or fails the full quarantine, cut to 80 characters; catalog groups only.
 */
export declare function validateFocusCall(
	parsed: { approaches?: string[]; reads?: { path: string; why?: string }[]; skills?: string[] } | null | undefined,
	options: { root: string; catalog?: Pick<SkillCatalog, "groups"> },
): { approach: string | null; quarantined: boolean; why?: string; reads: { path: string; why: string }[]; skills: string[] };
/**
 * The code focus with a focus call's record merged in (design §3.14): the call's reads first, then
 * the code pointers not already named, up to `focus.maxPointers`; skills from the ticket's Skills
 * line, else none with `skills: "off"`, else the call's picks, else the code focus's; the record as
 * `approach`. No `call` gives the code focus as it is.
 */
export declare function mergeFocus(
	codeFocus: Focus,
	call: FocusCallRecord | null | undefined,
	options: {
		root: string;
		config?: Record<string, unknown>;
		catalog?: Pick<SkillCatalog, "groups">;
		/** The ticket's `**Skills:**` adjustments; else `ticket.skills`; read from `head` when both are absent. */
		ticketSkills?: string[];
		head?: string;
		ticket?: { path: string; specPath?: string; skills?: string[] };
	},
): Focus;
/**
 * A focus call's record as a focus file stores it, validated again (each skill pick against the
 * current catalog); null when the file holds none.
 */
export declare function readFocusCache(text: string | null | undefined, options: { root: string; catalog?: Pick<SkillCatalog, "groups"> }): FocusCallRecord | null;
/** Whether `key` is in a stable FNV-1a sample of `fraction` of all keys: 0 never, 1 (the default) always. */
export declare function inSample(key: string, fraction?: number): boolean;

/** A ticket's arm for focus or the advisor (design §3.1). */
export interface Arm {
	arm: "off" | "on" | "shadow" | "control";
	/** Who decided: the block (absent, off, shadow or on), the ticket's line, a filter, or the sample. */
	source: "config" | "ticket" | "filter" | "sample";
	/** The arm as a report line writes it: `on`, `on (ticket)`, `off (type docs)`, `control`, … */
	label: string;
	/** Why a filter left the ticket out: `type docs`, `feature f`. */
	reason?: string;
	/** A ticket-line value other than on, off and shadow, ignored as if the line were absent. */
	ignored?: string;
}

/**
 * The one precedence rule for focus and the advisor: no block or `enabled` not true is `off`
 * whatever the ticket says; then the ticket's `off`, the filter, the ticket's `on` (over `sample`
 * and `shadow`) and `shadow`; then outside the sample `control`, `block.shadow` `shadow`, else `on`.
 */
export declare function armOf(options: { block?: unknown; own?: string; filtered?: string | null | false; sampleKey?: string }): Arm;
/**
 * A ticket's focus arm: {@link armOf} over `config.focus`, the ticket's `**Focus:**` line, the
 * `skipTypes` (default git, docs) and `features` filters, sampled by `focus:<feature>/<NN>`.
 * `type` is the effective type; the ticket's own, else `config.defaultType`, without it.
 */
export declare function focusArm(
	config: Record<string, unknown> | undefined,
	ticket: { feature?: string; number?: string; type?: string; focus?: string } | undefined,
	type?: string,
): Arm;

/** The advice points an advisor may be called at (`advisor.on`). */
export type AdviceTrigger = "verifyFailed" | "stallTurns" | "budget";
/** An advice note's severity: `critical` (fails again unless changed), `concern` (likely wrong), `nit` (dropped). */
export type AdviceSeverity = "critical" | "concern" | "nit";
/** One advice note. */
export interface AdviceNote {
	severity: AdviceSeverity;
	note: string;
}
/** An advice note already in a ticket's text, under a runner-written `### Advice` heading. */
export interface EarlierAdviceNote {
	severity: "critical" | "concern";
	note: string;
	shift: number;
	when: "after" | "during";
	trigger: string;
}
/** How many notes the anti-nag filter dropped, by reason. */
export interface AdviceDropped {
	nit: number;
	repeat: number;
	contentFree: number;
	quarantined: number;
	/** Notes that begin with `#` once flattened. */
	heading: number;
	/** Notes past `maxNotes`. */
	extra: number;
	/** Notes the filter kept, dropped by the runner because the advisor edited the ticket; never set by `filterAdvice`. */
	edited?: number;
}
/** The advice markers in an advisor call's whole text, in order; quoted markers, unknown severities and empty notes are dropped. */
export declare function parseAdvice(text: string): AdviceNote[];
/**
 * The anti-nag filter (design §4.5): notes flattened to one line (those beginning with `#` dropped,
 * the rest cut to 300 characters), content-free and quarantined notes and nits dropped, repeats of
 * `earlier` notes dropped unless their severity is higher; at most `maxNotes` (3), critical first.
 */
export declare function filterAdvice(
	notes: { severity: string; note: string }[],
	earlier?: { severity: string; note: string }[],
	options?: { maxNotes?: number },
): { notes: AdviceNote[]; dropped: AdviceDropped };
/**
 * Whether a note holds text the runner never passes on: pipe-to-shell, "ignore previous
 * instructions", a `<shiftwork:` marker, an edit to `**Status:**` / `**Verify:**` / `**Frozen:**`
 * and, unless `approach`, `rm -rf`, `git push`, `npm publish` or an install, `curl` / `wget` or a URL.
 */
export declare function quarantined(text: string, options?: { approach?: boolean }): boolean;
/** The `- critical:` / `- concern:` notes under runner-written `### Advice` headings of calls that ran. */
export declare function earlierAdvice(text: string): EarlierAdviceNote[];
/** The advisor calls a ticket's text records: runner-written `### Advice — <backend> <model> (<thinking>) after shift N (<trigger>)` headings. */
export declare function adviceCalls(text: string): number;
/** The advice point of a handoff or limit kind: `verifyFailed`, `stallTurns`, `budget` for the other budget kinds, else null. */
export declare function adviceTrigger(kind: string | undefined | null): AdviceTrigger | null;
/**
 * A ticket's advisor arm: {@link armOf} over `config.advisor`, the ticket's `**Advisor:**` line, plan
 * and research tickets (always left out) and the `types` and `features` filters, sampled by
 * `advisor:<feature>/<NN>`.
 */
export declare function advisorArm(
	config: Record<string, unknown> | undefined,
	ticket: { feature?: string; number?: string; type?: string; advisor?: string } | undefined,
	type?: string,
): Arm;
/**
 * A side call's budget (an advisor call, a focus call) against the ticket budget (design §4.1): a
 * field the side call sets must leave room for the next shift, one it does not set gets half of
 * what remains; `lifted` fields are skipped.
 */
export declare function sideCallBudget(
	sideCall: Budget | Record<string, number | null | undefined> | undefined,
	ticketBudget: Budget | Record<string, number | null | undefined> | undefined,
	usage: Partial<Record<keyof Budget, number>> | undefined,
	lifted?: Iterable<string>,
): { ok: true; budget: Record<string, number | null> } | { ok: false; field: keyof Budget; used: number; limit: number; reason: string };
/** An `### Advice` block: the called form (with a route), the control form or the not-run form, which wins over control (design §4.4). */
export declare function formatAdviceBlock(options: {
	shift: number;
	trigger: string;
	arm: Arm | string;
	route?: { backend: string; model: string; thinking?: string };
	notes?: { severity: string; note: string }[];
	dropped?: Partial<AdviceDropped>;
	notRun?: string;
	ended?: "budget" | "stopped";
	/** The markers the call wrote, before the filter; by default the kept and dropped notes. */
	found?: number;
	warnings?: string[];
	discarded?: string[];
	extra?: string[];
	call?: { usage?: { input?: number; output?: number }; costUsd?: number; turns?: number; wallMin?: number };
}): string;

/**
 * An error's reason for a line the reconcile step posts to an issue (design §3.11): its first line
 * that is not blank, a path under `root` made repo-relative and one under the home directory
 * started with `~`, cut to `max` characters (200 by default); `unknown error` when nothing is left.
 * Never throws, even when the home directory cannot be read. `homedir` replaces `os.homedir`, for tests.
 */
export declare function failureReason(error: unknown, root: string, options?: { max?: number; homedir?: () => string }): string;

export type LimitKind = "rate" | "usage" | "quota" | "server";

export declare function classifyError(
	message: string,
	headers?: Record<string, string | number>,
	now?: Date | number,
): null | { kind: LimitKind; resetAt?: Date };

export declare function cooldownMs(config: Record<string, unknown> | undefined, kind: LimitKind): number;
export declare const DEFAULT_COOLDOWN_MS: Record<LimitKind, number>;
export declare function chooseHandoffMode(options: {
	mode?: "same-process" | "new-process" | "auto";
	kind: string;
	allowInPlace?: boolean;
	inPlaceHandoff?: boolean;
	contextTokens?: number;
	targetContextWindow?: number;
}): { mode: "same-process" | "new-process"; compact: boolean };
export interface Review {
	enabled: boolean;
	/** Tier the review shift runs on; the strongest configured tier by default. */
	tier?: string;
	/** Where the review shift runs: on the ticket's unlanded branch, before anything lands (the default), or after the ticket lands. `"resolve"` is `"after-land"`'s old name, still accepted. */
	when?: "before-land" | "after-land" | "resolve";
	/** Reopen verdicts a before-land review allows on one ticket before it goes to needs-info with the branch kept (default 2). */
	maxRounds?: number;
	/** Why reviews are off despite being on by default: no tier to review on. */
	reason?: string;
	/** Feature names that get reviews; every feature when omitted. */
	features?: string[];
	/** Ticket types (the effective type) that get reviews; every type when omitted. */
	types?: string[];
	/** The review shift's whole budget (`{ maxWallMin: 20, maxTurns: 60 }` by default): ticket, tier and model budgets never cap it, and no `unlimited` list lifts it — only `review.budget` itself does (a `null` field lifts that field's default). */
	budget?: Budget;
}

/** Whether a resolved ticket gets one review shift on the review tier. */
export declare function shouldReview(config: { review?: Review } & Record<string, unknown>, ticket: { feature?: string; type?: string }): boolean;
/** `dual`: two worker shifts on one ticket, on two models in two worktrees, then a merge shift (ADR-0007). */
export interface Dual {
	enabled: boolean;
	/** Ticket types (the routed type) that get dual shifts; every type when omitted. */
	types?: string[];
	/** Feature names that get dual shifts; every feature when omitted. */
	features?: string[];
	/** The two candidates' models, A then B. Without `models` or `tiers`, B is the ticket's next route on another provider. */
	models?: [string, string];
	/** The two candidates' tiers, A then B. */
	tiers?: [string, string];
	/** Tier of the merge shift; the review tier by default, else candidate A's tier. */
	mergeTier?: string;
	/** The merge shift's budget; the merge tier's budget when omitted. */
	budget?: Budget;
}

/** Whether a ticket gets dual shifts: its own `**Dual:** yes|no` line wins, else `dual.enabled` and its filters. */
export declare function shouldDual(config: { dual?: Dual } & Record<string, unknown>, ticket: { feature?: string; type?: string; dual?: string }): boolean;
/** Where the review shift runs: "before-land" (the default) or "after-land" ("resolve" reads as it). */
export declare function reviewWhen(config: { review?: Review } & Record<string, unknown>): "before-land" | "after-land";

export interface GitHubLabels {
	/** The label that hands an issue to Shiftwork; required in every `github` block. */
	in: string;
	/** Label set while a ticket of the issue is being worked. */
	working: string;
	/** Label set when Shiftwork needs information from a collaborator. */
	needsInfo: string;
	/** Label set when every ticket of the issue is resolved. */
	done: string;
}

/** The `github` block of `.shiftwork/shiftwork.json`: the dark-factory watcher's source repo and behavior. */
export interface GitHub {
	/** `owner/name`; the `origin` remote when omitted. */
	repo?: string;
	/** Extra logins whose issues are imported, on top of repo collaborators. */
	authors?: string[];
	labels?: GitHubLabels;
	/** Minutes between polls of the repo's issues. */
	pollMin: number;
	/** Close the GitHub issue when every ticket of it is resolved. */
	autoClose: boolean;
	/** Push main after a landing so commit links in comments resolve. */
	push: boolean;
	/** Tier the planning ticket runs on; any configured tier when omitted. */
	planTier?: string;
	/** Path to the `gh` binary (the operator's installed GitHub CLI); `gh` on PATH when omitted. */
	gh?: string;
}

export declare function resolveTicketBudget(ticket: Ticket, config: Record<string, unknown>): Budget;
/** The backend names a model reference can name, `pi` included: the keys of a `backends` config section. */
export declare const BACKENDS: readonly ["pi", "claude", "codex", "opencode", "grok", "cursor"];
/**
 * The `unlimited` lists that apply to a route: the union of the top-level, tier
 * (`tiers.<tier>`), model profile (`models.<ref>`) and backend (`backends.<backend>`)
 * lists, short names normalized to budget fields. A route with no model (a wait/stop
 * plan, or none given) gets only the top-level list. Works with raw, unvalidated configs.
 */
export declare function liftedFor(
	route: { ref?: string; model?: string; tier?: string } | undefined | null,
	config: Record<string, unknown>,
): Array<keyof Budget>;
/**
 * The validated `focus` block: the skill groups and context pointers the runner picks for each
 * ticket it takes. `focus: true` is every default with `enabled: true`; `false` with `enabled:
 * false`; absent stays absent (off).
 */
export interface FocusConfig {
	/** Off unless true; `--no-focus` sets `focus: false`. */
	enabled: boolean;
	/** Write the focus file, but put nothing in the prompt (default false). */
	shadow: boolean;
	/** The share of tickets, 0 to 1, outside the control arm, by a stable hash (default 1). */
	sample: number;
	/** Ticket types focus leaves out (default `["git", "docs"]`). */
	skipTypes: string[];
	/** Feature names focus is limited to; every feature when empty (the default). */
	features: string[];
	/** The most context pointers (default 6). */
	maxPointers: number;
	/** The most matched skill groups (default 2). */
	maxSkills: number;
	/** `match`: skills matched by code (the default); `off`: only the ticket's `**Skills:**` line. */
	skills: "match" | "off";
	/** The focus call (design §3.14): absent (off) unless given; `call: true` with no tiers becomes `false` with `reason`. */
	call?: boolean;
	/** The focus call's tier; filled with `enabled && call`: the first `TIER_ORDER` tier present when every tier is on it, else the first declared. */
	tier?: string;
	/** The focus call's budget, over `{ maxTurns: 12, maxWallMin: 5 }`, only with `enabled && call`; a `null` field lifts its default. */
	budget?: Budget;
	/** Why the focus call is off: `no tier for the focus call; set focus.tier`. Only `validateConfig` writes it. */
	reason?: string;
}

/**
 * The validated `advisor` block (design §4.9): a second model the runner asks at an advice point
 * for at most three advice notes. `advisor: true` is every default with `enabled: true`, the
 * strongest configured tier and the budget; `false` and `{ enabled: false }` carry no budget;
 * absent stays absent (off).
 */
export interface AdvisorConfig {
	/** Off unless true; `--no-advisor` sets `advisor: false`. With no tiers at all it stays false, with `reason`. */
	enabled: boolean;
	/** Make the calls, but show the notes to no shift (default false). */
	shadow: boolean;
	/** The share of tickets, 0 to 1, outside the control arm, by a stable hash of the ticket's id (default 1): every advice point of a ticket has its arm. */
	sample: number;
	/** The tier advisor calls run on; the strongest configured tier by default. */
	tier?: string;
	/** The advice points that make a call (default `["verifyFailed", "stallTurns"]`). */
	on: AdviceTrigger[];
	/** Advisor calls per ticket, across claims (default 3). */
	maxCalls: number;
	/** Advisor calls per frontier pass (default 20). */
	maxCallsPerRun: number;
	/** One call's budget while enabled (`{ maxTurns: 12, maxWallMin: 6 }` by default; a `null` field lifts that default). */
	budget?: Budget;
	/** Ticket types (the effective type) that get advice; every type but plan and research when empty (the default). */
	types: string[];
	/** Feature names that get advice; every feature when empty (the default). */
	features: string[];
	/** Why the advisor is off: no tier to advise on. */
	reason?: string;
}

/**
 * `contextGate`: the preloaded skills whose rules the runner assembles for each ticket by running
 * a command; absent stays absent (off).
 */
export interface ContextGateConfig {
	/** Off unless true. */
	enabled: boolean;
	/** The program and its first arguments, run in the shift's working tree without a shell (default `["node", "gate.mjs"]`). */
	command: string[];
	/** Skill source names (keys of `skillSources`) the runner renders where a tier preloads them. */
	skills: string[];
	/** Seconds one render may take (default 20). */
	timeoutSec: number;
	/** The longest text one render may add to a shift's preloaded context (default 20000). */
	maxChars: number;
}

/** The validated `.shiftwork/shiftwork.json`: the knobs typed where the runner reads them; the rest stays `Record<string, unknown>`. */
export interface ShiftworkConfig extends Record<string, unknown> {
	/** Rebase-and-reverify rounds a landing takes while a parallel landing keeps moving the target (default 5). */
	landRetries: number;
	/** Provider-limit shifts in a row one ticket may take before it goes to needs-info (default 10). */
	maxLimitRetries: number;
	/** Frozen-path globs for every ticket, added to each ticket's own `**Frozen:**` list (default []). */
	frozen: string[];
	/** Focus; absent when the config has no `focus` block. */
	focus?: FocusConfig;
	/** The advisor; absent when the config has no `advisor` block. */
	advisor?: AdvisorConfig;
	/** The context gate; absent when the config has no `contextGate` block. */
	contextGate?: ContextGateConfig;
	/** `.shiftwork/shiftwork-advisor.md`, which `shiftwork run` reads: appended to `ADVISOR_PROMPT` in every advisor call's system prompt, never a replacement, and in no other shift's. */
	advisorInstructions?: string;
	/** `.shiftwork/shiftwork-focus.md`, which `shiftwork run` reads: appended to `FOCUS_CALL_PROMPT` in every focus call's system prompt, never a replacement, and in no other shift's. Part of the focus call's cache key. */
	focusInstructions?: string;
}
export declare function loadConfig(root: string, userDir?: string): Promise<ShiftworkConfig>;
/**
 * The config for a command that only reads the tickets (status, the TUI, graph, pi's `/shift`):
 * the whole config when it loads, else only the fields that pick the tracker (`tracker`,
 * `openspec`) as the files give them. Never throws.
 */
export declare function loadTrackerConfig(root: string, userDir?: string): Promise<ShiftworkConfig | { tracker?: "scratch" | "openspec"; openspec?: Record<string, unknown> }>;
export declare function validateConfig(input: Record<string, unknown>): ShiftworkConfig;
export declare const THINKING_LEVELS: readonly string[];
/** Short budget-limit names (`tokens`, `cost`, `turns`, `time`, `context`, `stall`) → budget fields. */
export declare const LIMIT_NAMES: Readonly<Record<string, keyof Budget>>;
/** Default names of the labels Shiftwork itself sets on a GitHub issue. */
export declare const GITHUB_LABEL_DEFAULTS: Readonly<Record<"working" | "needsInfo" | "done", string>>;
/** The error for a `github` block without `labels.in`: required, never silently defaulted. */
export declare const GITHUB_LABELS_IN_REQUIRED: string;
/** Short budget-limit name, as `unlimited` lists take it. */
export type LimitName = "tokens" | "cost" | "turns" | "time" | "context" | "stall";
/**
 * `unlimited`: lift every budget limit (`true`) or only these. Accepted at the top level,
 * on a tier (`tiers.<name>.unlimited`), on a model profile (`models.<ref>.unlimited`) and
 * on a backend (`backends.<name>.unlimited`). Tier, model and backend lists lift every
 * limit for that route, the ticket budget included; the top-level list lifts them all.
 */
export type Unlimited = boolean | Array<LimitName | keyof Budget>;
/** `unlimited` (true or a list of limit names) → the budget fields it lifts. */
export declare function normalizeUnlimited(value: Unlimited | undefined, path?: string): Array<keyof Budget>;

export interface Budget {
  maxTokens?: number;
  maxCostUsd?: number;
  maxTurns?: number;
  maxWallMin?: number;
  maxContextPct?: number;
  stallTurns?: number;
}

export interface Limit {
  level: "soft" | "hard";
  kind: keyof Budget;
  reason: string;
  current: number;
  limit: number;
}

export declare function applyProfileContext(
  event: { type: string } & Record<string, unknown>,
  contextWindow?: number,
): { type: string } & Record<string, unknown>;

export declare function createMeter(
  budget: Budget,
  softLimitPct?: number,
  options?: { now?: () => number }
): {
  observe(event: { type: string } & Record<string, unknown>): Limit | null;
  snapshot(): {
    tokens: number;
    costUsd: number;
    turns: number;
    wallMin: number;
    contextPct: number;
    stallTurns: number;
    lastDiffStat: string | null;
    lastFailingOutput: string | null;
    softFired: Set<string>;
    hardFired: Set<string>;
  };
};

export interface Claim {
	ticket: Ticket;
	/** The claim file: `.scratch/.claims/<feature>--<NN>.lock` (OpenSpec: `openspec/.claims/`). */
	path: string;
	pid: number;
	token: string;
	at: string;
}

export interface Cooldown {
	/** The cooled key: a provider, or a free model's own ref (see `cooldownKey`). */
	provider: string;
	until: string;
	kind?: string;
	/** When the cooldown was written (ISO). */
	at?: string;
	/** True when the provider gave the end time; a guessed one may be probed early. */
	exact?: boolean;
	/** When a guessed cooldown was last probed (ISO). */
	probedAt?: string;
}

export declare function formatTicketsTable(tickets: Ticket[]): string;
/** Ticket numbers in order, part by part: `02` before `10`, an OpenSpec task's `1.2` before `1.10`. For `sort`. */
export declare function compareTicketNumbers(a: string | number | undefined, b: string | number | undefined): number;

export interface Tracker {
	list(): Promise<(Ticket & { feature: string })[]>;
	frontier(): Promise<(Ticket & { feature: string })[]>;
	claim(ticket: Ticket, options?: { pid?: number }): Promise<Claim | null>;
	release(claim: Claim): Promise<void>;
	activeClaims(): Promise<Claim[]>;
	setStatus(ticketOrClaim: Ticket | Claim, status: string): Promise<void>;
	appendComment(ticketOrClaim: Ticket | Claim, markdown: string): Promise<void>;
	/** Append a new ready ticket to a feature (follow-ups); optional for trackers that cannot. */
	createTicket?(
		feature: string,
		ticket: { title?: string; what?: string; type?: string; verify?: string[]; status?: string; checkboxes?: string[] },
	): Promise<Ticket & { feature: string; created?: boolean }>;
	/** Add a ticket number to the ticket's `**Blocked by:**` line (a research rollback); optional for trackers that cannot. */
	addBlocker?(ticketOrClaim: Ticket | Claim, number: string): Promise<void>;
	/**
	 * The ticket's own text, what focus and the advisor read: the head above `## Comments` (scratch);
	 * the item's `tasks.md` line with its indented sub-lines plus the first 1500 characters of
	 * `proposal.md` (OpenSpec), never the runner-owned `.shiftwork.md` section. Optional.
	 */
	ticketHead?(ticketOrClaim: Ticket | Claim): Promise<string>;
	/** Where the ticket's focus file goes: `.scratch/<feature>/focus/<NN>.md`; OpenSpec `openspec/changes/<change>/.shiftwork-focus/<N.M>.md`. Optional. */
	focusPath?(ticketOrClaim: Ticket | Claim): string;
	/** Write the ticket's focus file whole (atomically), creating its directory; resolves to its path. Optional. */
	writeFocus?(ticketOrClaim: Ticket | Claim, text: string): Promise<string>;
	/**
	 * The ticket's files as they are, for `restoreTicket`: the whole ticket file (scratch); the
	 * item's `.shiftwork.md` section and its `tasks.md` block, the box line and every line up to
	 * the next task line (OpenSpec). Opaque. Optional.
	 */
	snapshotTicket?(ticketOrClaim: Ticket | Claim): Promise<TicketSnapshot>;
	/**
	 * Write back what `snapshotTicket` kept, and only that (scratch: then resync the spec table);
	 * resolves to whether anything had changed. Optional.
	 */
	restoreTicket?(ticketOrClaim: Ticket | Claim, snapshot: TicketSnapshot): Promise<boolean>;
}

/** What `Tracker.snapshotTicket` kept of a ticket's files, for `Tracker.restoreTicket`; its shape is the tracker's own. */
export type TicketSnapshot = { readonly [key: string]: unknown };

export declare function openTracker(root: string): Tracker;
/** The file with only its Status line set: the line when there is one, else one under the `#` title, else at the top. */
export declare function applyStatusLine(text: string, status: string): string;
/** Set a feature spec's Status line (pause/resume): only that line changes, under the shared-state lock. */
export declare function setSpecStatus(root: string, feature: string, status: string): Promise<void>;

/** Tracker on an OpenSpec layout (`openspec/changes/<change>/tasks.md` + `.shiftwork.md`). */
export declare function openOpenSpecTracker(root: string, options?: { verify?: string[] }): Tracker;

/** The tracker of the repo: `config.tracker` when set, else auto-detected (`.scratch/` wins over `openspec/changes/`). */
export declare function openRepoTracker(root: string, config?: Record<string, unknown>): Promise<Tracker>;
export declare function detectTracker(root: string, config?: Record<string, unknown>): Promise<"scratch" | "openspec">;

/** Parse the numbered `- [ ] N.M title` tasks of an OpenSpec tasks.md, in file order. */
export declare function parseTasks(text: string): { done: boolean; number: string; title: string; verify: string[] }[];

export declare function openCooldowns(root: string): {
	path: string;
	active(now?: Date): Promise<Cooldown[]>;
	add(provider: string, until: Date | string, kind?: string, options?: { at?: Date | string; exact?: boolean }): Promise<void>;
	/** End a cooldown early (a probe found the provider answering again). */
	remove(provider: string): Promise<void>;
	/** Remember when a guessed cooldown was last probed. */
	markProbed(provider: string, at?: Date | string): Promise<void>;
};

/** One running shift in the run state: a worker entry per ticket being worked. */
export interface RunStateWorker {
	ticket?: { feature?: string; number?: string; title?: string; path?: string } | null;
	/** A worker shift's attempt number; `"review"` for a review shift, `"advice"` for an advisor call, `"focus"` for a focus call. */
	attempt?: number | string;
	/** A worker shift's number; a label for an entry of its own beside it: `"A"` / `"B"` (dual candidates), `"merge"`, `"review"`, `"advice"`, `"focus"`. */
	shift?: number | string;
	model?: string;
	thinking?: string | null;
	tier?: string | null;
	budget?: Budget | null;
	usage?: { tokens: number; costUsd: number; turns: number; contextPct: number };
}

/** One runner process's entry in the run state: its run and its running shifts. */
export interface RunStateRunner extends RunStateWorker {
	pid?: number;
	running?: boolean;
	/** Whether this runner process is still alive. */
	live?: boolean;
	startedAt?: string;
	updatedAt?: string;
	finishedAt?: string | null;
	feature?: string | null;
	/** The runner's mode: `"dark-factory"` for a `run --dark-factory` watcher, else null. */
	mode?: string | null;
	stoppedReason?: string | null;
	/** Where a detached runner's output goes, when something started it that way. */
	logFile?: string;
	workers?: RunStateWorker[];
	summary?: { resolved: number; needsInfo: number; reopened?: number };
}

export interface RunState extends RunStateRunner {
	/** Every running shift across the live runners. */
	workers?: RunStateWorker[];
	/** Every runner entry (newest last), each with its own workers. */
	runners?: RunStateRunner[];
}

export interface RunStateStore {
	path: string | undefined;
	read(): Promise<RunState | null>;
	/** Merge `patch` into `patch.pid`'s runner entry (this process's by default). */
	update(patch: Partial<RunStateRunner> & { pid?: number }): Promise<void>;
	/**
	 * Announce the runner `patch.pid` that this process started at `since` (an ISO time taken just
	 * before the spawn). A runner that has written its own entry since keeps it: only `logFile` is added.
	 */
	announce(patch: Partial<RunStateRunner> & { pid: number }, options: { since: string }): Promise<void>;
	/** Merge `patch` into this process's worker entry for `ticket`. */
	updateWorker(ticket: { feature?: string; number?: string; dual?: string }, patch: Partial<RunStateWorker>): Promise<void>;
	/** Remove this process's worker entry for `ticket` once the shift settles. */
	removeWorker(ticket: { feature?: string; number?: string; dual?: string }): Promise<void>;
	clear(): Promise<void>;
}

export declare function openRunState(root: string): RunStateStore;
export declare function noRunState(): RunStateStore;
/**
 * How a worker entry reads in the TUI's Agents tab, `shiftwork status` and the pi widget:
 * `"advisor call"` for an advisor call's entry (`shift: "advice"`), `"focus call"` for a focus call's
 * (`shift: "focus"`), else `"shift N · attempt M"`,
 * `missing` (default 1) standing in for a number the entry lacks.
 */
export declare function workerLabel(worker: Pick<RunStateWorker, "shift" | "attempt"> | null | undefined, missing?: number | string): string;

/** Shiftwork's per-repo directory name: `.shiftwork`. */
export declare const SHIFTWORK_DIR: string;
/** The legacy directory Shiftwork's files lived in: `.pi`. */
export declare const LEGACY_DIR: string;
/** The one-time stderr hint printed in legacy mode. */
export declare const LEGACY_HINT: string;
/** Whether a file name is one of Shiftwork's own (`shiftwork.json`, `shiftwork-*.json|md|lock`, `shiftwork.lock`). */
export declare function isShiftworkFile(name: string): boolean;
/** Shiftwork's own files still under `<root>/.pi/`, sorted. */
export declare function legacyFiles(root: string): string[];
/**
 * The repo's Shiftwork directory: `.shiftwork/` when it exists; `.pi/` when Shiftwork files are
 * still there (legacy mode, one stderr hint per process); else `.shiftwork/`.
 */
export declare function stateDir(root: string, options?: { warn?: (message: string) => void }): string;
/** A Shiftwork file under `stateDir(root)`. */
export declare function shiftworkPath(root: string, name: string, options?: { warn?: (message: string) => void }): string;

/** The shared-state lock path: `.shiftwork/shiftwork.lock` (legacy `.pi/`). */
export declare function lockPath(root: string, name?: string): string;
/**
 * Run `fn` while holding the repo's shared-state lock, so parallel shifts and a
 * second runner process never interleave a read-modify-write of the shared state
 * (cooldowns, run-state, the spec tickets table). A lock left by a dead pid is
 * taken over at once; a live one is waited for.
 */
export declare function withLock<T>(root: string, fn: () => T | Promise<T>, options?: { pid?: number; timeoutMs?: number; stepMs?: number; name?: string }): Promise<T>;
/**
 * Whether a process with this pid is running on this machine: how a lock, a claim, a runner in
 * the run state and a job item's owner are judged live. A pid that belongs to another user's
 * process counts as running.
 */
export declare function isAlive(pid: number): boolean;

/** System prompt of a worker shift. */
export declare const WORKER_PROMPT: string;
/** System prompt of a review shift. */
export declare const REVIEWER_PROMPT: string;
/**
 * The user prompt that starts a shift: pointers to the ticket and spec, not copies. A `plan`
 * ticket's prompt also lists the `catalog`'s skill groups (at most 1500 characters), when it has any.
 * `focusLines` (from {@link focusLines}) add a focus section of at most 1200 characters naming the
 * focus file at `focusPath`, plus, unless the ticket is plan or research, a line asking the shift
 * to read the pointers it needs before its first edit; none leave the prompt as it was. `approach`
 * (a focus call wrote the ticket's approach into the focus file) adds an `- Approach:` item first
 * in the section and asks the shift to check the approach against the code instead; the approach's
 * text never goes into the prompt.
 */
export declare function buildShiftPrompt(
	ticket: Ticket,
	options: {
		root: string;
		attempt: number;
		absolute?: boolean;
		reopenedByReview?: boolean;
		dual?: string;
		frozen?: string[];
		catalog?: SkillCatalog;
		focusLines?: string[];
		focusPath?: string;
		approach?: boolean;
		/** The runner's pending advice: the line pointing at the notes of the advisor call after shift `shift`. */
		advice?: { shift: number; critical?: number; target?: string };
	},
): string;
/** The user prompt that starts a dual-shift merge shift: both candidates' branches and verify results, and the branch the worktree starts from. */
export declare function buildMergePrompt(
	ticket: Ticket,
	options: {
		root: string;
		target?: string;
		base: string;
		candidates: { label: string; model: string; branch: string; verify: string; stat?: string }[];
	},
): string;
/** The user prompt that starts a review shift; `target` makes it a before-land review of the unlanded branch. */
export declare function buildReviewPrompt(
	ticket: Ticket,
	options: { root: string; landed?: string; target?: string; absolute?: boolean; resumed?: boolean },
): string;
/** System prompt of an advisor call (design §4.3); `advisorInstructions` are appended to it, never a replacement. */
export declare const ADVISOR_PROMPT: string;
/** Sent to an advisor call at its soft limit or a STOP file: stop reading and give the notes now. */
export declare const ADVISOR_WRAP_UP_PROMPT: string;
/** System prompt of a focus call (design §3.14); `focusInstructions` are appended to it, never a replacement. */
export declare const FOCUS_CALL_PROMPT: string;
/** Sent to a focus call at its soft limit or a STOP file: write the focus markers now. */
export declare const FOCUS_WRAP_UP_PROMPT: string;
/**
 * The user prompt that starts a focus call (design §3.14), at most 12 000 characters: the ticket's
 * absolute path, spec and research.md (for an OpenSpec item its `tasks.md` item, `proposal.md` and
 * the runner record's section), its Verify commands, its text (`head`, at most 2500 characters),
 * code focus's pointers as starting points, the skill catalog (at most 1500 characters), the ADR
 * titles and `CONTEXT.md` (`context`).
 */
export declare function buildFocusCallPrompt(
	ticket: Pick<Ticket, "path" | "number" | "title"> & { feature?: string; specPath?: string; verify?: string[] },
	options?: {
		root?: string;
		head?: string;
		verify?: string[];
		pointers?: { path: string; why?: string }[];
		catalog?: Pick<SkillCatalog, "groups">;
		adrs?: { path: string; title?: string }[];
		context?: string;
	},
): string;
/** Why the last shift ended, for an advisor prompt; a string is used as it is. */
export type AdvisorReason =
	| string
	| { kind: "verifyFailed"; cmd?: string; code?: number | null }
	| { kind: "frozen"; files: string[] }
	| { kind: "stallTurns"; current?: number; turns?: number }
	| { kind: "maxTurns" | "maxWallMin" | "maxTokens" | "maxCostUsd" | "maxContextPct"; current?: number; limit?: number };
/**
 * The user prompt that starts an advisor call (design §4.2), at most 16 000 characters: the ticket's
 * absolute path (for an OpenSpec item its `tasks.md` item, `proposal.md` and the runner record's
 * section), why the last shift ended, the last shift, the ticket text (`head`, at most 2500
 * characters), the failing output (the last 2000; none after a frozen-path hit), the branch diff
 * (what the rest leaves, at most 8000; else its `git diff <target>...HEAD` command), the last 20
 * tool lines (120 characters each) and the earlier advice not to repeat.
 */
export declare function buildAdvisorPrompt(
	ticket: Pick<Ticket, "path" | "number" | "title"> & { feature?: string; specPath?: string },
	options?: {
		root?: string;
		head?: string;
		focusPath?: string;
		reason?: AdvisorReason;
		last?: { model?: string; thinking?: string; turns?: number; wallMin?: number; error?: string | null };
		failing?: string;
		diff?: string;
		tools?: { type?: string; name?: string; input?: unknown }[];
		earlier?: EarlierAdviceNote[];
		target?: string;
	},
): string;

/** What happens to a ticket after one attempt. Pure. */
export declare function decideNext(options: {
	attempt: number;
	maxAttempts: number;
	needsInfo?: string | null;
	hasVerify: boolean;
	verifyOk?: boolean;
}): { action: "resolve" | "retry" | "needs-info"; reason?: string };

/**
 * The part of a ticket file that is this ticket's own: in a file shared by several tickets
 * (OpenSpec's one .shiftwork.md per change, one `## N.M` section per task) the ticket's section,
 * up to the next `## N.M` heading, without its heading; any other file is the ticket's whole. Pure.
 */
export declare function ticketSection(text: string | null | undefined, ticket: { number?: string } | null | undefined): string;

/**
 * The frontier ticket a `--ticket <feature>/<NN>` value names, as `runFrontier` checks it before
 * anything is claimed or written. Rejects with the reason when it is not on the frontier: `no such
 * ticket`, `claimed by pid 123`, `status resolved`, `blocked by 02`, or its feature is paused.
 */
export declare function chosenTicket(tracker: Tracker, spec: string): Promise<Ticket & { feature: string }>;

/** One run's outcome: the tickets resolved, sent to needs-info and reopened by review. */
export interface RunSummary {
	resolved: (Ticket & { reason?: string; review?: unknown })[];
	needsInfo: (Ticket & { reason?: string })[];
	reopened: (Ticket & { reason?: string; review?: unknown })[];
	stoppedReason?: string;
	/** 0 all resolved, 2 needs-info or reopened tickets, 3 stopped. */
	exitCode?: number;
	[key: string]: unknown;
}

/**
 * Work the frontier: claim, plan, run shifts, verify, land and review tickets until none is
 * ready or the run stops. Every dependency is injected.
 */
export declare function runFrontier(options: {
	root: string;
	tracker: Tracker;
	backend: unknown;
	verify?: unknown;
	/** Renders a context-gate skill for a ticket; without it `contextGate` does nothing. */
	contextGate?: ContextGateRender;
	config: Record<string, unknown>;
	workspace?: unknown;
	log?: (...args: unknown[]) => void;
	options?: {
		feature?: string;
		ticket?: string;
		parallel?: number;
		holdOnNeedsInfo?: boolean;
		[key: string]: unknown;
	};
	classify?: typeof classifyError;
	classifyTicket?: (ticket: Ticket) => Promise<TicketClassification | null> | TicketClassification | null;
	clock?: { now(): Date; sleep(ms: number): Promise<void> };
	cooldowns?: ReturnType<typeof openCooldowns>;
	runState?: RunStateStore;
	[key: string]: unknown;
}): Promise<RunSummary>;
