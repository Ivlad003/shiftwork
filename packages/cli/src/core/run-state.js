import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isAlive, withLock } from "./lock.js";
import { shiftworkPath } from "./paths.js";

/**
 * Open the runner state at `.shiftwork/shiftwork-run.json` (legacy `.pi/`): what every runner process is
 * doing right now, one entry per runner pid with one worker per running shift
 * ({ ticket, attempt, shift, model, tier, usage, … }) and how each run ended.
 * A runner writes it under the shared-state lock, so parallel shifts and a
 * second `shiftwork run` in the same repo lose no updates; `shiftwork status`,
 * the dashboard, `shiftwork tui` and the pi status widget read the merged view.
 */
export function openRunState(root) {
	const path = shiftworkPath(root, "shiftwork-run.json");
	// Writes are chained so a reader never sees two updates crossing each other.
	let queue = Promise.resolve();

	async function readRaw() {
		try {
			return JSON.parse(await readFile(path, "utf8"));
		} catch {
			return null;
		}
	}

	/** The file's runner entries: the `runners` list, or a legacy flat file as one entry. */
	const runnersOf = (state) => {
		if (Array.isArray(state?.runners)) return state.runners;
		return state && (state.pid !== undefined || state.running !== undefined) ? [state] : [];
	};

	// One entry per runner pid, written under the shared-state lock: a second
	// `shiftwork run` never clobbers this runner's workers.
	const writeLocked = async (write) => {
		await withLock(root, async () => {
			const state = (await readRaw()) ?? {};
			const runners = runnersOf(state);
			await write(runners);
		});
	};

	const patchEntry = (pid, patch, { since } = {}) =>
		writeLocked(async (all) => {
			// An announcement (`since`): the runner may have written its own entry already. That entry
			// is the runner's, workers and counts included; only what the runner does not know is added.
			const own = since === undefined ? null : all.find((r) => r.pid === pid && r.running && r.startedAt >= since);
			if (own) patch = patch.logFile === undefined ? {} : { logFile: patch.logFile };
			// A run that starts sweeps out the runs that are over (finished, or their process gone):
			// the file holds the runners at work and how the last ones ended, never every run there
			// ever was — their totals would add up in `summary` for good.
			const starting = patch.running === true && patch.startedAt !== undefined;
			const runners = starting ? all.filter((r) => r.pid === pid || (r.running && r.pid && isAlive(r.pid))) : all;
			const entry = { ...(runners.find((r) => r.pid === pid) ?? { pid }), ...patch, pid, updatedAt: new Date().toISOString() };
			const next = runners.some((r) => r.pid === pid) ? runners.map((r) => (r.pid === pid ? entry : r)) : [...runners, entry];
			await writeAtomic(path, `${JSON.stringify({ runners: next }, null, 2)}\n`);
		});

	const patchWorker = (ticket, patch) =>
		writeLocked(async (runners) => {
			const pid = process.pid;
			const entry = { ...(runners.find((r) => r.pid === pid) ?? { pid, running: true }), pid };
			const old = (entry.workers ?? []).find((w) => sameWorker(w, ticket));
			const worker = { ...old, ...patch };
			entry.workers = [...(entry.workers ?? []).filter((w) => w !== old), worker];
			entry.updatedAt = new Date().toISOString();
			const next = runners.some((r) => r.pid === pid) ? runners.map((r) => (r.pid === pid ? entry : r)) : [...runners, entry];
			await writeAtomic(path, `${JSON.stringify({ runners: next }, null, 2)}\n`);
		});

	// A write that fails (a full disk, a lock that timed out) is dropped, never the chain:
	// the next update still runs, so one bad moment can't leave `running: true` there for good.
	const enqueue = (write) => {
		queue = queue.then(write).catch(() => {});
		return queue;
	};

	return {
		path,

		/**
		 * The merged view of every runner: the primary runner's fields (the most
		 * recently updated live one, else the last one to write) plus every live
		 * worker, with `live` telling whether any runner process is still there.
		 */
		async read() {
			const raw = await readRaw();
			const runners = runnersOf(raw).map(normalizeRunner).sort(byUpdated);
			if (!runners.length) return null;
			const live = runners.filter((r) => r.live);
			const primary = live.at(-1) ?? runners.at(-1);
			return {
				pid: primary.pid,
				running: live.length > 0,
				live: live.length > 0,
				startedAt: primary.startedAt,
				updatedAt: primary.updatedAt,
				finishedAt: primary.finishedAt ?? null,
				feature: primary.feature ?? null,
				mode: primary.mode ?? null,
				logFile: primary.logFile,
				stoppedReason: primary.stoppedReason ?? null,
				summary: sumSummary(runners),
				workers: live.flatMap((r) => r.workers ?? []),
				runners,
			};
		},

		/** Merge `patch` into `patch.pid`'s runner entry (this process's by default). Never rejects: a run outlives its bookkeeping. */
		update(patch) {
			return enqueue(() => patchEntry(patch.pid ?? process.pid, patch));
		},

		/**
		 * Announce the runner `patch.pid` that this process started at `since` (an ISO time taken
		 * just before the spawn), so it reads as live before its own first write (pi's `/shift run`).
		 * A runner that was quicker has its entry already: then only `logFile` is added, and its
		 * workers and counts stay as it wrote them.
		 */
		announce(patch, { since }) {
			return enqueue(() => patchEntry(patch.pid, patch, { since }));
		},

		/** Merge `patch` into this process's worker entry for `ticket`: one entry per running shift.
		 * `ticket.dual` (`A`, `B`, `merge`) names a dual candidate (ADR-0007): candidates of one
		 * ticket run at once, each its own entry. */
		updateWorker(ticket, patch) {
			return enqueue(() => patchWorker(ticket, patch));
		},

		/** Remove this process's worker entry for `ticket` once the shift settles: only that dual
		 * candidate's when `ticket.dual` is set, else every entry of the ticket. */
		removeWorker(ticket) {
			return enqueue(() =>
				writeLocked(async (runners) => {
					const pid = process.pid;
					const entry = runners.find((r) => r.pid === pid);
					if (!entry?.workers?.length) return;
					entry.workers = entry.workers.filter((w) => !sameWorker(w, ticket));
					entry.updatedAt = new Date().toISOString();
					await writeAtomic(path, `${JSON.stringify({ runners }, null, 2)}\n`);
				}),
			);
		},

		/** Forget this process's run; the file goes when no runner entry is left. */
		clear() {
			return enqueue(() =>
				writeLocked(async (runners) => {
					const rest = runners.filter((r) => r.pid !== process.pid);
					if (!rest.length) {
						await unlink(path).catch(() => {});
						return;
					}
					await writeAtomic(path, `${JSON.stringify({ runners: rest }, null, 2)}\n`);
				}),
			);
		},
	};
}

/** Whether worker `w` is the entry for `ticket`: same feature and number, and the same dual
 * candidate when `ticket.dual` names one (a worker's `shift` is its candidate label). */
function sameWorker(w, ticket) {
	if (`${w.ticket?.feature ?? ""}/${w.ticket?.number ?? ""}` !== `${ticket?.feature ?? ""}/${ticket?.number ?? ""}`) return false;
	return ticket?.dual === undefined || String(w.shift) === String(ticket.dual);
}

/**
 * How a run-state worker entry reads in the TUI's Agents tab, `shiftwork status` and the pi
 * widget: `advisor call` for an advisor call's entry (labelled `advice`) and `focus call` for a
 * focus call's (labelled `focus`), which take no shift number, so no row calls them a shift;
 * `shift N · attempt M` for every other entry, `missing` standing in for a number the entry lacks.
 *
 * @param {{ shift?: number | string, attempt?: number | string } | null | undefined} w
 * @param {number | string} [missing]
 */
export function workerLabel(w, missing = 1) {
	if (w?.shift === "advice") return "advisor call";
	if (w?.shift === "focus") return "focus call";
	return `shift ${w?.shift ?? missing} · attempt ${w?.attempt ?? missing}`;
}

/** A run state that keeps nothing, for runs without a root on disk. */
export function noRunState() {
	return {
		path: undefined,
		read: async () => null,
		update: async () => {},
		updateWorker: async () => {},
		removeWorker: async () => {},
		clear: async () => {},
	};
}

/** One raw runner entry with its live flag, and legacy single-shift fields as one worker. */
function normalizeRunner(entry) {
	const workers = entry.workers ?? (entry.ticket ? [{ ...entry, ticket: entry.ticket }] : []);
	return { ...entry, workers, live: Boolean(entry.running && entry.pid && isAlive(entry.pid)) };
}

function byUpdated(a, b) {
	return new Date(a.updatedAt ?? 0) - new Date(b.updatedAt ?? 0);
}

function sumSummary(runners) {
	const total = { resolved: 0, needsInfo: 0, reopened: 0 };
	for (const r of runners) {
		total.resolved += r.summary?.resolved ?? 0;
		total.needsInfo += r.summary?.needsInfo ?? 0;
		total.reopened += r.summary?.reopened ?? 0;
	}
	return total;
}

async function writeAtomic(path, content) {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
	try {
		await writeFile(tmp, content);
		await rename(tmp, path);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}
