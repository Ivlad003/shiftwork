import { randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CLAIMED, frontier, loadTickets, orderFrontier, READY } from "./index.js";
import { isAlive, readOwner, takeClaim, withLock } from "./lock.js";

const TABLE_START = "<!-- shiftwork:tickets:start -->";
const TABLE_END = "<!-- shiftwork:tickets:end -->";

/**
 * Ticket numbers in order, part by part: `02` before `10`, and an OpenSpec task's `1.2` before
 * `1.10` (as numbers they would be 1.2 and 1.1). For `sort`.
 */
export function compareTicketNumbers(a, b) {
	const [x, y] = [String(a ?? "").split("."), String(b ?? "").split(".")];
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const diff = Number(x[i] ?? -1) - Number(y[i] ?? -1);
		if (diff) return diff;
	}
	return 0;
}

/** Markdown table of tickets: NN · title · status · last route. */
export function formatTicketsTable(tickets) {
	const header = "| NN | title | status | last route |";
	const sep = "| -- | ----- | ------ | ---------- |";
	const rows = [...tickets]
		.sort((a, b) => compareTicketNumbers(a.number, b.number) || String(a.title ?? "").localeCompare(String(b.title ?? "")))
		.map((t) => `| ${t.number ?? ""} | ${cell(t.title)} | ${cell(t.status)} | ${cell(t.lastRoute)} |`);
	return [header, sep, ...rows].join("\n");
}

function cell(value) {
	return String(value ?? "").replaceAll("|", "\\|");
}

/** Open the tracker of the repo at `root` (tickets under `.scratch/<feature>/issues/`). */
export function openTracker(root) {
	const claimsDir = join(root, ".scratch", ".claims");
	const claimPath = (t) => join(claimsDir, `${t.feature}--${t.number}.lock`);

	async function liveClaim(t) {
		const owner = await readOwner(claimPath(t));
		return owner && isAlive(owner.pid) ? owner : null;
	}

	return {
		list: () => loadTickets(root),

		/** Ready tickets with resolved blockers, plus claimed tickets whose runner is gone. */
		async frontier() {
			const tickets = await loadTickets(root);
			const orphaned = [];
			for (const t of tickets) {
				if (t.status === CLAIMED && !(await liveClaim(t))) orphaned.push(t);
			}
			const reopened = tickets.map((t) => (orphaned.includes(t) ? { ...t, status: READY } : t));
			const ready = new Set(frontier(reopened).map((t) => t.path));
			// Orphaned claims included: they are reopened above and matched by path here.
			return orderFrontier(tickets.filter((t) => ready.has(t.path)), tickets, { current: null });
		},

		/** Take an exclusive claim on `ticket`; null when a live process already holds it. */
		async claim(t, { pid = process.pid } = {}) {
			await mkdir(claimsDir, { recursive: true });
			const path = claimPath(t);
			const owner = { pid, token: randomUUID(), at: new Date().toISOString() };
			if (!(await takeClaim(root, path, owner))) return null;
			await setStatusLine(t.path, CLAIMED);
			await syncSpecTable(root, t.feature);
			return { ticket: t, path, ...owner };
		},

		async release(claim) {
			const owner = await readOwner(claim.path);
			if (owner?.token === claim.token) await unlink(claim.path).catch(() => {});
		},

		/** Live claims with their owner pid and timestamp. */
		async activeClaims() {
			const tickets = await loadTickets(root);
			const live = [];
			for (const t of tickets) {
				const owner = await readOwner(claimPath(t));
				if (owner && isAlive(owner.pid)) live.push({ ticket: t, ...owner });
			}
			return live;
		},

		async setStatus(ticketOrClaim, status) {
			const path = pathOf(ticketOrClaim);
			await setStatusLine(path, status);
			await syncSpecTable(root, featureOf(ticketOrClaim, path));
		},

		async appendComment(ticketOrClaim, markdown) {
			const path = pathOf(ticketOrClaim);
			const text = await readFile(path, "utf8");
			const base = text.endsWith("\n") ? text : `${text}\n`;
			const section = /^## Comments\s*$/m.test(base) ? "" : "\n## Comments\n";
			await writeAtomic(path, `${base}${section}\n${markdown.trim()}\n`);
		},

		/** The ticket's own text: what stands above `## Comments` (design §3.2). Never the
		 * Comments: they carry replies from outside and may not set fields. */
		async ticketHead(ticketOrClaim) {
			return splitComments(await readFile(pathOf(ticketOrClaim), "utf8")).head;
		},

		/** Where the ticket's focus file goes: `.scratch/<feature>/focus/<NN>.md`, beside `issues/`.
		 * `loadTickets` reads only `issues/`, so the file is never parsed as a ticket. */
		focusPath: focusPathOf,

		/** Write the ticket's focus file whole (atomically), creating `focus/`; returns its path. */
		async writeFocus(ticketOrClaim, text) {
			const path = focusPathOf(ticketOrClaim);
			await mkdir(dirname(path), { recursive: true });
			await writeAtomic(path, text);
			return path;
		},

		/** The ticket's files as they are, for {@link restoreTicket}: the whole ticket file. While the
		 * ticket is claimed only its runner writes the file, and the runner is waiting. */
		async snapshotTicket(ticketOrClaim) {
			const path = pathOf(ticketOrClaim);
			return { path, text: await readFile(path, "utf8") };
		},

		/** Write a snapshot's text back when the file no longer holds it (a missing file included),
		 * then resync the spec table as `setStatus` does. Whether anything had changed. */
		async restoreTicket(ticketOrClaim, snapshot) {
			const path = snapshot.path ?? pathOf(ticketOrClaim);
			let now = null;
			try {
				now = await readFile(path, "utf8");
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
			if (now === snapshot.text) return false;
			await mkdir(dirname(path), { recursive: true });
			await writeAtomic(path, snapshot.text);
			await syncSpecTable(root, featureOf(ticketOrClaim, path));
			return true;
		},

		/** Add `number` to the ticket's `**Blocked by:**` line (a `None …` line is replaced); every
		 * other byte is kept. A research rollback blocks the ticket on the research it filed. */
		async addBlocker(ticketOrClaim, number) {
			const path = pathOf(ticketOrClaim);
			await writeAtomic(path, applyBlockedBy(await readFile(path, "utf8"), number));
		},

		/** Append a new ticket to a feature: the next free number, ready and blocked by nothing.
		 * The number is picked and the file created under the shared-state lock, with an
		 * exclusive create, so parallel follow-ups in one feature never share a number. */
		async createTicket(feature, { title, what, type, verify = [], status = READY, checkboxes = ["It works"] } = {}) {
			const slug =
				String(title ?? "ticket")
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-+|-+$/g, "")
					.slice(0, 48) || "ticket";
			const issuesDir = join(root, ".scratch", feature, "issues");
			await mkdir(issuesDir, { recursive: true });
			const created = await withLock(root, async () => {
				const tickets = (await loadTickets(root)).filter((t) => t.feature === feature);
				let number = Math.max(0, ...tickets.map((t) => Number(t.number) || 0));
				for (;;) {
					number += 1;
					const next = String(number).padStart(2, "0");
					// A file already holding the number (even one that doesn't parse) takes it.
					const taken = (await readdir(issuesDir)).some((f) => Number(f.match(/^(\d+)-/)?.[1]) === number);
					if (taken) continue;
					const path = join(issuesDir, `${next}-${slug}.md`);
					const lines = [
						`# ${next}: ${title}`,
						"",
						`**What to build:** ${what}`,
						"",
						"**Blocked by:** None (can start immediately)",
						"",
						`**Status:** ${status}`,
					];
					if (type) lines.push(`**Type:** ${type}`);
					if (verify.length) lines.push(`**Verify:** ${verify.map((c) => `\`${c}\``).join(" · ")}`);
					lines.push("", ...checkboxes.map((box) => `- [ ] ${box}`), "");
					if (await writeExclusive(path, lines.join("\n"))) return { number: next, path };
				}
			});
			await syncSpecTable(root, feature);
			return { feature, number: created.number, title, path: created.path };
		},
	};
}

function pathOf(ticketOrClaim) {
	return ticketOrClaim.ticket?.path ?? ticketOrClaim.path;
}

/** A scratch ticket's focus file: `.scratch/<feature>/focus/<NN>.md`, `<NN>` its number (else the
 * file name's), in the feature directory that holds its `issues/`. */
function focusPathOf(ticketOrClaim) {
	const path = pathOf(ticketOrClaim);
	const number = ticketOrClaim.ticket?.number ?? ticketOrClaim.number ?? basename(path).match(/^(\d+)-/)?.[1];
	return join(dirname(dirname(path)), "focus", `${number}.md`);
}

function featureOf(ticketOrClaim, path) {
	return ticketOrClaim.ticket?.feature ?? ticketOrClaim.feature ?? basename(dirname(dirname(path)));
}

async function syncSpecTable(root, feature) {
	if (!feature) return;
	// The spec table is shared state: it is recomputed under the shared-state lock
	// so parallel shifts and a second runner never lose a status change.
	await withLock(root, async () => {
		const specPath = join(root, ".scratch", feature, "spec.md");
		let spec;
		try {
			spec = await readFile(specPath, "utf8");
		} catch (error) {
			if (error.code === "ENOENT") return;
			throw error;
		}
		const tickets = (await loadTickets(root)).filter((t) => t.feature === feature);
		const next = applyTicketsTable(spec, formatTicketsTable(tickets));
		if (next !== spec) await writeAtomic(specPath, next);
	});
}

function applyTicketsTable(spec, table) {
	// Markers count only on a line of their own, so prose that mentions them is never touched.
	const block = /^<!-- shiftwork:tickets:start -->[ \t]*$[\s\S]*?^<!-- shiftwork:tickets:end -->[ \t]*$/m;
	if (block.test(spec)) return spec.replace(block, () => `${TABLE_START}\n${table}\n${TABLE_END}`);
	const prefix = spec.endsWith("\n") ? spec : `${spec}\n`;
	return `${prefix}\n${TABLE_START}\n${table}\n${TABLE_END}\n`;
}

/** The file with only its Status line set to `status`: the line when there is one, else one
 * under the `#` title, else at the very top. Every other byte is kept. */
export function applyStatusLine(text, status) {
	const { head, comments } = splitComments(text);
	const line = /^(\s*(?:\*\*)?Status:(?:\*\*)?[ \t]*)([^\r\n]*?)([ \t]*)$/im;
	if (line.test(head)) {
		return head.replace(line, (_all, prefix, _old, trailing) => `${prefix}${status}${trailing}`) + comments;
	}
	const titled = head.replace(/^(#[^\n]*\n)/, `$1\n**Status:** ${status}\n`);
	return (titled !== head ? titled : `**Status:** ${status}\n\n${head}`) + comments;
}

/** A ticket file as its head (title, field lines, checkboxes) and its `## Comments` section
 * (from the heading on; "" without one). Field lines are read and written in the head only:
 * a `Status:` or `Verify:` line quoted in a comment is text, not the ticket's field. */
export function splitComments(text) {
	const cut = text.search(/^## Comments[ \t]*$/m);
	return cut === -1 ? { head: text, comments: "" } : { head: text.slice(0, cut), comments: text.slice(cut) };
}

/** The file with `number` added to its Blocked by line: a `None …` (or empty) line becomes the
 * number, a list gains it once; without the line, one goes under the `#` title. */
export function applyBlockedBy(text, number) {
	const { head, comments } = splitComments(text);
	const line = /^(\s*(?:\*\*)?Blocked by:(?:\*\*)?[ \t]*)([^\r\n]*?)([ \t]*)$/im;
	const match = head.match(line);
	if (!match) {
		const titled = head.replace(/^(#[^\n]*\n)/, `$1\n**Blocked by:** ${number}\n`);
		return (titled !== head ? titled : `**Blocked by:** ${number}\n\n${head}`) + comments;
	}
	const old = match[2].trim();
	const numbers = /^none\b/i.test(old) || old === "" ? [] : (old.match(/\d+/g) ?? []);
	if (numbers.some((n) => Number(n) === Number(number))) return text;
	const value = /^none\b/i.test(old) || old === "" ? number : `${old}, ${number}`;
	return head.replace(line, (_all, prefix, _old, trailing) => `${prefix}${value}${trailing}`) + comments;
}

async function setStatusLine(path, status) {
	await writeAtomic(path, applyStatusLine(await readFile(path, "utf8"), status));
}

/** Set a feature spec's Status line (feature pause/resume): only that line changes, and
 * the write goes through the shared-state lock like other tracker writes. A spec that
 * doesn't exist yet gets one holding nothing but the line. */
export async function setSpecStatus(root, feature, status) {
	await withLock(root, async () => {
		const specPath = join(root, ".scratch", feature, "spec.md");
		let spec;
		try {
			spec = await readFile(specPath, "utf8");
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
			spec = "";
		}
		await writeAtomic(specPath, applyStatusLine(spec, status));
	});
}

export async function writeAtomic(path, content) {
	const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
	try {
		await writeFile(tmp, content);
		await rename(tmp, path);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

/** Write `content` to `path` only when it doesn't exist yet: false when it does. The file
 * appears whole (temp file hard-linked into place), never half written. */
async function writeExclusive(path, content) {
	const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
	await writeFile(tmp, content);
	try {
		await link(tmp, path);
		return true;
	} catch (error) {
		if (error.code === "EEXIST") return false;
		throw error;
	} finally {
		await unlink(tmp).catch(() => {});
	}
}
