import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openTracker, runFrontier, validateConfig, withLock } from "../src/core/index.js";
import { createGitWorkspace, isGitRepo, worktreesOn } from "../src/git.js";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function repo() {
	const root = await mkdtemp(join(tmpdir(), "sw-git-"));
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "test@example.com");
	git(root, "config", "user.name", "Test");
	await mkdir(join(root, ".scratch", "f", "issues"), { recursive: true });
	await writeFile(join(root, ".scratch", "f", "issues", "01-a.md"), "# 01: A\n\n**Status:** ready-for-agent\n");
	await writeFile(join(root, "README.md"), "hello\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "init");
	return root;
}

const ticket = (root) => ({ feature: "f", number: "01", title: "A", path: join(root, ".scratch", "f", "issues", "01-a.md") });

test("prepare creates a worktree on shiftwork/<feature>-<NN> from the target branch", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });

	const { cwd } = await ws.prepare(ticket(root));

	assert.equal(git(cwd, "rev-parse", "--abbrev-ref", "HEAD"), "shiftwork/f-01");
	assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "hello\n");
	assert.notEqual(cwd, root);
});

test("land commits the worktree's work, merges it into the target and removes the worktree", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");

	const result = await ws.land(t);

	assert.equal(result.ok, true);
	assert.equal(await readFile(join(root, "feature.txt"), "utf8"), "done\n");
	assert.match(git(root, "log", "-1", "--format=%s"), /shiftwork: f\/01 A/);
	assert.equal(existsSync(cwd), false);
	assert.equal(git(root, "branch", "--list", "shiftwork/f-01"), "");
});

test("the worktree's copy of the tracker is never landed over the main checkout's tickets", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "# 01: A\n\n**Status:** hacked\n");
	await writeFile(join(cwd, "feature.txt"), "done\n");
	await writeFile(t.path, "# 01: A\n\n**Status:** claimed\n");

	assert.equal((await ws.land(t)).ok, true);

	assert.equal(await readFile(t.path, "utf8"), "# 01: A\n\n**Status:** claimed\n");
});

test("a dirty main checkout doesn't block preparing or landing", async () => {
	const root = await repo();
	await writeFile(join(root, "README.md"), "local edit\n");
	await writeFile(join(root, "scratch-notes.txt"), "untracked\n");
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");

	assert.equal((await ws.land(t)).ok, true);
	assert.equal(await readFile(join(root, "README.md"), "utf8"), "local edit\n");
	assert.ok(existsSync(join(root, "feature.txt")));
});

test("a diverged target rebases the branch onto it; landing again fast-forwards", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	await writeFile(join(root, "other.txt"), "meanwhile\n");
	git(root, "add", "other.txt");
	git(root, "commit", "-q", "-m", "meanwhile");

	const moved = await ws.land(t);

	assert.equal(moved.ok, false);
	assert.match(moved.rebase, /^[0-9a-f]{7,}$/);
	assert.match(moved.message, /rebased onto it/);
	assert.equal((await ws.land(t)).ok, true);
	assert.equal(await readFile(join(root, "feature.txt"), "utf8"), "done\n");
	assert.equal(git(root, "log", "-1", "--format=%p").split(" ").length, 1, "no merge commit: the landing fast-forwards");
});

test("a target moved by a parallel landing rebases the branch; landing again fast-forwards", async () => {
	const root = await repo();
	await writeFile(join(root, "shared.txt"), "one\ntwo\nthree\nfour\nfive\nsix\n");
	git(root, "add", "shared.txt");
	git(root, "commit", "-q", "-m", "shared");
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t1 = ticket(root);
	const t2 = { ...ticket(root), number: "02", title: "B", path: join(root, ".scratch", "f", "issues", "02-b.md") };
	const a = await ws.prepare(t1);
	const b = await ws.prepare(t2);
	// Two worktrees from the same target, editing different lines of one file.
	await writeFile(join(a.cwd, "shared.txt"), "ONE\ntwo\nthree\nfour\nfive\nsix\n");
	await writeFile(join(b.cwd, "shared.txt"), "one\ntwo\nthree\nfour\nfive\nSIX\n");

	assert.equal((await ws.land(t1)).ok, true);
	const moved = await ws.land(t2);

	assert.equal(moved.ok, false);
	assert.match(moved.rebase, /^[0-9a-f]{7,}$/);
	// The rebased worktree holds both tickets' work: the state the gate re-runs on.
	assert.equal(await readFile(join(b.cwd, "shared.txt"), "utf8"), "ONE\ntwo\nthree\nfour\nfive\nSIX\n");

	const landed = await ws.land(t2);

	assert.equal(landed.ok, true);
	assert.equal(await readFile(join(root, "shared.txt"), "utf8"), "ONE\ntwo\nthree\nfour\nfive\nSIX\n");
	assert.equal(existsSync(b.cwd), false);
});

test("a dirty tracker copy doesn't stop the rebase onto a moved target: the gate re-runs before landing", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	// The agent edited its copy of the tracker: never committed, so the worktree stays dirty.
	await writeFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "# 01: A\n\n**Status:** worktree\n");
	await writeFile(join(root, "other.txt"), "meanwhile\n");
	git(root, "add", "other.txt");
	git(root, "commit", "-q", "-m", "meanwhile");

	const moved = await ws.land(t);

	assert.equal(moved.ok, false);
	assert.match(moved.rebase ?? "", /^[0-9a-f]{7,}$/, `a moved target means re-verify, never a plain merge: ${moved.message}`);
	assert.equal(existsSync(join(root, "feature.txt")), false, "nothing landed unverified");
	assert.equal(await readFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "utf8"), "# 01: A\n\n**Status:** worktree\n");
	assert.equal((await ws.land(t)).ok, true);
	assert.equal(await readFile(join(root, "feature.txt"), "utf8"), "done\n");
});

test("a tracker copy edited on both sides still rebases, and leaves no unmerged paths behind", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	await writeFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "# 01: A\n\n**Status:** worktree\n");
	await writeFile(t.path, "# 01: A\n\n**Status:** claimed\n");
	git(root, "commit", "-q", "-am", "tickets");

	const moved = await ws.land(t);

	assert.match(moved.rebase ?? "", /^[0-9a-f]{7,}$/, moved.message);
	assert.equal(git(cwd, "diff", "--name-only", "--diff-filter=U"), "");
	assert.equal(git(root, "stash", "list"), "", "the conflicted autostash is not left in the shared stash list");
	assert.equal((await ws.land(t)).ok, true);
	assert.equal(await readFile(t.path, "utf8"), "# 01: A\n\n**Status:** claimed\n");
});

test("a rebase that refuses to run (no conflict) fails the landing instead of merging unverified", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	// An untracked tracker file the moved target also adds: the rebase would overwrite it.
	await writeFile(join(cwd, ".scratch", "f", "issues", "02-b.md"), "worktree\n");
	await writeFile(join(root, ".scratch", "f", "issues", "02-b.md"), "target\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "new ticket");
	const head = git(root, "rev-parse", "HEAD");

	const result = await ws.land(t);

	assert.equal(result.ok, false);
	assert.equal(result.rebase, undefined);
	assert.equal(result.conflict, undefined);
	assert.match(result.message, /kept/);
	assert.equal(git(root, "rev-parse", "HEAD"), head, "the target is untouched");
	assert.equal(existsSync(join(root, "feature.txt")), false);
	assert.equal(git(root, "branch", "--list", "--format=%(refname:short)", "shiftwork/f-01"), "shiftwork/f-01");
});

test("land waits for the repo's cross-process landing lock, not the shared-state lock", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	const order = [];

	let landing;
	await withLock(root, async () => {
		landing = ws.land(t).then((r) => {
			order.push("landed");
			return r;
		});
		await new Promise((resolve) => setTimeout(resolve, 1000));
		order.push("released");
	}, { name: "land" });

	assert.equal((await landing).ok, true);
	assert.deepEqual(order, ["released", "landed"]);
});

test("a conflicting parallel landing keeps the branch, and redo starts fresh from the new target", async () => {
	const root = await repo();
	await writeFile(join(root, "shared.txt"), "one\ntwo\nthree\n");
	git(root, "add", "shared.txt");
	git(root, "commit", "-q", "-m", "shared");
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t1 = ticket(root);
	const t2 = { ...ticket(root), number: "02", title: "B", path: join(root, ".scratch", "f", "issues", "02-b.md") };
	const a = await ws.prepare(t1);
	const b = await ws.prepare(t2);
	// The same line edited differently: the second landing conflicts with the first.
	await writeFile(join(a.cwd, "shared.txt"), "ONE\ntwo\nthree\n");
	await writeFile(join(b.cwd, "shared.txt"), "TWO!\ntwo\nthree\n");

	assert.equal((await ws.land(t1)).ok, true);
	const result = await ws.land(t2);

	assert.equal(result.ok, false);
	assert.deepEqual(result.conflict.files, ["shared.txt"]);
	assert.match(result.conflict.commit, /^[0-9a-f]{7,}$/);
	assert.match(result.message, /conflict/i);
	// The rebase was aborted: nothing changed, in the worktree or the main checkout.
	assert.equal(await readFile(join(b.cwd, "shared.txt"), "utf8"), "TWO!\ntwo\nthree\n");
	assert.equal(git(b.cwd, "status", "--porcelain"), "");
	assert.equal(git(root, "status", "--porcelain"), "");

	await ws.redo(t2);

	assert.equal(existsSync(b.cwd), false);
	assert.equal(git(root, "branch", "--list", "shiftwork/f-02"), "");

	const fresh = await ws.prepare(t2);

	assert.equal(await readFile(join(fresh.cwd, "shared.txt"), "utf8"), "ONE\ntwo\nthree\n");
	assert.equal(git(fresh.cwd, "rev-list", "--count", "main..HEAD"), "0");
});

test("a merge conflict keeps the branch and reports it", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "README.md"), "theirs\n");
	await writeFile(join(root, "README.md"), "ours\n");
	git(root, "commit", "-q", "-am", "ours");

	const result = await ws.land(t);

	assert.equal(result.ok, false);
	assert.match(result.message, /conflict/i);
	assert.equal(git(root, "status", "--porcelain"), "");
	assert.equal(git(root, "branch", "--list", "--format=%(refname:short)", "shiftwork/f-01"), "shiftwork/f-01");
});

test("keep leaves the branch; a re-run reuses it", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "partial.txt"), "wip\n");
	await ws.keep(t);

	const again = await ws.prepare(t);

	assert.equal(git(again.cwd, "rev-parse", "--abbrev-ref", "HEAD"), "shiftwork/f-01");
	assert.equal(await readFile(join(again.cwd, "partial.txt"), "utf8"), "wip\n");
});

test("setup commands run in a new worktree", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo ready > setup.txt"] });

	const { cwd } = await ws.prepare(ticket(root));

	assert.equal(await readFile(join(cwd, "setup.txt"), "utf8"), "ready\n");
});

test("diffStat reports what changed in the worktree", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const { cwd } = await ws.prepare(ticket(root));
	await writeFile(join(cwd, "README.md"), "changed\n");

	assert.match(await ws.diffStat(ticket(root)), /README\.md/);
});

test("files created by setup commands are never committed", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["mkdir -p deps && echo x > deps/lib.js", "echo y > cache.txt"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");

	assert.equal((await ws.land(t)).ok, true);

	assert.equal(existsSync(join(root, "feature.txt")), true);
	assert.equal(existsSync(join(root, "deps")), false);
	assert.equal(existsSync(join(root, "cache.txt")), false);
});

test("hasChanges sees commits and uncommitted work, but not the tracker copy or setup output", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo x > setup-out.txt"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "edited copy\n");
	assert.equal(await ws.hasChanges(t), false);

	await writeFile(join(cwd, "feature.txt"), "done\n");
	assert.equal(await ws.hasChanges(t), true);

	git(cwd, "add", "feature.txt");
	git(cwd, "commit", "-q", "-m", "work");
	assert.equal(await ws.hasChanges(t), true);
});

test("commit puts the work on the branch with the landing's message; land then merges that commit", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");

	assert.equal(await ws.commit(t), true);
	// A before-land reviewer's range: the shift's work is in it, new files included.
	assert.equal(git(cwd, "diff", "--name-only", `${await ws.target()}...HEAD`), "feature.txt");
	assert.match(git(cwd, "log", "-1", "--format=%s"), /shiftwork: f\/01 A/);
	assert.equal(await ws.commit(t), false, "nothing left to commit");

	const result = await ws.land(t);
	assert.equal(result.ok, true);
	assert.match(git(root, "log", "-1", "--format=%s"), /shiftwork: f\/01 A/);
	assert.equal(git(root, "log", "--format=%s", "--grep", "shiftwork: f/01").split("\n").length, 1, "one commit, not an extra empty one");
	assert.equal(await readFile(join(root, "feature.txt"), "utf8"), "done\n");
});

test("discardAfterReview drops what the review round left; land merges exactly the committed work", async () => {
	const root = await repo();
	await writeFile(join(root, ".gitignore"), "junk.log\n");
	git(root, "add", ".gitignore");
	git(root, "commit", "-q", "-m", "ignore");
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo x > setup-out.txt"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	// The commit a before-land reviewer saw: this is all the branch carries.
	assert.equal(await ws.commit(t), true);
	// The review round leaves things behind: an edit to the committed work, an untracked file,
	// an ignored file, and edits to the tracker copy and setup output.
	await writeFile(join(cwd, "feature.txt"), "done\nreviewer edit\n");
	await writeFile(join(cwd, "stray.txt"), "untracked stray\n");
	await writeFile(join(cwd, "junk.log"), "ignored, stays\n");
	await writeFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "edited tracker copy\n");
	await writeFile(join(cwd, "setup-out.txt"), "y\n");

	assert.deepEqual(await ws.discardAfterReview(t), ["feature.txt", "stray.txt"], "only the strays are discarded");

	assert.equal(await readFile(join(cwd, "feature.txt"), "utf8"), "done\n", "the reviewer's edit is reverted");
	assert.equal(existsSync(join(cwd, "stray.txt")), false, "the untracked file is removed");
	assert.equal(existsSync(join(cwd, "junk.log")), true, "ignored files stay (no -x)");
	assert.equal(await readFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "utf8"), "edited tracker copy\n", "the tracker copy is kept");
	assert.equal(await readFile(join(cwd, "setup-out.txt"), "utf8"), "y\n", "setup output is kept");
	assert.deepEqual(await ws.discardAfterReview(t), [], "nothing left to discard");

	const result = await ws.land(t);

	assert.equal(result.ok, true);
	assert.equal(await readFile(join(root, "feature.txt"), "utf8"), "done\n", "the landing carries the committed work, not the reviewer's edit");
	assert.equal(existsSync(join(root, "stray.txt")), false, "the stray file never landed");
	assert.equal(git(root, "log", "--format=%s", "--grep", "shiftwork: f/01").split("\n").length, 1, "one landing commit, no unseen second one");
});

test("after a rebase, discardAfterReview drops what the re-verify left; the next land merges only the reviewed commit", async () => {
	const root = await repo();
	await writeFile(join(root, ".gitignore"), "junk.log\n");
	git(root, "add", ".gitignore");
	git(root, "commit", "-q", "-m", "ignore");
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	// The commit a before-land review saw, and the first discard: nothing left to drop.
	assert.equal(await ws.commit(t), true);
	assert.deepEqual(await ws.discardAfterReview(t), []);
	// A parallel landing moves the target: the first land rebases the branch onto it.
	await writeFile(join(root, "other.txt"), "meanwhile\n");
	git(root, "add", "other.txt");
	git(root, "commit", "-q", "-m", "meanwhile");
	const moved = await ws.land(t);
	assert.equal(moved.ok, false);
	assert.match(moved.rebase, /^[0-9a-f]{7,}$/);
	// The re-verify runs on the rebased worktree and leaves strays behind: an edit to the
	// committed work, an untracked file and an ignored file.
	await writeFile(join(cwd, "feature.txt"), "done\nre-verify edit\n");
	await writeFile(join(cwd, "stray.txt"), "re-verify stray\n");
	await writeFile(join(cwd, "junk.log"), "ignored, stays\n");

	assert.deepEqual(await ws.discardAfterReview(t), ["feature.txt", "stray.txt"], "what the re-verify left is discarded again");
	assert.equal(await readFile(join(cwd, "feature.txt"), "utf8"), "done\n", "the re-verify's edit is reverted");
	assert.equal(existsSync(join(cwd, "stray.txt")), false, "the re-verify's stray is removed");
	assert.equal(existsSync(join(cwd, "junk.log")), true, "ignored files stay (no -x)");

	const result = await ws.land(t);

	assert.equal(result.ok, true);
	assert.equal(await readFile(join(root, "feature.txt"), "utf8"), "done\n", "the landing carries the reviewed commit, not the re-verify's edit");
	assert.equal(existsSync(join(root, "stray.txt")), false, "the re-verify's stray never lands");
	assert.equal(git(root, "log", "--format=%s", "--grep", "shiftwork: f/01").split("\n").length, 1, "one landing commit, no unseen second one");
});

test("a dual candidate (suffix) gets its own branch and worktree; diff shows its committed work against the target", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const a = { ...ticket(root), suffix: "a" };
	const b = { ...ticket(root), suffix: "b" };

	const { cwd: cwdA, branch: branchA } = await ws.prepare(a);
	const { cwd: cwdB } = await ws.prepare(b);

	assert.equal(branchA, "shiftwork/f-01-a");
	assert.equal(git(cwdA, "rev-parse", "--abbrev-ref", "HEAD"), "shiftwork/f-01-a");
	assert.equal(git(cwdB, "rev-parse", "--abbrev-ref", "HEAD"), "shiftwork/f-01-b");
	assert.notEqual(cwdA, cwdB);
	await writeFile(join(cwdA, "a.txt"), "from a\n");
	assert.equal(await ws.commit(a), true);
	assert.match(git(cwdA, "log", "-1", "--format=%s"), /^shiftwork: f\/01-a A$/);

	const diff = await ws.diff(a);
	assert.equal(diff.branch, "shiftwork/f-01-a");
	assert.equal(diff.target, "main");
	assert.match(diff.stat, /a\.txt/);
	assert.equal((await ws.diff(b)).stat, "", "nothing committed on b");
	assert.equal(await ws.hasChanges(b), false);
	assert.equal(await ws.hasChanges(a), true);
});

test("prepare from a candidate's branch starts the ticket's own branch there; redo drops a candidate", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const a = { ...t, suffix: "a" };
	const { cwd: cwdA, branch: branchA } = await ws.prepare(a);
	await writeFile(join(cwdA, "a.txt"), "from a\n");
	await ws.commit(a);

	const { cwd, branch } = await ws.prepare(t, { from: branchA });

	assert.equal(branch, "shiftwork/f-01");
	assert.equal(await readFile(join(cwd, "a.txt"), "utf8"), "from a\n");
	await ws.redo(a);
	assert.equal(existsSync(cwdA), false);
	assert.equal(git(root, "branch", "--list", "shiftwork/f-01-a"), "");
	const landed = await ws.land(t);
	assert.equal(landed.ok, true);
	assert.equal(await readFile(join(root, "a.txt"), "utf8"), "from a\n");
});

test("changedFiles lists the branch's changes against the target, committed and uncommitted, without the tracker copy or setup output", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo x > setup-out.txt"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "edited copy\n");
	assert.deepEqual(await ws.changedFiles(t), []);

	await mkdir(join(cwd, "test"), { recursive: true });
	await writeFile(join(cwd, "test", "a.test.js"), "x\n");
	git(cwd, "add", "test/a.test.js");
	git(cwd, "commit", "-q", "-m", "work");
	await writeFile(join(cwd, "README.md"), "changed\n");
	await writeFile(join(cwd, "new.txt"), "new\n");
	assert.deepEqual((await ws.changedFiles(t)).sort(), ["README.md", "new.txt", "test/a.test.js"]);
	assert.deepEqual(await ws.changedFiles({ ...t, number: "09" }), [], "no worktree, nothing changed");
});

test("changedFiles and hasChanges judge the branch by its net change: a file changed or deleted in a commit and put back in the worktree is no change", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	const gitDir = git(cwd, "rev-parse", "--absolute-git-dir");

	// Committed (an advisor call's guard commits the shift's work), then restored in the worktree.
	await writeFile(join(cwd, "README.md"), "changed\n");
	assert.equal(await ws.commit(t), true);
	assert.deepEqual(await ws.changedFiles(t), ["README.md"]);
	assert.equal(await ws.hasChanges(t), true);
	await writeFile(join(cwd, "README.md"), "hello\n");
	const status = git(cwd, "status", "--porcelain");
	assert.deepEqual(await ws.changedFiles(t), []);
	assert.equal(await ws.hasChanges(t), false);
	assert.equal(git(cwd, "status", "--porcelain"), status, "the worktree's index is left as it was");
	// Two commits whose changes cancel out are no change either.
	assert.equal(await ws.commit(t), true);
	assert.equal(git(cwd, "rev-list", "--count", "main..HEAD"), "2");
	assert.equal(await ws.hasChanges(t), false);
	assert.deepEqual(await ws.changedFiles(t), []);

	// Deleted in a commit, then written back: an untracked file with the merge base's content.
	await rm(join(cwd, "README.md"));
	await ws.commit(t);
	assert.deepEqual(await ws.changedFiles(t), ["README.md"]);
	await writeFile(join(cwd, "README.md"), "hello\n");
	assert.equal(git(cwd, "status", "--porcelain"), "?? README.md");
	assert.deepEqual(await ws.changedFiles(t), []);
	assert.equal(await ws.hasChanges(t), false);
	// Written back with other content, it is a change.
	await writeFile(join(cwd, "README.md"), "hello again\n");
	assert.deepEqual(await ws.changedFiles(t), ["README.md"]);
	assert.equal(await ws.hasChanges(t), true);
	assert.deepEqual(
		(await readdir(gitDir)).filter((f) => f.startsWith("shiftwork-net-index")),
		[],
		"no scratch index left behind",
	);
});

/** A scripted backend for `runFrontier`: each `startShift` removes and writes its step's files in
 * the shift's directory, then ends after one turn with the step's text. */
function scriptedBackend(steps) {
	const shifts = [];
	return {
		name: "fake",
		shifts,
		async startShift(request) {
			const step = steps[shifts.length] ?? {};
			shifts.push(request);
			for (const rel of step.remove ?? []) await rm(join(request.cwd, rel));
			for (const [rel, content] of Object.entries(step.files ?? {})) await writeFile(join(request.cwd, rel), content);
			// What an agent does with git in its shift: each entry is one `git` command's arguments.
			for (const args of step.git ?? []) git(request.cwd, ...args);
			const events = [{ type: "turn", usage: { input: 10, output: 5, totalTokens: 15 }, costUsd: 0 }, ...(step.text ? [{ type: "text", text: step.text }] : []), { type: "end", stopReason: "stop" }];
			return {
				capabilities: { inPlaceHandoff: false },
				warnings: [],
				events: (async function* () {
					yield* events;
				})(),
				async steer() {},
				async abort() {},
			};
		},
	};
}

/** A Verify gate that treats each command as a file that must exist where the gate runs. */
async function fileGate(commands, cwd) {
	const results = commands.map((cmd) => (existsSync(join(cwd, cmd)) ? { cmd, code: 0, outputTail: "" } : { cmd, code: 1, outputTail: `${cmd}: missing` }));
	return { ok: results.every((r) => r.code === 0), results };
}

/** A repo whose ticket f/01 has the given Verify and Frozen lines, plus `files`, all committed on main. */
async function advisedRepo({ verify, frozen, files }) {
	const root = await mkdtemp(join(tmpdir(), "sw-git-"));
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "test@example.com");
	git(root, "config", "user.name", "Test");
	await mkdir(join(root, ".scratch", "f", "issues"), { recursive: true });
	const lines = [`**Verify:** \`${verify}\``, ...(frozen ? [`**Frozen:** \`${frozen}\``] : [])].join("\n");
	await writeFile(join(root, ".scratch", "f", "issues", "01-a.md"), `# 01: A\n\n**What to build:** something.\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n${lines}\n\n- [ ] It works\n`);
	for (const [rel, content] of Object.entries(files)) {
		await mkdir(join(root, rel, ".."), { recursive: true });
		await writeFile(join(root, rel), content);
	}
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "init");
	return root;
}

const advisedConfig = () =>
	validateConfig({
		defaultType: "code",
		thinking: "low",
		maxAttempts: 2,
		routing: { code: { tier: "standard" } },
		tiers: { standard: { chain: ["fake/m1"], thinking: "low" }, premium: { chain: ["adv/a1"], thinking: "high" } },
		review: false,
		advisor: true,
	});

const isAdvisorCall = (request) => request.systemPrompt.startsWith("# Shiftwork advisor");

test("with the advisor on, a frozen file its guard committed and the next shift restored is no frozen hit: the ticket resolves on its last attempt", async () => {
	const root = await advisedRepo({ verify: "done.txt", frozen: "test/**", files: { "test/a.test.js": "original\n", "README.md": "hello\n" } });
	const backend = scriptedBackend([
		// The gate passes on a weakened frozen test: a frozen-path hit, and an advice point.
		{ files: { "test/a.test.js": "weakened\n", "done.txt": "ok\n" } },
		{ text: "No notes." },
		// The last attempt (maxAttempts 2) puts the frozen test back.
		{ files: { "test/a.test.js": "original\n", "done.txt": "ok\n" } },
	]);
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });

	const summary = await runFrontier({ root, tracker: openTracker(root), backend, verify: fileGate, config: advisedConfig(), workspace: ws });

	assert.deepEqual(backend.shifts.map(isAdvisorCall), [false, true, false]);
	assert.deepEqual(summary.needsInfo, []);
	assert.deepEqual(summary.resolved.map((t) => t.number), ["01"]);
	const text = await readFile(join(root, ".scratch", "f", "issues", "01-a.md"), "utf8");
	assert.equal(text.match(/^- Frozen paths changed: .*$/gm)?.join("\n"), "- Frozen paths changed: test/a.test.js", "the first shift's hit only");
	assert.match(text, /### Shift 2 — [\s\S]*- Outcome: resolved/);
	assert.equal(await readFile(join(root, "test", "a.test.js"), "utf8"), "original\n");
	assert.equal(await readFile(join(root, "done.txt"), "utf8"), "ok\n");
});

test("with the advisor on, a deletion its guard committed and the next shift undid leaves the branch unchanged: a passing gate is needs-info, nothing lands", async () => {
	const root = await advisedRepo({ verify: "done.txt", files: { "done.txt": "ok\n" } });
	const backend = scriptedBackend([
		// The gate fails on a deleted tracked file: an advice point, whose guard commits the deletion.
		{ remove: ["done.txt"] },
		{ text: "No notes." },
		// Written back as it was: the branch's two commits change nothing in the end.
		{ files: { "done.txt": "ok\n" } },
	]);
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });

	const summary = await runFrontier({ root, tracker: openTracker(root), backend, verify: fileGate, config: advisedConfig(), workspace: ws });

	assert.deepEqual(backend.shifts.map(isAdvisorCall), [false, true, false]);
	assert.deepEqual(summary.resolved, []);
	assert.deepEqual(summary.needsInfo.map((t) => t.reason), ["verify gate passed but no shift changed anything: the gate doesn't test this ticket"]);
	assert.equal(git(root, "log", "--format=%s", "main"), "init", "nothing landed");
});

test("diffStat follows the content of untracked files, not only their names; setup output and the tracker copy don't count", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo x > setup-out.txt"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	const clean = await ws.diffStat(t);
	assert.doesNotMatch(clean, /untracked content/, "setup output alone is no untracked work");

	await mkdir(join(cwd, "src"));
	await writeFile(join(cwd, "src", "new.js"), "export const a = 1;\n");
	const first = await ws.diffStat(t);
	assert.match(first, /untracked content [0-9a-f]{12} \(1 file\)/);
	assert.equal(await ws.diffStat(t), first, "nothing written: the same text, so a real stall still shows");

	await writeFile(join(cwd, "src", "new.js"), "export const a = 1;\nexport const b = 2;\n");
	const second = await ws.diffStat(t);
	assert.notEqual(second, first, "more of the new file was written: not a stall");

	await writeFile(join(cwd, "setup-out.txt"), "rewritten by a build\n");
	await writeFile(join(cwd, ".scratch", "f", "issues", "02-new.md"), "# 02: B\n");
	assert.equal(await ws.diffStat(t), second);
});

test("commit leaves out the tracker copy and setup output even when the agent staged them itself", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo x > setup-out.txt"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	await writeFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "# 01: A\n\n**Status:** hacked\n");
	git(cwd, "add", "-A");

	assert.equal(await ws.commit(t), true);

	assert.deepEqual(git(cwd, "show", "--name-only", "--format=", "HEAD").split("\n"), ["feature.txt"]);
	const result = await ws.land(t);
	assert.equal(result.ok, true);
	assert.equal(await readFile(join(root, ".scratch", "f", "issues", "01-a.md"), "utf8"), "# 01: A\n\n**Status:** ready-for-agent\n");
	assert.equal(existsSync(join(root, "setup-out.txt")), false);
});

test("discardAfterReview drops what the reviewer staged too: a staged edit and a staged new file never land", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	assert.equal(await ws.commit(t), true);
	await writeFile(join(cwd, "feature.txt"), "done\nreviewer edit\n");
	await writeFile(join(cwd, "added.txt"), "reviewer file\n");
	git(cwd, "add", "-A");

	assert.deepEqual((await ws.discardAfterReview(t)).sort(), ["added.txt", "feature.txt"]);

	assert.equal(git(cwd, "status", "--porcelain"), "");
	const result = await ws.land(t);
	assert.equal(result.ok, true);
	assert.equal(await readFile(join(root, "feature.txt"), "utf8"), "done\n");
	assert.equal(existsSync(join(root, "added.txt")), false);
});

test("the default worktree folder is keyed by the repo's absolute path: `--dir .` in two repos never shares one", async () => {
	const [first, second] = [await repo(), await repo()];
	const cache = await mkdtemp(join(tmpdir(), "sw-git-cache-"));
	const before = { cwd: process.cwd(), cache: process.env.XDG_CACHE_HOME };
	process.env.XDG_CACHE_HOME = cache;
	try {
		const paths = [];
		for (const root of [first, second]) {
			process.chdir(root);
			const ws = createGitWorkspace({ root: "." });
			const { cwd } = await ws.prepare(ticket(root));
			paths.push(cwd);
			assert.equal(git(cwd, "rev-parse", "--abbrev-ref", "HEAD"), "shiftwork/f-01");
			// Same folder as the absolute root names: a relative and an absolute --dir agree.
			assert.equal((await createGitWorkspace({ root: process.cwd() }).prepare(ticket(root))).cwd, cwd);
		}
		assert.notEqual(paths[0], paths[1]);
	} finally {
		process.chdir(before.cwd);
		if (before.cache === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = before.cache;
	}
});

test("prepare moves a branch's worktree from where an earlier run left it, uncommitted work included", async () => {
	const root = await repo();
	const t = ticket(root);
	const old = await createGitWorkspace({ dir: `${root}-old`, root }).prepare(t);
	await writeFile(join(old.cwd, "wip.txt"), "half done\n");

	const ws = createGitWorkspace({ dir: `${root}-new`, root });
	const moved = await ws.prepare(t);

	assert.equal(moved.cwd, join(`${root}-new`, "f-01"));
	assert.equal(moved.reused, true);
	assert.equal(existsSync(old.cwd), false);
	assert.equal(await readFile(join(moved.cwd, "wip.txt"), "utf8"), "half done\n");
	assert.equal(git(moved.cwd, "rev-parse", "--abbrev-ref", "HEAD"), "shiftwork/f-01");
	assert.equal((await ws.land(t)).ok, true);
	assert.equal(await readFile(join(root, "wip.txt"), "utf8"), "half done\n");
});

test("a worktree whose setup failed is not taken for a ready one: the next prepare sets it up again", async () => {
	const root = await repo();
	const flag = join(await mkdtemp(join(tmpdir(), "sw-flag-")), "second-try");
	// Fails on the first run, works on the second.
	const setup = [`if [ -e "${flag}" ]; then echo ready > setup.txt; else touch "${flag}"; exit 7; fi`];
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup });
	const t = ticket(root);

	await assert.rejects(ws.prepare(t));
	assert.equal(existsSync(join(`${root}-worktrees`, "f-01", ".git")), false, "the half set-up worktree is gone");

	const second = await ws.prepare(t);
	assert.equal(second.reused, false);
	assert.equal(await readFile(join(second.cwd, "setup.txt"), "utf8"), "ready\n");
	assert.equal((await ws.prepare(t)).reused, true, "a worktree that was set up is reused as ever");
});

test("a worktree left mid-setup by a killed runner is made again", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo ready > setup.txt"] });
	const t = ticket(root);
	const first = await ws.prepare(t);
	// What a runner killed during setup leaves: the worktree, the marker, no setup output.
	await writeFile(join(git(first.cwd, "rev-parse", "--absolute-git-dir"), "shiftwork-setup-pending"), "");
	await rm(join(first.cwd, "setup.txt"));

	const again = await ws.prepare(t);

	assert.equal(again.reused, false);
	assert.equal(await readFile(join(again.cwd, "setup.txt"), "utf8"), "ready\n");
});

test("a tracked file setup changed stays out of the commit until the agent changes it too", async () => {
	const root = await repo();
	const setup = ["echo 'from setup' >> README.md"];
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup });

	// Setup's own change is setup output: not work, not landed.
	const quiet = ticket(root);
	const a = await ws.prepare(quiet);
	assert.equal(await ws.hasChanges(quiet), false);
	assert.deepEqual(await ws.changedFiles(quiet), []);
	await writeFile(join(a.cwd, "feature.txt"), "done\n");
	assert.equal((await ws.land(quiet)).ok, true);
	assert.equal(await readFile(join(root, "README.md"), "utf8"), "hello\n");

	// The agent's later change to the same file is the ticket's work: it lands.
	const edited = { ...ticket(root), number: "02" };
	const b = await ws.prepare(edited);
	await writeFile(join(b.cwd, "README.md"), "hello\nfrom setup\nand from the agent\n");
	assert.equal(await ws.hasChanges(edited), true);
	assert.deepEqual(await ws.changedFiles(edited), ["README.md"]);
	assert.equal((await ws.land(edited)).ok, true);
	assert.equal(await readFile(join(root, "README.md"), "utf8"), "hello\nfrom setup\nand from the agent\n");
});

test("changedFiles leaves out the files inside a directory setup created", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["mkdir -p deps && echo x > deps/lib.js"] });
	const t = ticket(root);
	await ws.prepare(t);

	assert.deepEqual(await ws.changedFiles(t), []);
});

test("a detached HEAD in the main checkout is refused: there is no branch to land into", async () => {
	const root = await repo();
	git(root, "checkout", "-q", "--detach");

	await assert.rejects(createGitWorkspace({ dir: `${root}-worktrees`, root }).prepare(ticket(root)), /detached HEAD.*worktree\.target/);
	await assert.rejects(createGitWorkspace({ dir: `${root}-worktrees`, root }).target(), /detached HEAD/);

	// With the target named, the worktree is made from that branch.
	const named = createGitWorkspace({ dir: `${root}-worktrees`, root, target: "main" });
	assert.equal(await named.target(), "main");
	assert.equal((await named.prepare(ticket(root))).reused, false);
});

test("a staged rename inside the tracker copy is no work; one outside is listed at both paths", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);

	git(cwd, "mv", ".scratch/f/issues/01-a.md", ".scratch/f/issues/01-b.md");
	assert.equal(await ws.hasChanges(t), false, "the old path is still under .scratch/");

	git(cwd, "mv", "README.md", "GUIDE.md");
	assert.equal(await ws.hasChanges(t), true);
	// Moving a file away is a change to it: a frozen README.md must show up.
	assert.deepEqual((await ws.changedFiles(t)).sort(), ["GUIDE.md", "README.md"]);
	await ws.commit(t);
	assert.deepEqual((await ws.changedFiles(t)).sort(), ["GUIDE.md", "README.md"]);
});

test("changedFiles gives a non-ASCII file name as it is on disk, not git's quoted form", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "тест.txt"), "committed\n");
	await ws.commit(t);
	await writeFile(join(cwd, "нове.txt"), "untracked\n");

	assert.deepEqual((await ws.changedFiles(t)).sort(), ["нове.txt", "тест.txt"].sort());
});

test("the jobs state a gate wrote in the worktree is never landed over the main checkout's", async () => {
	const root = await repo();
	// What `shiftwork jobs run` left in the main checkout when it wrote the failure ticket: untracked.
	await mkdir(join(root, ".shiftwork"), { recursive: true });
	await writeFile(join(root, ".shiftwork", "jobs-state.json"), '{"main":true}\n');
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	// The ticket's Verify (`shiftwork jobs run <name> --item=…`) records its item state in the worktree.
	await mkdir(join(cwd, ".shiftwork"), { recursive: true });
	await writeFile(join(cwd, ".shiftwork", "jobs-state.json"), '{"worktree":true}\n');
	await writeFile(join(cwd, ".shiftwork", "jobs.json"), "[]\n");

	assert.deepEqual((await ws.changedFiles(t)).sort(), [".shiftwork/jobs.json", "feature.txt"]);
	const landed = await ws.land(t);

	assert.equal(landed.ok, true, landed.message);
	assert.equal(await readFile(join(root, "feature.txt"), "utf8"), "done\n");
	assert.equal(await readFile(join(root, ".shiftwork", "jobs-state.json"), "utf8"), '{"main":true}\n');
	assert.equal(git(root, "ls-files", ".shiftwork"), ".shiftwork/jobs.json", "the jobs file is work; its state is not");
});

test("diffText holds the branch's patch and then the uncommitted one, without the tracker copy or setup output", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo 'from setup' >> README.md", "echo x > setup-out.txt"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	assert.equal(await ws.diffText(t), "", "setup output alone is no work");

	await writeFile(join(cwd, "feature.txt"), "committed line\n");
	assert.equal(await ws.commit(t), true);
	// The agent's own commit of its tracker copy is on the branch too: the range must leave it out.
	await writeFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "# 01: A\n\n**Status:** committed copy\n");
	git(cwd, "add", ".scratch");
	git(cwd, "commit", "-q", "-m", "agent's own commit");
	await writeFile(join(cwd, "feature.txt"), "committed line\nuncommitted line\n");
	await writeFile(join(cwd, ".scratch", "f", "issues", "01-a.md"), "uncommitted copy\n");

	const text = await ws.diffText(t);

	assert.match(text, /^ feature\.txt \| 1 \+$/m, "the stat of main...HEAD comes first");
	assert.match(text, /^\+committed line$/m);
	assert.match(text, /^\+uncommitted line$/m);
	assert.ok(text.indexOf("+committed line") < text.indexOf("Uncommitted changes (git diff HEAD):"));
	assert.ok(text.indexOf("Uncommitted changes (git diff HEAD):") < text.indexOf("+uncommitted line"));
	assert.match(text, /^Uncommitted changes \(git diff HEAD\):\n feature\.txt \| 1 \+$/m, "the uncommitted part names its files first");
	assert.doesNotMatch(text, /\.scratch\//);
	assert.doesNotMatch(text, /README|from setup|setup-out/);
	assert.doesNotMatch(text, /truncated/);
	assert.equal(await ws.diffText({ ...t, number: "09" }), "", "no worktree, no text");
});

test("diffText names non-ASCII paths as they are, and gives nothing for a worktree whose .git is gone", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "ünï.txt"), "x\n");
	assert.equal(await ws.commit(t), true);
	const text = await ws.diffText(t);
	assert.match(text, /^ ünï\.txt \| 1 \+$/m);
	assert.match(text, /^diff --git a\/ünï\.txt b\/ünï\.txt$/m);
	await writeFile(join(root, "dirty.txt"), "main checkout\n");
	await rm(join(cwd, ".git"), { force: true });
	assert.equal(await ws.diffText(t), "", "no `.git`: git would walk up to the main checkout");
});

test("diffText cuts a diff past maxChars at a line end, its last line saying so", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "big.txt"), `${Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n")}\n`);
	assert.equal(await ws.commit(t), true);
	await writeFile(join(cwd, "README.md"), "hello\nuncommitted\n");

	for (const maxChars of [1000, undefined]) {
		const text = await ws.diffText(t, maxChars === undefined ? {} : { maxChars });
		const limit = maxChars ?? 8000;
		assert.ok(text.length <= limit, `${text.length} characters, limit ${limit}`);
		assert.match(text.split("\n").at(-1), new RegExp(`^… diff truncated at ${limit} characters: \`git diff main\\.\\.\\.HEAD\` and \`git diff HEAD\` show the rest$`));
		assert.match(text, /^ big\.txt \| 3000 \+/m, "the stat survives the cut");
		assert.match(text.split("\n").at(-2), /^\+line \d+$/, "cut at a line end");
	}
	assert.doesNotMatch(await ws.diffText(t, { maxChars: 1_000_000 }), /truncated/, "a diff that fits is whole");
	assert.match(await ws.diffText(t, { maxChars: 1_000_000 }), /^\+uncommitted$/m);
});

test("grepFiles finds the files using a word, non-test files first, never under .scratch/", async () => {
	const root = await repo();
	await mkdir(join(root, "__tests__"), { recursive: true });
	await mkdir(join(root, "src"), { recursive: true });
	// The test file sorts first in git's own order: the defining file must still come first.
	await writeFile(join(root, "__tests__", "runner.test.js"), 'import { runShift } from "../src/runner.js";\nrunShift();\n');
	await writeFile(join(root, "src", "runner.js"), "export function runShift() {}\n");
	await writeFile(join(root, "src", "planner.js"), "export function planTicket() {}\n");
	await writeFile(join(root, "src", "later.js"), "export const runShiftLater = 1;\n");
	await writeFile(join(root, ".scratch", "f", "issues", "02-b.md"), "# 02: B\n\nUses `runShift` and `planTicket`.\n");
	for (const name of ["a", "b", "c", "d"]) await writeFile(join(root, "src", `${name}-helper.js`), "helper();\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "code");
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });

	assert.deepEqual(await ws.grepFiles(["runShift"]), ["src/runner.js", "__tests__/runner.test.js"], "whole words only: not runShiftLater");
	assert.deepEqual(await ws.grepFiles(["runShift"], { max: 1 }), ["src/runner.js"]);
	assert.deepEqual(await ws.grepFiles(["runShift", "planTicket"]), ["src/planner.js", "src/runner.js", "__tests__/runner.test.js"]);
	assert.equal((await ws.grepFiles(["helper"])).length, 3, "at most 3 by default");
	assert.equal((await ws.grepFiles(["helper"], { max: Infinity })).length, 4, "every match with max Infinity, as the runner asks");
	assert.deepEqual(await ws.grepFiles(["noSuchSymbol"]), []);
	assert.deepEqual(await ws.grepFiles(["-v"]), [], "a word starting with - is a word, not an option");
	assert.deepEqual(await ws.grepFiles([]), []);
	assert.deepEqual(await ws.grepFiles(["", "  "]), []);
});

test("rewind undoes a commit made after the pin; discardAfterReview then leaves the pinned tree", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	assert.equal(await ws.commit(t), true);
	const pin = await ws.head(t);
	assert.match(pin, /^[0-9a-f]{40}$/);
	assert.equal(pin, git(cwd, "rev-parse", "HEAD"));
	// A commit after the pin: an edit to the work and a new file.
	await writeFile(join(cwd, "feature.txt"), "done\nlater edit\n");
	await writeFile(join(cwd, "later.txt"), "new\n");
	git(cwd, "add", "-A");
	git(cwd, "commit", "-q", "-m", "after the pin");

	assert.equal(await ws.rewind(t, pin), true);

	assert.equal(git(cwd, "log", "-1", "--format=%H"), pin);
	assert.equal(git(cwd, "symbolic-ref", "--short", "HEAD"), "shiftwork/f-01");
	assert.equal(await readFile(join(cwd, "later.txt"), "utf8"), "new\n", "rewind leaves the working tree alone");
	assert.deepEqual((await ws.discardAfterReview(t)).sort(), ["feature.txt", "later.txt"]);
	assert.equal(git(cwd, "status", "--porcelain"), "");
	assert.equal(git(cwd, "diff", pin), "", "the tree is the pinned commit's");
	assert.equal(await readFile(join(cwd, "feature.txt"), "utf8"), "done\n");
	assert.equal(existsSync(join(cwd, "later.txt")), false);
	assert.equal(await ws.rewind(t, pin.slice(0, 7)), false, "a short sha names the same pin");
	await assert.rejects(ws.rewind(t, "0".repeat(40)), /not a commit/);
	await assert.rejects(ws.head({ ...t, number: "09" }), /no worktree/);
});

test("rewind puts HEAD back on the ticket's branch at the pin after a checkout elsewhere", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	await ws.commit(t);
	const pin = await ws.head(t);
	git(cwd, "checkout", "-q", "-b", "other");
	await writeFile(join(cwd, "other.txt"), "on other\n");
	git(cwd, "add", "-A");
	git(cwd, "commit", "-q", "-m", "on other");

	assert.equal(await ws.rewind(t, pin), true);

	assert.equal(git(cwd, "symbolic-ref", "--short", "HEAD"), "shiftwork/f-01");
	assert.equal(git(cwd, "rev-parse", "HEAD"), pin);
	await ws.discardAfterReview(t);
	assert.equal(git(cwd, "status", "--porcelain"), "");
	assert.equal(existsSync(join(cwd, "other.txt")), false);
	assert.notEqual(git(root, "branch", "--list", "other"), "", "the other branch stays as a ref");

	// A detached HEAD, and the ticket's branch moved while HEAD sat elsewhere: both undone.
	git(cwd, "checkout", "-q", "--detach", "other");
	assert.equal(await ws.rewind(t, pin), true);
	assert.equal(git(cwd, "symbolic-ref", "--short", "HEAD"), "shiftwork/f-01");
	await ws.discardAfterReview(t);
	git(cwd, "checkout", "-q", "other");
	git(cwd, "branch", "-f", "shiftwork/f-01", "other");
	assert.equal(await ws.rewind(t, pin), true);
	assert.equal(git(cwd, "rev-parse", "shiftwork/f-01"), pin);
	assert.equal(git(cwd, "symbolic-ref", "--short", "HEAD"), "shiftwork/f-01");
	await ws.discardAfterReview(t);
	assert.equal(git(cwd, "status", "--porcelain"), "");
});

test("rewind and head refuse a worktree inside the repo that lost its .git: git never walks up to the main checkout", async () => {
	const root = await repo();
	await writeFile(join(root, ".gitignore"), ".worktrees/\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "ignore worktrees");
	const ws = createGitWorkspace({ dir: join(root, ".worktrees"), root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	await ws.commit(t);
	const pin = await ws.head(t);
	const main = git(root, "rev-parse", "HEAD");
	// The operator's uncommitted work in the main checkout.
	await writeFile(join(root, "README.md"), "hello\noperator edit\n");
	await writeFile(join(root, "operator.txt"), "operator's work\n");
	await rm(join(cwd, ".git"));

	await assert.rejects(ws.rewind(t, pin), /no worktree for shiftwork\/f-01/);
	await assert.rejects(ws.head(t), /no worktree for shiftwork\/f-01/);

	assert.equal(git(root, "symbolic-ref", "--short", "HEAD"), "main", "the main checkout's HEAD stays on its branch");
	assert.equal(git(root, "rev-parse", "HEAD"), main);
	assert.equal(git(root, "rev-parse", "shiftwork/f-01"), pin);
	assert.equal(await readFile(join(root, "README.md"), "utf8"), "hello\noperator edit\n");
	assert.equal(await readFile(join(root, "operator.txt"), "utf8"), "operator's work\n");

	// A `.git` file that names a git dir that is gone: git refuses, so rewind does too.
	await writeFile(join(cwd, ".git"), `gitdir: ${join(root, ".git", "worktrees", "gone")}\n`);
	await assert.rejects(ws.rewind(t, pin), /no worktree for shiftwork\/f-01/);
	assert.equal(git(root, "symbolic-ref", "--short", "HEAD"), "main");
});

test("rewind aborts a rebase, and quits a plain merge, cherry-pick or am, left on a conflict; discardAfterReview then leaves a clean tree", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	await ws.commit(t);
	const pin = await ws.head(t);
	// `other` starts at the target and adds feature.txt too: every operation below conflicts on it.
	git(cwd, "checkout", "-q", "-b", "other", "main");
	await writeFile(join(cwd, "feature.txt"), "other\n");
	git(cwd, "add", "-A");
	git(cwd, "commit", "-q", "-m", "on other");
	git(cwd, "checkout", "-q", "shiftwork/f-01");
	const conflicted = (...args) => assert.throws(() => execFileSync("git", args, { cwd, stdio: "pipe" }));
	const inProgress = () =>
		["rebase-merge", "rebase-apply", "MERGE_HEAD", "sequencer"].filter((p) => existsSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-path", p)));
	const assertRewound = async (what) => {
		assert.equal(await ws.rewind(t, pin), true, `${what}: reported as a move`);
		assert.equal(git(cwd, "symbolic-ref", "--short", "HEAD"), "shiftwork/f-01", what);
		assert.equal(git(cwd, "rev-parse", "HEAD"), pin, what);
		assert.deepEqual(inProgress(), [], `${what}: nothing left in progress`);
		await ws.discardAfterReview(t);
		assert.equal(git(cwd, "status", "--porcelain"), "", what);
		assert.doesNotMatch(git(cwd, "status"), /rebase|merging|cherry-pick|am session|unmerged/i, what);
		assert.equal(await readFile(join(cwd, "feature.txt"), "utf8"), "done\n", what);
	};

	// A rebase stopped on a conflict: HEAD detached, the branch still at the pin. The abort puts HEAD
	// back on the branch, but HEAD had moved, so rewind reports it.
	conflicted("rebase", "other");
	assert.deepEqual(inProgress(), ["rebase-merge"]);
	await assertRewound("rebase");
	// A commit after the pin, then a conflicted merge on the branch: MERGE_HEAD and unmerged paths.
	await writeFile(join(cwd, "later.txt"), "later\n");
	git(cwd, "add", "-A");
	git(cwd, "commit", "-q", "-m", "after the pin");
	conflicted("merge", "other");
	await assertRewound("merge");
	// A cherry-pick on another branch stopped on a conflict.
	git(cwd, "checkout", "-q", "-b", "picks", "main");
	await writeFile(join(cwd, "feature.txt"), "picked\n");
	git(cwd, "add", "-A");
	git(cwd, "commit", "-q", "-m", "on picks");
	conflicted("cherry-pick", "other");
	await assertRewound("cherry-pick");
	// `git am` stopped on a conflict moves nothing, but is quit all the same.
	await writeFile(join(cwd, "other.patch"), git(cwd, "format-patch", "-1", "--stdout", "other") + "\n");
	conflicted("am", "other.patch");
	assert.deepEqual(inProgress(), ["rebase-apply"]);
	assert.equal(await ws.rewind(t, pin), false, "am: nothing moved");
	assert.deepEqual(inProgress(), []);
	assert.deepEqual(await ws.discardAfterReview(t), ["other.patch"]);
	assert.equal(git(cwd, "status", "--porcelain"), "");
	// A merge stopped on a conflict right at the pin: HEAD never left the branch, so nothing moved.
	// With no autostash it is quit, not aborted: its conflicted index is left to discardAfterReview.
	conflicted("merge", "other");
	assert.deepEqual(inProgress(), ["MERGE_HEAD"]);
	assert.equal(await ws.rewind(t, pin), false, "merge at the pin: nothing moved");
	assert.deepEqual(inProgress(), []);
	assert.deepEqual(await ws.discardAfterReview(t), ["feature.txt"]);
	assert.equal(git(cwd, "status", "--porcelain"), "");
	assert.equal(await readFile(join(cwd, "feature.txt"), "utf8"), "done\n");

	// Nothing stale is left to refuse a later rebase onto a moved target.
	git(cwd, "rebase", "-q", "main");
	assert.equal(git(cwd, "rev-parse", "HEAD"), pin);
});

test("setup output survives rewind and discardAfterReview, even committed after the pin; nothing moved is false", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo 'from setup' >> README.md", "echo x > setup-out.txt"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	assert.equal(await ws.commit(t), true);
	const pin = await ws.head(t);
	assert.equal(await ws.rewind(t, pin), false, "nothing moved");
	// Everything staged and committed after the pin, setup output included.
	await writeFile(join(cwd, "later.txt"), "new\n");
	git(cwd, "add", "-A");
	git(cwd, "commit", "-q", "-m", "after the pin");

	assert.equal(await ws.rewind(t, pin), true);
	assert.deepEqual(await ws.discardAfterReview(t), ["later.txt"]);

	assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "hello\nfrom setup\n", "the tracked file setup changed keeps its change");
	assert.equal(await readFile(join(cwd, "setup-out.txt"), "utf8"), "x\n");
	assert.equal(existsSync(join(cwd, "later.txt")), false);
	assert.equal(git(cwd, "rev-parse", "HEAD"), pin);
	assert.equal(await ws.rewind(t, pin), false, "nothing moved");
});

test("discardAfterReview reports nothing for a wholly untracked .scratch/, which git status names once, in a repo that does not commit the tracker", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-git-"));
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "test@example.com");
	git(root, "config", "user.name", "Test");
	await writeFile(join(root, "README.md"), "hello\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "init");
	// The tracker is not committed: the target branch has no .scratch/.
	await mkdir(join(root, ".scratch", "f", "issues"), { recursive: true });
	await writeFile(join(root, ".scratch", "f", "issues", "01-a.md"), "# 01: A\n\n**Status:** claimed\n");
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	// An earlier shift wrote into the worktree's own .scratch/, which commitAll leaves uncommitted.
	await mkdir(join(cwd, ".scratch", "f"), { recursive: true });
	await writeFile(join(cwd, ".scratch", "f", "notes.md"), "notes\n");
	await ws.commit(t);
	const pin = await ws.head(t);
	assert.equal(git(cwd, "status", "--porcelain", "--untracked-files=normal"), "?? .scratch/", "one entry: the directory");

	assert.equal(await ws.rewind(t, pin), false, "nothing moved");
	assert.deepEqual(await ws.discardAfterReview(t), [], "the tracker copy is not a change to discard");
	assert.deepEqual(await ws.discardAfterReview(t), [], "on every call");
	assert.equal(await readFile(join(cwd, ".scratch", "f", "notes.md"), "utf8"), "notes\n");

	// A real stray beside it is still reported, and removed.
	await writeFile(join(cwd, "stray.txt"), "x\n");
	assert.deepEqual(await ws.discardAfterReview(t), ["stray.txt"]);
	assert.equal(existsSync(join(cwd, "stray.txt")), false);
});

test("discardAfterReview reports nothing for a wholly untracked .shiftwork/ that holds only a jobs gate's state, and keeps it; it reports the directory once it holds anything else", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	// The ticket's Verify (`shiftwork jobs run <name> --item=…`) records its item state in the worktree.
	await mkdir(join(cwd, ".shiftwork"), { recursive: true });
	await writeFile(join(cwd, ".shiftwork", "jobs-state.json"), '{"worktree":true}\n');
	await ws.commit(t);
	assert.equal(git(cwd, "status", "--porcelain", "--untracked-files=normal"), "?? .shiftwork/", "one entry: the directory");

	assert.deepEqual(await ws.discardAfterReview(t), []);
	assert.deepEqual(await ws.discardAfterReview(t), [], "on every call");
	assert.equal(await readFile(join(cwd, ".shiftwork", "jobs-state.json"), "utf8"), '{"worktree":true}\n');

	// A stray beside it is reported and removed; the state-only directory stays, unreported.
	await writeFile(join(cwd, "stray.txt"), "x\n");
	assert.deepEqual(await ws.discardAfterReview(t), ["stray.txt"]);
	assert.equal(existsSync(join(cwd, "stray.txt")), false);
	assert.equal(await readFile(join(cwd, ".shiftwork", "jobs-state.json"), "utf8"), '{"worktree":true}\n', "the clean spares the state");

	// Anything else in it is a change: the directory is reported and cleaned.
	await writeFile(join(cwd, ".shiftwork", "stray.json"), "{}\n");
	assert.deepEqual(await ws.discardAfterReview(t), [".shiftwork"]);
	assert.equal(existsSync(join(cwd, ".shiftwork", "stray.json")), false);
	assert.deepEqual(await ws.discardAfterReview(t), []);
});

test("a rebase or merge stopped with an autostash of setup's change: rewind puts the change back, and the stash list stays empty", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo 'from setup' >> README.md"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	assert.equal(await ws.commit(t), true);
	const pin = await ws.head(t);
	// `other` starts at the target and adds feature.txt too; setup's README.md change rides along uncommitted.
	git(cwd, "checkout", "-q", "-b", "other", "main");
	await writeFile(join(cwd, "feature.txt"), "other\n");
	git(cwd, "add", "feature.txt");
	git(cwd, "commit", "-q", "-m", "on other");
	git(cwd, "checkout", "-q", "shiftwork/f-01");
	const conflicted = (...args) => assert.throws(() => execFileSync("git", args, { cwd, stdio: "pipe" }));
	const inProgress = () =>
		["rebase-merge", "rebase-apply", "MERGE_HEAD", "MERGE_AUTOSTASH"].filter((p) => existsSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-path", p)));
	const assertKept = async (what) => {
		assert.deepEqual(inProgress(), [], `${what}: nothing left in progress`);
		await ws.discardAfterReview(t);
		assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "hello\nfrom setup\n", `${what}: setup's change is back in the tree`);
		assert.equal(git(root, "stash", "list"), "", `${what}: the autostash is not left in the shared stash list`);
		assert.equal(git(cwd, "symbolic-ref", "--short", "HEAD"), "shiftwork/f-01", what);
		assert.equal(git(cwd, "rev-parse", "HEAD"), pin, what);
		assert.equal(await readFile(join(cwd, "feature.txt"), "utf8"), "done\n", what);
		assert.equal(git(cwd, "status", "--porcelain"), "M README.md", what);
	};

	// A plain rebase refuses the dirty tree, so a rebase that stops on a conflict here autostashed.
	conflicted("rebase", "other");
	conflicted("rebase", "--autostash", "other");
	assert.deepEqual(inProgress(), ["rebase-merge"]);
	assert.equal(await ws.rewind(t, pin), true, "rebase: HEAD was detached, so the move is reported though the abort put it back");
	await assertKept("rebase");

	// A merge with --autostash stopped on a conflict, after a commit past the pin: the branch moves back.
	await writeFile(join(cwd, "later.txt"), "later\n");
	git(cwd, "add", "later.txt");
	git(cwd, "commit", "-q", "-m", "after the pin");
	conflicted("merge", "--autostash", "other");
	assert.deepEqual(inProgress(), ["MERGE_HEAD", "MERGE_AUTOSTASH"]);
	assert.equal(await ws.rewind(t, pin), true, "merge: the commit after the pin is undone");
	await assertKept("merge");
	assert.equal(existsSync(join(cwd, "later.txt")), false);
});

test("a plain merge stopped on a conflict with setup's change staged: rewind leaves it to discardAfterReview, which keeps the change", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup: ["echo 'from setup' >> README.md"] });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	assert.equal(await ws.commit(t), true);
	const pin = await ws.head(t);
	// `other` starts at the target and adds feature.txt too; setup's README.md change rides along uncommitted.
	git(cwd, "checkout", "-q", "-b", "other", "main");
	await writeFile(join(cwd, "feature.txt"), "other\n");
	git(cwd, "add", "feature.txt");
	git(cwd, "commit", "-q", "-m", "on other");
	git(cwd, "checkout", "-q", "shiftwork/f-01");
	const inProgress = () => ["MERGE_HEAD", "MERGE_AUTOSTASH"].filter((p) => existsSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-path", p)));
	// A plain merge runs on the dirty tree (`other` leaves README.md alone) and stops on feature.txt;
	// the conflict is then resolved and everything staged, setup's change included.
	const mergeAndStage = async () => {
		assert.throws(() => execFileSync("git", ["merge", "other"], { cwd, stdio: "pipe" }));
		assert.deepEqual(inProgress(), ["MERGE_HEAD"]);
		await writeFile(join(cwd, "feature.txt"), "resolved\n");
		git(cwd, "add", "-A");
		assert.match(git(cwd, "status", "--porcelain"), /^M {2}README\.md$/m);
	};
	const assertKept = async (what, discarded) => {
		assert.deepEqual(inProgress(), [], `${what}: nothing left in progress`);
		assert.deepEqual((await ws.discardAfterReview(t)).sort(), discarded, what);
		assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "hello\nfrom setup\n", `${what}: setup's change survives`);
		assert.equal(await readFile(join(cwd, "feature.txt"), "utf8"), "done\n", what);
		assert.equal(git(cwd, "status", "--porcelain"), "M README.md", what);
		assert.equal(git(cwd, "symbolic-ref", "--short", "HEAD"), "shiftwork/f-01", what);
		assert.equal(git(cwd, "rev-parse", "HEAD"), pin, what);
		assert.equal(git(root, "stash", "list"), "", what);
	};

	// Right at the pin: HEAD never left the branch.
	await mergeAndStage();
	assert.equal(await ws.rewind(t, pin), false, "at the pin: nothing moved");
	await assertKept("at the pin", ["feature.txt"]);

	// After a commit past the pin: the branch moves back over the quit merge's index.
	await writeFile(join(cwd, "later.txt"), "later\n");
	git(cwd, "add", "later.txt");
	git(cwd, "commit", "-q", "-m", "after the pin");
	await mergeAndStage();
	assert.equal(await ws.rewind(t, pin), true, "past the pin: the commit after the pin is undone");
	await assertKept("past the pin", ["feature.txt", "later.txt"]);
	assert.equal(existsSync(join(cwd, "later.txt")), false);
});

test("a rebase or an autostash merge stopped on a conflict with setup's created file staged: the aborts leave the file in place", async () => {
	for (const op of ["rebase", "merge --autostash"]) {
		const root = await repo();
		// An autostash merge needs a dirty tracked file to stash; a rebase needs a clean tree, which an untracked file keeps.
		const setup = op === "rebase" ? ["echo x > setup-out.txt"] : ["echo x > setup-out.txt", "echo 'from setup' >> README.md"];
		const ws = createGitWorkspace({ dir: `${root}-worktrees`, root, setup });
		const t = ticket(root);
		const { cwd } = await ws.prepare(t);
		await writeFile(join(cwd, "feature.txt"), "done\n");
		assert.equal(await ws.commit(t), true);
		const pin = await ws.head(t);
		git(cwd, "checkout", "-q", "-b", "other", "main");
		await writeFile(join(cwd, "feature.txt"), "other\n");
		git(cwd, "add", "feature.txt");
		git(cwd, "commit", "-q", "-m", "on other");
		git(cwd, "checkout", "-q", "shiftwork/f-01");
		// The advisor's operation stops on feature.txt; it resolves the conflict, stages everything and stops.
		assert.throws(() => execFileSync("git", [...op.split(" "), "other"], { cwd, stdio: "pipe" }), op);
		await writeFile(join(cwd, "feature.txt"), "resolved\n");
		git(cwd, "add", "-A");
		assert.match(git(cwd, "status", "--porcelain"), /^A {2}setup-out\.txt$/m, `${op}: setup output is staged`);
		assert.equal(await ws.rewind(t, pin), op === "rebase", `${op}: a stopped rebase had detached HEAD`);
		await ws.discardAfterReview(t);
		assert.equal(await readFile(join(cwd, "setup-out.txt"), "utf8"), "x\n", `${op}: setup output survives`);
		assert.equal(await readFile(join(cwd, "feature.txt"), "utf8"), "done\n", op);
		assert.equal(git(cwd, "symbolic-ref", "--short", "HEAD"), "shiftwork/f-01", op);
		assert.equal(git(cwd, "rev-parse", "HEAD"), pin, op);
		assert.equal(git(root, "stash", "list"), "", `${op}: no stash left behind`);
		if (op !== "rebase") assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "hello\nfrom setup\n", `${op}: the autostash came back`);
	}
});

test("worktreesOn follows the run's workspace rule: off under --no-worktree or enabled false, on with enabled true, else only in a git repo", async () => {
	const gitRoot = await repo();
	const plain = await mkdtemp(join(tmpdir(), "sw-plain-"));
	assert.equal(await isGitRepo(gitRoot), true);
	assert.equal(await isGitRepo(plain), false);
	assert.equal(await worktreesOn(gitRoot, {}), true);
	assert.equal(await worktreesOn(plain, {}), false);
	// enabled: true counts without asking git: outside a git repo the run refuses to start instead.
	assert.equal(await worktreesOn(plain, { worktree: { enabled: true } }), true);
	assert.equal(await worktreesOn(gitRoot, { worktree: { enabled: false } }), false);
	assert.equal(await worktreesOn(gitRoot, { worktree: { enabled: true } }, true), false);
});

// The focus call's workspace (focus-and-advisor ticket 19, design §3.14): a throwaway tree at
// `<id>.focus`, the ticket's branch state and reset, and the root checkout's status.

/** The paths `git worktree list` names, resolved as git gives them. */
const worktreePaths = (root) =>
	git(root, "worktree", "list", "--porcelain")
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => line.slice("worktree ".length));

test("throwawayTree makes a detached worktree at <id>.focus at the target's HEAD, with no branch and no setup; remove() drops it", async () => {
	const root = await repo();
	const dir = `${root}-worktrees`;
	const ws = createGitWorkspace({ dir, root, setup: ["echo ran > setup.txt"] });
	const t = ticket(root);
	const branchesBefore = git(root, "branch", "--list");

	const tree = await ws.throwawayTree(t);

	assert.equal(tree.cwd, join(dir, "f-01.focus"));
	assert.equal(git(tree.cwd, "rev-parse", "HEAD"), git(root, "rev-parse", "main"), "at the target's HEAD");
	assert.equal(git(tree.cwd, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "detached");
	assert.equal(git(root, "branch", "--list"), branchesBefore, "no branch made");
	assert.equal(existsSync(join(tree.cwd, "setup.txt")), false, "no setup command ran");
	assert.equal(existsSync(join(dir, "f-01")), false, "never at the ticket's own path");
	assert.equal(await readFile(join(tree.cwd, "README.md"), "utf8"), "hello\n");
	assert.ok(worktreePaths(root).some((p) => p.endsWith("f-01.focus")));

	await writeFile(join(tree.cwd, "scribble.txt"), "the call wrote this\n");
	await tree.remove();

	assert.equal(existsSync(tree.cwd), false, "the file went with the tree");
	assert.equal(worktreePaths(root).some((p) => p.endsWith("f-01.focus")), false, "git worktree list no longer shows it");
	// A dual candidate's ticket gets the same path: never a suffix.
	const candidate = await ws.throwawayTree({ ...t, suffix: "a" });
	assert.equal(candidate.cwd, join(dir, "f-01.focus"));
	await candidate.remove();
});

test("throwawayTree clears a killed runner's leftover tree, its directory and worktree entry, and makes the tree again", async () => {
	const root = await repo();
	const dir = `${root}-worktrees`;
	const ws = createGitWorkspace({ dir, root });
	const t = ticket(root);
	// What a killed runner leaves: a registered worktree at the path, with a stray file in it.
	const leftover = await ws.throwawayTree(t);
	await writeFile(join(leftover.cwd, "stray.txt"), "left behind\n");
	// And a second time with the directory gone but the worktree entry still listed.
	const again = await ws.throwawayTree(t);
	assert.equal(existsSync(join(again.cwd, "stray.txt")), false, "the leftover's files are gone");
	assert.equal(git(again.cwd, "rev-parse", "HEAD"), git(root, "rev-parse", "main"));
	await rm(again.cwd, { recursive: true, force: true });
	assert.ok(worktreePaths(root).some((p) => p.endsWith("f-01.focus")), "the stale entry is still listed");
	const third = await ws.throwawayTree(t);
	assert.equal(await readFile(join(third.cwd, "README.md"), "utf8"), "hello\n");
	assert.equal(worktreePaths(root).filter((p) => p.endsWith("f-01.focus")).length, 1);
	// A plain directory (no worktree entry) at the path is cleared too.
	await third.remove();
	await mkdir(join(dir, "f-01.focus", "junk"), { recursive: true });
	await writeFile(join(dir, "f-01.focus", "junk", "x.txt"), "x\n");
	const fourth = await ws.throwawayTree(t);
	assert.equal(existsSync(join(fourth.cwd, "junk")), false);
	assert.equal(git(fourth.cwd, "rev-parse", "HEAD"), git(root, "rev-parse", "main"));
	// remove() of a tree the call deleted itself only prunes.
	await rm(fourth.cwd, { recursive: true, force: true });
	await fourth.remove();
	assert.equal(worktreePaths(root).some((p) => p.endsWith("f-01.focus")), false);
});

test("redo and a landing also remove the ticket's <id>.focus tree; a dual candidate's redo leaves it", async () => {
	const root = await repo();
	const dir = `${root}-worktrees`;
	const ws = createGitWorkspace({ dir, root });
	const t = ticket(root);
	await ws.prepare(t);
	const tree = await ws.throwawayTree(t);
	await ws.redo({ ...t, suffix: "a" });
	assert.equal(existsSync(tree.cwd), true, "a candidate's redo keeps the ticket's focus tree");
	await ws.redo(t);
	assert.equal(existsSync(tree.cwd), false);
	assert.equal(worktreePaths(root).some((p) => p.endsWith("f-01.focus")), false);

	const { cwd } = await ws.prepare(t);
	const landed = await ws.throwawayTree(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	assert.equal((await ws.land(t)).ok, true);
	assert.equal(existsSync(landed.cwd), false, "the landing cleared it");
	assert.equal(worktreePaths(root).some((p) => p.endsWith("f-01.focus")), false);
});

test("a leftover focus tree that cannot be deleted fails neither a landing nor a redo", { skip: process.getuid?.() === 0 && "root deletes read-only files" }, async () => {
	const root = await repo();
	const dir = `${root}-worktrees`;
	const ws = createGitWorkspace({ dir, root });
	const t = ticket(root);
	const { cwd } = await ws.prepare(t);
	// A call left a directory whose file nobody may unlink: the tree's own remove() fails.
	const tree = await ws.throwawayTree(t);
	const locked = join(tree.cwd, "locked");
	await mkdir(locked);
	await writeFile(join(locked, "x.txt"), "x\n");
	await chmod(locked, 0o555);
	try {
		await tree.remove().catch(() => {});
		assert.equal(existsSync(join(locked, "x.txt")), true, "the leftover is still there");

		await writeFile(join(cwd, "feature.txt"), "done\n");
		const landed = await ws.land(t);

		assert.equal(landed.ok, true, landed.message);
		assert.match(git(root, "log", "--format=%s", "-1", "main"), /^shiftwork: f\/01 A$/);
		assert.equal(git(root, "branch", "--list", "shiftwork/f-01"), "", "the branch went after the merge");
		await ws.prepare(t);
		await ws.redo(t);
		assert.equal(existsSync(join(dir, "f-01")), false, "the redo dropped the ticket's worktree");
	} finally {
		await chmod(locked, 0o755).catch(() => {});
	}
	// Once it can be deleted, the next focus call clears it.
	const next = await ws.throwawayTree(t);
	assert.equal(existsSync(join(next.cwd, "locked")), false);
	await next.remove();
});

test("branchState reports a missing worktree and branch, the branch sha alone, then both; resetBranch moves the branch back", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	const t = ticket(root);
	assert.deepEqual(await ws.branchState(t), { worktree: false, sha: null });

	const main = git(root, "rev-parse", "main");
	git(root, "branch", "shiftwork/f-01", "main");
	assert.deepEqual(await ws.branchState(t), { worktree: false, sha: main });

	const { cwd } = await ws.prepare(t);
	await writeFile(join(cwd, "feature.txt"), "done\n");
	git(cwd, "add", "-A");
	git(cwd, "commit", "-q", "-m", "work");
	const moved = git(cwd, "rev-parse", "HEAD");
	assert.deepEqual(await ws.branchState(t), { worktree: true, sha: moved });

	await ws.redo(t);
	git(root, "branch", "shiftwork/f-01", moved);
	assert.equal(await ws.resetBranch(t, main), true);
	assert.equal(git(root, "rev-parse", "shiftwork/f-01"), main);
	assert.equal(await ws.resetBranch(t, main), false, "already there: nothing moved");
	// A branch the call deleted is made again at the sha.
	git(root, "branch", "-D", "shiftwork/f-01");
	assert.equal(await ws.resetBranch(t, main), true);
	assert.equal(git(root, "rev-parse", "shiftwork/f-01"), main);
});

test("rootStatus lists a changed root file and an untracked one, leaving .scratch/ out when asked", async () => {
	const root = await repo();
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	assert.deepEqual(await ws.rootStatus({ scratch: true }), []);
	await writeFile(join(root, "README.md"), "changed\n");
	await writeFile(join(root, "new.txt"), "new\n");
	await writeFile(join(root, ".scratch", "f", "issues", "01-a.md"), "# 01: A\n\n**Status:** claimed\n");

	assert.deepEqual((await ws.rootStatus({ scratch: true })).sort(), [".scratch/f/issues/01-a.md", "README.md", "new.txt"]);
	assert.deepEqual((await ws.rootStatus({ scratch: false })).sort(), ["README.md", "new.txt"]);
});

const reviewedConfig = () =>
	validateConfig({
		defaultType: "code",
		thinking: "low",
		maxAttempts: 2,
		routing: { code: { tier: "standard" } },
		tiers: { standard: { chain: ["fake/m1"], thinking: "low" }, premium: { chain: ["fake/r1"], thinking: "high" } },
		review: { enabled: true, tier: "premium" },
	});

const accept = (reason) => `<shiftwork:review verdict="accept" reason="${reason}"/>`;

/** A gate over `result.txt`: it must hold `right`. */
async function resultGate(commands, cwd) {
	const text = await readFile(join(cwd, "result.txt"), "utf8").catch(() => "");
	const results = commands.map((cmd) => (text === "right\n" ? { cmd, code: 0, outputTail: "" } : { cmd, code: 9, outputTail: `result.txt holds ${JSON.stringify(text)}` }));
	return { ok: results.every((r) => r.code === 0), results };
}

test("a before-land review that accepts over a red gate lands nothing: main is as it was, the branch is kept", async () => {
	const root = await advisedRepo({ verify: "sh check.sh", files: { "README.md": "hello\n" } });
	const backend = scriptedBackend([{ files: { "result.txt": "right\n" } }, { text: accept("looks right") }]);
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });
	// Green for the shift's own gate, red when it runs again after the review.
	let runs = 0;
	const gate = async (commands) => (++runs === 1 ? { ok: true, results: commands.map((cmd) => ({ cmd, code: 0, outputTail: "" })) } : { ok: false, results: commands.map((cmd) => ({ cmd, code: 8, outputTail: "boom" })) });

	const summary = await runFrontier({ root, tracker: openTracker(root), backend, verify: gate, config: reviewedConfig(), workspace: ws });

	assert.deepEqual(summary.resolved, []);
	assert.deepEqual(summary.needsInfo.map((t) => t.reason), ["verify gate failed after the review at `sh check.sh` (exit 8); the branch is kept"]);
	assert.equal(git(root, "log", "--format=%s", "main"), "init", "nothing landed");
	assert.equal(existsSync(join(root, "result.txt")), false);
	assert.match(git(root, "branch", "--list", "shiftwork/f-01"), /shiftwork\/f-01/, "the branch is kept");
	const text = await readFile(join(root, ".scratch", "f", "issues", "01-a.md"), "utf8");
	assert.match(text, /\*\*Status:\*\* needs-info/);
	assert.match(text, /- Verdict: accept — looks right[\s\S]*- Verify: failed at `sh check\.sh` \(exit 8\)/);
	assert.match(text, /- Not landed: verify gate failed after the review at `sh check\.sh` \(exit 8\)\n- Branch kept: shiftwork\/f-01/);
	assert.doesNotMatch(text, /- Landed:/);
});

test("a commit the reviewer made during a before-land review does not land: the branch goes back to the reviewed commit, and the gate judges that", async () => {
	const root = await advisedRepo({ verify: "sh check.sh", files: { "README.md": "hello\n" } });
	const backend = scriptedBackend([
		{ files: { "result.txt": "right\n" } },
		// The reviewer breaks the result, commits that on the ticket's branch, leaves a stray, and accepts.
		{ files: { "result.txt": "wrong\n", "stray.txt": "x\n" }, git: [["add", "result.txt"], ["commit", "-q", "--no-verify", "-m", "review edit"]], text: accept("fine") },
	]);
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });

	const summary = await runFrontier({ root, tracker: openTracker(root), backend, verify: resultGate, config: reviewedConfig(), workspace: ws });

	assert.deepEqual(summary.needsInfo, []);
	assert.deepEqual(summary.resolved.map((t) => t.number), ["01"]);
	assert.equal(await readFile(join(root, "result.txt"), "utf8"), "right\n", "main holds the shift's work");
	assert.doesNotMatch(git(root, "log", "--format=%s", "main"), /review edit/, "the reviewer's commit is not in main");
	assert.equal(existsSync(join(root, "stray.txt")), false);
	assert.equal((await resultGate(["sh check.sh"], root)).ok, true, "the gate passes on main");
	const text = await readFile(join(root, ".scratch", "f", "issues", "01-a.md"), "utf8");
	assert.match(text, /- Verify: passed/, "the gate ran on the reviewed commit, not on the reviewer's");
	assert.match(text, /- Review moved the branch: put back at the reviewed commit [0-9a-f]{7}\n- Discarded after review: result\.txt, stray\.txt\n- Landed: /);
});

test("a reviewer that leaves the ticket's worktree on another branch does not land that branch", async () => {
	const root = await advisedRepo({ verify: "sh check.sh", files: { "README.md": "hello\n" } });
	const backend = scriptedBackend([
		{ files: { "result.txt": "right\n" } },
		{ git: [["checkout", "-q", "-b", "reviewer/own"]], files: { "result.txt": "wrong\n" }, text: accept("fine") },
	]);
	// The scripted step writes its files before its git commands: the edit is uncommitted, on the reviewer's branch.
	const ws = createGitWorkspace({ dir: `${root}-worktrees`, root });

	const summary = await runFrontier({ root, tracker: openTracker(root), backend, verify: resultGate, config: reviewedConfig(), workspace: ws });

	assert.deepEqual(summary.resolved.map((t) => t.number), ["01"]);
	assert.equal(await readFile(join(root, "result.txt"), "utf8"), "right\n");
	const text = await readFile(join(root, ".scratch", "f", "issues", "01-a.md"), "utf8");
	assert.match(text, /- Review moved the branch: put back at the reviewed commit/);
	assert.match(text, /- Discarded after review: result\.txt/);
});

