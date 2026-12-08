import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { formatSkillCatalog, groupTiers, NO_GROUPS, noGroupsLine, skillsCommand } from "../src/skills-command.js";

const bin = fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));
/** Runs the bin, in `cwd` when given, with an empty user-level config dir (`agentDir`, made when not given). */
const exec = async (args, { agentDir, cwd } = {}) => {
	const userDir = agentDir ?? (await mkdtemp(join(tmpdir(), "sw-agent-")));
	return promisify(execFile)(process.execPath, [bin, ...args], { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: userDir } });
};

/** A temp repo with `.shiftwork/shiftwork.json` (when `config` is given) and the given files. */
async function repo(config, files = {}) {
	const root = await mkdtemp(join(tmpdir(), "sw-skills-"));
	if (config) {
		await mkdir(join(root, ".shiftwork"), { recursive: true });
		await writeFile(join(root, ".shiftwork", "shiftwork.json"), JSON.stringify(config, null, 2));
	}
	for (const [rel, text] of Object.entries(files)) {
		await mkdir(join(root, rel, ".."), { recursive: true });
		await writeFile(join(root, rel), text);
	}
	return root;
}

const CONFIG = {
	model: "fake/m1",
	tiers: {
		quick: { chain: ["fake/q1"], skills: ["core"], preload: ["core"] },
		standard: { chain: ["fake/s1"], skills: ["core", "design"], preload: ["core"] },
		premium: { chain: ["fake/p1"] },
	},
	skillGroups: { core: ["tdd"], design: ["design-system", "gone"], git: ["git"] },
	skillSources: { tdd: "skills/tdd", "design-system": "skills/design/SKILL.md", gone: "skills/gone", git: "skills/git" },
};

const FILES = {
	"skills/tdd/SKILL.md": "---\nname: tdd\ndescription: >\n  Test-driven development:\n  red, green, refactor.\n---\n\n# TDD\n",
	"skills/design/SKILL.md": '---\nname: design-system\ndescription: "Tokens, colours and components."\n---\n',
	"skills/git/SKILL.md": "---\ndescription: Commit and push safely.\n---\n",
};

test("shiftwork skills prints each group's skills, descriptions, missing paths and the tiers that grant it", async () => {
	const root = await repo(CONFIG, FILES);

	const { stdout, stderr } = await exec(["skills", "--dir", root]);

	assert.equal(stderr, "");
	const lines = stdout.trimEnd().split("\n");
	assert.deepEqual(lines, [
		"core · tiers: quick (preloaded), standard (preloaded)",
		"  tdd  skills/tdd/SKILL.md",
		"    Test-driven development: red, green, refactor.",
		"design · tiers: standard",
		"  design-system  skills/design/SKILL.md",
		"    Tokens, colours and components.",
		"  gone  missing: skills/gone",
		"git · tiers: none",
		"  git  skills/git/SKILL.md",
		"    Commit and push safely.",
		"",
		"3 groups, 4 skills, 1 missing",
	]);
});

test("shiftwork skills without --dir in a plain repo prints skill paths relative to it", async () => {
	const root = await repo(CONFIG, FILES);
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });

	const { stdout, stderr } = await exec(["skills"], { cwd: root });

	assert.equal(stderr, "");
	const lines = stdout.trimEnd().split("\n");
	assert.equal(lines[1], "  tdd  skills/tdd/SKILL.md");
	assert.equal(lines[6], "  gone  missing: skills/gone");
});

test("shiftwork skills prints the empty message, naming the repo and user config files by absolute path, with exit 0 when no group is configured", async () => {
	for (const root of [await repo({ model: "fake/m1" }), await repo(undefined)]) {
		const agentDir = await mkdtemp(join(tmpdir(), "sw-agent-"));
		const { stdout, stderr } = await exec(["skills", "--dir", root], { agentDir });

		assert.equal(stderr, "");
		assert.equal(
			stdout.trim(),
			`no skill groups configured (skillGroups and skillSources in ${join(root, ".shiftwork", "shiftwork.json")}, or the user config ${join(agentDir, "shiftwork.json")})`,
		);
	}
});

test("shiftwork skills names the legacy .pi/shiftwork.json in the empty message when the repo still uses it", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-skills-"));
	await mkdir(join(root, ".pi"), { recursive: true });
	await writeFile(join(root, ".pi", "shiftwork.json"), JSON.stringify({ model: "fake/m1" }));

	const { stdout, stderr } = await exec(["skills", "--dir", root]);

	assert.match(stderr, /legacy \.pi\/.*shiftwork migrate/);
	assert.ok(stdout.startsWith(`${NO_GROUPS} (skillGroups and skillSources in ${join(root, ".pi", "shiftwork.json")}, or the user config `), stdout);
});

test("shiftwork skills without --dir in a linked worktree reads the main checkout's config, like tickets check", async () => {
	// Committed: a config with no group. The main checkout then adds `core` and its skill, uncommitted,
	// so the worktree's own copy of the config has no group and no skill file.
	const main = await repo({ model: "fake/m1" });
	const git = (...args) => execFileSync("git", args, { cwd: main, encoding: "utf8" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "T");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	await writeFile(
		join(main, ".shiftwork", "shiftwork.json"),
		JSON.stringify({ model: "fake/m1", skillGroups: { core: ["tdd"] }, skillSources: { tdd: "skills/tdd" } }),
	);
	await mkdir(join(main, "skills", "tdd"), { recursive: true });
	await writeFile(join(main, "skills", "tdd", "SKILL.md"), "---\ndescription: Red, green, refactor.\n---\n");
	const wt = await mkdtemp(join(tmpdir(), "sw-skills-wt-"));
	await rmdir(wt);
	git("worktree", "add", "--quiet", "--detach", wt);

	const { stdout, stderr } = await exec(["skills"], { cwd: wt });

	assert.equal(stderr, "");
	// The skill file is the main checkout's (the worktree has none), so its path is printed in full:
	// relative, it would read as the worktree's own. git lists the main checkout by its real path.
	assert.deepEqual(stdout.trimEnd().split("\n"), [
		"core · tiers: none",
		`  tdd  ${join(realpathSync(main), "skills", "tdd", "SKILL.md")}`,
		"    Red, green, refactor.",
		"",
		"1 group, 1 skill",
	]);
	// --dir still wins: the worktree's own committed config has no group.
	const own = await exec(["skills", "--dir", wt]);
	assert.ok(own.stdout.startsWith(NO_GROUPS), own.stdout);
});

test("shiftwork skills without --dir in a linked worktree names the main checkout's config, by absolute path, in the empty message", async () => {
	const main = await repo({ model: "fake/m1" });
	const git = (...args) => execFileSync("git", args, { cwd: main, encoding: "utf8" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "T");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	const wt = await mkdtemp(join(tmpdir(), "sw-skills-wt-"));
	await rmdir(wt);
	git("worktree", "add", "--quiet", "--detach", wt);
	const agentDir = await mkdtemp(join(tmpdir(), "sw-agent-"));

	const { stdout, stderr } = await exec(["skills"], { cwd: wt, agentDir });

	assert.equal(stderr, "");
	// git lists the main checkout by its real path (/private/var/... for a macOS tmpdir).
	assert.equal(
		stdout.trim(),
		`${NO_GROUPS} (skillGroups and skillSources in ${join(realpathSync(main), ".shiftwork", "shiftwork.json")}, or the user config ${join(agentDir, "shiftwork.json")})`,
	);
});

test("shiftwork skills exits 1 when --dir does not exist, instead of reporting no skill groups", async () => {
	const missing = join(await mkdtemp(join(tmpdir(), "sw-skills-")), "typo");

	await assert.rejects(exec(["skills", "--dir", missing]), (error) => {
		assert.equal(error.code, 1);
		assert.equal(error.stdout, "");
		assert.equal(error.stderr.trim(), `shiftwork: --dir ${missing}: no such directory`);
		return true;
	});
});

test("shiftwork skills without --dir names the missing current directory, not --dir", async () => {
	const gone = join(await mkdtemp(join(tmpdir(), "sw-skills-")), "gone");

	await assert.rejects(skillsCommand([], { cwd: gone, log: () => {} }), (error) => {
		assert.equal(error.message, `current directory ${gone}: no such directory`);
		return true;
	});
});

test("shiftwork skills without --dir names the missing main checkout of a linked worktree, not --dir", async () => {
	const wt = await mkdtemp(join(tmpdir(), "sw-skills-wt-"));
	const main = join(await mkdtemp(join(tmpdir(), "sw-skills-")), "pruned");
	// A linked worktree (its git dir differs from the common dir) whose main checkout is gone.
	const exec = async (args) => {
		const command = args.slice(1).join(" ");
		if (command.endsWith("--git-dir")) return `${main}/.git/worktrees/wt\n`;
		if (command.endsWith("--git-common-dir")) return `${main}/.git\n`;
		if (command === "worktree list --porcelain") return `worktree ${main}\nHEAD abc\nbranch refs/heads/main\n\nworktree ${wt}\nHEAD abc\ndetached\n`;
		throw new Error(`unexpected ${args.join(" ")}`);
	};

	await assert.rejects(skillsCommand([], { cwd: wt, exec, log: () => {} }), (error) => {
		assert.equal(error.message, `main checkout ${main} (of the linked worktree ${wt}): no such directory`);
		return true;
	});
});

test("noGroupsLine names the files it is given, the user config last", () => {
	assert.equal(noGroupsLine(), NO_GROUPS);
	assert.equal(noGroupsLine({ project: "/repo/.pi/shiftwork.json" }), `${NO_GROUPS} (skillGroups and skillSources in /repo/.pi/shiftwork.json)`);
	assert.equal(
		noGroupsLine({ project: "/repo/.shiftwork/shiftwork.json", user: "/home/me/.pi/agent/shiftwork.json" }),
		`${NO_GROUPS} (skillGroups and skillSources in /repo/.shiftwork/shiftwork.json, or the user config /home/me/.pi/agent/shiftwork.json)`,
	);
	assert.deepEqual(formatSkillCatalog({ groups: [], warnings: [] }, {}, { relativeTo: "/repo", configFiles: { project: "/repo/.shiftwork/shiftwork.json" } }), [
		`${NO_GROUPS} (skillGroups and skillSources in /repo/.shiftwork/shiftwork.json)`,
	]);
});

test("shiftwork skills exits 1 with the config's error when the config does not validate", async () => {
	const root = await repo({ model: "fake/m1", tiers: { quick: { chain: ["fake/m1"], skills: ["nosuch"] } } });

	await assert.rejects(exec(["skills", "--dir", root]), (error) => {
		assert.equal(error.code, 1);
		assert.match(error.stderr, /tiers\.quick\.skills: unknown skill group "nosuch"/);
		return true;
	});
});

test("groupTiers lists the granting and preloading tiers in config order", () => {
	assert.deepEqual(groupTiers(CONFIG, "core"), { grants: ["quick", "standard"], preloads: ["quick", "standard"] });
	assert.deepEqual(groupTiers(CONFIG, "design"), { grants: ["standard"], preloads: [] });
	assert.deepEqual(groupTiers(CONFIG, "git"), { grants: [], preloads: [] });
	assert.deepEqual(groupTiers({}, "core"), { grants: [], preloads: [] });
});

test("formatSkillCatalog shows a path outside relativeTo in full and an unknown source by name", () => {
	const catalog = {
		groups: [
			{
				name: "shared",
				skills: [
					{ source: "tdd", name: "tdd", description: "", path: "/repo/skills/tdd/SKILL.md", missing: false },
					{ source: "home", name: "home", description: "", path: "/opt/skills/home/SKILL.md", missing: false },
					{ source: "gone", name: "gone", description: "", path: "/repo/skills/gone", missing: true },
					{ source: "nosuch", name: "nosuch", description: "", path: null, missing: true },
				],
			},
			{ name: "empty", skills: [] },
		],
		warnings: [],
	};

	assert.deepEqual(formatSkillCatalog(catalog, {}, { relativeTo: "/repo" }), [
		"shared · tiers: none",
		"  tdd  skills/tdd/SKILL.md",
		"  home  /opt/skills/home/SKILL.md",
		"  gone  missing: skills/gone",
		'  nosuch  missing: unknown skill source "nosuch"',
		"empty · tiers: none",
		"  (no skills)",
		"",
		"2 groups, 4 skills, 2 missing",
	]);
	// Without relativeTo (a linked worktree reading the main checkout), every path is in full.
	assert.deepEqual(formatSkillCatalog(catalog, {}).slice(1, 4), [
		"  tdd  /repo/skills/tdd/SKILL.md",
		"  home  /opt/skills/home/SKILL.md",
		"  gone  missing: /repo/skills/gone",
	]);
	assert.deepEqual(formatSkillCatalog(catalog, {}, { relativeTo: null }), formatSkillCatalog(catalog, {}));
});
