/*
 * Finding quoted text again. Shared by the page (served as it is) and the tests: no DOM here.
 *
 * A quote is matched on "squashed" text, every whitespace character removed, so it does not
 * matter where the page or the source broke a line or put a block boundary.
 */

/** What stands for the cut-out middle of a long quote. */
export const ELLIPSIS = " … ";

/** A quote longer than this is kept as its first and last `QUOTE_EDGE` characters. */
export const QUOTE_MAX = 240;
const QUOTE_EDGE = 110;

/** Whitespace runs as one space, ends trimmed: a quote is always one line. */
export const collapse = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** A quote as the block keeps it: one line, a long one cut to its first and last words. */
export function elide(quote) {
	const chars = [...collapse(quote)];
	if (chars.length <= QUOTE_MAX) return chars.join("");
	return `${chars.slice(0, QUOTE_EDGE).join("").trimEnd()}${ELLIPSIS}${chars.slice(-QUOTE_EDGE).join("").trimStart()}`;
}

/**
 * What makes two annotations the same one: type, quote as the block keeps it, and note. Not
 * the lines: they move when the text above them changes.
 */
export const annotationKey = (a) => JSON.stringify([a.type, elide(a.quote), String(a.note ?? "").replace(/\r\n/g, "\n").trim()]);

/**
 * One reader's list brought together with a list saved meanwhile (another tab, an agent that
 * deleted the items it acted on). `base` is the list `mine` was made from, `theirs` the list
 * in the file now. Everything in `theirs` stays except what `mine` removed; what `mine` added
 * is added. A note edited on both sides is kept in both wordings: nothing a reader wrote is
 * dropped. In document order, notes on the whole document last.
 *
 * @template {{ type: string, lines: [number, number] | null, quote: string, note: string }} A
 * @param {A[]} base
 * @param {A[]} mine
 * @param {A[]} theirs
 * @returns {A[]}
 */
export function mergeAnnotations(base, mine, theirs) {
	const keys = (list) => new Set(list.map(annotationKey));
	const [was, now, there] = [keys(base), keys(mine), keys(theirs)];
	const kept = theirs.filter((a) => !was.has(annotationKey(a)) || now.has(annotationKey(a)));
	const added = mine.filter((a) => !was.has(annotationKey(a)) && !there.has(annotationKey(a)));
	const place = (a) => (a.lines ? a.lines[0] : Number.POSITIVE_INFINITY);
	return [...kept, ...added].map((a, at) => ({ a, at })).sort((x, y) => place(x.a) - place(y.a) || x.at - y.at).map(({ a }) => a);
}

/** `text` without any whitespace. */
export const squash = (text) => String(text).replace(/\s+/g, "");

/** `text` lowercased wherever that keeps its length, so offsets into both agree. */
export function lowerSameLength(text) {
	const lower = String(text).toLowerCase();
	if (lower.length === text.length) return lower;
	let out = "";
	for (const char of String(text)) {
		const small = char.toLowerCase();
		out += small.length === char.length ? small : char;
	}
	return out;
}

/**
 * Where `quote` stands in `haystack` (squashed text): `[start, end)`, or null when it is gone.
 * A quote cut with {@link ELLIPSIS} matches from its first part to the nearest last part after
 * it. Of several places, the one starting nearest `hint` wins.
 *
 * @param {string} haystack squashed text
 * @param {string} quote
 * @param {number} [hint] squashed offset the quote was last seen at
 * @returns {[number, number] | null}
 */
export function findQuote(haystack, quote, hint = 0) {
	const parts = String(quote).split(ELLIPSIS).map(squash).filter(Boolean);
	if (parts.length === 0) return null;
	const head = parts[0];
	const tail = parts.length > 1 ? parts.at(-1) : null;
	let best = null;
	for (let at = haystack.indexOf(head), seen = 0; at !== -1 && seen < 2000; at = haystack.indexOf(head, at + 1), seen++) {
		let end = at + head.length;
		if (tail) {
			const tailAt = haystack.indexOf(tail, end);
			if (tailAt === -1) break; // no last part after this first part, so none after a later one
			end = tailAt + tail.length;
		}
		const distance = Math.abs(at - hint);
		if (!best || distance < best.distance) best = { start: at, end, distance };
	}
	return best ? [best.start, best.end] : null;
}

/**
 * Every place `needle` stands in `haystack`, not overlapping: `[start, end)` pairs, at most `limit`.
 *
 * @param {string} haystack
 * @param {string} needle
 * @param {number} [limit]
 * @returns {[number, number][]}
 */
export function findAll(haystack, needle, limit = 500) {
	const found = [];
	if (!needle) return found;
	for (let at = haystack.indexOf(needle); at !== -1 && found.length < limit; at = haystack.indexOf(needle, at + needle.length)) {
		found.push([at, at + needle.length]);
	}
	return found;
}
