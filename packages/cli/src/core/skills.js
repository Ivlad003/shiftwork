import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** The longest description the catalog keeps, in characters. */
const MAX_DESCRIPTION = 300;

/** A top-level `key: value` line of a frontmatter block (no indent). */
const KEY_LINE = /^([A-Za-z_][\w.-]*)[ \t]*:(?:[ \t]+(.*))?[ \t]*$/;

/** A block scalar header: `|` or `>`, with optional chomping (`+`/`-`) and indentation digit in either order. */
const BLOCK_HEADER = /^([|>])([+-]?)([1-9]?)([+-]?)[ \t]*(?:#.*)?$/;

/**
 * The top-level string fields of a SKILL.md frontmatter block (`---` … `---`): single-line
 * values, plain values continued on indented lines, `"…"` / `'…'` quoted values, and `>` / `|`
 * block values (with chomping and indentation indicators). A block value never ends in a
 * newline. Nested mappings and lists are skipped. Text without a frontmatter block gives `{}`.
 * No YAML parser: the subset skills use.
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseSkillFrontmatter(text) {
	const lines = String(text ?? "")
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.split("\n");
	if (!/^---[ \t]*$/.test(lines[0] ?? "")) return {};
	const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line));
	if (end < 0) return {};
	const body = lines.slice(1, end);

	const fields = {};
	for (let i = 0; i < body.length; i++) {
		const match = KEY_LINE.exec(body[i]);
		if (!match) continue;
		// A value goes on over the blank and indented lines that follow its key.
		let last = i;
		for (let j = i + 1; j < body.length && (body[j].trim() === "" || /^[ \t]/.test(body[j])); j++) {
			if (body[j].trim() !== "") last = j;
		}
		const value = scalar((match[2] ?? "").trim(), body.slice(i + 1, last + 1));
		if (value !== undefined) fields[match[1]] = value;
		i = last;
	}
	return fields;
}

/** One frontmatter value from its first line and its continuation lines; undefined for a nested mapping or list. */
function scalar(first, more) {
	const block = BLOCK_HEADER.exec(first);
	if (block) return blockScalar(block[1], Number(block[3]) || 0, more);
	if (first === "") {
		// `key:` alone: a nested mapping or list below it, or a value that starts on the next line.
		if (more.length === 0) return "";
		if (/^[ \t]+(?:- |-$|[\w.-]+[ \t]*:(?:[ \t]|$))/.test(more.find((line) => line.trim() !== ""))) return undefined;
		return scalar(more[0].trim(), more.slice(1));
	}
	if (first.startsWith('"') || first.startsWith("'")) {
		// A quoted value broken over lines folds each line break into a space.
		return unquote([first, ...more.map((line) => line.trim())].join(" "));
	}
	return [first, ...more.map((line) => line.trim())]
		.map((line) => line.replace(/(?:^|[ \t]+)#.*$/, ""))
		.filter(Boolean)
		.join(" ")
		.trim();
}

/** A `|` (literal: line breaks kept) or `>` (folded: lines joined by spaces, a blank line a break) block value. */
function blockScalar(style, indicator, lines) {
	const indent = indicator || Math.min(...lines.filter((line) => line.trim() !== "").map((line) => line.match(/^[ \t]*/)[0].length));
	const content = lines.map((line) => (line.trim() === "" ? "" : line.slice(Number.isFinite(indent) ? indent : 0)));
	if (style === "|") return content.join("\n").replace(/\n+$/, "");
	let out = "";
	for (const line of content) {
		if (line === "") out += "\n";
		else out += out === "" || out.endsWith("\n") ? line : ` ${line}`;
	}
	return out.replace(/\n+$/, "");
}

const ESCAPES = { n: "\n", t: "\t", r: "\r", 0: "\0", '"': '"', "\\": "\\", "/": "/", " ": " " };

/** The text of a `"…"` (backslash escapes) or `'…'` (`''` for a quote) value; an unclosed quote keeps the rest. */
function unquote(text) {
	const quote = text[0];
	let out = "";
	for (let i = 1; i < text.length; i++) {
		const c = text[i];
		if (quote === "'" && c === "'") {
			if (text[i + 1] === "'") {
				out += "'";
				i++;
				continue;
			}
			return out;
		}
		if (quote === '"' && c === '"') return out;
		if (quote === '"' && c === "\\" && i + 1 < text.length) {
			const next = text[++i];
			const hex = { x: 2, u: 4, U: 8 }[next] ?? 0;
			const digits = text.slice(i + 1, i + 1 + hex);
			const code = hex && digits.length === hex && /^[0-9a-fA-F]+$/.test(digits) ? Number.parseInt(digits, 16) : NaN;
			if (code <= 0x10ffff) {
				out += String.fromCodePoint(code);
				i += hex;
			} else out += ESCAPES[next] ?? next;
			continue;
		}
		out += c;
	}
	return out;
}

/**
 * The skill catalog: every configured skill group, in config order, with each of its skills'
 * name and description read from the `SKILL.md` frontmatter of `skillSources`.
 *
 * - A source path is resolved against `root`; a directory means its `SKILL.md`.
 * - `name` falls back to the skill's directory name; `description` is put on one line and cut
 *   to 300 characters ("" when absent).
 * - A source that cannot be read, or a source name `skillSources` lacks, is `missing: true`,
 *   with a warning; it must never be pointed at.
 *
 * @param {{ skillGroups?: Record<string, string[]>, skillSources?: Record<string, string> } & Record<string, unknown>} config
 * @param {string} [root] the repo root relative sources resolve against (default: the cwd)
 * @returns {Promise<{ groups: { name: string, skills: { source: string, name: string, description: string, path: string | null, missing: boolean }[] }[], warnings: string[] }>}
 */
export async function skillCatalog(config, root = process.cwd()) {
	const skillGroups = config?.skillGroups ?? {};
	const skillSources = config?.skillSources ?? {};
	const warnings = [];
	// One read per file: a source in two groups is read, and warned about, once.
	const files = new Map();
	const groups = [];
	for (const [group, sources] of Object.entries(skillGroups)) {
		const skills = [];
		for (const source of Array.isArray(sources) ? sources : []) {
			const configured = skillSources[source];
			if (typeof configured !== "string" || configured.length === 0) {
				warnings.push(`unknown skill source "${source}" in group "${group}"`);
				skills.push({ source, name: source, description: "", path: null, missing: true });
				continue;
			}
			const target = resolve(root, configured);
			if (!files.has(target)) {
				const read = await readSkill(target);
				if (read.missing) warnings.push(`skill source "${source}" in group "${group}": cannot read ${read.path}`);
				files.set(target, read);
			}
			const { path, fields, missing } = files.get(target);
			skills.push({
				source,
				name: oneLine(fields.name) || skillDirName(path),
				description: cut(oneLine(fields.description), MAX_DESCRIPTION),
				path,
				missing,
			});
		}
		groups.push({ name: group, skills });
	}
	return { groups, warnings };
}

/** The most characters the catalog lines of a plan prompt take, the "rest" line included. */
export const MAX_CATALOG_CHARS = 1500;

/** Heads the catalog lines of a plan prompt. */
const CATALOG_HEADER = "- Skill groups for **Skills:** lines (space-separated `+group` / `-group`):";

/** Ends the catalog lines when something was cut to fit. */
const CATALOG_REST = "  … run `shiftwork skills` for the rest";

/** A text cut shorter than this says nothing: it is left out instead. */
const MIN_CUT = 12;

/**
 * The skill catalog as prompt lines, for a plan shift writing `**Skills:**` lines: a header,
 * then one line per group, `  - <group>: <skill> — <description>; <skill> …`, its readable
 * skills only (never a missing one, never a path). At most `maxChars` characters in all (the
 * lines joined by newlines). A longer catalog gives up, in this order, until it fits: the
 * length of descriptions (they share the room left: a short one stays whole, the longer ones
 * are cut to one length), then the length of each group's skill-name list (likewise), then the
 * last groups. Every group keeps its name while the names alone fit. A cut catalog ends with
 * a line saying `shiftwork skills` prints the rest. No groups gives no lines.
 *
 * @param {{ groups?: { name: string, skills?: { name: string, description?: string, missing?: boolean }[] }[] } | undefined} catalog
 * @param {{ maxChars?: number }} [options]
 * @returns {string[]}
 */
export function catalogLines(catalog, { maxChars = MAX_CATALOG_CHARS } = {}) {
	const groups = (catalog?.groups ?? []).map((group) => ({ name: group.name, skills: (group.skills ?? []).filter((skill) => !skill.missing) }));
	if (groups.length === 0) return [];
	const size = (lines) => lines.join("\n").length;
	const line = (group, about) => `  - ${group.name}${about ? `: ${about}` : ""}`;
	const describe = (skill, description) => (description ? `${skill.name} — ${description}` : skill.name);
	const full = [CATALOG_HEADER, ...groups.map((group) => line(group, group.skills.map((skill) => describe(skill, skill.description)).join("; ")))];
	if (size(full) <= maxChars) return full;

	// Every group with its skill names: the descriptions share the room the names leave.
	const named = [CATALOG_HEADER, ...groups.map((group) => line(group, group.skills.map((skill) => skill.name).join("; "))), CATALOG_REST];
	if (size(named) <= maxChars) {
		const skills = groups.flatMap((group) => group.skills);
		const descriptions = shareOut(
			skills.map((skill) => skill.description ?? ""),
			maxChars - size(named),
			" — ".length,
		);
		let next = 0;
		const lines = groups.map((group) => line(group, group.skills.map((skill) => describe(skill, descriptions[next++])).join("; ")));
		return [CATALOG_HEADER, ...lines, CATALOG_REST];
	}
	// Every group name: the skill-name lists share the room the group names leave.
	const bare = [CATALOG_HEADER, ...groups.map((group) => line(group, "")), CATALOG_REST];
	if (size(bare) <= maxChars) {
		const lists = shareOut(
			groups.map((group) => group.skills.map((skill) => skill.name).join("; ")),
			maxChars - size(bare),
			": ".length,
		);
		return [CATALOG_HEADER, ...groups.map((group, i) => line(group, lists[i])), CATALOG_REST];
	}
	// Not even the group names fit: the first ones that do.
	const lines = [CATALOG_HEADER];
	for (const group of groups) {
		if (size([...lines, line(group, ""), CATALOG_REST]) > maxChars) break;
		lines.push(line(group, ""));
	}
	return [...lines, CATALOG_REST];
}

/**
 * `texts` within `budget` characters together, each counted with `prefix` more characters when
 * it is not empty: all whole when they fit, else the longer ones cut to one shared length (a
 * text cut below {@link MIN_CUT} becomes "").
 */
function shareOut(texts, budget, prefix) {
	const costs = texts.map((text) => (text ? prefix + text.length : 0));
	const share = fairShare(costs, budget);
	return texts.map((text, i) => {
		if (costs[i] <= share) return text;
		const room = share - prefix;
		return room < MIN_CUT ? "" : cut(text, room);
	});
}

/** The largest cap c with Σ min(cost, c) ≤ budget: costs at or under it fit whole. */
function fairShare(costs, budget) {
	const sorted = costs.filter((cost) => cost > 0).sort((a, b) => a - b);
	let left = budget;
	for (let i = 0; i < sorted.length; i++) {
		const share = Math.floor(left / (sorted.length - i));
		if (sorted[i] > share) return share;
		left -= sorted[i];
	}
	return Number.POSITIVE_INFINITY;
}

/**
 * The name a skill gives itself: the `name` of its `SKILL.md` frontmatter, else its directory's
 * name (also for a file that cannot be read). `target` is a skill file or a skill directory.
 *
 * @param {string} target
 * @returns {Promise<string>}
 */
export async function skillName(target) {
	const { path, fields } = await readSkill(target);
	return oneLine(fields.name) || skillDirName(path);
}

/** The skill file a source path names (a directory: its SKILL.md) and its frontmatter fields. */
async function readSkill(target) {
	let path = target;
	try {
		if ((await stat(target)).isDirectory()) path = join(target, "SKILL.md");
		return { path, fields: parseSkillFrontmatter(await readFile(path, "utf8")), missing: false };
	} catch {
		return { path, fields: {}, missing: true };
	}
}

/** The skill's directory name: the parent of a `….md` file, else the path's own last part. */
function skillDirName(path) {
	return /\.md$/i.test(path) ? basename(dirname(path)) : basename(path);
}

function oneLine(value) {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** At most `max` characters: a longer text ends in "…" within the limit. */
function cut(text, max) {
	return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
