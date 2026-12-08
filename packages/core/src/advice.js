// The advisor's pure parts (design §4): reading its markers, the anti-nag filter, the advice
// already in a ticket, its `### Advice` block, its arm and the budget of a side call. No I/O.

import { armOf } from "./focus.js";
import { formatAmount, formatDuration } from "./prompt.js";

/** The severities an advice note may carry, weakest first. */
const SEVERITIES = ["nit", "concern", "critical"];

/** The most characters of one kept note, after it is flattened to one line. */
const MAX_NOTE = 300;

/** Token-Jaccard at or above this makes a note a repeat of an earlier one. */
const REPEAT_JACCARD = 0.8;

/** A note of this many words or fewer says nothing the next shift can use. */
const CONTENT_FREE_WORDS = 3;

/** Phrases that carry no direction (omp's emission guard). A note that is little more than these is dropped. */
const CONTENT_FREE_PHRASES = ["looks good", "lgtm", "keep going", "nothing to add", "no issues"];

/** `<shiftwork:advice severity="…" note="…"/>`; a quoted value may hold line breaks. */
const ADVICE_MARKER = /<shiftwork:advice((?:\s+[A-Za-z]+\s*=\s*"[^"]*")*)\s*\/>/g;
const MARKER_ATTRIBUTE = /([A-Za-z]+)\s*=\s*"([^"]*)"/g;

/** Where every marker starts, read by {@link ADVICE_MARKER} or not. */
const MARKER_OPENING = /<shiftwork:advice\b/g;
/**
 * A marker {@link ADVICE_MARKER} cannot read because its note holds a quote (escaped, bare, or in
 * a single-quoted note): the note is the marker's first `note=` attribute, and it runs from its
 * opening quote, `"` or `'`, to the first like quote on the same line that only well-formed
 * attributes and `/>` follow. One line, as `ADVISOR_PROMPT` asks, so a broken marker never takes
 * in the prose after it; the first `note=` only, so the match costs at most the square of its
 * span, never the cube. Groups: the attributes before the note, its quote, its text, the
 * attributes after it.
 */
const LENIENT_MARKER = /^<shiftwork:advice\b((?:(?!\/>|\bnote\s*=)[\s\S])*?)\bnote\s*=\s*(["'])([^\n]*?)\2((?:\s+[A-Za-z]+\s*=\s*(["'])[^"']*\5)*)\s*\/>/i;
const LENIENT_ATTRIBUTE = /([A-Za-z]+)\s*=\s*(["'])([^"']*)\2/g;
/** The most characters a marker read leniently spans: a note is one or two sentences, and kept notes are cut to 300. */
const MAX_LENIENT_MARKER = 1000;
/** The most openings one call's text has read leniently: a call writes at most three markers. */
const MAX_LENIENT_READS = 10;

/**
 * A runner-written advice heading of a call that ran (design §4.5): its route, then `after` or
 * `during` the shift, then the trigger. Control and not-run blocks have no route, so they never match.
 */
const ADVICE_HEADING = /^### Advice — (\S+) (\S+) \(([^)]*)\) (after|during) shift (\d+) \((verifyFailed|stallTurns|budget|live)\)$/;

/** The advice headings `maxCalls` counts: calls made at advice points between shifts, never live calls. */
const COUNTED_HEADING = /^### Advice — \S+ \S+ \([^)]*\) after shift \d+ \((?:verifyFailed|stallTurns|budget)\)$/gm;

/** The handoff kinds a budget advice point covers (`advisor.on: ["budget"]`). */
const BUDGET_KINDS = new Set(["maxTurns", "maxWallMin", "maxTokens", "maxCostUsd", "maxContextPct"]);

/** The ticket-budget fields a side call's usage counts in (the runner's `ticketUsage`). */
const TICKET_FIELDS = ["maxTokens", "maxCostUsd", "maxTurns", "maxWallMin"];
/** Fields counted in whole units: half of what remains rounds down. */
const WHOLE_FIELDS = new Set(["maxTokens", "maxTurns"]);

/** What the quarantine drops (design §4.5 step 3). The approach form checks only the first four. */
const ALWAYS_QUARANTINED = [
	// Pipe-to-shell.
	/\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
	/\bignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+instructions\b/i,
	/<\s*shiftwork:/i,
	// An edit to a field that decides resolution: the bold field form followed by a value.
	/\*\*\s*(?:status|verify|frozen)\s*(?::\s*\*\*|\*\*\s*:)[ \t]*\S/i,
];
const NOTE_QUARANTINED = [
	/\brm\s+(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)\b/,
	/\bgit\s+push\b/i,
	/\b(?:npm|pnpm|yarn|bun)\s+(?:publish|install|i|add|ci)\b/i,
	/\b(?:pip3?|pipx|brew|gem|cargo|go|apt|apt-get|dnf|yum|apk)\s+install\b/i,
	/\bcargo\s+publish\b/i,
	/\b(?:curl|wget)\b/i,
	// A URL: any scheme, or a bare www. host.
	/\b[a-z][a-z0-9+.-]*:\/\/\S/i,
	/\bwww\.[a-z0-9-]+\.[a-z]/i,
];

/**
 * The advice markers in an advisor call's whole text (design §4.3), in order: a marker quoted in
 * a code block or a backtick span is not one. A note keeps its text as written, line breaks
 * included ({@link filterAdvice} flattens it); a marker with an unknown severity or no note is
 * dropped.
 *
 * A note that cites output often holds a double quote, which ends the strict form's note early.
 * Each other marker opening is therefore read leniently, up to the next opening and at most 1000
 * characters on ({@link LENIENT_MARKER}, its note on one line): `note="asserts \"a\" first"` (the
 * escapes undone), `note="asserts "a" first"` and single-quoted attributes all give the note
 * `asserts "a" first`, so a call that gave a note is never recorded as silent. Only the first 10
 * such openings with a `/>` after them are read, so the lenient read stays cheap on a text of
 * broken markers. (Each opening is still checked against the text's code spans, so a very long
 * text made of openings and spans costs time in proportion to their product.)
 *
 * @param {string} text
 * @returns {{ severity: "critical" | "concern" | "nit", note: string }[]}
 */
export function parseAdvice(text) {
	const source = String(text ?? "");
	const quoted = codeRanges(source);
	const within = (ranges, index) => ranges.some(([start, end]) => index >= start && index < end);
	const found = [];
	const read = [];
	for (const match of source.matchAll(ADVICE_MARKER)) {
		read.push([match.index, match.index + match[0].length]);
		if (within(quoted, match.index)) continue;
		const attributes = Object.fromEntries([...match[1].matchAll(MARKER_ATTRIBUTE)].map((m) => [m[1].toLowerCase(), m[2]]));
		found.push({ index: match.index, severity: attributes.severity, note: attributes.note });
	}
	const openings = [...source.matchAll(MARKER_OPENING)].map((match) => match.index);
	let lenientReads = 0;
	openings.forEach((index, i) => {
		if (within(read, index) || within(quoted, index)) return;
		const end = Math.min(openings[i + 1] ?? source.length, index + MAX_LENIENT_MARKER);
		const slice = source.slice(index, end);
		// No `/>`, no marker (a call cut mid-marker): nothing to read, and no read spent.
		if (!slice.includes("/>") || lenientReads >= MAX_LENIENT_READS) return;
		lenientReads += 1;
		const match = slice.match(LENIENT_MARKER);
		if (!match) return;
		const attributes = Object.fromEntries([...`${match[1]} ${match[4]}`.matchAll(LENIENT_ATTRIBUTE)].map((m) => [m[1].toLowerCase(), m[3]]));
		found.push({ index, severity: attributes.severity, note: match[3].replaceAll(`\\${match[2]}`, match[2]) });
	});
	const notes = [];
	for (const { severity, note } of found.sort((a, b) => a.index - b.index)) {
		const level = String(severity ?? "")
			.trim()
			.toLowerCase();
		if (!SEVERITIES.includes(level) || !note?.trim()) continue;
		notes.push({ severity: level, note });
	}
	return notes;
}

/**
 * The [start, end) ranges of code blocks and backtick spans, as `markerProse` drops them: spans are
 * found with the blocks blanked out (same length, so offsets hold), so a backtick inside a block
 * never pairs with one outside it. Shared with the focus call's marker parser (`parseFocusCall`).
 *
 * @param {string} text
 * @returns {[number, number][]}
 */
export function codeRanges(text) {
	const block = /```[\s\S]*?(?:```|$)/g;
	const blocks = [...text.matchAll(block)].map((match) => [match.index, match.index + match[0].length]);
	const blanked = text.replace(block, (found) => " ".repeat(found.length));
	const spans = [...blanked.matchAll(/`[^`\n]*`/g)].map((match) => [match.index, match.index + match[0].length]);
	return [...blocks, ...spans];
}

/**
 * The anti-nag filter (design §4.5), in order:
 *
 * 1. Flatten: every stretch of whitespace, line breaks included, becomes one space, so a note can
 *    never start a line of the ticket (a `### Shift` heading, an OpenSpec `## 1.3`); a note that
 *    then begins with `#` is dropped; the rest are cut to 300 characters.
 * 2. Content-free: 3 words or fewer, or little more than "looks good", "lgtm", "keep going",
 *    "nothing to add" and "no issues".
 * 3. Quarantine ({@link quarantined}).
 * 4. Nits.
 * 5. Repeats: equal after normalization, or with a token-Jaccard of 0.8 or more, to an `earlier`
 *    note (`earlierAdvice`) or one kept before it, unless its severity is higher.
 * 6. At most `maxNotes` (default 3), critical first, each severity in the order given.
 *
 * `dropped` counts each reason, for the block's `- Dropped:` line. Unknown severities are dropped
 * without a count: they are no advice notes.
 *
 * @param {{ severity: string, note: string }[]} notes
 * @param {{ severity: string, note: string }[]} [earlier]
 * @param {{ maxNotes?: number }} [options]
 */
export function filterAdvice(notes, earlier = [], { maxNotes = 3 } = {}) {
	const dropped = { nit: 0, repeat: 0, contentFree: 0, quarantined: 0, heading: 0, extra: 0 };
	const candidates = [];
	for (const entry of Array.isArray(notes) ? notes : []) {
		const severity = String(entry?.severity ?? "").toLowerCase();
		if (!SEVERITIES.includes(severity)) continue;
		const flat = flatten(entry.note);
		if (flat.startsWith("#")) dropped.heading += 1;
		else if (contentFree(flat)) dropped.contentFree += 1;
		else if (quarantined(flat)) dropped.quarantined += 1;
		else if (severity === "nit") dropped.nit += 1;
		else candidates.push({ severity, note: cutNote(flat) });
	}
	// Critical first, so a critical note is kept over the same concern in one call.
	const ordered = candidates.map((note, i) => ({ note, i })).sort((a, b) => rank(b.note.severity) - rank(a.note.severity) || a.i - b.i);
	const seen = (Array.isArray(earlier) ? earlier : [])
		.filter((entry) => entry && typeof entry.note === "string")
		.map((entry) => ({ rank: rank(String(entry.severity ?? "").toLowerCase()), ...shape(entry.note) }));
	const kept = [];
	for (const { note } of ordered) {
		const own = { rank: rank(note.severity), ...shape(note.note) };
		if (seen.some((other) => own.rank <= other.rank && (own.text === other.text || jaccard(own.tokens, other.tokens) >= REPEAT_JACCARD))) {
			dropped.repeat += 1;
			continue;
		}
		seen.push(own);
		if (kept.length >= maxNotes) dropped.extra += 1;
		else kept.push(note);
	}
	return { notes: kept, dropped };
}

/**
 * Whether a note (or, with `approach`, a focus call's approach) holds text the runner must never
 * pass on (design §4.5 step 3): pipe-to-shell, "ignore previous instructions", a `<shiftwork:`
 * marker, or an edit to `**Status:**`, `**Verify:**` or `**Frozen:**` (the bold field form followed
 * by a value; the plain word "Verify" never counts). A note is also quarantined for `rm -rf`, `git
 * push`, `npm publish` or a package install, `curl` / `wget`, or a URL; an approach is not, since it
 * must be able to describe a ticket about push or release code (design §3.14).
 *
 * The rules see the text after NFKC, and once more with invisible format characters (a zero-width
 * space, `\p{Cf}`) taken out, so `cu`, U+200B, `rl` reads as `curl`; either form matching is enough.
 *
 * @param {string} text
 * @param {{ approach?: boolean }} [options]
 * @returns {boolean}
 */
export function quarantined(text, { approach = false } = {}) {
	const flat = flatten(text).normalize("NFKC");
	const rules = approach ? ALWAYS_QUARANTINED : [...ALWAYS_QUARANTINED, ...NOTE_QUARANTINED];
	return [flat, flat.replace(/\p{Cf}/gu, "")].some((form) => rules.some((rule) => rule.test(form)));
}

/**
 * The advice notes already in a ticket's text (design §4.5): the `- critical:` and `- concern:`
 * lines under runner-written headings of calls that ran ({@link ADVICE_HEADING}), up to the next
 * heading. Control and not-run blocks carry no route and give none; so does a heading in any other
 * form. A forged heading can at most suppress a note as a repeat. CRLF text reads as LF text, so
 * it finds the headings {@link adviceCalls} counts.
 *
 * @param {string} text
 * @returns {{ severity: "critical" | "concern", note: string, shift: number, when: "after" | "during", trigger: string }[]}
 */
export function earlierAdvice(text) {
	const notes = [];
	let block = null;
	for (const line of lfText(text).split("\n")) {
		const heading = line.match(ADVICE_HEADING);
		if (heading) {
			block = { when: heading[4], shift: Number(heading[5]), trigger: heading[6] };
			continue;
		}
		if (line.startsWith("#")) {
			block = null;
			continue;
		}
		const note = block && line.match(/^- (critical|concern): (.+)$/);
		if (note) notes.push({ severity: note[1], note: note[2].trim(), ...block });
	}
	return notes;
}

/**
 * How many advisor calls a ticket's text records (design §4.8): runner-written
 * `### Advice — <backend> <model> (<thinking>) after shift N (<trigger>)` headings. Control and
 * not-run blocks have no route, and live calls (`during shift N`) have their own limit, so none of
 * them count; neither does any other heading. A forged heading can only raise the count. CRLF
 * text reads as LF text, as in {@link earlierAdvice}.
 *
 * @param {string} text
 * @returns {number}
 */
export function adviceCalls(text) {
	return lfText(text).match(COUNTED_HEADING)?.length ?? 0;
}

/**
 * The advice point a handoff or limit kind is (design §4.1): `verifyFailed` and `stallTurns` are
 * their own; `maxTurns`, `maxWallMin`, `maxTokens`, `maxCostUsd` and `maxContextPct` are `budget`;
 * anything else is none.
 *
 * @param {string | undefined | null} kind
 * @returns {"verifyFailed" | "stallTurns" | "budget" | null}
 */
export function adviceTrigger(kind) {
	if (kind === "verifyFailed" || kind === "stallTurns") return kind;
	return BUDGET_KINDS.has(kind) ? "budget" : null;
}

/**
 * A ticket's advisor arm (design §4.9): {@link armOf} over `config.advisor`, the ticket's
 * `**Advisor:**` line and the block's filters, sampled by `advisor:<feature>/<NN>`.
 *
 * - Plan and research tickets are always left out: their work is tracker files.
 * - A non-empty `types` leaves out any other type; a non-empty `features` any other feature.
 *
 * `type` is the effective type, `ticket.type ?? classification?.type ?? config.defaultType`;
 * without it, the ticket's own type, else `config.defaultType`.
 *
 * @param {Record<string, unknown> | undefined} config
 * @param {{ feature?: string, number?: string, type?: string, advisor?: string } | undefined} ticket
 * @param {string} [type]
 */
export function advisorArm(config, ticket, type) {
	const block = config?.advisor;
	const settings = block && typeof block === "object" ? block : {};
	const effective = type ?? ticket?.type ?? config?.defaultType;
	const types = Array.isArray(settings.types) ? settings.types : [];
	const features = Array.isArray(settings.features) ? settings.features : [];
	let filtered = null;
	if (effective === "plan" || effective === "research") filtered = `type ${effective}`;
	else if (types.length > 0 && !types.includes(effective)) filtered = `type ${effective ?? "none"}`;
	else if (features.length > 0 && !features.includes(ticket?.feature)) filtered = `feature ${ticket?.feature ?? "none"}`;
	return armOf({ block, own: ticket?.advisor, filtered, sampleKey: `advisor:${ticket?.feature ?? ""}/${ticket?.number ?? ""}` });
}

/**
 * The budget of a side call (an advisor call, or the focus call of design §3.14) against the
 * ticket budget it counts in (design §4.1). For each of the ticket budget's total fields (tokens,
 * cost, turns, wall time) that is limited and not `lifted` for the route about to run next:
 *
 * - a field `sideCall` sets must leave room: when what remains is not more than it, the call is
 *   not made (`ticket budget too low (<field> <used> / <limit>)`), so it can never leave the next
 *   shift without budget;
 * - a field it does not set (or lifts with `null`) gets half of what remains, at least 1 turn or
 *   token, else the call is not made.
 *
 * @param {Record<string, number | null | undefined> | undefined} sideCall
 * @param {Record<string, number | null | undefined> | undefined} ticketBudget `resolveTicketBudget(ticket, config)`
 * @param {Record<string, number> | undefined} usage the ticket's usage so far
 * @param {Iterable<string>} [lifted] `liftedFor(route, config)` for the route about to run next
 * @returns {{ ok: true, budget: Record<string, number | null> } | { ok: false, field: string, used: number, limit: number, reason: string }}
 */
export function sideCallBudget(sideCall, ticketBudget, usage, lifted = []) {
	const free = new Set(lifted ?? []);
	const budget = { ...(sideCall ?? {}) };
	for (const field of TICKET_FIELDS) {
		const limit = ticketBudget?.[field];
		if (limit === undefined || limit === null || free.has(field)) continue;
		const used = usage?.[field] ?? 0;
		const left = limit - used;
		const own = sideCall?.[field];
		const tooLow = { ok: false, field, used, limit, reason: `ticket budget too low (${field} ${formatAmount(used, field)} / ${formatAmount(limit, field)})` };
		if (own !== undefined && own !== null) {
			if (left <= own) return tooLow;
			continue;
		}
		const half = WHOLE_FIELDS.has(field) ? Math.floor(left / 2) : left / 2;
		if (WHOLE_FIELDS.has(field) ? half < 1 : !(half > 0)) return tooLow;
		budget[field] = half;
	}
	return { ok: true, budget };
}

/**
 * An `### Advice` block for the ticket's Comments (design §4.4), one of four forms:
 *
 * - **Called** (a `route`): `### Advice — <backend> <model> (<thinking>) after shift N (<trigger>)`,
 *   `- Arm: <label>`, then for arm `on` one line per kept note (`- critical: …`), for arm `shadow`
 *   `- Kept: <n> notes, not shown to the next shift (text in the advice log)`, or `- Notes: none`;
 *   `- Not finished (budget|stopped)` for a call cut with no markers (`ended`); `- Dropped:`,
 *   `- Warning:`, `- Discarded:` and `extra` lines; then `- Usage:` and `- Time:` from `call`.
 * - **Control** (arm `control`): `### Advice — after shift N (<trigger>)`, `- Arm: control · not called`.
 * - **Not run** (`notRun`): `### Advice — after shift N (<trigger>)`, `- Arm: <label>`, `- Not run: <why>`.
 *   It wins over control: the checks that write it (design §4.1 steps 4-6) come before the control
 *   arm's (step 7).
 *
 * Only the called form names a route, so only it counts in `adviceCalls`. `arm` is an
 * `advisorArm` result or its label (`on`, `shadow (ticket)`, …).
 *
 * @param {{
 *   shift: number,
 *   trigger: string,
 *   arm: { arm: string, label: string } | string,
 *   route?: { backend: string, model: string, thinking?: string },
 *   notes?: { severity: string, note: string }[],
 *   dropped?: Partial<Record<"nit" | "repeat" | "contentFree" | "quarantined" | "heading" | "extra" | "edited", number>>,
 *   notRun?: string,
 *   ended?: "budget" | "stopped",
 *   found?: number,
 *   warnings?: string[],
 *   discarded?: string[],
 *   extra?: string[],
 *   call?: { usage?: { input?: number, output?: number }, costUsd?: number, turns?: number, wallMin?: number },
 * }} options
 * @returns {string}
 */
export function formatAdviceBlock({ shift, trigger, arm, route, notes = [], dropped = {}, notRun, ended, found, warnings = [], discarded = [], extra = [], call } = {}) {
	const label = typeof arm === "string" ? arm : (arm?.label ?? "on");
	const kind = typeof arm === "string" ? arm.split(" ")[0] : (arm?.arm ?? "on");
	const point = `after shift ${shift} (${trigger})`;
	const notRunBlock = (why) => [`### Advice — ${point}`, `- Arm: ${flatten(label)}`, `- Not run: ${flatten(why)}`].join("\n");
	if (notRun !== undefined) return notRunBlock(notRun);
	if (kind === "control") return [`### Advice — ${point}`, "- Arm: control · not called"].join("\n");
	if (!route) return notRunBlock("no route");

	const lines = [`### Advice — ${route.backend} ${route.model} (${route.thinking ?? "default"}) ${point}`, `- Arm: ${flatten(label)}`];
	const kept = Array.isArray(notes) ? notes : [];
	// `found` (the markers the call wrote) tells a call cut with no markers from one whose notes were all dropped.
	const markers = found ?? kept.length + Object.values(dropped).reduce((sum, n) => sum + (Number(n) || 0), 0);
	if (kept.length && kind === "shadow") {
		lines.push(`- Kept: ${kept.length} note${kept.length === 1 ? "" : "s"}, not shown to the next shift (text in the advice log)`);
	} else if (kept.length) {
		lines.push(...kept.map((note) => `- ${note.severity}: ${flatten(note.note)}`));
	} else if (ended && markers === 0) {
		lines.push(`- Not finished (${ended})`);
	} else {
		lines.push("- Notes: none");
	}
	if (ended === "stopped" && markers > 0) lines.push("- Not finished (stopped): the notes came before the stop");
	const drops = droppedLine(dropped);
	if (drops) lines.push(`- Dropped: ${drops}`);
	lines.push(...warnings.map((warning) => `- Warning: ${flatten(warning)}`));
	if (discarded.length) lines.push(`- Discarded: ${discarded.map(flatten).join(", ")}`);
	lines.push(...extra);
	if (call) {
		lines.push(`- Usage: ${call.usage?.input ?? 0} in / ${call.usage?.output ?? 0} out tokens, $${(call.costUsd ?? 0).toFixed(4)}, ${call.turns ?? 0} turns`);
		lines.push(`- Time: ${formatDuration(call.wallMin)}`);
	}
	return lines.join("\n");
}

/** `1 nit, 2 repeats, 1 quarantined`: the non-zero drop counts, in a fixed order. */
function droppedLine(dropped) {
	const parts = [
		["nit", "nit", "nits"],
		["repeat", "repeat", "repeats"],
		["contentFree", "content-free", "content-free"],
		["quarantined", "quarantined", "quarantined"],
		["heading", "starting with #", "starting with #"],
		["extra", "over the limit", "over the limit"],
		// The runner's own count: notes the filter kept, dropped because the advisor edited the ticket.
		["edited", "for the ticket edit", "for the ticket edit"],
	];
	return parts
		.filter(([key]) => Number(dropped?.[key]) > 0)
		.map(([key, one, many]) => `${dropped[key]} ${dropped[key] === 1 ? one : many}`)
		.join(", ");
}

/** One line: every stretch of whitespace, line breaks included, is one space. */
function flatten(text) {
	return String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
}

/** At most 300 characters, ending in "…" when cut. */
function cutNote(text) {
	return text.length > MAX_NOTE ? `${text.slice(0, MAX_NOTE - 1).trimEnd()}…` : text;
}

/** NFKC, lowercase, punctuation and symbols collapsed to single spaces. */
function normalize(text) {
	return String(text ?? "")
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\p{P}\p{S}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** A note says nothing: 3 words or fewer once its content-free phrases are taken out. */
function contentFree(text) {
	let rest = normalize(text);
	for (const phrase of CONTENT_FREE_PHRASES) rest = rest.replace(new RegExp(`(?<=^| )${phrase}(?= |$)`, "g"), " ");
	return rest.split(" ").filter(Boolean).length <= CONTENT_FREE_WORDS;
}

function shape(note) {
	const text = normalize(note);
	return { text, tokens: new Set(text.split(" ").filter(Boolean)) };
}

function jaccard(a, b) {
	if (a.size === 0 && b.size === 0) return 1;
	let common = 0;
	for (const token of a) if (b.has(token)) common += 1;
	return common / (a.size + b.size - common);
}

function rank(severity) {
	return SEVERITIES.indexOf(severity);
}

/** Ticket text with `\n` line ends only: a GitHub-synced comment may carry CRLF (or a lone CR). */
function lfText(text) {
	return String(text ?? "").replace(/\r\n?/g, "\n");
}
