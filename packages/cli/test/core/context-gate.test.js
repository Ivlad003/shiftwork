import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyContextGate, contextGateLines, contextGateRequest, contextGateSources, formatContextGate, skillName, validateConfig } from "../../src/core/index.js";

const LOADER = `---\nname: billing\ndescription: "Payments."\n---\nRun the render command.\n`;

/** A temp repo with a context-gate loader at `.claude/skills/billing/SKILL.md` and two code files. */
async function makeRoot() {
	const root = await mkdtemp(join(tmpdir(), "shiftwork-gate-"));
	await mkdir(join(root, ".claude", "skills", "billing"), { recursive: true });
	await writeFile(join(root, ".claude", "skills", "billing", "SKILL.md"), LOADER);
	await mkdir(join(root, "src"), { recursive: true });
	await writeFile(join(root, "src", "pay.js"), "export const pay = 1;\n");
	await writeFile(join(root, "src", "refund.js"), "export const refund = 1;\n");
	return root;
}

const gateConfig = (gate = {}) =>
	validateConfig({
		model: "fake/m1",
		skillSources: { "billing-rules": ".claude/skills/billing", style: "/skills/style" },
		skillGroups: { billing: ["billing-rules"], style: ["style"] },
		contextGate: { enabled: true, skills: ["billing-rules"], ...gate },
	});

const route = (preload = [".claude/skills/billing", "/skills/style"]) => ({
	backend: "pi",
	provider: "fake",
	model: "m1",
	type: "bug",
	tier: "quick",
	skills: { paths: [".claude/skills/billing", "/skills/style"], preload, groups: ["billing", "style"], preloadGroups: ["billing", "style"], restricted: true },
});

const ticket = { feature: "pay", number: "03", title: "Refund rounds the wrong way" };
const head = `# 03: Refund rounds the wrong way\n\n**What to build:** fix the rounding in \`src/refund.js\`.\n\n**Status:** claimed\n**Type:** bug\n**Verify:** \`npm test\` · \`node src/pay.js\`\n**Frozen:** src/pay.js\n\n- [x] A test reproduces it\n`;

test("contextGateSources: the named sources a route preloads, in config order; none with the block off or absent", () => {
	const config = gateConfig();
	assert.deepEqual(contextGateSources(config, route()), [{ source: "billing-rules", path: ".claude/skills/billing" }]);
	// Granted but not preloaded: the shift gets the loader as a skill and renders by itself.
	assert.deepEqual(contextGateSources(config, route(["/skills/style"])), []);
	assert.deepEqual(contextGateSources(gateConfig({ enabled: false }), route()), []);
	assert.deepEqual(contextGateSources(validateConfig({ model: "fake/m1" }), route()), []);
	assert.deepEqual(contextGateSources(config, undefined), []);
});

test("contextGateRequest: the ticket without its field lines, the files in order, the runner's facts", async () => {
	const root = await makeRoot();
	const request = contextGateRequest({
		ticket,
		head,
		root,
		route: route(),
		attempt: 2,
		changed: ["src/pay.js", "./src/pay.js", ".scratch/pay/issues/03-refund.md", "/abs/elsewhere.js", "../outside.js"],
		focus: { pointers: [{ kind: "symbol", path: "src/pay.js" }, { kind: "adr", path: "docs/adr/0001.md" }, { kind: "call", path: "src/money.js" }] },
		dual: "A",
	});

	assert.match(request.task, /^# 03: Refund rounds the wrong way/);
	assert.match(request.task, /fix the rounding/);
	// `**Verify:** npm test` must not make this a ticket about tests; the Status line is gone too.
	assert.doesNotMatch(request.task, /Verify|npm test|Status|claimed|\*\*Type/);
	assert.match(request.task, /\*\*What to build:\*\* fix the rounding/);
	// Changed files first, then the paths the text names, then the focus pointers that are code.
	assert.deepEqual(request.files, ["src/pay.js", "src/refund.js", "src/money.js"]);
	// A file only the Verify and Frozen lines name is not asked about.
	assert.deepEqual(contextGateRequest({ ticket, head, root }).files, ["src/refund.js"]);
	assert.deepEqual(request.facts, { runner: "shiftwork", type: "bug", tier: "quick", backend: "pi", provider: "fake", model: "m1", attempt: "2", feature: "pay", dual: "A" });
});

test("contextGateRequest: at most 40 files and 4000 characters of task; a missing fact is left out", async () => {
	const root = await makeRoot();
	const changed = Array.from({ length: 60 }, (_, i) => `src/f${i}.js`);
	const request = contextGateRequest({ ticket, head: `# 03: T\n\n${"word ".repeat(2000)}`, root, changed });
	assert.equal(request.files.length, 40);
	assert.equal(request.task.length, 4000);
	assert.deepEqual(request.facts, { runner: "shiftwork", feature: "pay" });
});

test("formatContextGate: what the rules were assembled from, the rules, and the command for other files", () => {
	const text = formatContextGate({
		skill: "billing",
		ticket,
		result: { text: "# Billing rules\n\nMoney is integer cents.\n", included: ["money", "idempotency"], skipped: [{ id: "stripe", why: "no file imports stripe" }] },
		files: ["src/refund.js"],
		command: ["node", "gate.mjs"],
	});
	assert.match(text, /^# Rules for this ticket: billing\n\nAssembled by the context gate for ticket pay\/03, for these files: src\/refund\.js\. Parts: money, idempotency\. Left out, since they are about other files or tasks: stripe\.\n\n# Billing rules\n\nMoney is integer cents\.\n\n---\n\n/);
	assert.match(text, /`node gate\.mjs render billing --task "<the task in one sentence>" --files <paths, comma-separated>`\. The ticket and other files under `\.scratch\/` need no rules\.$/);

	// The shift's own render carries the runner's facts, so it selects the same parts; a value a shell would read is left out.
	const withFacts = formatContextGate({
		skill: "billing",
		ticket,
		result: { text: "Rules." },
		files: ["src/refund.js"],
		command: ["node", "gate.mjs"],
		facts: { runner: "shiftwork", type: "bug", model: "qwen/qwen3.8-27b:free", feature: "pay; rm -rf ~", "bad key": "x" },
	});
	assert.match(withFacts, /--files <paths, comma-separated> --set runner=shiftwork --set type=bug --set model=qwen\/qwen3\.8-27b:free`\. /);
	assert.doesNotMatch(withFacts, /rm -rf|bad key/);

	const none = formatContextGate({ skill: "billing", ticket, result: { text: "Base." }, files: [], command: ["gate"] });
	assert.match(none, /with no files known yet: only the parts that apply to every task are here\./);

	const fallback = formatContextGate({ skill: "billing", ticket, result: { text: "Everything.", error: "broken source" }, files: ["a.js"], command: ["gate"] });
	assert.match(fallback, /could not assemble `billing` for ticket pay\/03, so this is its whole rule set, not a selection\./);
});

test("contextGateLines: parts and sizes, the gate's own fallback, a failure; none without renders", () => {
	assert.deepEqual(contextGateLines([]), []);
	assert.deepEqual(contextGateLines(undefined), []);
	assert.deepEqual(
		contextGateLines([
			{ skill: "billing", ok: true, included: ["money", "stripe"], files: 2, chars: 1200 },
			{ skill: "style", ok: true, included: [], files: 1, chars: 300 },
			{ skill: "api", ok: true, included: [], files: 0, chars: 900, error: "broken source" },
			{ skill: "db", ok: false, error: "timed out after 20 s (contextGate.timeoutSec)" },
		]),
		[
			"- Context gate: billing: money, stripe (2 files, 1200 chars); style: base rules only (1 file, 300 chars); api: whole rule set (broken source); db: failed (timed out after 20 s (contextGate.timeoutSec)), loader preloaded",
		],
	);
});

test("skillName: the frontmatter name of a skill file or directory, else the directory's name", async () => {
	const root = await makeRoot();
	assert.equal(await skillName(join(root, ".claude", "skills", "billing")), "billing");
	assert.equal(await skillName(join(root, ".claude", "skills", "billing", "SKILL.md")), "billing");
	assert.equal(await skillName(join(root, ".claude", "skills", "missing")), "missing");
});

test("applyContextGate: the rendered file takes the loader's place among the preloaded paths", async () => {
	const root = await makeRoot();
	const config = gateConfig();
	const planned = route();
	const asked = [];
	const events = [];
	const render = async (request) => {
		asked.push(request);
		return { text: "Money is integer cents.", included: ["money"], skipped: [{ id: "stripe" }] };
	};

	const { route: gated, lines } = await applyContextGate({ root, cwd: join(root, "wt"), ticket, head, config, route: planned, attempt: 1, render, log: (event) => events.push(event) });

	// The render is asked for the skill by the name its loader gives itself, in the shift's tree.
	assert.equal(asked.length, 1);
	assert.equal(asked[0].skill, "billing");
	assert.equal(asked[0].cwd, join(root, "wt"));
	assert.deepEqual(asked[0].command, ["node", "gate.mjs"]);
	assert.equal(asked[0].timeoutMs, 20_000);
	assert.deepEqual(asked[0].files, ["src/refund.js"]);
	assert.equal(asked[0].facts.type, "bug");

	// The other preloaded skill and the granted list are as planned; the planned route is not changed.
	assert.equal(gated.skills.preload.length, 2);
	assert.equal(gated.skills.preload[1], "/skills/style");
	assert.deepEqual(gated.skills.paths, planned.skills.paths);
	assert.deepEqual(planned.skills.preload, [".claude/skills/billing", "/skills/style"]);
	const file = gated.skills.preload[0];
	assert.ok(!file.startsWith(root), "the rendered file is kept outside the repo");
	const text = await readFile(file, "utf8");
	assert.match(text, /^# Rules for this ticket: billing\n/);
	assert.match(text, /Money is integer cents\./);

	assert.equal(lines.length, 1);
	assert.match(lines[0], /^- Context gate: billing: money \(1 file, \d+ chars\)$/);
	assert.equal(events.length, 1);
	assert.equal(events[0].type, "context-gate");
	assert.equal(events[0].ok, true);
});

test("applyContextGate: fails open per skill; the loader stays preloaded and the line says why", async () => {
	const root = await makeRoot();
	const planned = route();
	const cases = [
		[async () => { throw new Error(`cannot find ${root}/gate.mjs\nstack`); }, /^- Context gate: billing: failed \(cannot find gate\.mjs\), loader preloaded$/],
		[async () => ({ text: "  " }), /billing: failed \(the render gave no rules\), loader preloaded/],
		[async () => ({ text: "", error: "no skill billing" }), /billing: failed \(no skill billing\), loader preloaded/],
		[async () => ({ text: "x".repeat(600) }), /billing: failed \(\d+ characters, over contextGate\.maxChars \(500\)\), loader preloaded/],
	];
	for (const [render, expected] of cases) {
		const { route: gated, lines } = await applyContextGate({ root, ticket, head, config: gateConfig({ maxChars: 500 }), route: planned, render });
		assert.equal(gated, planned);
		assert.match(lines[0], expected);
	}
});

test("applyContextGate: the gate's own fallback is used, and reported as the whole rule set", async () => {
	const root = await makeRoot();
	const render = async () => ({ text: "Every rule.", error: "skills-src/billing.ts does not load" });
	const { route: gated, lines } = await applyContextGate({ root, ticket, head, config: gateConfig(), route: route(), render });
	assert.match(await readFile(gated.skills.preload[0], "utf8"), /its whole rule set, not a selection\.\n\nEvery rule\./);
	assert.deepEqual(lines, ["- Context gate: billing: whole rule set (skills-src/billing.ts does not load)"]);
});

test("applyContextGate: nothing to do gives the route as it was and no lines", async () => {
	const root = await makeRoot();
	const planned = route();
	let calls = 0;
	const render = async () => {
		calls++;
		return { text: "Rules." };
	};
	assert.deepEqual(await applyContextGate({ root, ticket, head, config: gateConfig(), route: planned }), { route: planned, lines: [] });
	assert.deepEqual(await applyContextGate({ root, ticket, head, config: gateConfig({ enabled: false }), route: planned, render }), { route: planned, lines: [] });
	assert.deepEqual(await applyContextGate({ root, ticket, head, config: gateConfig(), route: route(["/skills/style"]), render }), { route: route(["/skills/style"]), lines: [] });
	assert.equal(calls, 0);
});

test("applyContextGate: a dual candidate's render has its own file", async () => {
	const root = await makeRoot();
	const render = async ({ facts }) => ({ text: `Rules for ${facts.dual ?? "the ticket"}.` });
	const single = await applyContextGate({ root, ticket, head, config: gateConfig(), route: route(), render });
	const a = await applyContextGate({ root, ticket, head, config: gateConfig(), route: route(), dual: "A", render });
	const b = await applyContextGate({ root, ticket, head, config: gateConfig(), route: route(), dual: "B", render });
	const files = [single, a, b].map((r) => r.route.skills.preload[0]);
	assert.equal(new Set(files).size, 3);
	assert.match(await readFile(files[1], "utf8"), /Rules for A\./);
	assert.match(await readFile(files[2], "utf8"), /Rules for B\./);
});

test("contextGate config: absent stays absent; defaults are filled; a string command is split; validating twice gives the same block", () => {
	assert.equal("contextGate" in validateConfig({ model: "fake/m1" }), false);
	const base = { model: "fake/m1", skillSources: { billing: ".claude/skills/billing" } };
	const config = validateConfig({ ...base, contextGate: { enabled: true, skills: ["billing", "billing"], command: "node  tools/gate.mjs" } });
	assert.deepEqual(config.contextGate, { enabled: true, command: ["node", "tools/gate.mjs"], skills: ["billing"], timeoutSec: 20, maxChars: 20000 });
	assert.deepEqual(validateConfig(config).contextGate, config.contextGate);
	// Off with nothing named is a valid block: the operator can turn it on later.
	assert.deepEqual(validateConfig({ ...base, contextGate: {} }).contextGate, { enabled: false, command: ["node", "gate.mjs"], skills: [], timeoutSec: 20, maxChars: 20000 });
});

test("contextGate config: unknown fields and bad values fail with the field's path", () => {
	const base = { model: "fake/m1", skillSources: { billing: ".claude/skills/billing" } };
	const bad = [
		[true, /contextGate: must be an object/],
		[{ nosuch: 1 }, /contextGate\.nosuch: unknown contextGate field; expected one of enabled, command, skills, timeoutSec, maxChars/],
		[{ enabled: "yes" }, /contextGate\.enabled: must be true or false/],
		[{ enabled: true }, /contextGate\.skills: name at least one skill source/],
		[{ skills: ["nope"] }, /contextGate\.skills: unknown skill source "nope"/],
		[{ skills: "billing" }, /contextGate\.skills: must be an array of skill source names/],
		[{ command: [] }, /contextGate\.command: must be a command/],
		[{ command: "  " }, /contextGate\.command: must be a command/],
		[{ command: ["node", 1] }, /contextGate\.command: must be a command/],
		[{ timeoutSec: 0 }, /contextGate\.timeoutSec: must be a positive number of seconds/],
		[{ maxChars: 1.5 }, /contextGate\.maxChars: must be a positive integer/],
	];
	for (const [contextGate, expected] of bad) assert.throws(() => validateConfig({ ...base, contextGate }), expected);
});
