import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename } from "node:path";

import { collectAnnotations, DocError, listMarkdown, readDoc, saveAnnotations, searchMarkdown } from "./annotate-docs.js";
import { createDocSearch } from "./annotate-search.js";
import { formatForAgent } from "./annotations.js";
import { loadEmbeddingsConfig } from "./embeddings.js";

const PAGE = new URL("./annotate-page/", import.meta.url);
/** The page's own files, by the path they are served at. */
const ASSETS = {
	"/": ["index.html", "text/html; charset=utf-8"],
	"/assets/page.css": ["page.css", "text/css; charset=utf-8"],
	"/assets/page.js": ["page.js", "text/javascript; charset=utf-8"],
	"/assets/anchor.js": ["anchor.js", "text/javascript; charset=utf-8"],
};
const HEADERS = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const MAX_BODY = 4 * 1024 * 1024;

/**
 * Start the page's server for the markdown files under `root`, on this machine only.
 *
 * It listens on 127.0.0.1 and answers only requests addressed to that address (a page on
 * another site cannot reach it by a rebound name), and writes only for same-origin JSON
 * requests. `onDone` runs when the reader presses Done (without it the page has no Done button),
 * once the page has its answer: how many annotations there are, in how many documents, and their
 * text for an agent — of the documents `printed()` gives (what the command is about to print),
 * else of every file — so the page can say what was written and still hand it over after this
 * server has stopped. `onSave(path)` runs after each save. `search` is the ranked search to answer with
 * (annotate-search.js), when the caller keeps one; else the server makes its own, with the
 * embedding model the config names (`embeddings`: null for none), and closes it with itself.
 *
 * @param {{ root: string, port?: number, onDone?: () => void, printed?: () => Promise<{ path: string, annotations: object[] }[]>, onSave?: (path: string) => void, search?: ReturnType<typeof createDocSearch>, embeddings?: object | null }} options
 * @returns {Promise<{ url: string, port: number, docUrl: (path?: string, at?: { line?: number }) => string, close: () => Promise<void> }>}
 */
export async function startAnnotateServer({ root, port = 0, onDone, printed, onSave, search, embeddings } = {}) {
	let origins = new Set();
	const docs = search ?? createDocSearch(root, { embeddings: embeddings === undefined ? await loadEmbeddingsConfig(root) : embeddings });
	const server = createServer((request, response) => {
		handle(request, response).catch((error) => {
			const status = error instanceof DocError ? error.status : 500;
			send(response, status, { ...(error instanceof DocError ? error.data : {}), error: error.message });
		});
	});

	async function handle(request, response) {
		const url = new URL(request.url, "http://127.0.0.1");
		if (!origins.has(`http://${request.headers.host}`)) return send(response, 403, { error: "this server answers only its own address" });
		const write = request.method !== "GET" && request.method !== "HEAD";
		if (write) {
			if (request.headers.origin && !origins.has(request.headers.origin)) return send(response, 403, { error: "cross-origin request" });
			if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) return send(response, 415, { error: "send application/json" });
		}

		if (request.method === "GET" && ASSETS[url.pathname]) {
			const [file, type] = ASSETS[url.pathname];
			return send(response, 200, await readFile(new URL(file, PAGE)), type);
		}
		const route = `${request.method} ${url.pathname}`;
		const path = url.searchParams.get("path") ?? "";
		switch (route) {
			case "GET /api/files": {
				const counts = new Map((await collectAnnotations(root)).map((d) => [d.path, d.annotations.length]));
				const files = (await listMarkdown(root)).map((file) => ({ path: file, annotations: counts.get(file) ?? 0 }));
				return send(response, 200, { root: basename(root), files, done: Boolean(onDone) });
			}
			case "GET /api/doc":
				return send(response, 200, await readDoc(root, path));
			case "PUT /api/doc": {
				const body = await readJson(request);
				// `base`: the version of the annotations the page's list was made from (a 409 when the file has others by now).
				const doc = await saveAnnotations(root, path, body.annotations, { base: typeof body.base === "string" ? body.base : undefined });
				onSave?.(path);
				return send(response, 200, doc);
			}
			case "GET /api/search": {
				// The text as typed, wherever it stands; then the places that answer it best.
				const query = url.searchParams.get("q") ?? "";
				return send(response, 200, { ...(await searchMarkdown(root, query)), ...(await docs.search(query, { limit: 12 })) });
			}
			case "GET /api/export":
				return send(response, 200, { text: formatForAgent(await collectAnnotations(root, path)) });
			case "POST /api/done": {
				const documents = (await (printed?.() ?? collectAnnotations(root))).filter((d) => d.annotations.length);
				const annotations = documents.reduce((sum, d) => sum + d.annotations.length, 0);
				// The command ends, and this server with it, only after the page has its answer.
				return send(response, 200, { ok: true, annotations, documents: documents.length, text: formatForAgent(documents) }, undefined, () => onDone?.());
			}
			default:
				return send(response, 404, { error: `no such route: ${route}` });
		}
	}

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	const bound = server.address().port;
	origins = new Set([`http://127.0.0.1:${bound}`, `http://localhost:${bound}`]);
	const url = `http://127.0.0.1:${bound}`;
	return {
		url,
		port: bound,
		/** The page's address, opened on `path` (from the root) when given, at `line` of it. */
		docUrl: (path, { line } = {}) =>
			path ? `${url}/#/${path.split("/").map(encodeURIComponent).join("/")}${Number.isInteger(line) && line > 0 ? `?L=${line}` : ""}` : `${url}/`,
		close: async () => {
			if (!search) await docs.close();
			await new Promise((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		},
	};
}

/** Answer `body` (JSON unless it is a buffer); `after` runs once the answer has been handed to the socket. */
function send(response, status, body, type = "application/json; charset=utf-8", after) {
	if (response.headersSent) return after?.();
	const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
	response.writeHead(status, { ...HEADERS, "Content-Type": type, "Content-Length": data.length });
	response.end(data, after);
}

async function readJson(request) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > MAX_BODY) throw new DocError(413, "request body too large");
		chunks.push(chunk);
	}
	try {
		const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		if (!value || typeof value !== "object") throw new Error("not an object");
		return value;
	} catch {
		throw new DocError(400, "the request body is not a JSON object");
	}
}

/**
 * Open `url` in the reader's browser. Best effort: when there is no opener (a server, a
 * container) nothing happens, and the caller has printed the address anyway.
 */
export function openBrowser(url, { platform = process.platform, run = spawn } = {}) {
	const [command, args] =
		platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
	try {
		const child = run(command, args, { stdio: "ignore", detached: true });
		child.on?.("error", () => {});
		child.unref?.();
		return true;
	} catch {
		return false;
	}
}
