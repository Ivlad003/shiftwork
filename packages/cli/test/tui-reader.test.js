import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadTickets, openTracker } from "../src/core/index.js";

import { readAnnotations, readSource, saveAnnotations } from "../src/annotate-docs.js";
import { findQuote, squash } from "../src/annotate-page/anchor.js";
import { dashboardLayout, renderDashboard } from "../src/dashboard.js";
import { renderMarkdown } from "../src/markdown.js";
import { createTuiControls, readDocument, reduceKey, reduceMouse, saveReaderMarks } from "../src/tui-controls.js";
import { columns, openReader, placeMarks, plainLines, quoteOf, readerBody, readerItems, readerKeys, reduceReader, reduceReaderMouse, reloadReader, storedMarks, wrap } from "../src/tui-reader.js";

const GUIDE = [
	"# Payments guide", // 1
	"", // 2
	"A refund returns the money to the **original** payment method.", // 3
	"", // 4
	"- The amount cannot exceed what was paid.", // 5
	"- See [the policy](https://example.com/policy) for `partial` refunds.", // 6
	"", // 7
	"```js", // 8
	"const fee = *rate* _ amount; // `raw`", // 9
	"```", // 10
	"", // 11
	"| Plan | Fee |", // 12
	"|------|:---:|", // 13
	"| Pro  | 2 % |", // 14
	"", // 15
	"## Cancelling", // 16
	"", // 17
	"An order can be cancelled before it ships.", // 18
];
const doc = (annotations = [], extra = {}) => ({ path: "docs/guide.md", lines: [...GUIDE, ""], annotations, version: "v1", claimedBy: null, ...extra });
const note = (type, lines, quote, text = "") => ({ type, lines, quote, note: text });

/** Feed keys to the reader's reducer; a string of several characters is typed one by one after `type:`. */
function press(reader, ...keys) {
	let last = { reader, effects: [], notice: undefined };
	const all = [];
	for (const key of keys.flatMap((k) => (k.startsWith("type:") ? [...k.slice(5)] : [k]))) {
		last = reduceReader(last.reader, key);
		all.push(...last.effects);
	}
	return { ...last, effects: all };
}
const under = (reader) => readerItems(reader)[reader.at];
const toLine = (reader, line) => ({ ...reader, at: readerItems(reader).findIndex((item) => item.kind === "line" && item.line === line) });

/** A repo with a ticket and a document. */
async function repo() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "sw-reader-")));
	const files = {
		".scratch/demo/issues/01-build.md": "# 01: Build it\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Verify:** `npm test`\n\n- [ ] it works\n",
		"docs/guide.md": `${GUIDE.join("\n")}\n`,
	};
	for (const [path, text] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), text);
	}
	return root;
}
const frame = (root) => ({
	run: null,
	tickets: [{ feature: "demo", number: "01", title: "Build it", status: "ready-for-agent", blockedBy: [], verify: ["npm test"], path: join(root, ".scratch", "demo", "issues", "01-build.md") }],
	frontier: [{ feature: "demo", number: "01", blockedBy: [] }],
	claims: [],
	files: [".scratch/demo/issues/01-build.md", "docs/guide.md"],
});

// --- The document as the reader holds it ---

test("readSource: the body's lines, the annotations and their version, with nothing rendered", async () => {
	const root = await repo();
	const plain = await readSource(root, "docs/guide.md");
	assert.deepEqual(plain.lines, [...GUIDE, ""]);
	assert.deepEqual(plain.annotations, []);
	assert.equal(plain.claimedBy, null);
	assert.equal(plain.ticket, false);
	await saveAnnotations(root, "docs/guide.md", [note("delete", [18, 18], "An order can be cancelled before it ships.")]);
	const marked = await readSource(root, "docs/guide.md");
	assert.deepEqual(marked.lines.slice(0, GUIDE.length), GUIDE); // the block is not the body's
	assert.deepEqual(marked.lines.slice(GUIDE.length).join(""), "");
	assert.deepEqual(marked.annotations, [note("delete", [18, 18], "An order can be cancelled before it ships.")]);
	assert.notEqual(marked.version, plain.version);
	assert.equal((await readSource(root, ".scratch/demo/issues/01-build.md")).ticket, true);
	await assert.rejects(readSource(root, "docs/none.md"), /no such file/);
	// readDocument takes the path a ticket row carries: absolute.
	assert.equal((await readDocument(root, { path: join(root, "docs", "guide.md") })).path, "docs/guide.md");
});

test("plainLines and quoteOf: markdown's marks dropped, code as written, nothing for a fence or a table's rule", () => {
	const plain = plainLines(GUIDE);
	assert.equal(plain[0], "Payments guide");
	assert.equal(plain[2], "A refund returns the money to the original payment method.");
	assert.equal(plain[4], "The amount cannot exceed what was paid.");
	assert.equal(plain[5], "See the policy for partial refunds.");
	assert.deepEqual([plain[7], plain[8], plain[9]], ["", "const fee = *rate* _ amount; // `raw`", ""]);
	assert.deepEqual([plain[11], plain[12], plain[13]], ["Plan Fee", "", "Pro 2 %"]);
	assert.equal(quoteOf(GUIDE, 5, 6), "The amount cannot exceed what was paid. See the policy for partial refunds.");
	assert.equal(quoteOf(GUIDE, 2, 2), ""); // an empty line has nothing to quote
	assert.equal(quoteOf(GUIDE, 8, 8), "```js"); // a line with no text of its own is quoted as written
	assert.equal(quoteOf(["---", "title: A *b*", "---", "", "# T"], 2, 2), "title: A *b*"); // front matter is shown as written
	const long = quoteOf([`${"word ".repeat(80)}end`], 1, 1);
	assert.ok(long.includes(" … ") && long.length <= 240);
});

test("a quote made here is found in the text the browser page renders", () => {
	const page = squash(renderMarkdown(GUIDE.join("\n")).html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
	for (const [from, to] of [[1, 1], [3, 3], [5, 6], [9, 9], [12, 14], [14, 14], [16, 18], [3, 18]]) {
		const quote = quoteOf(GUIDE, from, to);
		assert.ok(findQuote(page, quote), `L${from}–${to}: ${quote}`);
	}
});

test("placeMarks: a quote keeps its lines, follows its text when it moved, and is stale when it is gone", () => {
	const marks = placeMarks(GUIDE, [
		note("comment", null, "", "about all of it"),
		note("delete", [18, 18], "An order can be cancelled before it ships."),
		note("question", [3, 5], "the original payment method", "which one?"), // a part of the lines it names
		note("verify", [2, 2], "The amount cannot exceed what was paid."), // the text is three lines lower now
		note("unclear", [40, 41], "a sentence nobody wrote"),
	]);
	assert.deepEqual(marks.map((m) => [m.type, m.lines, Boolean(m.stale)]), [
		["comment", null, false],
		["question", [3, 5], false],
		["verify", [5, 5], false],
		["delete", [18, 18], false],
		["unclear", [18, 18], true], // capped at the last line
	]);
	// A few characters far from their lines are not the quote.
	assert.equal(placeMarks([...Array(200).fill("filler text that goes on and on for a while"), "paid"], [note("delete", [1, 1], "paid")])[0].stale, true);
});

test("readerItems: whole-document notes, then each line with the annotations that end on it", () => {
	const reader = openReader(doc([note("comment", null, "", "all"), note("delete", [5, 6], "The amount cannot exceed what was paid."), note("verify", [6, 6], "See the policy")]));
	assert.equal(reader.lines.length, 18); // the empty line a file ends with is not a line to read
	const items = readerItems(reader);
	assert.deepEqual(items.slice(0, 2), [{ kind: "mark", index: 0 }, { kind: "line", line: 1 }]);
	assert.deepEqual(items.slice(6, 9), [{ kind: "line", line: 6 }, { kind: "mark", index: 1 }, { kind: "mark", index: 2 }]);
	assert.deepEqual(under(reader), { kind: "line", line: 1 }); // the cursor opens on the first line, under the notes
	assert.deepEqual(under(openReader(doc(), { line: 16 })), { kind: "line", line: 16 });
	assert.deepEqual(under(openReader(doc(), { line: 999 })), { kind: "line", line: 18 });
	assert.deepEqual(openReader({ path: "e.md", lines: [""], annotations: [], version: "v" }).lines, [""]);
});

// --- Keys ---

test("reducer: the cursor moves over lines and annotation rows; n and N jump between annotations", () => {
	const reader = openReader(doc([note("delete", [5, 5], "The amount cannot exceed what was paid."), note("verify", [16, 16], "Cancelling")]));
	assert.deepEqual(under(press(reader, "down", "j").reader), { kind: "line", line: 3 });
	assert.deepEqual(under(press(reader, "down", "k", "up").reader), { kind: "line", line: 1 }); // clamped at the top
	assert.deepEqual(under(press(reader, "end").reader), { kind: "line", line: 18 });
	assert.deepEqual(under(press(reader, "end", "home").reader), { kind: "line", line: 1 });
	assert.deepEqual(under(press(reader, "pagedown").reader), { kind: "line", line: 15 }); // 15 rows: 14 lines and one annotation
	assert.deepEqual(under(press(reader, "pagedown", "pagedown").reader), { kind: "line", line: 18 }); // clamped at the end
	assert.deepEqual(under(press(reader, "pagedown", "pagedown", "pageup").reader), { kind: "line", line: 5 });
	// f, b, g and G do the same: pi-tui's full screen keeps the page keys and Home/End for itself.
	assert.deepEqual(under(press(reader, "f").reader), { kind: "line", line: 15 });
	assert.deepEqual(under(press(reader, "f", "f", "b").reader), { kind: "line", line: 5 });
	assert.deepEqual(under(press(reader, "G").reader), { kind: "line", line: 18 });
	assert.deepEqual(under(press(reader, "G", "g").reader), { kind: "line", line: 1 });
	const first = press(reader, "n");
	assert.deepEqual(under(first.reader), { kind: "mark", index: 0 });
	assert.deepEqual(under(press(first.reader, "n").reader), { kind: "mark", index: 1 });
	assert.equal(press(first.reader, "n", "n").notice, "no annotation below");
	assert.deepEqual(under(press(first.reader, "n", "N").reader), { kind: "mark", index: 0 });
	assert.equal(press(openReader(doc()), "n").notice, "no annotations in this document yet");
	// A key that is not the reader's does nothing, and none of them reaches the runner's commands.
	for (const key of ["s", "p", "/", "1", "tab", "left", "paste:rr"]) assert.deepEqual(press(reader, key), { reader, effects: [] });
});

test("reducer: d, v and u mark the cursor's line at once, the cursor lands on the new row, and the file is saved", () => {
	const start = toLine(openReader(doc()), 18);
	const { reader, effects } = press(start, "d");
	assert.deepEqual(effects, [{ type: "save-annotations" }]);
	assert.deepEqual(storedMarks(reader), [note("delete", [18, 18], "An order can be cancelled before it ships.")]);
	assert.deepEqual(under(reader), { kind: "mark", index: 0 });
	// The next line is one key away, and the same mark twice is said, not doubled.
	const again = press(toLine(reader, 18), "d");
	assert.deepEqual(again.effects, []);
	assert.equal(again.notice, "L18 is marked delete already");
	assert.equal(press(toLine(reader, 18), "v").reader.marks.length, 2);
	assert.equal(press(toLine(reader, 3), "u").reader.marks[0].type, "unclear"); // in document order
	// An empty line has nothing to quote; an annotation's own row is not a line.
	const empty = press(toLine(start, 2), "d");
	assert.deepEqual(empty.effects, []);
	assert.match(empty.notice, /^L2 has no text to mark/);
	assert.match(press(reader, "d").notice, /this row is an annotation: e edits its note, x removes it/);
});

test("reducer: space selects lines, and the mark names the ones with text", () => {
	const start = toLine(openReader(doc()), 4); // an empty line above the list
	const selecting = press(start, " ");
	assert.equal(selecting.reader.select, 4);
	assert.match(selecting.notice, /^selecting from L4/);
	const made = press(selecting.reader, "down", "down", "down", "v"); // L4–7: empty, two bullets, empty
	assert.deepEqual(storedMarks(made.reader), [note("verify", [5, 6], "The amount cannot exceed what was paid. See the policy for partial refunds.")]);
	assert.equal(made.reader.select, null);
	// Upwards works the same; space again, or esc, drops the selection and keeps the reader open.
	const up = press(toLine(start, 6), " ", "up", "d");
	assert.deepEqual(up.reader.marks[0].lines, [5, 6]);
	assert.equal(press(selecting.reader, " ").reader.select, null);
	const dropped = press(selecting.reader, "esc");
	assert.equal(dropped.reader.select, null);
	assert.equal(dropped.reader.path, "docs/guide.md");
	assert.match(press(press(toLine(start, 5), "d").reader, " ").notice, /a selection starts on a line/);
});

test("reducer: c, q and r ask for their note first; its keys are text, enter saves it, esc drops it", () => {
	const start = toLine(openReader(doc()), 3);
	const asking = press(start, "q");
	assert.deepEqual(asking.effects, []);
	assert.deepEqual(asking.reader.note, { type: "question", lines: [3, 3], text: "", edit: null });
	// Every letter is the note's — q, d, r, x and digits too — and so is a pasted text, on one line.
	const typed = press(asking.reader, "type:Is it? rdxq 7", "paste: two\nlines ", "backspace");
	assert.deepEqual(typed.effects, []);
	assert.equal(typed.reader.note.text, "Is it? rdxq 7 two lines");
	assert.equal(typed.reader.marks.length, 0);
	const saved = press(typed.reader, "enter");
	assert.deepEqual(saved.effects, [{ type: "save-annotations" }]);
	assert.deepEqual(storedMarks(saved.reader), [note("question", [3, 3], "A refund returns the money to the original payment method.", "Is it? rdxq 7 two lines")]);
	assert.equal(saved.reader.note, null);
	// A note of nothing is not one; esc leaves no annotation.
	const blank = press(asking.reader, "type:  ", "enter");
	assert.equal(blank.notice, "a question needs a note: type it (esc cancels)");
	assert.ok(blank.reader.note);
	const dropped = press(asking.reader, "type:half", "esc");
	assert.deepEqual([dropped.reader.note, dropped.reader.marks.length, dropped.notice], [null, 0, "no annotation added"]);
	assert.equal(press(start, "c").reader.note.type, "comment");
	assert.equal(press(start, "r").reader.note.type, "replace");
	// w is a comment on the whole document: no lines, no quote.
	const whole = press(start, "w", "type:Check the terms", "enter");
	assert.deepEqual(storedMarks(whole.reader), [note("comment", null, "", "Check the terms")]);
	assert.deepEqual(under(whole.reader), { kind: "mark", index: 0 });
});

test("reducer: on an annotation's row e edits its note and x removes it", () => {
	const reader = press(openReader(doc([note("question", [3, 3], "A refund returns the money", "Why?"), note("delete", [18, 18], "An order can be cancelled before it ships.")])), "n").reader;
	const editing = press(reader, "e");
	assert.deepEqual(editing.reader.note, { type: "question", lines: [3, 3], text: "Why?", edit: 0 });
	const edited = press(editing.reader, "backspace", "type:, and when?", "enter");
	assert.deepEqual(edited.effects, [{ type: "save-annotations" }]);
	assert.equal(edited.reader.marks[0].note, "Why, and when?");
	// The same words are not a change; esc keeps the note; a question cannot lose its note.
	assert.deepEqual(press(editing.reader, "enter").effects, []);
	assert.equal(press(editing.reader, "type:!!", "esc").notice, "the note stays as it was");
	assert.equal(press(editing.reader, "type:!!", "esc").reader.marks[0].note, "Why?");
	assert.match(press(editing.reader, "backspace", "backspace", "backspace", "backspace", "enter").notice, /a question needs a note/);
	assert.deepEqual(press(reader, "enter").reader.note, editing.reader.note); // enter edits too
	// A delete can be given a note, and can lose it.
	const noted = press(reader, "n", "e", "type:dup of L3", "enter");
	assert.equal(noted.reader.marks[1].note, "dup of L3");
	const removed = press(reader, "x");
	assert.deepEqual(removed.effects, [{ type: "save-annotations" }]);
	assert.deepEqual(removed.reader.marks.map((m) => m.type), ["delete"]);
	assert.deepEqual(under(removed.reader), { kind: "line", line: 3 }); // back on the line it was under
	assert.match(press(toLine(reader, 1), "x").notice, /x removes an annotation: move onto its row/);
	assert.match(press(toLine(reader, 1), "e").notice, /e edits an annotation's note/);
	assert.match(press(toLine(reader, 1), "enter").notice, /c comment · q question · d delete · v verify · u unclear · r replace/);
});

test("reducer: o opens the browser page at the cursor's line; esc closes the reader", () => {
	const reader = toLine(openReader(doc()), 16);
	const browser = press(reader, "o");
	assert.deepEqual(browser.effects, [{ type: "annotate", path: "docs/guide.md", line: 16 }]);
	assert.equal(browser.reader, reader);
	assert.deepEqual(press(reader, "esc"), { reader: null, effects: [] });
	assert.deepEqual(press(reader, "backspace"), { reader: null, effects: [] });
});

test("reducer: a ticket a live runner holds is read, not marked", () => {
	const reader = press(openReader(doc([note("delete", [18, 18], "An order can be cancelled before it ships.")], { claimedBy: 4242 })), "n").reader;
	for (const key of ["x", "e", "w"]) {
		const refused = press(reader, key);
		assert.deepEqual(refused.effects, []);
		assert.match(refused.notice, /^read-only: runner pid 4242 is working this ticket/);
		assert.equal(refused.reader.note, null);
	}
	assert.match(press(toLine(reader, 3), "d").notice, /^read-only: runner pid 4242/);
	assert.equal(press(toLine(reader, 3), "d").reader.marks.length, 1);
	assert.deepEqual(readerKeys(reader, 80), ["read-only while a runner works this ticket", "↑↓ move · f b page · n next annotation · o browser · esc back"]);
});

test("reducer: while a save has failed esc tries it again, a second esc leaves without the marks, and Ctrl-C asks first", () => {
	const unsaved = { ...press(toLine(openReader(doc()), 18), "d").reader, unsaved: true };
	const tried = press(unsaved, "esc");
	assert.deepEqual(tried.effects, [{ type: "save-annotations", close: true }]);
	assert.equal(tried.reader.asked, "leave");
	const left = press(tried.reader, "esc");
	assert.equal(left.reader, null);
	assert.match(left.notice, /closed docs\/guide\.md without the annotations that were not saved/);
	// Another key between the two is not a yes.
	assert.deepEqual(press(tried.reader, "up", "esc").effects, [{ type: "save-annotations", close: true }]);
	const asked = press(unsaved, "\x03");
	assert.deepEqual(asked.effects, []);
	assert.match(asked.notice, /the annotations are not in the file: esc tries the save again · Ctrl-C again quits without them/);
	assert.deepEqual(press(asked.reader, "\x03").effects, [{ type: "quit" }]);
	// A note half typed is asked about too; with nothing unsaved Ctrl-C quits at once.
	const typing = press(toLine(openReader(doc()), 3), "c", "type:half", "\x03");
	assert.match(typing.notice, /the note is not saved: enter saves it/);
	assert.equal(typing.reader.note.text, "half");
	assert.deepEqual(press(typing.reader, "\x03").effects, [{ type: "quit" }]);
	assert.deepEqual(press(openReader(doc()), "\x03").effects, [{ type: "quit" }]);
});

test("mouse: the wheel and a click move the reader's cursor; a tab label waits for esc", () => {
	const reader = openReader(doc());
	assert.equal(reduceReaderMouse(reader, { type: "wheel", delta: 3 }).at, 3);
	assert.equal(reduceReaderMouse(reader, { type: "wheel", delta: -3 }).at, 0);
	assert.equal(reduceReaderMouse(reader, { type: "click", row: 7 }).at, 7);
	assert.equal(reduceReaderMouse(reader, { type: "click", row: 99 }).at, 0);
	const typing = press(toLine(reader, 3), "c").reader;
	assert.equal(reduceReaderMouse(typing, { type: "wheel", delta: 3 }), typing);
	const view = { tab: "files", reader, run: null, features: [], notice: null };
	const moved = reduceMouse(view, { type: "wheel", delta: 2 }, {});
	assert.equal(moved.state.reader.at, 2);
	const onTab = reduceMouse(view, { type: "click", tab: "queue" }, {});
	assert.equal(onTab.state.tab, "files");
	assert.equal(onTab.state.notice, "esc closes docs/guide.md first");
});

test("reduceKey: while the reader is open every key is its own, and a notice lasts one key", () => {
	const view = { tab: "queue", reader: toLine(openReader(doc()), 18), run: null, features: ["demo"], notice: "saved: 1 annotation in docs/guide.md", dryRun: null };
	const d = { run: null, tickets: [], frontier: [] };
	const marked = reduceKey(view, "d", d); // not the dry-run
	assert.deepEqual(marked.effects, [{ type: "save-annotations" }]);
	assert.equal(marked.state.dryRun ?? null, null);
	assert.equal(marked.state.notice, null);
	assert.equal(reduceKey(view, "r", d).state.reader.note.type, "replace"); // not a run
	assert.equal(reduceKey(view, "2", d).state.tab, "queue");
	assert.equal(reduceKey(view, "q", d).state.reader.note.type, "question"); // not quit
	const closed = reduceKey(view, "esc", d);
	assert.equal(closed.state.reader, null);
	assert.equal(closed.state.tab, "queue");
});

// --- The frame ---

test("wrap and columns: rows break between words, keep the line's indent, cut a word that is too long, and count wide characters as two", () => {
	assert.deepEqual(wrap("one two three four", 9), ["one two", "three", "four"]);
	assert.deepEqual(wrap("    - item that is long", 14, "    "), ["    - item", "    that is", "    long"]);
	assert.deepEqual(wrap("abcdefghij", 4), ["abcd", "efgh", "ij"]);
	assert.deepEqual(wrap("short", 80), ["short"]);
	assert.deepEqual(wrap("no width given, no wrapping", Infinity), ["no width given, no wrapping"]);
	assert.equal(columns("日本語"), 6);
	assert.equal(columns("abc🚀"), 5);
	assert.deepEqual(wrap("日本語のテキスト", 6), ["日本語", "のテキ", "スト"]);
	for (const row of wrap("Перший абзац українською з довгим реченням, яке переноситься", 20)) assert.ok(columns(row) <= 20, row);
});

test("readerBody: a head line, the document around the cursor with numbered lines, annotation rows and gutter marks", () => {
	const reader = toLine(openReader(doc([note("comment", null, "", "about all of it"), note("question", [5, 6], "The amount cannot exceed what was paid.", "Since when?")])), 5);
	const body = readerBody(reader, 30, 70);
	assert.equal(body.lines[0], "docs/guide.md · L5/18 · 2 annotations: n next, N previous");
	assert.deepEqual(body.lines.slice(1, 10), [
		"     ↳ comment · the whole document: about all of it",
		"   1   # Payments guide",
		"   2",
		"   3   A refund returns the money to the **original** payment method.",
		"   4",
		">  5 ┃ - The amount cannot exceed what was paid.",
		"   6 ┃ - See [the policy](https://example.com/policy) for `partial`",
		"     ┃ refunds.",
		"     ↳ question · L5–6: Since when?",
	]);
	assert.ok(body.lines.every((line) => columns(line) <= 70));
	// The hit map names each row's item; a wrapped line's rows are one item.
	assert.deepEqual(body.rows.slice(5, 9).map((row) => row.index), [5, 6, 6, 7]);
	assert.deepEqual(body.rows[0], { i: 1, index: 0 });
	// What the paint layer is told: the cursor's row, a heading, an annotation's row, the marked lines' bar.
	const style = (i) => body.styles.find((s) => s.i === i);
	assert.deepEqual(style(6), { i: 6, gutter: 5, bar: "mark", tone: null, cursor: true });
	assert.equal(style(2).tone, "heading");
	assert.equal(style(9).tone, "mark");
	assert.equal(style(3).bar, null);
	// A heading inside a code block is code.
	const fenced = readerBody(openReader({ path: "c.md", lines: ["```", "# not a heading", "```"], annotations: [], version: "v" }), 10, 60);
	assert.ok(fenced.styles.every((s) => s.tone === null));
});

test("readerBody: the cursor's item sits mid-screen in a long document, the ends fill the room, and a selection shows", () => {
	const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
	const long = openReader({ path: "long.md", lines, annotations: [], version: "v" });
	const top = readerBody(long, 11, 60);
	assert.equal(top.lines.length, 11);
	assert.equal(top.lines[1], ">   1   line 1");
	const middle = readerBody(toLine(long, 100), 11, 60);
	assert.equal(middle.lines[1], "   96   line 96");
	assert.equal(middle.lines[5], "> 100   line 100"); // 4 rows above it, 5 below
	assert.equal(middle.lines.at(-1), "  105   line 105");
	const end = readerBody(toLine(long, 200), 11, 60);
	assert.equal(end.lines.at(-1), "> 200   line 200");
	assert.equal(end.lines[1], "  191   line 191");
	const picked = press(toLine(long, 100), " ", "down", "down").reader;
	const selecting = readerBody(picked, 11, 60);
	assert.equal(selecting.lines[0], "long.md · L100–102 selected · no annotations yet");
	assert.deepEqual(selecting.lines.filter((line) => line.includes("▌")), ["  100 ▌ line 100", "  101 ▌ line 101", "> 102 ▌ line 102"]);
	assert.equal(selecting.styles.find((s) => s.i === 5).bar, "select");
	// A frame with no room is still a frame.
	assert.deepEqual(readerBody(long, 1, 60).lines, ["long.md · L1/200 · no annotations yet"]);
	assert.deepEqual(readerBody(long, 0, 60).lines, []);
});

test("readerBody: the note being typed is on the last rows, a long one by its end; the head says what is wrong", () => {
	const typing = press(toLine(openReader(doc()), 3), "q", "type:Is this still so?").reader;
	const body = readerBody(typing, 12, 60);
	assert.equal(body.lines.length, 12);
	assert.equal(body.lines.at(-1), "question · L3 › Is this still so?█");
	assert.equal(body.styles.at(-1).tone, "prompt");
	const long = press(typing, `type:${" more words".repeat(30)}`).reader;
	const rows = readerBody(long, 12, 60).lines.slice(-3);
	assert.ok(rows.at(-1).endsWith("more words█"));
	assert.ok(rows.every((row) => columns(row) <= 60));
	assert.deepEqual(readerKeys(typing, 80), ["type the note · backspace delete · enter save to the file · esc cancel", "question on L3 of docs/guide.md"]);
	assert.deepEqual(readerKeys(typing, 50), ["enter save · esc cancel · backspace delete", "question on L3 of docs/guide.md"]);
	const failed = { ...press(toLine(openReader(doc()), 18), "d").reader, unsaved: true };
	assert.match(readerBody(failed, 12, 100).lines[0], / · NOT SAVED: esc tries again$/);
	assert.match(readerBody(openReader(doc([], { claimedBy: 77 })), 12, 100).lines[0], / · read-only: runner pid 77 is working this ticket$/);
});

test("readerKeys: the keys that work where the cursor is, in the wording the width holds", () => {
	const reader = openReader(doc([note("delete", [1, 1], "Payments guide")]));
	assert.deepEqual(readerKeys(reader, 80), [
		"c comment · q question · d delete · v verify · u unclear · r replace",
		"↑↓ move · f b page · space select · w document note · o browser · esc back",
	]);
	assert.equal(readerKeys(reader, 120)[1], "↑↓ move · f b page · g G ends · space select lines · w whole-document note · o browser · esc back");
	assert.deepEqual(readerKeys(press(reader, "n").reader, 80)[0], "e edit the note · x remove the annotation · n next · N previous");
	assert.deepEqual(readerKeys(reader, 60), ["c q d v u r mark the line · enter names them", "↑↓ move · f b page · space select · w doc note · esc back"]);
	assert.deepEqual(readerKeys(press(reader, "n").reader, 46), ["e edit note · x remove · n next · N previous", "↑↓ f b · space select · w doc note · esc back"]);
	for (const width of [120, 80, 60, 46]) for (const line of readerKeys(reader, width)) assert.ok(line.length <= width, line);
});

test("dashboard: the reader takes the tab's place, with its own footer; a notice takes the blank line, so the text does not jump", () => {
	const reader = toLine(openReader(doc([note("question", [5, 5], "The amount cannot exceed what was paid.", "Since when?")])), 5);
	const state = { run: null, tickets: [], frontier: [], tab: "files", files: ["docs/guide.md"], now: new Date("2026-12-24T10:00:00Z"), reader };
	const lines = renderDashboard(state, { width: 80, height: 16 });
	assert.equal(lines.length, 16);
	assert.match(lines[0], /\[7 Files\]/);
	assert.equal(lines[1], "");
	assert.equal(lines[2], "docs/guide.md · L5/18 · 1 annotation: n next, N previous");
	assert.deepEqual(lines.slice(-2), readerKeys(reader, 80));
	assert.ok(lines.includes(">  5 ┃ - The amount cannot exceed what was paid."));
	assert.ok(lines.includes("     ↳ question · L5: Since when?"));
	const noticed = renderDashboard({ ...state, notice: "saved: 1 annotation in docs/guide.md" }, { width: 80, height: 16 });
	assert.equal(noticed[1], "» saved: 1 annotation in docs/guide.md");
	assert.deepEqual(noticed.slice(2), lines.slice(2));
	// A click lands on the reader's item; the tab's own rows are not under it.
	const layout = dashboardLayout(state, { width: 80, height: 16 });
	const y = layout.lines.indexOf("     ↳ question · L5: Since when?");
	assert.deepEqual(readerItems(reader)[layout.rows.find((row) => row.y === y).index], { kind: "mark", index: 0 });
	// The plain-text fallback prints a window of the document, not the whole queue under it.
	const plain = renderDashboard(state);
	assert.ok(plain.includes(">  5 ┃ - The amount cannot exceed what was paid."));
	assert.deepEqual(plain.slice(-2), readerKeys(reader));
	assert.ok(!plain.some((line) => line.startsWith("Tickets:")));
});

test("dashboard in colour: the cursor's rows are reverse video across the width, and a document's words are never status words", () => {
	const text = ["# Status", "", "✔ done · resolved and ▶ working pid 12 are words here, in a line that wraps once.", "» not a notice"];
	const reader = toLine(openReader({ path: "s.md", lines: text, annotations: [note("delete", [4, 4], "» not a notice")], version: "v" }), 3);
	const lines = renderDashboard({ run: null, tickets: [], frontier: [], tab: "files", files: ["s.md"], reader }, { width: 60, height: 14, color: true });
	const rows = lines.filter((line) => line.includes("\x1b[7m"));
	assert.equal(rows.length, 2); // the cursor's line wraps onto two rows: both are its
	for (const row of rows) assert.equal(columns(row.replace(/\x1b\[[0-9;]*m/g, "")), 60);
	const body = lines.slice(2, -2).join("\n");
	assert.ok(!body.includes("\x1b[32m") && !body.includes("\x1b[36m")); // no green "done", no cyan "working"
	assert.ok(lines.some((line) => line.includes("\x1b[1m# Status") || line.includes("\x1b[1m  # Status"))); // a heading is bold
	assert.ok(lines.some((line) => /\x1b\[33m↳ delete · L4\x1b\[39m/.test(line))); // an annotation's row is yellow
	assert.ok(lines.some((line) => line.includes("\x1b[33m┃\x1b[39m » not a notice"))); // the bar is, the text is not
});

// --- The file ---

test("controls: a opens the ticket in the reader, a mark is written to the file's block, and esc comes back", async () => {
	const root = await repo();
	const controls = createTuiControls({ root });
	controls.setDashboard(frame(root));
	await controls.handleKey("down"); // the ticket row
	await controls.handleKey("a");
	assert.equal(controls.view.reader.path, ".scratch/demo/issues/01-build.md");
	assert.equal(controls.view.notice, null);
	for (const key of ["end", "v"]) await controls.handleKey(key); // the last line: "- [ ] it works"
	assert.equal(controls.view.notice, "saved: 1 annotation in .scratch/demo/issues/01-build.md");
	assert.deepEqual(await readAnnotations(root, ".scratch/demo/issues/01-build.md"), [note("verify", [8, 8], "it works")]);
	const text = await readFile(join(root, ".scratch/demo/issues/01-build.md"), "utf8");
	assert.match(text, /## Comments\n\n<!-- shiftwork:annotations -->\n### Annotations/); // a ticket keeps its fields above
	assert.equal((await loadTickets(root))[0].status, "ready-for-agent");
	// A question with its note, typed here; then the first mark removed.
	for (const key of ["home", "q", ..."What is built?", "enter"]) await controls.handleKey(key);
	assert.equal(controls.view.notice, "saved: 2 annotations in .scratch/demo/issues/01-build.md");
	assert.deepEqual(under(controls.view.reader), { kind: "mark", index: 0 });
	for (const key of ["n", "x"]) await controls.handleKey(key);
	assert.deepEqual(await readAnnotations(root, ".scratch/demo/issues/01-build.md"), [note("question", [1, 1], "01: Build it", "What is built?")]);
	for (const key of ["N", "x"]) await controls.handleKey(key);
	assert.equal(controls.view.notice, "saved: no annotations left in .scratch/demo/issues/01-build.md");
	assert.doesNotMatch(await readFile(join(root, ".scratch/demo/issues/01-build.md"), "utf8"), /shiftwork:annotations/);
	await controls.handleKey("esc");
	assert.equal(controls.view.reader, null);
	assert.equal(controls.view.tab, "queue");
});

test("controls: a file that cannot be read leaves the list there; o from the reader opens the browser page", async () => {
	const root = await repo();
	const opened = [];
	const controls = createTuiControls({ root, annotate: async (_root, effect) => (opened.push(effect), { path: effect.path, url: "http://127.0.0.1:1/#/x" }) });
	controls.setDashboard(frame(root));
	await controls.handleKey("a"); // the feature row: demo has no spec.md
	assert.equal(controls.view.reader, null);
	assert.equal(controls.view.notice, "cannot open .scratch/demo/spec.md: no such file");
	for (const key of ["7", "down", "right", "down", "enter"]) await controls.handleKey(key); // docs/ → guide.md
	assert.equal(controls.view.reader.path, "docs/guide.md");
	for (const key of ["pagedown", "o"]) await controls.handleKey(key);
	assert.deepEqual(opened, [{ type: "annotate", path: "docs/guide.md", line: 16 }]);
	assert.equal(controls.view.reader.path, "docs/guide.md"); // the reader stays open beside it
	assert.match(controls.view.notice, /^annotate: docs\/guide\.md · http/);
});

test("controls: a save meets annotations written meanwhile and keeps both lists", async () => {
	const root = await repo();
	const controls = createTuiControls({ root });
	controls.setDashboard(frame(root));
	for (const key of ["7", "down", "right", "down", "enter"]) await controls.handleKey(key);
	// A browser tab, or an agent, writes the file while the reader is open.
	await saveAnnotations(root, "docs/guide.md", [note("comment", [1, 1], "Payments guide", "from the page")]);
	for (const key of ["end", "d"]) await controls.handleKey(key);
	assert.equal(controls.view.notice, "saved: 2 annotations in docs/guide.md");
	assert.deepEqual(await readAnnotations(root, "docs/guide.md"), [
		note("comment", [1, 1], "Payments guide", "from the page"),
		note("delete", [18, 18], "An order can be cancelled before it ships."),
	]);
	assert.deepEqual(controls.view.reader.marks.map((m) => m.type), ["comment", "delete"]); // the reader shows theirs too
	// The agent acts on the page's item and deletes it; the reader's next save does not bring it back.
	await saveAnnotations(root, "docs/guide.md", [note("delete", [18, 18], "An order can be cancelled before it ships.")]);
	for (const key of ["home", "down", "down", "down", "u"]) await controls.handleKey(key); // L1, its comment's row, L2, L3
	assert.deepEqual((await readAnnotations(root, "docs/guide.md")).map((a) => a.type), ["unclear", "delete"]);
	// saveReaderMarks is the same save, for a caller with its own list.
	const before = await readSource(root, "docs/guide.md");
	await saveAnnotations(root, "docs/guide.md", [...before.annotations, note("comment", null, "", "whole")]);
	const merged = await saveReaderMarks(root, { path: "docs/guide.md", marks: before.annotations.slice(1), base: before.annotations, version: before.version });
	assert.deepEqual(merged.annotations.map((a) => a.type), ["delete", "comment"]);
});

test("controls: a mark that cannot be written stays in the reader, said to be unsaved, until a save goes through", async () => {
	const root = await repo();
	const controls = createTuiControls({ root });
	controls.setDashboard(frame(root));
	for (const key of ["down", "a", "end"]) await controls.handleKey(key);
	// A runner takes the ticket while it is open: its file is the runner's now.
	const tracker = openTracker(root);
	const claim = await tracker.claim((await loadTickets(root))[0]);
	const before = await readFile(join(root, ".scratch/demo/issues/01-build.md"), "utf8");
	await controls.handleKey("d");
	assert.match(controls.view.notice, /^not saved: a runner \(pid \d+\) is working this ticket: its file is the runner's until the shift ends · esc tries again$/);
	assert.equal(controls.view.reader.unsaved, true);
	assert.equal(controls.view.reader.marks.length, 1);
	assert.equal(await readFile(join(root, ".scratch/demo/issues/01-build.md"), "utf8"), before);
	const shown = renderDashboard({ ...frame(root), ...controls.view }, { width: 120, height: 14 });
	assert.match(shown.find((line) => line.startsWith(".scratch/")), / · NOT SAVED: esc tries again$/);
	// esc tries again and stays; once the shift is over the same esc saves and closes.
	await controls.handleKey("esc");
	assert.match(controls.view.notice, / · esc again closes without them$/);
	assert.equal(controls.view.reader.marks.length, 1);
	await tracker.release(claim);
	await controls.handleKey("up");
	await controls.handleKey("esc");
	assert.equal(controls.view.reader, null);
	assert.equal(controls.view.notice, "saved: 1 annotation in .scratch/demo/issues/01-build.md");
	assert.deepEqual(await readAnnotations(root, ".scratch/demo/issues/01-build.md"), [note("delete", [8, 8], "it works")]);
});

test("controls: a ticket a runner holds opens read-only; a second esc leaves a file that is gone", async () => {
	const root = await repo();
	const tracker = openTracker(root);
	const claim = await tracker.claim((await loadTickets(root))[0]);
	const controls = createTuiControls({ root });
	controls.setDashboard(frame(root));
	for (const key of ["down", "a"]) await controls.handleKey(key);
	assert.equal(controls.view.reader.claimedBy, process.pid);
	assert.match(controls.view.notice, /^runner pid \d+ is working this ticket: read-only until the shift ends$/);
	assert.deepEqual(await controls.handleKey("d"), []);
	assert.equal(controls.view.reader.marks.length, 0);
	await controls.handleKey("esc");
	await tracker.release(claim);
	// The document is deleted under an open reader: the mark has nowhere to go, and the reader can still be left.
	for (const key of ["7", "down", "right", "down", "enter", "end", "d"]) await controls.handleKey(key);
	assert.equal(controls.view.reader.unsaved, false);
	await rm(join(root, "docs", "guide.md"));
	for (const key of ["home", "d"]) await controls.handleKey(key);
	assert.match(controls.view.notice, /^not saved: docs\/guide\.md: no such file · esc tries again$/);
	await controls.handleKey("esc");
	assert.equal(controls.view.reader.path, "docs/guide.md");
	await controls.handleKey("esc");
	assert.equal(controls.view.reader, null);
	assert.match(controls.view.notice, /closed docs\/guide\.md without the annotations that were not saved/);
});

test("reloadReader: after a save the cursor stays on its annotation, or on its line", () => {
	const reader = press(toLine(openReader(doc()), 18), "d").reader;
	const saved = doc([note("comment", [1, 1], "Payments guide", "theirs"), note("delete", [18, 18], "An order can be cancelled before it ships.")], { version: "v2" });
	const next = reloadReader(reader, saved);
	assert.equal(next.version, "v2");
	assert.deepEqual(next.base, saved.annotations);
	assert.equal(next.marks[under(next).index].type, "delete");
	assert.deepEqual(under(reloadReader(toLine(reader, 16), saved)), { kind: "line", line: 16 });
});
