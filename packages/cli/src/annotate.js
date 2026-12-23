import { stat } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { collectAnnotations, listMarkdown, readAnnotations } from "./annotate-docs.js";
import { openBrowser, startAnnotateServer } from "./annotate-server.js";
import { ANNOTATION_TYPES, formatForAgent } from "./annotations.js";

const HELP = `shiftwork annotate — read a markdown file in the browser and mark it up for an agent

Usage:
  shiftwork annotate [<file.md> | <dir>] [--no-open] [--port <n>] [--dir <path>]
                                Serve the repo's markdown files to a page on 127.0.0.1 and open
                                it on the file (a directory opens its spec.md, else its first
                                markdown file). Select text to annotate it. Runs until Done is
                                pressed in the page, or Ctrl-C here, then prints the annotations
  shiftwork annotate --list [<file.md> | <dir>] [--dir <path>]
                                Print the annotations already in the files and exit

Annotation types: ${ANNOTATION_TYPES.join(", ")}. They are saved in the document itself, in a block
at its end between <!-- shiftwork:annotations --> markers (in a ticket, under ## Comments), each
with its lines and the quoted text; an agent acts on an annotation and deletes its item.

Options:
  --no-open     Do not open a browser; the address is printed either way
  --port <n>    Listen on this port (default: a free one)
  --dir <path>  Repo root (default: current directory)

The page: c comment · q question · d delete · v verify · u unclear · r replace · f find the
selection in this file and the others · / search · esc close.`;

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
 * `out` / `err` the two streams' writers, `onReady(server)` runs once the server listens.
 */
export async function annotate(argv, options = {}) {
	const { positionals, values } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			list: { type: "boolean" },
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
	if (positionals.length > 1) throw new Error("usage: shiftwork annotate [<file.md> | <dir>] [--list] [--no-open] [--port <n>] [--dir <path>]");
	const port = values.port === undefined ? 0 : Number(values.port);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be a port number, got "${values.port}"`);
	const { root, start, under } = await resolveTarget({ dir: values.dir, target: positionals[0] });

	if (values.list) {
		out(formatForAgent(await collectAnnotations(root, under)) || "No annotations.");
		return 0;
	}

	const touched = new Set(start ? [start] : []);
	let finish;
	const done = new Promise((resolveDone) => {
		finish = resolveDone;
	});
	const server = await startAnnotateServer({ root, port, onDone: finish, onSave: (path) => touched.add(path) });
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

	const documents = [];
	for (const path of [...touched].sort()) {
		documents.push({ path, annotations: await readAnnotations(root, path).catch(() => []) });
	}
	out(formatForAgent(documents) || "No annotations.");
	return 0;
}
