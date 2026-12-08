import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { codeRanges, quarantined } from "./advice.js";
import { parseTicket, RESOLVED } from "./index.js";
import { splitComments } from "./tracker.js";

// Focus by code (design §3.2-3.7): the skill groups and context pointers the runner picks for a
// ticket each time it takes it. No model call, no git: what it reads is the ticket's head, the
// skill catalog, the ADRs and whether paths exist in the root checkout. The focus call's pure
// parts (design §3.14) are here too: reading its markers, validating them, merging them with the
// code focus and reading its stored record back.

/** Part of `inputs`: bump it when focus picks something else from the same inputs. */
const FOCUS_VERSION = 1;

/** The `focus` block's matching fields, as an absent field reads. */
const FOCUS_DEFAULTS = { maxPointers: 6, maxSkills: 2, skills: "match" };

/** The longest pointer line, in characters, in the focus file and the prompt. */
const MAX_LINE = 160;

/** The most characters `focusLines` returns, its lines joined by newlines. */
const MAX_PROMPT_CHARS = 1200;

/** The most UTF-8 bytes of a focus file by default (design §3.5); a file with an approach, 3072 (§3.14). */
const MAX_FILE_BYTES = 2048;
const MAX_FILE_BYTES_WITH_APPROACH = 3072;

/** At most this many context pointers of each kind, before `maxPointers` counts them all. */
const MAX_NAMED = 4;
const MAX_SYMBOLS = 3;
const MAX_BLOCKERS = 2;
const MAX_ADRS = 2;

/** A matched (or Skills-line) group points at no more than this many of its skills. */
const MAX_GROUP_SKILLS = 3;

/** The characters of an ADR that its terms are taken from. */
const ADR_CHARS = 600;

/** A cut reason this short says nothing: the line goes without it. */
const MIN_REASON = 8;

/** The label each kind of context pointer has in its line. */
const LABELS = { named: "Read", symbol: "Read", blocker: "Built on", adr: "Read", vocabulary: "Vocabulary" };

/** The sentence under the focus file's heading. */
const FOCUS_FILE_NOTE = "Chosen by code from the ticket's text. The ticket, its Comments and the code decide.";
/** The sentence under the heading of a file that holds a focus call's record (design §3.5). */
const FOCUS_FILE_CALL_NOTE =
	"Chosen by code from the ticket's text and, where marked (focus call), by a focus call that read the code. The ticket, its Comments and the code decide.";

/** A focus call's markers (design §3.14); a quoted value may hold line breaks. */
const CALL_MARKER = /<shiftwork:(approach|read|skill)((?:\s+[A-Za-z]+\s*=\s*"[^"]*")*)\s*\/>/gi;
const CALL_ATTRIBUTE = /([A-Za-z]+)\s*=\s*"([^"]*)"/g;
/** Where every focus-call marker starts, read by {@link CALL_MARKER} or not. */
const CALL_OPENING = /<shiftwork:(?:approach|read|skill)\b/gi;
/**
 * An approach marker {@link CALL_MARKER} cannot read because its text holds a quote (escaped, bare,
 * or in a single-quoted text): the text runs from its opening quote to the first like quote that
 * `/>` follows.
 */
const LENIENT_APPROACH = /^<shiftwork:approach\s+text\s*=\s*(["'])([\s\S]*?)\1\s*\/>/i;
/** The most characters an approach marker read leniently spans. */
const MAX_LENIENT_MARKER = 4000;
/** The most characters of a kept approach, flattened to one line. */
const MAX_APPROACH = 600;
/** The most reads and skill groups a focus call's output keeps. */
const MAX_CALL_READS = 6;
const MAX_CALL_SKILLS = 2;
/** The most characters of a read's reason, and the reason given in place of one that cannot be kept. */
const MAX_READ_WHY = 80;
const CALL_READ_WHY = "named by the focus call";
/** The mark after the path of a focus call's read in the focus file. */
const CALL_MARK = "(focus call)";

/**
 * Words that say nothing about what a ticket is about: English function words, the words every
 * ticket's boilerplate carries ("What to build", "Status", "Verify", "Blocked by: None (can
 * start immediately)", "Type: code"), and path and URL noise. Words under 3 characters are
 * dropped before this list is asked.
 */
const STOPWORDS = new Set(
	`about above across add added adds after again against all along already also although always among and another any anyone
	anything are around because been before being below between both but can cannot could did does doing done down during each
	either else even ever every few for from further get gets given gives had has have having her here hers herself him himself
	his how however into its itself just least less like made make makes many may might more most much must near need needs
	neither never new next none nor not nothing now off often once one only onto other others our ours out over own per put
	rather same see seen she should since some something still such than that the their theirs them themselves then there these
	they this those though through thus too two under until upon use used uses using very via was way well were what when where
	whether which while who whom whose why will with within without would yes yet you your yours
	ticket tickets status verify build blocked immediately start code file files line lines etc
	src lib dist packages http https www com`
		.split(/\s+/)
		.filter(Boolean),
);

/**
 * A ticket's head as its focus `inputs` hash it: the text above `## Comments`, without its
 * `Status:` line (the claim rewrites it) and with every checkbox unticked (shifts tick them),
 * blank runs collapsed, trimmed. Two heads that differ only there give the same text.
 *
 * @param {string} head
 * @returns {string}
 */
export function normalizeHead(head) {
	return splitComments(String(head ?? "").replace(/\r\n?/g, "\n"))
		.head.replace(/^[ \t]*(?:\*\*)?Status:(?:\*\*)?[^\n]*(?:\n|$)/im, "")
		.replace(/^([ \t]*[-*+][ \t]+)\[[xX]\]/gm, "$1[ ]")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * The distinct terms of a text, in the order they first appear: lowercase words of 3 or more
 * characters with at least one letter, camelCase, snake_case and kebab-case split into their
 * parts, stopwords dropped. A bold `**Label:**` at the start of a line (a ticket's field names)
 * is left out; its value is not.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function ticketTerms(text) {
	const terms = new Set();
	for (const [word] of withoutFieldLabels(text).matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
		for (const part of splitCase(word)) {
			const term = part.toLowerCase();
			if (term.length >= 3 && /\p{L}/u.test(term) && !STOPWORDS.has(term)) terms.add(term);
		}
	}
	return [...terms];
}

/** A text without the bold `**Label:**` that starts a line (a ticket's field names); their values stay. */
function withoutFieldLabels(text) {
	return String(text ?? "").replace(/^[ \t]*\*\*[^*\n]{1,40}:\*\*/gm, " ");
}

/** `runShift` → run, Shift; `HTTPServer` → HTTP, Server. */
function splitCase(word) {
	return word
		.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
		.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
		.split(" ");
}

/**
 * The skill groups a ticket's terms point at (design §3.3), best first.
 *
 * - With a `**Skills:**` line (`ticketSkills`, the ticket's raw adjustments), its `+group` and
 *   bare groups that the catalog has, in the line's order, and nothing matched: the line decides.
 *   A line of only `-group`s gives none.
 * - Otherwise by code: a skill scores, over the terms it shares with the ticket, the sum of
 *   `ln(1 + N/df)` (N readable skills in the catalog, df those holding the term), name terms
 *   counted twice. A group qualifies with 2 or more distinct terms shared by its skills, or with
 *   one of its skill names standing as a whole word in `head` outside its bold `**Label:**` field
 *   names, as `ticketTerms` leaves them out, and its `Verify:` line, never as part of a path or
 *   file name (a name under 3 characters only in backticks, as `` `qa` ``; without `head`: a
 *   one-term name among `terms`). Its
 *   score is its skills' shared terms taken together; ties go to config order.
 * - At most `max` groups (default 2), each with at most 3 of its readable skills: for a matched
 *   group the ones that matched, best first; a skill named in the head first. A missing skill is
 *   never pointed at.
 *
 * @param {string[]} terms the ticket's terms (`ticketTerms` of its normalized head)
 * @param {{ groups?: { name: string, skills?: { name: string, description?: string, path: string | null, missing?: boolean }[] }[] } | undefined} catalog
 * @param {{ max?: number, ticketSkills?: string[], head?: string }} [options]
 */
export function matchSkills(terms, catalog, { max = FOCUS_DEFAULTS.maxSkills, ticketSkills = [], head } = {}) {
	const limit = Number.isInteger(max) && max >= 0 ? max : FOCUS_DEFAULTS.maxSkills;
	const groups = (catalog?.groups ?? []).map((group) => ({ name: group.name, skills: readableSkills(group.skills) }));

	if (ticketSkills.length > 0) {
		const named = [...new Set(ticketSkills.filter((s) => !s.startsWith("-")).map((s) => s.replace(/^\+/, "")))];
		return named
			.map((name) => groups.find((group) => group.name === name))
			.filter((group) => group && group.skills.length > 0)
			.slice(0, limit)
			.map((group) => ({
				group: group.name,
				by: "ticket",
				matched: [],
				score: 0,
				skills: group.skills.slice(0, MAX_GROUP_SKILLS).map((skill) => ({ name: skill.name, path: skill.path, matched: [] })),
			}));
	}

	// Each readable skill once, by path, however many groups hold it: N and df count skills.
	const info = new Map();
	for (const group of groups) {
		for (const skill of group.skills) {
			if (info.has(skill.path)) continue;
			const name = new Set(ticketTerms(skill.name));
			info.set(skill.path, { name, all: new Set([...name, ...ticketTerms(skill.description)]) });
		}
	}
	const df = new Map();
	for (const { all } of info.values()) for (const term of all) df.set(term, (df.get(term) ?? 0) + 1);
	const weight = (term) => Math.log(1 + info.size / df.get(term));
	const order = new Map(terms.map((term, i) => [term, i]));
	const best = (scores) => [...scores.keys()].sort((a, b) => scores.get(b) - scores.get(a) || order.get(a) - order.get(b));
	// Summed in the ticket's term order, never a map's insertion order: float addition is not
	// associative, and two groups holding the same skills in another order must tie exactly.
	const total = (scores) => sum([...order.keys()].map((term) => scores.get(term) ?? 0));
	// A skill named `model` must not match every ticket for its `**Model:**` field name, nor one
	// named `npm` for the `npm test` its Verify line runs: a command is no prose.
	const prose = head === undefined ? undefined : withoutFieldLabels(withoutVerify(head));

	const scored = [];
	groups.forEach((group, index) => {
		const shared = new Map();
		const skills = [];
		group.skills.forEach((skill, at) => {
			const { name, all } = info.get(skill.path);
			const scores = new Map(terms.filter((term) => all.has(term)).map((term) => [term, weight(term) * (name.has(term) ? 2 : 1)]));
			const named = nameInHead(skill.name, prose, terms);
			if (scores.size === 0 && !named) return;
			for (const [term, score] of scores) shared.set(term, Math.max(shared.get(term) ?? 0, score));
			skills.push({ at, named, score: total(scores), entry: { name: skill.name, path: skill.path, matched: best(scores) } });
		});
		if (shared.size < 2 && !skills.some((skill) => skill.named)) return;
		// A skill named in the head comes first: its name may yield no term (`qa`, `code-review`),
		// so by score alone three other skills could fill the slots it qualified the group for.
		skills.sort((a, b) => Number(b.named) - Number(a.named) || b.score - a.score || a.at - b.at);
		scored.push({
			index,
			score: total(shared),
			entry: { group: group.name, by: "match", matched: best(shared), skills: skills.slice(0, MAX_GROUP_SKILLS).map((skill) => skill.entry) },
		});
	});
	return scored
		.sort((a, b) => b.score - a.score || a.index - b.index)
		.slice(0, limit)
		.map(({ entry, score }) => ({ ...entry, score }));
}

/** A group's skills that can be pointed at: not missing, with a path, each path once. */
function readableSkills(skills) {
	const seen = new Set();
	return (Array.isArray(skills) ? skills : []).filter((skill) => {
		if (!skill || skill.missing || typeof skill.path !== "string" || skill.path === "" || seen.has(skill.path)) return false;
		seen.add(skill.path);
		return true;
	});
}

/** A text without its `Verify:` lines: commands, not prose. Bold or not, in any letter case, as
 * `parseTicket` reads the field, and in an OpenSpec item's dashed sub-line form (`  - Verify:`),
 * as `parseTasks` reads it. */
function withoutVerify(text) {
	return String(text ?? "").replace(/^[ \t]*(?:-[ \t]*)?(?:\*\*)?Verify:(?:\*\*)?[^\n]*/gim, "");
}

/**
 * Whether a skill's name stands as a whole word in the head, in any letter case (a stopword name
 * never does). A name under 3 characters (`go`, `qa`) counts only as a whole backtick span,
 * `` `go` ``: in plain prose it is as often English ("let it go"), and the stopwords hold no word
 * that short. Without a head, a name among `terms`, which are never that short.
 *
 * Part of a path, a file name or a kebab-case word is not the name: `research` in
 * `.scratch/f/research.md`, `packages/research/x.js` or `research-notes` names a file or another
 * word. So a `/`, `.` or `-` next to it joins it to a longer word, but for a `.` that ends a sentence.
 */
function nameInHead(name, head, terms) {
	const word = String(name ?? "")
		.trim()
		.toLowerCase();
	if (word === "" || STOPWORDS.has(word)) return false;
	if (head === undefined) return terms.includes(word);
	const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern =
		word.length < 3 ? `\`${escaped}\`` : `(?<![\\p{L}\\p{M}\\p{N}_/.-])${escaped}(?![\\p{L}\\p{M}\\p{N}_/-]|\\.[\\p{L}\\p{M}\\p{N}])`;
	return new RegExp(pattern, "iu").test(head);
}

function sum(values) {
	let total = 0;
	for (const value of values) total += value;
	return total;
}

/**
 * The repo paths a ticket's head names (design §3.4, kind 1), in the order it names them, each
 * once, as root-relative paths with `/` separators.
 *
 * - Taken from backticked spans (each word of one, in bold too) and bare words; a `:line` (or
 *   `#L12`) suffix, sentence punctuation and the bold or italic markers around a bare word are
 *   left off; URLs and words with placeholders or globs (`<f>`, `*`) are skipped. A bare word
 *   with a `/` counts when it has a file extension, ends in `/` or starts with `/`, `./`, `../`
 *   or `~/` (so "and/or" does not); a word without `/` counts when it looks like a file name
 *   (`CONTEXT.md`).
 * - Kept only if it exists, resolves inside `root` (symlinks followed) and is not under `.git`;
 *   only files are kept (a directory is not dropped either: there is nothing to read).
 * - `dropped` counts the distinct words with a `/` that were not kept (`../../etc/passwd`,
 *   `~/.ssh`, a path that does not exist); a file-name word that does not exist is prose
 *   (`config.focus`, "Node.js") and is not counted.
 *
 * @param {string} head
 * @param {string} root
 * @returns {{ paths: string[], dropped: number }}
 */
export function namedPaths(head, root) {
	const base = resolve(root);
	let real = null;
	try {
		real = realpathSync(base);
	} catch {}
	const paths = [];
	const kept = new Set();
	const rejected = new Set();
	for (const { token, strong } of pathTokens(head)) {
		const rel = real === null ? null : existingPath(token, base, real);
		if (rel === null) {
			if (strong) rejected.add(token);
			continue;
		}
		// A directory is a fine path but nothing to read: no pointer, and not dropped either.
		if (kept.has(rel) || !isFile(resolve(base, rel))) continue;
		kept.add(rel);
		paths.push(rel);
	}
	return { paths, dropped: rejected.size };
}

/** Path-like words of a head, in order: `{ token, strong }`, strong when it has a `/`. */
function pathTokens(head) {
	const tokens = [];
	// A backtick span is always quoted, in bold too: a bare word ends at a backtick (`**`src/a.js`**:`).
	for (const match of String(head ?? "").matchAll(/`([^`\n]+)`|([^\s`]+)/g)) {
		const quoted = match[1] !== undefined;
		for (const piece of quoted ? match[1].split(/\s+/) : [withoutEmphasis(match[2])]) {
			// URLs, and paths with placeholders or globs (`.scratch/<f>/focus/<NN>.md`, `attempt-*`), name no one file.
			if (!piece || piece.includes("://") || /[<>*{}$…]/.test(piece)) continue;
			// `:` and `#` end a path here: `src/a.js:12`, `src/a.js#L12`.
			// Letters and digits of any script: `src/é.js` and `docs/дизайн.md` are one path each.
			for (const [raw] of piece.matchAll(/[\p{L}\p{M}\p{N}_.@+~/-]+/gu)) {
				const token = raw.replace(/\.+$/, "");
				if (token === "" || token === "/" || /^\/{2,}/.test(token)) continue;
				const last = token.split("/").pop();
				const fileName = /^[\p{L}\p{M}\p{N}_@+~-][\p{L}\p{M}\p{N}_.@+~-]*\.[A-Za-z][A-Za-z0-9]{0,9}$/u.test(last);
				if (!token.includes("/")) {
					if (fileName) tokens.push({ token, strong: false });
					continue;
				}
				if (quoted || fileName || token.endsWith("/") || /^(?:\.{1,2}|~)?\//.test(token)) tokens.push({ token, strong: true });
			}
		}
	}
	return tokens;
}

/**
 * A bare word without the markdown emphasis around it, trailing punctuation kept: `**src/a.js**:`
 * → `src/a.js:`, `__src/a.js__.` → `src/a.js.`. A `*` next to a `/` is a glob's and stays (`docs/**`,
 * a leading `**` before a `/`); `_` goes only in a pair, so `__tests__/a.js` and `_config.yml` stay.
 */
function withoutEmphasis(word) {
	return word
		.replace(/^\*+(?=[^*/])/, "")
		.replace(/(?<=[^*/])\*+(?=[^\w/*]*$)/, "")
		.replace(/^(_+)(?=[^_])(.*[^_/])\1(?=[^\w/]*$)/, "$2");
}

/** A path as root-relative with `/` separators when it lies inside root and outside `.git`
 * (by its text, no file system read); null otherwise, `~` paths included. */
function insidePath(path, base) {
	if (typeof path !== "string" || path === "" || path.startsWith("~")) return null;
	const rel = relative(base, resolve(base, path));
	if (!within(rel)) return null;
	return rel.split(sep).join("/");
}

/** {@link insidePath}, and the path exists with its real path (symlinks followed) inside the real root. */
function existingPath(path, base, real) {
	const rel = insidePath(path, base);
	if (rel === null) return null;
	let target;
	try {
		target = realpathSync(resolve(base, rel));
	} catch {
		return null;
	}
	return within(relative(real, target)) ? rel : null;
}

function isFile(path) {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Whether a relative path stays below its base (not the base itself) and never enters `.git`,
 * in any case: on a case-insensitive file system (macOS, Windows) `.GIT/config` is `.git/config`. */
function within(rel) {
	if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
	return !rel.split(sep).some((part) => part.toLowerCase() === ".git");
}

/** A root-relative path as a pointer shows it: `.scratch/` ones as absolute root paths. */
function pointerPath(path, root) {
	if (isAbsolute(path) || !(path === ".scratch" || path.startsWith(".scratch/"))) return path;
	return resolve(root, path);
}

/**
 * The ADRs a ticket's terms point at (design §3.4, kind 4), best first. An ADR qualifies with 2
 * or more distinct terms shared with the ticket, from its title and its first 600 characters;
 * its score counts a title term twice; ties keep the given order. A term that more than half of
 * the ADRs hold counts for none of them (with fewer than 2 ADRs nothing is that common).
 *
 * @param {string[]} terms
 * @param {{ path: string, title?: string, text?: string }[]} adrs
 * @returns {{ path: string, title: string, matched: string[], score: number }[]}
 */
export function rankDocs(terms, adrs) {
	const docs = (adrs ?? []).map((adr, index) => {
		const title = new Set(ticketTerms(adr.title ?? ""));
		return { adr, index, title, all: new Set([...title, ...ticketTerms(String(adr.text ?? "").slice(0, ADR_CHARS))]) };
	});
	const df = new Map();
	for (const { all } of docs) for (const term of all) df.set(term, (df.get(term) ?? 0) + 1);
	const common = (term) => docs.length >= 2 && df.get(term) > docs.length / 2;
	const wanted = [...new Set(terms)];
	const ranked = [];
	for (const doc of docs) {
		const shared = wanted.filter((term) => doc.all.has(term) && !common(term));
		if (shared.length < 2) continue;
		const weight = (term) => (doc.title.has(term) ? 2 : 1);
		ranked.push({
			index: doc.index,
			path: doc.adr.path,
			title: doc.adr.title ?? "",
			matched: [...shared].sort((a, b) => weight(b) - weight(a)),
			score: shared.reduce((total, term) => total + weight(term), 0),
		});
	}
	return ranked.sort((a, b) => b.score - a.score || a.index - b.index).map(({ index, ...doc }) => doc);
}

/**
 * The repo's ADRs as focus reads them: every `docs/adr/*.md` under `root` but a `README.md`, by
 * file name, each with its `#` title and its first 600 characters; `path` is root-relative. No
 * directory gives none; a file that cannot be read is skipped; a directory that cannot be read
 * throws (focus then fails open, design §3.12).
 *
 * @param {string} root
 * @returns {Promise<{ path: string, title: string, text: string }[]>}
 */
export async function readAdrs(root) {
	const dir = join(root, "docs", "adr");
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
		throw error;
	}
	const names = entries
		.filter((entry) => !entry.isDirectory() && /\.md$/i.test(entry.name) && !/^readme\.md$/i.test(entry.name))
		.map((entry) => entry.name)
		.sort();
	const adrs = [];
	for (const name of names) {
		let text;
		try {
			text = await readFile(join(dir, name), "utf8");
		} catch {
			continue;
		}
		adrs.push({ path: `docs/adr/${name}`, title: text.match(/^#[ \t]+(.+?)[ \t]*$/m)?.[1] ?? "", text: text.slice(0, ADR_CHARS) });
	}
	return adrs;
}

/** The `focus` block's matching fields, absent ones at their defaults; `focus: true` has none. */
function focusSettings(config) {
	const block = config?.focus && typeof config.focus === "object" ? config.focus : {};
	const count = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback);
	return {
		maxPointers: count(block.maxPointers, FOCUS_DEFAULTS.maxPointers),
		maxSkills: count(block.maxSkills, FOCUS_DEFAULTS.maxSkills),
		skills: typeof block.skills === "string" ? block.skills : FOCUS_DEFAULTS.skills,
	};
}

/**
 * The hash of what focus picks from (design §3.7): the first 8 hex characters of the sha1 of the
 * normalized head, the catalog's fingerprint (each group's skills: name, path, description and
 * whether missing), the ADR file names, the `focus` block's matching fields (`maxPointers`,
 * `maxSkills`, `skills`) and the focus version. A Status rewrite, a ticked box or a comment
 * leaves it as it was.
 *
 * @param {{ head: string, catalog?: { groups?: { name: string, skills?: { name: string, description?: string, path: string | null, missing?: boolean }[] }[] }, adrs?: { path: string }[], config?: Record<string, unknown> }} options
 * @returns {string}
 */
export function focusInputs({ head, catalog, adrs = [], config } = {}) {
	const groups = (catalog?.groups ?? []).map((group) => [
		group.name,
		(group.skills ?? []).map((skill) => [skill.name, skill.path, skill.description ?? "", Boolean(skill.missing)]),
	]);
	const text = JSON.stringify([FOCUS_VERSION, normalizeHead(head), groups, adrs.map((adr) => adr.path), focusSettings(config)]);
	return createHash("sha1").update(text).digest("hex").slice(0, 8);
}

/**
 * A ticket's focus by code (design §3.2-3.4), computed from its normalized head alone, so a
 * Status rewrite or a ticked box changes nothing.
 *
 * - `skills`: the groups of the ticket's `**Skills:**` line (`ticket.skills`, else read from the
 *   head), else none with `focus.skills: "off"`, else {@link matchSkills}, at most `focus.maxSkills`.
 * - `pointers`, in this order until `focus.maxPointers` (default 6): paths the head names (at
 *   most 4, by {@link namedPaths}), `symbolFiles` (at most 3), resolved `blockers` (at most 2),
 *   ADRs (at most 2, by {@link rankDocs}), `CONTEXT.md` when it exists. A path is pointed at once.
 *   `ticket`'s own file, spec and `research.md` are never pointed at: the prompt names them.
 *   A pointer into `.scratch/` is an absolute root path (a worktree's copy is stale); the rest
 *   are relative. Each `line` is at most 160 characters, its reason cut to fit.
 * - `dropped`: the named paths left out (missing, outside root or under `.git`).
 * - `inputs`: {@link focusInputs}.
 *
 * `blockers[].path`, `ticket.path` and `ticket.specPath` are tracker paths: absolute, or relative
 * to the process cwd, as the tracker joins them onto a relative `root` (`--dir <relative>`).
 * `symbolFiles` and the ADRs' paths are relative to `root`, as `git grep` and {@link readAdrs} give them.
 *
 * @param {{ head: string, root: string, catalog?: object, adrs?: { path: string, title?: string, text?: string }[], blockers?: { path: string, status?: string }[], symbolFiles?: (string | { path: string, words?: string[] })[], config?: Record<string, unknown>, ticket?: { path: string, specPath?: string, skills?: string[] } }} options
 */
export function buildFocus({ head, root, catalog, adrs = [], blockers = [], symbolFiles = [], config = {}, ticket } = {}) {
	const settings = focusSettings(config);
	const text = normalizeHead(head);
	const terms = ticketTerms(text);
	// The ticket's own Skills line: an OpenSpec head holds proposal.md, whose `Skills:` line is no field.
	const ticketSkills = Array.isArray(ticket?.skills) ? ticket.skills : parseTicket(text).skills;
	const skills =
		settings.skills === "off" && ticketSkills.length === 0 ? [] : matchSkills(terms, catalog, { max: settings.maxSkills, ticketSkills, head: text });

	const base = resolve(root);
	const known = new Set(promptPaths(ticket));
	const taken = new Set();
	const pointers = [];
	/** Adds one pointer when there is room and its path is new; whether it did. */
	const add = (kind, rel, why) => {
		const abs = resolve(base, rel);
		if (pointers.length >= settings.maxPointers || taken.has(abs) || known.has(abs)) return false;
		const path = pointerPath(rel, base);
		const line = pointerLine(LABELS[kind], path, why);
		if (line === null) return false;
		taken.add(abs);
		pointers.push({ kind, path, why, line });
		return true;
	};
	const addEach = (items, cap, kind) => {
		let added = 0;
		for (const [rel, why] of items) {
			if (added >= cap) break;
			if (rel !== null && add(kind, rel, why)) added++;
		}
	};

	const named = namedPaths(text, base);
	addEach(
		named.paths.map((rel) => [rel, "named in the ticket"]),
		MAX_NAMED,
		"named",
	);
	addEach(
		symbolFiles.map((item) => {
			const { path, words = [] } = typeof item === "string" ? { path: item } : (item ?? {});
			return [insidePath(path, base), symbolReason(words)];
		}),
		MAX_SYMBOLS,
		"symbol",
	);
	addEach(
		blockers
			.filter((blocker) => blocker?.status === RESOLVED)
			.map((blocker) => [trackerPath(blocker.path, base), "resolved blocker; its Comments say what was learned"]),
		MAX_BLOCKERS,
		"blocker",
	);
	addEach(
		rankDocs(terms, adrs).map((adr) => [insidePath(adr.path, base), `ADR: ${adr.matched.slice(0, 3).join(", ")}`]),
		MAX_ADRS,
		"adr",
	);
	if (existsSync(join(base, "CONTEXT.md"))) add("vocabulary", "CONTEXT.md", "");

	// The raw head: `focusInputs` normalizes it, so this is what `focusInputs({ head })` gives for it.
	return { skills, pointers, dropped: named.dropped, inputs: focusInputs({ head, catalog, adrs, config }) };
}

/**
 * The absolute paths a shift prompt already names for a ticket: the ticket, its spec, its
 * research.md. Its paths are the tracker's, so they resolve against the process cwd, not the root.
 */
function promptPaths(ticket) {
	if (typeof ticket?.path !== "string" || ticket.path === "") return [];
	const spec = ticket.specPath ?? join(dirname(dirname(ticket.path)), "spec.md");
	return [ticket.path, spec, join(dirname(spec), "research.md")].map((path) => resolve(path));
}

/**
 * A tracker's path as {@link insidePath} gives it. The tracker joins its paths onto the root as
 * given (`join(root, ".scratch", …)`), so with `--dir <relative>` they are relative to the process
 * cwd, not to the root: they resolve against the cwd before they are made root-relative.
 */
function trackerPath(path, base) {
	if (typeof path !== "string" || path === "" || path.startsWith("~")) return null;
	return insidePath(resolve(path), base);
}

/** At most this many backticked identifiers are looked up for symbol pointers (design §3.4, kind 2). */
const MAX_SYMBOL_WORDS = 5;

/**
 * The identifiers a ticket's head names in backticks, for symbol pointers (design §3.4, kind 2):
 * in the order it names them, each once, at most 5, its Comments left out.
 *
 * - A backtick span counts when it is one identifier (letters, digits, `_` and `$`, not starting
 *   with a digit, 3 or more characters), a trailing `()` left off, that looks like code: an inner
 *   capital (`runShift`, `FocusPointer`, `HTTPServer`), or a `_` or `$` between its characters
 *   (`MAX_LINE`, `ticket_head`).
 * - A plain word (`on`, `focus`, `README`) is left out: `git grep -w` finds it in most files, so
 *   it would point at files that say nothing about the ticket. Paths and file names are not
 *   identifiers: they are named paths (kind 1).
 *
 * @param {string} head
 * @returns {string[]}
 */
export function symbolWords(head) {
	const words = [];
	for (const [, span] of normalizeHead(head).matchAll(/`([^`\n]+)`/g)) {
		const word = span.trim().replace(/\(\)$/, "");
		if (word.length < 3 || !/^[A-Za-z_$][\w$]*$/.test(word) || !/[a-z\d][A-Z]|[A-Z]{2}[a-z]|[A-Za-z\d][_$][A-Za-z\d]/.test(word)) continue;
		if (words.includes(word)) continue;
		words.push(word);
		if (words.length >= MAX_SYMBOL_WORDS) break;
	}
	return words;
}

/**
 * What a focus found, as the `- Focus:` report line and the dry-run `focus=` column say it after
 * the arm's label: `<label> · <n> pointers · skills <groups|none>`, or `<label> · nothing found`.
 *
 * @param {{ skills: { group: string }[], pointers: unknown[] }} focus
 * @param {string} label the arm as a report line writes it (`on`, `shadow (ticket)`, `control`, …)
 * @returns {string}
 */
export function focusSummary(focus, label) {
	if (!focus.pointers.length && !focus.skills.length) return `${label} · nothing found`;
	const groups = focus.skills.map((entry) => entry.group).join(", ") || "none";
	return `${label} · ${focus.pointers.length} pointers · skills ${groups}`;
}

/** The reason of a symbol pointer: the identifiers grep found it by, when known. */
function symbolReason(words) {
	const names = (Array.isArray(words) ? words : []).filter((word) => typeof word === "string" && word !== "").slice(0, 3);
	return names.length ? `defines or uses ${names.map((word) => `\`${word}\``).join(", ")}` : "defines or uses a name in the ticket";
}

/** `- <label>: <path> — <why>` within 160 characters, the reason cut (or left off) to fit; null when the path alone is too long. */
function pointerLine(label, path, why) {
	const base = `- ${label}: ${path}`;
	return fitLine(base, why, (text) => ` — ${text}`);
}

/** `- Skill: <name> — <path> (<why>)` within 160 characters, as {@link pointerLine}. */
function skillLine(name, path, why) {
	return fitLine(`- Skill: ${oneLine(name)} — ${path}`, why, (text) => ` (${text})`);
}

/** `base` plus `wrap(why)` within 160 characters: `why` cut to the room left, or left off when that room is too small. */
function fitLine(base, why, wrap) {
	if (base.length > MAX_LINE) return null;
	if (!why) return base;
	const whole = base + wrap(why);
	if (whole.length <= MAX_LINE) return whole;
	const room = MAX_LINE - base.length - wrap("").length;
	return room >= MIN_REASON ? base + wrap(cut(why, room)) : base;
}

/**
 * The focus as lines for one shift's prompt (design §3.3, §3.5), unindented, at most `maxChars`
 * characters joined by newlines (default 1200): its skills, then its pointers, in order.
 *
 * - On a restricted route (`route.skills.restricted`) a group the route does not grant
 *   (`route.skills.groups`) is left out: focus never widens a tier.
 * - A skill that a group the route preloads (`route.skills.preloadGroups`) lists says "already
 *   in your instructions", whichever group lists it first; any other says "read it before you
 *   start". Only the skills the focus lists for a group are known here: a preloaded group that did
 *   not match, or that lists other skills, marks nothing.
 * - A `.scratch/` pointer is an absolute path under `root`.
 *
 * @param {{ skills: { group: string, skills: { name: string, path: string }[] }[], pointers: { kind: string, path: string, why: string }[] }} focus
 * @param {{ skills?: { restricted?: boolean, groups?: string[], preloadGroups?: string[] } } | undefined} route
 * @param {{ root: string, maxChars?: number }} options
 * @returns {string[]}
 */
export function focusLines(focus, route, { root, maxChars = MAX_PROMPT_CHARS } = {}) {
	const routeSkills = route?.skills ?? {};
	const granted = new Set(routeSkills.groups ?? []);
	const preloaded = new Set(routeSkills.preloadGroups ?? []);
	const shown = (focus?.skills ?? []).filter((entry) => !routeSkills.restricted || granted.has(entry.group));
	// By path, not by the group that lists a skill first: a skill a preloaded group holds is in the
	// shift's instructions though a group listed before it holds it too.
	const inInstructions = new Set(shown.filter((entry) => preloaded.has(entry.group)).flatMap((entry) => (entry.skills ?? []).map((skill) => skill.path)));
	const lines = [];
	const seen = new Set();
	for (const entry of shown) {
		for (const skill of entry.skills ?? []) {
			if (seen.has(skill.path)) continue;
			seen.add(skill.path);
			const why = inInstructions.has(skill.path) ? "already in your instructions" : "read it before you start";
			const line = skillLine(skill.name, skill.path, why);
			if (line !== null) lines.push(line);
		}
	}
	for (const pointer of focus?.pointers ?? []) {
		const line = pointerLine(LABELS[pointer.kind] ?? "Read", root ? pointerPath(pointer.path, root) : pointer.path, pointer.why);
		if (line !== null) lines.push(line);
	}
	const kept = [];
	let size = 0;
	for (const line of lines) {
		const next = size + (kept.length ? 1 : 0) + line.length;
		if (next > maxChars) break;
		kept.push(line);
		size = next;
	}
	return kept;
}

/**
 * The focus file's text (design §3.5): a frontmatter block (`shiftwork-focus: 1`, the ticket,
 * `inputs`, the `arm` when given, the skill groups, the pointer count and `dropped`), a heading,
 * one sentence, then a line per skill (with what matched it) and per pointer. The same focus
 * always gives the same text.
 *
 * A focus that holds a focus call's record (`focus.approach`, from {@link mergeFocus}, design
 * §3.14) adds `approach-by`, `approach-inputs` and `approach-skills` to the frontmatter, plus
 * `approach: none (<why>)` when the call wrote nothing usable, the longer sentence naming the
 * focus call, and a `## Approach` section with the approach line before the skills and pointers.
 * A read of the call's is marked `(focus call)` after its path (its `line`).
 *
 * The text is at most `maxBytes` UTF-8 bytes (default 2048; 3072 for a file with an approach):
 * past it, whole lines go from the end of the pointer list, then from the end of the skill list,
 * so the lines kept are always a prefix of the uncapped ones. The frontmatter (which still counts
 * every skill group and pointer of the focus), the heading, the sentence and the approach always
 * stay, even when they alone are over the cap.
 *
 * @param {{ skills: { group: string, by: string, skills: { name: string, path: string, matched: string[] }[] }[], pointers: { line: string }[], dropped: number, inputs: string, approach?: { by: string, inputs: string, skills: string[], text?: string | null, none?: string } }} focus
 * @param {{ ticket?: { feature?: string, number?: string, title?: string }, arm?: string, maxBytes?: number }} [options]
 * @returns {string}
 */
export function formatFocusFile(focus, { ticket, arm, maxBytes } = {}) {
	const record = focus.approach && typeof focus.approach === "object" ? focus.approach : null;
	const text = record && typeof record.text === "string" && record.text !== "" ? oneLine(record.text) : null;
	const fallback = text ? MAX_FILE_BYTES_WITH_APPROACH : MAX_FILE_BYTES;
	const cap = typeof maxBytes === "number" && maxBytes >= 0 ? maxBytes : fallback;
	const id = `${ticket?.feature ?? ""}/${ticket?.number ?? ""}`;
	const title = oneLine(ticket?.title ?? "");
	const lines = [];
	const seen = new Set();
	for (const entry of focus.skills) {
		for (const skill of entry.skills) {
			if (seen.has(skill.path)) continue;
			seen.add(skill.path);
			const why =
				entry.by === "ticket"
					? "the ticket's Skills line"
					: entry.by === "call"
						? "picked by the focus call"
						: skill.matched.length
							? `matched: ${skill.matched.slice(0, 3).join(", ")}`
							: "named in the ticket";
			const line = skillLine(skill.name, skill.path, why);
			if (line !== null) lines.push(line);
		}
	}
	lines.push(...focus.pointers.map((pointer) => pointer.line));
	const approachFields = record
		? [
				`approach-by: ${oneLine(record.by)}`,
				`approach-inputs: ${oneLine(record.inputs)}`,
				`approach-skills: [${(record.skills ?? []).map(oneLine).join(", ")}]`,
				...(text ? [] : [`approach: none (${oneLine(record.none) || "nothing usable"})`]),
			]
		: [];
	const top = `${[
		"---",
		"shiftwork-focus: 1",
		`ticket: ${id}`,
		`inputs: ${focus.inputs}`,
		...(arm ? [`arm: ${oneLine(arm)}`] : []),
		`skills: [${focus.skills.map((entry) => entry.group).join(", ")}]`,
		`pointers: ${focus.pointers.length}`,
		`dropped: ${focus.dropped}`,
		...approachFields,
		"---",
		cut(`# Focus — ${id}${title ? `: ${title}` : ""}`, MAX_LINE),
		record ? FOCUS_FILE_CALL_NOTE : FOCUS_FILE_NOTE,
		"",
		...(text ? ["## Approach", text, ""] : []),
	].join("\n")}\n`;
	if (lines.length === 0) return `${top}Nothing found.\n`;
	// The longest run of lines from the start that fits: the pointers' end goes first, then the skills'.
	let size = Buffer.byteLength(top);
	const kept = [];
	for (const line of lines) {
		const next = size + Buffer.byteLength(line) + 1;
		if (next > cap) break;
		kept.push(line);
		size = next;
	}
	return top + kept.map((line) => `${line}\n`).join("");
}

/**
 * The markers in a focus call's whole text (design §3.14), in order: a marker quoted in a code
 * block or a backtick span is not one. `approaches` are the `text` of each
 * `<shiftwork:approach text="…"/>` as written, line breaks included (an approach whose text holds a
 * quote is read leniently, as advice notes are); `reads` each `<shiftwork:read path="…" why="…"/>`;
 * `skills` the `group` of each `<shiftwork:skill group="…"/>`. `markers` counts them all.
 *
 * @param {string} text
 * @returns {{ approaches: string[], reads: { path: string, why: string }[], skills: string[], markers: number }}
 */
export function parseFocusCall(text) {
	const source = String(text ?? "");
	const quoted = codeRanges(source);
	const within = (ranges, index) => ranges.some(([start, end]) => index >= start && index < end);
	const found = [];
	const read = [];
	for (const match of source.matchAll(CALL_MARKER)) {
		read.push([match.index, match.index + match[0].length]);
		if (within(quoted, match.index)) continue;
		const attributes = Object.fromEntries([...match[2].matchAll(CALL_ATTRIBUTE)].map((m) => [m[1].toLowerCase(), m[2]]));
		found.push({ index: match.index, kind: match[1].toLowerCase(), attributes });
	}
	const openings = [...source.matchAll(CALL_OPENING)].map((match) => match.index);
	openings.forEach((index, i) => {
		if (within(read, index) || within(quoted, index)) return;
		const end = Math.min(openings[i + 1] ?? source.length, index + MAX_LENIENT_MARKER);
		const match = source.slice(index, end).match(LENIENT_APPROACH);
		if (match) found.push({ index, kind: "approach", attributes: { text: match[2].replaceAll(`\\${match[1]}`, match[1]) } });
	});
	found.sort((a, b) => a.index - b.index);
	const approaches = [];
	const reads = [];
	const skills = [];
	for (const { kind, attributes } of found) {
		if (kind === "approach" && typeof attributes.text === "string") approaches.push(attributes.text);
		else if (kind === "read" && typeof attributes.path === "string") reads.push({ path: attributes.path, why: attributes.why ?? "" });
		else if (kind === "skill" && typeof attributes.group === "string") skills.push(attributes.group);
	}
	return { approaches, reads, skills, markers: approaches.length + reads.length + skills.length };
}

/**
 * A focus call's markers, validated (design §3.14):
 *
 * - `approach`: the first approach marker only, flattened to one line and cut to 600 characters;
 *   null when there is none (`why`: `no markers`, or `no approach marker` beside reads or skills),
 *   when it is empty, when it begins with `#` (`why`: `begins with #`) or when it fails
 *   `quarantined(text, { approach: true })` (`quarantined: true`, `why`: `quarantined`).
 * - `reads`: by {@link namedPaths}' rules (an existing file inside `root`, not under `.git`, a
 *   `:line` suffix left off; a `.scratch/` path made absolute), each once, at most 6. Each `why`
 *   is flattened, replaced by `named by the focus call` when it is empty, begins with `#` or fails
 *   the full quarantine, then cut to 80 characters.
 * - `skills`: groups the catalog has (a leading `+` left off), each once, at most 2.
 *
 * @param {{ approaches?: string[], reads?: { path: string, why?: string }[], skills?: string[] } | null | undefined} parsed
 * @param {{ root: string, catalog?: { groups?: { name: string }[] } }} options
 * @returns {{ approach: string | null, quarantined: boolean, why?: string, reads: { path: string, why: string }[], skills: string[] }}
 */
export function validateFocusCall(parsed, { root, catalog } = {}) {
	const approaches = Array.isArray(parsed?.approaches) ? parsed.approaches : [];
	const reads = validReads(parsed?.reads, root);
	const skills = validSkills(parsed?.skills, catalog);
	const result = { approach: null, quarantined: false, reads, skills };
	if (approaches.length === 0) return { ...result, why: parsed?.reads?.length || parsed?.skills?.length ? "no approach marker" : "no markers" };
	const flat = oneLine(approaches[0]);
	if (flat === "") return { ...result, why: "empty approach" };
	if (flat.startsWith("#")) return { ...result, why: "begins with #" };
	if (quarantined(flat, { approach: true })) return { ...result, quarantined: true, why: "quarantined" };
	return { ...result, approach: cut(flat, MAX_APPROACH) };
}

/** A focus call's reads by {@link namedPaths}' rules, at most 6, each with its reason made safe. */
function validReads(reads, root) {
	const base = resolve(root ?? ".");
	let real = null;
	try {
		real = realpathSync(base);
	} catch {
		return [];
	}
	const kept = [];
	const seen = new Set();
	for (const read of Array.isArray(reads) ? reads : []) {
		if (kept.length >= MAX_CALL_READS) break;
		// `src/a.js:12` and `src/a.js#L12` name `src/a.js`.
		const path = typeof read?.path === "string" ? read.path.trim().replace(/(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)$/, "") : "";
		if (path === "" || path.includes("://")) continue;
		const rel = existingPath(path, base, real);
		if (rel === null || seen.has(rel) || !isFile(resolve(base, rel))) continue;
		seen.add(rel);
		kept.push({ path: pointerPath(rel, base), why: readReason(read.why) });
	}
	return kept;
}

/** A read's reason on one line, at most 80 characters: `named by the focus call` in place of one that is empty, a heading or quarantined. */
function readReason(why) {
	const flat = oneLine(why);
	return cut(flat === "" || flat.startsWith("#") || quarantined(flat) ? CALL_READ_WHY : flat, MAX_READ_WHY);
}

/** A focus call's skill picks the catalog has, each once, at most 2. */
function validSkills(skills, catalog) {
	const names = new Set((catalog?.groups ?? []).map((group) => group?.name).filter((name) => typeof name === "string"));
	const kept = [];
	for (const pick of Array.isArray(skills) ? skills : []) {
		const name = typeof pick === "string" ? pick.trim().replace(/^\+/, "") : "";
		if (!names.has(name) || kept.includes(name)) continue;
		kept.push(name);
		if (kept.length >= MAX_CALL_SKILLS) break;
	}
	return kept;
}

/**
 * The code focus with a focus call's record merged in (design §3.14).
 *
 * - `pointers`: the call's reads first (kind `call`, their file line marked `(focus call)`), then the
 *   code pointers not already named, up to `focus.maxPointers`. The ticket's own file, spec and
 *   research.md are never pointed at.
 * - `skills`, first match wins: the ticket's `**Skills:**` line (`ticketSkills`, else `ticket.skills`,
 *   else read from `head`); none with `focus.skills: "off"`; the call's picks that have readable skills, at most
 *   `focus.maxSkills`, each with at most 3 of them; else the code focus's (matching).
 * - `approach`: the record itself (`by`, `inputs`, the call's validated `skills`, the approach
 *   `text` or `none`), for {@link formatFocusFile}.
 *
 * No `call` gives the code focus as it is.
 *
 * @param {{ skills: object[], pointers: { kind: string, path: string, why: string, line: string }[], dropped: number, inputs: string }} codeFocus
 * @param {{ by: string, inputs: string, approach?: string | null, none?: string, reads?: { path: string, why: string }[], skills?: string[] } | null | undefined} call
 * @param {{ config?: Record<string, unknown>, catalog?: object, ticketSkills?: string[], head?: string, root: string, ticket?: { path: string, specPath?: string, skills?: string[] } }} options
 */
export function mergeFocus(codeFocus, call, { config, catalog, ticketSkills, head, root, ticket } = {}) {
	if (!call) return codeFocus;
	const settings = focusSettings(config);
	const base = resolve(root ?? ".");
	const known = new Set(promptPaths(ticket));
	const taken = new Set();
	const pointers = [];
	const reads = Array.isArray(call.reads) ? call.reads : [];
	for (const read of reads) {
		if (pointers.length >= settings.maxPointers) break;
		const abs = resolve(base, read.path);
		if (taken.has(abs) || known.has(abs)) continue;
		const line = pointerLine("Read", `${read.path} ${CALL_MARK}`, read.why);
		if (line === null) continue;
		taken.add(abs);
		pointers.push({ kind: "call", path: read.path, why: read.why, line });
	}
	for (const pointer of codeFocus.pointers) {
		if (pointers.length >= settings.maxPointers) break;
		const abs = resolve(base, pointer.path);
		if (taken.has(abs)) continue;
		taken.add(abs);
		pointers.push(pointer);
	}
	const own = Array.isArray(ticketSkills) ? ticketSkills : Array.isArray(ticket?.skills) ? ticket.skills : parseTicket(normalizeHead(head ?? "")).skills;
	const picks = Array.isArray(call.skills) ? call.skills : [];
	let skills = codeFocus.skills;
	if (own.length === 0 && settings.skills !== "off" && picks.length > 0) {
		const groups = (catalog?.groups ?? []).map((group) => ({ name: group.name, skills: readableSkills(group.skills) }));
		const picked = picks
			.map((name) => groups.find((group) => group.name === name))
			.filter((group) => group && group.skills.length > 0)
			.slice(0, settings.maxSkills)
			.map((group) => ({
				group: group.name,
				by: "call",
				matched: [],
				score: 0,
				skills: group.skills.slice(0, MAX_GROUP_SKILLS).map((skill) => ({ name: skill.name, path: skill.path, matched: [] })),
			}));
		if (picked.length > 0) skills = picked;
	}
	const text = typeof call.approach === "string" && call.approach !== "" ? call.approach : null;
	return {
		...codeFocus,
		skills,
		pointers,
		approach: { by: call.by ?? "", inputs: call.inputs ?? "", skills: [...picks], text, ...(text ? {} : { none: call.none ?? "nothing usable" }) },
	};
}

/**
 * A focus call's record as an earlier claim stored it in the focus file (design §3.14), validated
 * again: `approach-by`, `approach-inputs`, `approach-skills` and `approach: none (<why>)` from the
 * frontmatter, the line under `## Approach`, and the `(focus call)` read lines. The approach and
 * the reads pass {@link validateFocusCall}'s rules once more, each skill pick against the current
 * catalog; whatever fails is dropped. Null when the file holds no record (no `approach-inputs`).
 * Code pointers are never read back.
 *
 * @param {string | null | undefined} text the focus file on disk
 * @param {{ root: string, catalog?: { groups?: { name: string }[] } }} options
 * @returns {null | { by: string, inputs: string, approach: string | null, none?: string, reads: { path: string, why: string }[], skills: string[] }}
 */
export function readFocusCache(text, { root, catalog } = {}) {
	const source = String(text ?? "").replace(/\r\n/g, "\n");
	const front = source.match(/^---\n([\s\S]*?)\n---\n/);
	if (!front) return null;
	const field = (name) => front[1].match(new RegExp(`^${name}:[ \\t]*(.*)$`, "m"))?.[1].trim();
	const inputs = field("approach-inputs");
	if (!inputs || !/^[0-9a-f]{8}$/.test(inputs)) return null;
	const picks = (field("approach-skills") ?? "").match(/^\[(.*)\]$/)?.[1].split(",").map((name) => name.trim()).filter(Boolean) ?? [];
	const none = field("approach")?.match(/^none \((.*)\)$/)?.[1];
	const body = source.slice(front[0].length);
	const approach = none === undefined ? body.match(/^## Approach\n+([^\n]+)/m)?.[1] : undefined;
	const reads = [];
	for (const line of body.split("\n")) {
		const match = line.match(/^- Read: (.+?) \(focus call\)(?: — (.*))?$/);
		if (match) reads.push({ path: match[1], why: match[2] ?? "" });
	}
	const checked = validateFocusCall({ approaches: approach === undefined ? [] : [approach], reads, skills: picks }, { root, catalog });
	return {
		by: field("approach-by") ?? "",
		inputs,
		approach: checked.approach,
		...(checked.approach ? {} : { none: none ?? checked.why }),
		reads: checked.reads,
		skills: checked.skills,
	};
}

/**
 * Whether `key` falls in a sample of `fraction` (0 to 1) of all keys: a stable FNV-1a hash of
 * the key, so one key always gets the same answer. 0 (or less, or not a number) never samples;
 * 1 (or more, or absent) always does.
 *
 * @param {string} key
 * @param {number} [fraction]
 * @returns {boolean}
 */
export function inSample(key, fraction = 1) {
	const share = Number(fraction);
	if (!(share > 0)) return false;
	if (share >= 1) return true;
	return fnv1a(String(key)) / 2 ** 32 < share;
}

/** The ticket-line values the arm reads (any case); any other value is ignored, as if absent. */
const ARM_VALUES = new Set(["on", "off", "shadow"]);

/** Ticket types focus leaves out when its block does not say: their work is git or prose. */
const DEFAULT_SKIP_TYPES = ["git", "docs"];

/**
 * The arm of a ticket for focus or the advisor: one precedence rule for both (design §3.1).
 * Pure; `focusArm` and `advisorArm` give it their block, the ticket's line and their filter.
 *
 * 1. No block, `enabled` not true (`--no-focus` sets `focus: false`): `off`, whatever the ticket says.
 * 2. The ticket line is `off`: `off (ticket)`.
 * 3. `filtered` (why a filter leaves the ticket out, as `type docs`): `off (<filtered>)`.
 * 4. The ticket line is `on`: `on (ticket)`, over `sample` and `shadow`.
 * 5. The ticket line is `shadow`: `shadow (ticket)`.
 * 6. `sampleKey` outside `inSample(sampleKey, block.sample)`: `control`.
 * 7. `block.shadow`: `shadow`.
 * 8. Otherwise `on`.
 *
 * `source` says who decided: the block (`config`), the ticket's line, a `filter` or the `sample`.
 * `label` is the arm as a report line writes it. A ticket value other than on, off and shadow
 * is ignored and comes back as `ignored`. `true` reads as an enabled block with no other field
 * (a raw config's shorthand); `false`, null and a non-object as no block.
 *
 * @param {{ block?: unknown, own?: string, filtered?: string | null | false, sampleKey?: string }} options
 * @returns {{ arm: "off" | "on" | "shadow" | "control", source: "config" | "ticket" | "filter" | "sample", label: string, reason?: string, ignored?: string }}
 */
export function armOf({ block, own, filtered, sampleKey = "" } = {}) {
	const settings = block === true ? { enabled: true } : block && typeof block === "object" ? block : {};
	const raw = typeof own === "string" ? own.trim() : "";
	const line = ARM_VALUES.has(raw.toLowerCase()) ? raw.toLowerCase() : undefined;
	const ignored = raw !== "" && line === undefined ? { ignored: raw } : {};
	const result = (arm, source, label = arm, extra = {}) => ({ arm, source, label, ...extra, ...ignored });

	if (settings.enabled !== true) return result("off", "config");
	if (line === "off") return result("off", "ticket", "off (ticket)");
	if (filtered) return result("off", "filter", `off (${filtered})`, { reason: String(filtered) });
	if (line === "on") return result("on", "ticket", "on (ticket)");
	if (line === "shadow") return result("shadow", "ticket", "shadow (ticket)");
	if (!inSample(sampleKey, settings.sample ?? 1)) return result("control", "sample");
	if (settings.shadow === true) return result("shadow", "config");
	return result("on", "config");
}

/**
 * A ticket's focus arm (design §3.1): {@link armOf} over `config.focus`, the ticket's
 * `**Focus:**` line and the block's filters, sampled by `focus:<feature>/<NN>`.
 *
 * - `skipTypes` (default `["git", "docs"]`) leaves out a ticket of that type: `off (type docs)`.
 * - A non-empty `features` leaves out a ticket of any other feature: `off (feature <f>)`.
 * - Plan and research tickets are not left out: they get pointers too.
 *
 * `type` is the effective type, `ticket.type ?? classification?.type ?? config.defaultType` (the
 * planner's order); without it, the ticket's own type, else `config.defaultType`.
 *
 * @param {Record<string, unknown> | undefined} config
 * @param {{ feature?: string, number?: string, type?: string, focus?: string } | undefined} ticket
 * @param {string} [type]
 */
export function focusArm(config, ticket, type) {
	const block = config?.focus;
	const settings = block && typeof block === "object" ? block : {};
	const effective = type ?? ticket?.type ?? config?.defaultType;
	const skipTypes = Array.isArray(settings.skipTypes) ? settings.skipTypes : DEFAULT_SKIP_TYPES;
	const features = Array.isArray(settings.features) ? settings.features : [];
	let filtered = null;
	if (effective !== undefined && skipTypes.includes(effective)) filtered = `type ${effective}`;
	else if (features.length > 0 && !features.includes(ticket?.feature)) filtered = `feature ${ticket?.feature ?? "none"}`;
	return armOf({ block, own: ticket?.focus, filtered, sampleKey: `focus:${ticket?.feature ?? ""}/${ticket?.number ?? ""}` });
}

/** The 32-bit FNV-1a hash of a string's UTF-8 bytes. */
function fnv1a(text) {
	let hash = 0x811c9dc5;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

function oneLine(text) {
	return String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * At most `max` characters (UTF-16 code units, as `length` counts them): a longer text ends in "…"
 * within the limit. A surrogate pair (an emoji) is never cut in half: its lone high half would be
 * written as U+FFFD, and a file's bytes would never equal its text.
 */
function cut(text, max) {
	return text.length > max ? `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…` : text;
}
