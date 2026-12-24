import { CLAIMED, READY, RESOLVED } from "./core/index.js";

/*
 * What a queue says about itself in words: each ticket's status column, the counts behind the
 * summary line of `shiftwork status` and the TUI's Queue tab, and why nothing is ready when the
 * frontier is empty. Pure: every function reads a frame (`{ tickets, frontier, claims, run }`, the
 * shape `collectDashboardState` gives) and writes nothing.
 */

/** The statuses whose words the status column replaces (tui-polish/07); `ready-for-agent` and `claimed` are derived below instead. */
const NEEDS_INFO = "needs-info";
const STATUS_COLUMNS = {
	[NEEDS_INFO]: { label: "? needs you", tone: "needs" },
	"ready-for-human": { label: "✋ for human", tone: null },
	"needs-triage": { label: "○ triage", tone: null },
	wontfix: { label: "✖ wontfix", tone: null },
	resolved: { label: "✔ done", tone: "done" },
	// A claimed ticket with no visible worker or claim (a frame between the claim dying and the
	// next frontier refresh): the words stay honest, the ref is the unknown part.
	claimed: { label: "▶ working ?", tone: "working" },
};

/**
 * One ticket's readable status column (tui-polish/07), derived from the live workers, the
 * frontier, the blockers and the status — the same words in the Queue, the Resolved tab,
 * the details view and the plain `--once` frame: a live worker or live claim holds it
 * (`▶ working <model>`, `pid N` for another runner), else its place in the order the runner
 * will take it (`● next #N`), else `⧗ waits 01, 03` for a ready ticket with unresolved blockers
 * — only the unresolved ones listed — else the status's own words (`? needs you` for
 * `needs-info`, `✋ for human`, `○ triage`, `✔ done`, `✖ wontfix`; an unknown status reads as
 * untriaged). A ticket of a paused feature (ticket 01's `featurePaused`) reads `⏸ paused` —
 * except one a live worker or claim still holds: the shift finishes and lands, so `▶ working` wins.
 * Returns `{ label, tone, blockers, order, worker, claim }`: the words, their colour tone
 * (`working`/`next`/`waits`/`needs`/`done`, null for the rest), and the pieces they came from.
 * Pure: `(dashboard, ticket) → column`.
 */
export function ticketStatusColumn(dashboard, ticket) {
	const same = (t) => t.feature === ticket.feature && t.number === ticket.number;
	const worker = (dashboard?.run?.workers ?? []).find((w) => w.ticket && same(w.ticket)) ?? null;
	const claim = worker ? null : (dashboard?.claims ?? []).find((c) => c.ticket && same(c.ticket)) ?? null;
	const order = (dashboard?.frontier ?? []).findIndex(same) + 1;
	const blockers = unresolvedBlockers(dashboard, ticket);
	const pieces = { blockers, order: order > 0 ? order : null, worker, claim };
	if (worker || claim) {
		const who = worker ? worker.model ?? "?" : `pid ${claim.pid ?? "?"}`;
		return { ...pieces, label: `▶ working ${who}`, tone: "working" };
	}
	// A paused feature keeps its tickets off the frontier, so no order follows from here.
	if (ticket.featurePaused) return { ...pieces, label: "⏸ paused", tone: null };
	if (order > 0) return { ...pieces, label: `● next #${order}`, tone: "next" };
	if (ticket.status === READY) {
		return { ...pieces, label: `⧗ waits ${blockers.join(", ")}`.trimEnd(), tone: "waits" };
	}
	return { ...pieces, ...(STATUS_COLUMNS[ticket.status] ?? STATUS_COLUMNS["needs-triage"]) };
}

/** The ticket numbers that block `ticket` and are not resolved themselves (a missing blocker counts as unresolved). */
function unresolvedBlockers(dashboard, ticket) {
	const statusOf = new Map((dashboard?.tickets ?? []).map((t) => [`${t.feature}/${t.number}`, t.status]));
	return (ticket.blockedBy ?? []).filter((n) => statusOf.get(`${ticket.feature}/${n}`) !== RESOLVED);
}

/**
 * Whether the runner can resolve this ticket by itself: only with a verify gate. One without
 * `Verify` commands ends its shift `needs-info` for a human to check (`decideNext`), so a queue
 * that shows it as ready says so before the shift is paid for.
 */
export const needsManualCheck = (ticket) => !(ticket?.verify?.length > 0);

/** The words that mark a ready ticket with no verify gate, in the Queue, the details and `status`. */
export const NO_VERIFY_MARK = "no Verify";

/** What to do about a ticket with no verify gate: the same sentence wherever the mark is explained. */
export const NO_VERIFY_HINT = "the shift ends needs-info for a human to check; add a **Verify:** `<command>` line to the ticket to let it resolve by itself";

/** Which count of `queueSummary` a ticket adds to. */
function bucket(dashboard, ticket) {
	if (ticket.status === RESOLVED) return "done";
	const column = ticketStatusColumn(dashboard, ticket);
	if (column.worker || column.claim) return "working";
	if (ticket.status === "wontfix") return "wontfix";
	if (ticket.featurePaused) return "paused";
	if (column.order != null) return "next";
	if (ticket.status === READY || ticket.status === CLAIMED) return "waits";
	if (ticket.status === NEEDS_INFO) return "needsYou";
	if (ticket.status === "ready-for-human") return "human";
	return "triage";
}

/**
 * The queue in numbers: how many tickets there are (`total`) and how many of them are resolved
 * (`done`), held by a live shift (`working`), on the frontier (`next`), ready but blocked
 * (`waits`), waiting for a person's answer (`needsYou`) or work (`human`), not triaged
 * (`triage`), in a paused feature (`paused`) or `wontfix`. Every ticket is counted once.
 * `feature` narrows it to one feature.
 */
export function queueSummary(dashboard, { feature = null } = {}) {
	const counts = { total: 0, done: 0, working: 0, next: 0, waits: 0, needsYou: 0, human: 0, triage: 0, paused: 0, wontfix: 0 };
	for (const ticket of dashboard?.tickets ?? []) {
		if (feature && ticket.feature !== feature) continue;
		counts.total += 1;
		counts[bucket(dashboard, ticket)] += 1;
	}
	return counts;
}

/**
 * The counts as one line, in the words of a feature row: `3/8 done · 2 next · 1 working · 1 waits
 * · 1 needs you`. Zero parts are left out; the done count is always there.
 */
export function formatQueueSummary(counts) {
	const parts = [`${counts.done}/${counts.total} done`];
	const add = (count, words) => {
		if (count) parts.push(`${count} ${words}`);
	};
	add(counts.next, "next");
	add(counts.working, "working");
	add(counts.waits, counts.waits === 1 ? "waits" : "wait");
	add(counts.needsYou, counts.needsYou === 1 ? "needs you" : "need you");
	add(counts.human, "for human");
	add(counts.triage, "triage");
	add(counts.paused, "paused");
	add(counts.wontfix, "wontfix");
	return parts.join(" · ");
}

/** The counts in `status`' own words, the tracker's statuses: `8 tickets · 2 ready · 1 needs-info · 3 resolved`. */
export function formatStatusSummary(counts) {
	const parts = [`${counts.total} ${counts.total === 1 ? "ticket" : "tickets"}`];
	const add = (count, words) => {
		if (count) parts.push(`${count} ${words}`);
	};
	add(counts.next, "ready");
	add(counts.working, "being worked");
	add(counts.waits, "blocked");
	add(counts.needsYou, "needs-info");
	add(counts.human, "ready-for-human");
	add(counts.triage, "needs-triage");
	add(counts.paused, "paused");
	add(counts.wontfix, "wontfix");
	add(counts.done, "resolved");
	return parts.join(" · ");
}

/** The smallest ticket file the runner works, for the hints that say how to write the first one. */
export function firstTicketLines(indent = "") {
	return [
		"# 01: <what to build, in one line>",
		"",
		"**Status:** ready-for-agent",
		"**Verify:** `<a command that passes when the work is done, e.g. npm test>`",
		"",
		"- [ ] <one thing that is true when it is done>",
	].map((line) => (line ? `${indent}${line}` : ""));
}

/** Up to four of `items` as text, then how many more there are. */
function some(items, text) {
	const shown = items.slice(0, 4).map(text).join(", ");
	return items.length > 4 ? `${shown} +${items.length - 4} more` : shown;
}

/**
 * Why the frontier is empty and what would fill it: the lines `run` and `run --dry-run` print
 * under "Nothing to do: the frontier is empty." No tickets at all, tickets that wait for a
 * blocker, tickets that wait for a person and a queue that is simply finished each read
 * differently, with the next step for each. `feature` narrows it to one feature (`--feature`);
 * `tracker` (`"scratch"` or `"openspec"`) decides whether the hints name a ticket's `Status:` line.
 *
 * @param {{ tickets?: object[], frontier?: object[], claims?: object[], run?: object }} dashboard
 * @param {{ feature?: string | null, tracker?: string }} [options]
 * @returns {string[]}
 */
export function emptyFrontierLines(dashboard, { feature = null, tracker = "scratch" } = {}) {
	const all = dashboard?.tickets ?? [];
	const tickets = feature ? all.filter((t) => t.feature === feature) : all;
	const scratch = tracker !== "openspec";
	if (!tickets.length) {
		if (feature && all.length) return [`  No tickets in feature ${feature}: "shiftwork status" lists the features that have some.`];
		if (!scratch) return ["  No tasks yet: an unchecked `- [ ] 1.1 <task>` line in openspec/changes/<change>/tasks.md is a ticket."];
		return [
			"  No tickets yet. Write the first one to .scratch/<feature>/issues/01-<slug>.md:",
			"",
			...firstTicketLines("      "),
			"",
			'  Then "shiftwork run --dry-run" shows the route it would take.',
		];
	}
	const key = (t) => `${t.feature}/${t.number}`;
	const statusOf = new Map(all.map((t) => [key(t), t.status]));
	const groups = { working: [], waits: [], needsYou: [], human: [], triage: [], paused: [] };
	for (const ticket of tickets) groups[bucket(dashboard, ticket)]?.push(ticket);
	const lines = [];
	if (groups.working.length) lines.push(`  ${groups.working.length} being worked now: ${some(groups.working, key)}.`);
	for (const name of [...new Set(groups.paused.map((t) => t.feature))].sort()) {
		lines.push(`  Feature ${name} is paused: "shiftwork feature resume ${name}" puts its tickets back.`);
	}
	if (groups.waits.length) {
		const one = groups.waits.length === 1;
		const blockers = (t) =>
			unresolvedBlockers(dashboard, t)
				.map((n) => `${n} (${statusOf.get(`${t.feature}/${n}`) ?? "no such ticket"})`)
				.join(", ");
		lines.push(`  ${groups.waits.length} ${one ? "waits" : "wait"} for a blocker: ${some(groups.waits, (t) => `${key(t)} ← ${blockers(t) || "?"}`)}. ${one ? "It starts" : "They start"} once the blocker is resolved.`);
	}
	if (groups.needsYou.length) {
		const one = groups.needsYou.length === 1;
		const how = scratch ? ` Reply under ${one ? "its" : "their"} ## Comments, then set **Status:** ready-for-agent.` : "";
		lines.push(`  ${groups.needsYou.length} ${one ? "needs" : "need"} your answer (needs-info): ${some(groups.needsYou, key)}.${how}`);
	}
	if (groups.human.length) lines.push(`  ${groups.human.length} for a human to do (ready-for-human): ${some(groups.human, key)}.`);
	if (groups.triage.length) {
		const one = groups.triage.length === 1;
		const how = scratch ? ` Set **Status:** ready-for-agent when an agent may take ${one ? "it" : "them"}.` : "";
		lines.push(`  ${groups.triage.length} not triaged: ${some(groups.triage, key)}.${how}`);
	}
	if (!lines.length) return [`  ${tickets.length === 1 ? "The one ticket is" : `All ${tickets.length} tickets are`} resolved${tickets.some((t) => t.status === "wontfix") ? " or wontfix" : ""}.`];
	lines.push('  "shiftwork status" lists every ticket.');
	return lines;
}
