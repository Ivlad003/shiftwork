import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadTickets, openTracker } from "../src/core/index.js";

import { annotate, resolveTarget } from "../src/annotate.js";
import { collectAnnotations, listMarkdown, plainLine, readDoc, resolveDoc, saveAnnotations, searchMarkdown, searchText } from "../src/annotate-docs.js";
import { openBrowser, startAnnotateServer } from "../src/annotate-server.js";
import { BLOCK_START } from "../src/annotations.js";
import { createTuiControls, openAnnotatePage, reduceKey } from "../src/tui-controls.js";

const bin = fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));

const TICKET = "# 01: Build it\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Verify:** `npm test`\n\n- [ ] it works\n";
const SPEC = "# Spec: Demo\n\n**Status:** ready-for-agent\n\nThe *verify gate* decides\nthat a ticket is resolved.\n";

/** A repo with a spec, a ticket, a doc, and files the walk must skip. */
async function repo() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "sw-annotate-")));
	const files = {
		".scratch/demo/spec.md": SPEC,
		".scratch/demo/issues/01-build.md": TICKET,
		"docs/guide.md": "# Guide\n\nRun `shiftwork run`.\n\n- The verify gate decides.\n",
		"README.md": "# Readme\n\nSee [the guide](docs/guide.md).\n",
		"node_modules/pkg/README.md": "# Dependency\n\nverify gate\n",
		".hidden/notes.md": "# Hidden\n\nverify gate\n",
		"src/code.js": "// verify gate\n",
	};
	for (const [path, text] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true });
		await writeFile(join(root, path), text);
	}
	return root;
}

const read = (root, path) => readFile(join(root, path), "utf8");

/** A request with headers `fetch` will not set (Host, Origin). */
function raw(port, { method = "GET", path = "/", headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
			let text = "";
			res.on("data", (chunk) => {
				text += chunk;
			});
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
		});
		req.on("error", reject);
		req.end(body);
	});
}

// --- Files ---

test("listMarkdown: markdown only, a directory's files before its subdirectories, dependencies and dot-directories skipped", async () => {
	const root = await repo();
	assert.deepEqual(await listMarkdown(root), ["README.md", ".scratch/demo/spec.md", ".scratch/demo/issues/01-build.md", "docs/guide.md"]);
});

test("resolveDoc refuses what is not a markdown file under the root", async () => {
	const root = await repo();
	assert.equal(await resolveDoc(root, "docs/guide.md"), join(root, "docs", "guide.md"));
	// A file in a directory the walk skips still opens when named.
	assert.equal(await resolveDoc(root, ".hidden/notes.md"), join(root, ".hidden", "notes.md"));
	await assert.rejects(resolveDoc(root, "src/code.js"), { status: 400, message: /not a markdown file/ });
	await assert.rejects(resolveDoc(root, "docs/missing.md"), { status: 404 });
	await assert.rejects(resolveDoc(root, ""), { status: 400 });

	const outside = await realpath(await mkdtemp(join(tmpdir(), "sw-annotate-out-")));
	await writeFile(join(outside, "secret.md"), "# Secret\n");
	await assert.rejects(resolveDoc(root, join("..", outside.split("/").at(-1), "secret.md")), { status: 403 });
	await assert.rejects(resolveDoc(root, join(outside, "secret.md")), { status: 403 });
	await symlink(join(outside, "secret.md"), join(root, "docs", "link.md"));
	await assert.rejects(resolveDoc(root, "docs/link.md"), { status: 403, message: /outside/ });
});

test("saveAnnotations writes the block into the document, and readDoc gives it back with the body rendered", async () => {
	const root = await repo();
	const saved = await saveAnnotations(root, ".scratch/demo/spec.md", [{ type: "verify", lines: [5, 6], quote: "The verify gate decides that a ticket is resolved.", note: "" }]);
	assert.equal(saved.annotations.length, 1);
	assert.equal(saved.ticket, false);
	assert.equal(saved.claimedBy, null);
	const text = await read(root, ".scratch/demo/spec.md");
	assert.ok(text.startsWith(SPEC));
	assert.match(text, /\n## Annotations\n/);
	assert.match(text, /- \*\*verify\*\* · L5–6 · "The verify gate decides that a ticket is resolved\."/);

	const doc = await readDoc(root, ".scratch/demo/spec.md");
	assert.match(doc.html, /<p data-l="5" data-e="6">The <em>verify gate<\/em> decides\nthat a ticket is resolved\.<\/p>/);
	assert.doesNotMatch(doc.html, /Annotations|shiftwork:annotations/, "the block is not part of the rendered document");
	assert.deepEqual(doc.headings.map((h) => h.text), ["Spec: Demo"]);
	assert.equal(doc.hash, saved.hash);

	// Bad input changes nothing.
	await assert.rejects(saveAnnotations(root, ".scratch/demo/spec.md", [{ type: "replace", lines: [5, 5], quote: "x" }]), { status: 400, message: /a replace needs a note/ });
	assert.equal(await read(root, ".scratch/demo/spec.md"), text);

	// An empty list removes the block.
	await saveAnnotations(root, ".scratch/demo/spec.md", []);
	assert.equal(await read(root, ".scratch/demo/spec.md"), SPEC);
});

test("a ticket's annotations go under ## Comments; the tracker reads the ticket as before", async () => {
	const root = await repo();
	const doc = await saveAnnotations(root, ".scratch/demo/issues/01-build.md", [{ type: "question", lines: [8, 8], quote: "it works", note: "On which platform?" }]);
	assert.equal(doc.ticket, true);
	const text = await read(root, ".scratch/demo/issues/01-build.md");
	assert.match(text, /\n## Comments\n\n<!-- shiftwork:annotations -->\n### Annotations\n/);
	const [ticket] = await loadTickets(root);
	assert.equal(ticket.status, "ready-for-agent");
	assert.deepEqual(ticket.verify, ["npm test"]);
	assert.equal(ticket.checkboxes.length, 1);

	// What a runner appends afterwards stays when the annotations are saved again.
	await openTracker(root).appendComment(ticket, "### Shift 1 — pi m1 (low)\n- Outcome: handoff");
	await saveAnnotations(root, ".scratch/demo/issues/01-build.md", []);
	const after = await read(root, ".scratch/demo/issues/01-build.md");
	assert.match(after, /### Shift 1 — pi m1 \(low\)\n- Outcome: handoff\n$/);
	assert.doesNotMatch(after, /shiftwork:annotations/);
});

test("a ticket a live runner holds cannot be annotated", async () => {
	const root = await repo();
	const tracker = openTracker(root);
	const [ticket] = await loadTickets(root);
	const claim = await tracker.claim(ticket);
	const before = await read(root, ".scratch/demo/issues/01-build.md");
	assert.equal((await readDoc(root, ".scratch/demo/issues/01-build.md")).claimedBy, process.pid);
	await assert.rejects(saveAnnotations(root, ".scratch/demo/issues/01-build.md", [{ type: "delete", lines: [8, 8], quote: "it works" }]), {
		status: 409,
		message: /a runner \(pid \d+\) is working this ticket/,
	});
	assert.equal(await read(root, ".scratch/demo/issues/01-build.md"), before);
	await tracker.release(claim);
	assert.equal((await readDoc(root, ".scratch/demo/issues/01-build.md")).claimedBy, null);
});

test("collectAnnotations finds the annotated files, under a path when one is given", async () => {
	const root = await repo();
	await saveAnnotations(root, "docs/guide.md", [{ type: "unclear", lines: [3, 3], quote: "Run shiftwork run.", note: "" }]);
	await saveAnnotations(root, ".scratch/demo/spec.md", [{ type: "comment", lines: null, note: "Too long." }]);
	await saveAnnotations(root, ".hidden/notes.md", [{ type: "delete", lines: [3, 3], quote: "verify gate" }]);
	assert.deepEqual((await collectAnnotations(root)).map((d) => d.path), [".scratch/demo/spec.md", "docs/guide.md"]);
	assert.deepEqual((await collectAnnotations(root, "docs")).map((d) => d.path), ["docs/guide.md"]);
	assert.deepEqual((await collectAnnotations(root, ".hidden/notes.md")).map((d) => d.path), [".hidden/notes.md"]);
	assert.deepEqual(await collectAnnotations(root, "README.md"), []);
});

// --- Search ---

test("plainLine reads a markdown line as a reader sees it", () => {
	assert.equal(plainLine("## The **verify** `gate`"), "The verify gate");
	assert.equal(plainLine("- [x] see [the guide](docs/guide.md) _now_"), "see the guide now");
	assert.equal(plainLine("> | a | snake_case |"), "a snake_case");
	assert.equal(plainLine("3. \\*kept\\*"), "kept");
});

test("searchText finds selected text across markup, case and line breaks", () => {
	const hits = searchText(SPEC, "VERIFY gate decides that a ticket");
	assert.equal(hits.length, 1);
	assert.equal(hits[0].line, 5);
	assert.equal(hits[0].match, "verify gate decides that a ticket");
	assert.equal(hits[0].before, "Spec: Demo Status: ready-for-agent The ");
	assert.equal(hits[0].after, " is resolved.");
	// A snippet keeps 40 characters before the match and 60 after it.
	const [far] = searchText(`${"x".repeat(100)} needle ${"y".repeat(100)}\n`, "needle");
	assert.equal(far.before, `…${"x".repeat(39)} `);
	assert.equal(far.after, ` ${"y".repeat(59)}…`);
	assert.deepEqual(searchText(SPEC, "nowhere"), []);
	assert.deepEqual(searchText(SPEC, "  "), []);
	assert.equal(searchText("a a a a\n", "a", 2).length, 2);
});

test("searchMarkdown searches every listed file and leaves annotation blocks out", async () => {
	const root = await repo();
	await saveAnnotations(root, "README.md", [{ type: "comment", lines: null, note: "the verify gate is not explained" }]);
	const { results, truncated } = await searchMarkdown(root, "verify gate");
	assert.equal(truncated, false);
	assert.deepEqual(
		results.map((r) => [r.path, r.line]),
		[
			[".scratch/demo/spec.md", 5],
			["docs/guide.md", 5],
		],
	);
	assert.deepEqual(await searchMarkdown(root, ""), { results: [], truncated: false });
});

// --- The server ---

test("the server serves the page and the API to its own address only", async () => {
	const root = await repo();
	const saved = [];
	let done = 0;
	const server = await startAnnotateServer({ root, onSave: (path) => saved.push(path), onDone: () => done++ });
	try {
		assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
		assert.equal(server.docUrl("docs/a b.md"), `${server.url}/#/docs/a%20b.md`);
		assert.equal(server.docUrl(), `${server.url}/`);

		const page = await fetch(server.url);
		assert.equal(page.status, 200);
		assert.match(page.headers.get("content-type"), /text\/html/);
		assert.match(page.headers.get("content-security-policy"), /default-src 'none'; script-src 'self'/);
		assert.match(await page.text(), /<script type="module" src="\/assets\/page\.js">/);
		for (const asset of ["page.js", "page.css", "anchor.js"]) assert.equal((await fetch(`${server.url}/assets/${asset}`)).status, 200, asset);
		assert.equal((await fetch(`${server.url}/assets/../annotate.js`)).status, 404);

		const files = await (await fetch(`${server.url}/api/files`)).json();
		assert.equal(files.done, true, "a server with onDone tells the page to offer Done");
		assert.deepEqual(files.files.map((f) => f.path), ["README.md", ".scratch/demo/spec.md", ".scratch/demo/issues/01-build.md", "docs/guide.md"]);

		const put = (body, headers = { "Content-Type": "application/json" }) => fetch(`${server.url}/api/doc?path=docs/guide.md`, { method: "PUT", headers, body });
		const annotations = [{ type: "replace", lines: [3, 3], quote: "Run shiftwork run.", note: "Run `npx shiftwork run`." }];
		const ok = await put(JSON.stringify({ annotations }));
		assert.equal(ok.status, 200);
		assert.deepEqual((await ok.json()).annotations, annotations);
		assert.deepEqual(saved, ["docs/guide.md"]);
		assert.match(await read(root, "docs/guide.md"), /- \*\*replace\*\* · L3 · "Run shiftwork run\."\n {2}> Run `npx shiftwork run`\./);

		// A form or text post cannot write, and neither can a bad body or a bad annotation.
		assert.equal((await put(JSON.stringify({ annotations: [] }), { "Content-Type": "text/plain" })).status, 415);
		assert.equal((await put("not json")).status, 400);
		assert.equal((await put(JSON.stringify({ annotations: [{ type: "nope" }] }))).status, 400);
		assert.equal((await fetch(`${server.url}/api/doc?path=../outside.md`)).status, 404);
		assert.equal((await fetch(`${server.url}/api/doc?path=src/code.js`)).status, 400);
		assert.equal((await fetch(`${server.url}/api/nope`)).status, 404);
		assert.deepEqual(saved, ["docs/guide.md"]);

		const doc = await (await fetch(`${server.url}/api/doc?path=docs/guide.md`)).json();
		assert.equal(doc.annotations.length, 1);
		const found = await (await fetch(`${server.url}/api/search?q=${encodeURIComponent("verify gate")}`)).json();
		assert.deepEqual(found.results.map((r) => r.path), [".scratch/demo/spec.md", "docs/guide.md"]);
		const exported = await (await fetch(`${server.url}/api/export`)).json();
		assert.match(exported.text, /^1 annotation in 1 document\.[\s\S]*\n## docs\/guide\.md\n/);
		assert.equal((await (await fetch(`${server.url}/api/files`)).json()).files.find((f) => f.path === "docs/guide.md").annotations, 1);

		// Another name for this address (a rebound DNS name) and another site's page are refused.
		assert.equal((await raw(server.port, { path: "/api/files", headers: { Host: "evil.example" } })).status, 403);
		assert.equal((await raw(server.port, { path: "/api/files", headers: { Host: `localhost:${server.port}` } })).status, 200);
		const cross = await raw(server.port, {
			method: "PUT",
			path: "/api/doc?path=docs/guide.md",
			headers: { Host: `127.0.0.1:${server.port}`, Origin: "https://evil.example", "Content-Type": "application/json" },
			body: JSON.stringify({ annotations: [] }),
		});
		assert.equal(cross.status, 403);
		assert.match(await read(root, "docs/guide.md"), /- \*\*replace\*\*/);

		assert.equal(done, 0);
		assert.equal((await fetch(`${server.url}/api/done`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 200);
		assert.equal(done, 1);
	} finally {
		await server.close();
	}
	await assert.rejects(fetch(server.url), "the server is closed");
});

test("openBrowser runs the platform's opener and survives having none", () => {
	const calls = [];
	const run = (command, args) => {
		calls.push([command, ...args]);
		return { on() {}, unref() {} };
	};
	assert.equal(openBrowser("http://x/", { platform: "darwin", run }), true);
	assert.equal(openBrowser("http://x/", { platform: "linux", run }), true);
	assert.equal(openBrowser("http://x/", { platform: "win32", run }), true);
	assert.deepEqual(calls, [
		["open", "http://x/"],
		["xdg-open", "http://x/"],
		["cmd", "/c", "start", "", "http://x/"],
	]);
	const failing = () => {
		throw new Error("ENOENT");
	};
	assert.equal(openBrowser("http://x/", { platform: "linux", run: failing }), false);
});

// --- The command ---

test("resolveTarget: a file, a directory (its spec first), nothing, and a path outside the root", async () => {
	const root = await repo();
	assert.deepEqual(await resolveTarget({ dir: root }), { root, start: undefined, under: "" });
	assert.deepEqual(await resolveTarget({ dir: root, target: "docs/guide.md" }), { root, start: "docs/guide.md", under: "docs/guide.md" });
	assert.deepEqual(await resolveTarget({ dir: root, target: ".scratch/demo" }), { root, start: ".scratch/demo/spec.md", under: ".scratch/demo" });
	assert.deepEqual(await resolveTarget({ dir: root, target: "docs" }), { root, start: "docs/guide.md", under: "docs" });
	await assert.rejects(resolveTarget({ dir: root, target: "src/code.js" }), /not a markdown file/);
	await assert.rejects(resolveTarget({ dir: root, target: "nope.md" }), /no such file or directory/);
	await assert.rejects(resolveTarget({ dir: join(root, "docs"), target: "../README.md" }), /outside/);
	// Without --dir, a file elsewhere is served from its own directory.
	assert.deepEqual(await resolveTarget({ cwd: join(root, "src"), target: "../docs/guide.md" }), { root: join(root, "docs"), start: "guide.md", under: "guide.md" });
});

test("annotate serves until Done, then prints the annotations of the files it touched", async () => {
	const root = await repo();
	const out = [];
	const err = [];
	const opened = [];
	const code = await annotate([".scratch/demo/spec.md", "--dir", root], {
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		open: (url) => opened.push(url),
		onReady: async (server) => {
			const put = (path, annotations) =>
				fetch(`${server.url}/api/doc?path=${encodeURIComponent(path)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ annotations }) });
			await put(".scratch/demo/spec.md", [{ type: "verify", lines: [5, 5], quote: "The verify gate decides", note: "" }]);
			await put("docs/guide.md", [{ type: "question", lines: [3, 3], quote: "Run shiftwork run.", note: "With npx?" }]);
			await fetch(`${server.url}/api/done`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
		},
	});
	assert.equal(code, 0);
	assert.match(err[0], /^shiftwork annotate: http:\/\/127\.0\.0\.1:\d+\/#\/\.scratch\/demo\/spec\.md$/);
	assert.deepEqual(opened, [err[0].replace("shiftwork annotate: ", "")]);
	assert.equal(out.length, 1);
	assert.match(out[0], /^2 annotations in 2 documents\./);
	assert.match(out[0], /\n## \.scratch\/demo\/spec\.md\n\n- \*\*verify\*\* · L5 · "The verify gate decides"\n/);
	assert.match(out[0], /\n## docs\/guide\.md\n\n- \*\*question\*\* · L3 · "Run shiftwork run\."\n {2}> With npx\?/);
	assert.ok((await read(root, "docs/guide.md")).includes(BLOCK_START));
});

test("annotate --no-open opens no browser; Done with nothing marked says so", async () => {
	const root = await repo();
	const out = [];
	const opened = [];
	const code = await annotate(["--no-open", "--dir", root], {
		out: (text) => out.push(text),
		err: () => {},
		open: (url) => opened.push(url),
		onReady: (server) => fetch(`${server.url}/api/done`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
	});
	assert.equal(code, 0);
	assert.deepEqual(opened, []);
	assert.deepEqual(out, ["No annotations."]);
});

test("shiftwork annotate --list prints the annotations in the files and exits", async () => {
	const root = await repo();
	const exec = (args) =>
		promisify(execFile)(process.execPath, [bin, ...args]).then(
			({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
			(error) => ({ code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
		);
	assert.deepEqual(await exec(["annotate", "--list", "--dir", root]), { code: 0, stdout: "No annotations.\n", stderr: "" });
	await saveAnnotations(root, "docs/guide.md", [{ type: "delete", lines: [5, 5], quote: "The verify gate decides.", note: "" }]);
	const listed = await exec(["annotate", "--list", "docs", "--dir", root]);
	assert.equal(listed.code, 0);
	assert.match(listed.stdout, /^1 annotation in 1 document\.[\s\S]*## docs\/guide\.md\n\n- \*\*delete\*\* · L5 · "The verify gate decides\."\n$/);
	assert.equal((await exec(["annotate", "--list", ".scratch", "--dir", root])).stdout, "No annotations.\n");

	const help = await exec(["annotate", "--help"]);
	assert.match(help.stdout, /shiftwork annotate \[<file\.md> \| <dir>\]/);
	assert.match((await exec(["--help"])).stdout, /shiftwork annotate \[<file\.md> \| <dir>\]/);
	const missing = await exec(["annotate", "--list", "nope.md", "--dir", root]);
	assert.equal(missing.code, 1);
	assert.match(missing.stderr, /nope\.md: no such file or directory/);
});

// --- The TUI key ---

const frame = (root) => ({
	run: null,
	tickets: [{ feature: "demo", number: "01", title: "Build it", status: "ready-for-agent", blockedBy: [], path: join(root, ".scratch", "demo", "issues", "01-build.md") }],
	frontier: [{ feature: "demo", number: "01", blockedBy: [] }],
	claims: [],
});
const idle = { run: null, features: [], featureFilter: null, notice: null, dryRun: null };

test("reducer: a opens the ticket under the cursor, or the feature's spec on its folder row", () => {
	const d = frame("/repo");
	const folder = reduceKey(idle, "a", d);
	assert.deepEqual(folder.effects, [{ type: "annotate", path: join(".scratch", "demo", "spec.md") }]);
	assert.equal(folder.state.notice, "opening demo's spec…");

	const onTicket = reduceKey(reduceKey(idle, "down", d).state, "a", d);
	assert.deepEqual(onTicket.effects, [{ type: "annotate", path: join("/repo", ".scratch", "demo", "issues", "01-build.md") }]);

	const elsewhere = reduceKey({ ...idle, tab: "agents" }, "a", d);
	assert.deepEqual(elsewhere.effects, []);
	assert.match(elsewhere.state.notice, /pick a ticket or a feature on the Queue or Resolved tab/);
	assert.deepEqual(reduceKey(idle, "a", { run: null, tickets: [] }).effects, []);
	// While a search query is being typed, a is a letter of it.
	const typing = reduceKey(reduceKey(idle, "/", d).state, "a", d);
	assert.deepEqual(typing.effects, []);
	assert.equal(typing.state.search.query, "a");
});

test("a runs the annotate effect and shows the page's address", async () => {
	const root = await repo();
	const seen = [];
	const controls = createTuiControls({
		root,
		annotate: async (root_, effect) => {
			seen.push(effect.path);
			return { path: "x.md", url: "http://127.0.0.1:1/#/x.md" };
		},
	});
	controls.setDashboard(frame(root));
	await controls.handleKey("down");
	await controls.handleKey("a");
	assert.deepEqual(seen, [join(root, ".scratch", "demo", "issues", "01-build.md")]);
	assert.equal(controls.view.notice, "annotate: x.md · http://127.0.0.1:1/#/x.md");

	const failing = createTuiControls({ root, annotate: async () => Promise.reject(new Error("no such file")) });
	failing.setDashboard(frame(root));
	await failing.handleKey("a");
	assert.equal(failing.view.notice, "annotate failed: no such file");
});

test("openAnnotatePage starts one server, opens the browser on the file, and refuses a missing file first", async () => {
	const root = await repo();
	const opened = [];
	let started = 0;
	const deps = {
		open: (url) => opened.push(url),
		start: async () => {
			started++;
			return { docUrl: (path) => `http://page/#/${path}` };
		},
	};
	const first = await openAnnotatePage(root, join(root, ".scratch", "demo", "issues", "01-build.md"), null, deps);
	assert.equal(first.path, ".scratch/demo/issues/01-build.md");
	assert.equal(first.url, "http://page/#/.scratch/demo/issues/01-build.md");
	const second = await openAnnotatePage(root, join(".scratch", "demo", "spec.md"), first.server, deps);
	assert.equal(second.server, first.server);
	assert.equal(started, 1);
	assert.deepEqual(opened, ["http://page/#/.scratch/demo/issues/01-build.md", "http://page/#/.scratch/demo/spec.md"]);
	await assert.rejects(openAnnotatePage(root, join(".scratch", "other", "spec.md"), null, deps), /no such file/);
	assert.equal(started, 1);
});

test("the TUI's own annotate effect starts the page's server and closes it on quit", async () => {
	const root = await repo();
	// The default effect, but with a browser that only records: PATH has no opener to run.
	const urls = [];
	let server = null;
	const controls = createTuiControls({
		root,
		annotate: async (root_, effect) => {
			const result = await openAnnotatePage(root_, effect.path, server, { open: (url) => urls.push(url) });
			server = result.server;
			return result;
		},
	});
	controls.setDashboard(frame(root));
	try {
		await controls.handleKey("a");
		assert.match(controls.view.notice, /^annotate: \.scratch\/demo\/spec\.md · http:\/\/127\.0\.0\.1:\d+\/#\/\.scratch\/demo\/spec\.md$/);
		const doc = await (await fetch(`${server.url}/api/doc?path=${encodeURIComponent(".scratch/demo/spec.md")}`)).json();
		assert.equal(doc.headings[0].text, "Spec: Demo");
		assert.equal(urls.length, 1);
	} finally {
		await server?.close();
	}
});
