import assert from "node:assert/strict";
import { test } from "node:test";

import { renderInline, renderMarkdown } from "../src/markdown.js";

const html = (source) => renderMarkdown(source).html;

test("blocks carry the source lines they came from", () => {
	const out = html("# Title\n\nFirst line\nsecond line.\n\n## Next\n\nLast.\n");
	assert.match(out, /<h1 id="h-title" data-l="1" data-e="1">Title<\/h1>/);
	assert.match(out, /<p data-l="3" data-e="4">First line\nsecond line\.<\/p>/);
	assert.match(out, /<h2 id="h-next" data-l="6" data-e="6">Next<\/h2>/);
	assert.match(out, /<p data-l="8" data-e="8">Last\.<\/p>/);
	assert.equal(renderMarkdown("a\nb\n").lines, 3);
});

test("headings are listed with unique ids, and inline marks stay out of them", () => {
	const { headings } = renderMarkdown("# One `code` *two*\n\n## Same\n\n### Same\n\nSetext\n===\n");
	assert.deepEqual(
		headings.map((h) => [h.level, h.text, h.id, h.line]),
		[
			[1, "One code two", "h-one-code-two", 1],
			[2, "Same", "h-same", 3],
			[3, "Same", "h-same-1", 5],
			[1, "Setext", "h-setext", 7],
		],
	);
});

test("lists: tight items, nested lists, ordered starts and task boxes", () => {
	const out = html("- [ ] open\n- [x] done\n  more\n\n3. three\n4. four\n   - nested _em_\n");
	assert.match(out, /<li class="task" data-l="1" data-e="1"><input type="checkbox" disabled> <span class="tight" data-l="1" data-e="1">open<\/span><\/li>/);
	assert.match(out, /<li class="task" data-l="2" data-e="3"><input type="checkbox" disabled checked> <span class="tight" data-l="2" data-e="3">done\nmore<\/span><\/li>/);
	assert.match(out, /<ol start="3" data-l="5" data-e="7">/);
	assert.match(out, /<li data-l="7" data-e="7"><span class="tight" data-l="7" data-e="7">nested <em>em<\/em><\/span><\/li>/);
});

test("a list with blank lines between items is loose: its items hold paragraphs", () => {
	const out = html("- one\n\n- two\n\n  second paragraph\n");
	assert.match(out, /<li data-l="1" data-e="1"><p data-l="1" data-e="1">one<\/p><\/li>/);
	assert.match(out, /<p data-l="3" data-e="3">two<\/p>\n<p data-l="5" data-e="5">second paragraph<\/p>/);
});

test("a list ends where a paragraph starts", () => {
	const out = html("- one\n- two\n\nAfter.\n");
	assert.match(out, /<\/ul>\n<p data-l="4" data-e="4">After\.<\/p>/);
});

test("fenced code is shown as written, with its language and the fence lines in its range", () => {
	const out = html("```js\nconst a = 1 < 2 && `x`;\n  indented\n```\n\nafter\n");
	assert.match(out, /<pre data-l="1" data-e="4" data-o="1"><code class="lang-js">const a = 1 &lt; 2 &amp;&amp; `x`;\n {2}indented<\/code><\/pre>/);
	assert.match(out, /<p data-l="6" data-e="6">after<\/p>/);
	// An unclosed fence runs to the end.
	assert.match(html("~~~\ncode\n"), /<pre data-l="1" data-e="3" data-o="1"><code>code\n<\/code><\/pre>/);
});

test("tables: header, alignment, a row per source line, pipes inside code kept", () => {
	const out = html("| Name | N |\n|------|--:|\n| `a|b` | 2 |\n| c | 3 |\n");
	assert.match(out, /<table data-l="1" data-e="4"><thead><tr data-l="1" data-e="1"><th>Name<\/th><th class="right">N<\/th><\/tr><\/thead>/);
	assert.match(out, /<tr data-l="3" data-e="3"><td><code>a\|b<\/code><\/td><td class="right">2<\/td><\/tr>/);
	assert.match(out, /<tr data-l="4" data-e="4"><td>c<\/td>/);
});

test("quotes, rules and front matter", () => {
	const out = html("---\ntitle: x\n---\n\n> quoted **text**\n> more\n\n---\n");
	assert.match(out, /^<pre class="frontmatter" data-l="1" data-e="3" data-o="1"><code>title: x<\/code><\/pre>/);
	assert.match(out, /<blockquote data-l="5" data-e="6"><p data-l="5" data-e="6">quoted <strong>text<\/strong>\nmore<\/p><\/blockquote>/);
	assert.match(out, /<hr data-l="8" data-e="8">/);
});

test("raw HTML is shown as text, and HTML comments are left out", () => {
	const out = html('<script>alert(1)</script>\n\n<!-- hidden\nnote -->\n\nText <img src=x onerror="alert(1)"> end <!-- inline -->.\n');
	assert.doesNotMatch(out, /<script|<img/);
	assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
	assert.match(out, /Text &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; end \./);
	assert.doesNotMatch(out, /hidden|inline/);
});

test("inline: strong, emphasis, strike, code spans and escapes", () => {
	assert.equal(renderInline("**Status:** _ready_ and *now* ~~old~~"), "<strong>Status:</strong> <em>ready</em> and <em>now</em> <del>old</del>");
	assert.equal(renderInline("snake_case_name and 2 * 3 * 4"), "snake_case_name and 2 * 3 * 4");
	assert.equal(renderInline("`a < b` and `` `tick` `` and `**not bold**`"), "<code>a &lt; b</code> and <code>`tick`</code> and <code>**not bold**</code>");
	assert.equal(renderInline("\\*literal\\* and \\`no code\\`"), "*literal* and `no code`");
	assert.equal(renderInline("line  \nbreak"), "line<br>\nbreak");
});

test("links: repo paths stay links, outside ones open apart, unsafe schemes are dropped", () => {
	assert.equal(renderInline("[guide](docs/guide.md#x)"), '<a href="docs/guide.md#x">guide</a>');
	assert.equal(renderInline("[**site**](https://example.com/a_(b) \"T\")"), '<a href="https://example.com/a_(b)" title="T" target="_blank" rel="noopener noreferrer"><strong>site</strong></a>');
	assert.equal(renderInline("[x](javascript:alert(1))"), "x");
	assert.equal(renderInline('[x](data:text/html,<b>)'), "[x](data:text/html,&lt;b&gt;)");
	assert.equal(renderInline("see https://example.com/a?b=1&c=2, then"), 'see <a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">https://example.com/a?b=1&amp;c=2</a>, then');
	assert.equal(renderInline("<https://example.com>"), '<a href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>');
	assert.equal(renderInline("![a diagram](media/x.png)"), '<span class="image" title="media/x.png">a diagram</span>');
	assert.equal(renderInline('[q"uote](a"b.md)'), '<a href="a&quot;b.md">q&quot;uote</a>');
});

test("a real ticket renders without losing a line", () => {
	const ticket = "# 05: Focus builder\n\n**What to build:** New module:\n- `normalizeHead`;\n- `ticketTerms`.\n\n**Blocked by:** 03\n\n**Status:** resolved\n**Verify:** `node --test` · `npm test`\n\n- [x] one\n- [ ] two\n\n## Comments\n\n### Shift 1 — pi m1 (low)\n- Outcome: resolved\n";
	const { html: out, headings, lines } = renderMarkdown(ticket);
	assert.equal(lines, 19);
	assert.deepEqual(headings.map((h) => h.line), [1, 15, 17]);
	// Every non-blank source line is inside some block's range.
	const covered = new Set();
	for (const [, from, to] of out.matchAll(/data-l="(\d+)" data-e="(\d+)"/g)) for (let n = Number(from); n <= Number(to); n++) covered.add(n);
	ticket.split("\n").forEach((line, index) => {
		if (line.trim()) assert.ok(covered.has(index + 1), `line ${index + 1} (${line}) is rendered`);
	});
});
