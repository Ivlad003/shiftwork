import { plainLine } from "./annotate-docs.js";

/**
 * The ranked search of `shiftwork annotate`: markdown documents cut into chunks along their
 * headings, an index of the chunks' words, and a search that forgives a mistyped word and a
 * different form of it. Pure: no files, no network. Vectors from an embedding model
 * (embeddings.js) are ranked here too and fused with the word ranking.
 */

/** A chunk is cut at the first paragraph break past this many characters. */
export const CHUNK_CHARS = 1200;
/** No chunk grows past this: a paragraph that would take it there starts a new one. */
const CHUNK_HARD = CHUNK_CHARS * 1.5;
const MAX_QUERY_TERMS = 32;
const MAX_EXPANSIONS = 12;
const K1 = 1.2;
const B = 0.75;
/** Reciprocal rank fusion's constant: how fast a list's lower ranks lose weight. */
const RRF_K = 60;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const TABLE_RULE = /^[\s|:-]+$/;
const WORD = /[\p{L}\p{N}]+(?:['’ʼ][\p{L}]+)*/gu;
const CAMEL = /(?<=[\p{Ll}\p{N}])(?=\p{Lu})/u;

/**
 * @typedef {{ path: string, line: number, end: number, heading: string, text: string, starts: [number, number][] }} Chunk
 * `line`–`end`: the source lines it covers. `heading`: the headings above it, outermost first.
 * `text`: its lines as a reader sees them, joined by spaces. `starts`: `[offset in text, line]`
 * for each of its lines.
 */

/**
 * Cut a markdown text into chunks: a heading starts one, and a long section is cut again at
 * paragraph breaks. Fenced code keeps its text as written.
 *
 * @param {string} path
 * @param {string} text
 * @returns {Chunk[]}
 */
export function chunkMarkdown(path, text) {
	const chunks = [];
	const trail = [];
	let current = null;
	let fence = null;
	const flush = () => {
		if (current?.text) chunks.push(current);
		current = null;
	};
	String(text)
		.split(/\r?\n/)
		.forEach((raw, index) => {
			const line = index + 1;
			const mark = raw.match(FENCE)?.[1];
			let part;
			if (fence) {
				if (mark && mark[0] === fence[0] && mark.length >= fence.length && raw.trim() === mark) fence = null;
				part = raw.trim().replace(/^[`~]{3,}/, "");
			} else if (mark) {
				fence = mark;
				part = "";
			} else {
				const heading = raw.match(HEADING);
				if (heading) {
					flush();
					trail.length = heading[1].length - 1;
					trail[heading[1].length - 1] = plainLine(heading[2]);
				}
				if (!raw.trim()) {
					if (current && current.text.length >= CHUNK_CHARS) flush();
					return;
				}
				part = TABLE_RULE.test(raw) ? "" : plainLine(raw.replace(/<!--.*?-->/g, ""));
			}
			if (!part) return;
			if (current && current.text.length + part.length > CHUNK_HARD) flush();
			current ??= { path, line, end: line, heading: trail.filter(Boolean).join(" › "), text: "", starts: [] };
			if (current.text) current.text += " ";
			current.starts.push([current.text.length, line]);
			current.text += part;
			current.end = line;
		});
	flush();
	return chunks;
}

/** What a chunk is embedded as: where it is, then what it says. */
export const embedText = (chunk) => `${chunk.path}${chunk.heading ? ` — ${chunk.heading}` : ""}\n${chunk.text}`;

/**
 * The words of a text with where they are: each has the terms it is indexed under — itself in
 * lower case, and the parts of a camelCase name.
 *
 * @returns {{ start: number, end: number, terms: string[] }[]}
 */
export function wordsOf(text) {
	const words = [];
	for (const match of String(text).matchAll(WORD)) {
		const raw = match[0].replace(/['’ʼ]/g, "");
		const terms = [];
		const whole = raw.toLowerCase();
		if (keep(whole)) terms.push(whole);
		const parts = raw.split(CAMEL);
		if (parts.length > 1) for (const piece of parts) if (keep(piece.toLowerCase())) terms.push(piece.toLowerCase());
		if (terms.length) words.push({ start: match.index, end: match.index + match[0].length, terms });
	}
	return words;
}

/** One-letter words say nothing; a lone digit is a ticket's or a step's number. */
const keep = (term) => term.length >= 2 || /\p{N}/u.test(term);

/** The terms of a text, in order, repeats kept. */
export const tokenize = (text) => wordsOf(text).flatMap((word) => word.terms);

/**
 * @typedef {{ chunks: Chunk[], postings: Map<string, Map<number, number>>, lengths: number[], average: number, vocabulary: string[], expansions: Map<string, Expansion[]> }} Index
 * @typedef {{ term: string, weight: number, kind: "exact" | "form" | "typo" }} Expansion
 */

/**
 * Index chunks by their terms. A chunk's headings count twice (they name what it is about),
 * and its path's words once.
 *
 * @param {Chunk[]} chunks
 * @returns {Index}
 */
export function buildIndex(chunks) {
	const postings = new Map();
	const lengths = [];
	chunks.forEach((chunk, at) => {
		const counts = new Map();
		const add = (terms, weight) => {
			for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + weight);
		};
		add(tokenize(chunk.text), 1);
		add(tokenize(chunk.heading), 2);
		add(tokenize(chunk.path), 1);
		let length = 0;
		for (const [term, count] of counts) {
			length += count;
			let list = postings.get(term);
			if (!list) postings.set(term, (list = new Map()));
			list.set(at, count);
		}
		lengths.push(length);
	});
	const average = lengths.length ? lengths.reduce((sum, n) => sum + n, 0) / lengths.length : 0;
	return { chunks, postings, lengths, average, vocabulary: [...postings.keys()], expansions: new Map() };
}

/**
 * The edit distance between two words — a letter added, dropped, replaced, or two neighbours
 * swapped — or `max + 1` once it is known to be more than `max`.
 */
export function editDistance(a, b, max = Infinity) {
	if (a === b) return 0;
	if (Math.abs(a.length - b.length) > max) return max + 1;
	const s = [...a];
	const t = [...b];
	let before = null;
	let previous = Array.from({ length: t.length + 1 }, (_, j) => j);
	for (let i = 1; i <= s.length; i++) {
		const row = [i];
		let least = i;
		for (let j = 1; j <= t.length; j++) {
			const cost = s[i - 1] === t[j - 1] ? 0 : 1;
			let value = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + cost);
			if (before && i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) value = Math.min(value, before[j - 2] + 1);
			row.push(value);
			if (value < least) least = value;
		}
		if (least > max) return max + 1;
		before = previous;
		previous = row;
	}
	return previous[t.length];
}

function commonPrefix(a, b) {
	let n = 0;
	while (n < a.length && n < b.length && a[n] === b[n]) n++;
	return n;
}

/**
 * How near an indexed term is to a query term, or null when it is another word: the same word
 * (weight 1), another form of it — the same beginning, a different ending (`annotate` /
 * `annotations`, `тікет` / `тікетів`) — or the word mistyped by a letter (two in a long word),
 * its ending aside (`cooldwn` / `cooldowns`). The weight falls with the share of the letters
 * that differ.
 *
 * @returns {{ weight: number, kind: "exact" | "form" | "typo" } | null}
 */
export function termMatch(query, term) {
	if (query === term) return { weight: 1, kind: "exact" };
	const [shorter, longer] = query.length <= term.length ? [query, term] : [term, query];
	if (shorter.length < 4) return null;
	const kind = sameStem(shorter, longer) ? "form" : mistyped(query, term) || mistypedStem(shorter, longer) ? "typo" : null;
	return kind && { weight: 0.9 * (1 - editDistance(query, term) / longer.length), kind };
}

/** Three quarters of the shorter word (four letters at least) begin the longer one, which has at most four more. */
function sameStem(shorter, longer) {
	return longer.length - shorter.length <= 4 && commonPrefix(shorter, longer) >= Math.max(4, Math.ceil(shorter.length * 0.75));
}

/** One letter off; two in a word of eight or more, when the first letter stands (else it is another word more often than a typo). */
function mistyped(query, term) {
	const max = query.length <= 7 ? 1 : 2;
	const distance = editDistance(query, term, max);
	return distance <= max && (distance === 1 || query[0] === term[0]);
}

/** The shorter word, one letter off, begins the longer one, which goes on for an ending of three letters at most. */
function mistypedStem(shorter, longer) {
	if (shorter.length < 5) return false;
	for (let length = shorter.length - 1; length <= Math.min(shorter.length + 1, longer.length); length++) {
		if (longer.length - length <= 3 && editDistance(shorter, longer.slice(0, length), 1) <= 1) return true;
	}
	return false;
}

/** The indexed terms a query term stands for, the nearest first. */
export function expandTerm(index, query) {
	let found = index.expansions.get(query);
	if (found) return found;
	found = [];
	for (const term of index.vocabulary) {
		const match = termMatch(query, term);
		if (match) found.push({ term, ...match });
	}
	const df = (term) => index.postings.get(term).size;
	found.sort((a, b) => b.weight - a.weight || df(b.term) - df(a.term));
	found = found.slice(0, MAX_EXPANSIONS);
	if (index.expansions.size > 2000) index.expansions.clear();
	index.expansions.set(query, found);
	return found;
}

/**
 * Rank the index's chunks for a query by its words (BM25), each word standing for its near
 * forms and misspellings too. A chunk that has more of the query's words, or the query as it
 * was typed, ranks higher. `corrected` is the query with its unknown words replaced by the
 * indexed words they were read as, when any was.
 *
 * @param {Index} index
 * @param {string} query
 * @param {{ limit?: number }} [options]
 * @returns {{ hits: { index: number, score: number, terms: Set<string> }[], corrected: string | null }}
 */
export function searchIndex(index, query, { limit = 50 } = {}) {
	const terms = [...new Set(tokenize(query))].slice(0, MAX_QUERY_TERMS);
	const total = index.chunks.length;
	if (!terms.length || !total) return { hits: [], corrected: null };
	const idf = (term) => {
		const df = index.postings.get(term)?.size ?? 0;
		return Math.log(1 + (total - df + 0.5) / (df + 0.5));
	};
	const scores = new Map(); // chunk → { score, matched, terms }
	const replaced = new Map();
	for (const term of terms) {
		const expansions = expandTerm(index, term);
		const known = index.postings.has(term);
		// A rare misspelling in the documents must not outweigh the word itself.
		const cap = known ? idf(term) : Infinity;
		if (!known && expansions[0]?.kind === "typo") replaced.set(term, expansions[0].term);
		const best = new Map(); // chunk → [score, term]
		for (const expansion of expansions) {
			const weight = expansion.weight * Math.min(idf(expansion.term), cap);
			for (const [at, tf] of index.postings.get(expansion.term)) {
				const norm = (tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * index.lengths[at]) / (index.average || 1)));
				const score = weight * norm;
				if (!(best.get(at)?.[0] >= score)) best.set(at, [score, expansion.term]);
			}
		}
		for (const [at, [score, matched]] of best) {
			let entry = scores.get(at);
			if (!entry) scores.set(at, (entry = { score: 0, matched: 0, terms: new Set() }));
			entry.score += score;
			entry.matched += 1;
			entry.terms.add(matched);
		}
	}
	const phrase = collapse(query);
	const hits = [];
	for (const [at, entry] of scores) {
		let score = entry.score * (0.4 + (0.6 * entry.matched) / terms.length);
		if (terms.length > 1 && collapse(index.chunks[at].text).includes(phrase)) score *= 1.5;
		hits.push({ index: at, score, terms: entry.terms });
	}
	hits.sort((a, b) => b.score - a.score || a.index - b.index);
	const floor = (hits[0]?.score ?? 0) * 0.2;
	const corrected = replaced.size
		? String(query).replace(WORD, (word) => replaced.get(word.replace(/['’ʼ]/g, "").toLowerCase()) ?? word)
		: null;
	return { hits: hits.filter((hit) => hit.score >= floor).slice(0, limit), corrected };
}

const collapse = (text) => String(text).toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The chunks nearest to a query vector, by cosine (the vectors are unit length, so a dot
 * product). Those far behind the nearest are left out: a model always has a nearest chunk,
 * also for a query the documents say nothing about.
 *
 * @param {Float32Array} query
 * @param {(Float32Array | undefined)[]} vectors one per chunk, undefined where there is none yet
 * @returns {{ index: number, similarity: number }[]}
 */
export function nearest(query, vectors, limit = 12) {
	const found = [];
	vectors.forEach((vector, index) => {
		if (!vector || vector.length !== query.length) return;
		let dot = 0;
		for (let i = 0; i < vector.length; i++) dot += vector[i] * query[i];
		found.push({ index, similarity: dot });
	});
	found.sort((a, b) => b.similarity - a.similarity || a.index - b.index);
	const floor = (found[0]?.similarity ?? 0) * 0.75;
	return found.filter((hit) => hit.similarity > 0 && hit.similarity >= floor).slice(0, limit);
}

/**
 * One ranking out of the two (reciprocal rank fusion): a chunk both found is above a chunk one
 * found at the same rank. `by` says which found it.
 *
 * @returns {{ index: number, score: number, by: "text" | "meaning" | "both", terms: Set<string> }[]}
 */
export function fuse(lexical, semantic, limit = 12) {
	const merged = new Map();
	lexical.forEach((hit, rank) => merged.set(hit.index, { index: hit.index, score: 1 / (RRF_K + rank + 1), by: "text", terms: hit.terms }));
	semantic.forEach((hit, rank) => {
		const score = 1 / (RRF_K + rank + 1);
		const entry = merged.get(hit.index);
		if (entry) Object.assign(entry, { score: entry.score + score, by: "both" });
		else merged.set(hit.index, { index: hit.index, score, by: "meaning", terms: new Set() });
	});
	return [...merged.values()].sort((a, b) => b.score - a.score || a.index - b.index).slice(0, limit);
}

/**
 * The part of a chunk to show for a hit: around where the most of the matched terms stand
 * together, one of them marked, with the line it is on. A chunk found by meaning alone shows
 * its beginning.
 *
 * @param {Chunk} chunk
 * @param {Set<string>} terms the indexed terms the query matched in it
 * @returns {{ line: number, before: string, match: string, after: string }}
 */
export function snippetOf(chunk, terms) {
	const text = chunk.text;
	const matched = terms.size ? wordsOf(text).filter((word) => word.terms.some((term) => terms.has(term))) : [];
	if (!matched.length) return { line: chunk.line, before: "", match: "", after: text.slice(0, 160) + (text.length > 160 ? "…" : "") };
	// The stretch with the most of the query's different words; in it, the longest one is marked
	// (a short word that matched is more often an "of" than what the reader looks for).
	let best = matched[0];
	let most = 0;
	matched.forEach((word, i) => {
		const seen = new Set();
		let longest = word;
		for (let j = i; j < matched.length && matched[j].start - word.start <= 140; j++) {
			for (const term of matched[j].terms) if (terms.has(term)) seen.add(term);
			if (matched[j].end - matched[j].start > longest.end - longest.start) longest = matched[j];
		}
		if (seen.size > most) [best, most] = [longest, seen.size];
	});
	const from = Math.max(0, best.start - 50);
	const to = Math.min(text.length, best.end + 110);
	let k = chunk.starts.length - 1;
	while (k > 0 && chunk.starts[k][0] > best.start) k--;
	return {
		line: chunk.starts[k]?.[1] ?? chunk.line,
		before: (from > 0 ? "…" : "") + text.slice(from, best.start),
		match: text.slice(best.start, best.end),
		after: text.slice(best.end, to) + (to < text.length ? "…" : ""),
	};
}
