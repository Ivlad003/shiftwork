import { stat } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { collectAnnotations, listMarkdown, readAnnotations } from "./annotate-docs.js";
import { createDocSearch, formatHits } from "./annotate-search.js";
import { openBrowser, startAnnotateServer } from "./annotate-server.js";
import { ANNOTATION_TYPES, formatForAgent } from "./annotations.js";
import { loadEmbeddingsConfig } from "./embeddings.js";

const HELP = `shiftwork annotate — read a markdown file in the browser and mark it up for an agent

Usage:
  shiftwork annotate [<file.md> | <dir>] [--no-open] [--port <n>] [--dir <path>]
                                Serve the repo's markdown files to a page on 127.0.0.1 and open
                                it on the file (a directory opens its spec.md, else its first
                                markdown file). Select text to annotate it. Runs until Done is
                                pressed in the page, or Ctrl-C here, then prints the annotations.
                                Done first asks about a note that is typed and not saved (Save,
                                Discard or Stay), as opening another file does; the page then
                                says how many annotations were written and can copy them
  shiftwork annotate --list [<file.md> | <dir>] [--dir <path>]
                                Print the annotations already in the files and exit
  shiftwork annotate --search "<query>" [<file.md> | <dir>] [--limit <n>] [--json] [--dir <path>]
                                Print the places in the markdown files that answer the query, the
                                best first, and exit. A mistyped word and another form of a word
                                still match; with an embedding model set, so does the same meaning
                                in other words

Annotation types: ${ANNOTATION_TYPES.join(", ")}. They are saved in the document itself, in a block
at its end between <!-- shiftwork:annotations --> markers (in a ticket, under ## Comments), each
with its lines and the quoted text; an agent acts on an annotation and deletes its item.

Options:
  --no-open     Do not open a browser; the address is printed either way
  --port <n>    Listen on this port (default: a free one)
  --limit <n>   With --search: how many places to print (default 10)
  --json        With --search: print the result as JSON
  --dir <path>  Repo root (default: current directory)

Search by meaning needs an embedding model: "embeddings": { "url": "http://localhost:11434/v1",
"model": "bge-m3" } in .shiftwork/shiftwork.json (any server with OpenAI's /embeddings; "keyEnv"
names the variable holding its key), or SHIFTWORK_EMBEDDINGS_URL and SHIFTWORK_EMBEDDINGS_MODEL.
The text of the markdown files is then sent to that server. Without it the search is by words.

The page: c comment · q question · d delete · v verify · u unclear · r replace · f find the
selection in this file and the others · / search · esc close. A save that fails keeps the
annotations on the page with a Retry button. In a narrow window the Files button opens the
files and contents and the Notes button the annotations and search.`;

const posix = (path) => path.split(sep).join("/");
const inside = (root, path) => path === root || path.startsWith(root + sep);

/**
 * Where to read and what to open: the root the page serves, the file it opens on (a path from
 * the root, or undefined) and the path `--list` is limited to. A target outside the root moves
 * the root to it, unless `--dir` fixed the root.
 */
export async function resolveTarget({ dir, target, cwd = process.cwd() }) {
	let root = resolve(cwd, dir ?? ".");
	if (!target) return { root, start: undefined, under: "" };
	const path = resolve(root, target);
	const info = await stat(path).catch(() => null);
	if (!info) throw new Error(`${target}: no such file or directory`);
	if (!inside(root, path)) {
		if (dir) throw new Error(`${target}: outside ${root}`);
		root = info.isDirectory() ? path : dirname(path);
	}
	const under = posix(relative(root, path));
	if (!info.isDirectory()) {
		if (!/\.(?:md|markdown|mdx)$/i.test(path)) throw new Error(`${target}: not a markdown file`);
		return { root, start: under, under };
	}
	const files = (await listMarkdown(root)).filter((file) => !under || file.startsWith(`${under}/`));
	const spec = under ? `${under}/spec.md` : "spec.md";
	return { root, start: files.includes(spec) ? spec : files[0], under };
}

/**
 * The `shiftwork annotate` command. `options` (tests): `open` replaces the browser opener,
 * `out` / `err` the two streams' writers, `onReady(server)` runs once the server listens,
 * `embeddings` replaces the config's embedding model (null: none), `fetch` the call to it and
 * `env` the environment (where the vectors are kept).
 */
export async function annotate(argv, options = {}) {
	const { positionals, values } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			list: { type: "boolean" },
			search: { type: "string" },
			limit: { type: "string" },
			json: { type: "boolean" },
			"no-open": { type: "boolean" },
			port: { type: "string" },
			dir: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	const out = options.out ?? ((text) => console.log(text));
	const err = options.err ?? ((text) => console.error(text));
	if (values.help) {
		out(HELP);
		return 0;
	}
	if (positionals.length > 1) throw new Error('usage: shiftwork annotate [<file.md> | <dir>] [--list | --search "<query>"] [--no-open] [--port <n>] [--dir <path>]');
	const port = values.port === undefined ? 0 : Number(values.port);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be a port number, got "${values.port}"`);
	const { root, start, under } = await resolveTarget({ dir: values.dir, target: positionals[0] });

	if (values.list) {
		out(formatForAgent(await collectAnnotations(root, under)) || "No annotations.");
		return 0;
	}
	const embeddings = options.embeddings === undefined ? await loadEmbeddingsConfig(root, options.env) : options.embeddings;

	if (values.search !== undefined) {
		const limit = values.limit === undefined ? 10 : Number(values.limit);
		if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive integer, got "${values.limit}"`);
		if (!values.search.trim()) throw new Error("--search needs a query");
		const docs = createDocSearch(root, { embeddings, fetch: options.fetch, env: options.env });
		try {
			let found = await docs.search(values.search, { limit, under });
			if (found.semantic.state === "indexing") {
				err(`shiftwork annotate: embedding the documents with ${found.semantic.model} (${found.semantic.done} of ${found.semantic.total} chunks so far; kept for the next search)…`);
				found = await docs.search(values.search, { limit, under, wait: true });
			}
			out(values.json ? JSON.stringify(found, null, 2) : formatHits(found, values.search));
		} finally {
			await docs.close();
		}
		return 0;
	}

	const touched = new Set(start ? [start] : []);
	let finish;
	const done = new Promise((resolveDone) => {
		finish = resolveDone;
	});
	/** What the command prints at its end: the annotations of the file it opened on and of every file saved to. */
	const printed = async () => {
		const documents = [];
		for (const path of [...touched].sort()) documents.push({ path, annotations: await readAnnotations(root, path).catch(() => []) });
		return documents;
	};
	const server = await startAnnotateServer({ root, port, onDone: finish, printed, onSave: (path) => touched.add(path), embeddings });
	const url = server.docUrl(start);
	err(`shiftwork annotate: ${url}`);
	err("Select text in the page to annotate it. Press Done there, or Ctrl-C here, to finish.");
	if (!values["no-open"]) (options.open ?? openBrowser)(url);
	const signals = ["SIGINT", "SIGTERM"];
	for (const signal of signals) process.once(signal, finish);
	try {
		await options.onReady?.(server);
		await done;
	} finally {
		for (const signal of signals) process.off(signal, finish);
		await server.close();
	}

	out(formatForAgent(await printed()) || "No annotations.");
	return 0;
}
