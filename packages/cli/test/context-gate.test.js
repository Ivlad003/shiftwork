import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderArgs, renderContextGate } from "../src/context-gate.js";

/** A temp working tree with `gate.mjs`: a stand-in for the context gate's compiler. */
async function gateDir(source) {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "sw-context-gate-")));
	await writeFile(join(cwd, "gate.mjs"), source);
	return cwd;
}

const command = [process.execPath, "gate.mjs"];

test("renderArgs: render <skill> --json with the task, the files and one --set per fact", () => {
	assert.deepEqual(renderArgs({ skill: "billing", task: "Fix the refund", files: ["a.js", "b/c.ts"], facts: { type: "bug", tier: "quick" } }), [
		"render",
		"billing",
		"--json",
		"--task",
		"Fix the refund",
		"--files",
		"a.js,b/c.ts",
		"--set",
		"type=bug",
		"--set",
		"tier=quick",
	]);
	// No file known: no --files, so the command's own default applies.
	assert.deepEqual(renderArgs({ skill: "billing" }), ["render", "billing", "--json", "--task", ""]);
});

test("renderContextGate: runs the command in the working tree, without a shell, and reads its JSON", async () => {
	const cwd = await gateDir(`console.log(JSON.stringify({ text: "Rules.", included: ["money", 7], skipped: [{ id: "stripe", why: "no import" }, "bad"], extra: 1 }));`);
	const result = await renderContextGate({ skill: "billing", task: "Fix it", files: ["src/pay.js"], facts: { type: "bug" }, cwd, command, timeoutMs: 10_000 });
	assert.deepEqual(result, { text: "Rules.", included: ["money"], skipped: [{ id: "stripe", why: "no import" }] });

	// What the command is run with: the ticket's text arrives as one argument, as written, and no shell reads it.
	const seen = await gateDir(`console.log(JSON.stringify({ text: JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), noLog: process.env.GATE_NO_LOG }) }));`);
	const task = 'Fix "refund"; $(touch pwned) `touch pwned` && touch pwned';
	const echoed = JSON.parse((await renderContextGate({ skill: "billing", task, files: ["src/pay.js"], facts: { type: "bug" }, cwd: seen, command, timeoutMs: 10_000 })).text);
	assert.deepEqual(echoed.argv, ["render", "billing", "--json", "--task", task, "--files", "src/pay.js", "--set", "type=bug"]);
	assert.equal(echoed.cwd, seen);
	assert.equal(echoed.noLog, "1");
	assert.equal(existsSync(join(seen, "pwned")), false);
});

test("renderContextGate: the gate's own fallback keeps its error beside the text", async () => {
	const cwd = await gateDir(`console.error("gate: broken source"); console.log(JSON.stringify({ text: "Every rule.", error: "broken source" }));`);
	assert.deepEqual(await renderContextGate({ skill: "billing", cwd, command, timeoutMs: 10_000 }), { text: "Every rule.", included: [], skipped: [], error: "broken source" });
});

test("renderContextGate: a failing, silent, slow or missing command throws with the reason", async () => {
	const failing = await gateDir(`console.error("\\ngate: no skill billing\\nmore"); process.exit(1);`);
	await assert.rejects(renderContextGate({ skill: "billing", cwd: failing, command, timeoutMs: 10_000 }), /^Error: gate: no skill billing$/);

	const quiet = await gateDir(`process.exit(3);`);
	await assert.rejects(renderContextGate({ skill: "billing", cwd: quiet, command, timeoutMs: 10_000 }), /gate\.mjs render` ended with code 3/);

	const prose = await gateDir(`console.log("# Rules in Markdown, not JSON");`);
	await assert.rejects(renderContextGate({ skill: "billing", cwd: prose, command, timeoutMs: 10_000 }), /did not print JSON/);

	const empty = await gateDir(`console.log(JSON.stringify({ included: [] }));`);
	await assert.rejects(renderContextGate({ skill: "billing", cwd: empty, command, timeoutMs: 10_000 }), /printed no "text"/);

	const slow = await gateDir(`setTimeout(() => {}, 60_000);`);
	const started = Date.now();
	await assert.rejects(renderContextGate({ skill: "billing", cwd: slow, command, timeoutMs: 300 }), /timed out after 0 s \(contextGate\.timeoutSec\)/);
	assert.ok(Date.now() - started < 5_000, "the command is killed at the timeout");

	await assert.rejects(renderContextGate({ skill: "billing", cwd: quiet, command: ["no-such-program-shiftwork"], timeoutMs: 10_000 }), /could not start `no-such-program-shiftwork`/);
});
