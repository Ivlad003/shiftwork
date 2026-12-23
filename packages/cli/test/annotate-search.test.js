import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { annotate } from "../src/annotate.js";
import { createDocSearch, formatHits } from "../src/annotate-search.js";
import { startAnnotateServer } from "../src/annotate-server.js";
import { embed, embeddingsConfig, loadEmbeddingsConfig, readVectors, vectorKey, vectorsFile, writeVectors } from "../src/embeddings.js";

const bin = fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));

const FILES = {
	"docs/limits.md": "# Limits\n\n## Budgets\n\nEvery shift has a budget: turns, tokens and money.\n\n## Cooldowns\n\nA provider limit cools the provider for a while.\n",
	"docs/login.md": "# Signing in\n\nType your password to sign in. Credentials stay on this machine.\n",
	".scratch/demo/spec.md": "# Spec: Demo\n\nThe runner takes the next ticket of the frontier.\n\n<!-- shiftwork:annotations -->\n## Annotations\n\n- **comment** · document\n  > budget budget budget\n<!-- /shiftwork:annotations -->\n",
	"node_modules/pkg/README.md": "# Dependency\n\nbudget\n",
};

async function repo(files = FILES) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "sw-search-")));
	for (const [path, text] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), text);
	}
	return root;
}

/**
 * An embedding model for tests: a text's vector counts the words of each "meaning" in it, so
 * two texts about the same thing are near without sharing a word. `calls` records the requests.
 */
const MEANINGS = [
	["budget", "money", "spend", "cost", "price", "expensive"],
	["password", "credentials", "sign", "login", "authenticate"],
	["ticket", "frontier", "runner", "queue"],
	["provider", "limit", "cools", "throttled"],
];
function fakeModel({ fail = false } = {}) {
	const calls = [];
	const model = {
		calls,
		fail,
		fetch: async (url, init) => {
			const body = JSON.parse(init.body);
			calls.push({ url, headers: init.headers, model: body.model, input: body.input });
			if (model.fail) return new Response("model not loaded", { status: 503 });
			// Answered out of order, as the API allows: `index` says which is which.
			const data = body.input
				.map((text, index) => ({
					index,
					embedding: [...MEANINGS.map((words) => words.filter((word) => text.toLowerCase().includes(word)).length), 0.01],
				}))
				.reverse();
			return Response.json({ data });
		},
	};
	return model;
}
const CONFIG = { url: "http://embed.test/v1", model: "test-embed", key: null, queryPrefix: "", documentPrefix: "" };

test("createDocSearch ranks the places that answer a query, typos forgiven, annotations and dependencies left out", async () => {
	const root = await repo();
	const docs = createDocSearch(root);
	const found = await docs.search("budjet of a shift");
	assert.deepEqual(found.semantic, { state: "off" });
	assert.equal(found.corrected, "budget of a shift");
	assert.deepEqual(
		{ ...found.hits[0], score: undefined },
		{ path: "docs/limits.md", end: 5, heading: "Limits › Budgets", line: 3, before: "", match: "Budgets", after: " Every shift has a budget: turns, tokens and money.", by: "text", score: undefined },
	);
	// The annotations block and node_modules are not searched.
	assert.deepEqual([...new Set((await docs.search("budget")).hits.map((hit) => hit.path))], ["docs/limits.md"]);
	assert.deepEqual((await docs.search("   ")).hits, []);
	assert.deepEqual((await docs.search("zzzzzz")).hits, []);
	// One file, or one directory.
	assert.deepEqual((await docs.search("sign in", { under: "docs/login.md" })).hits.map((hit) => hit.path), ["docs/login.md"]);
	assert.deepEqual((await docs.search("sign in", { under: "docs/limits.md" })).hits, []);
	assert.deepEqual([...new Set((await docs.search("the", { under: ".scratch/" })).hits.map((hit) => hit.path))], [".scratch/demo/spec.md"]);
	assert.equal((await docs.search("the", { limit: 1 })).hits.length, 1);
	await docs.close();
});

test("createDocSearch re-reads a file that changed, and forgets one that is gone", async () => {
	const root = await repo();
	let clock = 0;
	const docs = createDocSearch(root, { now: () => clock });
	assert.deepEqual((await docs.search("walrus")).hits, []);
	await writeFile(join(root, "docs/login.md"), "# Signing in\n\nA walrus guards the door.\n");
	await utimes(join(root, "docs/login.md"), new Date(), new Date(Date.now() + 5000));
	assert.deepEqual((await docs.search("walrus")).hits, []); // looked at a moment ago: not yet
	clock += 5000;
	assert.deepEqual((await docs.search("walrus")).hits.map((hit) => `${hit.path}:${hit.line}`), ["docs/login.md:3"]);
	await rm(join(root, "docs/login.md"));
	clock += 5000;
	assert.deepEqual((await docs.search("walrus")).hits, []);
	await docs.close();
});

test("with an embedding model a search finds the same meaning in other words, and keeps the vectors", async () => {
	const root = await repo();
	const cache = await mkdtemp(join(tmpdir(), "sw-cache-"));
	const env = { SHIFTWORK_CACHE_DIR: cache };
	const model = fakeModel();
	const docs = createDocSearch(root, { embeddings: CONFIG, fetch: model.fetch, env });

	// "expensive" and "spend" are in no document: only the meaning leads to the budgets.
	const found = await docs.search("how expensive, what can it spend", { wait: true });
	assert.deepEqual(found.semantic, { state: "ready", model: "test-embed", done: 5, total: 5 });
	assert.deepEqual([found.hits[0].path, found.hits[0].line, found.hits[0].by], ["docs/limits.md", 3, "meaning"]);
	assert.equal(found.hits[0].match, ""); // no word to mark: the chunk's beginning
	assert.match(found.hits[0].after, /^Budgets Every shift has a budget/);
	// Found by its words and by its meaning: above what only one of them found.
	const both = await docs.search("password", { wait: true });
	assert.deepEqual([both.hits[0].path, both.hits[0].by], ["docs/login.md", "both"]);

	// The documents went out once, in batches, with where each chunk is; then the queries.
	assert.equal(model.calls[0].url, "http://embed.test/v1/embeddings");
	assert.equal(model.calls[0].model, "test-embed");
	assert.equal(model.calls[0].headers.authorization, undefined);
	const sent = model.calls.flatMap((call) => call.input);
	assert.ok(sent.includes("docs/limits.md — Limits › Budgets\nBudgets Every shift has a budget: turns, tokens and money."));
	assert.ok(!sent.some((text) => text.includes("budget budget budget"))); // annotations are not documents
	assert.equal(sent.length, 5 + 2);
	// A mistyped query is embedded as typed and as it was read, in one call: either may be the right one.
	const typo = await docs.search("credentails", { wait: true });
	assert.deepEqual(model.calls.at(-1).input, ["credentails", "credentials"]);
	assert.deepEqual([typo.corrected, typo.hits[0].path, typo.hits[0].by], ["credentials", "docs/login.md", "both"]);
	const calls = model.calls.length;
	await docs.search("credentails", { wait: true }); // a query asked before is not embedded again
	assert.equal(model.calls.length, calls);
	await docs.close();

	// The vectors are kept in the cache directory, not in the repo: a new search embeds only its query.
	assert.deepEqual(await readdir(join(cache, "search")), [vectorsFile(root, CONFIG, { env }).split("/").at(-1)]);
	assert.ok(!(await readdir(root)).some((name) => name.includes("search")));
	const again = fakeModel();
	const second = createDocSearch(root, { embeddings: CONFIG, fetch: again.fetch, env });
	const cached = await second.search("credentials", { wait: true });
	assert.equal(cached.semantic.state, "ready");
	assert.deepEqual(again.calls.map((call) => call.input), [["credentials"]]);
	// An edited chunk is embedded again; the others are not.
	await writeFile(join(root, "docs/login.md"), "# Signing in\n\nAuthenticate with a token.\n");
	await utimes(join(root, "docs/login.md"), new Date(), new Date(Date.now() + 9000));
	const third = createDocSearch(root, { embeddings: CONFIG, fetch: again.fetch, env });
	await third.search("token", { wait: true });
	assert.deepEqual(again.calls[1].input, ["docs/login.md — Signing in\nSigning in Authenticate with a token."]);
	await second.close();
	await third.close();
});

test("a search does not wait for the embedding, and a failing model leaves the search by words", async () => {
	const root = await repo();
	const env = { SHIFTWORK_CACHE_DIR: await mkdtemp(join(tmpdir(), "sw-cache-")) };
	const model = fakeModel();
	const docs = createDocSearch(root, { embeddings: CONFIG, fetch: model.fetch, env });
	const first = await docs.search("budget");
	assert.ok(["indexing", "ready"].includes(first.semantic.state));
	assert.equal(first.hits[0].path, "docs/limits.md"); // by words, whatever is embedded so far
	await docs.settled();
	assert.equal(docs.status().state, "ready");
	await docs.close();

	let clock = 0;
	const broken = fakeModel({ fail: true });
	const failing = createDocSearch(root, { embeddings: { ...CONFIG, model: "absent" }, fetch: broken.fetch, env, now: () => clock });
	const found = await failing.search("budget", { wait: true });
	assert.equal(found.semantic.state, "error");
	assert.match(found.semantic.error, /embed\.test\/v1\/embeddings: HTTP 503 model not loaded/);
	assert.equal(found.hits[0].path, "docs/limits.md");
	assert.match(formatHits(found, "budget"), /Search by meaning failed \(absent\): .*HTTP 503/);
	// The server is left alone for a while, then tried again.
	const calls = broken.calls.length;
	await failing.search("budget", { wait: true });
	assert.equal(broken.calls.length, calls);
	clock += 60_000;
	broken.fail = false;
	assert.equal((await failing.search("spend", { wait: true })).semantic.state, "ready");
	await failing.close();
});

test("a first search whose documents finish embedding while its query is out answers with their meaning, not an empty ready", async () => {
	const root = await repo();
	const env = { SHIFTWORK_CACHE_DIR: await mkdtemp(join(tmpdir(), "sw-cache-")) };
	const model = fakeModel();
	const query = "how expensive, what can it spend";
	let docs;
	// The query's vector comes back only once every document has its own.
	const fetch = async (url, init) => {
		if (JSON.parse(init.body).input.includes(query)) await docs.settled();
		return model.fetch(url, init);
	};
	docs = createDocSearch(root, { embeddings: CONFIG, fetch, env });

	const found = await docs.search(query);

	assert.deepEqual(found.semantic, { state: "ready", model: "test-embed", done: 5, total: 5 });
	assert.deepEqual([found.hits[0]?.path, found.hits[0]?.by], ["docs/limits.md", "meaning"], "ready means the meaning was searched");
	await docs.close();
});

test("a search by words gives as many places as were asked for, past fifty", async () => {
	const files = Object.fromEntries(Array.from({ length: 62 }, (_, i) => [`notes/n${String(i).padStart(2, "0")}.md`, `# Note ${i}\n\nThe zebra crossing number ${i}.\n`]));
	const root = await repo(files);
	const docs = createDocSearch(root);

	assert.equal((await docs.search("zebra", { limit: 62 })).hits.length, 62);
	assert.equal((await docs.search("zebra", { limit: 62, under: "notes" })).hits.length, 62);
	assert.equal((await docs.search("zebra", { limit: 100 })).hits.length, 62, "no more than there are");
	assert.equal((await docs.search("zebra")).hits.length, 12, "the default is unchanged");
	await docs.close();

	const lines = [];
	await annotate(["--search", "zebra", "--limit", "62", "--json", "--dir", root], { out: (text) => lines.push(text), err: () => {}, embeddings: null });
	assert.equal(JSON.parse(lines[0]).hits.length, 62);
});

test("embeddingsConfig reads the config's block and the environment over it", () => {
	assert.equal(embeddingsConfig(undefined, {}), null);
	assert.equal(embeddingsConfig(false, { SHIFTWORK_EMBEDDINGS_URL: "http://x/v1", SHIFTWORK_EMBEDDINGS_MODEL: "m" }), null);
	assert.deepEqual(embeddingsConfig({ url: "http://localhost:11434/v1/", model: "bge-m3" }, {}), {
		url: "http://localhost:11434/v1",
		model: "bge-m3",
		key: null,
		queryPrefix: "",
		documentPrefix: "",
	});
	// The key is named, never written; a full endpoint address is taken too.
	const withKey = embeddingsConfig({ url: "https://api.example/v1/embeddings", model: "small", keyEnv: "EXAMPLE_KEY", queryPrefix: "query: ", documentPrefix: "passage: " }, { EXAMPLE_KEY: " secret " });
	assert.deepEqual(withKey, { url: "https://api.example/v1", model: "small", key: "secret", queryPrefix: "query: ", documentPrefix: "passage: " });
	const env = { SHIFTWORK_EMBEDDINGS_URL: "http://127.0.0.1:1234/v1", SHIFTWORK_EMBEDDINGS_MODEL: "nomic", SHIFTWORK_EMBEDDINGS_KEY: "k" };
	assert.deepEqual(embeddingsConfig(undefined, env), { url: "http://127.0.0.1:1234/v1", model: "nomic", key: "k", queryPrefix: "", documentPrefix: "" });
	assert.equal(embeddingsConfig({ url: "http://a/v1", model: "config" }, env).model, "nomic");
	assert.equal(embeddingsConfig({ url: "http://a/v1", model: "m" }, { SHIFTWORK_EMBEDDINGS_URL: "off" }), null);
	assert.throws(() => embeddingsConfig({ model: "m" }, {}), /embeddings\.url: missing/);
	assert.throws(() => embeddingsConfig({ url: "http://a/v1" }, {}), /embeddings\.model: missing/);
	assert.throws(() => embeddingsConfig({ url: "localhost:11434", model: "m" }, {}), /embeddings\.url: must start with http/);
	assert.throws(() => embeddingsConfig("bge-m3", {}), /embeddings: must be an object/);
	assert.throws(() => embeddingsConfig({ url: "http://a/v1", model: "m", keyEnv: 5 }, {}), /embeddings\.keyEnv: must be a string/);
});

test("loadEmbeddingsConfig reads .shiftwork/shiftwork.json, and no config means no model", async () => {
	const root = await repo();
	assert.equal(await loadEmbeddingsConfig(root, {}), null);
	await mkdir(join(root, ".shiftwork"));
	await writeFile(join(root, ".shiftwork/shiftwork.json"), JSON.stringify({ model: "x/y", embeddings: { url: "http://localhost:11434/v1", model: "bge-m3" } }));
	assert.equal((await loadEmbeddingsConfig(root, {})).model, "bge-m3");
	await writeFile(join(root, ".shiftwork/shiftwork.json"), JSON.stringify({ embeddings: { url: "http://localhost:11434/v1" } }));
	await assert.rejects(loadEmbeddingsConfig(root, {}), /embeddings\.model: missing/);
});

test("embed sends batches with the key, orders the answer and scales each vector to length one", async () => {
	const model = fakeModel();
	const texts = Array.from({ length: 20 }, (_, i) => (i === 0 ? "the budget and the price" : `text ${i}`));
	const vectors = await embed(texts, { ...CONFIG, key: "secret" }, { fetch: model.fetch, prefix: "passage: " });
	assert.equal(vectors.length, 20);
	assert.deepEqual(model.calls.map((call) => call.input.length), [16, 4]);
	assert.equal(model.calls[0].headers.authorization, "Bearer secret");
	assert.equal(model.calls[0].input[0], "passage: the budget and the price");
	assert.ok(Math.abs(Math.hypot(...vectors[0]) - 1) < 1e-6);
	assert.ok(vectors[0][0] > 0.99 && vectors[1][0] === 0); // the first text is the one about money
	assert.equal(vectors[0].constructor, Float32Array);

	await assert.rejects(embed(["a"], CONFIG, { fetch: async () => Response.json({ data: [] }) }), /answered 0 vectors for 1 texts/);
	await assert.rejects(embed(["a"], CONFIG, { fetch: async () => Response.json({ data: [{ index: 0, embedding: [] }] }) }), /empty vector/);
	const refused = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
	await assert.rejects(embed(["a"], CONFIG, { fetch: async () => Promise.reject(refused) }), /http:\/\/embed\.test\/v1 is not reachable: ECONNREFUSED/);
});

test("the vectors' file is per repo and model, and only its own model reads it back", async () => {
	const dir = await mkdtemp(join(tmpdir(), "sw-cache-"));
	const env = { SHIFTWORK_CACHE_DIR: dir };
	const file = vectorsFile("/repo/a", CONFIG, { env });
	assert.ok(file.startsWith(join(dir, "search")) && file.endsWith(".json"));
	assert.notEqual(file, vectorsFile("/repo/b", CONFIG, { env }));
	assert.notEqual(file, vectorsFile("/repo/a", { ...CONFIG, model: "other" }, { env }));
	assert.match(vectorsFile("/repo/a", CONFIG, { env: { XDG_CACHE_HOME: "/xdg" }, platform: "linux" }), /^\/xdg\/shiftwork\/search\//);
	assert.match(vectorsFile("/repo/a", CONFIG, { env: {}, platform: "darwin" }), /Library\/Caches\/shiftwork\/search\//);
	assert.match(vectorsFile("/repo/a", CONFIG, { env: {}, platform: "linux" }), /\.cache\/shiftwork\/search\//);

	const vectors = new Map([[vectorKey("one"), Float32Array.from([0.6, 0.8])], [vectorKey("two"), Float32Array.from([1, 0])]]);
	await writeVectors(file, CONFIG, vectors);
	const kept = await readVectors(file, CONFIG);
	assert.deepEqual([...kept.keys()], [...vectors.keys()]);
	assert.deepEqual([...kept.get(vectorKey("one"))], [...Float32Array.from([0.6, 0.8])]);
	assert.equal((await readVectors(file, { ...CONFIG, model: "other" })).size, 0);
	assert.equal((await readVectors(join(dir, "none.json"), CONFIG)).size, 0);
	await writeFile(file, "{ not json");
	assert.equal((await readVectors(file, CONFIG)).size, 0);
	assert.equal(vectorKey("one"), vectorKey("one"));
	assert.notEqual(vectorKey("one"), vectorKey("two"));
});

test("the server's search answers with the text as typed and with the best places", async () => {
	const root = await repo();
	const model = fakeModel();
	const server = await startAnnotateServer({ root, embeddings: null });
	try {
		const found = await (await fetch(`${server.url}/api/search?q=${encodeURIComponent("provder limit")}`)).json();
		assert.deepEqual(found.results, []); // nowhere as typed
		assert.equal(found.corrected, "provider limit");
		assert.deepEqual([found.hits[0].path, found.hits[0].line], ["docs/limits.md", 9]);
		assert.deepEqual(found.semantic, { state: "off" });
		const exact = await (await fetch(`${server.url}/api/search?q=budget`)).json();
		assert.deepEqual(exact.results.map((r) => `${r.path}:${r.line}`), ["docs/limits.md:3", "docs/limits.md:5"]);
		assert.equal(exact.hits[0].path, "docs/limits.md");
		assert.equal(server.docUrl("docs/limits.md", { line: 9 }), `${server.url}/#/docs/limits.md?L=9`);
		assert.equal(server.docUrl("docs/limits.md"), `${server.url}/#/docs/limits.md`);
	} finally {
		await server.close();
	}
	// A search the caller keeps is the one the server asks, and the server leaves it open.
	const docs = createDocSearch(root, { embeddings: CONFIG, fetch: model.fetch, env: { SHIFTWORK_CACHE_DIR: await mkdtemp(join(tmpdir(), "sw-cache-")) } });
	await docs.search("x", { wait: true });
	const shared = await startAnnotateServer({ root, search: docs });
	const found = await (await fetch(`${shared.url}/api/search?q=${encodeURIComponent("what can it spend")}`)).json();
	assert.equal(found.semantic.state, "ready");
	assert.equal(found.hits[0].by, "meaning");
	await shared.close();
	assert.equal((await docs.search("budget")).hits[0].path, "docs/limits.md");
	await docs.close();
});

test("annotate --search prints the places, as text or JSON, for the repo or one directory", async () => {
	const root = await repo();
	const lines = [];
	const run = (...argv) => {
		lines.length = 0;
		return annotate([...argv, "--dir", root], { out: (text) => lines.push(text), err: () => {}, embeddings: null });
	};
	assert.equal(await run("--search", "cooldwn"), 0);
	assert.equal(lines.join("\n"), ["Read as: cooldowns", "docs/limits.md:7  Limits › Cooldowns", "    Cooldowns A provider limit cools the provider for a while."].join("\n"));
	await run("--search", "the", ".scratch");
	assert.match(lines[0], /^\.scratch\/demo\/spec\.md:3  Spec: Demo\n {4}Spec: Demo The runner takes/);
	await run("--search", "zzzzzz");
	assert.deepEqual(lines, ['Nothing found for "zzzzzz".']);
	await run("--search", "budget", "--json", "--limit", "1");
	const json = JSON.parse(lines[0]);
	assert.deepEqual([json.hits.length, json.hits[0].path, json.semantic.state], [1, "docs/limits.md", "off"]);
	await assert.rejects(run("--search", "budget", "--limit", "0"), /--limit must be a positive integer/);
	await assert.rejects(run("--search", " "), /--search needs a query/);

	// With a model: the first search says it is embedding, and the meaning is used.
	const model = fakeModel();
	const said = [];
	const env = { SHIFTWORK_CACHE_DIR: await mkdtemp(join(tmpdir(), "sw-cache-")) };
	await annotate(["--search", "what can it spend", "--dir", root], { out: (text) => lines.push(text), err: (text) => said.push(text), embeddings: CONFIG, fetch: model.fetch, env });
	assert.match(said.join("\n"), /embedding the documents with test-embed \(\d of 5 chunks so far/);
	assert.match(lines.at(-1), /^docs\/limits\.md:3 {2}Limits › Budgets {2}\(by meaning\)/);
});

test("shiftwork annotate --search runs from the bin, and a broken embeddings block is an error", async () => {
	const root = await repo();
	const env = { ...process.env, SHIFTWORK_EMBEDDINGS_URL: "", SHIFTWORK_EMBEDDINGS_MODEL: "" };
	const { stdout } = await promisify(execFile)(process.execPath, [bin, "annotate", "--search", "pasword", "--dir", root], { env });
	assert.match(stdout, /^Read as: password\ndocs\/login\.md:3 {2}Signing in\n/);
	await mkdir(join(root, ".shiftwork"));
	await writeFile(join(root, ".shiftwork/shiftwork.json"), JSON.stringify({ embeddings: { model: "bge-m3" } }));
	await assert.rejects(promisify(execFile)(process.execPath, [bin, "annotate", "--search", "x", "--dir", root], { env }), /embeddings\.url: missing/);
	assert.match(await readFile(join(root, "docs/login.md"), "utf8"), /password/);
});
