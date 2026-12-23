import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { failureReason } from "../../src/core/index.js";

// failureReason (design §3.11): an error's reason for a line the reconcile step posts to an issue.

const root = "/work/repo";
const home = () => "/Users/me";

test("failureReason makes a path under the repo root repo-relative, the root alone `.`, and one under the home directory start with `~`", () => {
	const error = new Error("ENOENT: no such file or directory, open '/work/repo/.scratch/f/issues/01-a.md'");
	assert.equal(failureReason(error, root, { homedir: home }), "ENOENT: no such file or directory, open '.scratch/f/issues/01-a.md'");
	assert.equal(failureReason(new Error("cannot read /work/repo"), root, { homedir: home }), "cannot read .");
	assert.equal(failureReason(new Error("EACCES: permission denied, open '/Users/me/.pi/agent/settings.json'"), root, { homedir: home }), "EACCES: permission denied, open '~/.pi/agent/settings.json'");
	// A repo under the home directory is made repo-relative first.
	assert.equal(failureReason(new Error("bad /Users/me/repo/src/a.js"), "/Users/me/repo", { homedir: home }), "bad src/a.js");
	// A trailing slash on the root is the same root.
	assert.equal(failureReason(new Error("bad /work/repo/src/a.js"), "/work/repo/", { homedir: home }), "bad src/a.js");
	// A directory whose name only starts with one of them is another directory.
	assert.equal(failureReason(new Error("bad /Users/me2/x and /work/repo2/y"), root, { homedir: home }), "bad /Users/me2/x and /work/repo2/y");
});

test("failureReason leaves a path that only ends like the root or the home directory: it is another directory's", () => {
	assert.equal(failureReason(new Error("bad /outside/work/repo/x"), root, { homedir: home }), "bad /outside/work/repo/x");
	assert.equal(failureReason(new Error("bad /mnt/backup/Users/me/notes.md"), root, { homedir: home }), "bad /mnt/backup/Users/me/notes.md");
	assert.equal(failureReason(new Error("bad ../work/repo/x and a-/work/repo"), root, { homedir: home }), "bad ../work/repo/x and a-/work/repo");
	// Where a path starts it is still shortened: after a quote, a bracket, a colon, an equals sign, a file URL.
	assert.equal(failureReason(new Error("open '/work/repo/a' (/work/repo/b) at:/work/repo/c cwd=/work/repo"), root, { homedir: home }), "open 'a' (b) at:c cwd=.");
	assert.equal(failureReason(new Error("imported from file:///work/repo/src/a.js"), root, { homedir: home }), "imported from file://src/a.js");
});

test("failureReason matches a home directory given with a trailing slash (HOME=/Users/me/)", () => {
	const reason = failureReason(new Error("EACCES: permission denied, open '/Users/me/.pi/agent/auth.json'"), root, { homedir: () => "/Users/me/" });
	assert.equal(reason, "EACCES: permission denied, open '~/.pi/agent/auth.json'");
	assert.ok(!reason.includes("/Users/me"), reason);
	assert.equal(failureReason(new Error("cannot read /Users/me"), root, { homedir: () => "/Users/me//" }), "cannot read ~");
});

test("failureReason never throws when the home directory cannot be read: the root is still made repo-relative", () => {
	const throwing = () => {
		throw Object.assign(new Error("A system error occurred: uv_os_homedir returned ENOENT"), { code: "ERR_SYSTEM_ERROR" });
	};
	assert.equal(failureReason(new Error("bad /work/repo/src/a.js under /Users/me/x"), root, { homedir: throwing }), "bad src/a.js under /Users/me/x");
	// An empty home directory is no directory to hide either (it would resolve to the process's cwd).
	assert.equal(failureReason(new Error(`bad ${join(process.cwd(), "x")}`), root, { homedir: () => "" }), `bad ${join(process.cwd(), "x")}`);
});

test("failureReason takes the first line that is not blank, and cuts it to max characters", () => {
	assert.equal(failureReason(new Error("disk full\nat restoreTicket (/work/repo/src/x.js:1:1)"), root, { homedir: home }), "disk full");
	assert.equal(failureReason(new Error("\n  \nlock timeout\nmore"), root, { homedir: home }), "lock timeout");
	const long = `${"x".repeat(250)}`;
	const cut = failureReason(new Error(long), root, { homedir: home });
	assert.equal(cut.length, 200);
	assert.equal(cut, `${"x".repeat(199)}…`);
	assert.equal(failureReason(new Error(long), root, { homedir: home, max: 20 }), `${"x".repeat(19)}…`);
	// The cut comes after the paths are shortened: a reason that fits once shortened is whole.
	const path = `/work/repo/${"d/".repeat(95)}f.js`;
	assert.equal(failureReason(new Error(path), root, { homedir: home }), `${"d/".repeat(95)}f.js`);
});

test("failureReason gives `unknown error` for an empty message, and reads strings and values without a message", () => {
	assert.equal(failureReason(new Error(""), root, { homedir: home }), "unknown error");
	assert.equal(failureReason(new Error("\n \n"), root, { homedir: home }), "unknown error");
	assert.equal(failureReason(undefined, root, { homedir: home }), "unknown error");
	assert.equal(failureReason(null, root, { homedir: home }), "unknown error");
	assert.equal(failureReason("no worktree at /work/repo/.worktrees/f-01", root, { homedir: home }), "no worktree at .worktrees/f-01");
	assert.equal(failureReason({ message: "EPERM /Users/me/x" }, root, { homedir: home }), "EPERM ~/x");
});

test("failureReason uses os.homedir by default", () => {
	const mine = homedir();
	if (!mine || mine === "/") return;
	assert.equal(failureReason(new Error(`EACCES ${join(mine, "secret")}`), root), "EACCES ~/secret");
});
