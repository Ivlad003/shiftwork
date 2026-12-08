import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { migrate } from "../src/migrate.js";

const bin = fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));

/** A legacy repo: Shiftwork's files plus pi's own settings under `.pi/`. */
async function legacyRepo(runState) {
	const root = await mkdtemp(join(tmpdir(), "sw-migrate-"));
	await mkdir(join(root, ".pi", "skills"), { recursive: true });
	await writeFile(join(root, ".pi", "settings.json"), "{}");
	await writeFile(join(root, ".pi", "shiftwork.json"), '{"model":"a/b"}');
	await writeFile(join(root, ".pi", "shiftwork-worker.md"), "worker");
	await writeFile(join(root, ".pi", "shiftwork-run.json"), JSON.stringify(runState ?? { runners: [{ pid: 1, running: false }] }));
	return root;
}

function capture() {
	const out = [];
	const err = [];
	return { out, err, log: (l) => out.push(l), error: (l) => err.push(l) };
}

test("migrate --dry-run prints the moves and changes nothing", async () => {
	const root = await legacyRepo();
	const io = capture();
	assert.equal(await migrate(["--dry-run", "--dir", root], io), 0);
	assert.deepEqual(io.out.slice(0, 3), [
		"would move .pi/shiftwork-run.json → .shiftwork/shiftwork-run.json",
		"would move .pi/shiftwork-worker.md → .shiftwork/shiftwork-worker.md",
		"would move .pi/shiftwork.json → .shiftwork/shiftwork.json",
	]);
	assert.equal(existsSync(join(root, ".shiftwork")), false);
	assert.equal(existsSync(join(root, ".pi", "shiftwork.json")), true);
});

test("migrate moves Shiftwork's files to .shiftwork/ and leaves pi's own in .pi/", async () => {
	const root = await legacyRepo();
	const io = capture();
	assert.equal(await migrate(["--dir", root], io), 0);
	assert.ok(io.out.includes("moved .pi/shiftwork.json → .shiftwork/shiftwork.json"), io.out.join("\n"));
	assert.equal(await readFile(join(root, ".shiftwork", "shiftwork.json"), "utf8"), '{"model":"a/b"}');
	assert.equal(existsSync(join(root, ".shiftwork", "shiftwork-worker.md")), true);
	assert.equal(existsSync(join(root, ".shiftwork", "shiftwork-run.json")), true);
	assert.equal(existsSync(join(root, ".pi", "shiftwork.json")), false);
	assert.equal(existsSync(join(root, ".pi", "settings.json")), true, "pi's settings stay");
	assert.equal(existsSync(join(root, ".pi", "skills")), true, "pi's skills stay");
});

test("migrate moves the jobs file and its item state too", async () => {
	const root = await legacyRepo();
	await writeFile(join(root, ".pi", "jobs.json"), '{"jobs":[]}');
	await writeFile(join(root, ".pi", "jobs-state.json"), '{"jobs":{}}');
	const io = capture();
	assert.equal(await migrate(["--dir", root], io), 0);
	assert.ok(io.out.includes("moved .pi/jobs.json → .shiftwork/jobs.json"), io.out.join("\n"));
	assert.equal(await readFile(join(root, ".shiftwork", "jobs.json"), "utf8"), '{"jobs":[]}');
	assert.equal(await readFile(join(root, ".shiftwork", "jobs-state.json"), "utf8"), '{"jobs":{}}');
	assert.equal(existsSync(join(root, ".pi", "jobs.json")), false);
	assert.equal(existsSync(join(root, ".pi", "jobs-state.json")), false);
	assert.equal(existsSync(join(root, ".pi", "settings.json")), true, "pi's settings stay");
});

test("migrate picks up a jobs file that an earlier migrate left in .pi/", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-migrate-"));
	await mkdir(join(root, ".pi"));
	await mkdir(join(root, ".shiftwork"));
	await writeFile(join(root, ".pi", "jobs.json"), '{"jobs":[]}');
	await writeFile(join(root, ".shiftwork", "shiftwork.json"), "{}");
	const io = capture();
	assert.equal(await migrate(["--dir", root], io), 0);
	assert.deepEqual(io.out, ["moved .pi/jobs.json → .shiftwork/jobs.json", "1 file moved; pi's own files stay in .pi/"]);
	assert.equal(existsSync(join(root, ".shiftwork", "jobs.json")), true);
	assert.equal(existsSync(join(root, ".pi", "jobs.json")), false);
});

test("migrate is idempotent and skips files already in .shiftwork/", async () => {
	const root = await legacyRepo();
	await mkdir(join(root, ".shiftwork"));
	await writeFile(join(root, ".shiftwork", "shiftwork.json"), '{"model":"new/one"}');
	const io = capture();
	assert.equal(await migrate(["--dir", root], io), 0);
	assert.ok(io.out.some((l) => /^skip .*shiftwork\.json \(already in \.shiftwork\/\)/.test(l)), io.out.join("\n"));
	assert.equal(await readFile(join(root, ".shiftwork", "shiftwork.json"), "utf8"), '{"model":"new/one"}', "the new file wins");
	assert.equal(existsSync(join(root, ".pi", "shiftwork.json")), true, "the skipped legacy file is left in place");

	const again = capture();
	assert.equal(await migrate(["--dir", root], again), 0);
	assert.ok(!again.out.some((l) => l.startsWith("moved")), again.out.join("\n"));
});

test("migrate on a repo without legacy files has nothing to do", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-migrate-"));
	const io = capture();
	assert.equal(await migrate(["--dir", root], io), 0);
	assert.match(io.out.join("\n"), /nothing to migrate/);
});

test("migrate refuses while a runner is live", async () => {
	const root = await legacyRepo({ runners: [{ pid: process.pid, running: true }] });
	const io = capture();
	assert.equal(await migrate(["--dir", root], io), 1);
	assert.match(io.err.join("\n"), new RegExp(`runner pid ${process.pid} is live`));
	assert.equal(existsSync(join(root, ".pi", "shiftwork.json")), true);
	assert.equal(existsSync(join(root, ".shiftwork")), false);
});

test("shiftwork migrate is wired into the CLI and its help", async () => {
	const root = await legacyRepo();
	const { stdout } = await promisify(execFile)(process.execPath, [bin, "migrate", "--dir", root]);
	assert.match(stdout, /moved \.pi\/shiftwork\.json → \.shiftwork\/shiftwork\.json/);
	const help = await promisify(execFile)(process.execPath, [bin, "help"]);
	assert.match(help.stdout, /shiftwork migrate \[--dry-run\]/);
});

test("migrate takes the .agents/skills/ line an earlier version left out of info/exclude, and nothing else", async () => {
	const { execFileSync } = await import("node:child_process");
	const root = await mkdtemp(join(tmpdir(), "sw-migrate-git-"));
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
	const exclude = join(root, ".git", "info", "exclude");
	await mkdir(join(root, ".git", "info"), { recursive: true });
	const block = "# shiftwork shift 1b2c: skill links, removed when the shift ends\n/.agents/skills/tdd\n";
	await writeFile(exclude, `# git's own comment\n*.local\n.agents/skills/\n${block}`);
	// The line did its harm here: a skill the repo adds is invisible to git.
	await mkdir(join(root, ".agents", "skills", "mine"), { recursive: true });
	await writeFile(join(root, ".agents", "skills", "mine", "SKILL.md"), "# mine\n");
	const untracked = () => execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root, encoding: "utf8" });
	assert.equal(untracked(), "");

	const dry = capture();
	assert.equal(await migrate(["--dry-run", "--dir", root], dry), 0);
	assert.deepEqual(dry.out, ['would remove the ".agents/skills/" line from .git/info/exclude']);
	assert.match(await readFile(exclude, "utf8"), /^\.agents\/skills\/$/m);

	const io = capture();
	assert.equal(await migrate(["--dir", root], io), 0);
	assert.match(io.out.join("\n"), /removed the "\.agents\/skills\/" line from \.git\/info\/exclude/);
	assert.equal(await readFile(exclude, "utf8"), `# git's own comment\n*.local\n${block}`);
	assert.match(untracked(), /\.agents\/skills\/mine\/SKILL\.md/);

	const again = capture();
	assert.equal(await migrate(["--dir", root], again), 0);
	assert.match(again.out.join("\n"), /nothing to migrate/);
});

test("a repo that still has the legacy line is told so, with the command that removes it", async () => {
	const { hasLegacySkillsExclude, hintLegacySkillsExclude, withoutLegacySkillsExclude } = await import("../src/skills-exclude.js");
	const said = [];
	hintLegacySkillsExclude("/repo/.git/info/exclude", "*.local\n  .agents/skills/  \n", (line) => said.push(line));
	hintLegacySkillsExclude("/repo/.git/info/exclude", "*.local\n/.agents/skills/tdd\n", (line) => said.push(line));
	assert.equal(said.length, 1);
	assert.match(said[0], /\/repo\/\.git\/info\/exclude still has "\.agents\/skills\/".*shiftwork migrate/);
	// A shift's own anchored lines are not the legacy line.
	assert.equal(hasLegacySkillsExclude("/.agents/skills/tdd\n/sub/.agents/skills/tdd\n"), false);
	assert.equal(withoutLegacySkillsExclude("a\n.agents/skills/\nb\n"), "a\nb\n");
});
