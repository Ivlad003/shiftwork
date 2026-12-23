import assert from "node:assert/strict";
import { test } from "node:test";

import { buildIndex, chunkMarkdown, CHUNK_CHARS, editDistance, embedText, expandTerm, fuse, nearest, searchIndex, snippetOf, termMatch, tokenize, wordsOf } from "../src/search-index.js";

const GUIDE = [
	"# Guide",
	"",
	"Shiftwork runs agents in *shifts*.",
	"",
	"## Budgets",
	"",
	"Every shift has a **budget**: turns, tokens,",
	"money and time.",
	"",
	"```json",
	'{ "maxTurns": 60 }',
	"```",
	"",
	"### When it runs out",
	"",
	"| Limit | What happens |",
	"|-------|--------------|",
	"| soft  | a handoff note |",
	"",
	"## Cooldowns",
	"",
	"A provider limit cools the provider.",
].join("\n");

test("chunkMarkdown cuts a document along its headings, with their trail and lines", () => {
	const chunks = chunkMarkdown("docs/guide.md", GUIDE);
	assert.deepEqual(
		chunks.map((c) => [c.line, c.end, c.heading]),
		[
			[1, 3, "Guide"],
			[5, 11, "Guide › Budgets"],
			[14, 18, "Guide › Budgets › When it runs out"],
			[20, 22, "Guide › Cooldowns"],
		],
	);
	// A reader's text: no markup, the code as written, the table's rule row left out.
	assert.equal(chunks[1].text, 'Budgets Every shift has a budget: turns, tokens, money and time. { "maxTurns": 60 }');
	assert.equal(chunks[2].text, "When it runs out Limit What happens soft a handoff note");
	assert.ok(chunks.every((c) => c.path === "docs/guide.md"));
	// Each line of a chunk knows where its text starts.
	assert.deepEqual(chunks[1].starts.map(([, line]) => line), [5, 7, 8, 11]);
	assert.equal(chunks[1].text.slice(chunks[1].starts[2][0]), 'money and time. { "maxTurns": 60 }');
	assert.equal(embedText(chunks[1]), `docs/guide.md — Guide › Budgets\n${chunks[1].text}`);
});

test("chunkMarkdown cuts a long section again at paragraph breaks, and a # in code is not a heading", () => {
	const paragraph = `${"word ".repeat(100).trim()}.`; // 500 characters
	const text = ["# Long", "", paragraph, "", paragraph, "", paragraph, "", paragraph, "", "```sh", "# not a heading", "```"].join("\n");
	const chunks = chunkMarkdown("long.md", text);
	assert.equal(chunks.length, 2);
	assert.ok(chunks[0].text.length >= CHUNK_CHARS && chunks[0].text.length < CHUNK_CHARS * 1.5);
	assert.deepEqual([chunks[0].line, chunks[0].end, chunks[1].line], [1, 7, 9]);
	assert.equal(chunks[1].heading, "Long"); // the same section goes on
	assert.match(chunks[1].text, /# not a heading$/);
	assert.deepEqual(chunkMarkdown("empty.md", "\n\n"), []);
});

test("tokenize lowers words, splits camelCase names and keeps Ukrainian words whole", () => {
	assert.deepEqual(tokenize("The searchMarkdown() of shiftwork-core, v2"), ["the", "searchmarkdown", "search", "markdown", "of", "shiftwork", "core", "v2"]);
	assert.deepEqual(tokenize("Об'єкт і його зміни: 5 тікетів"), ["обєкт", "його", "зміни", "5", "тікетів"]);
	assert.deepEqual(tokenize("a I — …"), []);
	const [word] = wordsOf("  maxWallMin ");
	assert.deepEqual([word.start, word.end, word.terms], [2, 12, ["maxwallmin", "max", "wall", "min"]]);
});

test("editDistance counts added, dropped, replaced and swapped letters, and gives up past the limit", () => {
	assert.equal(editDistance("budget", "budget"), 0);
	assert.equal(editDistance("budget", "budgets"), 1);
	assert.equal(editDistance("budget", "bugdet"), 1); // two neighbours swapped
	assert.equal(editDistance("kitten", "sitting"), 3);
	assert.equal(editDistance("тікет", "тикет"), 1);
	assert.equal(editDistance("giude", "gate", 1), 2); // more than 1: the limit plus one
	assert.equal(editDistance("a", "abcdef", 2), 3);
});

test("termMatch: the word, another form of it, a typo — and not another word", () => {
	assert.deepEqual(termMatch("budget", "budget"), { weight: 1, kind: "exact" });
	assert.equal(termMatch("annotation", "annotate").kind, "form");
	assert.equal(termMatch("тікет", "тікетів").kind, "form");
	assert.equal(termMatch("позначка", "позначок").kind, "form");
	for (const [a, b] of [["cooldwn", "cooldown"], ["anotation", "annotation"], ["recieve", "receive"], ["limt", "limit"], ["анатації", "анотація"]]) {
		assert.equal(termMatch(a, b).kind, "typo", `${a} / ${b}`);
		assert.deepEqual(termMatch(b, a), termMatch(a, b)); // either way round
	}
	// A typo in a word that also has another ending than the document's.
	assert.equal(termMatch("cooldwn", "cooldowns").kind, "typo");
	assert.equal(termMatch("бюждет", "бюджетом").kind, "typo");
	// A nearer word weighs more, and none as much as the word itself.
	assert.ok(termMatch("тікет", "тікети").weight > termMatch("тікет", "тікетами").weight);
	assert.ok(termMatch("cooldwn", "cooldowns").weight > termMatch("cooldwn", "cools").weight);
	assert.ok(termMatch("budget", "budgets").weight < 1);
	for (const [a, b] of [["giude", "gate"], ["run", "runner"], ["cat", "car"], ["shift", "short"], ["budget", "gadget"], ["model", "money"]]) {
		assert.equal(termMatch(a, b), null, `${a} / ${b}`);
	}
});

const DOCS = {
	"docs/guide.md": GUIDE,
	"docs/tickets.md": "# Tickets\n\nA ticket is one file. The runner takes the tickets of the frontier.\n\n## Blockers\n\nA ticket waits for its blockers.\n",
	"docs/guide.uk.md": "# Гайд\n\nКожна зміна має бюджет. Коли бюджет вичерпано, тікет передається далі.\n\n## Тікети\n\nТікети лежать у файлах.\n",
};
const index = buildIndex(Object.entries(DOCS).flatMap(([path, text]) => chunkMarkdown(path, text)));
const found = (query, options) => searchIndex(index, query, options);
const places = (result) => result.hits.map((hit) => `${index.chunks[hit.index].path}:${index.chunks[hit.index].line}`);

test("searchIndex ranks the chunks that say it, the best first", () => {
	const result = found("budget");
	assert.equal(places(result)[0], "docs/guide.md:5"); // the section named Budgets
	assert.equal(result.corrected, null);
	assert.deepEqual(places(found("provider limit")), ["docs/guide.md:20"]); // a chunk with one of the words, far behind, is left out
	assert.deepEqual(found("").hits, []);
	assert.deepEqual(found("zzzz qqqq").hits, []);
	assert.deepEqual(searchIndex(buildIndex([]), "budget"), { hits: [], corrected: null });
});

test("searchIndex forgives a mistyped word and says how it read the query", () => {
	const result = found("Cooldwn of the provder");
	assert.equal(places(result)[0], "docs/guide.md:20");
	assert.equal(result.corrected, "cooldowns of the provider");
	assert.deepEqual([...result.hits[0].terms].sort(), ["cooldowns", "provider", "the"]); // the document's words, not the query's
	// Ukrainian: a typo, and another form of the word than the document has.
	assert.equal(places(found("бюждет вичерпаний"))[0], "docs/guide.uk.md:1");
	assert.equal(found("бюждет").corrected, "бюджет");
	assert.equal(places(found("тікетами"))[0], "docs/guide.uk.md:5");
	// A known word is not "corrected" to a neighbour.
	assert.equal(found("ticket").corrected, null);
});

test("searchIndex puts the phrase as typed, and more of the query's words, first", () => {
	assert.equal(places(found("waits for its blockers"))[0], "docs/tickets.md:5");
	assert.equal(places(found("ticket frontier runner"))[0], "docs/tickets.md:1"); // all three words
	const result = found("ticket");
	assert.deepEqual(places(result).slice(0, 2).sort(), ["docs/tickets.md:1", "docs/tickets.md:5"]);
	assert.ok(result.hits[0].score >= result.hits[1].score);
	assert.equal(found("ticket", { limit: 1 }).hits.length, 1);
});

test("expandTerm lists the indexed words a query word stands for, the nearest first", () => {
	const expansions = expandTerm(index, "tickts");
	assert.deepEqual(expansions.map((e) => [e.term, e.kind]), [["tickets", "typo"]]);
	assert.equal(expandTerm(index, "tickts"), expansions); // kept for the next search
	assert.deepEqual(expandTerm(index, "blocker").map((e) => e.term), ["blockers"]);
	assert.deepEqual(expandTerm(index, "ticket").map((e) => [e.term, e.kind]), [["ticket", "exact"], ["tickets", "form"]]);
});

test("snippetOf shows where the matched words stand, with that line", () => {
	const chunk = index.chunks.find((c) => c.path === "docs/guide.md" && c.line === 5);
	const snippet = snippetOf(chunk, new Set(["money"]));
	assert.deepEqual(snippet, { line: 8, before: "Budgets Every shift has a budget: turns, tokens, ", match: "money", after: ' and time. { "maxTurns": 60 }' });
	// Of the words that matched near each other, the longest is the one marked.
	const mixed = { path: "x.md", line: 1, end: 1, heading: "", text: "the state of the shared cooldowns", starts: [[0, 1]] };
	assert.equal(snippetOf(mixed, new Set(["of", "cooldowns"])).match, "cooldowns");
	// Found by meaning alone: the chunk's beginning.
	assert.deepEqual(snippetOf(chunk, new Set()), { line: 5, before: "", match: "", after: chunk.text });
	// A long chunk is cut around the match.
	const long = { path: "x.md", line: 1, end: 3, heading: "", text: `${"filler ".repeat(40)}needle ${"filler ".repeat(40)}`.trim(), starts: [[0, 1], [140, 2], [400, 3]] };
	const cut = snippetOf(long, new Set(["needle"]));
	assert.equal(cut.match, "needle");
	assert.equal(cut.line, 2);
	assert.ok(cut.before.startsWith("…") && cut.after.endsWith("…"));
	assert.ok(cut.before.length <= 51 && cut.after.length <= 111);
});

test("nearest ranks chunks by cosine and leaves out the far ones and the missing vectors", () => {
	const unit = (...values) => {
		const length = Math.hypot(...values);
		return Float32Array.from(values.map((v) => v / length));
	};
	const vectors = [unit(1, 0, 0), unit(0.9, 0.1, 0), undefined, unit(0, 1, 0), unit(1, 1)];
	const hits = nearest(unit(1, 0, 0), vectors);
	assert.deepEqual(hits.map((h) => h.index), [0, 1]); // 3 is far, 2 has no vector yet, 4 is another model's size
	assert.ok(Math.abs(hits[0].similarity - 1) < 1e-6);
	assert.deepEqual(nearest(unit(1, 0, 0), [undefined]), []);
	assert.equal(nearest(unit(1, 0, 0), [unit(1, 0, 0), unit(1, 0.01, 0), unit(1, 0.02, 0)], 2).length, 2);
});

test("fuse makes one ranking of the two: found by both first, and each says what found it", () => {
	const lexical = [
		{ index: 3, score: 9, terms: new Set(["a"]) },
		{ index: 5, score: 4, terms: new Set(["b"]) },
	];
	const semantic = [
		{ index: 7, similarity: 0.9 },
		{ index: 5, similarity: 0.8 },
	];
	const merged = fuse(lexical, semantic);
	assert.deepEqual(merged.map((h) => [h.index, h.by]), [[5, "both"], [3, "text"], [7, "meaning"]]);
	assert.deepEqual([...merged[0].terms], ["b"]);
	assert.equal(merged[2].terms.size, 0);
	assert.equal(fuse(lexical, semantic, 1).length, 1);
	assert.deepEqual(fuse(lexical, []).map((h) => h.by), ["text", "text"]);
});
