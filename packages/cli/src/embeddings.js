import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { shiftworkPath } from "./core/index.js";

/**
 * The embedding model behind the search by meaning of `shiftwork annotate`: any server that
 * answers `POST <url>/embeddings` the way OpenAI's does (Ollama, LM Studio, llama.cpp, vLLM,
 * OpenRouter, OpenAI). Nothing is sent anywhere unless `embeddings` is set in the config or
 * the environment; then the text of the repo's markdown files goes to that server.
 */

const BATCH = 16;
/** A chunk is embedded by its first characters: enough for what it is about, inside any model's window. */
const MAX_CHARS = 4000;
const TIMEOUT_MS = 60_000;

/**
 * The embedding settings, or null when the search by meaning is off. From the `embeddings`
 * block of `.shiftwork/shiftwork.json` — `{ url, model, keyEnv?, queryPrefix?, documentPrefix? }`
 * — with `SHIFTWORK_EMBEDDINGS_URL`, `SHIFTWORK_EMBEDDINGS_MODEL` and `SHIFTWORK_EMBEDDINGS_KEY`
 * over it. The key itself is never in the config: `keyEnv` names the variable that holds it.
 * `embeddings: false` (or `SHIFTWORK_EMBEDDINGS_URL=off`) turns it off. Throws on a block that
 * names no model or no address.
 *
 * @returns {Promise<{ url: string, model: string, key: string | null, queryPrefix: string, documentPrefix: string } | null>}
 */
export async function loadEmbeddingsConfig(root, env = process.env) {
	let block;
	try {
		block = JSON.parse(await readFile(shiftworkPath(root, "shiftwork.json", { warn: () => {} }), "utf8")).embeddings;
	} catch {
		block = undefined; // no config, or one `shiftwork run` will complain about
	}
	return embeddingsConfig(block, env);
}

/** {@link loadEmbeddingsConfig} for a block already read. */
export function embeddingsConfig(block, env = process.env) {
	const envUrl = String(env.SHIFTWORK_EMBEDDINGS_URL ?? "").trim();
	if (/^(?:off|false|0|none)$/i.test(envUrl)) return null;
	if (block === false) return null;
	if (block != null && (typeof block !== "object" || Array.isArray(block))) throw new Error("embeddings: must be an object { url, model } or false");
	const url = envUrl || String(block?.url ?? "").trim();
	const model = String(env.SHIFTWORK_EMBEDDINGS_MODEL ?? "").trim() || String(block?.model ?? "").trim();
	if (!url && !model) return null;
	if (!url) throw new Error('embeddings.url: missing (the server\'s address up to /embeddings, e.g. "http://localhost:11434/v1")');
	if (!model) throw new Error('embeddings.model: missing (the embedding model\'s name, e.g. "bge-m3")');
	if (!/^https?:\/\//i.test(url)) throw new Error(`embeddings.url: must start with http:// or https://, got "${url}"`);
	for (const field of ["keyEnv", "queryPrefix", "documentPrefix"]) {
		if (block?.[field] != null && typeof block[field] !== "string") throw new Error(`embeddings.${field}: must be a string`);
	}
	const key = String(env.SHIFTWORK_EMBEDDINGS_KEY ?? "").trim() || (block?.keyEnv ? String(env[block.keyEnv] ?? "").trim() : "");
	return {
		url: url.replace(/\/+$/, "").replace(/\/embeddings$/, ""),
		model,
		key: key || null,
		queryPrefix: block?.queryPrefix ?? "",
		documentPrefix: block?.documentPrefix ?? "",
	};
}

/**
 * Embed texts, in order, each vector scaled to unit length.
 *
 * @param {string[]} texts
 * @param {{ url: string, model: string, key: string | null }} config
 * @param {{ fetch?: typeof fetch, prefix?: string, signal?: AbortSignal }} [options] `signal` gives the call up
 * @returns {Promise<Float32Array[]>}
 */
export async function embed(texts, config, { fetch: request = fetch, prefix = "", signal } = {}) {
	const vectors = [];
	for (let at = 0; at < texts.length; at += BATCH) {
		const input = texts.slice(at, at + BATCH).map((text) => (prefix + text).slice(0, MAX_CHARS));
		let response;
		try {
			response = await request(`${config.url}/embeddings`, {
				method: "POST",
				headers: { "content-type": "application/json", ...(config.key ? { authorization: `Bearer ${config.key}` } : {}) },
				body: JSON.stringify({ model: config.model, input }),
				signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
			});
		} catch (error) {
			throw new Error(`${config.url} is not reachable: ${error?.cause?.code ?? error?.cause?.message ?? error.message}`);
		}
		if (!response.ok) {
			const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
			throw new Error(`${config.url}/embeddings: HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
		}
		const data = (await response.json())?.data;
		if (!Array.isArray(data) || data.length !== input.length) throw new Error(`${config.url}/embeddings: answered ${data?.length ?? "no"} vectors for ${input.length} texts`);
		const ordered = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
		for (const item of ordered) vectors.push(unit(item.embedding));
	}
	return vectors;
}

function unit(values) {
	if (!Array.isArray(values) || !values.length) throw new Error("the embedding server answered an empty vector");
	const vector = Float32Array.from(values);
	let sum = 0;
	for (const value of vector) sum += value * value;
	const length = Math.sqrt(sum) || 1;
	for (let i = 0; i < vector.length; i++) vector[i] /= length;
	return vector;
}

/** What a text's vector is kept under: the text itself, so an edited chunk is embedded again. */
export const vectorKey = (text) => createHash("sha1").update(text).digest("hex").slice(0, 24);

/**
 * Where a repo's vectors are kept between runs: the user's cache directory, not the repo
 * (`SHIFTWORK_CACHE_DIR`, else `XDG_CACHE_HOME`, `~/Library/Caches` on macOS, `LOCALAPPDATA` on
 * Windows, `~/.cache`). One file per repo and model.
 */
export function vectorsFile(root, config, { env = process.env, platform = process.platform } = {}) {
	const base =
		env.SHIFTWORK_CACHE_DIR ||
		(env.XDG_CACHE_HOME
			? join(env.XDG_CACHE_HOME, "shiftwork")
			: platform === "darwin"
				? join(homedir(), "Library", "Caches", "shiftwork")
				: platform === "win32" && env.LOCALAPPDATA
					? join(env.LOCALAPPDATA, "shiftwork", "Cache")
					: join(homedir(), ".cache", "shiftwork"));
	const name = createHash("sha1").update(`${root}\n${config.url}\n${config.model}\n${config.documentPrefix ?? ""}`).digest("hex").slice(0, 20);
	return join(base, "search", `${name}.json`);
}

/** The vectors kept in `file`, by {@link vectorKey}; empty when there is no such file or it is another model's. */
export async function readVectors(file, config) {
	const vectors = new Map();
	try {
		const saved = JSON.parse(await readFile(file, "utf8"));
		if (saved?.version !== 1 || saved.model !== config.model || saved.url !== config.url) return vectors;
		for (const [key, value] of Object.entries(saved.vectors ?? {})) {
			// Copied into a buffer of its own: a pooled Buffer may start at an odd offset.
			const bytes = new Uint8Array(Buffer.from(value, "base64"));
			if (bytes.byteLength % 4 === 0 && bytes.byteLength) vectors.set(key, new Float32Array(bytes.buffer));
		}
	} catch {
		// No cache yet, or a damaged one: the chunks are embedded again.
	}
	return vectors;
}

/** Keep `vectors` (a Map by {@link vectorKey}) in `file`, replacing what was there. */
export async function writeVectors(file, config, vectors) {
	const saved = { version: 1, url: config.url, model: config.model, vectors: {} };
	for (const [key, vector] of vectors) saved.vectors[key] = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString("base64");
	await mkdir(dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
	try {
		await writeFile(tmp, JSON.stringify(saved));
		await rename(tmp, file);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}
