/*
 * Annotations: a reader's typed marks on a markdown document, kept in the document itself, in
 * one block at its end between two marker comments. `shiftwork annotate` writes the block; any
 * agent that reads the file reads the marks, and the block says how to act on them.
 *
 * Line numbers count the document without the block. A save always puts the block last, so
 * after it they are the file's own line numbers, whatever was appended behind an earlier block.
 */

import { collapse, ELLIPSIS, elide, QUOTE_MAX } from "./annotate-page/anchor.js";

/** The annotation types, in the order the page offers them. */
export const ANNOTATION_TYPES = ["comment", "question", "delete", "verify", "unclear", "replace"];

/** What an agent does with an annotation of each type: the block's own legend. */
export const ANNOTATION_ACTIONS = {
	comment: "take the note into account",
	question: "answer it: in the document where the answer belongs there, else in your reply",
	delete: "remove the quoted text",
	verify: "the reader does not trust the quoted text: check it against the code or its source, then correct it, or keep it and say what confirmed it",
	unclear: "rewrite the quoted text so that it reads clearly",
	replace: "put the note's text in place of the quoted text",
};

/** Types that say nothing without a note. */
export const NOTE_REQUIRED = new Set(["comment", "question", "replace"]);

export const BLOCK_START = "<!-- shiftwork:annotations -->";
export const BLOCK_END = "<!-- /shiftwork:annotations -->";

// The quote's shape is shared with the page (anchor.js), which compares annotations by it.
export { collapse, ELLIPSIS, elide, QUOTE_MAX };
const NOTE_MAX = 8000;

const ITEM = /^- \*\*([a-z]+)\*\* · (?:L(\d+)(?:[–-](\d+))? · (".*")|document)[ \t]*$/;

/**
 * A document as its body and its annotations.
 *
 * `body` is the text without the block (what the page renders and line numbers count);
 * `annotations` are the block's items in order; `found` says whether a block was there.
 * A block whose end marker is gone ends before the next heading after its own, else at the
 * end of the file, so text appended behind it is never taken for an annotation.
 * A start marker inside a fenced code block is an example of a block, not one: a document that
 * shows what the block looks like (the guide) keeps that example as its own text.
 *
 * @param {string} text
 * @returns {{ body: string, annotations: Annotation[], found: boolean }}
 */
export function splitAnnotations(text) {
	const source = String(text ?? "").replace(/\r\n/g, "\n");
	const start = lineIndex(source, BLOCK_START, 0, fencedRanges(source));
	if (start === -1) return { body: source, annotations: [], found: false };
	const inside = start + BLOCK_START.length;
	let end = lineIndex(source, BLOCK_END, inside);
	let after;
	if (end === -1) {
		end = unclosedEnd(source, inside);
		after = source.slice(end);
	} else {
		after = source.slice(end + BLOCK_END.length).replace(/^[ \t]*\n?/, "");
	}
	const before = source.slice(0, start);
	const rest = after.replace(/^\n+/, "");
	const body = rest.trim() ? `${before.replace(/\n+$/, "\n")}${before.trim() ? "\n" : ""}${rest}` : before;
	return { body, annotations: parseItems(source.slice(inside, end)), found: true };
}

/**
 * The fenced code blocks of a markdown text, each as [start, end) offsets: from its opening
 * fence line to the end of its closing one. A fence that never closes is not one here, though
 * a renderer shows the rest of the file as code: a block written after it is still the
 * reader's, and must not be lost to a stray fence above it.
 */
function fencedRanges(source) {
	const ranges = [];
	let open = null;
	let at = 0;
	for (const line of source.split("\n")) {
		if (open) {
			if (open.close.test(line)) {
				ranges.push([open.at, at + line.length]);
				open = null;
			}
		} else {
			const fence = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*[^`]*$/);
			if (fence) open = { at, close: new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`) };
		}
		at += line.length + 1;
	}
	return ranges;
}

/**
 * Index of `marker` where it is a whole line, at or after `from`, outside the `skip` ranges;
 * -1 without one.
 */
function lineIndex(source, marker, from, skip = []) {
	for (let at = source.indexOf(marker, from); at !== -1; at = source.indexOf(marker, at + 1)) {
		if (skip.some(([start, end]) => at >= start && at < end)) continue;
		const lineStart = source.lastIndexOf("\n", at - 1) + 1;
		const lineEnd = source.indexOf("\n", at);
		const line = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd);
		if (line.trim() === marker) return at;
	}
	return -1;
}

/** Where a block without an end marker stops: before the second heading after its start. */
function unclosedEnd(source, inside) {
	const headings = [...source.slice(inside).matchAll(/^#{1,6} /gm)];
	return headings.length > 1 ? inside + headings[1].index : source.length;
}

/** The items of a block's inner text. Lines under an item are its note, a `> ` prefix dropped. */
function parseItems(inner) {
	const items = [];
	let current = null;
	const close = () => {
		if (!current) return;
		const note = current.lines.join("\n").replace(/\\<!--/g, "<!--").trim();
		items.push({ type: current.type, lines: current.range, quote: current.quote, note });
		current = null;
	};
	for (const line of inner.split("\n")) {
		const match = line.match(ITEM);
		if (match && ANNOTATION_TYPES.includes(match[1])) {
			close();
			const from = match[2] === undefined ? null : Number(match[2]);
			current = {
				type: match[1],
				range: from === null ? null : [from, match[3] === undefined ? from : Number(match[3])],
				quote: match[4] === undefined ? "" : unquote(match[4]),
				lines: [],
			};
		} else if (current) {
			current.lines.push(line.replace(/^ {0,2}(?:> ?)?/, ""));
		}
	}
	close();
	return items;
}

const unquote = (literal) => {
	try {
		return String(JSON.parse(literal));
	} catch {
		return literal.slice(1, -1);
	}
};

/** One annotation as its lines in the block: the header, then the note quoted under it. */
export function formatItem(annotation) {
	const { type, lines, quote, note } = annotation;
	const where = lines ? `L${lines[0]}${lines[1] > lines[0] ? `–${lines[1]}` : ""} · ${JSON.stringify(quote)}` : "document";
	const rows = [`- **${type}** · ${where}`];
	if (note) for (const line of note.replace(/<!--/g, "\\<!--").split("\n")) rows.push(line ? `  > ${line}` : "  >");
	return rows.join("\n");
}

/** How to act on the types these annotations use, one line per type. */
export function actionLines(annotations) {
	const used = new Set(annotations.map((a) => a.type));
	return ANNOTATION_TYPES.filter((type) => used.has(type)).map((type) => `- \`${type}\`: ${ANNOTATION_ACTIONS[type]}`);
}

/** The whole block, markers included, under a heading of the given level (`##` or `###`). */
export function formatBlock(annotations, heading = "##") {
	const cut = annotations.some((a) => a.quote.includes(ELLIPSIS));
	return [
		BLOCK_START,
		`${heading} Annotations`,
		"",
		"A reader's marks on this document, written by `shiftwork annotate`. Each names the lines (`L`) and quotes the text it is about; the reader's note is quoted under it." +
			(cut ? " A quote with ` … ` in it is cut short: it runs from its first words to its last." : "") +
			" Act on each as its type says, then delete its item. Delete this block, both marker comments included, once no item is left.",
		"",
		...actionLines(annotations),
		"",
		...annotations.map(formatItem),
		BLOCK_END,
	].join("\n");
}

/**
 * The document with `annotations` as its block, the block last.
 *
 * No annotations removes the block. A document with a `## Comments` section (a ticket) gets the
 * block at the end of that section under `### Annotations`, so field lines above it stay the
 * ticket's own; `ticket: true` adds the section to a ticket that has none. Any other document
 * gets `## Annotations` at its end. The body's lines are never changed.
 *
 * @param {string} text
 * @param {Annotation[]} annotations
 * @param {{ ticket?: boolean }} [options]
 * @returns {string}
 */
export function applyAnnotations(text, annotations, { ticket = false } = {}) {
	const crlf = String(text ?? "").includes("\r\n");
	const { body, found } = splitAnnotations(text);
	if (!found && annotations.length === 0) return String(text ?? "");
	let base = body.replace(/\s+$/, "");
	let out;
	if (annotations.length === 0) {
		out = base ? `${base}\n` : "";
	} else {
		const comments = /^## Comments[ \t]*$/m.test(base);
		if (ticket && !comments) base = `${base}${base ? "\n\n" : ""}## Comments`;
		out = `${base}${base ? "\n\n" : ""}${formatBlock(annotations, comments || ticket ? "###" : "##")}\n`;
	}
	return crlf ? out.replace(/\n/g, "\r\n") : out;
}

/**
 * Check annotations that came from outside (the page) and bring them to the stored shape:
 * the quote on one line and cut when long, lines capped at the document's last. Throws with the
 * reason on the first bad one.
 *
 * @param {unknown} input
 * @param {number} lineCount lines of the document body
 * @returns {Annotation[]}
 */
export function normalizeAnnotations(input, lineCount) {
	if (!Array.isArray(input)) throw new Error("annotations must be a list");
	return input.map((raw, index) => {
		const where = `annotation ${index + 1}`;
		if (!raw || typeof raw !== "object") throw new Error(`${where}: not an object`);
		if (!ANNOTATION_TYPES.includes(raw.type)) throw new Error(`${where}: unknown type "${raw.type}" (${ANNOTATION_TYPES.join(", ")})`);
		const note = String(raw.note ?? "").replace(/\r\n/g, "\n").trim();
		if (note.length > NOTE_MAX) throw new Error(`${where}: the note is longer than ${NOTE_MAX} characters`);
		if (!note && NOTE_REQUIRED.has(raw.type)) throw new Error(`${where}: a ${raw.type} needs a note`);
		if (raw.lines === null || raw.lines === undefined) return { type: raw.type, lines: null, quote: "", note };
		const [from, to] = Array.isArray(raw.lines) ? raw.lines.map(Number) : [];
		if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
			throw new Error(`${where}: lines ${JSON.stringify(raw.lines)} are not a line range`);
		}
		const quote = elide(raw.quote);
		if (!quote) throw new Error(`${where}: no quoted text`);
		// An annotation whose text is gone keeps its old lines; a document that got shorter caps them.
		const last = Math.max(1, lineCount);
		return { type: raw.type, lines: [Math.min(from, last), Math.min(to, last)], quote, note };
	});
}

/**
 * Annotations of several documents as one text for an agent: what they are, each document's
 * items under its path, and how to act on the types used. "" when there are none.
 *
 * @param {{ path: string, annotations: Annotation[] }[]} documents
 * @returns {string}
 */
export function formatForAgent(documents) {
	const annotated = documents.filter((d) => d.annotations.length);
	if (annotated.length === 0) return "";
	const all = annotated.flatMap((d) => d.annotations);
	const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
	return [
		`${count(all.length, "annotation")} in ${count(annotated.length, "document")}. Each names the lines (L) and quotes the text it is about; the reader's note is quoted under it. ` +
			"Act on each as its type says, then delete its item from the annotations block at the end of its document (the whole block, both marker comments included, once no item is left).",
		"",
		...actionLines(all),
		...annotated.flatMap((d) => ["", `## ${d.path}`, "", ...d.annotations.map(formatItem)]),
	].join("\n");
}

/**
 * @typedef {object} Annotation
 * @property {string} type one of {@link ANNOTATION_TYPES}
 * @property {[number, number] | null} lines first and last line of the quoted text; null for a note on the whole document
 * @property {string} quote the text it is about, on one line ("" for the whole document)
 * @property {string} note the reader's words ("" when the type says it all)
 */
