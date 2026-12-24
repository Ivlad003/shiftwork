import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openTracker, validateConfig } from "../src/core/index.js";
import { advisorColumn, collectDryRunLines, dryRunFrontier, dualColumn, formatDryRunLine } from "../src/dry-run.js";

const bin = fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));
const exec = async (args, env = {}) => {
	const agentDir = await mkdtemp(join(tmpdir(), "sw-agent-"));
	return promisify(execFile)(process.execPath, [bin, ...args], { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...env } });
};

async function repo(tickets) {
	const root = await mkdtemp(join(tmpdir(), "sw-cli-"));
	for (const [rel, body] of Object.entries(tickets)) {
		const [feature, file] = rel.split("/");
		await mkdir(join(root, ".scratch", feature, "issues"), { recursive: true });
		await writeFile(join(root, ".scratch", feature, "issues", file), body);
	}
	return root;
}

// A ticket as the runner can finish it by itself: with a Verify line (one without is marked `verify=manual`, tested below).
const t = (n, title, extra = "") => `# ${n}: ${title}\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n**Verify:** \`npm test\`\n${extra}\n`;
const bare = (n, title) => `# ${n}: ${title}\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n`;

test("init writes config, worker prompt and pi compaction settings, and keeps them on re-run", async () => {
	const root = await repo({});
	const { stdout: first } = await exec(["init", "--dir", root, "--model", "anthropic/m1"]);
	assert.match(first, /allowInPlace: true/);
	const config = JSON.parse(await readFile(join(root, ".shiftwork", "shiftwork.json"), "utf8"));
	assert.equal(config.allowInPlace, false);
	assert.deepEqual(config.tiers.quick.chain, ["anthropic/m1"]);
	assert.match(await readFile(join(root, ".shiftwork", "shiftwork-worker.md"), "utf8"), /Shiftwork worker/);
	assert.equal(JSON.parse(await readFile(join(root, ".pi", "settings.json"), "utf8")).compaction.reserveTokens, 16384);

	await writeFile(join(root, ".shiftwork", "shiftwork.json"), "{\"model\":\"mine/kept\"}");
	const { stdout } = await exec(["init", "--dir", root]);
	assert.match(stdout, /kept .*shiftwork\.json/);
	assert.equal(await readFile(join(root, ".shiftwork", "shiftwork.json"), "utf8"), "{\"model\":\"mine/kept\"}");
});

test("init writes Shiftwork's files to .shiftwork/ and pi's settings to .pi/", async () => {
	const root = await repo({});
	await exec(["init", "--dir", root, "--model", "a/b"]);
	assert.equal(existsSync(join(root, ".shiftwork", "shiftwork.json")), true);
	assert.equal(existsSync(join(root, ".shiftwork", "shiftwork-worker.md")), true);
	assert.equal(existsSync(join(root, ".pi", "shiftwork.json")), false);
	assert.equal(existsSync(join(root, ".pi", "settings.json")), true);
});

test("init in a legacy repo keeps its .pi/shiftwork.json until it is migrated", async () => {
	const root = await repo({});
	await mkdir(join(root, ".pi"));
	await writeFile(join(root, ".pi", "shiftwork.json"), "{\"model\":\"mine/kept\"}");
	const { stdout, stderr } = await exec(["init", "--dir", root]);
	assert.match(stdout, /kept .*\.pi\/shiftwork\.json/);
	assert.match(stderr, /legacy \.pi\/.*shiftwork migrate/);
	assert.equal(existsSync(join(root, ".shiftwork")), false);
});

test("init keeps other pi settings", async () => {
	const root = await repo({});
	await mkdir(join(root, ".pi"));
	await writeFile(join(root, ".pi", "settings.json"), JSON.stringify({ theme: "dark" }));
	await exec(["init", "--dir", root, "--model", "a/b"]);
	const settings = JSON.parse(await readFile(join(root, ".pi", "settings.json"), "utf8"));
	assert.equal(settings.theme, "dark");
	assert.ok(settings.compaction);
});

test("run --no-budget lifts every limit and --no-limit only the named ones", async () => {
	const root = await repo({ "f/01-git.md": t("01", "Commit it", "**Type:** git\n**Budget:** $2 · 10 turns") });
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);

	const all = await exec(["run", "--dry-run", "--dir", root, "--no-budget"]);
	assert.match(all.stdout, /f\/01 {2}type=git {2}tier=quick {2}model=prov\/model-a {2}thinking=low {2}budget=- /);

	const some = await exec(["run", "--dry-run", "--dir", root, "--no-limit", "turns,time"]);
	assert.match(some.stdout, /budget=\$2 · 60% ctx · 5 stall /);

	await assert.rejects(exec(["run", "--dry-run", "--dir", root, "--no-limit", "speed"]), /unknown limit "speed"/);
});

test("run --dry-run prints each frontier ticket's route and spends nothing", async () => {
	const root = await repo({
		"f/01-git.md": t("01", "Commit it", "**Type:** git"),
		"f/02-code.md": t("02", "Build it"),
		"g/01-other.md": t("01", "Elsewhere", "**Type:** docs"),
	});
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);

	const { stdout } = await exec(["run", "--dry-run", "--dir", root, "--feature", "f"]);

	assert.match(stdout, /f\/01 {2}type=git {2}tier=quick {2}model=prov\/model-a {2}thinking=low {2}budget=\$8 · 40 turns · 45 min · 60% ctx · 5 stall/);
	assert.match(stdout, /f\/02 {2}type=code \(default\) {2}tier=standard {2}model=prov\/model-a {2}thinking=medium {2}budget=\$1\.5 · 3000000 tok · 60 turns · 45 min · 8 stall/);
	assert.doesNotMatch(stdout, /g\/01/);
});

test("run refuses a config with CHANGE-ME placeholders, naming the field", async () => {
	const root = await repo({ "f/01-a.md": t("01", "A") });
	await exec(["init", "--dir", root]);
	await assert.rejects(exec(["run", "--dry-run", "--dir", root]), (error) => /tiers\.quick\.chain\[0\]: replace the CHANGE-ME/.test(error.stderr));
});

test("a dry run shows type (jev) for classified tickets", async () => {
	const config = validateConfig({
		defaultType: "code",
		thinking: "medium",
		routing: { git: { tier: "quick", thinking: "low" }, code: { tier: "standard" } },
		tiers: {
			quick: { chain: ["prov/model-a"], thinking: "low" },
			standard: { chain: ["prov/model-a"] },
		},
	});
	const lines = [];
	await dryRunFrontier({
		tickets: [
			{ feature: "f", number: "01", title: "Commit it", type: "git", skills: [], verify: ["npm test"], blockedBy: [] },
			{ feature: "f", number: "02", title: "Build it", skills: [], verify: ["npm test"], blockedBy: [] },
		],
		config,
		classifyTicket: async () => ({ type: "git", complexity: "standard" }),
		log: (line) => lines.push(line),
	});
	assert.match(lines[0], /f\/01 {2}type=git {2}tier=quick/);
	assert.match(lines[1], /f\/02 {2}type=git \(jev\) {2}tier=quick {2}model=prov\/model-a {2}thinking=low/);
	assert.equal(formatDryRunLine({ feature: "f", number: "02", title: "Build it" }, { type: "git", typeSource: "jev", tier: "quick", model: "prov/model-a", thinking: "low" }), "f/02  type=git (jev)  tier=quick  model=prov/model-a  thinking=low  budget=-  Build it");
});

test("a dry run goes on past a ticket the planner refuses, saying why", async () => {
	const config = validateConfig({
		defaultType: "code",
		routing: { code: { tier: "standard" } },
		tiers: { standard: { chain: ["prov/model-a"] } },
	});
	const lines = [];
	await dryRunFrontier({
		tickets: [
			{ feature: "f", number: "01", title: "Wrong skills", type: "code", skills: ["no-such-group"], verify: ["npm test"], blockedBy: [] },
			{ feature: "f", number: "02", title: "Build it", type: "code", skills: [], verify: ["npm test"], blockedBy: [] },
		],
		config,
		log: (line) => lines.push(line),
	});
	assert.equal(lines.length, 2);
	assert.match(lines[0], /^f\/01 {2}no route: .*unknown skill group "no-such-group".* {2}Wrong skills$/);
	assert.match(lines[1], /^f\/02 {2}type=code {2}tier=standard/);
});

test("formatDryRunLine: a CLI model keeps its backend prefix", () => {
	const route = { type: "code", tier: "standard", backend: "claude", model: "sonnet", ref: "claude:sonnet", thinking: "medium" };
	assert.equal(formatDryRunLine({ feature: "f", number: "03", type: "code", title: "Build it" }, route), "f/03  type=code  tier=standard  model=claude:sonnet  thinking=medium  budget=-  Build it");
});

test("formatDryRunLine shows the effective budget", () => {
	assert.equal(
		formatDryRunLine(
			{ feature: "f", number: "01", title: "Build it", type: "code" },
			{ type: "code", tier: "standard", model: "prov/m", thinking: "medium", budget: { maxCostUsd: 1, maxTurns: 10, maxContextPct: 70 } },
		),
		"f/01  type=code  tier=standard  model=prov/m  thinking=medium  budget=$1 · 10 turns · 70% ctx  Build it",
	);
});

test("run --dry-run shows whether a ticket would be reviewed and on which tier", async () => {
	const root = await repo({
		"f/01-git.md": t("01", "Commit it", "**Type:** git"),
		"f/02-code.md": t("02", "Build it"),
	});
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);

	// No review block: reviews are on by default, on the strongest configured tier, before each ticket lands.
	const on = await exec(["run", "--dry-run", "--dir", root]);
	assert.match(on.stdout, /shiftwork: review · premium for every ticket/);
	assert.match(on.stdout, /f\/01 {2}type=git {2}tier=quick {2}model=prov\/model-a {2}thinking=low {2}budget=[^\n]* {2}review=premium \(before land\) {2}Commit it/);
	assert.match(on.stdout, /f\/02 {2}type=code \(default\) {2}tier=standard {2}model=prov\/model-a {2}thinking=medium {2}budget=[^\n]* {2}review=premium \(before land\) {2}Build it/);

	// Filters narrow the reviews to some tickets only.
	const path = join(root, ".shiftwork", "shiftwork.json");
	const config = JSON.parse(await readFile(path, "utf8"));
	config.review = { enabled: true, tier: "premium", types: ["git"] };
	await writeFile(path, JSON.stringify(config));

	const { stdout } = await exec(["run", "--dry-run", "--dir", root]);

	assert.match(stdout, /shiftwork: review · premium for types git/);
	assert.match(stdout, /f\/01 {2}type=git {2}tier=quick {2}model=prov\/model-a {2}thinking=low {2}budget=[^\n]* {2}review=premium \(before land\) {2}Commit it/);
	assert.match(stdout, /f\/02 {2}type=code \(default\) {2}tier=standard {2}model=prov\/model-a {2}thinking=medium {2}budget=[^\n]* {2}review=no {2}Build it/);

	// `when: "after-land"` (or its old name "resolve") reviews after the landing instead.
	config.review = { enabled: true, tier: "premium", when: "after-land" };
	await writeFile(path, JSON.stringify(config));

	const after = await exec(["run", "--dry-run", "--dir", root]);

	assert.match(after.stdout, /f\/01 {2}type=git {2}tier=quick {2}model=prov\/model-a {2}thinking=low {2}budget=[^\n]* {2}review=premium \(after land\) {2}Commit it/);
	assert.match(after.stdout, /f\/02 {2}type=code \(default\) {2}tier=standard {2}model=prov\/model-a {2}thinking=medium {2}budget=[^\n]* {2}review=premium \(after land\) {2}Build it/);
});

test("run --no-review turns the review column off for that run", async () => {
	const root = await repo({ "f/01-git.md": t("01", "Commit it", "**Type:** git") });
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);

	const { stdout } = await exec(["run", "--dry-run", "--dir", root, "--no-review"]);

	assert.match(stdout, /shiftwork: review off \(--no-review\)/);
	assert.match(stdout, /f\/01 {2}type=git {2}tier=quick {2}model=prov\/model-a {2}thinking=low {2}budget=[^\n]* {2}Commit it/);
	assert.doesNotMatch(stdout, /review=/);
});

test("run --no-focus is a run flag: it turns a config's focus off for that run, and run --help lists it", async () => {
	// A code ticket: `focus: true` skips git and docs tickets, so only a type it keeps shows the flag.
	const root = await repo({ "f/01-code.md": t("01", "Build it", "**Type:** code") });
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);
	const path = join(root, ".shiftwork", "shiftwork.json");
	const config = JSON.parse(await readFile(path, "utf8"));
	config.focus = true;
	await writeFile(path, JSON.stringify(config));

	const on = await exec(["run", "--dry-run", "--dir", root]);
	const { stdout } = await exec(["run", "--dry-run", "--dir", root, "--no-focus"]);

	assert.match(on.stdout, /f\/01 {2}type=code {2}tier=standard {2}model=prov\/model-a {2}thinking=medium {2}budget=[^\n]* {2}focus=on · nothing found {2}Build it\n/);
	// Under --no-focus the line has no focus column at all, as with `focus: false` in the config.
	assert.match(stdout, /f\/01 {2}type=code {2}tier=standard {2}model=prov\/model-a {2}thinking=medium {2}budget=[^\n]* {2}Build it\n/);
	assert.doesNotMatch(stdout, /focus=/);
	assert.match((await exec(["run", "--help"])).stdout, /--no-focus +Turn focus off for this run/);
});

/** Set `advisor` (and any other top-level `extra` keys) in the repo's config. */
async function setConfig(root, extra) {
	const path = join(root, ".shiftwork", "shiftwork.json");
	const config = JSON.parse(await readFile(path, "utf8"));
	await writeFile(path, JSON.stringify({ ...config, ...extra }));
}

test("run says at start whether the advisor runs: its tier and advice points, off under --no-advisor or without worktrees, and off with no tier; run --help lists --no-advisor", async () => {
	const root = await repo({ "f/01-code.md": t("01", "Build it", "**Type:** code") });
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);

	// No advisor block: the advisor is off and run says nothing about it.
	assert.doesNotMatch((await exec(["run", "--dry-run", "--dir", root])).stdout, /advisor/);

	await setConfig(root, { advisor: true });
	const on = await exec(["run", "--dry-run", "--dir", root]);
	assert.match(on.stdout, /^shiftwork: review · premium for every ticket\nshiftwork: advisor · premium tier after verifyFailed, stallTurns · at most 3 per ticket\n/);

	const off = await exec(["run", "--dry-run", "--dir", root, "--no-advisor"]);
	assert.match(off.stdout, /^shiftwork: advisor off \(--no-advisor\)$/m);
	assert.doesNotMatch(off.stdout, /advisor · |advisor=/);

	// The advisor's undo needs the ticket's worktree and branch.
	assert.match((await exec(["run", "--dry-run", "--dir", root, "--no-worktree"])).stdout, /^shiftwork: advisor off: needs worktrees$/m);

	// Its settings show in the line: the tier, the advice points, the filters and the per-ticket limit, shadow and sample.
	await setConfig(root, { advisor: { enabled: true, tier: "standard", on: ["budget"], types: ["code"], maxCalls: 1, shadow: true, sample: 0.5 } });
	assert.match((await exec(["run", "--dry-run", "--dir", root])).stdout, /^shiftwork: advisor · standard tier after budget · for types code · at most 1 per ticket · shadow · sample 0\.5$/m);

	// No tiers: nothing to advise on, so the advisor stays off and run says why.
	await writeFile(join(root, ".shiftwork", "shiftwork.json"), JSON.stringify({ model: "prov/model-a", advisor: true }));
	const none = await exec(["run", "--dry-run", "--dir", root]);
	assert.match(none.stdout, /^shiftwork: advisor off: no tier to advise on; set advisor\.tier$/m);
	assert.doesNotMatch(none.stdout, /advisor=/);

	assert.match((await exec(["run", "--help"])).stdout, /--no-advisor +Turn the advisor off for this run/);
});

test("run --dry-run shows each ticket's advisor column: its tier after the advice points, no for a ticket the types filter leaves out, nothing when the advisor is off", async () => {
	const root = await repo({
		"f/01-code.md": t("01", "Build it", "**Type:** code"),
		"f/02-git.md": t("02", "Commit it", "**Type:** git"),
	});
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);
	await setConfig(root, { advisor: { enabled: true, types: ["code"] } });

	const { stdout } = await exec(["run", "--dry-run", "--dir", root]);

	assert.match(stdout, /f\/01 {2}type=code {2}tier=standard {2}model=prov\/model-a {2}thinking=medium {2}budget=[^\n]* {2}review=premium \(before land\) {2}advisor=premium after verifyFailed,stallTurns {2}Build it\n/);
	assert.match(stdout, /f\/02 {2}type=git {2}tier=quick {2}model=prov\/model-a {2}thinking=low {2}budget=[^\n]* {2}review=premium \(before land\) {2}advisor=no {2}Commit it\n/);

	// Off for the run (--no-advisor), without worktrees, or off in the config: no column at all.
	assert.doesNotMatch((await exec(["run", "--dry-run", "--dir", root, "--no-advisor"])).stdout, /advisor=/);
	assert.doesNotMatch((await exec(["run", "--dry-run", "--dir", root, "--no-worktree"])).stdout, /advisor=/);
	await setConfig(root, { advisor: false });
	assert.doesNotMatch((await exec(["run", "--dry-run", "--dir", root])).stdout, /advisor=/);
});

test("run --dry-run outside a git repo with no worktree block says the advisor needs worktrees and shows no advisor column, as the run would have no workspace", async () => {
	const root = await repo({ "f/01-code.md": t("01", "Build it", "**Type:** code") });
	const tiers = { standard: { chain: ["prov/model-a"] }, premium: { chain: ["prov/model-a"] } };
	await mkdir(join(root, ".shiftwork"), { recursive: true });
	await writeFile(join(root, ".shiftwork", "shiftwork.json"), JSON.stringify({ model: "prov/model-a", tiers, advisor: true }));

	const { stdout } = await exec(["run", "--dry-run", "--dir", root]);

	assert.match(stdout, /^shiftwork: advisor off: needs worktrees$/m);
	assert.doesNotMatch(stdout, /advisor · |advisor=/);
	assert.match(stdout, /^f\/01 {2}type=code /m);
	// The TUI's dry run (no flags) decides worktrees the same way.
	const agentDir = await mkdtemp(join(tmpdir(), "sw-agent-"));
	const lines = await collectDryRunLines(root, { agentDir });
	assert.ok(lines.some((line) => line.startsWith("f/01  type=code")));
	assert.ok(!lines.some((line) => line.includes("advisor=")));

	// The same config in a git repo gets a worktree per ticket, and the advisor runs.
	await promisify(execFile)("git", ["init", "-q"], { cwd: root });
	const git = await exec(["run", "--dry-run", "--dir", root]);
	assert.match(git.stdout, /^shiftwork: advisor · premium tier after verifyFailed, stallTurns · at most 3 per ticket$/m);
	assert.match(git.stdout, /^f\/01 {2}type=code .* {2}advisor=premium after verifyFailed,stallTurns {2}Build it$/m);
});

test("advisorColumn names the arm the run would take: shadow and control from the config, (ticket) from an Advisor line, no for plan and research tickets and Advisor: off", () => {
	const tiers = { standard: { chain: ["prov/m"] }, premium: { chain: ["prov/p"] } };
	const config = (advisor, extra = {}) => validateConfig({ model: "prov/m", tiers, advisor, ...extra });
	const code = { feature: "f", number: "01", type: "code" };
	const route = { type: "code" };

	assert.equal(advisorColumn(config(true), code, route), "premium after verifyFailed,stallTurns");
	assert.equal(advisorColumn(config({ enabled: true, on: ["verifyFailed"], tier: "standard" }), code, route), "standard after verifyFailed");
	assert.equal(advisorColumn(config({ enabled: true, shadow: true }), code, route), "premium after verifyFailed,stallTurns · shadow");
	assert.equal(advisorColumn(config({ enabled: true, sample: 0 }), code, route), "premium after verifyFailed,stallTurns · control");
	assert.equal(advisorColumn(config({ enabled: true, sample: 0 }), { ...code, advisor: "on" }, route), "premium after verifyFailed,stallTurns · on (ticket)");
	assert.equal(advisorColumn(config(true), { ...code, advisor: "shadow" }, route), "premium after verifyFailed,stallTurns · shadow (ticket)");
	assert.equal(advisorColumn(config(true), { ...code, advisor: "off" }, route), "no");
	assert.equal(advisorColumn(config(true), { ...code, advisor: "yes" }, route), 'premium after verifyFailed,stallTurns · ticket value "yes" ignored');
	// Plan and research tickets never get advice; the route's type is the one the run gives the arm.
	assert.equal(advisorColumn(config(true), { ...code, type: "plan" }, { type: "plan" }), "no");
	assert.equal(advisorColumn(config(true), { feature: "f", number: "02" }, { type: "research" }), "no");
	assert.equal(advisorColumn(config({ enabled: true, features: ["other"] }), code, route), "no");
	// Off for the run: no block, enabled false, no tier, an empty `on`, or no worktrees.
	assert.equal(advisorColumn(config(undefined), code, route), undefined);
	assert.equal(advisorColumn(config(false), code, route), undefined);
	assert.equal(advisorColumn(validateConfig({ model: "prov/m", advisor: true }), code, route), undefined);
	assert.equal(advisorColumn(config({ enabled: true, on: [] }), code, route), undefined);
	assert.equal(advisorColumn(config(true, { worktree: { enabled: false } }), code, route), undefined);
	assert.equal(advisorColumn(config(true), code, route, { worktrees: false }), undefined);
});

test("run --dry-run with focus on shows a focus column per ticket, and writes neither the ticket nor the focus/ directory", async () => {
	const root = await repo({
		"f/01-code.md": t("01", "Build it", "**What to build:** change `src/a.js` so `runShift` exports b."),
		"f/02-git.md": t("02", "Commit it", "**Type:** git"),
	});
	await mkdir(join(root, "src"));
	await writeFile(join(root, "src", "a.js"), "export const a = 1;\n");
	await writeFile(join(root, "CONTEXT.md"), "# Context\n");
	// A focus file from an earlier run, older than what focus would now pick: a run would rewrite it.
	await mkdir(join(root, ".scratch", "f", "focus"));
	await writeFile(join(root, ".scratch", "f", "focus", "01.md"), "stale\n");
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);
	const path = join(root, ".shiftwork", "shiftwork.json");
	const config = JSON.parse(await readFile(path, "utf8"));
	config.focus = true;
	await writeFile(path, JSON.stringify(config));
	const ticketPath = join(root, ".scratch", "f", "issues", "01-code.md");
	const before = await readFile(ticketPath, "utf8");
	// A git repo with `runShift` defined in a file the ticket does not name: a run would grep it.
	await writeFile(join(root, "src", "b.js"), "export function runShift() {}\n");
	const git = (...args) => promisify(execFile)("git", args, { cwd: root });
	await git("init", "-q");
	await git("config", "user.email", "test@example.com");
	await git("config", "user.name", "Test");
	await git("add", "src");
	await git("commit", "-q", "-m", "src");

	const { stdout } = await exec(["run", "--dry-run", "--dir", root]);

	// `src/a.js` and CONTEXT.md, never `src/b.js`: a dry run has no workspace to grep `runShift` with.
	assert.match(stdout, /f\/01 {2}type=code \(default\) {2}tier=standard {2}model=prov\/model-a {2}thinking=medium {2}budget=[^\n]* {2}review=premium \(before land\) {2}focus=on · 2 pointers · skills none {2}Build it\n/);
	assert.match(stdout, /f\/02 {2}type=git {2}tier=quick [^\n]* {2}focus=off \(type git\) {2}Commit it\n/);
	assert.equal(await readFile(ticketPath, "utf8"), before, "the ticket is unchanged");
	assert.deepEqual(await readdir(join(root, ".scratch", "f", "focus")), ["01.md"], "no focus file is written");
	assert.equal(await readFile(join(root, ".scratch", "f", "focus", "01.md"), "utf8"), "stale\n", "the focus file is unchanged");

	// Focus off in the config: no column at all.
	config.focus = false;
	await writeFile(path, JSON.stringify(config));
	assert.doesNotMatch((await exec(["run", "--dry-run", "--dir", root])).stdout, /focus=/);
});

test("a dry run's focus column counts a listed resolved blocker, and says off for a ticket its Focus line or a filter leaves out", async () => {
	const root = await repo({
		"f/01-base.md": "# 01: Base\n\n**Blocked by:** None (can start immediately)\n\n**Status:** resolved\n",
		"f/02-next.md": "# 02: Next\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n**Verify:** `npm test`\n",
		"f/03-off.md": t("03", "Not this one", "**Focus:** off"),
		"f/04-docs.md": t("04", "Write it", "**Type:** docs"),
		"f/05-maybe.md": t("05", "Maybe", "**Focus:** maybe"),
		"f/06-untyped.md": t("06", "Explain it"),
	});
	const config = validateConfig({
		defaultType: "code",
		routing: { code: { tier: "standard" }, docs: { tier: "standard" } },
		tiers: { standard: { chain: ["prov/model-a"] } },
		review: false,
		focus: true,
	});
	const tracker = openTracker(root);
	const listed = await tracker.list();
	const lines = [];
	// Jev calls the untyped 06 docs and has no answer for the others, which take the default type.
	const classifyTicket = async (ticket) => (ticket.number === "06" ? { type: "docs", complexity: "standard" } : null);

	await dryRunFrontier({ root, tickets: listed.filter((x) => x.status === "ready-for-agent"), listed, tracker, config, classifyTicket, log: (line) => lines.push(line) });

	// 02's one pointer is its resolved blocker 01 (`- Built on: …`); this root has no CONTEXT.md.
	// 06 is off by Jev's type, as the run would skip it, never by the default type.
	assert.deepEqual(
		lines.map((line) => line.match(/ {2}focus=(.*?) {2}\S[^\n]*$/)?.[1]),
		["on · 1 pointers · skills none", "off (ticket)", "off (type docs)", 'on · nothing found · ticket value "maybe" ignored', "off (type docs)"],
	);
	assert.match(lines[4], /^f\/06 {2}type=docs \(jev\) /);
	assert.equal(existsSync(join(root, ".scratch", "f", "focus")), false, "nothing written");
});

test("a dry run's focus column names the arm the run would report: shadow and control from the config, (ticket) from a Focus line, and an ignored value on an off or failed column", async () => {
	const root = await repo({
		"f/01-base.md": "# 01: Base\n\n**Blocked by:** None (can start immediately)\n\n**Status:** resolved\n",
		"f/02-next.md": "# 02: Next\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n**Verify:** `npm test`\n",
		"f/03-on.md": t("03", "Turn it on", "**Focus:** on"),
		"f/04-shadow.md": t("04", "Watch it", "**Focus:** shadow"),
		"f/05-docs.md": t("05", "Write it", "**Type:** docs\n**Focus:** maybe"),
		"f/06-unreadable.md": t("06", "Unreadable", "**Focus:** maybe"),
	});
	const tracker = openTracker(root);
	const listed = await tracker.list();
	const tickets = listed.filter((x) => x.status === "ready-for-agent");
	const unreadable = {
		ticketHead: async (ticket) => {
			if (ticket.number === "06") throw new Error("EACCES: permission denied");
			return tracker.ticketHead(ticket);
		},
	};
	const columns = async (focus) => {
		const config = validateConfig({
			defaultType: "code",
			routing: { code: { tier: "standard" }, docs: { tier: "standard" } },
			tiers: { standard: { chain: ["prov/model-a"] } },
			review: false,
			focus,
		});
		const lines = [];
		await dryRunFrontier({ root, tickets, listed, tracker: unreadable, config, log: (line) => lines.push(line) });
		return lines.map((line) => line.match(/ {2}focus=(.*?) {2}\S[^\n]*$/)?.[1]);
	};
	// 02's one pointer is its resolved blocker 01; a ticket's own on or shadow wins over the config's
	// arm and its sample, and says so.
	const byTicket = ["on (ticket) · nothing found", "shadow (ticket) · nothing found", 'off (type docs) · ticket value "maybe" ignored', 'failed (EACCES: permission denied) · ticket value "maybe" ignored'];

	assert.deepEqual(await columns({ enabled: true, shadow: true }), ["shadow · 1 pointers · skills none", ...byTicket]);
	assert.deepEqual(await columns({ enabled: true, sample: 0 }), ["control · 1 pointers · skills none", ...byTicket]);
	assert.equal(existsSync(join(root, ".scratch", "f", "focus")), false, "nothing written");
});

test("run --dry-run's focus column counts an ADR and picks a configured skill group, both read from the --dir repo", async () => {
	const root = await repo({
		"f/01-code.md": t("01", "Cooldown store", "**Type:** code\n\n**What to build:** make the cooldown store survive a provider limit handoff."),
	});
	await mkdir(join(root, "docs", "adr"), { recursive: true });
	await writeFile(join(root, "docs", "adr", "0001-cooldown-store.md"), "# Cooldown store for provider limit handoff\n\nThe cooldown store records provider limit handoff windows.\n");
	// A skill source relative to the repo, which is not the CLI's working directory.
	await mkdir(join(root, ".agents", "skills", "tdd"), { recursive: true });
	await writeFile(join(root, ".agents", "skills", "tdd", "SKILL.md"), "---\nname: tdd\ndescription: Cooldown store testing for provider limit handoff\n---\n");
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);
	const path = join(root, ".shiftwork", "shiftwork.json");
	const config = JSON.parse(await readFile(path, "utf8"));
	Object.assign(config, { focus: true, review: false, skillSources: { tdd: ".agents/skills/tdd" }, skillGroups: { core: ["tdd"] } });
	await writeFile(path, JSON.stringify(config));

	const { stdout } = await exec(["run", "--dry-run", "--dir", root]);

	// The one pointer is the ADR (this root has no CONTEXT.md); the skill group is the catalog's.
	assert.match(stdout, /f\/01 {2}type=code {2}tier=standard {2}model=prov\/model-a {2}thinking=medium {2}budget=[^\n]* {2}focus=on · 1 pointers · skills core {2}Cooldown store\n/);
	assert.equal(existsSync(join(root, ".scratch", "f", "focus")), false, "nothing written");
});

test("a dry run's focus column says failed for a ticket it cannot read, and every ticket's line still prints", async () => {
	const root = await repo({
		"f/01-a.md": t("01", "Unreadable", "**Type:** code"),
		"f/02-b.md": t("02", "Fine", "**Type:** code"),
	});
	const config = validateConfig({
		defaultType: "code",
		routing: { code: { tier: "standard" } },
		tiers: { standard: { chain: ["prov/model-a"] } },
		review: false,
		focus: true,
	});
	const tracker = openTracker(root);
	const listed = await tracker.list();
	// A head that cannot be read fails that ticket's column alone, with the error's first line and,
	// as in the runner's report line, a home directory path starting with `~`.
	const unreadable = {
		ticketHead: async (ticket) => {
			if (ticket.number === "01") throw new Error(`EACCES: permission denied, open '${join(homedir(), "notes", "01.md")}'\nmore detail`);
			return tracker.ticketHead(ticket);
		},
	};
	const lines = [];

	await dryRunFrontier({ root, tickets: listed, listed, tracker: unreadable, config, log: (line) => lines.push(line) });

	assert.equal(lines.length, 2);
	assert.match(lines[0], /^f\/01 {2}type=code {2}[^\n]* {2}focus=failed \(EACCES: permission denied, open '~\/notes\/01\.md'\) {2}Unreadable$/);
	assert.match(lines[1], /^f\/02 {2}type=code {2}[^\n]* {2}focus=on · nothing found {2}Fine$/);

	// As in the runner's report line, a reason over 200 characters is cut to 200, ending in `…`, and
	// an empty one says `unknown error`.
	const long = `EIO: i/o error, read '${"x".repeat(240)}'`;
	const odd = {
		ticketHead: async (ticket) => {
			throw new Error(ticket.number === "01" ? long : "");
		},
	};
	const reasons = [];

	await dryRunFrontier({ root, tickets: listed, listed, tracker: odd, config, log: (line) => reasons.push(line) });

	assert.equal(reasons.length, 2);
	assert.equal(reasons[0].match(/ {2}focus=(.*?) {2}Unreadable$/)?.[1], `failed (${long.slice(0, 199)}…)`);
	assert.match(reasons[1], /^f\/02 {2}type=code {2}[^\n]* {2}focus=failed \(unknown error\) {2}Fine$/);

	// An ADR directory that cannot be read (a symlink to itself) fails every ticket's column, with
	// the path made repo-relative; every line still prints.
	await mkdir(join(root, "docs"));
	await symlink("adr", join(root, "docs", "adr"));
	const loop = [];

	await dryRunFrontier({ root, tickets: listed, listed, tracker, config, log: (line) => loop.push(line) });

	assert.equal(loop.length, 2);
	assert.match(loop[0], /^f\/01 {2}type=code {2}[^\n]* {2}focus=failed \(ELOOP: [^\n]*, scandir 'docs\/adr'\) {2}Unreadable$/);
	assert.match(loop[1], /^f\/02 {2}type=code {2}[^\n]* {2}focus=failed \(ELOOP: [^\n]*, scandir 'docs\/adr'\) {2}Fine$/);
	assert.equal(existsSync(join(root, ".scratch", "f", "focus")), false, "nothing written");

	// A waiting route (every model cooling) prints no columns, and its focus is never read: no head is asked for.
	let heads = 0;
	const counted = {
		ticketHead: async () => {
			heads++;
			throw new Error("EACCES: permission denied");
		},
	};
	const waiting = [];

	await dryRunFrontier({ root, tickets: listed, listed, tracker: counted, config, cooldowns: [{ provider: "prov", until: "2099-01-01T00:00:00.000Z" }], log: (line) => waiting.push(line) });

	assert.deepEqual(waiting, ["f/01  wait until 2099-01-01T00:00:00.000Z  Unreadable", "f/02  wait until 2099-01-01T00:00:00.000Z  Fine"]);
	assert.equal(heads, 0, "no focus read for a waiting route");
});

test("a dry run's focus column without a tracker reads the ticket's own file as its head", async () => {
	const root = await repo({ "f/01-a.md": t("01", "Build it", "**Type:** code\n\n**What to build:** change `src/a.js` for the schema.") });
	await mkdir(join(root, "src"));
	await writeFile(join(root, "src", "a.js"), "export const a = 1;\n");
	const config = validateConfig({
		defaultType: "code",
		routing: { code: { tier: "standard" } },
		tiers: { standard: { chain: ["prov/model-a"] } },
		review: false,
		focus: true,
	});
	const listed = await openTracker(root).list();
	const lines = [];

	await dryRunFrontier({ root, tickets: listed, listed, config, log: (line) => lines.push(line) });

	// Its one pointer is `- Read: src/a.js — named in the ticket`, from the file's text. This root
	// has no CONTEXT.md.
	assert.equal(lines.length, 1);
	assert.match(lines[0], /^f\/01 {2}type=code {2}[^\n]* {2}focus=on · 1 pointers · skills none {2}Build it$/);
	assert.equal(existsSync(join(root, ".scratch", "f", "focus")), false, "nothing written");
});

test("collectDryRunLines gives the focus column the tickets the tracker lists: a resolved blocker outside the frontier is a pointer", async () => {
	const root = await repo({
		"f/01-base.md": "# 01: Base\n\n**Blocked by:** None (can start immediately)\n\n**Status:** resolved\n",
		"f/02-next.md": "# 02: Next\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n**Verify:** `npm test`\n**Type:** code\n",
		// Another feature's resolved 01: features reuse numbers, and as in the run it is not 02's blocker.
		"g/01-other.md": "# 01: Other\n\n**Blocked by:** None (can start immediately)\n\n**Status:** resolved\n",
	});
	const config = validateConfig({
		defaultType: "code",
		routing: { code: { tier: "standard" } },
		tiers: { standard: { chain: ["prov/model-a"] } },
		review: false,
		focus: true,
	});
	const agentDir = await mkdtemp(join(tmpdir(), "sw-agent-"));

	const lines = await collectDryRunLines(root, { config, agentDir });

	// The frontier is 02 alone; its one pointer is `- Built on: …/01-base.md`, which only the listed
	// tickets hold, and never g's 01. This root has no CONTEXT.md.
	assert.equal(lines.length, 1);
	assert.match(lines[0], /^f\/02 {2}type=code {2}tier=standard {2}model=prov\/model-a {2}[^\n]* {2}focus=on · 1 pointers · skills none {2}Next$/);
	assert.equal(existsSync(join(root, ".scratch", "f", "focus")), false, "nothing written");
});

test("collectDryRunLines gives the focus column the tracker's head: an OpenSpec item's focus reads its tasks.md line, and writes nothing", async () => {
	// An OpenSpec repo (no .scratch/): the item's path is the change's runner-owned `.shiftwork.md`,
	// which does not exist before a claim, so only the tracker's `ticketHead` gives a head (§3.10).
	const root = await mkdtemp(join(tmpdir(), "sw-openspec-"));
	const change = join(root, "openspec", "changes", "add-auth");
	await mkdir(change, { recursive: true });
	await writeFile(join(change, "tasks.md"), "# Tasks\n\n## 1. Schema\n\n- [ ] 1.1 Change `src/a.js` for the schema\n");
	await writeFile(join(change, "proposal.md"), "# Proposal\n\nAdd auth.\n");
	await mkdir(join(root, "src"));
	await writeFile(join(root, "src", "a.js"), "export const a = 1;\n");
	const config = validateConfig({
		defaultType: "code",
		routing: { code: { tier: "standard" } },
		tiers: { standard: { chain: ["prov/model-a"] } },
		review: false,
		focus: true,
	});
	const agentDir = await mkdtemp(join(tmpdir(), "sw-agent-"));

	const lines = await collectDryRunLines(root, { config, agentDir });

	// Its one pointer is `- Read: src/a.js — named in the ticket`, from the item's own line.
	assert.equal(lines.length, 1);
	assert.match(lines[0], /^add-auth\/1\.1 {2}type=code \(default\) {2}[^\n]* {2}focus=on · 1 pointers · skills none {2}Change `src\/a\.js` for the schema$/);
	assert.equal(existsSync(join(change, ".shiftwork.md")), false, "no .shiftwork.md is written");
	assert.equal(existsSync(join(change, ".shiftwork-focus")), false, "no focus file is written");
});

test("formatDryRunLine takes its columns as { review, dual, focus, advisor }, in that order, each left out when undefined", () => {
	const ticket = { feature: "f", number: "01", type: "code", title: "Build it" };
	const route = { type: "code", tier: "standard", model: "prov/m", thinking: "low" };
	const line = "f/01  type=code  tier=standard  model=prov/m  thinking=low  budget=-";
	assert.equal(
		formatDryRunLine(ticket, route, { advisor: "premium after verifyFailed", focus: "on · 2 pointers · skills core", dual: "a + b → merge p", review: "no" }),
		`${line}  review=no  dual=a + b → merge p  focus=on · 2 pointers · skills core  advisor=premium after verifyFailed  Build it`,
	);
	assert.equal(formatDryRunLine(ticket, route, { focus: "shadow · nothing found" }), `${line}  focus=shadow · nothing found  Build it`);
	assert.equal(formatDryRunLine(ticket, route, {}), `${line}  Build it`);
	assert.equal(formatDryRunLine(ticket, route, { review: "premium", focus: undefined }), formatDryRunLine(ticket, route, "premium"));
	assert.equal(formatDryRunLine(ticket, { ...route, wait: Date.parse("2026-01-01T00:00:00Z") }, { focus: "on · 1 pointers · skills none" }), "f/01  wait until 2026-01-01T00:00:00.000Z  Build it");
});

test("run says at start that reviews are off in the config", async () => {
	const root = await repo({ "f/01-git.md": t("01", "Commit it", "**Type:** git") });
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);
	const path = join(root, ".shiftwork", "shiftwork.json");
	const config = JSON.parse(await readFile(path, "utf8"));
	config.review = false;
	await writeFile(path, JSON.stringify(config));

	const { stdout } = await exec(["run", "--dry-run", "--dir", root]);

	assert.match(stdout, /shiftwork: review off \(config\)/);
	assert.doesNotMatch(stdout, /review=/);
});

test("formatDryRunLine shows the review tier, no, or nothing when reviews are off", () => {
	const route = { type: "code", tier: "standard", model: "prov/m", thinking: "low" };
	const line = "type=code  tier=standard  model=prov/m  thinking=low  budget=-";
	assert.equal(
		formatDryRunLine({ feature: "f", number: "01", title: "Build it", type: "code" }, route, "premium"),
		`f/01  ${line}  review=premium  Build it`,
	);
	assert.equal(
		formatDryRunLine({ feature: "f", number: "02", title: "Build it", type: "code" }, route, "no"),
		`f/02  ${line}  review=no  Build it`,
	);
	assert.equal(
		formatDryRunLine({ feature: "f", number: "03", title: "Build it", type: "code" }, route),
		`f/03  ${line}  Build it`,
	);
});

test("dualColumn names the two candidates and the merge tier of a dual ticket, nothing otherwise", () => {
	const ticket = { feature: "f", number: "01", type: "code", dual: "yes" };
	const route = { type: "code" };
	assert.equal(dualColumn({ dual: { models: ["grok:grok-4.6", "claude:haiku"], mergeTier: "premium" } }, ticket, route), "grok:grok-4.6 + claude:haiku → merge premium");
	assert.equal(dualColumn({ dual: { enabled: true, tiers: ["standard", "premium"] } }, { ...ticket, dual: undefined }, route), "tiers standard + premium → merge review tier");
	assert.equal(dualColumn({ dual: { enabled: true } }, { ...ticket, dual: undefined }, route), "usual route + next provider → merge review tier");
	assert.equal(dualColumn({}, { ...ticket, dual: undefined }, route), undefined);
	assert.equal(dualColumn({ dual: { enabled: true } }, { ...ticket, type: "plan", dual: undefined }, route), undefined);
	assert.match(formatDryRunLine({ feature: "f", number: "01", type: "code", title: "T" }, { type: "code", tier: "s", model: "m", thinking: "low" }, undefined, "a + b → merge p"), /  dual=a \+ b → merge p  T$/);
});

test("init ends with numbered next steps: the first ticket's file when the repo has no tracker yet", async () => {
	const fresh = await repo({});
	const { stdout } = await exec(["init", "--dir", fresh, "--model", "prov/model-a"]);
	const next = stdout.slice(stdout.indexOf("\nNext:"));
	assert.match(next, /1\. Write the first ticket to \.scratch\/<feature>\/issues\/01-<slug>\.md:/);
	assert.match(next, /\*\*Status:\*\* ready-for-agent\n +\*\*Verify:\*\* `<a command that passes/);
	assert.match(next, /2\. "shiftwork run --dry-run" shows the route it would take and spends nothing\./);
	assert.match(next, /3\. "shiftwork run" works the ready tickets; "shiftwork tui" shows them live\./);
	assert.doesNotMatch(next, /CHANGE-ME/);

	// Without --model the models come first; with tickets already there, no template.
	const tracked = await repo({ "f/01-code.md": t("01", "Build it") });
	const second = (await exec(["init", "--dir", tracked])).stdout;
	const steps = second.slice(second.indexOf("\nNext:"));
	assert.match(steps, /1\. Replace the CHANGE-ME models in /);
	assert.match(steps, /2\. "shiftwork status" lists the tickets; "shiftwork run --dry-run" shows the route of each ready one and spends nothing\./);
	assert.doesNotMatch(steps, /Write the first ticket/);
});

test("run --dry-run marks a ticket with no Verify line verify=manual and explains it once", async () => {
	const root = await repo({
		"f/01-checked.md": t("01", "Checked"),
		"f/02-bare.md": bare("02", "Bare"),
		"f/03-bare.md": bare("03", "Bare too"),
	});
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);
	const lines = (await exec(["run", "--dry-run", "--dir", root])).stdout.trimEnd().split("\n");
	assert.match(lines.find((line) => line.startsWith("f/01")), / {2}review=premium \(before land\) {2}Checked$/);
	assert.match(lines.find((line) => line.startsWith("f/02")), / {2}verify=manual {2}Bare$/);
	assert.match(lines.find((line) => line.startsWith("f/03")), / {2}verify=manual {2}Bare too$/);
	assert.equal(
		lines.at(-1),
		"verify=manual (f/02, f/03): no Verify commands, so the shift ends needs-info for a human to check; add a **Verify:** `<command>` line to the ticket to let it resolve by itself",
	);
	assert.equal(lines.filter((line) => line.startsWith("verify=manual")).length, 1);
});

test("run --dry-run --ticket plans that one ticket with its Verify commands, and is refused like the run would be", async () => {
	const root = await repo({
		"f/01-base.md": t("01", "Base"),
		"f/02-next.md": "# 02: Next\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n**Verify:** `npm test`\n",
		"g/01-other.md": t("01", "Other"),
	});
	await exec(["init", "--dir", root, "--model", "prov/model-a"]);

	const one = (await exec(["run", "--dry-run", "--ticket", "f/01", "--dir", root])).stdout;
	assert.match(one, /^f\/01 {2}type=code \(default\) .* {2}Base\n {2}verify: npm test\n/m);
	assert.doesNotMatch(one, /g\/01|f\/02/, "the other tickets are not in the plan of this run");

	const blocked = await exec(["run", "--dry-run", "--ticket", "f/02", "--dir", root]).catch((error) => error);
	assert.equal(blocked.code, 1);
	assert.match(blocked.stderr, /--ticket f\/02 is not on the frontier: blocked by 01/);
	assert.doesNotMatch(blocked.stdout, /f\/01 {2}type=/);

	const missing = await exec(["run", "--dry-run", "--ticket", "f/99", "--dir", root]).catch((error) => error);
	assert.equal(missing.code, 1);
	assert.match(missing.stderr, /--ticket f\/99 is not on the frontier: no such ticket/);

	// --feature narrows the plan the same way the run would.
	const feature = (await exec(["run", "--dry-run", "--feature", "g", "--dir", root])).stdout;
	assert.match(feature, /^g\/01 {2}/m);
	assert.doesNotMatch(feature, /^f\/0/m);
});

test("run --dry-run on an empty frontier says why nothing is ready", async () => {
	const none = await repo({});
	await exec(["init", "--dir", none, "--model", "prov/model-a"]);
	const empty = (await exec(["run", "--dry-run", "--dir", none])).stdout;
	assert.match(empty, /Nothing to do: the frontier is empty\.\n {2}No tickets yet\. Write the first one to \.scratch\/<feature>\/issues\/01-<slug>\.md:/);

	const waiting = await repo({
		"f/01-ask.md": "# 01: Ask\n\n**Blocked by:** None (can start immediately)\n\n**Status:** needs-info\n",
		"f/02-next.md": "# 02: Next\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n**Verify:** `npm test`\n",
	});
	await exec(["init", "--dir", waiting, "--model", "prov/model-a"]);
	const blocked = (await exec(["run", "--dry-run", "--dir", waiting])).stdout;
	assert.match(blocked, /Nothing to do: the frontier is empty\./);
	assert.match(blocked, /1 waits for a blocker: f\/02 ← 01 \(needs-info\)\. It starts once the blocker is resolved\./);
	assert.match(blocked, /1 needs your answer \(needs-info\): f\/01\./);

	const done = await repo({ "f/01-done.md": "# 01: Done\n\n**Blocked by:** None (can start immediately)\n\n**Status:** resolved\n" });
	await exec(["init", "--dir", done, "--model", "prov/model-a"]);
	assert.match((await exec(["run", "--dry-run", "--dir", done])).stdout, /Nothing to do: the frontier is empty\.\n {2}The one ticket is resolved\./);
});

test("every command answers --help with its own help and exit 0", async () => {
	for (const command of ["status", "init", "feature", "tickets", "run", "github", "graph", "skills", "reflect", "migrate"]) {
		for (const flag of ["--help", "-h"]) {
			const { stdout, stderr } = await exec([command, flag]);
			assert.equal(stderr, "", `${command} ${flag}`);
			assert.match(stdout, new RegExp(`^shiftwork ${command}\\n\\nUsage:\\n {2}shiftwork ${command}`), `${command} ${flag} starts with its own usage`);
			assert.match(stdout, /"shiftwork --help" lists every command\.|Run options:/, `${command} ${flag}`);
		}
	}
	// The command's own lines only: status' help does not carry the run options or another command.
	const status = (await exec(["status", "--help"])).stdout;
	assert.doesNotMatch(status, /shiftwork init|--parallel/);
	assert.match((await exec(["run", "--help"])).stdout, /--dry-run +Print the route of each frontier ticket; spend nothing\. With\n +--ticket or --feature: only that ticket/);
});
