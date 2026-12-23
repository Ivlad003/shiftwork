/*
 * A small markdown renderer for `shiftwork annotate`: tickets, specs and docs as HTML, with
 * every block carrying the source lines it came from (`data-l` first, `data-e` last), so a
 * selection in the page maps back to lines of the file. No dependency and no build step, which
 * is why it is hand-written; it covers what this kind of document uses (headings, paragraphs,
 * lists and task lists, fenced code, quotes, tables, rules, links, emphasis, code spans) and
 * shows raw HTML as text.
 */

const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ENTITIES[c]);

const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?:( +)(.*)|$)/;
const TABLE_RULE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const COMMENT_OPEN = /^ {0,3}<!--/;

/**
 * Render a markdown document.
 *
 * @param {string} source
 * @returns {{ html: string, headings: { level: number, text: string, id: string, line: number }[], lines: number }}
 */
export function renderMarkdown(source) {
	const rows = String(source ?? "")
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((text, index) => ({ text: text.replace(/^\t+/, (tabs) => "    ".repeat(tabs.length)), n: index + 1 }));
	const context = { headings: [], ids: new Map() };
	const parts = [];
	let rest = rows;
	// YAML front matter is shown as it is written.
	if (rows[0]?.text.trim() === "---") {
		const close = rows.findIndex((row, index) => index > 0 && row.text.trim() === "---");
		if (close > 0) {
			const inner = rows.slice(1, close).map((row) => row.text).join("\n");
			parts.push(`<pre class="frontmatter"${span(rows[0].n, rows[close].n)} data-o="1"><code>${escapeHtml(inner)}</code></pre>`);
			rest = rows.slice(close + 1);
		}
	}
	parts.push(renderBlocks(rest, context, false));
	return { html: parts.filter(Boolean).join("\n"), headings: context.headings, lines: rows.length };
}

/** The source lines of a block. A fenced block also says `data-o="1"`: its text starts one line below its first. */
const span = (from, to) => ` data-l="${from}" data-e="${to}"`;
const blank = (row) => !row.text.trim();
const indentOf = (text) => text.length - text.trimStart().length;

/** Whether a line opens a block that ends the paragraph before it. */
function opensBlock(rows, index) {
	const { text } = rows[index];
	return (
		FENCE.test(text) ||
		(HEADING.test(text) && /^ {0,3}#{1,6}(?:[ \t]|$)/.test(text)) ||
		RULE.test(text) ||
		QUOTE.test(text) ||
		COMMENT_OPEN.test(text) ||
		/^ {0,3}(?:[-*+]|1[.)]) +\S/.test(text) ||
		tableAt(rows, index)
	);
}

const tableAt = (rows, index) =>
	rows[index].text.includes("|") && index + 1 < rows.length && rows[index + 1].text.includes("-") && TABLE_RULE.test(rows[index + 1].text) && cells(rows[index].text).length === cells(rows[index + 1].text).length;

/** Blocks of `rows` (each `{ text, n }`, `n` the source line) as HTML. `tight`: a tight list item's content. */
function renderBlocks(rows, context, tight) {
	const out = [];
	let i = 0;
	while (i < rows.length) {
		const row = rows[i];
		const { text } = row;
		if (blank(row)) {
			i++;
			continue;
		}

		if (COMMENT_OPEN.test(text)) {
			// An HTML comment is not part of what a reader sees.
			let j = i;
			while (j < rows.length - 1 && !rows[j].text.includes("-->")) j++;
			const tail = rows[j].text.slice(rows[j].text.indexOf("-->") + 3);
			i = j + 1;
			if (tail.trim()) out.push(`<p${span(rows[j].n, rows[j].n)}>${renderInline(tail.trim())}</p>`);
			continue;
		}

		const fence = text.match(FENCE);
		if (fence) {
			const [, indent, marker, info] = fence;
			const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`);
			const code = [];
			let j = i + 1;
			while (j < rows.length && !close.test(rows[j].text)) code.push(dedent(rows[j++].text, indent.length));
			const last = rows[Math.min(j, rows.length - 1)].n;
			const lang = info.trim().split(/\s+/)[0];
			out.push(`<pre${span(row.n, last)} data-o="1"><code${lang ? ` class="lang-${escapeHtml(lang)}"` : ""}>${escapeHtml(code.join("\n"))}</code></pre>`);
			i = j + 1;
			continue;
		}

		const heading = text.match(HEADING);
		if (heading && /^ {0,3}#{1,6}(?:[ \t]|$)/.test(text)) {
			out.push(headingHtml(heading[1].length, heading[2] ?? "", row.n, row.n, context));
			i++;
			continue;
		}

		if (RULE.test(text)) {
			out.push(`<hr${span(row.n, row.n)}>`);
			i++;
			continue;
		}

		if (QUOTE.test(text)) {
			const inner = [];
			let j = i;
			while (j < rows.length && (QUOTE.test(rows[j].text) || (!blank(rows[j]) && j > i && !blank(rows[j - 1]) && !opensBlock(rows, j)))) {
				inner.push({ text: rows[j].text.replace(/^ {0,3}> ?/, ""), n: rows[j].n });
				j++;
			}
			out.push(`<blockquote${span(row.n, rows[j - 1].n)}>${renderBlocks(inner, context, false)}</blockquote>`);
			i = j;
			continue;
		}

		if (ITEM.test(text)) {
			const list = renderList(rows, i, context);
			out.push(list.html);
			i = list.next;
			continue;
		}

		if (tableAt(rows, i)) {
			let j = i + 2;
			while (j < rows.length && !blank(rows[j]) && rows[j].text.includes("|")) j++;
			out.push(tableHtml(rows.slice(i, j)));
			i = j;
			continue;
		}

		if (indentOf(text) >= 4 && !tight) {
			const code = [];
			let j = i;
			while (j < rows.length && (blank(rows[j]) || indentOf(rows[j].text) >= 4)) code.push(rows[j++]);
			while (blank(code.at(-1))) code.pop();
			out.push(`<pre${span(row.n, code.at(-1).n)}><code>${escapeHtml(code.map((r) => dedent(r.text, 4)).join("\n"))}</code></pre>`);
			i += code.length;
			continue;
		}

		// A paragraph: lines up to a blank one or the start of another block.
		let j = i + 1;
		let setext = 0;
		while (j < rows.length && !blank(rows[j])) {
			if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(rows[j].text)) {
				setext = rows[j].text.trim()[0] === "=" ? 1 : 2;
				break;
			}
			if (opensBlock(rows, j)) break;
			j++;
		}
		const lines = rows.slice(i, j).map((r) => r.text.trimStart());
		const from = row.n;
		const to = rows[j - 1].n;
		if (setext) {
			out.push(headingHtml(setext, lines.join(" "), from, rows[j].n, context));
			i = j + 1;
			continue;
		}
		const inline = renderInline(lines.join("\n").replace(/[ \t]+$/, ""));
		out.push(tight ? `<span class="tight"${span(from, to)}>${inline}</span>` : `<p${span(from, to)}>${inline}</p>`);
		i = j;
	}
	return out.join("\n");
}

const dedent = (text, width) => text.replace(new RegExp(`^ {0,${width}}`), "");

function headingHtml(level, raw, from, to, context) {
	const inline = renderInline(raw.trim());
	const text = plainOf(inline);
	const base =
		text
			.toLowerCase()
			.replace(/[^\p{L}\p{N}\s_-]/gu, "")
			.trim()
			.replace(/\s+/g, "-") || "section";
	const seen = context.ids.get(base) ?? 0;
	context.ids.set(base, seen + 1);
	// Prefixed, so a heading ("Search", "Status") never takes the id of one of the page's own elements.
	const id = `h-${seen ? `${base}-${seen}` : base}`;
	context.headings.push({ level, text, id, line: from });
	return `<h${level} id="${escapeHtml(id)}"${span(from, to)}>${inline}</h${level}>`;
}

/** The text of rendered inline HTML: tags dropped, entities back to characters. */
const plainOf = (html) =>
	html
		.replace(/<[^>]*>/g, "")
		.replace(/&(amp|lt|gt|quot);/g, (_all, name) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[name])
		.trim();

/** A list starting at `rows[start]`: its HTML and the index of the first row after it. */
function renderList(rows, start, context) {
	const first = rows[start].text.match(ITEM);
	const ordered = /\d/.test(first[2]);
	const sameKind = (marker) => /\d/.test(marker) === ordered;
	const items = [];
	let loose = false;
	let i = start;
	while (i < rows.length) {
		const match = rows[i].text.match(ITEM);
		if (!match || !sameKind(match[2]) || match[1].length > first[1].length + 1) break;
		const gap = match[3] === undefined || match[3].length > 4 ? 1 : match[3].length;
		const width = match[1].length + match[2].length + gap;
		const content = [{ text: (match[4] ?? "").padStart((match[4] ?? "").length + (match[3]?.length > 4 ? match[3].length - 1 : 0)), n: rows[i].n }];
		let j = i + 1;
		let sawBlank = false;
		while (j < rows.length) {
			if (blank(rows[j])) {
				// A blank line stays in the item only when indented content follows it.
				let k = j;
				while (k < rows.length && blank(rows[k])) k++;
				if (k < rows.length && indentOf(rows[k].text) >= width) {
					for (; j < k; j++) content.push({ text: "", n: rows[j].n });
					sawBlank = true;
					continue;
				}
				break;
			}
			if (indentOf(rows[j].text) >= width) {
				content.push({ text: rows[j].text.slice(width), n: rows[j].n });
			} else if (!blank(rows[j - 1]) && !ITEM.test(rows[j].text) && !opensBlock(rows, j)) {
				content.push({ text: rows[j].text.trimStart(), n: rows[j].n }); // a paragraph's lazy next line
			} else {
				break;
			}
			j++;
		}
		while (content.length > 1 && !content.at(-1).text.trim()) content.pop();
		if (sawBlank && content.some((r, index) => !r.text.trim() && !ITEM.test(content[index + 1]?.text ?? ""))) loose = true;
		items.push({ content, from: rows[i].n, to: content.at(-1).n });
		// Blank lines between two items make the list loose.
		let k = j;
		while (k < rows.length && blank(rows[k])) k++;
		const next = k < rows.length ? rows[k].text.match(ITEM) : null;
		if (k > j && next && sameKind(next[2]) && next[1].length <= first[1].length + 1) {
			loose = true;
			i = k;
		} else {
			i = j;
			if (k > j) break;
		}
	}
	const html = items.map((item) => {
		const task = item.content[0].text.match(/^\[([ xX])\][ \t]+(.*)$/);
		const content = task ? [{ text: task[2], n: item.content[0].n }, ...item.content.slice(1)] : item.content;
		const box = task ? `<input type="checkbox" disabled${task[1] === " " ? "" : " checked"}> ` : "";
		return `<li${task ? ' class="task"' : ""}${span(item.from, item.to)}>${box}${renderBlocks(content, context, !loose)}</li>`;
	});
	const tag = ordered ? "ol" : "ul";
	const number = ordered ? Number.parseInt(first[2], 10) : 1;
	return {
		html: `<${tag}${ordered && number !== 1 ? ` start="${number}"` : ""}${span(items[0].from, items.at(-1).to)}>\n${html.join("\n")}\n</${tag}>`,
		next: i,
	};
}

/** A table row's cells: split on `|` outside code spans and escapes, the outer pipes dropped. */
function cells(line) {
	const parts = [];
	let current = "";
	let code = false;
	const text = line.trim();
	for (let k = 0; k < text.length; k++) {
		const c = text[k];
		if (c === "\\" && text[k + 1] === "|") {
			current += "|";
			k++;
		} else if (c === "`") {
			code = !code;
			current += c;
		} else if (c === "|" && !code) {
			parts.push(current);
			current = "";
		} else {
			current += c;
		}
	}
	parts.push(current);
	if (text.startsWith("|")) parts.shift();
	if (text.endsWith("|") && !text.endsWith("\\|")) parts.pop();
	return parts.map((cell) => cell.trim());
}

function tableHtml(rows) {
	const aligns = cells(rows[1].text).map((cell) => (/^:-+:$/.test(cell) ? "center" : /-:$/.test(cell) ? "right" : ""));
	const line = (row, tag) =>
		`<tr${span(row.n, row.n)}>${aligns
			.map((align, index) => `<${tag}${align ? ` class="${align}"` : ""}>${renderInline(cells(row.text)[index] ?? "")}</${tag}>`)
			.join("")}</tr>`;
	const body = rows.slice(2).map((row) => line(row, "td"));
	return `<div class="table"><table${span(rows[0].n, rows.at(-1).n)}><thead>${line(rows[0], "th")}</thead>${body.length ? `<tbody>\n${body.join("\n")}\n</tbody>` : ""}</table></div>`;
}

/** A link target a page may follow: http(s), mailto, or a path or anchor of this repo. */
const safeHref = (href) => /^(?:https?:\/\/|mailto:)/i.test(href) || !/^[a-z][a-z0-9+.-]*:/i.test(href);

function linkHtml(href, inner, title) {
	if (!href || !safeHref(href)) return inner;
	const external = /^https?:\/\//i.test(href) ? ' target="_blank" rel="noopener noreferrer"' : "";
	return `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ""}${external}>${inner}</a>`;
}

/**
 * Inline markdown as HTML: code spans, links, images (shown as their alt text), autolinks,
 * `**strong**`, `*emphasis*`, `~~strike~~`, hard breaks. Everything else is escaped.
 */
export function renderInline(text) {
	const kept = [];
	const keep = (html) => `\uE000${kept.push(html) - 1}\uE001`;
	let s = String(text ?? "").replace(/[\uE000\uE001]/g, "");

	// Escapes and code spans in one pass, so a backslash inside a code span stays and an escaped backtick opens none.
	s = s.replace(/\\([\\`*_{}[\]()#+\-.!|<>~])|(?<!`)(`+)(?!`)([\s\S]*?[^`])\2(?!`)/g, (_all, escaped, _ticks, code) => {
		if (escaped !== undefined) return keep(escapeHtml(escaped));
		const inner = code.replace(/\n/g, " ");
		return keep(`<code>${escapeHtml(/^ .*[^ ].* $/.test(inner) ? inner.slice(1, -1) : inner)}</code>`);
	});
	s = s.replace(/<!--[\s\S]*?-->/g, "");
	s = s.replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/g, (_all, url) => keep(linkHtml(url, escapeHtml(url.replace(/^mailto:/, "")))));
	s = s.replace(/<br\s*\/?>/gi, () => keep("<br>"));
	const target = String.raw`\(\s*<?([^()\s<>]*(?:\([^()\s]*\)[^()\s<>]*)*)>?(?:\s+"([^"]*)")?\s*\)`;
	s = s.replace(new RegExp(String.raw`!\[([^\]]*)\]${target}`, "g"), (_all, alt, src) => keep(`<span class="image" title="${escapeHtml(src)}">${escapeHtml(alt || src)}</span>`));
	s = s.replace(new RegExp(String.raw`\[((?:[^\[\]]|\[[^\[\]]*\])*)\]${target}`, "g"), (_all, label, href, title) => keep(linkHtml(href, emphasis(label), title)));
	s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>\uE000]*[^\s<>.,;:!?)\]'"\uE000])/g, (_all, before, url) => before + keep(linkHtml(url, escapeHtml(url))));
	s = emphasis(s).replace(/(?: {2,}|\\)\n/g, "<br>\n");
	for (let round = 0; round < 8 && s.includes("\uE000"); round++) s = s.replace(/\uE000(\d+)\uE001/g, (_all, index) => kept[Number(index)] ?? "");
	return s;
}

/** Escaped text with its emphasis marks turned into tags. */
function emphasis(text) {
	return escapeHtml(text)
		.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
		.replace(/(^|[^\p{L}\p{N}_])__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}_])/gu, "$1<strong>$2</strong>")
		.replace(/\*(?=[^\s*])([\s\S]*?[^\s*])\*/g, "<em>$1</em>")
		.replace(/(^|[^\p{L}\p{N}_])_(?=[^\s_])([\s\S]*?[^\s_])_(?![\p{L}\p{N}_])/gu, "$1<em>$2</em>")
		.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
}
