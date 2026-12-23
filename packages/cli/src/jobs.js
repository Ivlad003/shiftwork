import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { CLAIMED, isAlive, loadTickets, openTracker, parseTicket, RESOLVED, shiftworkPath, withLock } from "./core/index.js";

import { installSignalStop, registerChild } from "./signal-stop.js";

/**
 * `shiftwork jobs`: deterministic (non-LLM) batch and scheduled scripts with resumable
 * per-item state. Jobs live in `.shiftwork/jobs.json`, item state in
 * `.shiftwork/jobs-state.json`, item logs in `logs/jobs/<name>/<stem>.log`.
 * An item's record there is `{ status: "running" | "done" | "failed", attempts, startedAt, log }`,
 * plus `owner: { pid }` while running (the process that took it), `finishedAt` and `code` once
 * it ended, and `ticket` when a failure ticket was written for it.
 */

export const JOBS_FILE = "jobs.json";
export const JOBS_STATE_FILE = "jobs-state.json";
/** The state key of a job without `inputs`: it runs as one item. */
export const SINGLE = "_";
const TAIL_CHARS = 2000;
const PLACEHOLDERS = ["input", "stem", "dir", "output", "name"];
const JOB_KEYS = new Set(["name", "run", "inputs", "output", "order", "concurrency", "timeoutMin", "retries", "schedule", "after", "env", "ticket"]);

// ---------- config ----------

/** Validate a parsed jobs.json; returns `{ jobs }` with defaults filled, throws listing every problem. */
export function validateJobs(raw) {
	const errors = [];
	if (!raw || typeof raw !== "object" || !Array.isArray(raw.jobs)) throw new Error('jobs.json: expected { "jobs": [ ... ] }');
	const names = new Set();
	const jobs = raw.jobs.map((job, index) => {
		const where = `jobs[${index}]${typeof job?.name === "string" ? ` (${job.name})` : ""}`;
		const bad = (message) => errors.push(`${where}: ${message}`);
		if (!job || typeof job !== "object" || Array.isArray(job)) {
			bad("must be an object");
			return null;
		}
		for (const key of Object.keys(job)) if (!JOB_KEYS.has(key)) bad(`unknown key "${key}"`);
		if (typeof job.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(job.name)) bad('"name" must be letters, digits, ".", "_" or "-"');
		else if (names.has(job.name)) bad(`duplicate name "${job.name}"`);
		else names.add(job.name);
		if (typeof job.run !== "string" || !job.run.trim()) bad('"run" must be a non-empty command string');
		if (job.inputs != null && (typeof job.inputs !== "string" || !job.inputs.trim())) bad('"inputs" must be a glob string or null');
		else if (typeof job.inputs === "string" && !insideRepo(job.inputs)) bad('"inputs" must be a relative glob inside the repo');
		if (job.output != null && (typeof job.output !== "string" || !job.output.trim())) bad('"output" must be a path template string');
		const int = (key, min) => {
			if (job[key] == null) return;
			if (!Number.isInteger(job[key]) || job[key] < min) bad(`"${key}" must be an integer >= ${min}`);
		};
		int("order", -1e9);
		int("concurrency", 1);
		int("retries", 0);
		if (job.timeoutMin != null && !(typeof job.timeoutMin === "number" && job.timeoutMin > 0)) bad('"timeoutMin" must be a number > 0');
		if (job.after != null && !(Array.isArray(job.after) && job.after.every((a) => typeof a === "string"))) bad('"after" must be an array of job names');
		if (job.env != null && !(typeof job.env === "object" && !Array.isArray(job.env) && Object.values(job.env).every((v) => typeof v === "string"))) bad('"env" must map names to strings');
		if (job.ticket != null && typeof job.ticket !== "boolean") bad('"ticket" must be true or false');
		if (job.schedule != null) {
			try {
				parseSchedule(job.schedule);
			} catch (error) {
				bad(error.message);
			}
		}
		const tokens = [...String(job.run ?? "").matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
		if (job.inputs == null && tokens.some((t) => ["input", "stem", "dir"].includes(t))) bad('"run" uses {input}/{stem}/{dir} but the job has no "inputs"');
		if (job.output == null && tokens.includes("output")) bad('"run" uses {output} but the job has no "output"');
		return {
			name: job.name,
			run: job.run,
			inputs: job.inputs ?? null,
			output: job.output ?? null,
			order: job.order ?? 0,
			concurrency: job.concurrency ?? 1,
			timeoutMin: job.timeoutMin ?? 60,
			retries: job.retries ?? 0,
			schedule: job.schedule ?? null,
			after: job.after ?? [],
			env: job.env ?? {},
			ticket: job.ticket ?? false,
			index,
		};
	});
	for (const job of jobs) {
		if (!job) continue;
		for (const dep of job.after) {
			if (dep === job.name) errors.push(`jobs[${job.index}] (${job.name}): "after" names itself`);
			else if (!names.has(dep)) errors.push(`jobs[${job.index}] (${job.name}): "after" names unknown job "${dep}"`);
		}
	}
	if (!errors.length) {
		try {
			orderJobs(jobs);
		} catch (error) {
			errors.push(error.message);
		}
	}
	if (errors.length) throw new Error(`jobs.json is invalid:\n  ${errors.join("\n  ")}`);
	return { jobs };
}

function insideRepo(pattern) {
	return !isAbsolute(pattern) && !pattern.split("/").includes("..");
}

/** Read and validate `<root>/.shiftwork/jobs.json`. */
export async function loadJobs(root) {
	const path = shiftworkPath(root, JOBS_FILE);
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") throw new Error(`no jobs defined: create ${relative(root, path)} (see docs/guide.md "Jobs")`);
		throw error;
	}
	let raw;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new Error(`${relative(root, path)}: ${error.message}`);
	}
	return validateJobs(raw).jobs;
}

/** Jobs in run order: every job after the jobs in its `after`, else by `order`, then file position. Throws on a cycle. */
export function orderJobs(jobs) {
	const byName = new Map(jobs.map((j) => [j.name, j]));
	const rank = (a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.index ?? 0) - (b.index ?? 0);
	const done = new Set();
	const out = [];
	const pending = [...jobs].sort(rank);
	while (pending.length) {
		const next = pending.findIndex((j) => (j.after ?? []).every((d) => done.has(d) || !byName.has(d)));
		if (next < 0) throw new Error(`"after" cycle between jobs: ${pending.map((j) => j.name).join(", ")}`);
		const [job] = pending.splice(next, 1);
		done.add(job.name);
		out.push(job);
	}
	return out;
}

// ---------- glob ----------

/** A glob (`*`, `?`, `**`) as a RegExp over `/`-separated relative paths. */
export function globToRegExp(pattern) {
	let re = "";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === "*" && pattern[i + 1] === "*") {
			const slash = pattern[i + 2] === "/";
			re += slash ? "(?:.*/)?" : ".*";
			i += slash ? 2 : 1;
		} else if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`);
}

/** Files under `root` matching `pattern`, as sorted repo-relative `/` paths. `.git` and `node_modules` are skipped. */
export async function globFiles(root, pattern) {
	if (!insideRepo(pattern)) throw new Error(`glob "${pattern}" must stay inside the repo`);
	const parts = pattern.split("/");
	const fixed = [];
	while (parts.length > 1 && !/[*?]/.test(parts[0])) fixed.push(parts.shift());
	const base = fixed.join("/");
	const re = globToRegExp(pattern);
	const deep = parts.some((p) => p.includes("**"));
	const maxDepth = deep ? Infinity : parts.length;
	const found = [];
	async function walk(dir, depth) {
		let entries;
		try {
			entries = await readdir(join(root, dir), { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const path = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (depth + 1 < maxDepth) await walk(path, depth + 1);
			} else if (entry.isFile() && re.test(path)) found.push(path);
		}
	}
	await walk(base, 0);
	return found.sort();
}

// ---------- placeholders ----------

/** Quote a string for `sh`. */
export function shellQuote(value) {
	const s = String(value);
	return /^[A-Za-z0-9_\-./=:@%+,]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
}

/** Replace `{key}` placeholders with `vars[key]`, shell-quoted when `quote`; unknown ones stay. */
export function fillTemplate(template, vars, { quote = false } = {}) {
	return template.replace(/\{(\w+)\}/g, (all, key) => (PLACEHOLDERS.includes(key) && vars[key] != null ? (quote ? shellQuote(vars[key]) : String(vars[key])) : all));
}

/** The placeholder values for one item (`input` null for a job without inputs). */
export function itemVars(job, input) {
	const vars = { name: job.name };
	if (input != null) {
		vars.input = input;
		vars.stem = basename(input, extname(input));
		vars.dir = dirname(input);
	}
	if (job.output) vars.output = fillTemplate(job.output, vars);
	return vars;
}

/** The shell command for one item, every placeholder shell-quoted. */
export function itemCommand(job, input) {
	return fillTemplate(job.run, itemVars(job, input), { quote: true });
}

/** `logs/jobs/<name>/<stem>.log` (`<name>.log` for a job without inputs), repo-relative. */
export function itemLogPath(job, input) {
	const stem = input == null ? job.name : basename(input, extname(input));
	return join("logs", "jobs", job.name, `${stem}.log`);
}

// ---------- schedule ----------

/** Parse a schedule: `{ everyMin }`, `{ at: "HH:MM" }` or `{ cron: "m h dom mon dow" }`. Throws on a bad one. */
export function parseSchedule(schedule) {
	if (!schedule || typeof schedule !== "object") throw new Error('"schedule" must be { everyMin } | { at: "HH:MM" } | { cron: "m h dom mon dow" }');
	const keys = Object.keys(schedule);
	if (keys.length !== 1) throw new Error('"schedule" takes exactly one of everyMin, at, cron');
	if ("everyMin" in schedule) {
		if (!(typeof schedule.everyMin === "number" && schedule.everyMin > 0)) throw new Error('"schedule.everyMin" must be a number > 0');
		return { everyMin: schedule.everyMin };
	}
	if ("at" in schedule) {
		const m = /^(\d{1,2}):(\d{2})$/.exec(String(schedule.at));
		if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error('"schedule.at" must be "HH:MM" (24h, local time)');
		return { cron: parseCron(`${Number(m[2])} ${Number(m[1])} * * *`) };
	}
	if ("cron" in schedule) return { cron: parseCron(schedule.cron) };
	throw new Error('"schedule" takes exactly one of everyMin, at, cron');
}

const CRON_FIELDS = [
	["minute", 0, 59],
	["hour", 0, 23],
	["day of month", 1, 31],
	["month", 1, 12],
	["day of week", 0, 7],
];

/** A 5-field cron (`*`, `n`, `a-b`, `,` lists, `/step`) as sets of allowed values; local time; dow 7 = Sunday. */
export function parseCron(expr) {
	const fields = String(expr ?? "").trim().split(/\s+/);
	if (fields.length !== 5) throw new Error(`"schedule.cron" must have 5 fields (m h dom mon dow): "${expr}"`);
	const sets = fields.map((field, i) => {
		const [label, min, max] = CRON_FIELDS[i];
		const values = new Set();
		for (const part of field.split(",")) {
			const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
			if (!m) throw new Error(`"schedule.cron": bad ${label} "${part}"`);
			let [lo, hi] = m[1] === "*" ? [min, max] : m[1].split("-").map(Number);
			if (hi === undefined) hi = m[2] ? max : lo;
			const step = m[2] ? Number(m[2]) : 1;
			if (lo < min || hi > max || lo > hi || step < 1) throw new Error(`"schedule.cron": ${label} "${part}" out of range ${min}-${max}`);
			for (let v = lo; v <= hi; v += step) values.add(i === 4 && v === 7 ? 0 : v);
		}
		return values;
	});
	return { minute: sets[0], hour: sets[1], dom: sets[2], month: sets[3], dow: sets[4], domAny: fields[2] === "*", dowAny: fields[4] === "*" };
}

function cronDayMatches(cron, d) {
	const dom = cron.dom.has(d.getDate());
	const dow = cron.dow.has(d.getDay());
	if (cron.domAny || cron.dowAny) return (cron.domAny || dom) && (cron.dowAny || dow);
	return dom || dow; // both restricted: classic cron ORs them
}

/** The first minute strictly after `after` (a Date or ms) that matches `cron`; null past ~4 years. */
export function nextCron(cron, after) {
	const d = new Date(after);
	d.setSeconds(0, 0);
	d.setMinutes(d.getMinutes() + 1);
	const limit = d.getTime() + 4 * 366 * 86_400_000;
	while (d.getTime() < limit) {
		if (!cron.month.has(d.getMonth() + 1) || !cronDayMatches(cron, d)) {
			d.setDate(d.getDate() + 1);
			d.setHours(0, 0, 0, 0);
			continue;
		}
		if (!cron.hour.has(d.getHours())) {
			d.setHours(d.getHours() + 1, 0, 0, 0);
			continue;
		}
		if (cron.minute.has(d.getMinutes())) return d;
		d.setMinutes(d.getMinutes() + 1);
	}
	return null;
}

/**
 * When a scheduled job is next due (ms), given when it last started (`lastRun`, ms or ISO, or null).
 * everyMin: `lastRun + everyMin` (now when it never ran); at/cron: the first matching minute after
 * `lastRun` (never ran: from the minute before `now`, so a job whose minute is now runs now).
 */
export function nextDue(schedule, lastRun, now = Date.now()) {
	const parsed = schedule.everyMin || (schedule.cron && typeof schedule.cron === "object") ? schedule : parseSchedule(schedule);
	const last = lastRun == null ? null : new Date(lastRun).getTime();
	if (parsed.everyMin) return last == null ? now : last + parsed.everyMin * 60_000;
	const due = nextCron(parsed.cron, last ?? now - 60_000);
	return due ? due.getTime() : Infinity;
}

// ---------- state ----------

export function statePath(root) {
	return shiftworkPath(root, JOBS_STATE_FILE);
}

export async function readState(root) {
	try {
		const state = JSON.parse(await readFile(statePath(root), "utf8"));
		return state && typeof state.jobs === "object" ? state : { jobs: {} };
	} catch {
		return { jobs: {} };
	}
}

/** Read-modify-write the jobs state under the repo's `jobs` lock. */
export async function updateState(root, fn) {
	return withLock(
		root,
		async () => {
			const state = await readState(root);
			const result = await fn(state);
			const path = statePath(root);
			await mkdir(dirname(path), { recursive: true });
			const tmp = `${path}.tmp-${process.pid}`;
			await writeFile(tmp, `${JSON.stringify(state, null, "\t")}\n`);
			await rename(tmp, path);
			return result;
		},
		{ name: "jobs" },
	);
}

function jobState(state, name) {
	state.jobs[name] ??= { items: {} };
	state.jobs[name].items ??= {};
	return state.jobs[name];
}

/**
 * The items this process is running right now, by `itemId`. A record that names this pid as its
 * owner is live only while its item is in here: a pid alone proves nothing of an earlier process
 * that had the same one (a container starts every run as the same pid).
 */
const runningHere = new Set();

function itemId(root, job, key) {
	return `${statePath(root)}\n${job.name}\n${key}`;
}

/**
 * The pid of the live process that is running the item `record` is of, or null. A `running`
 * record names its owner (`owner: { pid }`, written under the `jobs` lock when the item is taken).
 * A live owner has the item: no other run starts it. An owner that is gone left an attempt cut
 * short, and so did an earlier version, whose `running` records name no owner: the item is
 * pending again. Liveness is judged as for the locks and the run state: by pid, on this machine.
 */
function liveOwner(root, job, key, record) {
	const pid = record?.status === "running" ? record.owner?.pid : null;
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (pid === process.pid) return runningHere.has(itemId(root, job, key)) ? pid : null;
	return isAlive(pid) ? pid : null;
}

/** The attempts of an item that count against `retries` when it is queued again. */
function attemptsUsed(job, record) {
	// A done item is queued only when its output is gone: that is a new run of it.
	if (!record || record.status === "done") return 0;
	// A record still "running" is an attempt that was cut short (the runner was killed
	// mid-item): that attempt is redone, not counted.
	if (record.status === "running") return Math.min(record.attempts ?? 1, job.retries + 1) - 1;
	return record.attempts ?? 0;
}

// ---------- items ----------

/** The items of a job: its sorted input files, or one `_` item. Each `{ key, input, output, command, log }`. */
export async function jobItems(root, job) {
	const inputs = job.inputs ? await globFiles(root, job.inputs) : [null];
	return inputs.map((input) => {
		const vars = itemVars(job, input);
		return { key: input ?? SINGLE, input, output: vars.output ?? null, command: itemCommand(job, input), log: itemLogPath(job, input) };
	});
}

/**
 * done / failed / exhausted (failed with no attempts left) / pending for one item. What the state
 * records of the item's last run wins over what is on disk: a run that failed, or was cut short,
 * may have left half an output file, and that file is not a finished item. An output with no
 * record of a run behind it (made by hand, or before the state was kept) counts as done.
 * A finished item whose declared `output` is gone is not done: it is pending, and runs again.
 * With no `output` the record is all there is to go by, and it stands until `--item` or `--force`.
 * A `running` record reads as pending here; whether its owner is still at it is `liveOwner`'s to say.
 */
export function itemStatus(job, item, record, root) {
	if (record?.status === "done") return outputLost(item, record, root) ? "pending" : "done";
	if (record?.status === "failed") return (record.attempts ?? 0) >= job.retries + 1 ? "exhausted" : "failed";
	if (record?.status === "running") return "pending";
	if (job.inputs && item.output && root && existsSync(join(root, item.output))) return "done";
	return "pending";
}

/** Whether `record` says the item is done while the output file the job declares for it is not there. */
function outputLost(item, record, root) {
	return Boolean(record?.status === "done" && item.output && root && !existsSync(join(root, item.output)));
}

/**
 * Counts per status for a job: `{ total, done, failed, pending, running }` (failed includes
 * exhausted; running are the items a live process is on, which are not counted as pending).
 */
export async function jobCounts(root, job, state) {
	const items = await jobItems(root, job);
	const records = state.jobs[job.name]?.items ?? {};
	const counts = { total: items.length, done: 0, failed: 0, pending: 0, running: 0 };
	for (const item of items) {
		const s = liveOwner(root, job, item.key, records[item.key]) ? "running" : itemStatus(job, item, records[item.key], root);
		counts[s === "exhausted" ? "failed" : s]++;
	}
	return counts;
}

function stopRequested(root) {
	return existsSync(join(root, "STOP"));
}

/** Run one shell command with its output appended to `logFile`; resolves `{ code, timedOut }`. */
export function runCommand(command, { cwd, env, logFile, timeoutMs }) {
	return new Promise((resolve) => {
		mkdirSync(dirname(logFile), { recursive: true });
		const fd = openSync(logFile, "a");
		writeSync(fd, `\n[shiftwork jobs] ${new Date().toISOString()} $ ${command}\n`);
		let child;
		try {
			child = spawn("sh", ["-c", command], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", fd, fd], detached: true });
		} catch (error) {
			writeSync(fd, `[shiftwork jobs] could not start: ${error.message}\n`);
			closeSync(fd);
			resolve({ code: 127, timedOut: false });
			return;
		}
		const unregister = registerChild(child.pid);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		}, timeoutMs);
		let finished = false;
		const finish = (code) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			unregister();
			try {
				if (timedOut) writeSync(fd, `\n[shiftwork jobs] timed out after ${Math.round(timeoutMs / 60_000)} min (timeoutMin)\n`);
				writeSync(fd, `[shiftwork jobs] exit ${code}\n`);
			} catch {}
			closeSync(fd);
			resolve({ code, timedOut });
		};
		child.on("error", (error) => {
			try {
				writeSync(fd, `[shiftwork jobs] could not start: ${error.message}\n`);
			} catch {}
			finish(127);
		});
		child.on("close", (code, signal) => finish(timedOut ? 124 : (code ?? (signal ? 128 : 1))));
	});
}

async function logTail(root, log) {
	try {
		return (await readFile(join(root, log), "utf8")).slice(-TAIL_CHARS);
	} catch {
		return "";
	}
}

/** Write a ready-for-agent ticket in `.scratch/jobs-<name>/` for an item that failed every attempt. */
export async function createFailureTicket(root, job, item, { code, attempts }) {
	const feature = `jobs-${job.name}`;
	const specPath = join(root, ".scratch", feature, "spec.md");
	if (!existsSync(specPath)) {
		await mkdir(dirname(specPath), { recursive: true });
		await writeFile(specPath, `# Spec: job ${job.name} failures\n\n**Status:** ready-for-agent\n\nItems of the \`${job.name}\` job (\`.shiftwork/jobs.json\`) that failed every attempt. Fix the script or its inputs so \`shiftwork jobs run ${job.name}\` passes.\n`);
	}
	const label = item.input ?? job.name;
	// The gate runs in the ticket's worktree, where no jobs state says which item failed: it names the item.
	const verify = item.input == null ? `shiftwork jobs run ${job.name} --retry-failed` : `shiftwork jobs run ${job.name} --item=${shellQuote(item.input)}`;
	const created = await openTracker(root).createTicket(feature, {
		title: `Fix job ${job.name}: ${label} fails`,
		what: `make the \`${job.name}\` job succeed for \`${label}\` — it exited ${code} on all ${attempts} attempt(s).`,
		verify: [verify],
	});
	const tail = await logTail(root, item.log);
	const text = await readFile(created.path, "utf8");
	const details = [
		`- [ ] \`${verify}\` exits 0 (the item is done${item.output ? ` and \`${item.output}\` exists` : ""})`,
		"- [ ] The fix is in the script or the job definition, not a one-off manual edit of the output",
		"",
		"## Failure",
		"",
		`- Job: \`${job.name}\` in \`.shiftwork/jobs.json\``,
		`- Item: \`${label}\``,
		`- Command: \`${item.command}\``,
		`- Exit: ${code} after ${attempts} attempt(s)`,
		`- Log: \`${item.log}\``,
		"",
		"Log tail:",
		"",
		"```",
		tail.trimEnd().replaceAll("```", "'''"),
		"```",
		"",
	].join("\n");
	// A function, so a `$&` or `$'` in the command or the log tail stays as written.
	await writeFile(created.path, text.replace("- [ ] It works\n", () => details));
	return created;
}

/**
 * Give the failure tickets an earlier version wrote today's gate. For a job with `inputs` they
 * carry `shiftwork jobs run <name> --retry-failed`, which in the ticket's worktree — no jobs
 * state, and no input that is not in git — could pass having run nothing. Each such ticket still
 * to be worked gets `--item=<input>` instead (the input is read from its title), on its Verify
 * line and in its checkbox; its `## Comments` stay as written. A ticket in work (`claimed`) or
 * resolved is left alone, and so is one whose title or gate someone has changed.
 * Returns the repo-relative paths of the tickets changed.
 */
export async function refreshFailureTickets(root, jobs) {
	jobs ??= await loadJobs(root);
	const tickets = await loadTickets(root);
	const changed = [];
	for (const job of jobs.filter((j) => j.inputs)) {
		const old = `shiftwork jobs run ${job.name} --retry-failed`;
		const prefix = `Fix job ${job.name}: `;
		for (const t of tickets.filter((t) => t.feature === `jobs-${job.name}` && t.path && t.status !== CLAIMED && t.status !== RESOLVED)) {
			const title = String(t.title ?? "");
			if (!title.startsWith(prefix) || !title.endsWith(" fails") || t.verify.length !== 1 || t.verify[0] !== old) continue;
			const input = title.slice(prefix.length, -" fails".length);
			const text = await readFile(t.path, "utf8");
			const cut = text.search(/^## Comments[ \t]*$/m);
			const head = cut === -1 ? text : text.slice(0, cut);
			const next = head.replaceAll(`\`${old}\``, () => `\`shiftwork jobs run ${job.name} --item=${shellQuote(input)}\``) + text.slice(head.length);
			if (next === text) continue;
			await writeFile(t.path, next);
			changed.push(relative(root, t.path));
		}
	}
	return changed;
}

/** Whether an item's failure ticket is still to be worked: its file is there and not resolved. */
async function ticketOpen(root, ticket) {
	try {
		return parseTicket(await readFile(join(root, ticket), "utf8")).status !== RESOLVED;
	} catch {
		return false;
	}
}

/** Whether an item's failure ticket was worked and resolved: the fix is in, so the item is worth another try. */
async function ticketResolved(root, ticket) {
	try {
		return parseTicket(await readFile(join(root, ticket), "utf8")).status === RESOLVED;
	} catch {
		return false;
	}
}

/**
 * Run jobs (all, or those named) in order. Items run `concurrency` at a time; done items are
 * skipped, failed ones retried while attempts remain (`retries` + 1 in all). An item another live
 * run is on (its `running` record names a live owner) is left to that run, with `--force` and
 * `--item` too: it is counted in the job's `busy`, and the job has not finished cleanly. A job
 * whose `after` job failed, stopped or was left unfinished in this run is skipped; `outcome`
 * (name → "ok" | "failed") says the same of jobs outside this run. `item` (an input path) runs
 * that one item of the one named job afresh, and throws when the job has no such item.
 * Returns `{ code, summary }`: code 0 all done, 2 some items failed or were left to another run,
 * 3 stopped.
 */
export async function runJobs(root, { jobs, names = [], item = null, force = false, retryFailed = false, dryRun = false, outcome = new Map(), log = console.log, now = () => Date.now() } = {}) {
	jobs ??= await loadJobs(root);
	const unknown = names.filter((n) => !jobs.some((j) => j.name === n));
	if (unknown.length) throw new Error(`unknown job(s): ${unknown.join(", ")}`);
	if (item != null && names.length !== 1) throw new Error("--item needs exactly one job name");
	// Tickets an earlier version wrote get today's gate before anything can fail anew. Not in a
	// one-item run: that is a ticket's gate, in a worktree whose tracker copy is nobody's to edit.
	if (!dryRun && item == null) {
		try {
			for (const path of await refreshFailureTickets(root, jobs)) log(`jobs: ${path}: Verify now re-runs its item (--item)`);
		} catch (error) {
			log(`jobs: earlier failure tickets not checked: ${String(error?.message ?? error).split("\n")[0]}`);
		}
	}
	const selected = orderJobs(names.length ? jobs.filter((j) => names.includes(j.name)) : jobs);
	const summary = [];
	let stopped = false;
	let anyFailed = false;

	for (const job of selected) {
		if (stopRequested(root)) {
			stopped = true;
			break;
		}
		const blocker = job.after.find((d) => outcome.has(d) && outcome.get(d) !== "ok");
		if (blocker) {
			log(`jobs: ${job.name}: skipped — "${blocker}" did not finish cleanly`);
			outcome.set(job.name, "skipped");
			anyFailed = true;
			summary.push({ name: job.name, skipped: true });
			continue;
		}
		const result = await runJob(root, job, { only: item, force, retryFailed, dryRun, log, now });
		summary.push({ name: job.name, ...result });
		if (result.stopped) {
			stopped = true;
			outcome.set(job.name, "stopped");
			break;
		}
		outcome.set(job.name, result.failed ? "failed" : result.busy ? "busy" : "ok");
		if (result.failed || result.busy) anyFailed = true;
	}
	return { code: stopped ? 3 : anyFailed ? 2 : 0, summary };
}

async function runJob(root, job, { only = null, force, retryFailed, dryRun, log, now }) {
	let items = await jobItems(root, job);
	if (only != null) {
		// A failure ticket's gate names its item: it re-runs that item or fails, and never passes
		// having run nothing (the ticket's worktree lacks an input that is not in git).
		items = items.filter((item) => item.key === only);
		if (!items.length) throw new Error(`job "${job.name}" has no item "${only}" in ${root}: nothing to re-run`);
	}
	// These start afresh whatever their state: every item with --force, the named one with --item.
	const afresh = force || only != null;
	const counts = { done: 0, ran: 0, failed: 0, skipped: 0, busy: 0, stopped: false };
	const label = (item) => item.input ?? "run";
	const queue = [];
	const notes = [];
	let lost = 0;
	// Every item is decided from one reading of the state: under the lock in a real run, so what
	// is decided here cannot be undone by a run that started at the same moment.
	const plan = async (state) => {
		const records = state.jobs[job.name]?.items ?? {};
		for (const item of items) {
			// Another live run is on it: the item is that run's, whatever this one was asked to redo.
			const pid = liveOwner(root, job, item.key, records[item.key]);
			if (pid) {
				counts.busy++;
				notes.push(`jobs: ${job.name}: ${label(item)}: running in another run (pid ${pid}); left to it`);
				continue;
			}
			const record = dryRun && (afresh || !job.inputs) ? undefined : records[item.key];
			const status = afresh ? "pending" : itemStatus(job, item, record, root);
			if (status === "done") {
				counts.done++;
				continue;
			}
			// What the state holds of the item now: a later change to it is another run's doing.
			const seen = JSON.stringify(records[item.key]);
			if (status === "exhausted" && !retryFailed) {
				// Its failure ticket was resolved since: the item gets its attempts back, or it would
				// stay failed (and hold back the jobs after this one) until someone ran --retry-failed.
				if (record?.ticket && (await ticketResolved(root, record.ticket))) {
					queue.push({ item, attempts: 0, seen });
					continue;
				}
				counts.failed++;
				counts.skipped++;
				continue;
			}
			if (!afresh && outputLost(item, record, root)) {
				lost++;
				notes.push(`jobs: ${job.name}: ${label(item)}: done before, but ${item.output} is missing; it runs again`);
			}
			queue.push({ item, attempts: retryFailed ? 0 : attemptsUsed(job, record), seen });
		}
	};
	if (dryRun) await plan(await readState(root));
	else {
		await updateState(root, async (state) => {
			const js = jobState(state, job.name);
			// One item re-run is not a run of the job: its schedule counts from the last whole run.
			if (only == null) js.lastRun = new Date(now()).toISOString();
			// A job without inputs is one action per run: every run starts it afresh. An item's
			// failure ticket stays on record through that, or each failed run would write a new one.
			for (const key of only != null ? [only] : !job.inputs || force ? Object.keys(js.items) : []) {
				const record = js.items[key];
				// The record of an item a live run is on is that run's to write.
				if (liveOwner(root, job, key, record)) continue;
				if (record?.ticket) js.items[key] = { attempts: 0, log: record.log, ticket: record.ticket };
				else delete js.items[key];
			}
			if (retryFailed) for (const r of Object.values(js.items)) if (r.status === "failed") r.attempts = 0;
			await plan(state);
		});
	}
	const toRun = `${queue.length} to run${lost ? ` (${lost} done before, output missing)` : ""}`;
	const busy = counts.busy ? ` · ${counts.busy} running in another run (left to it)` : "";
	log(`jobs: ${job.name}: ${items.length} item(s) · ${counts.done} done · ${toRun}${busy}${counts.skipped ? ` · ${counts.skipped} failed with no retries left (--retry-failed)` : ""}`);
	for (const note of notes) log(note);
	if (dryRun) {
		for (const { item } of queue) log(`  would run: ${item.command}`);
		return { ...counts, toRun: queue.length };
	}

	const maxAttempts = job.retries + 1;
	const runItem = async ({ item, attempts, seen }) => {
		const id = itemId(root, job, item.key);
		const startedAt = new Date(now()).toISOString();
		let last = { code: 0 };
		while (attempts < maxAttempts) {
			if (stopRequested(root)) return "stopped";
			// Take the item: read its record, decide, and write "running" with this process as its
			// owner, all under the lock, so of two runs that want the item only one starts it.
			const taken = await updateState(root, (s) => {
				const records = jobState(s, job.name).items;
				const record = records[item.key];
				const pid = liveOwner(root, job, item.key, record);
				if (pid) return { busy: pid };
				if (JSON.stringify(record) !== seen) {
					// Another run had the item since this one last looked: what it left decides.
					const status = itemStatus(job, item, record, root);
					if (status === "done" || status === "exhausted") return { [status]: true };
					attempts = attemptsUsed(job, record);
				}
				attempts++;
				records[item.key] = { status: "running", attempts, startedAt, owner: { pid: process.pid }, log: item.log, ...keepTicket(record) };
				runningHere.add(id);
				return {};
			});
			if (taken.busy) {
				counts.busy++;
				log(`jobs: ${job.name}: ${label(item)}: running in another run (pid ${taken.busy}); left to it`);
				return "busy";
			}
			if (taken.done) {
				counts.done++;
				log(`jobs: ${job.name}: ${label(item)}: done by another run meanwhile`);
				return "done";
			}
			if (taken.exhausted) {
				// That run counted the attempts and wrote the ticket, if the job writes one.
				counts.failed++;
				log(`jobs: ${job.name}: ${label(item)}: failed in another run meanwhile; log ${item.log}`);
				return "failed";
			}
			let ok;
			try {
				log(`jobs: ${job.name}: ${label(item)} (attempt ${attempts}/${maxAttempts})`);
				last = await runCommand(item.command, { cwd: root, env: job.env, logFile: join(root, item.log), timeoutMs: job.timeoutMin * 60_000 });
				if (last.code === 0 && item.output && !existsSync(join(root, item.output))) {
					appendLog(root, item.log, `[shiftwork jobs] exit 0 but output ${item.output} was not written\n`);
					last = { code: 1, missingOutput: true };
				}
				ok = last.code === 0;
				await updateState(root, (s) => {
					const records = jobState(s, job.name).items;
					records[item.key] = { status: ok ? "done" : "failed", attempts, startedAt, finishedAt: new Date(now()).toISOString(), code: last.code, log: item.log, ...keepTicket(records[item.key]) };
					seen = JSON.stringify(records[item.key]);
				});
			} finally {
				// The item is this run's until its result is on record (or the write of it failed).
				runningHere.delete(id);
			}
			counts.ran++;
			if (ok) {
				counts.done++;
				return "done";
			}
			if (stopRequested(root)) break;
		}
		counts.failed++;
		log(`jobs: ${job.name}: ${label(item)} failed (exit ${last.code}); log ${item.log}`);
		if (job.ticket && attempts >= maxAttempts) {
			const already = (await readState(root)).jobs[job.name]?.items[item.key]?.ticket;
			// One open ticket per failing item: a new one only once the one on record is resolved or gone.
			if (!(already && (await ticketOpen(root, already)))) {
				const ticket = await createFailureTicket(root, job, item, { code: last.code, attempts });
				const rel = relative(root, ticket.path);
				await updateState(root, (s) => {
					jobState(s, job.name).items[item.key].ticket = rel;
				});
				log(`jobs: ${job.name}: ticket ${rel}`);
			}
		}
		return "failed";
	};

	const workers = Array.from({ length: Math.min(job.concurrency, queue.length) }, async () => {
		while (queue.length) {
			if (stopRequested(root)) {
				counts.stopped = true;
				return;
			}
			const result = await runItem(queue.shift());
			if (result === "stopped") counts.stopped = true;
		}
	});
	await Promise.all(workers);
	if (queue.length || counts.stopped) counts.stopped = true;
	if (only == null) {
		await updateState(root, (s) => {
			jobState(s, job.name).lastFinished = new Date(now()).toISOString();
		});
	}
	return counts;
}

/** A failure ticket already written for an item is remembered, so a later failure writes no second one while it is open. */
function keepTicket(record) {
	return record?.ticket ? { ticket: record.ticket } : {};
}

function appendLog(root, log, text) {
	try {
		const fd = openSync(join(root, log), "a");
		writeSync(fd, text);
		closeSync(fd);
	} catch {}
}

/**
 * Loop over the scheduled jobs: run those due, sleep until the next is due, until STOP.
 * A due job whose `after` job last failed (or was skipped for that) waits for its next due time.
 * Jobs without a `schedule` are not run here (`shiftwork jobs run` runs them).
 * `maxRounds` bounds the loop (tests). Resolves 3 when stopped.
 */
export async function watchJobs(root, { jobs, log = console.log, now = () => Date.now(), sleep = defaultSleep, maxRounds = Infinity, pollMs = 1000 } = {}) {
	jobs ??= await loadJobs(root);
	const scheduled = jobs.filter((j) => j.schedule);
	if (!scheduled.length) throw new Error('no job has a "schedule": nothing to watch (use "shiftwork jobs run")');
	log(`jobs: watching ${scheduled.length} scheduled job(s); create STOP or press Ctrl-C to stop`);
	let worst = 0;
	for (let round = 0; round < maxRounds; round++) {
		if (stopRequested(root)) return 3;
		const state = await readState(root);
		const due = scheduled.filter((j) => nextDue(j.schedule, lastTurn(state, j.name).at, now()) <= now());
		if (due.length) {
			// A job and its `after` job are not always due in the same round (everyMin counts from
			// each job's own start): an `after` job whose last turn went wrong blocks it all the same.
			const outcome = new Map();
			for (const name of new Set(due.flatMap((j) => j.after))) {
				const dep = jobs.find((j) => j.name === name);
				if (due.includes(dep)) continue;
				if (lastTurn(state, name).skipped || (await jobCounts(root, dep, state)).failed) outcome.set(name, "failed");
			}
			const { code, summary } = await runJobs(root, { jobs, names: due.map((j) => j.name), outcome, log, now });
			// A skipped job has had its turn: left due, it would come up again in the very next round.
			const skipped = summary.filter((s) => s.skipped);
			if (skipped.length) {
				await updateState(root, (s) => {
					for (const { name } of skipped) jobState(s, name).lastSkipped = new Date(now()).toISOString();
				});
			}
			if (code === 3) return 3;
			worst = Math.max(worst, code);
			continue;
		}
		const next = Math.min(...scheduled.map((j) => nextDue(j.schedule, lastTurn(state, j.name).at, now())));
		if (next === Infinity) {
			log("jobs: no scheduled job will ever be due again");
			return worst;
		}
		log(`jobs: next due ${new Date(next).toLocaleString()}`);
		// Sleep in short steps so a STOP file is noticed promptly.
		while (now() < next) {
			if (stopRequested(root)) return 3;
			await sleep(Math.min(pollMs, next - now()));
		}
	}
	return worst;
}

function defaultSleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A job's last turn in the schedule: `at` (ISO, or null) its last start, or a later skip by `jobs watch` (`skipped`). */
function lastTurn(state, name) {
	const { lastRun = null, lastSkipped = null } = state.jobs[name] ?? {};
	const skipped = lastSkipped != null && !(lastRun > lastSkipped);
	return { at: skipped ? lastSkipped : lastRun, skipped };
}

function describeSchedule(schedule) {
	if (!schedule) return "manual";
	if (schedule.everyMin) return `every ${schedule.everyMin} min`;
	if (schedule.at) return `daily at ${schedule.at}`;
	return `cron ${schedule.cron}`;
}

// ---------- CLI ----------

const USAGE = `usage: shiftwork jobs <list|run|watch|status> [options]
  list                         Jobs, schedule, next due time, item counts
  run [name...] [--force] [--retry-failed] [--dry-run]
                               Run jobs (all, or the named ones) in order/after order.
                               A done item is skipped: one with an "output" runs again when
                               that file is gone; one without is done by the record in
                               .shiftwork/jobs-state.json alone, until --item or --force
                               runs it again (--force: every item of the jobs run).
                               An item another live run is on is left to it (exit 2)
  run <name> --item <input>    Run that one item of the job afresh; an error (exit 1) when
                               the job has no such item (a failure ticket's Verify)
  watch                        Run scheduled jobs when due, until STOP or Ctrl-C
  status [name...]             Per-item state: failed items with their log, pending ones
  --dir <path>                 Repo root (default: current directory)`;

/** `shiftwork jobs <sub>`: returns the exit code. */
export async function jobsCommand(argv, { log = console.log } = {}) {
	const { positionals, values } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			dir: { type: "string" },
			item: { type: "string" },
			force: { type: "boolean", default: false },
			"retry-failed": { type: "boolean", default: false },
			"dry-run": { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	const [sub, ...names] = positionals;
	const root = values.dir ?? process.cwd();
	if (values.help || !sub) {
		log(USAGE);
		return sub || values.help ? 0 : 1;
	}
	switch (sub) {
		case "list":
			return listJobs(root, { log });
		case "status":
			return jobsStatus(root, { names, log });
		case "run": {
			const signals = values["dry-run"] ? null : installSignalStop({ root, log: console.error });
			try {
				const { code, summary } = await runJobs(root, { names, item: values.item, force: values.force, retryFailed: values["retry-failed"], dryRun: values["dry-run"], log });
				if (!values["dry-run"]) for (const s of summary) if (!s.skipped) log(`jobs: ${s.name}: ${s.done} done · ${s.failed} failed${s.busy ? ` · ${s.busy} running in another run` : ""}${s.stopped ? " · stopped" : ""}`);
				return code;
			} finally {
				signals?.dispose();
			}
		}
		case "watch": {
			const signals = installSignalStop({ root, log: console.error });
			try {
				return await watchJobs(root, { log });
			} finally {
				signals.dispose();
			}
		}
		default:
			throw new Error(`unknown jobs command "${sub}"\n${USAGE}`);
	}
}

async function listJobs(root, { log }) {
	const jobs = orderJobs(await loadJobs(root));
	const state = await readState(root);
	for (const job of jobs) {
		const c = await jobCounts(root, job, state);
		const due = job.schedule ? new Date(nextDue(job.schedule, lastTurn(state, job.name).at)).toLocaleString() : "—";
		const after = job.after.length ? ` · after ${job.after.join(", ")}` : "";
		log(`${job.name}  [${describeSchedule(job.schedule)}${after}]  next: ${due}  items: ${c.done}/${c.total} done · ${c.failed} failed · ${c.pending} pending${c.running ? ` · ${c.running} running` : ""}`);
	}
	return 0;
}

async function jobsStatus(root, { names, log }) {
	const jobs = orderJobs(await loadJobs(root)).filter((j) => !names.length || names.includes(j.name));
	const state = await readState(root);
	let failed = 0;
	for (const job of jobs) {
		const js = state.jobs[job.name] ?? { items: {} };
		const c = await jobCounts(root, job, state);
		failed += c.failed;
		log(`${job.name}: ${c.done}/${c.total} done · ${c.failed} failed · ${c.pending} pending${c.running ? ` · ${c.running} running` : ""}${js.lastRun ? ` · last run ${js.lastRun}` : ""}`);
		for (const item of await jobItems(root, job)) {
			const record = js.items?.[item.key];
			const pid = liveOwner(root, job, item.key, record);
			const s = pid ? "running" : itemStatus(job, item, record, root);
			if (s === "done") continue;
			const lost = outputLost(item, record, root) ? ` · done before, output ${item.output} is missing: runs again` : "";
			const extra = record ? ` · ${record.attempts} attempt(s)${record.code != null ? ` · exit ${record.code}` : ""}${pid ? ` · pid ${pid}` : ""} · ${record.log}${record.ticket ? ` · ticket ${record.ticket}` : ""}${lost}` : "";
			log(`  ${s.padEnd(9)} ${item.input ?? "(run)"}${extra}`);
		}
	}
	return failed ? 2 : 0;
}
