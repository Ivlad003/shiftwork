import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { createOpencodeBackend, createOpencodeMapper } from "../src/opencode-backend.js";

async function withFakeOpencode(script) {
	const binDir = await mkdtemp(join(tmpdir(), "sw-opencode-bin-"));
	const opencodePath = join(binDir, "opencode");
	await writeFile(
		opencodePath,
		`#!/usr/bin/env node
const script = ${JSON.stringify(script)};
for (const line of script) console.log(JSON.stringify(line));
`,
	);
	await chmod(opencodePath, 0o755);
	return { binDir, cleanup: () => rm(binDir, { recursive: true, force: true }) };
}

async function shiftWith({ script, env = {}, route = { model: "opencode-go/kimi-k2.7-code" }, skills = { paths: [], preload: [], restricted: false } } = {}) {
	const cwd = await mkdtemp(join(tmpdir(), "sw-opencode-"));
	const { binDir, cleanup } = await withFakeOpencode(script);
	const backend = createOpencodeBackend({ command: "opencode", env: { PATH: `${binDir}:${process.env.PATH}`, ...env } });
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

const recorded = readFileSync(new URL("./fixtures/opencode-stream.jsonl", import.meta.url), "utf8")
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line));

test("a recorded real OpenCode transcript maps to two turns, the reply text, the cost and a clean end", { timeout: 30_000 }, async () => {
	const { events } = await shiftWith({ script: recorded });

	const turns = events.filter((e) => e.type === "turn");
	assert.equal(turns.length, 2, "one turn per assistant message");
	assert.equal(turns[0].usage.input, 10206, "context includes cache reads");
	assert.equal(turns[0].usage.output, 39, "output tokens include reasoning");
	assert.equal(turns[0].costUsd, 0.004987699999999999, "the message's cost is on its turn");
	// The recording stops before the second message's step_finish: a turn, with no usage.
	assert.deepEqual(turns[1], { type: "turn", model: undefined, usage: { input: 0, output: 0, totalTokens: 0 }, costUsd: 0 });
	assert.ok(events.some((e) => e.type === "text" && /hello world/i.test(e.text)));
	assert.ok(!events.some((e) => e.type === "cost"), "and not in a cost event as well");
	assert.ok(events.some((e) => e.type === "context" && e.tokens === 10206));
	assert.deepEqual(events.at(-1), { type: "end", stopReason: "stop" });
	assert.equal(events.filter((e) => e.type === "end").length, 1);
});

test("each message is one turn with its own tokens and its cost counted once, whether its text or its usage comes first", async () => {
	const { createMeter } = await import("../src/core/index.js");
	// The recording, completed with the step_finish its second message was cut off before.
	const second = { type: "step_finish", part: { messageID: "part_006", type: "step-finish", reason: "stop", cost: 0.0030123, tokens: { input: 105, output: 25, reasoning: 0, cache: { read: 10400, write: 0 } } } };
	const map = createOpencodeMapper();
	const events = [...recorded, second].flatMap((line) => map(line));
	events.push(...map.flush());

	// Counted the way the runner counts a shift.
	const meter = createMeter({});
	for (const event of events) meter.observe(event);
	const { turns, tokens, costUsd } = meter.snapshot();
	assert.equal(turns, 2);
	assert.equal(tokens, 10245 + 10530, "the second message's tokens are not lost to a turn its text claimed");
	assert.ok(Math.abs(costUsd - (0.004987699999999999 + 0.0030123)) < 1e-12, `each cost once, got ${costUsd}`);
	assert.deepEqual(
		events.filter((e) => e.type === "context").map((e) => e.tokens),
		[10206, 10505],
		"one request's context each",
	);
});

test("a usage-limit error cools opencode and is reported as an error event", { timeout: 30_000 }, async () => {
	const { events } = await shiftWith({
		script: [{ type: "error", error: { type: "provider.quota", message: "GoUsageLimitError: usage limit reached" } }],
	});

	const error = events.find((e) => e.type === "error");
	assert.ok(error);
	assert.match(error.message, /usage limit reached/i);
	const { classifyError } = await import("../src/core/index.js");
	assert.equal(classifyError(error.message)?.kind, "usage");
	assert.equal(events.at(-1).type, "end");
});

test("a missing opencode binary returns an error shift that ends immediately", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-opencode-missing-"));
	const emptyBin = await mkdtemp(join(tmpdir(), "sw-empty-bin-"));
	const backend = createOpencodeBackend({ command: "opencode", env: { PATH: emptyBin } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "opencode-go/kimi-k2.7-code", skills: { paths: [], preload: [], restricted: false } },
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

test("preloaded skills are prepended to the prompt passed to opencode", { timeout: 30_000 }, async () => {
	const skill = await mkdtemp(join(tmpdir(), "sw-opencode-skill-"));
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), "---\nname: alpha\n---\nAlpha preloaded body.");

	const cwd = await mkdtemp(join(tmpdir(), "sw-opencode-preload-"));
	const binDir = await mkdtemp(join(tmpdir(), "sw-opencode-bin-"));
	const opencodePath = join(binDir, "opencode");
	await writeFile(
		opencodePath,
		`#!/usr/bin/env node
const args = process.argv.slice(2);
const promptIdx = args.findIndex((a) => !a.startsWith("-"));
const prompt = args.slice(promptIdx).join(" ");
require("fs").writeFileSync(process.env.SHIFTWORK_RECORD_PROMPT ?? "missing", prompt);
console.log(JSON.stringify({ type: "step_finish", part: { type: "step-finish", messageID: "m1", reason: "done", tokens: { input: 1, output: 1 } } }));
`,
	);
	await chmod(opencodePath, 0o755);

	const record = join(cwd, "shiftwork-prompt.txt");
	const backend = createOpencodeBackend({ command: "opencode", env: { PATH: `${binDir}:${process.env.PATH}`, SHIFTWORK_RECORD_PROMPT: record } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "opencode-go/kimi-k2.7-code", skills: { paths: [skill], preload: [skill], restricted: true } },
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
	const skill = await mkdtemp(join(tmpdir(), "sw-opencode-link-skill-"));
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), "Skill body.");

	const cwd = await mkdtemp(join(tmpdir(), "sw-opencode-links-"));
	const binDir = await mkdtemp(join(tmpdir(), "sw-opencode-bin-"));
	const opencodePath = join(binDir, "opencode");
	await writeFile(
		opencodePath,
		`#!/usr/bin/env node
for (const n of require("fs").readdirSync(".agents/skills")) require("fs").copyFileSync(".agents/skills/" + n + "/SKILL.md", "seen-skill.md");
console.log(JSON.stringify({ type: "step_finish", part: { type: "step-finish", messageID: "m1", reason: "done", tokens: { input: 1, output: 1 } } }));
`,
	);
	await chmod(opencodePath, 0o755);

	const { execFileSync } = await import("node:child_process");
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
	execFileSync("git", ["config", "user.name", "Test"], { cwd });

	const linkRecord = join(cwd, "link");
	const backend = createOpencodeBackend({ command: "opencode", env: { PATH: `${binDir}:${process.env.PATH}`, SHIFTWORK_RECORD_LINK: linkRecord } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "opencode-go/kimi-k2.7-code", skills: { paths: [skill], preload: [], restricted: true } },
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

test("the OpenCode mapper counts one assistant message per messageID and ignores unknown events", () => {
	const map = createOpencodeMapper();
	assert.deepEqual(map({ type: "step_start", part: { messageID: "m1", type: "step-start" } }), []);
	assert.deepEqual(map({ type: "tool_use", part: { messageID: "m1", type: "tool", tool: "read" } }), [{ type: "tool", name: "read", input: "" }]);
	assert.deepEqual(map({ type: "step_finish", part: { messageID: "m1", type: "step-finish", reason: "tool-calls", cost: 0.01, tokens: { input: 100, output: 5, cache: { read: 50, write: 10 } } } }), [
		{ type: "turn", model: undefined, usage: { input: 160, output: 5, totalTokens: 165 }, costUsd: 0.01 },
		{ type: "context", tokens: 160 },
	]);
	// Text does not count the turn: the message's step_finish does, with its usage.
	assert.deepEqual(map({ type: "text", part: { messageID: "m2", type: "text", text: "hi" } }), [{ type: "text", text: "hi" }]);
	assert.deepEqual(map({ type: "step_finish", part: { messageID: "m2", type: "step-finish", reason: "stop", cost: 0.02, tokens: { input: 7, output: 3 } } }), [
		{ type: "turn", model: undefined, usage: { input: 7, output: 3, totalTokens: 10 }, costUsd: 0.02 },
		{ type: "context", tokens: 7 },
	]);
	assert.deepEqual(map({ type: "error", error: { type: "provider.quota", message: "GoUsageLimitError" } }), [{ type: "error", message: "GoUsageLimitError" }]);
	// A message the stream ended in the middle of is a turn with no usage, once.
	assert.deepEqual(map({ type: "text", part: { messageID: "m3", type: "text", text: "cut" } }), [{ type: "text", text: "cut" }]);
	assert.deepEqual(map.flush(), [{ type: "turn", model: undefined, usage: { input: 0, output: 0, totalTokens: 0 }, costUsd: 0 }]);
	assert.deepEqual(map.flush(), []);
});

const live = process.env.SHIFTWORK_LIVE_OPENCODE === "1" ? test : test.skip;

live(
	"a live opencode probe reports availability",
	{ timeout: 120_000 },
	async () => {
		const backend = createOpencodeBackend();
		const available = await backend.probe("opencode-go/kimi-k2.7-code");
		assert.equal(typeof available, "boolean");
	},
);

live(
	"a live opencode shift runs a tiny prompt and emits a turn",
	{ timeout: 180_000 },
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "sw-opencode-live-"));
		const backend = createOpencodeBackend();
		const shift = await backend.startShift({
			cwd,
			route: { model: "opencode-go/kimi-k2.7-code", skills: { paths: [], preload: [], restricted: false } },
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

test("a shift closes stdin, so a CLI that reads stdin until EOF (like opencode run) doesn't hang", { timeout: 20_000 }, async () => {
	const { mkdtemp: mk, writeFile: wf, chmod: ch } = await import("node:fs/promises");
	const { tmpdir: td } = await import("node:os");
	const { join: j } = await import("node:path");
	const { createOpencodeBackend } = await import("../src/opencode-backend.js");
	const binDir = await mk(j(td(), "sw-oc-stdin-"));
	await wf(
		j(binDir, "opencode"),
		`#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
	console.log(JSON.stringify({ type: "text", part: { type: "text", text: "OK" } }));
	process.exit(0);
});
`,
	);
	await ch(j(binDir, "opencode"), 0o755);
	const backend = createOpencodeBackend({ env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({ cwd: await mk(j(td(), "sw-oc-cwd-")), route: { model: "p/m", skills: { paths: [], preload: [] } }, prompt: "p", systemPrompt: "s" });
	const events = [];
	for await (const event of shift.events) {
		events.push(event);
		if (event.type === "end") break;
	}
	await shift.close?.();
	assert.equal(events.at(-1).type, "end");
});

test("in a git worktree, skill links are excluded through git's real exclude file, and a path that was already there is left alone", { timeout: 30_000 }, async () => {
	const { execFileSync } = await import("node:child_process");
	const git = (args, cwd) => execFileSync("git", args, { cwd, stdio: "ignore" });
	const skills = await mkdtemp(join(tmpdir(), "sw-opencode-wt-skills-"));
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

	const repo = await mkdtemp(join(tmpdir(), "sw-opencode-wt-repo-"));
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

	const binDir = await mkdtemp(join(tmpdir(), "sw-opencode-bin-"));
	await writeFile(join(binDir, "opencode"), `#!/bin/sh\ncp .agents/skills/granted/SKILL.md seen-granted.md\ncp "${join(repo, ".git", "info", "exclude")}" seen-exclude\nexit 0\n`);
	await chmod(join(binDir, "opencode"), 0o755);
	const backend = createOpencodeBackend({ command: "opencode", env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({
		cwd,
		route: { model: "opencode-go/kimi-k2.7-code", skills: { paths: [granted, owned, linked], preload: [], restricted: true } },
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

test("the OpenCode mapper turns tool_use parts into tool events", () => {
	const map = createOpencodeMapper();
	const lines = readFileSync(new URL("./fixtures/opencode-stream.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean);
	const tools = lines.flatMap((line) => map(JSON.parse(line))).filter((e) => e.type === "tool");
	assert.deepEqual(tools, [{ type: "tool", name: "read", input: "hi.txt" }]);

	const bash = createOpencodeMapper()({ type: "tool_use", part: { messageID: "m", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm run lint" } } } });
	assert.deepEqual(bash, [{ type: "tool", name: "bash", input: "npm run lint" }]);
});

test("only the shift's own skill links are hidden from git, and info/exclude is as it was after every ending", { timeout: 60_000 }, async () => {
	const { execFileSync } = await import("node:child_process");
	const skills = await mkdtemp(join(tmpdir(), "sw-opencode-ex-skills-"));
	const granted = join(skills, "granted");
	await mkdir(granted, { recursive: true });
	await writeFile(join(granted, "SKILL.md"), "Granted body.");
	const before = "# the user's own lines\n*.log\n";

	// The last command of the fake opencode for each way a shift ends; the test itself ends "abort" and "close".
	for (const [ending, last] of Object.entries({ "exit 0": "exit 0", "exit 3": "exit 3", abort: "sleep 30", close: "sleep 30" })) {
		const cwd = await mkdtemp(join(tmpdir(), "sw-opencode-ex-"));
		execFileSync("git", ["init", "-q"], { cwd });
		const excludeFile = join(cwd, ".git", "info", "exclude");
		await writeFile(excludeFile, before);
		// A skill of the user's (or the ticket's) own, beside the links.
		await mkdir(join(cwd, ".agents", "skills", "mine"), { recursive: true });
		await writeFile(join(cwd, ".agents", "skills", "mine", "SKILL.md"), "Mine.");

		const seen = await mkdtemp(join(tmpdir(), "sw-opencode-ex-seen-"));
		const binDir = await mkdtemp(join(tmpdir(), "sw-opencode-bin-"));
		await writeFile(
			join(binDir, "opencode"),
			`#!/bin/sh\ncp .git/info/exclude "${seen}/exclude"\ngit status --porcelain --untracked-files=all > "${seen}/status"\ntouch "${seen}/ready"\n${last}\n`,
		);
		await chmod(join(binDir, "opencode"), 0o755);
		const backend = createOpencodeBackend({ command: "opencode", env: { PATH: `${binDir}:${process.env.PATH}` } });
		const shift = await backend.startShift({
			cwd,
			route: { model: "opencode-go/kimi-k2.7-code", skills: { paths: [granted], preload: [], restricted: true } },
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
	const skills = await mkdtemp(join(tmpdir(), "sw-opencode-two-skills-"));
	const granted = join(skills, "granted");
	await mkdir(granted, { recursive: true });
	await writeFile(join(granted, "SKILL.md"), "Granted body.");

	const repo = await mkdtemp(join(tmpdir(), "sw-opencode-two-repo-"));
	git(["init", "-q"], repo);
	git(["config", "user.email", "test@example.com"], repo);
	git(["config", "user.name", "Test"], repo);
	git(["commit", "-q", "--allow-empty", "-m", "init"], repo);
	const exclude = () => readFile(join(repo, ".git", "info", "exclude"), "utf8").catch(() => "");
	const before = await exclude();
	const lines = async () => (await exclude()).split("\n").filter((line) => line === "/.agents/skills/granted").length;

	// A fake opencode that runs until its "go" file appears, then records what git sees in its worktree.
	const binDir = await mkdtemp(join(tmpdir(), "sw-opencode-bin-"));
	await writeFile(join(binDir, "opencode"), '#!/bin/sh\nwhile [ ! -e "$SW_GO" ]; do sleep 0.05; done\ngit status --porcelain > "$SW_GO.status"\nexit 0\n');
	await chmod(join(binDir, "opencode"), 0o755);
	const shifts = [];
	const start = async (name) => {
		const cwd = join(repo, "..", `${basename(repo)}-${name}`);
		git(["worktree", "add", "-q", cwd, "-b", name], repo);
		const go = join(await mkdtemp(join(tmpdir(), "sw-opencode-two-go-")), "go");
		const backend = createOpencodeBackend({ command: "opencode", env: { PATH: `${binDir}:${process.env.PATH}`, SW_GO: go } });
		const shift = await backend.startShift({
			cwd,
			route: { model: "opencode-go/kimi-k2.7-code", skills: { paths: [granted], preload: [], restricted: true } },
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
	const dir = join(await mkdtemp(join(tmpdir(), "sw-opencode-space-")), "my tools");
	await mkdir(dir);
	await writeFile(join(dir, "opencode"), `#!/bin/sh\necho '${JSON.stringify({ type: "step_finish", part: { type: "step-finish", messageID: "m1", reason: "done", tokens: { input: 1, output: 1 } } })}'\n`);
	await chmod(join(dir, "opencode"), 0o755);
	const run = async (command) => {
		const cwd = await mkdtemp(join(tmpdir(), "sw-opencode-cmd-"));
		const shift = await createOpencodeBackend({ command }).startShift({ cwd, route: { model: "opencode-go/kimi-k2.7-code", skills: { paths: [], preload: [], restricted: false } }, prompt: "p", systemPrompt: "s" });
		const events = [];
		for await (const event of shift.events) events.push(event);
		return events;
	};

	const found = await run(join(dir, "opencode"));
	assert.equal(found.filter((e) => e.type === "turn").length, 1, JSON.stringify(found));
	assert.deepEqual(found.at(-1), { type: "end", stopReason: "stop" });
	// The runner cools a backend whose error starts with "<its usual command>: command not found".
	const missing = await run(join(dir, "no-such-opencode"));
	assert.match(missing.find((e) => e.type === "error").message, /^opencode: command not found \(.*my tools\/no-such-opencode\)$/);
	assert.deepEqual(missing.at(-1), { type: "end", stopReason: "error" });
});

test("an opencode that exits while a process it started still holds its stdout ends the shift", { timeout: 30_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-opencode-pipe-"));
	const binDir = await mkdtemp(join(tmpdir(), "sw-opencode-bin-"));
	const pidFile = join(cwd, "left-running.pid");
	await writeFile(join(binDir, "opencode"), `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\necho '${JSON.stringify({ type: "step_finish", part: { type: "step-finish", messageID: "m1", reason: "done", tokens: { input: 1, output: 1 } } })}'\nexit 0\n`);
	await chmod(join(binDir, "opencode"), 0o755);
	const backend = createOpencodeBackend({ command: "opencode", env: { PATH: `${binDir}:${process.env.PATH}` } });
	const shift = await backend.startShift({ cwd, route: { model: "opencode-go/kimi-k2.7-code", skills: { paths: [], preload: [], restricted: false } }, prompt: "p", systemPrompt: "s" });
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
