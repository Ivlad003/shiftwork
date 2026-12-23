import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateConfig } from "../src/core/index.js";
import { runConfig, startRun } from "../src/run-config.js";

/** A temp repo root with the given files: { ".shiftwork/shiftwork-worker.md": "…" }. */
async function repo(files = {}) {
	const root = await mkdtemp(join(tmpdir(), "sw-run-config-"));
	for (const [rel, text] of Object.entries(files)) {
		await mkdir(join(root, rel, ".."), { recursive: true });
		await writeFile(join(root, rel), text);
	}
	return root;
}

const tiers = { standard: { chain: ["fake/s1"] }, premium: { chain: ["fake/p1"] } };

test("--no-focus over a loaded config with focus: true turns focus off, and validating the result again gives the same object", async () => {
	const root = await repo();
	const loaded = validateConfig({ model: "fake/m1", tiers, focus: true });
	assert.equal(loaded.focus.enabled, true);

	const config = runConfig(loaded, { "no-focus": true }, { root });

	assert.equal(config.focus.enabled, false);
	assert.deepEqual(validateConfig(config), config);
	// The loaded config is not changed: only this run's config is.
	assert.equal(loaded.focus.enabled, true);
});

test("without --no-focus the loaded focus block is kept, and a config without one gets none", async () => {
	const root = await repo();
	const loaded = validateConfig({ model: "fake/m1", tiers, focus: { enabled: true, shadow: true, maxPointers: 4 } });

	const config = runConfig(loaded, {}, { root });

	assert.deepEqual(config.focus, loaded.focus);
	assert.deepEqual(validateConfig(config), config);
	const none = runConfig(validateConfig({ model: "fake/m1" }), {}, { root });
	assert.equal("focus" in none, false, "absent stays absent: focus is off");
});

test("--no-advisor over a loaded config with advisor: true turns the advisor off, unchanged by a second validation; run hands that one object to runFrontier and darkFactoryRun", async () => {
	const root = await repo();
	const loaded = validateConfig({ model: "fake/m1", tiers, advisor: true });
	assert.equal(loaded.advisor.enabled, true);

	const config = runConfig(loaded, { "no-advisor": true }, { root });

	assert.equal(config.advisor.enabled, false);
	assert.deepEqual(validateConfig(config), config);
	assert.equal(validateConfig(config).advisor.enabled, false, "a second validation keeps it off");
	// The loaded config is not changed: only this run's config is.
	assert.equal(loaded.advisor.enabled, true);
	// Without the flag the loaded block is kept, and a config without one gets none.
	assert.deepEqual(runConfig(loaded, {}, { root }).advisor, loaded.advisor);
	assert.equal("advisor" in runConfig(validateConfig({ model: "fake/m1", tiers }), {}, { root }), false, "absent stays absent: the advisor is off");

	// Either mode gets that very object: a plain run's runFrontier, and --dark-factory's darkFactoryRun.
	const handed = [];
	const run = {
		config,
		root,
		tracker: { name: "tracker" },
		backend: { name: "backend" },
		verify: () => {},
		workspace: { name: "workspace" },
		classifyTicket: () => {},
		log: () => {},
		runFrontier: async (options) => {
			handed.push(["runFrontier", options]);
			return { exitCode: 0, resolved: [] };
		},
		darkFactoryRun: async (options) => {
			handed.push(["darkFactoryRun", options]);
			return 3;
		},
	};
	assert.deepEqual(await startRun({ "no-advisor": true, once: true, feature: "f" }, run), { summary: { exitCode: 0, resolved: [] } });
	assert.deepEqual(await startRun({ "no-advisor": true, "dark-factory": true, once: true }, run), { exitCode: 3 });
	assert.deepEqual(handed.map(([name]) => name), ["runFrontier", "darkFactoryRun"]);
	for (const [name, options] of handed) {
		assert.equal(options.config, config, `${name} gets the object runConfig built`);
		assert.equal(options.config.advisor.enabled, false);
		assert.equal(options.tracker, run.tracker);
		assert.equal(options.workspace, run.workspace);
	}
	assert.deepEqual(handed[0][1].options, { once: true, feature: "f", ticket: undefined });
	assert.equal(handed[0][1].log, run.log);
	assert.equal(handed[1][1].shiftLog, run.log);
	assert.equal(handed[1][1].once, true);
});

test("runConfig reads .shiftwork/shiftwork-advisor.md into advisorInstructions, and a repo without it gets none", async () => {
	const root = await repo({ ".shiftwork/shiftwork-advisor.md": "Cite the failing test by name.\n" });
	const loaded = validateConfig({ model: "fake/m1", tiers, advisor: true });

	const config = runConfig(loaded, {}, { root });

	assert.equal(config.advisorInstructions, "Cite the failing test by name.\n");
	assert.deepEqual(validateConfig(config), config);
	assert.equal("advisorInstructions" in runConfig(loaded, {}, { root: await repo() }), false);
});

test("runConfig reads .shiftwork/shiftwork-focus.md into focusInstructions, and a repo without it gets none", async () => {
	const root = await repo({ ".shiftwork/shiftwork-focus.md": "Name the test file the approach relies on.\n" });
	const loaded = validateConfig({ model: "fake/m1", tiers, focus: { enabled: true, call: true } });

	const config = runConfig(loaded, {}, { root });

	assert.equal(config.focusInstructions, "Name the test file the approach relies on.\n");
	assert.equal(config.focus.call, true);
	assert.deepEqual(validateConfig(config), config);
	assert.equal("focusInstructions" in runConfig(loaded, {}, { root: await repo() }), false);
	// `--no-focus` turns the call off with the rest of focus.
	assert.equal(runConfig(loaded, { "no-focus": true }, { root }).focus.enabled, false);
});

test("runConfig applies the run flags and reads the repo's worker prompt, and its result validates to itself", async () => {
	const root = await repo({ ".shiftwork/shiftwork-worker.md": "# My worker\n" });
	const loaded = validateConfig({ model: "fake/m1", tiers, unlimited: ["turns"], worktree: { enabled: true } });

	const config = runConfig(
		loaded,
		{ model: "other/m2", thinking: "high", "max-attempts": "5", parallel: "2", "no-review": true, "no-limit": ["tokens,cost"] },
		{ root },
	);

	assert.equal(config.model, "other/m2");
	assert.equal(config.thinking, "high");
	assert.equal(config.maxAttempts, 5);
	assert.equal(config.parallel, 2);
	assert.equal(config.review.enabled, false);
	assert.deepEqual([...config.unlimited].sort(), ["maxCostUsd", "maxTokens", "maxTurns"]);
	assert.equal(config.workerPrompt, "# My worker\n");
	assert.deepEqual(validateConfig(config), config);

	// No flags: the loaded values, no worker prompt where the repo has none; --no-budget lifts everything.
	const plain = runConfig(loaded, {}, { root: await repo() });
	assert.equal(plain.model, "fake/m1");
	assert.deepEqual(plain.unlimited, ["maxTurns"]);
	assert.equal("workerPrompt" in plain, false);
	assert.deepEqual([...runConfig(loaded, { "no-budget": true }, { root }).unlimited].sort(), [...validateConfig({ model: "fake/m1", unlimited: true }).unlimited].sort());
});
