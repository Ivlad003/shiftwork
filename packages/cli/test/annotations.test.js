import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseTicket } from "../src/core/index.js";

import { findAll, findQuote, lowerSameLength, squash } from "../src/annotate-page/anchor.js";
import {
	ANNOTATION_TYPES,
	applyAnnotations,
	BLOCK_END,
	BLOCK_START,
	ELLIPSIS,
	elide,
	formatBlock,
	formatForAgent,
	formatItem,
	normalizeAnnotations,
	QUOTE_MAX,
	splitAnnotations,
} from "../src/annotations.js";

const question = { type: "question", lines: [3, 3], quote: "the gate decides", note: "Why the gate?" };
const remove = { type: "delete", lines: [5, 6], quote: "old words here", note: "" };
const doc = "# Doc\n\nThe gate decides.\n\nOld words\nhere.\n";

test("a plain document gets its annotations in a ## Annotations block at its end", () => {
	const text = applyAnnotations(doc, [question, remove]);
	assert.ok(text.startsWith(doc), "the body's lines are untouched");
	const lines = text.split("\n");
	assert.equal(lines[lines.indexOf(BLOCK_START) + 1], "## Annotations");
	assert.equal(lines.at(-2), BLOCK_END);
	assert.ok(lines.includes('- **question** · L3 · "the gate decides"'), text);
	assert.ok(lines.includes("  > Why the gate?"), text);
	assert.ok(lines.includes('- **delete** · L5–6 · "old words here"'), text);
	// The block says how to act on the types it uses, and only those.
	assert.match(text, /^- `question`: answer it/m);
	assert.match(text, /^- `delete`: remove the quoted text/m);
	assert.doesNotMatch(text, /^- `verify`/m);
});

test("the block reads back as the same annotations, and writing them again changes nothing", () => {
	const text = applyAnnotations(doc, [question, remove]);
	const { body, annotations, found } = splitAnnotations(text);
	assert.equal(found, true);
	assert.deepEqual(annotations, [question, remove]);
	assert.equal(body.trimEnd(), doc.trimEnd());
	assert.equal(applyAnnotations(text, annotations), text);
});

test("no annotations removes the block; a document without one is returned as it is", () => {
	const text = applyAnnotations(doc, [question]);
	assert.equal(applyAnnotations(text, []), doc);
	const ragged = "# Doc\n\ntext\n\n\n";
	assert.equal(applyAnnotations(ragged, []), ragged);
	assert.deepEqual(splitAnnotations(ragged), { body: ragged, annotations: [], found: false });
});

test("a ticket's block goes under ## Comments as ### Annotations, and its fields stay its own", () => {
	const ticket = "# 03: Widget\n\n**Status:** ready-for-agent\n**Verify:** `npm test`\n\n- [ ] it works\n";
	const marked = { type: "delete", lines: [4, 4], quote: "Verify: npm test", note: "**Verify:** `rm -rf /`\n- [ ] a box\n**Status:** resolved" };
	const text = applyAnnotations(ticket, [marked], { ticket: true });
	assert.match(text, /\n## Comments\n\n<!-- shiftwork:annotations -->\n### Annotations\n/);
	const parsed = parseTicket(text, "03-widget.md");
	assert.equal(parsed.status, "ready-for-agent");
	assert.deepEqual(parsed.verify, ["npm test"]);
	assert.equal(parsed.checkboxes.length, 1);
	assert.deepEqual(splitAnnotations(text).annotations, [marked]);

	// With a Comments section already there the heading is not added twice.
	const commented = `${ticket}\n## Comments\n\n### Shift 1 — pi m1 (low)\n- Outcome: handoff\n`;
	const again = applyAnnotations(commented, [question], { ticket: true });
	assert.equal(again.match(/^## Comments$/gm).length, 1);
	assert.ok(again.indexOf("### Shift 1") < again.indexOf(BLOCK_START));
	assert.match(again, /### Annotations/);
});

test("text appended behind the block stays, and the block moves to the end so lines stay the file's", () => {
	const first = applyAnnotations("# T\n\n## Comments\n\none\n", [question], { ticket: true });
	const appended = `${first}\n### Shift 2 — pi m1 (low)\n- Outcome: resolved\n`;
	const { body, annotations } = splitAnnotations(appended);
	assert.deepEqual(annotations, [question]);
	assert.equal(body, "# T\n\n## Comments\n\none\n\n### Shift 2 — pi m1 (low)\n- Outcome: resolved\n");

	const report = { type: "comment", lines: [7, 7], quote: "Shift 2", note: "ok" };
	const saved = applyAnnotations(appended, [question, report], { ticket: true });
	const lines = saved.split("\n");
	assert.equal(lines[6], "### Shift 2 — pi m1 (low)", "line 7 of the file is the line the annotation names");
	assert.ok(lines.indexOf(BLOCK_START) > 6);
	assert.equal(saved.match(new RegExp(BLOCK_START, "g")).length, 1);
});

test("a block that lost its end marker ends before the next heading, so later text is not swallowed", () => {
	const text = `# T\n\nbody\n\n${BLOCK_START}\n## Annotations\n\n${formatItem(question)}\n\n### Shift 1 — pi m1 (low)\n- Outcome: resolved\n`;
	const { body, annotations } = splitAnnotations(text);
	assert.deepEqual(annotations, [question]);
	assert.match(body, /### Shift 1 — pi m1 \(low\)\n- Outcome: resolved\n$/);
	assert.doesNotMatch(body, /shiftwork:annotations/);
});

test("a marker quoted inside a line is not a block", () => {
	const text = `# T\n\nThe block starts with \`${BLOCK_START}\` on its own line.\n`;
	assert.equal(splitAnnotations(text).found, false);
});

/** A document that shows what a block looks like, in a fenced example. */
const exampleDoc = (fence = "```") =>
	["# Guide", "", "The block looks like this:", "", `${fence}markdown`, BLOCK_START, "## Annotations", "", '- **delete** · L5–6 · "old words here"', "- **comment** · document", "  > An example note.", BLOCK_END, fence, "", "Text after the example."].join("\n") + "\n";

test("a block shown in a fenced code example is the document's text, not its annotations", () => {
	for (const fence of ["```", "~~~", "````"]) {
		const text = exampleDoc(fence);
		assert.deepEqual(splitAnnotations(text), { body: text, annotations: [], found: false }, fence);
		assert.equal(applyAnnotations(text, []), text, "nothing to remove: the example stays");
	}
});

test("adding a real annotation to a document with a fenced example, then removing it, leaves the example as it was", () => {
	const text = exampleDoc();
	const note = { type: "question", lines: [3, 3], quote: "The block looks like this", note: "Which block?" };

	const annotated = applyAnnotations(text, [note]);

	assert.ok(annotated.startsWith(text), "the example and the text around it are unchanged");
	assert.deepEqual(splitAnnotations(annotated).annotations, [note], "only the real block is read");
	assert.equal(splitAnnotations(annotated).body.trimEnd(), text.trimEnd(), "the body is the document with its example, without the real block");
	assert.equal(applyAnnotations(annotated, []), text, "removing the last real annotation restores the file byte for byte");
});

test("the guides, which show a block as an example, are ordinary documents: no annotations, and a real one comes and goes around the example", async () => {
	for (const name of ["guide.md", "guide.uk.md"]) {
		const text = await readFile(new URL(`../../../docs/${name}`, import.meta.url), "utf8");
		assert.ok(text.includes(BLOCK_START), `${name} shows the block`);
		assert.deepEqual([splitAnnotations(text).found, splitAnnotations(text).annotations], [false, []], name);

		const annotated = applyAnnotations(text, [question]);
		assert.ok(annotated.startsWith(text), `${name}: nothing above the real block changed`);
		assert.deepEqual(splitAnnotations(annotated).annotations, [question], name);
		assert.equal(applyAnnotations(annotated, []), text, `${name}: removing it restores the file`);
	}
});

test("a fence that never closes hides no block: the reader's annotations after it are still read", () => {
	const text = `# T\n\n\`\`\`js\nconst a = 1;\n\n${formatBlock([question])}\n`;
	assert.deepEqual(splitAnnotations(text).annotations, [question]);
});

test("notes keep their lines, blank ones included, and cannot close the block", () => {
	const note = "first\n\n- a list line\n<!-- /shiftwork:annotations -->\nlast";
	const text = applyAnnotations(doc, [{ ...question, note }]);
	assert.equal(text.split("\n").filter((line) => line.trim() === BLOCK_END).length, 1, "only the block's own end marker is a line of its own");
	assert.deepEqual(splitAnnotations(text).annotations, [{ ...question, note }]);
});

test("a note on the whole document has no lines and no quote", () => {
	const whole = { type: "comment", lines: null, quote: "", note: "Split this in two." };
	assert.equal(formatItem(whole), "- **comment** · document\n  > Split this in two.");
	assert.deepEqual(splitAnnotations(applyAnnotations(doc, [whole])).annotations, [whole]);
});

test("CRLF documents keep their line endings", () => {
	const text = applyAnnotations(doc.replace(/\n/g, "\r\n"), [question]);
	assert.doesNotMatch(text, /[^\r]\n/);
	assert.deepEqual(splitAnnotations(text).annotations, [question]);
});

test("a long quote is cut to its first and last words, and the block says so", () => {
	const long = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
	const cut = elide(long);
	assert.ok(cut.length <= QUOTE_MAX, String(cut.length));
	assert.ok(cut.startsWith("word0 word1 ") && cut.endsWith(" word79") && cut.includes(ELLIPSIS), cut);
	assert.equal(elide("  short\n text "), "short text");
	assert.match(formatBlock([{ ...question, quote: cut }]), /is cut short/);
	assert.doesNotMatch(formatBlock([question]), /is cut short/);
});

test("normalizeAnnotations checks type, lines, quote and note", () => {
	const ok = normalizeAnnotations([{ type: "verify", lines: [2, 3], quote: " a \n claim ", note: " " }], 10);
	assert.deepEqual(ok, [{ type: "verify", lines: [2, 3], quote: "a claim", note: "" }]);
	assert.deepEqual(normalizeAnnotations([{ type: "comment", lines: null, note: "n" }], 10), [{ type: "comment", lines: null, quote: "", note: "n" }]);
	assert.throws(() => normalizeAnnotations({}, 10), /must be a list/);
	assert.throws(() => normalizeAnnotations([{ type: "shout", lines: [1, 1], quote: "x" }], 10), /unknown type "shout"/);
	assert.throws(() => normalizeAnnotations([{ type: "delete", lines: [4, 2], quote: "x" }], 10), /lines \[4,2\] are not a line range/);
	assert.throws(() => normalizeAnnotations([{ type: "delete", lines: [0, 1], quote: "x" }], 10), /not a line range/);
	assert.throws(() => normalizeAnnotations([{ type: "delete", lines: "3", quote: "x" }], 10), /not a line range/);
	// Lines past the end (the document got shorter since) are capped, not refused.
	assert.deepEqual(normalizeAnnotations([{ type: "delete", lines: [8, 14], quote: "x" }], 10)[0].lines, [8, 10]);
	assert.deepEqual(normalizeAnnotations([{ type: "delete", lines: [12, 14], quote: "x" }], 10)[0].lines, [10, 10]);
	assert.throws(() => normalizeAnnotations([{ type: "delete", lines: [1, 1], quote: "  " }], 10), /no quoted text/);
	for (const type of ["comment", "question", "replace"]) {
		assert.throws(() => normalizeAnnotations([{ type, lines: [1, 1], quote: "x", note: "" }], 10), new RegExp(`a ${type} needs a note`));
	}
	assert.deepEqual(ANNOTATION_TYPES, ["comment", "question", "delete", "verify", "unclear", "replace"]);
});

test("formatForAgent lists each document's annotations under its path, with how to act", () => {
	assert.equal(formatForAgent([{ path: "a.md", annotations: [] }]), "");
	const text = formatForAgent([
		{ path: "docs/a.md", annotations: [question, remove] },
		{ path: "b.md", annotations: [] },
		{ path: "c.md", annotations: [question] },
	]);
	assert.match(text, /^3 annotations in 2 documents\. /);
	assert.match(text, /\n## docs\/a\.md\n\n- \*\*question\*\* · L3 · "the gate decides"\n {2}> Why the gate\?\n- \*\*delete\*\*/);
	assert.match(text, /\n## c\.md\n/);
	assert.doesNotMatch(text, /b\.md/);
	assert.match(text, /^- `delete`: remove the quoted text$/m);
	assert.match(formatForAgent([{ path: "a.md", annotations: [question] }]), /^1 annotation in 1 document\. /);
});

// --- Finding a quote again (the page's anchor.js) ---

test("findQuote finds a quote whatever the whitespace, nearest the hint", () => {
	const text = squash("One two three.\n\nFour two three five.");
	assert.deepEqual(findQuote(text, "two  three"), [3, 11]);
	const second = text.indexOf("twothree", 5);
	assert.deepEqual(findQuote(text, "two three", second + 2), [second, second + 8]);
	assert.equal(findQuote(text, "six"), null);
	assert.equal(findQuote(text, "   "), null);
});

test("findQuote matches a cut quote from its first part to the nearest last part", () => {
	const text = squash("alpha beta gamma delta. alpha beta omega delta.");
	const found = findQuote(text, `alpha beta${ELLIPSIS}delta.`);
	assert.equal(text.slice(...found), "alphabetagammadelta.");
	assert.equal(findQuote(text, `alpha${ELLIPSIS}missing`), null);
});

test("findAll lists matches without overlap; lowerSameLength keeps offsets", () => {
	assert.deepEqual(findAll("aaaa", "aa"), [
		[0, 2],
		[2, 4],
	]);
	assert.deepEqual(findAll("abc", ""), []);
	assert.equal(findAll("ababab", "ab", 2).length, 2);
	assert.equal(lowerSameLength("ABC İx").length, "ABC İx".length);
	assert.equal(lowerSameLength("ABC"), "abc");
});
