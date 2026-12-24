/*
 * The TUI's reader: a markdown document read in the terminal, in place of the tab's list, with
 * the annotations `shiftwork annotate` keeps — made with the keyboard and written to the same
 * block in the file. No server and no browser.
 *
 * Pure: the reader's state, its key and mouse reducers and its rendering. The file is read and
 * written by the TUI's executor (tui-controls.js), which this module names effects for.
 *
 * The document is shown as it is written, its source lines numbered: an annotation names lines
 * of the source. What an annotation quotes is those lines' plain text, so the browser page finds
 * the same words in the text it renders.
 */

import { plainLine } from "./annotate-docs.js";
import { annotationKey, collapse, elide, findQuote, squash } from "./annotate-page/anchor.js";
import { NOTE_REQUIRED } from "./annotations.js";

/** The key of each annotation type: the browser page's own. */
export const READER_TYPE_KEYS = { c: "comment", q: "question", d: "delete", v: "verify", u: "unclear", r: "replace" };

/** How a pasted text arrives as one key (`decodeKeys`): this prefix, then the text. */
export const PASTE = "paste:";

/** How far `f` and `b` (and the page keys) move the cursor. */
const PAGE = 15;
/** How many rows the note being typed may take at the bottom of the reader. */
const PROMPT_ROWS = 3;
/** The page's rule for a short quote: fewer squashed characters than this are trusted only near their lines. */
const SHORT_QUOTE = 12;
const NEARBY = 800;

const clamp = (n, low, high) => Math.max(low, Math.min(n, high));

/**
 * @typedef {import("./annotations.js").Annotation & { stale?: boolean }} Mark
 * An annotation as the reader holds it: `lines` are where its quote stands now; `stale` says
 * the quote was not found, so the lines are the ones the file names.
 *
 * @typedef {object} Reader
 * @property {string} path the document, from the root
 * @property {string[]} lines its body's lines, as written
 * @property {Mark[]} marks its annotations, in document order
 * @property {import("./annotations.js").Annotation[]} base the annotations the file held when it was read: what a merge starts from
 * @property {string} version their version, which a save names
 * @property {number | null} claimedBy the pid of a live runner working this ticket: its file is read-only then
 * @property {number} at the item under the cursor, an index into {@link readerItems}
 * @property {number | null} select the line a selection started on
 * @property {{ type: string, lines: [number, number] | null, text: string, edit: number | null } | null} note the note being typed (`edit`: the mark it belongs to, null for a new one)
 * @property {boolean} unsaved the last save failed: the marks are not all in the file
 * @property {"leave" | "quit" | null} asked a way out pressed once while something was unsaved
 */

/**
 * A reader over a document as `readSource` gives it, the cursor on `line` (the first by default).
 *
 * @returns {Reader}
 */
export function openReader(doc, { line } = {}) {
	const lines = shownLines(doc.lines);
	const reader = {
		path: doc.path,
		lines,
		marks: placeMarks(lines, doc.annotations ?? []),
		base: doc.annotations ?? [],
		version: doc.version,
		claimedBy: doc.claimedBy ?? null,
		at: 0,
		select: null,
		note: null,
		unsaved: false,
		asked: null,
	};
	return seek(reader, { line: line ?? 1 });
}

/** The same reader over the document as a save left it: the cursor stays on its line or its annotation. */
export function reloadReader(reader, doc) {
	const lines = shownLines(doc.lines);
	const next = { ...reader, lines, marks: placeMarks(lines, doc.annotations ?? []), base: doc.annotations ?? [], version: doc.version, claimedBy: doc.claimedBy ?? null, unsaved: false, asked: null };
	return seek(next, locate(reader));
}

/** The reader's annotations as a save writes them: in document order, notes on the whole document last. */
export function storedMarks(reader) {
	const plain = reader.marks.map(({ type, lines, quote, note }) => ({ type, lines, quote, note }));
	return [...plain.filter((mark) => mark.lines), ...plain.filter((mark) => !mark.lines)];
}

/** A body's lines without the empty ones at its end (a file ends with a line break): at least one. */
function shownLines(lines) {
	const shown = [...(lines ?? [])];
	while (shown.length > 1 && !shown.at(-1).trim()) shown.pop();
	return shown.length ? shown : [""];
}

/* What a line reads as */

const kinds = new WeakMap();

/**
 * What each line is: "text", "code" (inside a fenced block or the front matter, shown as it is
 * written) or "fence" (the fence's own line, which a reader does not see).
 */
function lineKinds(lines) {
	if (kinds.has(lines)) return kinds.get(lines);
	const out = [];
	let close = null;
	let front = lines[0]?.trim() === "---" && lines.findIndex((line, i) => i > 0 && line.trim() === "---") > 0;
	lines.forEach((line, i) => {
		if (front) {
			const edge = line.trim() === "---";
			out.push(edge ? "fence" : "code");
			if (edge && i > 0) front = false;
			return;
		}
		if (close) {
			const end = close.test(line);
			out.push(end ? "fence" : "code");
			if (end) close = null;
			return;
		}
		const fence = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*[^`]*$/);
		if (fence) close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`);
		out.push(fence ? "fence" : "text");
	});
	kinds.set(lines, out);
	return out;
}

/** A line that draws something and says nothing: a rule, or the row under a table's head. */
const RULE = /^\s*(?:\|?[\s|:-]*-[\s|:-]*|(?:\*\s*){3,}|(?:_\s*){3,})$/;

/**
 * Each line as a reader sees it, for quoting and for finding a quote again: markdown's marks
 * dropped (`plainLine`), code kept as written, "" for a line with no text of its own.
 */
export function plainLines(lines) {
	const kind = lineKinds(lines);
	return lines.map((line, i) => (kind[i] === "fence" ? "" : kind[i] === "code" ? collapse(line) : RULE.test(line) ? "" : plainLine(line)));
}

/**
 * The quote of lines `from`–`to` (1-based, inclusive): their plain text on one line, a long one
 * cut as the block cuts it. Lines with no text of their own are quoted as written; "" when the
 * lines are empty.
 */
export function quoteOf(lines, from, to) {
	const plain = collapse(plainLines(lines).slice(from - 1, to).join(" "));
	return elide(plain || lines.slice(from - 1, to).join(" "));
}

/**
 * Annotations as marks: each on the lines its quote stands on now. A quote still inside the
 * lines the file names keeps them; one that moved gets its new lines; one that is gone keeps the
 * file's lines (capped at the last) and is `stale`. In document order, whole-document notes first.
 *
 * @returns {Mark[]}
 */
export function placeMarks(lines, annotations) {
	const starts = [];
	let text = "";
	for (const line of plainLines(lines)) {
		starts.push(text.length);
		text += squash(line);
	}
	// The line an offset of the squashed text is on: the last that starts at or before it.
	const lineAt = (offset) => {
		let low = 0;
		let high = starts.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (starts[mid] <= offset) low = mid;
			else high = mid - 1;
		}
		return low + 1;
	};
	const last = Math.max(1, lines.length);
	const placed = annotations.map((annotation) => {
		if (!annotation.lines) return { ...annotation, lines: null };
		const stored = [clamp(annotation.lines[0], 1, last), clamp(annotation.lines[1], 1, last)];
		const hint = starts[stored[0] - 1] ?? text.length;
		const found = findQuote(text, annotation.quote, hint);
		const stray = found && found[1] - found[0] < SHORT_QUOTE && Math.abs(found[0] - hint) > NEARBY;
		if (!found || stray) return { ...annotation, lines: stored, stale: true };
		const now = [lineAt(found[0]), lineAt(found[1] - 1)];
		// A paragraph's lines, of which the quote is a part, are no worse an address than the part.
		return { ...annotation, lines: now[0] >= stored[0] && now[1] <= stored[1] ? stored : now };
	});
	return sortMarks(placed);
}

/** Marks in document order: whole-document notes first, then by first line, then by last. */
function sortMarks(marks) {
	const first = (mark) => (mark.lines ? mark.lines[0] : 0);
	const end = (mark) => (mark.lines ? mark.lines[1] : 0);
	return marks.map((mark, at) => ({ mark, at })).sort((a, b) => first(a.mark) - first(b.mark) || end(a.mark) - end(b.mark) || a.at - b.at).map(({ mark }) => mark);
}

/* Items: what the cursor moves over */

/**
 * The reader's rows, top to bottom: the notes on the whole document, then each line, with the
 * annotations that end on it under it. `{ kind: "line", line }` or `{ kind: "mark", index }`
 * (an index into `reader.marks`).
 */
export function readerItems(reader) {
	const items = [];
	const under = new Map();
	reader.marks.forEach((mark, index) => {
		if (!mark.lines) items.push({ kind: "mark", index });
		else under.set(mark.lines[1], [...(under.get(mark.lines[1]) ?? []), index]);
	});
	for (let line = 1; line <= reader.lines.length; line++) {
		items.push({ kind: "line", line });
		for (const index of under.get(line) ?? []) items.push({ kind: "mark", index });
	}
	return items;
}

/** The line an item is on: its own, or the last line of its annotation (the first line for a whole-document note). */
function lineOf(reader, item) {
	if (!item) return 1;
	if (item.kind === "line") return item.line;
	return reader.marks[item.index]?.lines?.[1] ?? 1;
}

/** What tells one mark from another on the screen: what makes it the same annotation, and where it is. */
const markId = (mark) => `${annotationKey(mark)}@${mark.lines ?? ""}`;

/** Where the cursor is, in words that outlive a change of the list: its line, and its annotation when it is on one. */
function locate(reader) {
	const item = readerItems(reader)[reader.at];
	const line = lineOf(reader, item);
	return item?.kind === "mark" ? { line, mark: markId(reader.marks[item.index]) } : { line };
}

/** The reader with the cursor on that annotation, else on that line. */
function seek(reader, where) {
	const items = readerItems(reader);
	let at = where.mark ? items.findIndex((item) => item.kind === "mark" && markId(reader.marks[item.index]) === where.mark) : -1;
	if (at < 0) {
		const line = clamp(where.line ?? 1, 1, reader.lines.length);
		at = items.findIndex((item) => item.kind === "line" && item.line === line);
	}
	return { ...reader, at: Math.max(0, at) };
}

/** The selected lines `[from, to]`: from where `space` was pressed to the cursor's line; the cursor's line alone without a selection. */
function selection(reader, item) {
	const line = lineOf(reader, item);
	const start = reader.select ?? line;
	return [Math.min(start, line), Math.max(start, line)];
}

const whereOf = (lines) => (!lines ? "the whole document" : lines[0] === lines[1] ? `L${lines[0]}` : `L${lines[0]}–${lines[1]}`);

const countOf = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/* Keys */

const readOnly = (reader) => `read-only: runner pid ${reader.claimedBy} is working this ticket, its file is the runner's until the shift ends`;

const SAVE = { type: "save-annotations" };

/**
 * The reader's key reducer: (reader, key) → { reader, effects, notice }. `reader: null` closes
 * it. Effects, for the TUI's executor: { type: "save-annotations", close? } (write `storedMarks`
 * to the file; `close` leaves the reader once they are in it), { type: "annotate", path, line }
 * (the browser page) and { type: "quit" }. The notice is the key's answer; a key with none
 * clears the last one.
 *
 * `↑↓`/`j k` move the cursor over lines and annotation rows, `f` and `b` a page forward and
 * back, `g` and `G` to the first and the last (the page keys and Home/End do the same where they
 * arrive: pi-tui's full screen keeps them for itself); `n` and `N` jump to the next and the
 * previous annotation. `space` starts a selection of lines at the
 * cursor (again, or `esc`, drops it). A type key — `c q d v u r`, the page's — marks the selected
 * lines, or the cursor's line: delete, verify and unclear at once, comment, question and replace
 * after their note is typed. `w` is a comment on the whole document. On an annotation's row `e`
 * (or `enter`) edits its note and `x` removes it. `o` opens the document in the browser page.
 * `esc` closes the reader. Every change is saved to the file at once; while a save has failed
 * the marks stay here, `esc` tries again, and only a second `esc` leaves without them.
 *
 * While a note is typed its keys are text: `enter` saves it, `esc` drops it, `backspace`
 * deletes. Ctrl-C quits the TUI from anywhere, asked twice while something is unsaved.
 *
 * @param {Reader} reader
 * @param {string} key
 * @returns {{ reader: Reader | null, effects: object[], notice?: string }}
 */
export function reduceReader(reader, key) {
	const asked = reader.asked;
	if (asked) reader = { ...reader, asked: null };
	if (key === "\x03") {
		const typed = Boolean(reader.note?.text.trim());
		if ((reader.unsaved || typed) && asked !== "quit") {
			const what = reader.unsaved
				? "the annotations are not in the file: esc tries the save again · Ctrl-C again quits without them"
				: "the note is not saved: enter saves it · Ctrl-C again quits without it";
			return { reader: { ...reader, asked: "quit" }, effects: [], notice: what };
		}
		return { reader, effects: [{ type: "quit" }] };
	}
	if (reader.note) return noteKey(reader, key);
	const items = readerItems(reader);
	const at = clamp(reader.at, 0, items.length - 1);
	const item = items[at];
	const stay = (notice) => ({ reader, effects: [], notice });
	const move = (to) => ({ reader: { ...reader, at: clamp(to, 0, items.length - 1) }, effects: [] });
	const type = READER_TYPE_KEYS[key];
	if (type) return startMark(reader, item, type);
	switch (key) {
		case "up":
		case "k":
			return move(at - 1);
		case "down":
		case "j":
			return move(at + 1);
		case "b":
		case "pageup":
			return move(at - PAGE);
		case "f":
		case "pagedown":
			return move(at + PAGE);
		case "g":
		case "home":
			return move(0);
		case "G":
		case "end":
			return move(items.length - 1);
		case "n":
		case "N": {
			const step = key === "n" ? 1 : -1;
			for (let i = at + step; i >= 0 && i < items.length; i += step) if (items[i].kind === "mark") return move(i);
			return stay(reader.marks.length ? `no annotation ${step > 0 ? "below" : "above"}` : "no annotations in this document yet");
		}
		case " ": {
			if (reader.select != null) return { reader: { ...reader, select: null }, effects: [] };
			if (item?.kind !== "line") return stay("a selection starts on a line: move off the annotation's row");
			return { reader: { ...reader, select: item.line }, effects: [], notice: `selecting from L${item.line}: ↑↓ extend, then a type key (c q d v u r) · esc drops it` };
		}
		case "w": {
			if (reader.claimedBy) return stay(readOnly(reader));
			return { reader: { ...reader, select: null, note: { type: "comment", lines: null, text: "", edit: null } }, effects: [] };
		}
		case "e":
		case "enter": {
			if (item?.kind !== "mark") return stay(key === "e" ? "e edits an annotation's note: move onto its row (↳)" : "c comment · q question · d delete · v verify · u unclear · r replace: a type key marks this line");
			if (reader.claimedBy) return stay(readOnly(reader));
			const mark = reader.marks[item.index];
			return { reader: { ...reader, note: { type: mark.type, lines: mark.lines, text: mark.note ?? "", edit: item.index } }, effects: [] };
		}
		case "x": {
			if (item?.kind !== "mark") return stay("x removes an annotation: move onto its row (↳)");
			if (reader.claimedBy) return stay(readOnly(reader));
			const line = lineOf(reader, item);
			const next = { ...reader, marks: reader.marks.filter((_, index) => index !== item.index) };
			return { reader: seek(next, { line }), effects: [SAVE] };
		}
		case "o":
			return { reader, effects: [{ type: "annotate", path: reader.path, line: lineOf(reader, item) }], notice: `opening ${reader.path} in the browser…` };
		case "esc":
		case "backspace": {
			if (reader.select != null) return { reader: { ...reader, select: null }, effects: [] };
			if (!reader.unsaved) return { reader: null, effects: [] };
			if (asked === "leave") return { reader: null, effects: [], notice: `closed ${reader.path} without the annotations that were not saved` };
			return { reader: { ...reader, asked: "leave" }, effects: [{ ...SAVE, close: true }] };
		}
		default:
			return { reader, effects: [] };
	}
}

/** A type key: mark the selected lines (or the cursor's), at once or after the note its type needs. */
function startMark(reader, item, type) {
	const stay = (notice) => ({ reader, effects: [], notice });
	if (reader.claimedBy) return stay(readOnly(reader));
	if (item?.kind === "mark" && reader.select == null) return stay("this row is an annotation: e edits its note, x removes it (a type key marks a line)");
	const picked = selection(reader, item);
	const lines = withText(reader.lines, picked);
	if (!quoteOf(reader.lines, ...lines)) return stay(`${whereOf(picked)} has no text to mark: space selects several lines`);
	if (NOTE_REQUIRED.has(type)) return { reader: { ...reader, note: { type, lines, text: "", edit: null } }, effects: [] };
	return addMark(reader, { type, lines, note: "" });
}

/** Selected lines without the empty ones at their ends: an annotation names the lines its quote is on. */
function withText(lines, [from, to]) {
	const plain = plainLines(lines);
	let [first, last] = [from, to];
	while (first < last && !plain[first - 1]) first++;
	while (last > first && !plain[last - 1]) last--;
	return plain[first - 1] ? [first, last] : [from, to];
}

/** The reader with one more annotation, saved, the cursor on its row; one that is there already is said, not doubled. */
function addMark(reader, { type, lines, note }) {
	const mark = { type, lines, quote: lines ? quoteOf(reader.lines, ...lines) : "", note };
	const closed = { ...reader, select: null, note: null };
	if (reader.marks.some((other) => markId(other) === markId(mark))) return { reader: closed, effects: [], notice: `${whereOf(lines)} is marked ${type} already` };
	return { reader: seek({ ...closed, marks: sortMarks([...reader.marks, mark]) }, { mark: markId(mark), line: lines?.[1] ?? 1 }), effects: [SAVE] };
}

/** The keys of the note being typed. */
function noteKey(reader, key) {
	const note = reader.note;
	const typed = (text) => ({ reader: { ...reader, note: { ...note, text } }, effects: [] });
	if (key.startsWith(PASTE)) return typed(note.text + key.slice(PASTE.length).replace(/\s+/g, " "));
	if ([...key].length === 1) {
		const code = key.codePointAt(0);
		if (code >= 0x20 && code !== 0x7f) return typed(note.text + key);
	}
	switch (key) {
		case "backspace":
			return typed([...note.text].slice(0, -1).join(""));
		case "esc":
			return { reader: { ...reader, note: null }, effects: [], notice: note.edit == null ? "no annotation added" : "the note stays as it was" };
		case "enter": {
			const text = note.text.trim();
			if (!text && NOTE_REQUIRED.has(note.type)) return { reader, effects: [], notice: `a ${note.type} needs a note: type it (esc cancels)` };
			if (note.edit == null) return addMark(reader, { type: note.type, lines: note.lines, note: text });
			const before = reader.marks[note.edit];
			const closed = { ...reader, note: null };
			if (!before || before.note === text) return { reader: closed, effects: [] };
			return { reader: { ...closed, marks: reader.marks.map((mark, index) => (index === note.edit ? { ...mark, note: text } : mark)) }, effects: [SAVE] };
		}
		default:
			return { reader, effects: [] };
	}
}

/**
 * The reader's mouse reducer, `reduceMouse`'s actions: a click on a row puts the cursor on it,
 * the wheel moves the cursor. While a note is typed the mouse does nothing.
 *
 * @returns {Reader}
 */
export function reduceReaderMouse(reader, action) {
	if (reader.note) return reader;
	const last = readerItems(reader).length - 1;
	if (action?.type === "wheel") return { ...reader, at: clamp(reader.at + (Number(action.delta) || 0), 0, last) };
	if (action?.type === "click" && Number.isInteger(action.row) && action.row >= 0 && action.row <= last) return { ...reader, at: action.row };
	return reader;
}

/* Rendering */

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;
const NO_WIDTH = /[\u0300-\u036f\u200b-\u200d\ufe00-\ufe0f]/u;

/** How many terminal columns a text takes: wide characters two, combining ones none. */
export function columns(text) {
	let n = 0;
	for (const char of String(text)) n += NO_WIDTH.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
	return n;
}

/** A source line as the terminal can show it: tabs as four spaces, other control characters dropped. */
const clean = (line) => String(line).replace(/\t/g, "    ").replace(/[\u0000-\u001f\u007f]/g, "");

/**
 * A text as the rows that fit `width` columns, broken between words; a word wider than a row is
 * cut. Rows after the first start with `hang`.
 */
export function wrap(text, width, hang = "") {
	if (!Number.isFinite(width) || columns(text) <= width) return [text];
	const room = Math.max(1, width);
	const rows = [];
	let row = "";
	let used = 0;
	let empty = true; // nothing but the row's own indent on it yet
	const next = () => {
		rows.push(row.trimEnd());
		row = hang;
		used = columns(hang);
		empty = true;
	};
	for (const piece of text.match(/\s+|\S+/g) ?? []) {
		const size = columns(piece);
		if (!piece.trim()) {
			// The line's own indent opens its first row; a space a later row would start with, or
			// any row would end with, is dropped.
			const ownIndent = empty && !rows.length;
			if ((empty && !ownIndent) || used + size > room) continue;
			row += piece;
			used += size;
			continue;
		}
		if (used + size > room && !empty) next();
		if (used + size <= room) {
			row += piece;
			used += size;
			empty = false;
			continue;
		}
		for (const char of piece) {
			const one = columns(char);
			if (used + one > room && !empty) next();
			row += char;
			used += one;
			empty = false;
		}
	}
	rows.push(row.trimEnd());
	return rows;
}

/** A heading's own line: bold in colour. */
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;

/**
 * The reader as the tab's body: a head line (the path, the cursor's line, the annotations or
 * the selection, and what is wrong: read-only, not saved), the window of the document around the
 * cursor — its item mid-screen, lines wrapped to the width — and, while a note is typed, the note
 * on the last rows. `rows` is the hit map (`{ i, index }`, `index` into `readerItems`), `styles`
 * what the paint layer does with each row: `{ i, gutter, bar, tone, cursor }`.
 */
export function readerBody(reader, height, width = Infinity) {
	if (height <= 0) return { lines: [], cursor: -1, redRows: [], rows: [], styles: [] };
	const items = readerItems(reader);
	const at = clamp(reader.at, 0, items.length - 1);
	const head = headLine(reader, items[at]);
	const prompt = reader.note ? promptRows(reader, width).slice(-PROMPT_ROWS).slice(0, Math.max(0, height - 2)) : [];
	const room = Math.max(0, height - 1 - prompt.length);
	const shown = windowRows(reader, items, at, room, width);
	const lines = [head];
	const rows = [];
	const styles = [];
	for (const row of shown) {
		rows.push({ i: lines.length, index: row.index });
		styles.push({ i: lines.length, ...row.style });
		lines.push(row.text);
	}
	if (prompt.length) {
		while (lines.length < 1 + room) lines.push("");
		for (const text of prompt) {
			styles.push({ i: lines.length, gutter: 0, bar: null, tone: "prompt", cursor: false });
			lines.push(text);
		}
	}
	return { lines: lines.slice(0, height), cursor: -1, redRows: [], rows: rows.filter((row) => row.i < height), styles: styles.filter((style) => style.i < height) };
}

/** The window of rows around the cursor's item: it sits mid-screen, less so near the document's ends, and a short document starts at the top. */
function windowRows(reader, items, at, room, width) {
	if (room <= 0 || !items.length) return [];
	const numWidth = Math.max(2, String(reader.lines.length).length);
	const picked = reader.select == null ? null : selection(reader, items[at]);
	const marked = new Uint8Array(reader.lines.length + 2);
	for (const mark of reader.marks) if (mark.lines) for (let line = mark.lines[0]; line <= mark.lines[1]; line++) marked[line] = 1;
	const kind = lineKinds(reader.lines);
	const rowsOf = (index) => {
		const item = items[index];
		const cursor = index === at;
		const lead = `${cursor ? ">" : " "} ${item.kind === "line" ? String(item.line).padStart(numWidth) : " ".repeat(numWidth)} `;
		const blank = " ".repeat(lead.length);
		if (item.kind === "mark") {
			const mark = reader.marks[item.index];
			const note = mark.note ? `: ${mark.note.replace(/\s*\n\s*/g, " ↵ ")}` : "";
			const text = `↳ ${mark.type} · ${whereOf(mark.lines)}${mark.stale ? " (its text is not found)" : ""}${note}`;
			return wrap(text, Math.max(8, width - lead.length), "  ").map((piece, k) => ({
				text: `${k ? blank : lead}${piece}`,
				index,
				style: { gutter: lead.length, bar: null, tone: "mark", cursor },
			}));
		}
		const raw = clean(reader.lines[item.line - 1]);
		const selected = picked && item.line >= picked[0] && item.line <= picked[1];
		const bar = selected ? "▌" : marked[item.line] ? "┃" : " ";
		const tone = kind[item.line - 1] === "text" && HEADING.test(raw) ? "heading" : null;
		const indent = raw.match(/^ */)[0];
		const textWidth = Math.max(8, width - lead.length - 2);
		return wrap(raw, textWidth, indent.length < textWidth / 2 ? indent : "").map((piece, k) => ({
			text: `${k ? blank : lead}${bar} ${piece}`.trimEnd(),
			index,
			style: { gutter: lead.length, bar: selected ? "select" : marked[item.line] ? "mark" : null, tone, cursor },
		}));
	};
	const mine = rowsOf(at).slice(0, room);
	const want = Math.floor((room - mine.length) / 2);
	let above = [];
	let up = at - 1;
	const fillAbove = (count) => {
		while (up >= 0 && above.length < count) above = [...rowsOf(up--), ...above];
		if (above.length > count) above = above.slice(above.length - count);
	};
	fillAbove(want);
	const below = [];
	for (let down = at + 1; down < items.length && above.length + mine.length + below.length < room; down++) below.push(...rowsOf(down));
	below.length = Math.min(below.length, room - above.length - mine.length);
	// The document's end is on screen with room to spare: more of what is above fills it.
	fillAbove(room - mine.length - below.length);
	return [...above, ...mine, ...below];
}

/** The reader's head line. */
function headLine(reader, item) {
	const parts = [reader.path];
	if (reader.select != null) parts.push(`${whereOf(selection(reader, item))} selected`);
	else parts.push(`L${lineOf(reader, item)}/${reader.lines.length}`);
	parts.push(reader.marks.length ? `${countOf(reader.marks.length, "annotation")}: n next, N previous` : "no annotations yet");
	if (reader.claimedBy) parts.push(`read-only: runner pid ${reader.claimedBy} is working this ticket`);
	if (reader.unsaved) parts.push("NOT SAVED: esc tries again");
	return parts.join(" · ");
}

/** The note being typed, as rows: what it is on, then its text and a caret. */
function promptRows(reader, width) {
	const note = reader.note;
	return wrap(`${note.type} · ${whereOf(note.lines)} › ${note.text.replace(/\n/g, " ↵ ")}█`, Math.max(8, width), "  ");
}

/** The first of `shapes` that fits `width` columns, else the last (the shortest). */
const fitting = (width, ...shapes) => shapes.find((shape) => shape.length <= width) ?? shapes.at(-1);

/**
 * The footer's two lines while the reader is open: the keys that work where the cursor is — a
 * line, an annotation's row, the note being typed — each in the longest wording `width` holds.
 *
 * @returns {[string, string]}
 */
export function readerKeys(reader, width = Infinity) {
	if (reader.note) {
		const what = `${reader.note.type} on ${whereOf(reader.note.lines)}`;
		return [
			fitting(width, "type the note · backspace delete · enter save to the file · esc cancel", "enter save · esc cancel · backspace delete"),
			fitting(width, `${what} of ${reader.path}`, what),
		];
	}
	if (reader.claimedBy) {
		return ["read-only while a runner works this ticket", fitting(width, "↑↓ move · f b page · n next annotation · o browser · esc back", "↑↓ move · f b page · esc back")];
	}
	const move = fitting(
		width,
		"↑↓ move · f b page · g G ends · space select lines · w whole-document note · o browser · esc back",
		"↑↓ move · f b page · space select · w document note · o browser · esc back",
		"↑↓ move · f b page · space select · w doc note · esc back",
		"↑↓ f b · space select · w doc note · esc back",
	);
	const item = readerItems(reader)[reader.at];
	if (item?.kind === "mark") {
		return [fitting(width, "e edit the note · x remove the annotation · n next · N previous", "e edit note · x remove · n next · N previous"), move];
	}
	return [fitting(width, "c comment · q question · d delete · v verify · u unclear · r replace", "c q d v u r mark the line · enter names them"), move];
}
