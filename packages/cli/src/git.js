import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { withLock } from "./core/index.js";

import { execIn } from "./exec.js";

const run = promisify(execFile);

const TRACKER = ":(exclude).scratch";
/** Run-time state a command run inside a worktree leaves there (a jobs gate: `shiftwork jobs run
 * <name> --item=…` records its item state). Like the tracker copy it is the worktree's own, never
 * the ticket's work: landed, it would collide with the main checkout's untracked file of the same name. */
const STATE_FILES = [".shiftwork/jobs-state.json", ".pi/jobs-state.json"];
/** Pathspecs after `.` that keep to the ticket's work: the tracker copy and the run-time state left out. */
const WORK_ONLY = [TRACKER, ...STATE_FILES.map((p) => `:(exclude,literal)${p}`)];
/** Whether a path is the worktree's own (the tracker copy, run-time state), not the ticket's work.
 * A bare `.scratch` is how `git status` names a wholly untracked tracker copy: one entry, the
 * directory (a target branch that does not commit `.scratch/`), as `rootStatus` reads it too. */
const isOwn = (p) => p === ".scratch" || p.startsWith(".scratch/") || STATE_FILES.includes(p);
/** `diffStat` reads the content of at most this many untracked files, each up to this size. */
const UNTRACKED_FILES = 200;
const UNTRACKED_BYTES = 2 * 1024 * 1024;
/** `grepFiles` gives up after this long and finds nothing: a symbol pointer is a help, never worth a wait. */
const GREP_TIMEOUT_MS = 5000;
/** Scratch indexes made so far in this process: each `netChangedPaths` call gets a name of its own. */
let scratchIndexes = 0;

/** Whether a path is a test file: under a test directory, or named as one (`a.test.js`, `a_test.go`, `test_a.py`). */
const isTestPath = (p) => /(^|\/)(__tests__|tests?|specs?)\//i.test(p) || /[._](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/i.test(p);

/** git's output in `cwd`. Past `maxBuffer` bytes git is stopped and what it wrote so far is
 * returned: a diff of generated files can run to megabytes, and only its start is ever shown. */
async function gitOutput(cwd, args, { maxBuffer = 16 * 1024 * 1024, timeout } = {}) {
	try {
		return (await run("git", args, { cwd, maxBuffer, timeout })).stdout;
	} catch (error) {
		if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return error.stdout;
		throw error;
	}
}

/** Whether two paths name one directory, compared by device and inode: a symlinked path (`/tmp`
 * and `/private/tmp`) or another letter case still matches. False when either is gone. */
async function sameDir(a, b) {
	try {
		const [x, y] = await Promise.all([stat(a, { bigint: true }), stat(b, { bigint: true })]);
		return x.dev === y.dev && x.ino === y.ino;
	} catch {
		return false;
	}
}

/** `text` cut to at most `maxChars` characters at a line end, its last line `marker`. */
function clip(text, maxChars, marker) {
	if (text.length <= maxChars) return text;
	const room = maxChars - marker.length - 1;
	if (room <= 0) return marker.slice(0, maxChars);
	const end = text.lastIndexOf("\n", room);
	return `${text.slice(0, end > 0 ? end : room)}\n${marker}`;
}

/** Whether `root` is inside a git work tree (`git rev-parse --is-inside-work-tree`). */
export async function isGitRepo(root) {
	try {
		await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root });
		return true;
	} catch {
		return false;
	}
}

/**
 * Whether a run's tickets get a git worktree each, by the rule `shiftwork run` builds its
 * workspace with: not under `--no-worktree` (`disabled`) or `worktree.enabled: false`, and then
 * either `worktree.enabled: true` (outside a git repo the run refuses to start) or `root` inside a
 * git work tree. Unset outside a git repo, tickets run in the main checkout. The advisor's undo
 * needs a ticket's worktree and branch (design §4.10): its start line and its dry-run column ask here.
 *
 * @param {string} root
 * @param {{ worktree?: { enabled?: boolean } }} config
 * @param {boolean} [disabled] `--no-worktree`
 * @returns {Promise<boolean>}
 */
export async function worktreesOn(root, config, disabled = false) {
	const enabled = config.worktree?.enabled;
	return !disabled && enabled !== false && (enabled === true || (await isGitRepo(root)));
}

/**
 * One git worktree per ticket, on branch `shiftwork/<feature>-<NN>`, created from the target branch.
 * Options: { root, target? (default: the branch checked out in root), setup?: string[], dir? }
 * Worktrees live outside the repo (default ~/.cache/shiftwork/worktrees/<repo>-<hash>/), so tools that
 * walk up from the worktree never find the main checkout.
 */
export function createGitWorkspace({ root, target, setup = [], dir } = {}) {
	const git = async (cwd, ...args) => (await execIn(cwd)(["git", ...args])).trim();
	/** A `-z` listing as paths. Without `-z` git quotes a path that has a non-ASCII character
	 * (`"\321\204.txt"`): it would match no frozen glob and name no file to `git reset`. */
	const list = async (cwd, ...args) => (await execIn(cwd)(["git", ...args])).split("\0").filter(Boolean);
	// Keyed by the repo's absolute path: a relative root (`--dir .`) would name the same folder
	// for every repo, and two repos' tickets `f/01` would share one worktree.
	const absoluteRoot = resolve(root);
	const base =
		dir ??
		join(
			process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
			"shiftwork",
			"worktrees",
			`${basename(absoluteRoot)}-${createHash("sha256").update(absoluteRoot).digest("hex").slice(0, 8)}`,
		);
	// A dual-shift candidate (`t.suffix`, "a" or "b") gets its own branch and worktree beside the ticket's.
	const idOf = (t) => `${t.feature}-${t.number}${t.suffix ? `-${t.suffix}` : ""}`;
	const branchOf = (t) => `shiftwork/${idOf(t)}`;
	const pathOf = (t) => join(base, idOf(t));
	/** The ticket's throwaway focus tree (design §3.14): beside its worktree, never at it (`prepare`
	 * adopts any directory with a `.git`) and never with a dual suffix. */
	const focusTreeOf = (t) => join(base, `${idOf({ feature: t.feature, number: t.number })}.focus`);
	let targetBranch = target;
	const resolveTarget = async () => {
		if (targetBranch !== undefined) return targetBranch;
		// On a detached HEAD `rev-parse --abbrev-ref` answers the literal "HEAD", which every worktree
		// reads as its own HEAD: no ticket would ever differ from "the target", and a landing would
		// put the commits on no branch. A target is a branch, so there is none to guess here.
		const branch = await git(root, "symbolic-ref", "-q", "--short", "HEAD").catch(() => "");
		if (!branch) throw new Error(`the main checkout ${root} is on a detached HEAD: check out a branch, or name one in worktree.target`);
		return (targetBranch = branch);
	};

	async function branchExists(branch) {
		return (await git(root, "branch", "--list", branch)) !== "";
	}

	/** Where git has `branch` checked out as a linked worktree, if anywhere (the main checkout doesn't count). */
	async function worktreeOf(branch) {
		const [, ...linked] = (await git(root, "worktree", "list", "--porcelain")).split(/\n\n+/);
		const block = linked.find((entry) => entry.split("\n").includes(`branch refs/heads/${branch}`));
		return block?.match(/^worktree (.+)$/m)?.[1];
	}

	/** The worktree's own git dir: where what setup left is recorded, outside every commit. */
	const gitDirOf = (cwd) => git(cwd, "rev-parse", "--absolute-git-dir");

	/** The ticket's worktree path, once it is checked to be the top of a git worktree. A directory
	 * that lost its `.git` is not one: git run there walks up, and with `worktree.dir` inside the
	 * repo it would act on the main checkout instead (switch its HEAD, and `discardAfterReview`
	 * next wipes its uncommitted work). Throws `no worktree …` otherwise. */
	async function worktreeAt(t) {
		const cwd = pathOf(t);
		const missing = () => new Error(`no worktree for ${branchOf(t)} at ${cwd}`);
		if (!existsSync(join(cwd, ".git"))) throw missing();
		const top = await git(cwd, "rev-parse", "--show-toplevel").catch(() => "");
		if (!top || !(await sameDir(top, cwd))) throw missing();
		return cwd;
	}
	const SETUP_PATHS = "shiftwork-setup-paths";
	const SETUP_TRACKED = "shiftwork-setup-tracked";
	const SETUP_PENDING = "shiftwork-setup-pending";

	/** What a file is right now, as a short string: setup's change to a tracked file is told from a later one by it. */
	async function contentMark(cwd, path) {
		try {
			const info = await lstat(join(cwd, path));
			if (info.isSymbolicLink()) return `link:${await readlink(join(cwd, path))}`;
			if (!info.isFile()) return "other";
			return createHash("sha256")
				.update(await readFile(join(cwd, path)))
				.digest("hex");
		} catch {
			return "gone";
		}
	}

	/** Record what the setup commands left in a new worktree: the paths they created
	 * (`shiftwork-setup-paths`, one per line), and the tracked files they changed, each with its
	 * content mark (`shiftwork-setup-tracked`). */
	async function recordSetup(cwd) {
		const entries = await statusEntries(cwd);
		const gitDir = await gitDirOf(cwd);
		const created = entries.filter((e) => e.status === "??").map((e) => e.path);
		const tracked = {};
		for (const e of entries.filter((e) => e.status !== "??")) {
			for (const path of [e.path, ...(e.from ? [e.from] : [])]) tracked[path] = await contentMark(cwd, path);
		}
		await writeFile(join(gitDir, SETUP_PATHS), created.join("\n"));
		await writeFile(join(gitDir, SETUP_TRACKED), JSON.stringify(tracked));
	}

	/** The paths setup output lives at, kept out of every commit: what setup created, and the tracked
	 * files it changed for as long as they are as it left them. A tracked file changed again since
	 * (a lockfile after the agent added a dependency) is the ticket's work, and is committed. */
	async function setupPathsOf(cwd) {
		const gitDir = await gitDirOf(cwd);
		const created = await readFile(join(gitDir, SETUP_PATHS), "utf8").then(
			(text) => text.split("\n").filter(Boolean),
			() => [],
		);
		const tracked = await readFile(join(gitDir, SETUP_TRACKED), "utf8").then(
			(text) => JSON.parse(text),
			() => ({}),
		);
		const untouched = [];
		for (const [path, mark] of Object.entries(tracked)) if ((await contentMark(cwd, path)) === mark) untouched.push(path);
		return [...created, ...untouched];
	}

	/** Whether `path` is setup output: one of `setupPaths`, or a file under a directory setup created. */
	const underSetup = (setupPaths, path) => setupPaths.some((s) => path === s || path.startsWith(`${s}/`));

	/** A short fingerprint of the untracked files' content (setup output and the tracker copy left
	 * out), "" when there are none. `git status` and `git diff --stat` say the same thing for as
	 * long as a new file stays untracked, however much of it is written: without this a shift
	 * building a new module would look stalled. */
	async function untrackedFingerprint(cwd) {
		try {
			const listed = (await execIn(cwd)(["git", "ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...WORK_ONLY])).split("\0").filter(Boolean);
			const setupPaths = await setupPathsOf(cwd);
			const files = listed.filter((p) => !underSetup(setupPaths, p));
			if (files.length === 0) return "";
			const hash = createHash("sha256");
			for (const file of files.slice(0, UNTRACKED_FILES)) {
				hash.update(`${file}\0`);
				const info = await lstat(join(cwd, file)).catch(() => null);
				// A big file, a symlink or anything else is read by size and time, not content.
				if (info?.isFile() && info.size <= UNTRACKED_BYTES) hash.update(await readFile(join(cwd, file)).catch(() => "gone"));
				else hash.update(info ? `${info.size}:${info.mtimeMs}` : "gone");
			}
			return `untracked content ${hash.digest("hex").slice(0, 12)} (${files.length} file${files.length === 1 ? "" : "s"})`;
		} catch {
			return "";
		}
	}

	/** `git status` as entries `{ status, path, from? }`. Uses -z output: `trim()`ing porcelain text
	 * would eat the first entry's leading status column. A rename or a copy is two fields there —
	 * the new path with its status, then the old path bare — so the old one is `from`, never an
	 * entry of its own with its first three characters cut off. */
	async function statusEntries(cwd) {
		const fields = (await execIn(cwd)(["git", "status", "--porcelain", "-z", "--untracked-files=normal"])).split("\0");
		const entries = [];
		for (let i = 0; i < fields.length; i++) {
			if (!fields[i]) continue;
			const status = fields[i].slice(0, 2);
			const entry = { status, path: fields[i].slice(3).replace(/\/$/, "") };
			if (/[RC]/.test(status)) entry.from = fields[++i];
			entries.push(entry);
		}
		return entries;
	}

	/** Changed and untracked paths; a renamed file counts at both of its paths (the old one is gone). */
	async function changedPaths(cwd) {
		return (await statusEntries(cwd)).flatMap((e) => (e.from && e.status.includes("R") ? [e.path, e.from] : [e.path]));
	}

	/** Whether `path` is a directory a run-time state file sits in (`.shiftwork`, `.pi`) that holds no
	 * untracked file but that state. `git status` names a wholly untracked directory once, so a
	 * `.shiftwork/` holding only a jobs gate's `jobs-state.json` is listed as `.shiftwork`; it is the
	 * worktree's own, not a change to discard (`git clean` would remove all of it, the state included). */
	async function onlyStateIn(cwd, path) {
		if (!STATE_FILES.some((f) => f.startsWith(`${path}/`))) return false;
		const files = await list(cwd, "ls-files", "--others", "--exclude-standard", "-z", "--", `:(literal)${path}`);
		return files.length > 0 && files.every((f) => STATE_FILES.includes(f));
	}

	/** What the ticket's branch changes by its net effect: the paths where the tree a landing would
	 * commit differs from the commit the branch forked from the target at (`git merge-base`).
	 * That tree is staged as `commitAll` stages it (`git add -A`, the tracker copy, run-time state
	 * and `setupPaths` left out), into a scratch copy of the worktree's index, so the real index
	 * and the branch stay as they are. Committed, uncommitted and untracked work count alike, and a
	 * change committed on the branch (an advisor call's guard, a before-land review's commit, a WIP
	 * commit) and then undone in the worktree is no change: a file deleted in a commit and written
	 * back, now untracked, included. A renamed file counts at both paths (`--no-renames`); paths
	 * come as they are on disk (`-z`). A file git cannot read (mode 000) fails `git add`, and this
	 * throws: `commitAll` stages the same way and would fail at the landing or keep anyway, so the
	 * run stops at the gate check instead, where `git status` used to list such a file and go on. */
	async function netChangedPaths(cwd, setupPaths) {
		const base = await git(cwd, "merge-base", await resolveTarget(), "HEAD");
		const gitDir = await gitDirOf(cwd);
		const index = join(gitDir, `shiftwork-net-index-${process.pid}-${++scratchIndexes}`);
		const options = { cwd, env: { ...process.env, GIT_INDEX_FILE: index }, maxBuffer: 16 * 1024 * 1024 };
		const paths = ["--", ".", ...WORK_ONLY, ...setupPaths.map((p) => `:(exclude,literal)${p}`)];
		try {
			// The real index's file stats spare re-reading unchanged files; without it every file is read.
			await copyFile(join(gitDir, "index"), index).catch(() => {});
			await run("git", ["add", "-A", ...paths], options);
			const { stdout } = await run("git", ["diff", "--cached", "--name-only", "--no-renames", "-z", base, ...paths], options);
			return stdout.split("\0").filter(Boolean);
		} finally {
			await rm(index, { force: true });
		}
	}

	/** Commit everything in the worktree except the tracker copy and setup output; returns whether a commit was made. */
	async function commitAll(t, message) {
		const cwd = pathOf(t);
		const setupPaths = await setupPathsOf(cwd);
		// What is already staged is committed too, so the excluded paths leave the index first:
		// an agent's `git add -A` must not land the stale tracker copy or setup output.
		await git(cwd, "reset", "-q", "--", ":(literal).scratch", ...[...STATE_FILES, ...setupPaths].map((p) => `:(literal)${p}`));
		await git(cwd, "add", "-A", "--", ".", ...WORK_ONLY, ...setupPaths.map((p) => `:(exclude,literal)${p}`));
		if ((await git(cwd, "diff", "--cached", "--name-only")) === "") return false;
		await git(cwd, "commit", "-q", "--no-verify", "-m", message);
		return true;
	}

	/** After an accepted before-land review, discard what the review round left in the worktree
	 * (reviewer edits, verify strays): the index reset to the reviewed commit (a reviewer's
	 * `git add` would otherwise survive the restore and land), modified tracked files restored
	 * (`git checkout -- .`) and untracked files removed (`git clean -fd`, no `-x`, so ignored
	 * files stay) — the tracker copy, run-time state and setup output untouched, except that a
	 * wholly untracked state directory holding other untracked files is listed, and cleaned, as
	 * one entry. Returns the
	 * discarded paths, for the landing notes: empty when the review left nothing, so the landing
	 * commits only the work the review saw. */
	async function discardAfterReview(t) {
		const cwd = pathOf(t);
		const setupPaths = await setupPathsOf(cwd);
		await git(cwd, "reset", "-q");
		const discarded = [];
		// A wholly untracked directory that holds only run-time state is excluded whole: excluding
		// the state file inside it does not stop `git clean -fd` removing the directory around it.
		const stateDirs = [];
		for (const p of await changedPaths(cwd)) {
			if (isOwn(p) || underSetup(setupPaths, p)) continue;
			((await onlyStateIn(cwd, p)) ? stateDirs : discarded).push(p);
		}
		if (discarded.length === 0) return [];
		const excluded = [...WORK_ONLY, ...[...setupPaths, ...stateDirs].map((p) => `:(exclude,literal)${p}`)];
		await git(cwd, "checkout", "--", ".", ...excluded);
		await git(cwd, "clean", "-fd", "--", ".", ...excluded);
		return discarded;
	}

	/** The commit message of a ticket's work: `git log --grep "shiftwork: <feature>/<NN>"` finds it. */
	function landMessage(t) {
		return `shiftwork: ${t.feature}/${t.number}${t.suffix ? `-${t.suffix}` : ""} ${t.title ?? ""}`.trim();
	}

	/** Clear what is at the ticket's focus-tree path (a killed runner's leftover): its worktree
	 * entry (errors ignored), the directory, then the worktree list's stale entries. */
	async function clearFocusTree(t) {
		const cwd = focusTreeOf(t);
		await git(root, "worktree", "remove", "--force", cwd).catch(() => {});
		await rm(cwd, { recursive: true, force: true });
		await git(root, "worktree", "prune");
	}

	/** Drop the ticket's worktree and branch, and the ticket's focus tree with them (a dual
	 * candidate has none of its own). The focus tree goes at best effort: it is never the ticket's
	 * work, so one that cannot be deleted (read-only files a call left) must not fail a landing
	 * that has already merged, nor a redo; the next focus call clears it again. */
	async function remove(t) {
		await git(root, "worktree", "remove", "--force", pathOf(t)).catch(() => {});
		if (!t.suffix) await clearFocusTree(t).catch(() => {});
		await git(root, "worktree", "prune");
		await git(root, "branch", "-D", branchOf(t)).catch(() => {});
	}

	/** Whether the ticket's branch already contains the target, so the merge would fast-forward. */
	async function containsTarget(t, into) {
		return git(pathOf(t), "merge-base", "--is-ancestor", into, "HEAD")
			.then(() => true)
			.catch(() => false);
	}

	/** Rebase the ticket's branch onto the target in its worktree. Uncommitted leftovers (the tracker
	 * copy, setup output) are autostashed, so a dirty worktree doesn't refuse the rebase. On a
	 * conflict the rebase is aborted and nothing changes; a rebase that refuses to run for any other
	 * reason is `ok: false` without `conflict`. `commit` is the target's short sha, what landed first. */
	async function rebaseOnto(t, into) {
		const cwd = pathOf(t);
		const commit = await git(root, "rev-parse", "--short", into);
		try {
			await git(cwd, "rebase", "--autostash", into);
		} catch (error) {
			const files = await list(cwd, "diff", "--name-only", "-z", "--diff-filter=U").catch(() => []);
			await git(cwd, "rebase", "--abort").catch(() => {});
			return { ok: false, conflict: files.length > 0, files, commit, error: error.message };
		}
		// The rebase went through but re-applying the autostash conflicted (the tracker copy edited
		// on both sides): take the rebased version, so the worktree has no unmerged paths left. Git
		// kept those leftovers in the stash, which the main checkout shares; they are the worktree's
		// tracker copy and setup output (the root tracker is the real one), so the entry is dropped
		// — only when the newest entry is git's autostash, never an operator's stash.
		const unmerged = await list(cwd, "diff", "--name-only", "-z", "--diff-filter=U");
		if (unmerged.length) {
			await git(cwd, "reset", "-q", "--", ...unmerged);
			await git(cwd, "checkout", "HEAD", "--", ...unmerged);
			const newest = await git(cwd, "stash", "list", "-1", "--format=%gs").catch(() => "");
			if (/^autostash\b/i.test(newest)) await git(cwd, "stash", "drop", "-q").catch(() => {});
		}
		return { ok: true, conflict: false, files: [], commit };
	}

	/** Commit the ticket's work and merge it into the target (see `land` below). Runs under the
	 * repo's cross-process landing lock: the in-process landing queue doesn't stop a second runner. */
	async function landLocked(t) {
		const branch = branchOf(t);
		const into = await resolveTarget();
		await commitAll(t, landMessage(t));
		const current = await git(root, "rev-parse", "--abbrev-ref", "HEAD");
		if (current !== into) {
			return { ok: false, message: `main checkout is on "${current}", not the target "${into}"; branch ${branch} kept` };
		}
		// A parallel landing moved the target: rebase the branch onto it in its worktree, so the
		// caller can re-run the ticket's Verify gate on the integrated state before it lands.
		if (!(await containsTarget(t, into))) {
			const rebased = await rebaseOnto(t, into);
			if (rebased.ok) {
				return {
					ok: false,
					rebase: rebased.commit,
					message: `the target moved to ${rebased.commit}: branch ${branch} rebased onto it; re-verify and land again`,
				};
			}
			if (rebased.conflict) {
				return {
					ok: false,
					conflict: { files: rebased.files, commit: rebased.commit },
					message: `merge conflict in ${rebased.files.join(", ")} with the landed ${rebased.commit}; branch ${branch} kept`,
				};
			}
			// The rebase refused to run: a merge now would land a state the gate never saw.
			return {
				ok: false,
				message: `could not rebase onto the moved target ${rebased.commit} (${rebased.error.split("\n")[0]}); branch ${branch} kept`,
			};
		}
		try {
			await git(root, "merge", "-q", "--ff-only", branch);
		} catch {
			try {
				await git(root, "merge", "-q", "--no-ff", "--no-edit", "-m", `shiftwork: merge ${t.feature}/${t.number} ${t.title ?? ""}`.trim(), branch);
			} catch (error) {
				const files = await list(root, "diff", "--name-only", "-z", "--diff-filter=U").catch(() => []);
				await git(root, "merge", "--abort").catch(() => {});
				return {
					ok: false,
					// Conflict files mean a landing conflict with what landed first: the ticket is
					// redone on top of it; anything else is a plain landing failure.
					...(files.length ? { conflict: { files, commit: await git(root, "rev-parse", "--short", into) } } : {}),
					message: `merge conflict in ${files.join(", ") || "the target"}; branch ${branch} kept (${error.message.split("\n")[0]})`,
				};
			}
		}
		await remove(t);
		return { ok: true, message: `merged ${branch} into ${into}` };
	}

	return {
		/** The ticket's worktree on its branch, created from the target — or from `from` (a branch:
		 * a dual-shift candidate's, for the merge shift) when the branch is new. A ticket with a
		 * `suffix` is a dual-shift candidate: `shiftwork/<feature>-<NN>-<suffix>` in its own worktree. */
		async prepare(t, { from } = {}) {
			const cwd = pathOf(t);
			const branch = branchOf(t);
			if (existsSync(join(cwd, ".git"))) {
				// A worktree whose setup never finished (a command failed, the runner was killed) is not
				// a ready one: no shift has worked in it yet, so it is made again, setup and all.
				const pending = await gitDirOf(cwd).then(
					(gitDir) => existsSync(join(gitDir, SETUP_PENDING)),
					() => false,
				);
				if (!pending) return { cwd, branch, reused: true };
				await git(root, "worktree", "remove", "--force", cwd);
			}
			await mkdir(dirname(cwd), { recursive: true });
			await git(root, "worktree", "prune");
			if (await branchExists(branch)) {
				// The branch may still have its worktree where an earlier run put it (another
				// `worktree.dir`, a root once given as a relative path): git refuses a second
				// checkout of the branch, so that worktree moves here, its uncommitted work with it.
				const elsewhere = await worktreeOf(branch);
				if (elsewhere && existsSync(elsewhere)) {
					await git(root, "worktree", "move", elsewhere, cwd);
					return { cwd, branch, reused: true };
				}
				await git(root, "worktree", "add", "-q", cwd, branch);
			} else await git(root, "worktree", "add", "-q", "-b", branch, cwd, from ?? (await resolveTarget()));
			if (setup.length) {
				const pending = join(await gitDirOf(cwd), SETUP_PENDING);
				await writeFile(pending, "");
				try {
					for (const command of setup) await execIn(cwd)(["sh", "-c", command]);
				} catch (error) {
					// Half set up is not set up: the worktree goes, so the next prepare starts over
					// (the branch stays; it has nothing but the target yet, or an earlier run's commits).
					await git(root, "worktree", "remove", "--force", cwd).catch(() => {});
					throw error;
				}
				await recordSetup(cwd);
				await rm(pending, { force: true });
			}
			return { cwd, branch, reused: false };
		},

		/** Commit the ticket's work and merge it into the target. A target moved by a parallel landing
		 * rebases the branch onto it in its worktree (`rebase`: re-verify there and land again); a
		 * conflicting rebase changes nothing and keeps the branch (`conflict`: redo the work on top);
		 * a rebase that refuses to run fails the landing, the branch kept: never a merge unverified. */
		async land(t) {
			// Its own lock file: a landing never holds up the shared state (cooldowns, run state), and
			// a live landing is waited for however long its hooks take (a dead one is taken over).
			return withLock(root, () => landLocked(t), { name: "land", timeoutMs: Infinity });
		},

		/** Commit the ticket's work on its branch with the landing's own message (tracker and setup
		 * output excluded), so a before-land review's `git diff <target>...HEAD` shows it; `land`
		 * then has nothing left to commit and merges this commit. Returns whether a commit was made. */
		async commit(t) {
			return commitAll(t, landMessage(t));
		},

		/** After an accepted before-land review: drop what that round left in the worktree, so
		 * `land` merges exactly the committed work the review saw. Returns the discarded paths. */
		async discardAfterReview(t) {
			return discardAfterReview(t);
		},

		/** The branch tickets land into: a before-land review's branch diff points at it. */
		async target() {
			return resolveTarget();
		},

		/** Drop the ticket's worktree and branch, so the next prepare starts fresh from the target
		 * (fix-forward after a landing conflict). */
		async redo(t) {
			await remove(t);
		},

		/** Keep the ticket's branch for inspection, with any unfinished work committed as WIP. */
		async keep(t) {
			if (existsSync(pathOf(t))) await commitAll(t, `shiftwork: WIP ${t.feature}/${t.number} ${t.title ?? ""}`.trim());
			return { branch: branchOf(t) };
		},

		/** Whether the ticket's branch differs from the target by its net change (`changedFiles` is
		 * not empty): commits that change nothing in the end are no change, so a gate that passes on
		 * such a branch is not taken as testing the ticket. The tracker copy and setup output excluded. */
		async hasChanges(t) {
			const cwd = pathOf(t);
			if (!existsSync(cwd)) return false;
			const setupPaths = await setupPathsOf(cwd);
			return (await netChangedPaths(cwd, setupPaths)).some((p) => !isOwn(p) && !underSetup(setupPaths, p));
		},

		/** The paths the ticket's branch changed against the target by their net change: committed,
		 * uncommitted and untracked work against the merge base, as a landing would commit it — the
		 * tracker copy and setup output excluded, as in `hasChanges`. A file changed in a commit on
		 * the branch and put back in the worktree is not listed. Empty when the ticket has no
		 * worktree. Frozen paths are checked against it, so a renamed file is listed at both paths
		 * (`--no-renames`: moving a frozen file away is a change to it) and every path is as it is on
		 * disk, never quoted (`-z`). */
		async changedFiles(t) {
			const cwd = pathOf(t);
			if (!existsSync(cwd)) return [];
			const setupPaths = await setupPathsOf(cwd);
			return (await netChangedPaths(cwd, setupPaths)).filter((p) => !isOwn(p) && !underSetup(setupPaths, p));
		},

		/** The ticket's (or a dual candidate's) branch against the target: its name, the target, and
		 * `git diff --stat <target>...<branch>` of its committed work. */
		async diff(t) {
			const into = await resolveTarget();
			const branch = branchOf(t);
			return { branch, target: into, stat: await git(root, "diff", "--stat", `${into}...${branch}`) };
		},

		/** The ticket's work as text a model can read: `git diff --stat` and the patch of
		 * `<target>...HEAD`, then the uncommitted changes (`git diff HEAD`), the tracker copy and setup
		 * output left out. Cut to at most `maxChars` characters, the last line then saying so; each part
		 * starts with its stat, so a cut diff still names every committed file, and the uncommitted part
		 * names its files before its patch. Paths come unquoted (`core.quotePath=false`). "" when
		 * nothing changed or the ticket has no worktree (no `.git` in its directory: git would otherwise
		 * walk up to the main checkout). */
		async diffText(t, { maxChars = 8000 } = {}) {
			const cwd = pathOf(t);
			if (!existsSync(join(cwd, ".git"))) return "";
			const range = `${await resolveTarget()}...HEAD`;
			const setupPaths = await setupPathsOf(cwd);
			const paths = ["--", ".", ...WORK_ONLY, ...setupPaths.map((p) => `:(exclude,literal)${p}`)];
			// Each part needs at most `maxChars` characters, and a character is at most 4 bytes.
			const read = async (...args) =>
				(
					await gitOutput(cwd, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", ...args, ...paths], {
						maxBuffer: maxChars * 4 + 1024,
					})
				).trimEnd();
			const committedStat = await read("--stat", range);
			const patch = await read(range);
			const uncommittedStat = await read("--stat", "HEAD");
			const uncommitted = uncommittedStat && `${uncommittedStat}\n\n${await read("HEAD")}`;
			const text = [committedStat, patch, uncommitted && `Uncommitted changes (git diff HEAD):\n${uncommitted}`].filter(Boolean).join("\n\n");
			return clip(text, maxChars, `… diff truncated at ${maxChars} characters: \`git diff ${range}\` and \`git diff HEAD\` show the rest`);
		},

		/** What changed in the ticket's worktree since its last commit, including untracked files
		 * and their content: the stall detector compares this text turn by turn. */
		async diffStat(t) {
			const cwd = pathOf(t);
			const status = await git(cwd, "status", "--porcelain", "--", ".", ...WORK_ONLY);
			const stat = await git(cwd, "diff", "--stat", "HEAD", "--", ".", ...WORK_ONLY);
			return [status, stat, await untrackedFingerprint(cwd)].filter(Boolean).join("\n");
		},

		/** The tracked files in the main checkout that hold any of `words` as a whole word
		 * (`git grep -l -w -F`), `.scratch/` left out: at most `max` paths relative to root (every one
		 * for `Infinity`), non-test files first. A search that takes over 5 seconds finds nothing; so
		 * does an empty list. */
		async grepFiles(words, { max = 3 } = {}) {
			const patterns = [...new Set(words.filter((w) => typeof w === "string" && w.trim() !== "" && !/[\r\n]/.test(w)).map((w) => w.trim()))];
			if (patterns.length === 0) return [];
			let output;
			try {
				// `-e` before each word: one that starts with `-` is a word, never an option.
				const args = ["grep", "-l", "-z", "-I", "-w", "-F", "--no-color", ...patterns.flatMap((w) => ["-e", w]), "--", ".", TRACKER];
				output = await gitOutput(root, args, { timeout: GREP_TIMEOUT_MS });
			} catch (error) {
				// Exit 1: no file holds any of the words. Stopped at the time limit (`killed`): none found either.
				if (error.code === 1 || error.killed) return [];
				throw error;
			}
			const files = output.split("\0").filter(Boolean);
			return [...files.filter((f) => !isTestPath(f)), ...files.filter(isTestPath)].slice(0, Math.max(0, max));
		},

		/** The commit HEAD is at in the ticket's worktree (a full sha): the pin `rewind` goes back to.
		 * Throws `no worktree …` when the ticket's path is not a worktree's top. */
		async head(t) {
			const cwd = await worktreeAt(t);
			return git(cwd, "rev-parse", "--verify", "HEAD");
		},

		/** Put the ticket's worktree back on its branch at `sha` (a pin from `head`). A rebase left
		 * half-done is aborted first (`--abort`): HEAD goes back to where it started and tracked files
		 * are reset there, which loses no change setup made to a tracked file: a dirty worktree refuses
		 * a plain rebase, so that change is in a commit or in the rebase's autostash, which git puts
		 * back, and the shared stash list gains no entry. A merge is aborted only when it has such an
		 * autostash (`--autostash`) to put back: a plain `merge --abort` is `reset --merge`, which resets
		 * a staged setup change to HEAD, where `discardAfterReview` only unstages it and so spares it.
		 * Before an abort, setup's created files are taken out of the index (`git rm --cached`): an
		 * abort resets to a commit and would delete a created file the advisor staged with `git add -A`.
		 * Whatever is still half-done (a merge without an autostash, `git am`, cherry-pick, revert, or
		 * an abort that failed) is then quit (`--quit`: its state dropped, HEAD, index and working tree
		 * as they are), so no "rebase in progress" outlives the call to refuse a later rebase onto a
		 * moved target. When HEAD is then on another branch, detached, or at another commit, the
		 * branch is moved to `sha` (`git update-ref`, which unlike `reset --soft` runs on a conflicted
		 * index) and HEAD pointed at `shiftwork/<id>` again (`git symbolic-ref`), in that order: a call
		 * that fails between the two and runs again still finds HEAD off the branch and reports the
		 * move. The index and the working tree are left as they are, a conflicted merge's included:
		 * `discardAfterReview` cleans them next, sparing the tracker copy and setup output. A branch
		 * or stash made meanwhile stays as a ref (an autostash only when its abort failed).
		 * Returns whether HEAD or the branch had moved, judged both before the aborts and after them: a
		 * stopped rebase left HEAD detached even when its abort puts it back, so it counts as a move
		 * (its abort also leaves no tracked edit for `discardAfterReview` to report). Throws `no
		 * worktree …`, before any git command that changes a thing, when the ticket's path is not a
		 * worktree's top: one whose `.git` is gone would have git act on whatever repo is above it. */
		async rewind(t, sha) {
			const cwd = await worktreeAt(t);
			const pin = await git(cwd, "rev-parse", "--verify", "-q", `${sha}^{commit}`).catch(() => "");
			if (!pin) throw new Error(`cannot rewind ${branchOf(t)}: ${sha} is not a commit`);
			const ref = `refs/heads/${branchOf(t)}`;
			// Whether HEAD is on the ticket's branch at the pin. Detached HEAD or an unborn one reads as empty.
			const onPin = async () => {
				const on = await git(cwd, "symbolic-ref", "-q", "HEAD").catch(() => "");
				const at = await git(cwd, "rev-parse", "--verify", "-q", "HEAD").catch(() => "");
				return on === ref && at === pin;
			};
			const before = await onPin();
			// An abort or quit with that operation not in progress, the usual case, fails or does nothing.
			// The abort puts a `--autostash` (or `rebase.autoStash`) stash back; a quit would leave it in the stash list.
			// A merge's per-worktree MERGE_AUTOSTASH file marks one; without it the merge is only quit.
			// Both aborts reset to a commit and so delete any file staged but not in it: setup's created
			// files, staged by a `git add -A`, are taken out of the index first and stay untracked.
			// Setup's tracked changes need no care: they sit in a commit or in the autostash.
			const gitDir = await gitDirOf(cwd);
			if (["rebase-merge", "rebase-apply", "MERGE_AUTOSTASH"].some((p) => existsSync(join(gitDir, p)))) {
				const created = await readFile(join(gitDir, SETUP_PATHS), "utf8").then((text) => text.split("\n").filter(Boolean), () => []);
				if (created.length) await git(cwd, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...created.map((p) => `:(literal)${p}`)).catch(() => {});
			}
			await git(cwd, "rebase", "--abort").catch(() => {});
			if (existsSync(join(gitDir, "MERGE_AUTOSTASH"))) await git(cwd, "merge", "--abort").catch(() => {});
			for (const op of ["rebase", "am", "cherry-pick", "revert", "merge"]) await git(cwd, op, "--quit").catch(() => {});
			if (await onPin()) return !before;
			await git(cwd, "update-ref", "-m", "shiftwork: rewind", ref, pin);
			await git(cwd, "symbolic-ref", "HEAD", ref);
			return true;
		},

		/** A throwaway checkout for the focus call (design §3.14): a detached worktree at the target's
		 * HEAD, at `<id>.focus` beside the ticket's worktree, with no branch and no setup commands. A
		 * leftover at that path (a killed runner's) is cleared first. `remove()` drops the tree and
		 * prunes the worktree list; files written there go with it, refs made from it stay. */
		async throwawayTree(t) {
			const cwd = focusTreeOf(t);
			await clearFocusTree(t);
			await mkdir(dirname(cwd), { recursive: true });
			await git(root, "worktree", "add", "-q", "--detach", cwd, await resolveTarget());
			return {
				cwd,
				async remove() {
					try {
						// Gone already (the call removed it itself): only the list's entry is left to prune.
						if (existsSync(cwd)) await git(root, "worktree", "remove", "--force", cwd);
					} finally {
						await git(root, "worktree", "prune");
					}
				},
			};
		},

		/** The ticket's own worktree and branch as they are now: whether its worktree exists (a `.git`
		 * at its path, as `prepare` judges it) and its branch's sha, null when there is no branch. */
		async branchState(t) {
			const sha = await git(root, "rev-parse", "--verify", "-q", `refs/heads/${branchOf(t)}`).catch(() => "");
			return { worktree: existsSync(join(pathOf(t), ".git")), sha: sha || null };
		},

		/** Move the ticket's branch to `sha` (`git update-ref`), making it again if it was deleted.
		 * Returns whether it had moved. */
		async resetBranch(t, sha) {
			const ref = `refs/heads/${branchOf(t)}`;
			const at = await git(root, "rev-parse", "--verify", "-q", ref).catch(() => "");
			if (at === sha) return false;
			await git(root, "update-ref", "-m", "shiftwork: reset after the focus call", ref, sha);
			return true;
		},

		/** The root checkout's changed and untracked paths (`git status --porcelain -z`; a rename at
		 * both paths), `.scratch/` left out when `scratch` is false. */
		async rootStatus({ scratch = true } = {}) {
			const paths = (await statusEntries(root)).flatMap((e) => (e.from ? [e.path, e.from] : [e.path]));
			return scratch ? paths : paths.filter((p) => p !== ".scratch" && !p.startsWith(".scratch/"));
		},
	};
}
