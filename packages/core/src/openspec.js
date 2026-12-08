import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CLAIMED, frontier as computeFrontier, orderFrontier, READY, RESOLVED } from "./index.js";
import { isAlive, readOwner, takeClaim } from "./lock.js";
import { openTracker, writeAtomic } from "./tracker.js";

/** Default verify gate of an OpenSpec task; `<change>` is replaced by the change name. */
const DEFAULT_VERIFY = ["openspec validate <change>"];
/** The folder of finished changes that must never produce tickets. */
const ARCHIVE = "archive";
/** The characters of `proposal.md` an OpenSpec item's head carries (design §3.10). */
const PROPOSAL_HEAD_CHARS = 1500;
/** A tasks.md task line: indent, box, number, title. */
const TASK_LINE = /^(\s*)- \[( |x|X)\] (\d+(?:\.\d+)*)\s+(.+?)\s*$/;

/**
 * Tracker on an OpenSpec layout. Each `openspec/changes/<change>/` is a feature;
 * each `- [ ] N.M title` task in its `tasks.md` is a ticket blocked by the previous
 * task. A checked box is a resolved ticket. Status beyond done/undone (claimed,
 * needs-info, …) plus shift reports and comments live in `.shiftwork.md` next to
 * `tasks.md`, one `## N.M` section per task. Resolving a task ticks its checkbox.
 *
 * The verify gate is `verify` (default `["openspec validate <change>"]`) plus the
 * task's own indented `Verify:` line, if any.
 */
export function openOpenSpecTracker(root, { verify } = {}) {
	const changesDir = join(root, "openspec", "changes");
	const claimsDir = join(root, "openspec", ".claims");
	const gate = (change) => (verify ?? DEFAULT_VERIFY).map((cmd) => cmd.replaceAll("<change>", change));
	const statePath = (change) => join(changesDir, change, ".shiftwork.md");
	const claimPath = (t) => join(claimsDir, `${t.feature}--${t.number}.lock`);
	const key = (t) => `${t.feature}/${t.number}`;

	async function liveClaim(t) {
		const owner = await readOwner(claimPath(t));
		return owner && isAlive(owner.pid) ? owner : null;
	}

	async function loadChangeTickets(change) {
		const dir = join(changesDir, change);
		let tasksText;
		try {
			tasksText = await readFile(join(dir, "tasks.md"), "utf8");
		} catch {
			return [];
		}
		const state = await readState(change);
		const tasks = parseTasks(tasksText);
		return tasks.map((task, index) => {
			const section = state?.sections.get(task.number);
			return {
				path: statePath(change),
				specPath: join(dir, "proposal.md"),
				feature: change,
				number: task.number,
				title: task.title,
				status: task.done ? RESOLVED : (statusOf(section)?.toLowerCase() ?? READY),
				blockedBy: index > 0 ? [tasks[index - 1].number] : [],
				type: undefined,
				model: undefined,
				skills: [],
				budget: undefined,
				verify: [...gate(change), ...task.verify],
				checkboxes: [{ done: task.done, text: task.title }],
				lastRoute: lastRouteOf(section),
			};
		});
	}

	async function list() {
		let entries;
		try {
			entries = await readdir(changesDir, { withFileTypes: true });
		} catch {
			return [];
		}
		const tickets = [];
		const changes = entries
			.filter((e) => e.isDirectory() && e.name !== ARCHIVE && !e.name.startsWith("."))
			.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of changes) {
			tickets.push(...(await loadChangeTickets(entry.name)));
		}
		return tickets;
	}

	async function readState(change) {
		try {
			return splitSections(await readFile(statePath(change), "utf8"));
		} catch {
			return null;
		}
	}

	async function writeState(change, state) {
		await mkdir(join(changesDir, change), { recursive: true });
		await writeAtomic(statePath(change), renderState(state));
	}

	async function setStatus(ticketOrClaim, status) {
		const t = ticketOrClaim.ticket ?? ticketOrClaim;
		const state = (await readState(t.feature)) ?? freshState(t.feature);
		const section = state.sections.get(t.number) ?? "";
		state.sections.set(t.number, withStatus(section, status));
		await writeState(t.feature, state);
		// The checkbox in tasks.md is what says done: a task taken back from resolved (a review's
		// reopen or needs-info after the change landed) is unticked, or it would stay resolved.
		await setCheckbox(t, status === RESOLVED);
	}

	return {
		list,

		/** Ready tasks with resolved blockers, plus claimed tasks whose runner is gone. */
		async frontier() {
			const tickets = await list();
			const orphaned = [];
			for (const t of tickets) {
				if (t.status === CLAIMED && !(await liveClaim(t))) orphaned.push(t);
			}
			const reopened = tickets.map((t) => (orphaned.includes(t) ? { ...t, status: READY } : t));
			const ready = new Set(computeFrontier(reopened).map(key));
			// Orphaned claims included: they are reopened above and matched by key here.
			return orderFrontier(tickets.filter((t) => ready.has(key(t))), tickets, { current: null });
		},

		/** Take an exclusive claim on `ticket`; null when a live process already holds it. */
		async claim(t, { pid = process.pid } = {}) {
			await mkdir(claimsDir, { recursive: true });
			const path = claimPath(t);
			const owner = { pid, token: randomUUID(), at: new Date().toISOString() };
			if (!(await takeClaim(root, path, owner))) return null;
			await setStatus(t, CLAIMED);
			return { ticket: t, path, ...owner };
		},

		async release(claim) {
			const owner = await readOwner(claim.path);
			if (owner?.token === claim.token) await unlink(claim.path).catch(() => {});
		},

		/** Live claims with their owner pid and timestamp. */
		async activeClaims() {
			const tickets = await list();
			const live = [];
			for (const t of tickets) {
				const owner = await readOwner(claimPath(t));
				if (owner && isAlive(owner.pid)) live.push({ ticket: t, ...owner });
			}
			return live;
		},

		setStatus,

		async appendComment(ticketOrClaim, markdown) {
			const t = ticketOrClaim.ticket ?? ticketOrClaim;
			const state = (await readState(t.feature)) ?? freshState(t.feature);
			const body = state.sections.get(t.number)?.trim();
			state.sections.set(t.number, body ? `${body}\n\n${markdown.trim()}\n` : `${markdown.trim()}\n`);
			await writeState(t.feature, state);
		},

		/**
		 * The item's own text (design §3.10): its `- [ ] N.M title` line with the sub-lines indented
		 * under it in `tasks.md` up to the next task line (a column-0 note among them left out), then
		 * the first 1500 characters of the change's `proposal.md`. Never the
		 * runner-owned `.shiftwork.md` section: its shift reports would match model names and
		 * failure output, and change the focus inputs at every claim.
		 */
		async ticketHead(ticketOrClaim) {
			const t = ticketOrClaim.ticket ?? ticketOrClaim;
			const block = taskBlock(await readFile(tasksPath(t), "utf8").catch(() => ""), t.number);
			const proposal = await readFile(t.specPath ?? join(dirname(t.path), "proposal.md"), "utf8").catch(() => "");
			const item = block ? itemLines(block).join("\n") : `- [ ] ${t.number} ${t.title ?? ""}`.trimEnd();
			const start = proposal.slice(0, PROPOSAL_HEAD_CHARS).trim();
			return start ? `${item}\n\n${start}\n` : `${item}\n`;
		},

		/** Where the item's focus file goes: `openspec/changes/<change>/.shiftwork-focus/<N.M>.md`,
		 * a dot-path beside the runner-owned `.shiftwork.md`. */
		focusPath,

		/** Write the item's focus file whole (atomically), creating its directory; returns its path. */
		async writeFocus(ticketOrClaim, text) {
			const path = focusPath(ticketOrClaim);
			await mkdir(dirname(path), { recursive: true });
			await writeAtomic(path, text);
			return path;
		},

		/**
		 * The item's files as they are, for `restoreTicket`: its `.shiftwork.md` section (null
		 * when it has none) and its block in `tasks.md` (the box line and every line up to the next
		 * task line: wherever its `Verify:` line sits in there, `parseTasks` gives it to the item).
		 * Only those are put back: other items' sections and boxes may change meanwhile (an earlier
		 * item's review), and that must survive the restore. The whole `tasks.md` is kept too, to
		 * know which task line followed the item, and to write back when the item's line is gone.
		 */
		async snapshotTicket(ticketOrClaim) {
			const t = ticketOrClaim.ticket ?? ticketOrClaim;
			const state = await readState(t.feature);
			const tasks = await readFile(tasksPath(t), "utf8").catch(() => null);
			return {
				section: state?.sections.get(t.number) ?? null,
				tasks,
				block: tasks === null ? null : (taskBlock(tasks, t.number)?.lines ?? null),
			};
		},

		/**
		 * Put back what a snapshot kept, and only that: the item's section of `.shiftwork.md`
		 * (removed again when it had none) and its gate in `tasks.md`, the box line and the
		 * sub-lines of its block (`withGate`). Another section, another item's box, and a note,
		 * heading or task line written meanwhile stay as they are. When the item's line is gone
		 * from `tasks.md`, the kept `tasks.md` is written back whole. Whether anything had changed.
		 */
		async restoreTicket(ticketOrClaim, snapshot) {
			const t = ticketOrClaim.ticket ?? ticketOrClaim;
			let changed = false;
			const state = await readState(t.feature);
			const section = state?.sections.get(t.number) ?? null;
			if (!sameSection(section, snapshot.section)) {
				const next = state ?? freshState(t.feature);
				if (snapshot.section === null) next.sections.delete(t.number);
				else next.sections.set(t.number, snapshot.section);
				await writeState(t.feature, next);
				changed = true;
			}
			if (snapshot.block !== null) {
				const path = tasksPath(t);
				const tasks = await readFile(path, "utf8").catch(() => null);
				const next = (tasks === null ? null : withGate(tasks, snapshot, t.number)) ?? snapshot.tasks;
				if (next !== tasks) {
					await writeAtomic(path, next);
					changed = true;
				}
			}
			return changed;
		},
	};
}

/** An OpenSpec item's focus file: `openspec/changes/<change>/.shiftwork-focus/<N.M>.md`. */
function focusPath(ticketOrClaim) {
	const t = ticketOrClaim.ticket ?? ticketOrClaim;
	return join(dirname(t.path), ".shiftwork-focus", `${t.number}.md`);
}

/** The `tasks.md` beside an item's `.shiftwork.md`. */
function tasksPath(t) {
	return join(dirname(t.path), "tasks.md");
}

/** Two section bodies are the same when they render the same: `renderState` trims each body. */
function sameSection(a, b) {
	return (a === null) === (b === null) && (a ?? "").trim() === (b ?? "").trim();
}

/**
 * The block of item `number` in a tasks.md: its `- [ ] N.M title` line and every line after it up
 * to the next task line or the end of the file (trailing blank lines left out). That is every line
 * `parseTasks` can give to the item: it gives an indented `Verify:` line to the task above it
 * whatever lies between, a line at column 0 included. So a block can hold lines that are not the
 * item's text (a note at column 0, the next section's heading); `itemLines` leaves those out.
 * `start` is the box line's index, `next` the next task line's (the line count when there is
 * none: `next` keeps the trailing blank lines that `lines` leaves out); null when no task line
 * has that number.
 *
 * @param {string} text
 * @param {string} number
 * @returns {{ start: number, next: number, lines: string[] } | null}
 */
function taskBlock(text, number) {
	const lines = text.split("\n");
	const start = lines.findIndex((line) => line.match(TASK_LINE)?.[3] === number);
	if (start < 0) return null;
	let next = start + 1;
	while (next < lines.length && !TASK_LINE.test(lines[next])) next++;
	let end = next;
	while (end > start + 1 && lines[end - 1].trim() === "") end--;
	return { start, next, lines: lines.slice(start, end) };
}

/**
 * `tasks` with item `number`'s gate put back as a snapshot kept it, for `restoreTicket`: the
 * snapshot's box line, and the snapshot block's sub-lines (indented deeper than the box, where
 * `parseTasks` finds the item's `Verify:` gate) in place of the block's sub-lines now, each at its
 * old offset after the box. Every other line stays: a note at column 0, a heading or a blank line
 * in the block, and a task line written in or after the block since the snapshot. Such a task line
 * can push the item's sub-lines out from under the box (`- [ ] 1.2.1` right below it); between it
 * and the task line that followed the item in the snapshot, those pushed-out lines are taken out,
 * so none appears twice. Null when no task line has the number.
 *
 * @param {string} tasks the `tasks.md` text now
 * @param {{ tasks: string, block: string[] }} snapshot what `snapshotTicket` kept
 * @param {string} number
 * @returns {string | null}
 */
function withGate(tasks, snapshot, number) {
	const now = taskBlock(tasks, number);
	if (now === null) return null;
	const lines = tasks.split("\n");
	const [box] = snapshot.block;
	// The lower of the two box indents: a line deeper than it is a sub-line of either box.
	const indent = Math.min(indentOf(lines[now.start]), indentOf(box));
	const isSub = (line) => line.trim() !== "" && indentOf(line) > indent;
	const subs = snapshot.block.map((line, offset) => ({ line, offset })).filter(({ line, offset }) => offset > 0 && isSub(line));
	const inBlock = lines.slice(now.start + 1, now.next);
	const item = [box, ...inBlock.filter((line) => !isSub(line))];
	for (const { line, offset } of subs) item.splice(Math.min(offset, item.length), 0, line);
	// The snapshot's sub-lines that are no longer in the block, by text: these may sit under a
	// task line written since, and only these leave from there.
	const pushedOut = new Map();
	for (const { line } of subs) pushedOut.set(line, (pushedOut.get(line) ?? 0) + 1);
	for (const line of inBlock) if (pushedOut.has(line)) pushedOut.set(line, pushedOut.get(line) - 1);
	const until = writtenSince(lines, now, snapshot, number);
	const after = lines.slice(now.next, until).filter((line) => {
		if (TASK_LINE.test(line) || !(pushedOut.get(line) > 0)) return true;
		pushedOut.set(line, pushedOut.get(line) - 1);
		return false;
	});
	return [...lines.slice(0, now.start), ...item, ...after, ...lines.slice(until)].join("\n");
}

/**
 * Where the task lines written after item `number`'s block since the snapshot end in `lines`: the
 * index of the task line that followed the item in the snapshot (every line, when the item was
 * the last task). `now.next` (no such lines) when that task line is gone.
 *
 * @param {string[]} lines
 * @param {{ next: number }} now the item's `taskBlock` in `lines`
 * @param {{ tasks: string }} snapshot
 * @param {string} number
 * @returns {number}
 */
function writtenSince(lines, now, snapshot, number) {
	const was = taskBlock(snapshot.tasks ?? "", number);
	if (was === null) return now.next;
	const kept = snapshot.tasks.split("\n");
	if (was.next >= kept.length) return lines.length;
	const following = kept[was.next].match(TASK_LINE)[3];
	const at = lines.findIndex((line, index) => index >= now.next && line.match(TASK_LINE)?.[3] === following);
	return at < 0 ? now.next : at;
}

/** The width of a line's leading whitespace, as `parseTasks` measures a task's indent. */
function indentOf(line) {
	return line.match(/^\s*/)[0].length;
}

/**
 * The item's own text in its `taskBlock`, for `ticketHead`: the box line and the lines indented
 * deeper than it (its sub-lines, where `parseTasks` finds its `Verify:` gate), with one blank line
 * kept where the block had blank lines between them. A line indented no deeper than the box is
 * left out.
 *
 * @param {{ lines: string[] }} block
 * @returns {string[]}
 */
function itemLines(block) {
	const [box, ...rest] = block.lines;
	const indent = indentOf(box);
	const kept = [box];
	for (const line of rest) {
		if (line.trim() === "") {
			if (kept.at(-1).trim() !== "") kept.push(line);
		} else if (indentOf(line) > indent) kept.push(line);
	}
	while (kept.at(-1).trim() === "") kept.pop();
	return kept;
}


/** Parse the numbered `- [ ] N.M title` tasks of a tasks.md, in file order. */
export function parseTasks(text) {
	const tasks = [];
	let current;
	for (const line of text.split("\n")) {
		const task = line.match(TASK_LINE);
		if (task) {
			current = { indent: task[1].length, done: task[2] !== " ", number: task[3], title: task[4], verify: [] };
			tasks.push(current);
			continue;
		}
		// A task's own Verify gate: an indented `Verify:` (sub-)line under the task.
		const verifyLine = line.match(/^(\s+)(?:-\s*)?Verify:\s*(.+?)\s*$/);
		if (current && verifyLine && verifyLine[1].length > current.indent) {
			current.verify.push(...verifyCommands(verifyLine[2]));
		}
	}
	return tasks;
}

/** Verify commands: the backtick-quoted spans; without backticks, split on "·". */
function verifyCommands(value) {
	const quoted = [...value.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
	if (quoted.length) return quoted;
	return value
		.split(/·/)
		.map((cmd) => cmd.trim())
		.filter(Boolean);
}

/** Split a .shiftwork.md into the head and one body per `## N.M` section. */
function splitSections(text) {
	const state = { head: "", sections: new Map() };
	let number = null;
	let buffer = [];
	const flush = () => {
		if (number === null) state.head = buffer.join("\n");
		else state.sections.set(number, buffer.join("\n"));
	};
	for (const line of text.split("\n")) {
		const heading = line.match(/^## (\d+(?:\.\d+)*)\s*$/);
		if (heading) {
			flush();
			number = heading[1];
			buffer = [];
		} else {
			buffer.push(line);
		}
	}
	flush();
	return state;
}

function renderState({ head, sections }) {
	let text = `${head.trimEnd()}\n`;
	for (const [number, body] of sections) {
		text += `\n## ${number}\n\n${body.trim()}\n`;
	}
	return text;
}

function freshState(change) {
	return {
		head: [
			`# Shiftwork: ${change}`,
			"",
			`<!-- Shiftwork state for the OpenSpec change "${change}": one \`## N.M\` section per task of tasks.md. The runner owns the **Status:** lines; shift reports, handoff notes and comments live under each task's section. Put notes under the task's own section. -->`,
		].join("\n"),
		sections: new Map(),
	};
}

const STATUS_LINE = /^[ \t]*(?:\*\*)?Status:(?:\*\*)?[ \t]*[^\r\n]*$/im;

/** A task's section as its own lines and its notes: the notes start at the first `### ` heading
 * (a shift report, a handoff note, a review, a reply from outside). The Status line is the
 * task's own — a `Status:` line inside a note is that note's text, never the task's status. */
function splitNotes(section) {
	const at = section.search(/^### /m);
	return at < 0 ? { own: section, notes: "" } : { own: section.slice(0, at), notes: section.slice(at) };
}

/** The section body with its Status line set, creating the line (above the notes) when missing. */
function withStatus(section, status) {
	const line = `**Status:** ${status}`;
	const { own, notes } = splitNotes(section);
	if (STATUS_LINE.test(own)) return own.replace(STATUS_LINE, line) + notes;
	const body = section.trim();
	return body ? `${line}\n\n${body}\n` : `${line}\n`;
}

/** The section's status. The value stays on the Status line: an empty `**Status:**` is no
 * status — neither the line below it nor its own closing `**`. */
function statusOf(section) {
	if (!section) return undefined;
	return splitNotes(section).own.match(/^[ \t]*(?:\*\*)?Status:(?:\*\*)?(?!\*\*)[ \t]*(\S.*?)[ \t]*$/im)?.[1];
}

/** Model of the latest shift report in the section: `### Shift N — <backend> <model> (<thinking>)`. */
function lastRouteOf(section) {
	let model;
	for (const match of section?.matchAll(/^### Shift \d+ — \S+ (\S+) \([^)]*\)$/gm) ?? []) {
		model = match[1];
	}
	return model;
}

/** Tick (`- [ ] N.M` → `- [x] N.M`) or untick the task's checkbox in tasks.md, leaving all other bytes alone. */
async function setCheckbox(t, done) {
	const path = join(dirname(t.path), "tasks.md");
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return;
	}
	const number = t.number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const box = new RegExp(`^([ \\t]*- \\[)${done ? " " : "[xX]"}(\\] ${number}(?=\\s|$))`, "m");
	const next = text.replace(box, `$1${done ? "x" : " "}$2`);
	if (next !== text) await writeAtomic(path, next);
}

/** Which tracker the repo at `root` uses: the configured one, or auto-detected. */
export async function detectTracker(root, config = {}) {
	if (config.tracker !== undefined) return config.tracker;
	if (existsSync(join(root, ".scratch"))) return "scratch";
	if (existsSync(join(root, "openspec", "changes"))) return "openspec";
	return "scratch";
}

/**
 * Open the tracker of the repo at `root`: `config.tracker` decides when set
 * ("scratch" | "openspec"); otherwise `.scratch/` wins when it exists, then
 * `openspec/changes/`, then the mattpocock tracker by default.
 */
export async function openRepoTracker(root, config = {}) {
	const kind = await detectTracker(root, config);
	if (kind === "openspec") return openOpenSpecTracker(root, { verify: config.openspec?.verify });
	return openTracker(root);
}
