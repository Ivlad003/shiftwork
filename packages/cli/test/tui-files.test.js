import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { collectDashboardState, renderDashboard } from "../src/dashboard.js";
import { createTuiControls, fileRows, matchFiles, openAnnotatePage, reduceKey, reduceMouse } from "../src/tui-controls.js";
import { readerItems } from "../src/tui-reader.js";

// The repo's markdown files as `listMarkdown` orders them: a directory's files, then its directories.
const FILES = ["AGENTS.md", "README.md", ".scratch/demo/spec.md", ".scratch/demo/issues/01-build.md", ".scratch/demo/issues/02-ship.md", "docs/guide.md", "docs/guide.uk.md", "docs/adr/0001-tickets.md"];
const dashboard = { run: null, tickets: [], files: FILES };
const idle = { tab: "files", run: null, features: [], featureFilter: null, notice: null, dryRun: null };
const press = (state, keys, d = dashboard) => [].concat(keys).reduce((s, key) => reduceKey(s, key, d).state, state);
const labels = (rows) => rows.map((row) => `${"  ".repeat(row.depth)}${row.kind === "dir" ? `${row.open ? "▾" : "▸"} ${row.name}/ ${row.count}` : row.name}`);

test("fileRows: the tree starts with its directories closed, each counting its files", () => {
	assert.deepEqual(labels(fileRows(dashboard, {})), ["AGENTS.md", "README.md", "▸ .scratch/ 3", "▸ docs/ 3"]);
	assert.deepEqual(labels(fileRows(dashboard, { openDirs: ["docs", ".scratch", ".scratch/demo"] })), [
		"AGENTS.md",
		"README.md",
		"▾ .scratch/ 3",
		"  ▾ demo/ 3",
		"    spec.md",
		"    ▸ issues/ 2",
		"▾ docs/ 3",
		"  guide.md",
		"  guide.uk.md",
		"  ▸ adr/ 1",
	]);
	// A directory open under a closed one stays out of sight.
	assert.deepEqual(labels(fileRows(dashboard, { openDirs: [".scratch/demo"] })), ["AGENTS.md", "README.md", "▸ .scratch/ 3", "▸ docs/ 3"]);
	const file = fileRows(dashboard, { openDirs: ["docs"] }).find((row) => row.name === "guide.md");
	assert.deepEqual(file, { kind: "file", path: "docs/guide.md", name: "guide.md", depth: 1 });
	assert.deepEqual(fileRows({ files: null }, {}), []);
});

test("fileRows: a name filter lists the matching files flat; a content search lists its places", () => {
	const filtered = fileRows(dashboard, { search: { scope: "files", query: "guide" } });
	assert.deepEqual(filtered, [
		{ kind: "file", path: "docs/guide.md", name: "docs/guide.md", depth: 0 },
		{ kind: "file", path: "docs/guide.uk.md", name: "docs/guide.uk.md", depth: 0 },
	]);
	// Another tab's search does not filter the files.
	assert.equal(fileRows(dashboard, { search: { scope: "global", query: "guide" } }).length, 4);
	const hit = { path: "docs/guide.md", line: 12, end: 14, heading: "Guide › Budgets", before: "a ", match: "budget", after: " of turns", by: "text" };
	assert.deepEqual(fileRows(dashboard, { docSearch: { query: "budget", hits: [hit] }, search: { scope: "files", query: "guide" } }), [{ kind: "hit", ...hit }]);
	assert.deepEqual(fileRows(dashboard, { docSearch: { query: "budget", pending: true } }).length, 4); // still searching: the tree
});

test("matchFiles: every word must be in the path — as typed, mistyped, or as letters of the name in order", () => {
	assert.deepEqual(matchFiles(FILES, "guide"), ["docs/guide.md", "docs/guide.uk.md"]);
	assert.deepEqual(matchFiles(FILES, "giude"), ["docs/guide.md", "docs/guide.uk.md"]); // mistyped
	assert.deepEqual(matchFiles(FILES, "GUIDE uk"), ["docs/guide.uk.md"]);
	assert.deepEqual(matchFiles(FILES, "issues ship"), [".scratch/demo/issues/02-ship.md"]);
	assert.deepEqual(matchFiles(FILES, "gdmd"), ["docs/guide.md", "docs/guide.uk.md"]); // letters in order
	// The file's own name before a directory's; then the shorter path.
	assert.deepEqual(matchFiles(["demo/notes.md", "docs/demo.md", "x/demos/a.md"], "demo"), ["docs/demo.md", "x/demos/a.md", "demo/notes.md"]);
	assert.deepEqual(matchFiles(FILES, "zzz"), []);
	assert.deepEqual(matchFiles(FILES, "  "), FILES);
});

test("reducer: 7 opens Files; ←→ and enter fold a directory, ← on a file closes its directory", () => {
	assert.equal(press({ ...idle, tab: "queue" }, "7").tab, "files");
	let state = press(idle, ["down", "down"]); // on .scratch/
	assert.equal(state.cursor.files, 2);
	state = press(state, "right");
	assert.deepEqual(state.openDirs, [".scratch"]);
	assert.deepEqual(labels(fileRows(dashboard, state)).slice(2, 4), ["▾ .scratch/ 3", "  ▸ demo/ 3"]);
	state = press(state, ["down", "enter", "down"]); // open demo/, then onto spec.md
	assert.deepEqual(state.openDirs, [".scratch", ".scratch/demo"]);
	assert.equal(fileRows(dashboard, state)[state.cursor.files].path, ".scratch/demo/spec.md");
	state = press(state, "left"); // from the file: its directory closes, the cursor on it
	assert.deepEqual(state.openDirs, [".scratch"]);
	assert.equal(fileRows(dashboard, state)[state.cursor.files].path, ".scratch/demo");
	state = press(state, "left"); // a closed directory: its parent closes
	assert.deepEqual(state.openDirs, []);
	assert.equal(state.cursor.files, 2);
	state = press(state, ["enter", "enter"]); // enter toggles
	assert.deepEqual(state.openDirs, []);
	assert.deepEqual(press(idle, "left").openDirs, []); // a file at the root has no directory to close
	assert.deepEqual(press(idle, "right").openDirs, []);
});

test("reducer: enter and a open the file under the cursor in the reader, o in the annotate page; a directory is not a document", () => {
	for (const key of ["enter", "a"]) {
		const { state, effects } = reduceKey({ ...idle, cursor: { files: 1 } }, key, dashboard);
		assert.deepEqual(effects, [{ type: "read", path: "README.md", line: undefined }]);
		assert.equal(state.notice, "opening README.md…");
	}
	const browser = reduceKey({ ...idle, cursor: { files: 1 } }, "o", dashboard);
	assert.deepEqual(browser.effects, [{ type: "annotate", path: "README.md", line: undefined }]);
	assert.equal(browser.state.notice, "opening README.md in the browser…");
	assert.match(reduceKey({ ...idle, cursor: { files: 2 } }, "o", dashboard).state.notice, /\.scratch\/ is a directory/);
	const onDir = reduceKey({ ...idle, cursor: { files: 2 } }, "a", dashboard);
	assert.deepEqual(onDir.effects, []);
	assert.match(onDir.state.notice, /\.scratch\/ is a directory/);
	const empty = reduceKey(idle, "enter", { files: [] });
	assert.deepEqual(empty.effects, []);
	assert.match(empty.state.notice, /no file under the cursor/);
	// A place a search found opens at its line.
	const hit = { path: "docs/guide.md", line: 12, end: 14, heading: "Guide", before: "", match: "budget", after: "", by: "text" };
	const found = reduceKey({ ...idle, docSearch: { query: "budget", hits: [hit] } }, "enter", dashboard);
	assert.deepEqual(found.effects, [{ type: "read", path: "docs/guide.md", line: 12 }]);
	assert.equal(found.state.notice, "opening docs/guide.md:12…");
	assert.deepEqual(reduceKey({ ...idle, docSearch: { query: "budget", hits: [hit] } }, "o", dashboard).effects, [{ type: "annotate", path: "docs/guide.md", line: 12 }]);
	// The other tabs say where a document can be picked.
	assert.match(reduceKey({ ...idle, tab: "log" }, "a", dashboard).state.notice, /or a file on the Files tab/);
});

test("reducer: / filters the files by name as it is typed, the cursor back on the first", () => {
	let state = press({ ...idle, cursor: { files: 3 } }, "/");
	assert.deepEqual(state.search, { query: "", scope: "files", feature: null, editing: true, match: 0 });
	state = press(state, [..."giude"]);
	assert.equal(state.search.query, "giude");
	assert.equal(state.cursor.files, 0);
	assert.deepEqual(fileRows(dashboard, state).map((row) => row.path), ["docs/guide.md", "docs/guide.uk.md"]);
	state = press(state, "down");
	assert.equal(state.cursor.files, 1); // the arrows still move while typing
	state = press(state, "backspace");
	assert.deepEqual([state.search.query, state.cursor.files], ["giud", 0]);
	const kept = reduceKey(press(state, "down"), "enter", dashboard); // keeps the filter, opens nothing
	assert.deepEqual(kept.effects, []);
	assert.equal(kept.state.search.editing, false);
	assert.deepEqual(reduceKey(kept.state, "enter", dashboard).effects, [{ type: "read", path: "docs/guide.uk.md", line: undefined }]);
	// ← → have no directories to fold in a filtered list.
	assert.deepEqual(press(kept.state, "right").openDirs, []);
	const cleared = press(kept.state, "esc");
	assert.equal(cleared.search, null);
	assert.equal(fileRows(dashboard, cleared).length, 4);
});

test("reducer: tab in the prompt searches the content instead, on enter; esc clears the search and its places", () => {
	let state = press(idle, ["/", ..."budjet", "tab"]);
	assert.equal(state.search.scope, "content");
	assert.equal(fileRows(dashboard, state).length, 4); // the content scope does not filter names
	const { state: searching, effects } = reduceKey(state, "enter", dashboard);
	assert.deepEqual(effects, [{ type: "search-docs", query: "budjet" }]);
	assert.deepEqual(searching.docSearch, { query: "budjet", pending: true });
	assert.equal(searching.search.editing, false);
	// An empty query searches nothing.
	assert.deepEqual(reduceKey(press(idle, ["/", "tab"]), "enter", dashboard).effects, []);
	// / again reopens the content prompt with the query; tab goes back to the names and drops the places.
	const hit = { path: "docs/guide.md", line: 12, end: 14, heading: "", before: "", match: "budget", after: "", by: "text" };
	const answered = { ...searching, docSearch: { query: "budjet", hits: [hit] } };
	state = press(answered, "/");
	assert.deepEqual([state.search.scope, state.search.query, state.search.editing], ["content", "budjet", true]);
	assert.equal(fileRows(dashboard, state)[0].kind, "hit");
	state = press(state, "tab");
	assert.deepEqual([state.search.scope, state.docSearch], ["files", null]);
	for (const from of [answered, press(answered, "/")]) {
		const cleared = press(from, "esc");
		assert.deepEqual([cleared.search, cleared.docSearch], [null, null]);
	}
});

test("reducer: the Files cursor stays where it was while another tab's frame has no files", () => {
	const away = { run: null, tickets: [], files: null };
	const state = press({ ...idle, cursor: { files: 3 } }, "1", away);
	assert.equal(state.tab, "queue");
	assert.equal(state.cursor.files, 3);
	assert.equal(press(state, "7", dashboard).cursor.files, 3);
	assert.equal(press({ ...idle, cursor: { files: 99 } }, "down").cursor.files, 3); // clamped once the files are there
});

test("mouse: a click moves the Files cursor, a second click on the row opens it", () => {
	const moved = reduceMouse(idle, { type: "click", row: 1 }, dashboard);
	assert.equal(moved.state.cursor.files, 1);
	assert.deepEqual(moved.effects, []);
	assert.deepEqual(reduceMouse(moved.state, { type: "click", row: 1 }, dashboard).effects, [{ type: "read", path: "README.md", line: undefined }]);
	assert.equal(reduceMouse(idle, { type: "wheel", delta: 2 }, dashboard).state.cursor.files, 2);
});

test("controls: a content search fills the tab with its places, and enter opens one at its line", async () => {
	const opened = [];
	const asked = [];
	const hits = [
		{ path: "docs/guide.md", line: 12, end: 14, heading: "Guide › Budgets", before: "a ", match: "budget", after: " of turns", by: "both", score: 1 },
		{ path: "README.md", line: 3, end: 3, heading: "", before: "", match: "", after: "What it costs", by: "meaning", score: 0.5 },
	];
	const controls = createTuiControls({
		root: "/repo",
		searchDocs: async (root, effect) => {
			asked.push([root, effect.query]);
			return { hits, corrected: "budget", semantic: { state: "ready", model: "bge-m3", done: 9, total: 9 } };
		},
		read: async (_root, effect) => {
			opened.push(effect);
			return { path: effect.path, lines: ["# Readme", "", "What it costs", ""], annotations: [], version: "v0", claimedBy: null };
		},
	});
	controls.setDashboard(dashboard);
	for (const key of ["7", "down", "down", "/", "tab", ..."budjet", "enter"]) await controls.handleKey(key);
	assert.deepEqual(asked, [["/repo", "budjet"]]);
	assert.deepEqual(controls.view.docSearch, { query: "budjet", hits, corrected: "budget", semantic: { state: "ready", model: "bge-m3", done: 9, total: 9 } });
	assert.equal(controls.view.cursor.files, 0); // on the best place
	await controls.handleKey("down");
	await controls.handleKey("enter");
	assert.deepEqual(opened, [{ type: "read", path: "README.md", line: 3 }]);
	// The reader takes the tab's place, its cursor on the place's line.
	assert.equal(controls.view.reader.path, "README.md");
	assert.deepEqual(readerItems(controls.view.reader)[controls.view.reader.at], { kind: "line", line: 3 });
	assert.equal(controls.view.notice, null);
	await controls.handleKey("esc"); // back to the places, which stay for the next one
	assert.equal(controls.view.reader, null);
	assert.equal(controls.view.docSearch.hits.length, 2);
	await controls.handleKey("esc");
	assert.equal(controls.view.docSearch, null);
	assert.deepEqual(controls.view.openDirs, []);
});

test("controls: a failed content search says why, and an answer to a search already cleared is dropped", async () => {
	let answer;
	const controls = createTuiControls({
		root: "/repo",
		searchDocs: () =>
			new Promise((resolve, reject) => {
				answer = { resolve, reject };
			}),
	});
	controls.setDashboard(dashboard);
	for (const key of ["7", "/", "tab", ..."budget"]) await controls.handleKey(key);
	const failing = controls.handleKey("enter");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(controls.view.docSearch, { query: "budget", pending: true });
	answer.reject(new Error("embeddings.url: missing"));
	await failing;
	assert.equal(controls.view.docSearch, null);
	assert.equal(controls.view.notice, "search-docs failed: embeddings.url: missing");

	await controls.handleKey("/");
	const late = controls.handleKey("enter");
	await new Promise((resolve) => setImmediate(resolve));
	// The reader moves on (the view is theirs while the search runs): the late answer is not shown.
	controls.view.docSearch = null;
	answer.resolve({ hits: [{ path: "README.md", line: 1 }], corrected: null, semantic: { state: "off" } });
	await late;
	assert.equal(controls.view.docSearch, null);
});

test("dashboard: the Files tab shows the tree, the filter and a search's places", () => {
	const base = { now: new Date("2026-10-01T12:00:00"), tickets: [], run: null, cooldowns: [], log: null, files: FILES, tab: "files" };
	const frame = (state) => renderDashboard({ ...base, ...state }, { width: 140, height: 14 });
	let lines = frame({ cursor: { files: 2 }, openDirs: ["docs"] });
	assert.match(lines[0], /6 GitHub {2}\[7 Files\]$/);
	assert.deepEqual(lines.slice(2, 10), [
		"Files: 8 markdown files",
		"    AGENTS.md",
		"    README.md",
		"> ▸ .scratch/ 3",
		"  ▾ docs/ 3",
		"      guide.md",
		"      guide.uk.md",
		"    ▸ adr/ 1",
	]);
	assert.equal(lines.at(-2), "↑↓ move · ←→ fold · enter read, annotate · o browser · / filter, tab: content");

	lines = frame({ search: { scope: "files", query: "guide", editing: true } });
	assert.equal(lines[1], "/ guide · file names");
	assert.deepEqual(lines.slice(3, 6), ['Files: 2 of 8 match "guide"', ">   docs/guide.md", "    docs/guide.uk.md"]);
	assert.match(lines.at(-2), /^letters filter the file names · .* tab search the content/);
	lines = frame({ search: { scope: "content", query: "budjet", editing: true } });
	assert.equal(lines[1], "/ budjet · content");
	assert.match(lines.at(-2), /tab filter the names · enter search/);

	const hits = [
		{ path: "docs/guide.md", line: 12, end: 14, heading: "Guide › Budgets", before: "Every shift has a ", match: "budget", after: ": turns", by: "both" },
		{ path: "README.md", line: 3, end: 3, heading: "", before: "", match: "", after: "What a shift may spend", by: "meaning" },
	];
	const found = (docSearch) => frame({ docSearch: { query: "budjet", hits, corrected: "budget", ...docSearch } }).slice(2, 5);
	assert.deepEqual(found({ semantic: { state: "off" } }), [
		'Search "budjet": 2 places · by words · read as "budget"',
		"> docs/guide.md:12 · Budgets · Every shift has a budget: turns",
		"  README.md:3 · by meaning · What a shift may spend",
	]);
	assert.match(found({ semantic: { state: "ready", model: "bge-m3", done: 9, total: 9 } })[0], /2 places · by words and meaning \(bge-m3\)/);
	assert.match(found({ semantic: { state: "indexing", model: "bge-m3", done: 3, total: 9 } })[0], /by words · meaning 3\/9 embedded, search again for more/);
	assert.match(found({ semantic: { state: "error", model: "bge-m3", done: 0, total: 9, error: "HTTP 503" } })[0], /by words · meaning failed: HTTP 503/);
	assert.deepEqual(frame({ docSearch: { query: "zzz", hits: [], corrected: null, semantic: { state: "off" } } }).slice(2, 3), ['Search "zzz": nothing found · by words']);
	assert.deepEqual(frame({ docSearch: { query: "budget", pending: true }, files: [] }).slice(2, 3), ['Search "budget": searching…']);
	assert.deepEqual(frame({ files: null }).slice(2, 3), ["Files: reading…"]);
	assert.deepEqual(frame({ files: [] }).slice(2, 3), ["Files: no markdown files here"]);
	// A long heading leaves room for the text.
	const long = [{ ...hits[0], heading: `Guide › ${"A very long heading ".repeat(4)}` }];
	assert.match(frame({ docSearch: { query: "b", hits: long, semantic: { state: "off" } } })[3], /docs\/guide\.md:12 · A very long heading A very long heading… · Every shift/);
});

test("collectDashboardState lists the markdown files only while the Files tab is open", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "sw-files-")));
	await mkdir(join(root, "docs"));
	await writeFile(join(root, "README.md"), "# Readme\n");
	await writeFile(join(root, "docs/guide.md"), "# Guide\n");
	assert.equal((await collectDashboardState(root)).files, null);
	assert.equal((await collectDashboardState(root, { view: { tab: "queue" } })).files, null);
	assert.deepEqual((await collectDashboardState(root, { view: { tab: "files" } })).files, ["README.md", "docs/guide.md"]);
});

test("openAnnotatePage opens a file at a line, and hands a new server the search the TUI keeps", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "sw-files-")));
	await writeFile(join(root, "README.md"), "# Readme\n");
	const started = [];
	const urls = [];
	const search = { search: async () => ({ hits: [] }) };
	const server = { docUrl: (path, { line } = {}) => `http://127.0.0.1:1/#/${path}${line ? `?L=${line}` : ""}` };
	const deps = { start: async (options) => (started.push(options), server), open: (url) => urls.push(url) };
	const opened = await openAnnotatePage(root, "README.md", null, { ...deps, line: 7, search });
	assert.deepEqual(started, [{ root, search }]);
	assert.deepEqual(urls, ["http://127.0.0.1:1/#/README.md?L=7"]);
	assert.equal(opened.url, urls[0]);
	await openAnnotatePage(root, "README.md", server, deps);
	assert.equal(started.length, 1);
	assert.equal(urls[1], "http://127.0.0.1:1/#/README.md");
});
