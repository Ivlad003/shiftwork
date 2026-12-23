import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { createCodexBackend, createCodexMapper } from "../src/codex-backend.js";

async function withFakeCodex(script) {
	const binDir = await mkdtemp(join(tmpdir(), "sw-codex-bin-"));
	const codexPath = join(binDir, "codex");
	await writeFile(
		codexPath,
		`#!/usr/bin/env node
const script = ${JSON.stringify(script)};
for (const line of script) console.log(JSON.stringify(line));
`,
	);
	await chmod(codexPath, 0o755);
	return { binDir, cleanup: () => rm(binDir, { recursive: true, force: true }) };
}

async function shiftWith({ script, env = {}, route = { model: "gpt-5.6-terra" }, skills = { paths: [], preload: [], restricted: false } } = {}) {
	const cwd = await mkdtemp(join(tmpdir(), "sw-codex-"));
	const { binDir, cleanup } = await withFakeCodex(script);
	const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}`, ...env } });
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

const recorded = readFileSync(new URL("./fixtures/codex-stream.jsonl", import.meta.url), "utf8")
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line));

test("a recorded real Codex transcript maps to one turn, the reply text and a clean end", { timeout: 30_000 }, async () => {
	const { events } = await shiftWith({ script: recorded });

	const turns = events.filter((e) => e.type === "turn");
	assert.equal(turns.length, 1, "one assistant turn");
	assert.equal(turns[0].usage.input, 30727, "input tokens from usage");
	assert.equal(turns[0].usage.output, 98, "output tokens from usage");
	assert.ok(events.some((e) => e.type === "text" && /created.*hi\.txt/i.test(e.text)));
	assert.equal(events.filter((e) => e.type === "text").length, 1, "the reply text is emitted once");
	assert.ok(!events.some((e) => e.type === "context"), "the turn's usage is summed over its model calls: not a context size");
	assert.deepEqual(events.at(-1), { type: "end", stopReason: "stop" });
	assert.equal(events.filter((e) => e.type === "end").length, 1);
});

test("a codex turn cut short still gives the text it had: the process dies, or the turn fails", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-codex-cut-"));
	const binDir = await mkdtemp(join(tmpdir(), "sw-codex-bin-"));
	// The recorded run up to its first agent_message, then a crash: no turn.completed.
	await writeFile(join(binDir, "codex"), `#!/usr/bin/env node\nfor (const line of ${JSON.stringify(recorded.slice(0, 3))}) console.log(JSON.stringify(line));\nprocess.exitCode = 1;\n`);
	await chmod(join(binDir, "codex"), 0o755);
	const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({ cwd, route: { model: "gpt-5.6-terra", skills: { paths: [], preload: [], restricted: false } }, prompt: "p", systemPrompt: "s" });
	const events = [];
	for await (const event of shift.events) events.push(event);
	assert.deepEqual(events.map((e) => e.type), ["text", "error", "end"]);
	assert.match(events[0].text, /create `hi\.txt`/);

	const map = createCodexMapper();
	map({ type: "turn.started" });
	map({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Half done." } });
	assert.deepEqual(map({ type: "turn.failed", error: { message: "usage_limit_reached" } }), [
		{ type: "text", text: "Half done." },
		{ type: "error", message: "usage_limit_reached" },
	]);
	assert.deepEqual(map.flush(), [], "the text is not given twice");
});

test("a codex shift aborted mid-turn yields that turn's text before its end", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-codex-abort-"));
	const binDir = await mkdtemp(join(tmpdir(), "sw-codex-bin-"));
	// The recorded run up to its first agent_message, then a command that is still running: no turn.completed.
	const running = { type: "item.started", item: { id: "item_1", type: "command_execution", command: "npm test", status: "in_progress" } };
	await writeFile(
		join(binDir, "codex"),
		`#!/usr/bin/env node\nfor (const line of ${JSON.stringify([...recorded.slice(0, 3), running])}) console.log(JSON.stringify(line));\nsetTimeout(() => {}, 30_000);\n`,
	);
	await chmod(join(binDir, "codex"), 0o755);
	const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({ cwd, route: { model: "gpt-5.6-terra", skills: { paths: [], preload: [], restricted: false } }, prompt: "p", systemPrompt: "s" });
	const iterator = shift.events[Symbol.asyncIterator]();
	try {
		// The tool event comes after the agent_message line: once it is here, that text is held by the mapper.
		const before = [];
		while (before.at(-1)?.type !== "tool") {
			const next = await iterator.next();
			assert.ok(!next.done, `the stream ended before a tool event: ${JSON.stringify(before)}`);
			before.push(next.value);
		}
		assert.deepEqual(before.map((e) => e.type), ["tool"], "the turn's text is held while the turn runs");

		// The runner aborts (a hard limit, STOP) and reads on, as `drainOnAbort` does.
		await shift.abort();
		const after = [];
		for (let next = await iterator.next(); !next.done; next = await iterator.next()) after.push(next.value);
		assert.deepEqual(after.map((e) => e.type), ["text", "end"]);
		assert.match(after[0].text, /create `hi\.txt`/);
		assert.deepEqual(after[1], { type: "end", stopReason: "aborted" });
	} finally {
		await shift.close();
		await rm(binDir, { recursive: true, force: true });
	}
});

test("a rate-limit error cools codex and is reported as an error event", { timeout: 30_000 }, async () => {
	const { events } = await shiftWith({
		script: [
			{ type: "error", message: '{"type":"error","status":429,"error":{"type":"rate_limit_error","message":"Rate limit reached. Please try again later."}}' },
			{ type: "turn.failed", error: { message: "Rate limit reached. Please try again later." } },
		],
	});

	const error = events.find((e) => e.type === "error");
	assert.ok(error);
	assert.match(error.message, /rate limit/i);
	const { classifyError } = await import("../src/core/index.js");
	const classified = classifyError(error.message);
	assert.equal(classified?.kind, "rate");
	assert.equal(events.at(-1).type, "end");
});

test("a usage-limit error cools codex and is reported as an error event", { timeout: 30_000 }, async () => {
	const { events } = await shiftWith({
		script: [
			{ type: "error", message: '{"type":"error","status":429,"error":{"type":"usage_limit_reached","message":"usage_limit_reached"}}' },
			{ type: "turn.failed", error: { message: "usage_limit_reached" } },
		],
	});

	const error = events.find((e) => e.type === "error");
	assert.ok(error);
	assert.match(error.message, /usage_limit_reached/i);
	const { classifyError } = await import("../src/core/index.js");
	assert.equal(classifyError(error.message)?.kind, "usage");
	assert.equal(events.at(-1).type, "end");
});

test("a missing codex binary returns an error shift that ends immediately", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-codex-missing-"));
	const emptyBin = await mkdtemp(join(tmpdir(), "sw-empty-bin-"));
	const backend = createCodexBackend({ command: "codex", env: { PATH: emptyBin } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "gpt-5.6-terra", skills: { paths: [], preload: [], restricted: false } },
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

test("preloaded skills are prepended to the prompt passed to codex", { timeout: 30_000 }, async () => {
	const skill = await mkdtemp(join(tmpdir(), "sw-codex-skill-"));
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), "---\nname: alpha\n---\nAlpha preloaded body.");

	const cwd = await mkdtemp(join(tmpdir(), "sw-codex-preload-"));
	const binDir = await mkdtemp(join(tmpdir(), "sw-codex-bin-"));
	const codexPath = join(binDir, "codex");
	await writeFile(
		codexPath,
		`#!/usr/bin/env node
const args = process.argv.slice(2);
const promptIdx = args.findIndex((a) => !a.startsWith("-"));
const prompt = args.slice(promptIdx).join(" ");
require("fs").writeFileSync(process.env.SHIFTWORK_RECORD_PROMPT ?? "missing", prompt);
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
`,
	);
	await chmod(codexPath, 0o755);

	const record = join(cwd, "shiftwork-prompt.txt");
	const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}`, SHIFTWORK_RECORD_PROMPT: record } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "gpt-5.6-terra", skills: { paths: [skill], preload: [skill], restricted: true } },
		prompt: "Do the ticket.",
		systemPrompt: "Worker prompt.",
	});
	for await (const event of shift.events) {
		if (event.type === "end") break;
	}
	await shift.close?.();

	const prompt = await readFile(record, "utf8");
	assert.match(prompt, /Worker prompt\./);
	assert.match(prompt, /Alpha preloaded body\./);
	assert.match(prompt, /Do the ticket\./);
});

test("restricted skills are delivered as symlinks in .agents/skills, and nothing of them is left when the shift ends", { timeout: 30_000 }, async () => {
	const skill = await mkdtemp(join(tmpdir(), "sw-codex-link-skill-"));
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), "Skill body.");

	const cwd = await mkdtemp(join(tmpdir(), "sw-codex-links-"));
	const binDir = await mkdtemp(join(tmpdir(), "sw-codex-bin-"));
	const codexPath = join(binDir, "codex");
	await writeFile(
		codexPath,
		`#!/usr/bin/env node
for (const n of require("fs").readdirSync(".agents/skills")) require("fs").copyFileSync(".agents/skills/" + n + "/SKILL.md", "seen-skill.md");
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
`,
	);
	await chmod(codexPath, 0o755);

	// Initialize a git repo so exclude can be written.
	const { execFileSync } = await import("node:child_process");
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
	execFileSync("git", ["config", "user.name", "Test"], { cwd });

	const linkRecord = join(cwd, "link");
	const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}`, SHIFTWORK_RECORD_LINK: linkRecord } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "gpt-5.6-terra", skills: { paths: [skill], preload: [], restricted: true } },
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

test("the Codex mapper counts one turn per turn.completed and ignores unknown events", () => {
	const map = createCodexMapper();
	assert.deepEqual(map({ type: "thread.started" }), []);
	assert.deepEqual(map({ type: "turn.started" }), []);
	assert.deepEqual(map({ type: "item.completed", item: { type: "agent_message", text: "hello" } }), []);
	assert.deepEqual(map({ type: "item.completed", item: { type: "file_change", changes: [], status: "completed" } }), [{ type: "tool", name: "file_change", input: "" }]);
	assert.deepEqual(map({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 3 } }), [
		{ type: "turn", model: undefined, usage: { input: 10, output: 3, totalTokens: 13 }, costUsd: 0 },
		{ type: "text", text: "hello" },
	]);
	assert.deepEqual(map({ type: "error", message: "rate_limit_error" }), [{ type: "error", message: "rate_limit_error" }]);
});

const live = process.env.SHIFTWORK_LIVE_CODEX === "1" ? test : test.skip;

live(
	"a live codex probe reports availability",
	{ timeout: 120_000 },
	async () => {
		const backend = createCodexBackend();
		const available = await backend.probe("gpt-5.6-terra");
		assert.equal(typeof available, "boolean");
	},
);

live(
	"a live codex shift runs a tiny prompt and emits a turn",
	{ timeout: 180_000 },
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "sw-codex-live-"));
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
		execFileSync("git", ["config", "user.name", "Test"], { cwd });
		const backend = createCodexBackend();
		const shift = await backend.startShift({
			cwd,
			route: { model: "gpt-5.6-terra", skills: { paths: [], preload: [], restricted: false } },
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

test("the codex sandbox is configurable: approve-for-me by default, bypass for already isolated worktrees", { timeout: 30_000 }, async () => {
	const { mkdtemp: mk, writeFile: wf, chmod: ch, readFile: rf } = await import("node:fs/promises");
	const { tmpdir: td } = await import("node:os");
	const { join: j } = await import("node:path");
	const { createCodexBackend } = await import("../src/codex-backend.js");
	const binDir = await mk(j(td(), "sw-codex-args-"));
	const record = j(binDir, "args.json");
	await wf(j(binDir, "codex"), `#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));\n`);
	await ch(j(binDir, "codex"), 0o755);
	const argsFor = async (options) => {
		const backend = createCodexBackend({ ...options, env: { PATH: `${binDir}:${process.env.PATH}` } });
		const shift = await backend.startShift({ cwd: await mk(j(td(), "sw-codex-cwd-")), route: { model: "gpt-x", skills: { paths: [], preload: [] } }, prompt: "p", systemPrompt: "s" });
		for await (const event of shift.events) if (event.type === "end") break;
		await shift.close?.();
		return JSON.parse(await rf(record, "utf8"));
	};

	assert.ok((await argsFor({})).includes("--approve-for-me"));
	assert.ok((await argsFor({ sandbox: "bypass" })).includes("--dangerously-bypass-approvals-and-sandbox"));
	const ww = await argsFor({ sandbox: "workspace-write" });
	assert.deepEqual(ww.slice(ww.indexOf("--sandbox"), ww.indexOf("--sandbox") + 2), ["--sandbox", "workspace-write"]);
});

test("in a git worktree, skill links are excluded through git's real exclude file, and a path that was already there is left alone", { timeout: 30_000 }, async () => {
	const { execFileSync } = await import("node:child_process");
	const git = (args, cwd) => execFileSync("git", args, { cwd, stdio: "ignore" });
	const skills = await mkdtemp(join(tmpdir(), "sw-codex-wt-skills-"));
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

	const repo = await mkdtemp(join(tmpdir(), "sw-codex-wt-repo-"));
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

	const binDir = await mkdtemp(join(tmpdir(), "sw-codex-bin-"));
	await writeFile(join(binDir, "codex"), `#!/bin/sh\ncp .agents/skills/granted/SKILL.md seen-granted.md\ncp "${join(repo, ".git", "info", "exclude")}" seen-exclude\nexit 0\n`);
	await chmod(join(binDir, "codex"), 0o755);
	const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "gpt-5.6-terra", skills: { paths: [granted, owned, linked], preload: [], restricted: true } },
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

test("the Codex mapper turns file_change and command_execution items into tool events, once per item", () => {
	const map = createCodexMapper();
	const lines = readFileSync(new URL("./fixtures/codex-stream.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean);
	const tools = lines.flatMap((line) => map(JSON.parse(line))).filter((e) => e.type === "tool");
	assert.deepEqual(tools, [{ type: "tool", name: "file_change", input: "/work/hi.txt" }], "item.started and item.completed of one item count once");

	const cmd = createCodexMapper()({ type: "item.started", item: { id: "item_9", type: "command_execution", command: "bash -lc 'npm test'", status: "in_progress" } });
	assert.deepEqual(cmd, [{ type: "tool", name: "shell", input: "bash -lc 'npm test'" }]);
});

test("only the shift's own skill links are hidden from git, and info/exclude is as it was after every ending", { timeout: 60_000 }, async () => {
	const { execFileSync } = await import("node:child_process");
	const skills = await mkdtemp(join(tmpdir(), "sw-codex-ex-skills-"));
	const granted = join(skills, "granted");
	await mkdir(granted, { recursive: true });
	await writeFile(join(granted, "SKILL.md"), "Granted body.");
	const before = "# the user's own lines\n*.log\n";

	// The last command of the fake codex for each way a shift ends; the test itself ends "abort" and "close".
	for (const [ending, last] of Object.entries({ "exit 0": "exit 0", "exit 3": "exit 3", abort: "sleep 30", close: "sleep 30" })) {
		const cwd = await mkdtemp(join(tmpdir(), "sw-codex-ex-"));
		execFileSync("git", ["init", "-q"], { cwd });
		const excludeFile = join(cwd, ".git", "info", "exclude");
		await writeFile(excludeFile, before);
		// A skill of the user's (or the ticket's) own, beside the links.
		await mkdir(join(cwd, ".agents", "skills", "mine"), { recursive: true });
		await writeFile(join(cwd, ".agents", "skills", "mine", "SKILL.md"), "Mine.");

		const seen = await mkdtemp(join(tmpdir(), "sw-codex-ex-seen-"));
		const binDir = await mkdtemp(join(tmpdir(), "sw-codex-bin-"));
		await writeFile(
			join(binDir, "codex"),
			`#!/bin/sh\ncp .git/info/exclude "${seen}/exclude"\ngit status --porcelain --untracked-files=all > "${seen}/status"\ntouch "${seen}/ready"\n${last}\n`,
		);
		await chmod(join(binDir, "codex"), 0o755);
		const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}` } });
		const shift = await backend.startShift({
			cwd,
			route: { model: "gpt-5.6-terra", skills: { paths: [granted], preload: [], restricted: true } },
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
	const skills = await mkdtemp(join(tmpdir(), "sw-codex-two-skills-"));
	const granted = join(skills, "granted");
	await mkdir(granted, { recursive: true });
	await writeFile(join(granted, "SKILL.md"), "Granted body.");

	const repo = await mkdtemp(join(tmpdir(), "sw-codex-two-repo-"));
	git(["init", "-q"], repo);
	git(["config", "user.email", "test@example.com"], repo);
	git(["config", "user.name", "Test"], repo);
	git(["commit", "-q", "--allow-empty", "-m", "init"], repo);
	const exclude = () => readFile(join(repo, ".git", "info", "exclude"), "utf8").catch(() => "");
	const before = await exclude();
	const lines = async () => (await exclude()).split("\n").filter((line) => line === "/.agents/skills/granted").length;

	// A fake codex that runs until its "go" file appears, then records what git sees in its worktree.
	const binDir = await mkdtemp(join(tmpdir(), "sw-codex-bin-"));
	await writeFile(join(binDir, "codex"), '#!/bin/sh\nwhile [ ! -e "$SW_GO" ]; do sleep 0.05; done\ngit status --porcelain > "$SW_GO.status"\nexit 0\n');
	await chmod(join(binDir, "codex"), 0o755);
	const shifts = [];
	const start = async (name) => {
		const cwd = join(repo, "..", `${basename(repo)}-${name}`);
		git(["worktree", "add", "-q", cwd, "-b", name], repo);
		const go = join(await mkdtemp(join(tmpdir(), "sw-codex-two-go-")), "go");
		const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}`, SW_GO: go } });
		const shift = await backend.startShift({
			cwd,
			route: { model: "gpt-5.6-terra", skills: { paths: [granted], preload: [], restricted: true } },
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
	const dir = join(await mkdtemp(join(tmpdir(), "sw-codex-space-")), "my tools");
	await mkdir(dir);
	await writeFile(join(dir, "codex"), `#!/bin/sh\necho '${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })}'\n`);
	await chmod(join(dir, "codex"), 0o755);
	const run = async (command) => {
		const cwd = await mkdtemp(join(tmpdir(), "sw-codex-cmd-"));
		const shift = await createCodexBackend({ command }).startShift({ cwd, route: { model: "gpt-5.6-terra", skills: { paths: [], preload: [], restricted: false } }, prompt: "p", systemPrompt: "s" });
		const events = [];
		for await (const event of shift.events) events.push(event);
		return events;
	};

	const found = await run(join(dir, "codex"));
	assert.equal(found.filter((e) => e.type === "turn").length, 1, JSON.stringify(found));
	assert.deepEqual(found.at(-1), { type: "end", stopReason: "stop" });
	// The runner cools a backend whose error starts with "<its usual command>: command not found".
	const missing = await run(join(dir, "no-such-codex"));
	assert.match(missing.find((e) => e.type === "error").message, /^codex: command not found \(.*my tools\/no-such-codex\)$/);
	assert.deepEqual(missing.at(-1), { type: "end", stopReason: "error" });
});

test("a codex that exits while a process it started still holds its stdout ends the shift", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-codex-pipe-"));
	const binDir = await mkdtemp(join(tmpdir(), "sw-codex-bin-"));
	const pidFile = join(cwd, "left-running.pid");
	await writeFile(join(binDir, "codex"), `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\necho '${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })}'\nexit 0\n`);
	await chmod(join(binDir, "codex"), 0o755);
	const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({ cwd, route: { model: "gpt-5.6-terra", skills: { paths: [], preload: [], restricted: false } }, prompt: "p", systemPrompt: "s" });
	const events = [];
	const ended = (async () => {
		for await (const event of shift.events) events.push(event);
		return true;
	})();
	let giveUp;
	const inTime = await Promise.race([ended, new Promise((resolve) => (giveUp = setTimeout(() => resolve(false), 10_000)))]);
	clearTimeout(giveUp);
	await shift.close();

	assert.ok(inTime, "the shift ended although the stdout pipe never closed");
	assert.deepEqual(events.at(-1), { type: "end", stopReason: "stop" });
	assert.equal(events.filter((e) => e.type === "turn").length, 1, "what the agent wrote before it exited was read");
	const left = Number(await readFile(pidFile, "utf8"));
	const alive = () => {
		try {
			process.kill(left, 0);
			return true;
		} catch {
			return false;
		}
	};
	for (let i = 0; i < 100 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(alive(), false, "close() stops what the agent left running");
});

test("a prompt too long for an argv ends the shift as an error event instead of failing its start", { timeout: 30_000 }, async () => {
	const skill = await mkdtemp(join(tmpdir(), "sw-codex-e2big-skill-"));
	await writeFile(join(skill, "SKILL.md"), "Skill body.");
	const cwd = await mkdtemp(join(tmpdir(), "sw-codex-e2big-"));
	const { execFileSync } = await import("node:child_process");
	execFileSync("git", ["init", "-q"], { cwd });
	const excludeFile = join(cwd, ".git", "info", "exclude");
	const before = await readFile(excludeFile, "utf8").catch(() => "");

	const { binDir, cleanup } = await withFakeCodex([]);
	const backend = createCodexBackend({ command: "codex", env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "gpt-5.6-terra", skills: { paths: [skill], preload: [], restricted: true } },
		prompt: "x".repeat(3 * 1024 * 1024),
		systemPrompt: "s",
	});
	const events = [];
	for await (const event of shift.events) events.push(event);
	await shift.close();
	await cleanup();

	assert.deepEqual(events.map((e) => e.type), ["error", "end"]);
	assert.match(events[0].message, /E2BIG/);
	assert.deepEqual(events.at(-1), { type: "end", stopReason: "error" });
	assert.ok(!existsSync(join(cwd, ".agents", "skills", basename(skill))), "this ending cleans up too: the skill link");
	assert.equal(await readFile(excludeFile, "utf8").catch(() => ""), before, "and its exclude lines");
});
