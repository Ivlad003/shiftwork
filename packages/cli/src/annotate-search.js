import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { listMarkdown } from "./annotate-docs.js";
import { splitAnnotations } from "./annotations.js";
import { embed, readVectors, vectorKey, vectorsFile, writeVectors } from "./embeddings.js";
import { buildIndex, chunkMarkdown, embedText, fuse, nearest, searchIndex, snippetOf } from "./search-index.js";

const MAX_BYTES = 2 * 1024 * 1024;
/** The files are looked at again this long after the last look at the earliest. */
const REFRESH_MS = 2000;
/** After a failed call the embedding server is left alone this long. */
const RETRY_MS = 30_000;
const SAVE_EVERY = 320;
const STAT_BATCH = 64;

/**
 * @typedef {{ path: string, line: number, end: number, heading: string, before: string, match: string, after: string, by: "text" | "meaning" | "both", score: number }} SearchHit
 * @typedef {{ state: "off" } | { state: "indexing" | "ready" | "error", model: string, done: number, total: number, error?: string }} SemanticStatus
 */

/**
 * The ranked search over a repo's markdown files (the page's, the TUI's and `--search`'s): the
 * files are cut into chunks and indexed in memory, and re-read when they change. With
 * `embeddings` (embeddings.js) the chunks are also embedded, in the background and once per
 * text — the vectors are kept in the user's cache directory — and a search is ranked by meaning
 * as well as by words. Until every chunk has its vector a search uses those that have.
 *
 * @param {string} root
 * @param {{ embeddings?: object | null, fetch?: typeof fetch, env?: NodeJS.ProcessEnv, now?: () => number }} [options]
 */
export function createDocSearch(root, { embeddings = null, fetch: request = fetch, env = process.env, now = Date.now } = {}) {
	const files = new Map(); // path → { stamp, chunks }
	let index = buildIndex([]);
	let keys = []; // per chunk of the index: its vector's key
	let refreshedAt = -Infinity;
	let refreshing = null;
	const cache = embeddings ? vectorsFile(root, embeddings, { env }) : null;
	let vectors = null; // Map key → Float32Array, once the cache is read
	let loading = null;
	let job = null;
	let failure = null; // { message, at }
	let closed = false;
	const stop = new AbortController(); // gives up a call to the embedding server on close
	const queries = new Map(); // query text → its vector

	async function refresh() {
		if (now() - refreshedAt < REFRESH_MS) return;
		refreshing ??= reread().finally(() => {
			refreshing = null;
			refreshedAt = now();
		});
		await refreshing;
	}

	async function reread() {
		const paths = await listMarkdown(root);
		let changed = false;
		const seen = new Set(paths);
		for (const path of [...files.keys()]) {
			if (!seen.has(path)) changed = files.delete(path) || changed;
		}
		for (let at = 0; at < paths.length; at += STAT_BATCH) {
			await Promise.all(
				paths.slice(at, at + STAT_BATCH).map(async (path) => {
					try {
						const info = await stat(join(root, path));
						const stamp = `${info.mtimeMs}:${info.size}`;
						if (files.get(path)?.stamp === stamp) return;
						const chunks = info.size > MAX_BYTES ? [] : chunkMarkdown(path, splitAnnotations(await readFile(join(root, path), "utf8")).body);
						files.set(path, { stamp, chunks });
						changed = true;
					} catch {
						changed = files.delete(path) || changed;
					}
				}),
			);
		}
		if (!changed) return;
		index = buildIndex(paths.flatMap((path) => files.get(path)?.chunks ?? []));
		keys = embeddings ? index.chunks.map((chunk) => vectorKey(embeddings.documentPrefix + embedText(chunk))) : [];
		startEmbedding();
	}

	/** Read the vectors kept from earlier runs, once. */
	const loadVectors = () =>
		(loading ??= readVectors(cache, embeddings).then((kept) => {
			vectors = kept;
		}));

	const missing = () => {
		const todo = new Map();
		keys.forEach((key, at) => {
			if (!vectors.has(key)) todo.set(key, embeddings.documentPrefix + embedText(index.chunks[at]));
		});
		return todo;
	};

	/** Embed, in the background, the chunks that have no vector yet. */
	function startEmbedding() {
		if (!embeddings || job || closed) return;
		if (failure && now() - failure.at < RETRY_MS) return;
		job = (async () => {
			await loadVectors();
			let unsaved = 0;
			// Files may change while a batch is out: go round until nothing is missing.
			for (let todo = missing(); todo.size && !closed; todo = missing()) {
				const batch = [...todo].slice(0, 16);
				const made = await embed(batch.map(([, text]) => text), embeddings, { fetch: request, signal: stop.signal });
				batch.forEach(([key], i) => vectors.set(key, made[i]));
				unsaved += batch.length;
				if (unsaved >= SAVE_EVERY) {
					await save();
					unsaved = 0;
				}
			}
			if (unsaved) await save();
			failure = null;
		})()
			.catch((error) => {
				if (!closed) failure = { message: error.message, at: now() };
			})
			.finally(() => {
				job = null;
			});
	}

	/** Keep the vectors of the chunks there are now; those of text that is gone are dropped. */
	async function save() {
		const live = new Set(keys);
		await writeVectors(cache, embeddings, new Map([...vectors].filter(([key]) => live.has(key)))).catch(() => {});
	}

	/**
	 * How far the embedding is, for the chunks `of` (a search's own, or those there are now).
	 * @returns {SemanticStatus}
	 */
	function status(of = keys) {
		if (!embeddings) return { state: "off" };
		const total = of.length;
		const done = vectors ? of.filter((key) => vectors.has(key)).length : 0;
		const base = { model: embeddings.model, done, total };
		if (failure && !job) return { state: "error", ...base, error: failure.message };
		return { state: job || done < total ? "indexing" : "ready", ...base };
	}

	/** The vectors of query texts, asked for in one call and kept for the next search. */
	async function queryVectors(texts) {
		const unknown = texts.filter((text) => !queries.has(text));
		if (unknown.length) {
			const made = await embed(unknown, embeddings, { fetch: request, prefix: embeddings.queryPrefix, signal: stop.signal });
			unknown.forEach((text, i) => {
				if (queries.size >= 64) queries.delete(queries.keys().next().value);
				queries.set(text, made[i]);
			});
		}
		return texts.map((text) => queries.get(text));
	}

	return {
		/**
		 * The chunks that answer `query`, the best first. `wait` holds the answer until every
		 * chunk is embedded (a one-off command); without it the search by meaning covers what is
		 * embedded so far. `under` keeps the search to one file or directory. `corrected` is the
		 * query as it was read, when a word of it was mistyped.
		 *
		 * @returns {Promise<{ hits: SearchHit[], corrected: string | null, semantic: SemanticStatus }>}
		 */
		async search(query, { limit = 12, wait = false, under = "" } = {}) {
			await refresh();
			// The index as it is now: a later search may re-read the files while this one waits for the model.
			const docs = index;
			const docKeys = keys;
			const text = String(query ?? "").trim();
			if (!text) return { hits: [], corrected: null, semantic: status(docKeys) };
			const prefix = String(under).replace(/^\.\/+/, "").replace(/\/+$/, "");
			const inside = ({ index: at }) => !prefix || docs.chunks[at].path === prefix || docs.chunks[at].path.startsWith(`${prefix}/`);
			// Enough matches by words for the answer asked for: never fewer than `limit` when there are that many.
			const most = Math.max(limit, 50);
			const lexical = searchIndex(docs, text, { limit: prefix ? Infinity : most });
			lexical.hits = lexical.hits.filter(inside).slice(0, most);
			let semantic = [];
			if (embeddings) {
				await loadVectors();
				startEmbedding();
				if (wait) await job;
				if (!(failure && !job)) {
					try {
						// The query as typed, and as its words were read: a word the documents do not
						// have may be right as typed, so a chunk counts by the nearer of the two.
						const asked = lexical.corrected ? [text, lexical.corrected] : [text];
						const askedVectors = await queryVectors(asked);
						// Nothing is awaited from here to the answer: the chunks' vectors are read after the
						// query's came back, so the hits and the state returned with them are of one moment.
						// (Read before it, a first search could miss every vector the model made meanwhile
						// and still say "ready".)
						const mine = docKeys.map((key, at) => (inside({ index: at }) ? vectors.get(key) : undefined));
						const best = new Map();
						for (const vector of askedVectors) {
							for (const hit of nearest(vector, mine, Math.max(limit, 12))) {
								if (!(best.get(hit.index) >= hit.similarity)) best.set(hit.index, hit.similarity);
							}
						}
						semantic = [...best].map(([at, similarity]) => ({ index: at, similarity })).sort((a, b) => b.similarity - a.similarity || a.index - b.index);
					} catch (error) {
						failure = { message: error.message, at: now() };
					}
				}
			}
			const hits = fuse(lexical.hits, semantic, limit).map((hit) => {
				const chunk = docs.chunks[hit.index];
				return { path: chunk.path, end: chunk.end, heading: chunk.heading, ...snippetOf(chunk, hit.terms), by: hit.by, score: hit.score };
			});
			return { hits, corrected: lexical.corrected, semantic: status(docKeys) };
		},
		status,
		/** Resolves once the background embedding has stopped (done, or failed). */
		async settled() {
			while (job) await job;
		},
		async close() {
			closed = true;
			stop.abort();
			while (job) await job;
		},
	};
}

/** A search's hits as text: `path:line  heading`, then the snippet. For a terminal and for an agent. */
export function formatHits({ hits, corrected, semantic }, query) {
	const lines = [];
	if (corrected) lines.push(`Read as: ${corrected}`);
	if (!hits.length) lines.push(`Nothing found for "${query}".`);
	for (const hit of hits) {
		lines.push(`${hit.path}:${hit.line}${hit.heading ? `  ${hit.heading}` : ""}${hit.by === "meaning" ? "  (by meaning)" : ""}`);
		lines.push(`    ${hit.before}${hit.match}${hit.after}`);
	}
	if (semantic.state === "error") lines.push(`Search by meaning failed (${semantic.model}): ${semantic.error}`);
	return lines.join("\n");
}
