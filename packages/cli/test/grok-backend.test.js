import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createGrokBackend, createGrokMapper } from "../src/grok-backend.js";

async function withFakeGrok(script) {
	const binDir = await mkdtemp(join(tmpdir(), "sw-grok-bin-"));
	const grokPath = join(binDir, "grok");
	await writeFile(
		grokPath,
		`#!/usr/bin/env node
const script = ${JSON.stringify(script)};
for (const line of script) console.log(JSON.stringify(line));
`,
	);
	await chmod(grokPath, 0o755);
	return { binDir, cleanup: () => rm(binDir, { recursive: true, force: true }) };
}

async function shiftWith({ script, env = {}, route = { model: "grok-4.7" }, skills = { paths: [], preload: [], restricted: false } } = {}) {
	const cwd = await mkdtemp(join(tmpdir(), "sw-grok-"));
	const { binDir, cleanup } = await withFakeGrok(script);
	const backend = createGrokBackend({ command: "grok", env: { PATH: `${binDir}:${process.env.PATH}`, ...env } });
	const shift = await backend.startShift({
		cwd,
		route: { ...route, skills },
		prompt: "Do the ticket.",
		systemPrompt: "You are a test worker.",
	});
	const events = [];
	for await (const event of shift.events) {
		events.push(event);
		if (event.type === "end") break;
	}
	await shift.close?.();
	await cleanup();
	return { cwd, events, shift };
}

const recorded = readFileSync(new URL("./fixtures/grok-stream.jsonl", import.meta.url), "utf8")
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line));

test("a recorded real Grok transcript maps to two turns, the reply text, the cost and a clean end", { timeout: 30_000 }, async () => {
	const { events } = await shiftWith({ script: recorded });

	const turns = events.filter((e) => e.type === "turn");
	assert.equal(turns.length, 2, "one turn per assistant message (usage event), not per line");
	assert.deepEqual(turns[0].usage, { input: 20636, output: 83, totalTokens: 20719 }, "input includes cache; reasoning is already inside output");
	assert.deepEqual(turns[1].usage, { input: 20748, output: 20, totalTokens: 20768 });
	assert.ok(events.some((e) => e.type === "text" && /create `hello\.txt`/.test(e.text)), "first assistant message reassembled from chunks");
	assert.ok(events.some((e) => e.type === "text" && /DONE/.test(e.text)));
	assert.deepEqual(events.find((e) => e.type === "cost"), { type: "cost", costUsd: 0.01633972 }, "cost reported once, at the end");
	assert.ok(events.some((e) => e.type === "context" && e.tokens === 20636));
	assert.deepEqual(events.at(-1), { type: "end", stopReason: "stop" });
	assert.equal(events.filter((e) => e.type === "end").length, 1);
});

test("a plan-limit error cools grok and is reported as an error event", { timeout: 30_000 }, async () => {
	const { events } = await shiftWith({
		script: [{ type: "error", message: "You hit your weekly limit. Upgrade to a higher tier for more usage." }],
	});

	const error = events.find((e) => e.type === "error");
	assert.ok(error);
	assert.match(error.message, /weekly limit/i);
	const { classifyError } = await import("../src/core/index.js");
	assert.equal(classifyError(error.message)?.kind, "usage");
	assert.deepEqual(events.at(-1), { type: "end", stopReason: "error" }, "grok exits 0 even on a fatal error");
});

test("a missing grok binary returns an error shift that ends immediately", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-grok-missing-"));
	const emptyBin = await mkdtemp(join(tmpdir(), "sw-empty-bin-"));
	const backend = createGrokBackend({ command: "grok", env: { PATH: emptyBin } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "grok-4.7", skills: { paths: [], preload: [], restricted: false } },
		prompt: "Do the ticket.",
		systemPrompt: "You are a test worker.",
	});
	const events = [];
	for await (const event of shift.events) {
		events.push(event);
		if (event.type === "end") break;
	}

	assert.ok(events.some((e) => e.type === "error" && /command not found/.test(e.message)));
	assert.deepEqual(events.at(-1), { type: "end", stopReason: "error" });
	assert.ok(shift.warnings.some((w) => /not available/.test(w)));
});

/** Runs a shift against a fake grok that records its arguments; returns the `-p` prompt, the `--rules` text and all args. */
async function recordedRun({ cwd, skills = { paths: [], preload: [], restricted: false }, systemPrompt = "Worker prompt.", prompt = "Do the ticket.", thinking, model = "grok-4.7", modelsCache }) {
	const binDir = await mkdtemp(join(tmpdir(), "sw-grok-bin-"));
	const grokPath = join(binDir, "grok");
	await writeFile(
		grokPath,
		`#!/usr/bin/env node
require("fs").writeFileSync(process.env.SHIFTWORK_RECORD_ARGS ?? "missing", JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: "usage", usage: { input_tokens: 1, output_tokens: 1 } }));
`,
	);
	await chmod(grokPath, 0o755);

	const record = join(cwd, "shiftwork-args.json");
	const backend = createGrokBackend({ command: "grok", modelsCache, env: { PATH: `${binDir}:${process.env.PATH}`, SHIFTWORK_RECORD_ARGS: record } });
	const shift = await backend.startShift({ cwd, route: { model, skills, thinking }, systemPrompt, prompt });
	for await (const event of shift.events) {
		if (event.type === "end") break;
	}
	await shift.close?.();
	await rm(binDir, { recursive: true, force: true });
	const args = JSON.parse(await readFile(record, "utf8"));
	const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
	return { args, prompt: after("-p"), rules: after("--rules") };
}

test("the worker prompt and preloaded skills go to grok's system prompt (--rules); -p is only the ticket", { timeout: 30_000 }, async () => {
	const skill = await mkdtemp(join(tmpdir(), "sw-grok-skill-"));
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), "---\nname: alpha\n---\nAlpha preloaded body.");

	const cwd = await mkdtemp(join(tmpdir(), "sw-grok-preload-"));
	const { prompt, rules } = await recordedRun({ cwd, skills: { paths: [skill], preload: [skill], restricted: true } });
	assert.match(rules, /Worker prompt\./);
	assert.match(rules, /Alpha preloaded body\./);
	assert.equal(prompt, "Do the ticket.");
});

test("AGENTS.md in the cwd lands in --rules after the worker prompt", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-grok-agents-"));
	await writeFile(join(cwd, "AGENTS.md"), "The project codeword is PELICAN.");

	const { rules, prompt } = await recordedRun({ cwd });
	const worker = rules.indexOf("Worker prompt.");
	const instructions = rules.indexOf("# Project instructions (AGENTS.md)");
	const codeword = rules.indexOf("The project codeword is PELICAN.");
	assert.ok(worker >= 0 && instructions > worker && codeword > instructions, rules);
	assert.ok(!prompt.includes("PELICAN"), prompt);
});

test("CLAUDE.md is used when AGENTS.md is absent, and a line that is exactly @<path> expands one level deep", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-grok-claude-"));
	await writeFile(join(cwd, "CLAUDE.md"), "@NOTES.md");
	await writeFile(join(cwd, "NOTES.md"), "Nested instructions.");

	const { rules } = await recordedRun({ cwd });
	assert.match(rules, /# Project instructions \(CLAUDE\.md\)/);
	assert.match(rules, /Nested instructions\./);
	assert.ok(!rules.includes("@NOTES.md"), rules);
});

test("a CLAUDE.md @import that is missing is kept as a line, and no instruction files leaves only the worker prompt", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-grok-none-"));
	const bare = await recordedRun({ cwd });
	assert.equal(bare.rules, "Worker prompt.");

	await writeFile(join(cwd, "CLAUDE.md"), "@AGENTS.md");
	const dangling = await recordedRun({ cwd });
	assert.match(dangling.rules, /# Project instructions \(CLAUDE\.md\)\n\n@AGENTS\.md/);
});

test("thinking becomes --reasoning-effort, clamped to the levels the model offers", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-grok-effort-"));
	const modelsCache = join(cwd, "models_cache.json");
	const menu = (ids) => ({ info: { supports_reasoning_effort: true, reasoning_efforts: ids.map((id) => ({ id, value: id })) } });
	await writeFile(modelsCache, JSON.stringify({ models: { "grok-4.7": menu(["xhigh", "high", "medium", "low"]), "grok-4.5": menu(["high", "medium", "low"]) } }));
	const effort = async (thinking, model = "grok-4.7") => {
		const { args } = await recordedRun({ cwd, thinking, model, modelsCache });
		return args.includes("--reasoning-effort") ? args[args.indexOf("--reasoning-effort") + 1] : undefined;
	};
	assert.equal(await effort("medium"), "medium");
	assert.equal(await effort("minimal"), "low");
	assert.equal(await effort("off"), "low");
	assert.equal(await effort("max"), "xhigh");
	assert.equal(await effort("xhigh", "grok-4.5"), "high");
	assert.equal(await effort("medium", "grok-unknown"), undefined, "a model not in the cache gets grok's default");
	assert.equal(await effort(undefined), undefined);
});

test("restricted skills are delivered as symlinks in .agents/skills, and nothing of them is left when the shift ends", { timeout: 30_000 }, async () => {
	const skill = await mkdtemp(join(tmpdir(), "sw-grok-link-skill-"));
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), "Skill body.");

	const cwd = await mkdtemp(join(tmpdir(), "sw-grok-links-"));
	const binDir = await mkdtemp(join(tmpdir(), "sw-grok-bin-"));
	const grokPath = join(binDir, "grok");
	await writeFile(
		grokPath,
		`#!/usr/bin/env node
for (const n of require("fs").readdirSync(".agents/skills")) require("fs").copyFileSync(".agents/skills/" + n + "/SKILL.md", "seen-skill.md");
console.log(JSON.stringify({ type: "usage", usage: { input_tokens: 1, output_tokens: 1 } }));
`,
	);
	await chmod(grokPath, 0o755);

	const { execFileSync } = await import("node:child_process");
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
	execFileSync("git", ["config", "user.name", "Test"], { cwd });

	const backend = createGrokBackend({ command: "grok", env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "grok-4.7", skills: { paths: [skill], preload: [], restricted: true } },
		prompt: "Do the ticket.",
		systemPrompt: "sys",
	});
	for await (const event of shift.events) {
		if (event.type === "end") break;
	}
	await shift.close?.();

	const symlinkPath = join(cwd, ".agents", "skills", basename(skill));
	assert.equal(await readFile(join(cwd, "seen-skill.md"), "utf8"), "Skill body.", "the agent saw the skill through the link");
	assert.ok(!existsSync(symlinkPath), "the link is removed when the shift ends");
	const exclude = await readFile(join(cwd, ".git", "info", "exclude"), "utf8");
	assert.doesNotMatch(exclude, /\.agents\/skills|shiftwork/, "the shift's exclude lines go with the link");
});

test("the Grok mapper counts one turn per usage event, flushes text and ignores noise", () => {
	const map = createGrokMapper();
	assert.deepEqual(map({ type: "available_commands", tools: ["write"], commands: [] }), []);
	assert.deepEqual(map({ type: "tool_call", toolCallId: "t1", toolName: "write" }), [{ type: "tool", name: "write", input: "" }]);
	assert.deepEqual(map({ type: "text", data: "Hel" }), []);
	assert.deepEqual(map({ type: "text", data: "lo" }), []);
	assert.deepEqual(map({ type: "usage", usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, reasoning_tokens: 2 } }), [
		{ type: "text", text: "Hello" },
		{ type: "turn", model: undefined, usage: { input: 160, output: 5, totalTokens: 165 }, costUsd: 0 },
		{ type: "context", tokens: 160 },
	]);
	assert.deepEqual(map({ type: "error", message: "You hit your weekly limit." }), [{ type: "error", message: "You hit your weekly limit." }]);
	assert.deepEqual(map({ type: "end", stopReason: "end_turn", num_turns: 1, total_cost_usd: 0.01 }), [
		{ type: "cost", costUsd: 0.01 },
		{ type: "end", stopReason: "stop" },
	]);
	assert.deepEqual(map.flush(), []);
});

test("the recorded run's turns add up to grok's own total: reasoning tokens are not counted on top of output", () => {
	const map = createGrokMapper();
	const turns = recorded.flatMap((event) => map(event)).filter((e) => e.type === "turn");
	const end = recorded.at(-1);
	// 17832 input + 23552 cache read + 103 output; the 63 reasoning tokens are part of the 103.
	assert.equal(end.usage.total_tokens, 41487);
	assert.equal(end.usage.reasoning_tokens, 63);
	assert.equal(
		turns.reduce((sum, turn) => sum + turn.usage.totalTokens, 0),
		41487,
	);
	assert.equal(
		turns.reduce((sum, turn) => sum + turn.usage.output, 0),
		end.usage.output_tokens,
	);
});

const live = process.env.SHIFTWORK_LIVE_GROK === "1" ? test : test.skip;

live(
	"a live grok probe reports availability",
	{ timeout: 120_000 },
	async () => {
		const backend = createGrokBackend();
		const available = await backend.probe("grok-4.7");
		assert.equal(typeof available, "boolean");
	},
);

live(
	"a live grok shift reads the project's AGENTS.md and answers the codeword",
	{ timeout: 180_000 },
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "sw-grok-live-agents-"));
		await writeFile(join(cwd, "AGENTS.md"), "The project codeword is PELICAN.");
		const backend = createGrokBackend();
		const shift = await backend.startShift({
			cwd,
			route: { model: "grok-4.7", skills: { paths: [], preload: [], restricted: false } },
			prompt: "What is the project codeword? Reply with the codeword only.",
			systemPrompt: "You are a test worker.",
		});
		const events = [];
		for await (const event of shift.events) {
			events.push(event);
			if (event.type === "end") break;
		}
		await shift.close?.();
		const text = events.filter((e) => e.type === "text").map((e) => e.text).join("");
		assert.match(text, /PELICAN/, text);
	},
);

live(
	"a live grok shift runs a tiny prompt and emits a turn",
	{ timeout: 180_000 },
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "sw-grok-live-"));
		const backend = createGrokBackend();
		const shift = await backend.startShift({
			cwd,
			route: { model: "grok-4.7", skills: { paths: [], preload: [], restricted: false } },
			prompt: "Reply with exactly: OK",
			systemPrompt: "You are a test worker.",
		});
		const events = [];
		for await (const event of shift.events) {
			events.push(event);
			if (event.type === "end") break;
		}
		await shift.close?.();
		assert.ok(events.some((e) => e.type === "turn"), `expected a turn event, got ${JSON.stringify(events)}`);
		assert.deepEqual(events.at(-1), { type: "end", stopReason: "stop" });
	},
);

test("in a git worktree, skill links are excluded through git's real exclude file, and a path that was already there is left alone", { timeout: 30_000 }, async () => {
	const { execFileSync } = await import("node:child_process");
	const git = (args, cwd) => execFileSync("git", args, { cwd, stdio: "ignore" });
	const skills = await mkdtemp(join(tmpdir(), "sw-grok-wt-skills-"));
	const granted = join(skills, "granted");
	await mkdir(granted, { recursive: true });
	await writeFile(join(granted, "SKILL.md"), "Granted body.");
	// A granted skill whose name collides with a file the repo itself tracks.
	const owned = join(skills, "owned");
	await mkdir(owned, { recursive: true });
	await writeFile(join(owned, "SKILL.md"), "Shiftwork's copy.");
	// A granted skill the user has already linked themselves, to the very same directory.
	const linked = join(skills, "linked");
	await mkdir(linked, { recursive: true });
	await writeFile(join(linked, "SKILL.md"), "Linked body.");

	const repo = await mkdtemp(join(tmpdir(), "sw-grok-wt-repo-"));
	git(["init", "-q"], repo);
	git(["config", "user.email", "test@example.com"], repo);
	git(["config", "user.name", "Test"], repo);
	await mkdir(join(repo, ".agents", "skills"), { recursive: true });
	await writeFile(join(repo, ".agents", "skills", "owned"), "repo-owned\n");
	git(["add", "."], repo);
	git(["commit", "-q", "-m", "init"], repo);
	const cwd = join(repo, "..", `${basename(repo)}-wt`);
	git(["worktree", "add", "-q", cwd, "-b", "wt"], repo);
	const { readlink, symlink } = await import("node:fs/promises");
	await symlink(linked, join(cwd, ".agents", "skills", "linked"));

	const binDir = await mkdtemp(join(tmpdir(), "sw-grok-bin-"));
	await writeFile(join(binDir, "grok"), `#!/bin/sh\ncp .agents/skills/granted/SKILL.md seen-granted.md\ncp "${join(repo, ".git", "info", "exclude")}" seen-exclude\nexit 0\n`);
	await chmod(join(binDir, "grok"), 0o755);
	const backend = createGrokBackend({ command: "grok", env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "grok-4.7", skills: { paths: [granted, owned, linked], preload: [], restricted: true } },
		prompt: "Do the ticket.",
		systemPrompt: "sys",
	});
	for await (const event of shift.events) {
		if (event.type === "end") break;
	}
	await shift.close?.();

	const during = await readFile(join(cwd, "seen-exclude"), "utf8");
	assert.match(during, /^\/\.agents\/skills\/granted$/m, "the worktree's exclude lives in the common git dir");
	assert.doesNotMatch(during, /owned|linked/, "a path that was there before the shift gets no exclude line");
	assert.doesNotMatch(await readFile(join(repo, ".git", "info", "exclude"), "utf8"), /\.agents\/skills/, "the line is gone when the shift ends");
	assert.equal(await readFile(join(cwd, ".agents", "skills", "owned"), "utf8"), "repo-owned\n", "the repo's file is neither replaced nor removed");
	assert.equal(await readlink(join(cwd, ".agents", "skills", "linked")), linked, "the user's own link is not taken for one of ours and removed");
	assert.equal(await readFile(join(cwd, "seen-granted.md"), "utf8"), "Granted body.", "the agent saw the granted skill");
});

test("the Grok mapper turns tool_call events into tool events; updates are not new calls", () => {
	const map = createGrokMapper();
	const tools = recorded.flatMap((event) => map(event)).filter((e) => e.type === "tool");
	assert.deepEqual(tools, [{ type: "tool", name: "write", input: "/work/hello.txt" }]);

	const bash = createGrokMapper()({ type: "tool_call", toolCallId: "c1", toolName: "bash", rawInput: { command: "git status" } });
	assert.deepEqual(bash, [{ type: "tool", name: "bash", input: "git status" }]);
});

test("only the shift's own skill links are hidden from git, and info/exclude is as it was after every ending", { timeout: 60_000 }, async () => {
	const { execFileSync } = await import("node:child_process");
	const skills = await mkdtemp(join(tmpdir(), "sw-grok-ex-skills-"));
	const granted = join(skills, "granted");
	await mkdir(granted, { recursive: true });
	await writeFile(join(granted, "SKILL.md"), "Granted body.");
	const before = "# the user's own lines\n*.log\n";

	// The last command of the fake grok for each way a shift ends; the test itself ends "abort" and "close".
	for (const [ending, last] of Object.entries({ "exit 0": "exit 0", "exit 3": "exit 3", abort: "sleep 30", close: "sleep 30" })) {
		const cwd = await mkdtemp(join(tmpdir(), "sw-grok-ex-"));
		execFileSync("git", ["init", "-q"], { cwd });
		const excludeFile = join(cwd, ".git", "info", "exclude");
		await writeFile(excludeFile, before);
		// A skill of the user's (or the ticket's) own, beside the links.
		await mkdir(join(cwd, ".agents", "skills", "mine"), { recursive: true });
		await writeFile(join(cwd, ".agents", "skills", "mine", "SKILL.md"), "Mine.");

		const seen = await mkdtemp(join(tmpdir(), "sw-grok-ex-seen-"));
		const binDir = await mkdtemp(join(tmpdir(), "sw-grok-bin-"));
		await writeFile(
			join(binDir, "grok"),
			`#!/bin/sh\ncp .git/info/exclude "${seen}/exclude"\ngit status --porcelain --untracked-files=all > "${seen}/status"\ntouch "${seen}/ready"\n${last}\n`,
		);
		await chmod(join(binDir, "grok"), 0o755);
		const backend = createGrokBackend({ command: "grok", env: { PATH: `${binDir}:${process.env.PATH}` } });
		const shift = await backend.startShift({
			cwd,
			route: { model: "grok-4.7", skills: { paths: [granted], preload: [], restricted: true } },
			prompt: "Do the ticket.",
			systemPrompt: "sys",
		});
		if (ending === "abort" || ending === "close") {
			for (let i = 0; i < 400 && !existsSync(join(seen, "ready")); i++) await new Promise((resolve) => setTimeout(resolve, 25));
			await shift[ending]();
		} else {
			for await (const event of shift.events) {
				if (event.type === "end") break;
			}
			await shift.close?.();
		}

		const status = await readFile(join(seen, "status"), "utf8");
		assert.match(status, /\.agents\/skills\/mine\/SKILL\.md/, `${ending}: a skill that is not Shiftwork's link stays visible to git`);
		assert.doesNotMatch(status, /\.agents\/skills\/granted/, `${ending}: the link is hidden while the shift runs`);
		assert.match(await readFile(join(seen, "exclude"), "utf8"), /^# shiftwork shift .*\n\/\.agents\/skills\/granted$/m, `${ending}: one anchored line per link, under the shift's marker`);
		assert.equal(await readFile(excludeFile, "utf8"), before, `${ending}: the shift's lines are gone, the user's untouched`);
		assert.ok(!existsSync(join(cwd, ".agents", "skills", "granted")), `${ending}: the link is removed`);
	}
});

test("two shifts in two worktrees link the same skill: the first to end leaves the other's exclude line in place", { timeout: 60_000 }, async () => {
	const { execFileSync } = await import("node:child_process");
	const git = (args, cwd) => execFileSync("git", args, { cwd, stdio: "ignore" });
	const skills = await mkdtemp(join(tmpdir(), "sw-grok-two-skills-"));
	const granted = join(skills, "granted");
	await mkdir(granted, { recursive: true });
	await writeFile(join(granted, "SKILL.md"), "Granted body.");

	const repo = await mkdtemp(join(tmpdir(), "sw-grok-two-repo-"));
	git(["init", "-q"], repo);
	git(["config", "user.email", "test@example.com"], repo);
	git(["config", "user.name", "Test"], repo);
	git(["commit", "-q", "--allow-empty", "-m", "init"], repo);
	const exclude = () => readFile(join(repo, ".git", "info", "exclude"), "utf8").catch(() => "");
	const before = await exclude();
	const lines = async () => (await exclude()).split("\n").filter((line) => line === "/.agents/skills/granted").length;

	// A fake grok that runs until its "go" file appears, then records what git sees in its worktree.
	const binDir = await mkdtemp(join(tmpdir(), "sw-grok-bin-"));
	await writeFile(join(binDir, "grok"), '#!/bin/sh\nwhile [ ! -e "$SW_GO" ]; do sleep 0.05; done\ngit status --porcelain > "$SW_GO.status"\nexit 0\n');
	await chmod(join(binDir, "grok"), 0o755);
	const shifts = [];
	const start = async (name) => {
		const cwd = join(repo, "..", `${basename(repo)}-${name}`);
		git(["worktree", "add", "-q", cwd, "-b", name], repo);
		const go = join(await mkdtemp(join(tmpdir(), "sw-grok-two-go-")), "go");
		const backend = createGrokBackend({ command: "grok", env: { PATH: `${binDir}:${process.env.PATH}`, SW_GO: go } });
		const shift = await backend.startShift({
			cwd,
			route: { model: "grok-4.7", skills: { paths: [granted], preload: [], restricted: true } },
			prompt: "Do the ticket.",
			systemPrompt: "sys",
		});
		shifts.push(shift);
		return async function end() {
			await writeFile(go, "");
			for await (const event of shift.events) {
				if (event.type === "end") break;
			}
			await shift.close?.();
			return readFile(`${go}.status`, "utf8");
		};
	};

	try {
		const endA = await start("a");
		const endB = await start("b");
		assert.equal(await lines(), 2, "each shift has its own line");
		assert.equal(await endA(), "", "git saw nothing new in the first worktree");
		assert.equal(await lines(), 1, "the line the other shift still needs survives");
		assert.equal(await endB(), "", "the second shift's link was still hidden after the first ended");
		assert.equal(await exclude(), before, "and the file ends as it was");
	} finally {
		// A failed assertion must not leave a fake agent waiting for its "go" file.
		for (const shift of shifts) await shift.abort();
	}
});

test("a custom command: a path with a space runs, and a missing one is the 'command not found' the runner knows", { timeout: 30_000 }, async () => {
	const dir = join(await mkdtemp(join(tmpdir(), "sw-grok-space-")), "my tools");
	await mkdir(dir);
	await writeFile(join(dir, "grok"), `#!/bin/sh\necho '${JSON.stringify({ type: "usage", usage: { input_tokens: 1, output_tokens: 1 } })}'\n`);
	await chmod(join(dir, "grok"), 0o755);
	const run = async (command) => {
		const cwd = await mkdtemp(join(tmpdir(), "sw-grok-cmd-"));
		const shift = await createGrokBackend({ command }).startShift({ cwd, route: { model: "grok-4.7", skills: { paths: [], preload: [], restricted: false } }, prompt: "p", systemPrompt: "s" });
		const events = [];
		for await (const event of shift.events) events.push(event);
		return events;
	};

	const found = await run(join(dir, "grok"));
	assert.equal(found.filter((e) => e.type === "turn").length, 1, JSON.stringify(found));
	assert.deepEqual(found.at(-1), { type: "end", stopReason: "stop" });
	// The runner cools a backend whose error starts with "<its usual command>: command not found".
	const missing = await run(join(dir, "no-such-grok"));
	assert.match(missing.find((e) => e.type === "error").message, /^grok: command not found \(.*my tools\/no-such-grok\)$/);
	assert.deepEqual(missing.at(-1), { type: "end", stopReason: "error" });
});
