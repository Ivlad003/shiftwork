import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { openTracker } from "./core/index.js";

import { applyAnnotations, normalizeAnnotations, splitAnnotations } from "./annotations.js";
import { renderMarkdown } from "./markdown.js";

/** The files `shiftwork annotate` opens. */
const MARKDOWN = /\.(?:md|markdown|mdx)$/i;
/** Never walked: dependencies and git's own files. Other dot-directories are skipped too, `.scratch` aside. */
const SKIPPED = new Set(["node_modules", ".git"]);
const WALKED_DOT_DIRS = new Set([".scratch"]);
const MAX_FILES = 5000;
const MAX_DEPTH = 12;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_RESULTS = 300;
const MAX_PER_FILE = 20;

/** An error the server answers with `status`. */
export class DocError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

const posix = (path) => path.split(sep).join("/");

/**
 * The markdown files under `root`, as paths from it with `/`, sorted. `node_modules`, `.git`
 * and dot-directories other than `.scratch` are not walked, and symlinks are not followed.
 *
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function listMarkdown(root) {
	const found = [];
	async function walk(dir, depth) {
		if (depth > MAX_DEPTH || found.length >= MAX_FILES) return;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		// A directory's own files come before its subdirectories, each in name order.
		const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
		for (const entry of entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()) || byName(a, b))) {
			if (found.length >= MAX_FILES) return;
			if (entry.isDirectory()) {
				if (SKIPPED.has(entry.name) || (entry.name.startsWith(".") && !WALKED_DOT_DIRS.has(entry.name))) continue;
				await walk(join(dir, entry.name), depth + 1);
			} else if (entry.isFile() && MARKDOWN.test(entry.name)) {
				found.push(posix(relative(root, join(dir, entry.name))));
			}
		}
	}
	await walk(root, 0);
	return found;
}

/**
 * The absolute path of the markdown file `path` names under `root`. Refuses a path that leaves
 * the root (a `..`, or a symlink out of it), a missing file and anything that is not markdown.
 */
export async function resolveDoc(root, path) {
	if (typeof path !== "string" || !path || path.includes("\0")) throw new DocError(400, "no document path");
	if (!MARKDOWN.test(path)) throw new DocError(400, `${path}: not a markdown file`);
	let real;
	let realRoot;
	try {
		realRoot = await realpath(root);
		real = await realpath(resolve(root, path));
	} catch {
		throw new DocError(404, `${path}: no such file`);
	}
	if (!real.startsWith(realRoot + sep)) throw new DocError(403, `${path}: outside ${root}`);
	if (!MARKDOWN.test(real)) throw new DocError(400, `${path}: not a markdown file`);
	const info = await stat(real);
	if (!info.isFile()) throw new DocError(404, `${path}: not a file`);
	if (info.size > MAX_BYTES) throw new DocError(413, `${path}: larger than ${MAX_BYTES / 1024 / 1024} MB`);
	return real;
}

/** A `.scratch` ticket file: its annotations go under `## Comments`. */
const isTicket = (path) => /^\.scratch\/[^/]+\/issues\/[^/]+\.md$/.test(path);

const hashOf = (text) => createHash("sha1").update(text).digest("hex").slice(0, 16);

/** The pid of the live runner whose claim holds this ticket file, or null. */
async function claimedBy(root, file, path) {
	if (!isTicket(path)) return null;
	try {
		for (const claim of await openTracker(root).activeClaims()) {
			if (claim.ticket?.path && (await realpath(claim.ticket.path).catch(() => null)) === file) return claim.pid ?? null;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * A document for the page: its body rendered, its headings, its annotations, and a hash of the
 * file as read. `claimedBy` is the pid of a live runner working the ticket (its file is the
 * runner's to write then), else null.
 */
export async function readDoc(root, path) {
	const file = await resolveDoc(root, path);
	const text = await readFile(file, "utf8");
	const { body, annotations } = splitAnnotations(text);
	const { html, headings, lines } = renderMarkdown(body);
	return { path, html, headings, lines, annotations, hash: hashOf(text), ticket: isTicket(path), claimedBy: await claimedBy(root, file, path) };
}

/** Only the annotations of a document (no rendering). */
export async function readAnnotations(root, path) {
	const file = await resolveDoc(root, path);
	return splitAnnotations(await readFile(file, "utf8")).annotations;
}

/**
 * Replace a document's annotations. The file is read afresh and only its annotations block
 * changes, so text an agent or a runner wrote since the page loaded stays. Refused while a live
 * runner holds the ticket: that file is the runner's alone until the shift ends.
 *
 * @returns the document as {@link readDoc} gives it, after the write
 */
export async function saveAnnotations(root, path, input) {
	const file = await resolveDoc(root, path);
	const pid = await claimedBy(root, file, path);
	if (pid) throw new DocError(409, `a runner (pid ${pid}) is working this ticket: its file is the runner's until the shift ends`);
	const text = await readFile(file, "utf8");
	const { body } = splitAnnotations(text);
	let annotations;
	try {
		annotations = normalizeAnnotations(input, body.split("\n").length);
	} catch (error) {
		throw new DocError(400, error.message);
	}
	const next = applyAnnotations(text, annotations, { ticket: isTicket(path) });
	if (next !== text) await writeAtomic(file, next);
	return readDoc(root, path);
}

async function writeAtomic(path, content) {
	const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
	try {
		await writeFile(tmp, content);
		await rename(tmp, path);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

/**
 * Every markdown file under `root` (or under `under`, a file or directory inside it) that has
 * annotations, with them.
 *
 * @returns {Promise<{ path: string, annotations: import("./annotations.js").Annotation[] }[]>}
 */
export async function collectAnnotations(root, under = "") {
	const prefix = posix(under).replace(/^\.\/+/, "").replace(/\/+$/, "");
	const paths = (await listMarkdown(root)).filter((path) => !prefix || path === prefix || path.startsWith(`${prefix}/`));
	// A file named outright is read even where the walk does not go (a dot-directory).
	if (prefix && MARKDOWN.test(prefix) && !paths.includes(prefix)) paths.push(prefix);
	const documents = [];
	for (const path of paths) {
		try {
			const annotations = await readAnnotations(root, path);
			if (annotations.length) documents.push({ path, annotations });
		} catch {
			// A file that went away or cannot be read has nothing to report.
		}
	}
	return documents;
}

/**
 * A line of markdown as a reader sees it, near enough to find selected text in it: list and
 * heading marks, quote marks, emphasis marks, backticks and link targets dropped.
 */
export function plainLine(line) {
	return String(line)
		.replace(/^\s*(?:#{1,6}\s+|>+\s?|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)+/, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, "$1")
		.replace(/[`*~]/g, "")
		.replace(/(^|[^\p{L}\p{N}_])_+([^_]+?)_+(?![\p{L}\p{N}_])/gu, "$1$2")
		.replace(/\|/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Where `query` occurs in a markdown text, read as plain text: case-insensitive, whitespace as
 * one space, across line breaks. Each hit has the line it starts on and a snippet around it.
 *
 * @param {string} text
 * @param {string} query
 * @param {number} [limit]
 * @returns {{ line: number, before: string, match: string, after: string }[]}
 */
export function searchText(text, query, limit = MAX_PER_FILE) {
	const needle = plainLine(query).toLowerCase();
	if (!needle) return [];
	let plain = "";
	const starts = []; // [offset in `plain`, line number] per non-empty line
	String(text)
		.split(/\r?\n/)
		.forEach((line, index) => {
			const part = plainLine(line);
			if (!part) return;
			if (plain) plain += " ";
			starts.push([plain.length, index + 1]);
			plain += part;
		});
	const lower = plain.toLowerCase();
	// Lowercasing can change a string's length (a few letters): then offsets are not shared.
	const haystack = lower.length === plain.length ? lower : plain;
	const hits = [];
	for (let at = haystack.indexOf(needle); at !== -1 && hits.length < limit; at = haystack.indexOf(needle, at + needle.length)) {
		let k = starts.length - 1;
		while (k > 0 && starts[k][0] > at) k--;
		const from = Math.max(0, at - 40);
		const to = Math.min(plain.length, at + needle.length + 60);
		hits.push({
			line: starts[k]?.[1] ?? 1,
			before: (from > 0 ? "…" : "") + plain.slice(from, at),
			match: plain.slice(at, at + needle.length),
			after: plain.slice(at + needle.length, to) + (to < plain.length ? "…" : ""),
		});
	}
	return hits;
}

/**
 * Search every markdown file under `root`. Results come file by file in path order, at most
 * {@link MAX_PER_FILE} per file; `truncated` says the total limit cut the list.
 *
 * @returns {Promise<{ results: { path: string, line: number, before: string, match: string, after: string }[], truncated: boolean }>}
 */
export async function searchMarkdown(root, query) {
	const results = [];
	if (!plainLine(query)) return { results, truncated: false };
	for (const path of await listMarkdown(root)) {
		let text;
		try {
			const info = await stat(join(root, path));
			if (info.size > MAX_BYTES) continue;
			text = await readFile(join(root, path), "utf8");
		} catch {
			continue;
		}
		for (const hit of searchText(splitAnnotations(text).body, query)) {
			if (results.length >= MAX_RESULTS) return { results, truncated: true };
			results.push({ path, ...hit });
		}
	}
	return { results, truncated: false };
}
