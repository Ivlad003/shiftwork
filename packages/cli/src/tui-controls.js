import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CLAIMED, openRunState, READY, RESOLVED } from "./core/index.js";
import { collectDryRunLines } from "./dry-run.js";
import { featurePauseCommand } from "./feature-pause.js";
import { needsManualCheck, queueSummary, ticketStatusColumn } from "./queue-summary.js";
import { termMatch, tokenize } from "./search-index.js";
import { openReader, PASTE, reduceReader, reduceReaderMouse, reloadReader, storedMarks } from "./tui-reader.js";

// The status column's words are queue-summary.js's; they are exported here too, where they began.
export { ticketStatusColumn };

/** The keys the TUI handles: r run (asked twice) · s stop (with handoff) · x remove a STOP file · d dry-run · f feature filter · g dark-factory · p pause · a read and annotate · o the same document in the browser · / search · q quit. */
export const TUI_KEYS = ["r", "s", "x", "d", "f", "g", "p", "a", "o", "/", "q", "\x03"];

/** The seven tabs, switched with `1`–`7` (and `tab`, which cycles): the phase-5 spec's four, Resolved (GitHub #2), GitHub (github-watch) and Files (the repo's markdown files, read and annotated in the TUI's reader). */
export const TABS = ["queue", "agents", "cooldowns", "log", "resolved", "github", "files"];

const ARROWS = { A: "up", B: "down", C: "right", D: "left" };
/** Home and End as `ESC[H` / `ESC[F` (or `ESC O H` / `ESC O F`), and the keys that end in `~`. */
const EDGES = { H: "home", F: "end" };
const TILDE_KEYS = { 1: "home", 4: "end", 5: "pageup", 6: "pagedown", 7: "home", 8: "end" };
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * The rows the Queue tab shows and its cursor moves over (spec stories 1, 2, 4, 7):
 * one `feature` folder row, then its `ticket` rows — a collapsed feature hides its tickets.
 * A `featureFilter` narrows the list to that feature. A feature whose tickets are all
 * resolved leaves the Queue for the Resolved tab (GitHub #2): `resolved: "only"` lists
 * just those features (the Resolved tab's rows), `resolved: null` keeps them (the plain
 * frame of `--once`). A `global`- or `feature`-scoped search (GitHub #3) narrows the list
 * to tickets whose number or title contains the query, keeping their feature rows; a
 * `feature` scope only within the feature the prompt captured. Each feature row also carries
 * its tickets' live workers (`workers: [{ number, model }]`, from `dashboard.run.workers` and
 * from live claims in `dashboard.claims`, so a ticket held by a second runner counts too — such
 * a claim, with no worker entry in the run state, gets `model: null` and its `pid` instead),
 * whether the feature is paused (`paused`, from its tickets' `featurePaused`, feature-pause
 * ticket 01) and counts its tickets (`done`, `next` on the frontier, `needsYou`, `total`). Each ticket row
 * carries its status column (`label` + `tone`, from `ticketStatusColumn`) and its pieces: the
 * unresolved `blockers`, the frontier `order` (`#N`, its place in the order the runner will take
 * it, null off the frontier), the live `worker` and the live `claim` that holds it, and `manual`:
 * a ready ticket with no verify gate, which a shift can only hand to a human.
 * Pure, and shared with rendering.
 */
export function queueRows(dashboard, view, { resolved = "skip" } = {}) {
	const filter = view?.featureFilter ?? null;
	const search = searchFilter(view);
	const collapsed = new Set(view?.collapsed ?? []);
	const tickets = (dashboard?.tickets ?? []).filter((t) => !filter || t.feature === filter);
	const frontier = new Set((dashboard?.frontier ?? []).map((t) => `${t.feature}/${t.number}`));
	const workerOf = new Map(
		(dashboard?.run?.workers ?? [])
			.filter((w) => w.ticket?.feature && w.ticket?.number)
			.map((w) => [`${w.ticket.feature}/${w.ticket.number}`, w]),
	);
	const claimOf = new Map(
		(dashboard?.claims ?? [])
			.filter((c) => c.ticket?.feature && c.ticket?.number)
			.map((c) => [`${c.ticket.feature}/${c.ticket.number}`, c]),
	);
	const rows = [];
	for (const feature of [...new Set(tickets.map((t) => t.feature))].sort()) {
		const own = tickets.filter((t) => t.feature === feature);
		const done = own.length > 0 && own.every((t) => t.status === RESOLVED);
		// The Queue and the Resolved tab split on it; null keeps both.
		if (resolved === "only" ? !done : resolved === "skip" && done) continue;
		if (search?.feature && feature !== search.feature) continue;
		const shown = search ? own.filter(search.matches) : own;
		if (search && !shown.length) continue; // a feature with no matching ticket leaves the list
		// The feature's live workers, collapsed or not (GitHub #2's operator report): a
		// worker entry in the run state wins, else a live claim (another runner) keeps its pid.
		const workers = own
			.flatMap((t) => {
				const key = `${t.feature}/${t.number}`;
				const w = workerOf.get(key);
				if (w) return [{ number: t.number, model: w.model ?? null }];
				const c = claimOf.get(key);
				return c ? [{ number: t.number, model: null, pid: c.pid }] : [];
			});
		rows.push({
			kind: "feature",
			feature,
			collapsed: collapsed.has(feature),
			done: own.filter((t) => t.status === RESOLVED).length,
			next: own.filter((t) => frontier.has(`${t.feature}/${t.number}`)).length,
			needsYou: own.filter((t) => t.status === NEEDS_INFO).length,
			total: own.length,
			paused: own.some((t) => t.featurePaused),
			workers,
		});
		if (collapsed.has(feature)) continue;
		for (const t of shown) {
			const column = ticketStatusColumn(dashboard, t);
			rows.push({
				kind: "ticket",
				feature: t.feature,
				number: t.number,
				title: t.title,
				status: t.status,
				blockedBy: t.blockedBy ?? [],
				blockers: column.blockers,
				frontier: column.order != null,
				order: column.order,
				worker: column.worker,
				claim: column.claim,
				label: column.label,
				tone: column.tone,
				// Ready with no verify gate: the runner cannot resolve it by itself (queue-summary.js).
				manual: (t.status === READY || t.status === CLAIMED) && needsManualCheck(t),
			});
		}
	}
	return rows;
}

const NEEDS_INFO = "needs-info";

/**
 * The rows the Resolved tab shows (GitHub #2): the same shape as the Queue's, but only
 * the features whose tickets are all resolved. Honours `collapsed` and `featureFilter` too.
 */
export function resolvedRows(dashboard, view) {
	return queueRows(dashboard, view, { resolved: "only" });
}

/**
 * The rows the GitHub tab shows (github-watch, ticket 06): one per issue in
 * `.shiftwork/shiftwork-github.json` — `{ number, title, feature, state }` (state from
 * the feature's tickets, derived by `readGithubIssues` in dashboard.js) — one
 * row per watched issue, sorted by issue number. Pure, and shared with rendering.
 */
export function githubRows(dashboard) {
	return [...(dashboard?.github?.issues ?? [])].sort((a, b) => Number(a.number) - Number(b.number));
}

/**
 * The rows the Files tab shows and its cursor moves over. Three shapes, one at a time:
 *
 * - the places a content search found (`view.docSearch.hits`): `{ kind: "hit", path, line, heading, before, match, after, by }`;
 * - under a file-name filter (a `files`-scoped search with a query): the matching files, the
 *   closest first, as `{ kind: "file", path, name: path, depth: 0 }`;
 * - else the tree of `dashboard.files` (the repo's markdown files, as `listMarkdown` orders
 *   them): `{ kind: "dir", path, name, depth, open, count }` rows and, under an open directory,
 *   its `{ kind: "file", path, name, depth }` rows. Directories start closed; `view.openDirs`
 *   lists the open ones.
 *
 * Pure, and shared with rendering.
 */
export function fileRows(dashboard, view) {
	if (view?.docSearch?.hits) return view.docSearch.hits.map((hit) => ({ kind: "hit", ...hit }));
	const files = dashboard?.files ?? [];
	const query = fileNameQuery(view);
	if (query) return matchFiles(files, query).map((path) => ({ kind: "file", path, name: path, depth: 0 }));
	const open = new Set(view?.openDirs ?? []);
	const counts = new Map();
	for (const path of files) {
		const parts = path.split("/");
		for (let depth = 1; depth < parts.length; depth++) {
			const dir = parts.slice(0, depth).join("/");
			counts.set(dir, (counts.get(dir) ?? 0) + 1);
		}
	}
	const rows = [];
	const listed = new Set();
	for (const path of files) {
		const parts = path.split("/");
		let hidden = false;
		for (let depth = 1; depth < parts.length && !hidden; depth++) {
			const dir = parts.slice(0, depth).join("/");
			if (!listed.has(dir)) {
				listed.add(dir);
				rows.push({ kind: "dir", path: dir, name: parts[depth - 1], depth: depth - 1, open: open.has(dir), count: counts.get(dir) });
			}
			hidden = !open.has(dir);
		}
		if (!hidden) rows.push({ kind: "file", path, name: parts.at(-1), depth: parts.length - 1 });
	}
	return rows;
}

/** The query of a kept or open file-name filter (a `files`-scoped search), or "". */
function fileNameQuery(view) {
	return view?.search?.scope === "files" ? String(view.search.query ?? "").trim().toLowerCase() : "";
}

/**
 * The files whose path answers a file-name filter, the closest first: every word of the query
 * must be in the path — as it stands, as a word of the path mistyped (`giude`), or as letters
 * of the file's name in that order (`gdmd` finds `guide.md`). A match in the file's own name
 * ranks above one in its directories.
 */
export function matchFiles(files, query) {
	const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return [...files];
	const scored = [];
	files.forEach((path, order) => {
		const lower = path.toLowerCase();
		const name = lower.slice(lower.lastIndexOf("/") + 1);
		const terms = tokenize(lower);
		let score = 0;
		for (const word of words) {
			const mistyped = (list) => list.some((term) => parts.some((part) => termMatch(part, term)));
			const parts = tokenize(word);
			const best = name.includes(word)
				? 5
				: lower.includes(word)
					? 4
					: mistyped(tokenize(name))
						? 3
						: mistyped(terms)
							? 2
							: inOrder(name, word)
								? 1
								: 0;
			if (!best) return;
			score += best;
		}
		scored.push({ path, score, order });
	});
	return scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.order - b.order).map((entry) => entry.path);
}

/** Whether the letters of `word` stand in `text` in that order, other letters between them or not. */
function inOrder(text, word) {
	let at = 0;
	for (const letter of word) {
		at = text.indexOf(letter, at);
		if (at < 0) return false;
		at += letter.length;
	}
	return true;
}

/** The rows one tab's cursor moves over: the Queue's and the Resolved tab's folders and tickets, the live shifts, the cooldowns, the log lines, the GitHub issues, the markdown files. */
function tabRows(tab, dashboard, view) {
	switch (tab) {
		case "queue":
		case "resolved":
			return folderRows(tab, dashboard, view);
		case "agents":
			return dashboard?.run?.workers ?? [];
		case "cooldowns":
			return dashboard?.cooldowns ?? [];
		case "log":
			return dashboard?.log?.lines ?? [];
		case "github":
			return githubRows(dashboard);
		case "files":
			return fileRows(dashboard, view);
		default:
			return [];
	}
}

/** The view state with every optional field filled in and each tab's cursor clamped to its rows. */
function normalize(state, dashboard) {
	const cursor = { queue: 0, agents: 0, cooldowns: 0, log: 0, resolved: 0, github: 0, files: 0, ...state.cursor };
	for (const tab of TABS) {
		// The files are read only while their tab is open: a frame without them keeps the cursor.
		if (tab === "files" && dashboard?.files == null && !state.docSearch?.hits) continue;
		const rows = tabRows(tab, dashboard, state);
		cursor[tab] = rows.length ? Math.max(0, Math.min(cursor[tab] ?? 0, rows.length - 1)) : 0;
	}
	return {
		...state,
		tab: TABS.includes(state.tab) ? state.tab : "queue",
		cursor,
		collapsed: [...(state.collapsed ?? [])],
		openDirs: [...(state.openDirs ?? [])],
		docSearch: state.docSearch ?? null,
		details: state.details ?? null,
		selectedWorker: state.selectedWorker ?? null,
		confirm: state.confirm ?? null,
		reader: state.reader ?? null,
	};
}

/**
 * Whether the dry-run's plan is on screen (`d` opens it over the tab's body): the list under it
 * is out of sight, so the keys that act on a row do nothing until `esc` closes the plan.
 */
export const planOpen = (view) => Boolean(view?.dryRun?.open);

/** The plan closed, its lines kept: a ticket's details still show its route. */
const closedPlan = (dryRun) => (dryRun ? { ...dryRun, open: false } : null);

/**
 * What `r` would start, said before it starts: the whole queue (or the filtered feature), how
 * many tickets are ready, which goes first and how many wait behind them. The keys come first,
 * so a narrow terminal cuts the detail, never the way out.
 */
export function runQueuePreview(dashboard, filter = null) {
	const frontier = (dashboard?.frontier ?? []).filter((t) => !filter || t.feature === filter);
	const counts = queueSummary(dashboard, { feature: filter });
	const what = filter ? `feature ${filter}` : "the whole queue";
	const first = frontier[0] ? `, ${frontier[0].feature}/${frontier[0].number} first` : "";
	const behind = counts.waits ? `, ${counts.waits} ${counts.waits === 1 ? "waits" : "wait"} behind` : "";
	const ready = frontier.length ? `${frontier.length} ready${first}${behind}` : "nothing is ready now";
	return `press r again to run ${what} (esc cancels): ${ready}`;
}

/**
 * The pure key reducer: (state, key, dashboard) → { state, effects }.
 * State: { tab, cursor: { queue, agents, cooldowns, log, resolved, github, files }, collapsed, openDirs, docSearch,
 * details, selectedWorker, run, features, featureFilter, notice, dryRun, search }. It is never mutated; `dashboard` (the latest
 * frame, shape `collectDashboardState`) bounds the cursors and decides whether `n` may start.
 * While the search prompt is open for typing (`search.editing`, GitHub #3) its keys go to the
 * query: printable keys — `n`, `r`, `s`, `d`, `f`, `p`, `q` and digits included — are text, not commands.
 * Effects are data for the executor: { type: "start-runner" | "stop-runner" | "dry-run", feature,
 * ticket, darkFactory } or { type: "toggle-pause", feature } (feature-pause, ticket 02) or
 * { type: "read", path, line } (open a document in the reader) or { type: "save-annotations", close }
 * (write the reader's annotations to its file) or { type: "annotate", path, line } (the browser
 * page) or { type: "search-docs", query } (the Files tab) or { type: "clear-stop" } or { type: "quit" }.
 * While a document is open in the reader (`reader`, tui-reader.js) every key is the reader's:
 * `reduceReader` says what each does, and `esc` there comes back to the list.
 * `r` works the whole queue (or the filtered feature),
 * so it asks first: the first `r` says what it would run (`runQueuePreview`) and sets `confirm`,
 * `r` again starts the runner, and any other key drops the question (`esc` only cancels it).
 * A second `r` while a runner is live is refused with a notice
 * (spec story 28); `n` is refused the same way, and when the selected row is not a ready
 * frontier ticket — or belongs to a paused feature (`feature <f> is paused (p resumes it)`).
 * While a STOP file is in the repo root (`dashboard.stopFile`) `r`, `n` and `g` are refused with
 * what to do about it; `x` removes the file, unless a runner is still stopping on it.
 * `d` plans the queue and opens the plan over the tab's body (`dryRun.open`): `↑↓` scroll it,
 * `esc` closes it, and the keys that act on a row of the hidden list do nothing meanwhile.
 * While a ticket's details are open on the Queue or the Resolved tab the list is not on screen:
 * `n` and `p` act on that ticket (its feature), and the cursor keys, the fold keys and the wheel do nothing.
 * `p` toggles pause on the feature under the Queue or Resolved cursor — the folder's or the
 * ticket's — even while a runner is live: a live shift finishes and lands, the runner just
 * takes no further ticket of the feature. `g` toggles dark-factory: it starts `run --dark-factory` detached when no
 * runner is live (github-watch, ticket 06) and writes STOP when one is. An unrecognized key
 * leaves the state untouched.
 */
export function reduceKey(state, key, dashboard = {}) {
	if (state.reader) {
		const norm = normalize(state, dashboard);
		const next = reduceReader(norm.reader, key);
		return { state: { ...norm, reader: next.reader, notice: next.notice ?? null }, effects: next.effects };
	}
	const editing = editSearchKey(state, key, dashboard);
	if (editing) return editing;
	// The question `r` asked is answered by the next key: `r` again starts, anything else drops it.
	const asked = state.confirm ?? null;
	if (asked) {
		// Another key is a "no": the question leaves the screen with it, and the key does its own work.
		state = { ...state, confirm: null, notice: key === "r" ? state.notice : null };
		if (key === "esc") return { state: { ...normalize(state, dashboard), notice: "not started" }, effects: [] };
	}
	// The plan covers the list: the keys that act on a row of it wait until the plan is closed.
	if (planOpen(state) && PLAN_BLOCKED_KEYS.has(key)) return { state: { ...normalize(state, dashboard), notice: "esc closes the plan first" }, effects: [] };
	switch (key) {
		case "r": {
			if (state.run?.live) {
				return { state: { ...normalize(state, dashboard), notice: `a runner is already working (pid ${state.run.pid})` }, effects: [] };
			}
			if (dashboard?.stopFile) return { state: { ...normalize(state, dashboard), notice: STOP_FILE_REFUSAL }, effects: [] };
			const feature = state.featureFilter ?? null;
			// The whole queue is more than the ticket under the cursor: said once, then started.
			if (asked?.type !== "run-queue" || asked.feature !== feature) {
				return { state: { ...normalize(state, dashboard), confirm: { type: "run-queue", feature }, notice: runQueuePreview(dashboard, feature) }, effects: [] };
			}
			return {
				state: { ...normalize(state, dashboard), notice: "starting the runner…" },
				effects: [{ type: "start-runner", feature }],
			};
		}
		case "s":
			// Whether a runner is live is read when the effect runs (`stopLiveRunner`): with none,
			// nothing is written, as `shiftwork stop` writes nothing — a STOP left behind blocks the next run.
			return { state: { ...normalize(state, dashboard), notice: "stopping…" }, effects: [{ type: "stop-runner" }] };
		case "x": {
			const norm = normalize(state, dashboard);
			if (!dashboard?.stopFile) return { state: { ...norm, notice: "no STOP file to remove" }, effects: [] };
			if (state.run?.live) return { state: { ...norm, notice: `runner pid ${state.run.pid} is still stopping: STOP stays until it has stopped` }, effects: [] };
			return { state: { ...norm, notice: "removing the STOP file…" }, effects: [{ type: "clear-stop" }] };
		}
		case "d":
			return {
				state: { ...normalize(state, dashboard), notice: null, dryRun: { pending: true, open: true, at: 0 } },
				effects: [{ type: "dry-run", feature: state.featureFilter ?? null }],
			};
		case "f": {
			const order = [null, ...(state.features ?? [])];
			const next = order[(order.indexOf(state.featureFilter ?? null) + 1) % order.length];
			const norm = { ...normalize(state, dashboard), featureFilter: next, notice: next ? `filter: ${next}` : "filter: all features" };
			// An open plan is the filter's: another filter plans again.
			if (planOpen(state)) return { state: { ...norm, dryRun: { pending: true, open: true, at: 0 } }, effects: [{ type: "dry-run", feature: next }] };
			return { state: norm, effects: [] };
		}
		case "g": {
			// The dark-factory toggle: start `run --dark-factory` detached when idle, STOP when live.
			if (state.run?.live) return { state: { ...normalize(state, dashboard), notice: "stopping…" }, effects: [{ type: "stop-runner" }] };
			if (dashboard?.stopFile) return { state: { ...normalize(state, dashboard), notice: STOP_FILE_REFUSAL }, effects: [] };
			return {
					state: { ...normalize(state, dashboard), notice: "starting dark-factory…" },
					effects: [{ type: "start-runner", feature: null, darkFactory: true }],
			};
		}
		case "q":
		case "\x03":
			return { state: normalize(state, dashboard), effects: [{ type: "quit" }] };
		case "1":
		case "2":
		case "3":
		case "4":
		case "5":
		case "6":
		case "7":
			return { state: { ...normalize(state, dashboard), tab: TABS[Number(key) - 1], dryRun: closedPlan(state.dryRun) }, effects: [] };
		case "tab": {
			const current = TABS.includes(state.tab) ? state.tab : "queue";
			return { state: { ...normalize(state, dashboard), tab: TABS[(TABS.indexOf(current) + 1) % TABS.length], dryRun: closedPlan(state.dryRun) }, effects: [] };
		}
		case "up":
		case "k":
			return moveCursor(state, dashboard, -1);
		case "down":
		case "j":
			return moveCursor(state, dashboard, 1);
		case "left":
			return collapse(state, dashboard, true);
		case "right":
			return collapse(state, dashboard, false);
		case "/":
			return openSearch(state, dashboard);
		case "enter": {
			// While a kept ticket-scoped search is open, enter scrolls to its next match.
			if (keptTicketSearch(state)) {
				const norm = normalize(state, dashboard);
				return { state: { ...norm, search: { ...norm.search, match: (norm.search.match ?? 0) + 1 } }, effects: [] };
			}
			return enterKey(state, dashboard);
		}
		case "esc": {
			// esc closes the plan first (it covers the rest), then leaves a kept search (and what a
			// content search found), then closes the details.
			const norm = normalize(state, dashboard);
			if (planOpen(norm)) return { state: { ...norm, dryRun: closedPlan(norm.dryRun) }, effects: [] };
			if (norm.search || norm.docSearch) return { state: normalize({ ...norm, search: null, docSearch: null }, dashboard), effects: [] };
			if (!norm.details) return { state: norm, effects: [] };
			return { state: { ...norm, details: null }, effects: [] };
		}
		case "backspace": {
			const norm = normalize(state, dashboard);
			if (planOpen(norm)) return { state: { ...norm, dryRun: closedPlan(norm.dryRun) }, effects: [] };
			if (!norm.details) return { state: norm, effects: [] };
			return { state: { ...norm, details: null }, effects: [] };
		}
		case "p":
			return pauseKey(state, dashboard);
		case "a":
			return annotateKey(state, dashboard, "read");
		case "o":
			return annotateKey(state, dashboard, "annotate");
		case "n":
			return startSelected(state, dashboard);
		default:
			return { state, effects: [] };
	}
}

/**
 * The pure mouse-action reducer (GitHub #5): (state, action, dashboard) → { state, effects },
 * the same shape as `reduceKey`. Actions, as built by `mouseAction` from a TuiMouseEvent and
 * the layout's hit map: `{ type: "click", tab }` switches tabs; `{ type: "click", row }` moves
 * the current tab's cursor to that row of its rows, and a click on the row already under the
 * cursor acts as `enter`; `{ type: "wheel", delta }` moves the cursor by `delta` rows (negative
 * scrolls up), clamped. An action the view can't take — a row off the list, an unknown tab —
 * leaves the state untouched. While the reader is open a click on one of its rows and the wheel
 * move its cursor (`reduceReaderMouse`). Pure: no I/O, testable without a terminal.
 */
export function reduceMouse(state, action, dashboard = {}) {
	if (state.reader) {
		// The reader covers the tab: the wheel and a click move its cursor, the tab labels wait for esc.
		const norm = normalize(state, dashboard);
		if (action?.type === "click" && TABS.includes(action.tab)) return { state: { ...norm, notice: `esc closes ${norm.reader.path} first` }, effects: [] };
		return { state: { ...norm, reader: reduceReaderMouse(norm.reader, action) }, effects: [] };
	}
	switch (action?.type) {
		case "click": {
			if (TABS.includes(action.tab) && (action.tab !== state.tab || planOpen(state))) {
				return { state: { ...normalize(state, dashboard), tab: action.tab, dryRun: closedPlan(state.dryRun) }, effects: [] };
			}
			if (Number.isInteger(action.row)) {
				const norm = normalize(state, dashboard);
				const rows = tabRows(norm.tab, dashboard, norm);
				if (action.row < 0 || action.row >= rows.length) return { state: norm, effects: [] };
				if (norm.cursor[norm.tab] === action.row) return enterKey(norm, dashboard); // a second click opens it, like enter
				return { state: { ...norm, cursor: { ...norm.cursor, [norm.tab]: action.row } }, effects: [] };
			}
			return { state, effects: [] };
		}
		case "wheel": {
			const norm = normalize(state, dashboard);
			if (planOpen(norm)) return { state: scrollPlan(norm, Number(action.delta) || 0), effects: [] };
			if (detailsCoverList(norm)) return { state: norm, effects: [] }; // the list is not on screen
			const rows = tabRows(norm.tab, dashboard, norm);
			if (!rows.length) return { state: norm, effects: [] };
			const delta = Number(action.delta) || 0;
			const next = Math.max(0, Math.min(norm.cursor[norm.tab] + delta, rows.length - 1));
			return { state: { ...norm, cursor: { ...norm.cursor, [norm.tab]: next } }, effects: [] };
		}
		default:
			return { state, effects: [] };
	}
}

/**
 * Map one normalized TuiMouseEvent (pi-tui's shape: type click/wheel, zero-based `x`/`y`,
 * `wheelDelta`) to a reducer mouse action, through the layout's hit map (`dashboardLayout`'s
 * `rows` and `tabs`): a click on line 0 within a tab label's span switches tabs, a click on
 * a list row's line moves the cursor there, the wheel moves it. null when the event hits
 * nothing the view reacts to — another event type, a click off every label and row, or no
 * layout yet.
 */
export function mouseAction(event, layout) {
	if (!event || !layout) return null;
	if (event.type === "wheel") {
		const delta = Number(event.wheelDelta) || 0;
		return delta ? { type: "wheel", delta } : null;
	}
	if (event.type !== "click") return null;
	if (event.y === 0) {
		const span = (layout.tabs ?? []).find((t) => event.x >= t.x0 && event.x < t.x1);
		return span ? { type: "click", tab: span.tab } : null;
	}
	const row = (layout.rows ?? []).find((r) => r.y === event.y);
	return row ? { type: "click", row: row.index } : null;
}

/**
 * Whether open details cover the tab's list: on the Queue and the Resolved tab the body is then
 * the details, not the rows. The cursor is out of sight there, so the keys that move it or fold
 * its feature do nothing, and the keys that act on "this" ticket (`n`, `p`) act on the one shown.
 */
function detailsCoverList(view) {
	return Boolean(view.details) && (view.tab === "queue" || view.tab === "resolved");
}

/**
 * The row `n` and `p` act on: the ticket whose details are open — what the operator is looking
 * at — else the row under the tab's cursor. Under open details the cursor row is not on screen,
 * and a refresh can put another ticket under it. Undefined when there is no such row (an empty
 * list, or details of a ticket that has left the tracker).
 */
function actedRow(norm, dashboard) {
	if (!detailsCoverList(norm)) return folderRows(norm.tab, dashboard, norm)[norm.cursor[norm.tab]];
	const at = norm.details.lastIndexOf("/");
	const [feature, number] = [norm.details.slice(0, at), norm.details.slice(at + 1)];
	const ticket = (dashboard?.tickets ?? []).find((t) => t.feature === feature && t.number === number);
	return ticket ? { kind: "ticket", feature, number, status: ticket.status, blockedBy: ticket.blockedBy ?? [] } : undefined;
}

/** The keys that act on a row of the tab's list, which an open plan covers. */
const PLAN_BLOCKED_KEYS = new Set(["n", "p", "a", "o", "enter", "left", "right", "/"]);

/** The open plan scrolled by `step` of its lines, kept inside them. */
function scrollPlan(view, step) {
	const last = Math.max(0, (view.dryRun.lines?.length ?? 1) - 1);
	return { ...view, dryRun: { ...view.dryRun, at: Math.max(0, Math.min((view.dryRun.at ?? 0) + step, last)) } };
}

/** Move the current tab's cursor one row, clamped at both ends of its rows; an open plan scrolls instead. */
function moveCursor(state, dashboard, step) {
	const norm = normalize(state, dashboard);
	if (planOpen(norm)) return { state: scrollPlan(norm, step), effects: [] };
	if (detailsCoverList(norm)) return { state: norm, effects: [] };
	const rows = tabRows(norm.tab, dashboard, norm);
	if (!rows.length) return { state: norm, effects: [] };
	const next = Math.max(0, Math.min(norm.cursor[norm.tab] + step, rows.length - 1));
	return { state: { ...norm, cursor: { ...norm.cursor, [norm.tab]: next } }, effects: [] };
}

/** The rows of the tab whose rows are feature folders with tickets: the Queue's and the Resolved tab's. */
function folderRows(tab, dashboard, view) {
	return tab === "resolved" ? resolvedRows(dashboard, view) : queueRows(dashboard, view);
}

/**
 * Collapse (or expand) the feature under the Queue or Resolved cursor, or the directory under
 * the Files cursor; the other tabs have no folders.
 */
function collapse(state, dashboard, fold) {
	const norm = normalize(state, dashboard);
	if (norm.tab === "files") return foldDir(norm, dashboard, fold);
	if ((norm.tab !== "queue" && norm.tab !== "resolved") || detailsCoverList(norm)) return { state: norm, effects: [] };
	const row = folderRows(norm.tab, dashboard, norm)[norm.cursor[norm.tab]];
	if (!row) return { state: norm, effects: [] };
	const collapsed = new Set(norm.collapsed);
	if (fold) collapsed.add(row.feature);
	else collapsed.delete(row.feature);
	return { state: normalize({ ...norm, collapsed: [...collapsed] }, dashboard), effects: [] };
}

/**
 * `←` / `→` on the Files tab: close or open the directory under the cursor. `←` on a file, or
 * on a directory already closed, closes the directory it is in and puts the cursor on it.
 * `fold: null` toggles (enter on a directory). A filtered list and a search's places have no
 * directories.
 */
function foldDir(norm, dashboard, fold) {
	const rows = fileRows(dashboard, norm);
	const row = rows[norm.cursor.files];
	if (!row || row.kind === "hit" || fileNameQuery(norm)) return { state: norm, effects: [] };
	const open = new Set(norm.openDirs);
	let target = row.kind === "dir" ? row.path : null;
	if (fold === null) fold = row.kind === "dir" && row.open;
	if (fold && !(row.kind === "dir" && row.open)) target = row.path.includes("/") ? row.path.slice(0, row.path.lastIndexOf("/")) : null;
	if (!target) return { state: norm, effects: [] };
	if (fold) open.delete(target);
	else open.add(target);
	const next = { ...norm, openDirs: [...open] };
	const at = fileRows(dashboard, next).findIndex((r) => r.kind === "dir" && r.path === target);
	return { state: normalize({ ...next, cursor: { ...next.cursor, files: at < 0 ? next.cursor.files : at } }, dashboard), effects: [] };
}

/**
 * Enter on the Files tab (and `a`, and `o` for the browser): a directory opens or closes; a file
 * opens in the reader (`effect` "read") or in the annotate page ("annotate"); a place a search
 * found opens its file at that line. Emits { type: effect, path, line }.
 */
function openFileRow(norm, dashboard, effect = "read") {
	const row = fileRows(dashboard, norm)[norm.cursor.files];
	if (!row) return { state: { ...norm, notice: "annotate: no file under the cursor" }, effects: [] };
	if (row.kind === "dir") return foldDir(norm, dashboard, null);
	const line = row.kind === "hit" ? row.line : undefined;
	return { state: { ...norm, notice: `opening ${row.path}${line ? `:${line}` : ""}${inBrowser(effect)}…` }, effects: [{ type: effect, path: row.path, line }] };
}

/** What an opening notice adds when the document goes to the browser page, not to the reader. */
const inBrowser = (effect) => (effect === "annotate" ? " in the browser" : "");

/** Enter: open the selected ticket's details (Queue, Resolved), select a worker's log (Agents), jump to the issue's feature (GitHub), or open the file in the reader (Files). */
function enterKey(state, dashboard) {
	const norm = normalize(state, dashboard);
	if (norm.tab === "files") return openFileRow(norm, dashboard);
	if (norm.tab === "queue" || norm.tab === "resolved") {
		// Details already open stay on their ticket: the row under the hidden cursor may be another.
		if (norm.details) return { state: norm, effects: [] };
		const row = folderRows(norm.tab, dashboard, norm)[norm.cursor[norm.tab]];
		if (row?.kind !== "ticket") return { state: norm, effects: [] };
		return { state: { ...norm, details: `${row.feature}/${row.number}` }, effects: [] };
	}
	if (norm.tab === "agents") {
		const worker = (dashboard?.run?.workers ?? [])[norm.cursor.agents];
		if (!worker) return { state: norm, effects: [] };
		const selectedWorker = worker.ticket?.feature && worker.ticket?.number ? `${worker.ticket.feature}/${worker.ticket.number}` : null;
		return { state: { ...norm, tab: "log", selectedWorker }, effects: [] };
	}
	if (norm.tab === "github") {
		const row = githubRows(dashboard)[norm.cursor.github];
		if (!row?.feature) return { state: norm, effects: [] };
		// Open the issue's feature in the Queue tab, the cursor on its folder row — clearing a
		// feature filter that would hide it. A fully resolved feature lives on the Resolved tab.
		const findFolder = (rows) => rows.findIndex((r) => r.kind === "feature" && r.feature === row.feature);
		let view = norm;
		let tab = "queue";
		let at = findFolder(queueRows(dashboard, view));
		if (at < 0 && norm.featureFilter) {
			view = { ...norm, featureFilter: null };
			at = findFolder(queueRows(dashboard, view));
		}
		if (at < 0) {
			tab = "resolved";
			at = findFolder(resolvedRows(dashboard, view));
		}
		return { state: { ...view, tab, cursor: { ...view.cursor, [tab]: at < 0 ? view.cursor[tab] : at } }, effects: [] };
	}
	return { state: norm, effects: [] };
}

/**
 * The active list search (GitHub #3): while a `global`- or `feature`-scoped query is set,
 * the list keeps only tickets whose number or title contains it (case-insensitive); a
 * `feature` scope only within the feature the prompt captured. A `ticket` scope (searching
 * inside open details) and an empty query do not filter the list. null otherwise.
 */
function searchFilter(view) {
	const search = view?.search ?? null;
	if (!search || (search.scope !== "global" && search.scope !== "feature")) return null;
	const query = String(search.query ?? "").trim().toLowerCase();
	if (!query) return null;
	return {
		matches: (t) => `${t.number} ${t.title ?? ""}`.toLowerCase().includes(query),
		feature: search.scope === "feature" ? search.feature ?? null : null,
	};
}

/**
 * `/` opens the search prompt (GitHub #3): inside open details with scope `ticket`; on
 * the Queue or Resolved tab with scope `global`, capturing the feature under the cursor
 * for the `feature` scope `tab` toggles to; on the Files tab with scope `files` (a filter on
 * the files' names, as it is typed), which `tab` toggles to `content` (the ranked search of
 * the files' text, run on `enter`); anywhere else it does nothing. A query already kept
 * reopens with itself.
 */
function openSearch(state, dashboard) {
	const norm = normalize(state, dashboard);
	const kept = norm.search?.scope;
	const scope = norm.tab === "files"
		? kept === "content" ? "content" : "files"
		: norm.details
			? "ticket"
			: norm.tab === "queue" || norm.tab === "resolved"
					? kept === "global" || kept === "feature" ? kept : "global"
					: null;
	if (!scope) return { state, effects: [] };
	return {
		state: {
			...norm,
			search: {
				query: norm.search?.query ?? "",
				scope,
				feature: featureUnderCursor(norm, dashboard),
				editing: true,
				match: norm.search?.match ?? 0,
			},
		},
		effects: [],
	};
}

/** The feature of the row under the Queue or Resolved cursor (the folder's or the ticket's), captured when the search prompt opens. */
function featureUnderCursor(state, dashboard) {
	if (state.tab !== "queue" && state.tab !== "resolved") return null;
	const row = folderRows(state.tab, dashboard, state)[state.cursor[state.tab]];
	return row?.feature ?? null;
}

/**
 * A kept (not editing) ticket-scoped search with a query: `enter` scrolls to its next match and
 * `esc` clears the search — the keys the footer shows in its place (tui-polish/09). Exported for
 * the footer, which swaps out the tab's keys while such a search is kept open.
 */
export function keptTicketSearch(state) {
	const search = state.search;
	return Boolean(search && !search.editing && search.scope === "ticket" && String(search.query ?? "").trim());
}

/**
 * The search prompt's keys while it is open for typing (`search.editing`, GitHub #3):
 * printable keys append to the query — `n`, `r`, `s`, `d`, `f`, `p`, `q` and digits are text,
 * not commands — and so does a pasted text; `backspace` deletes the last character, `tab` toggles the scope between
 * `global` and `feature` (the feature captured when the prompt opened; on the Files tab between
 * `files` and `content`), `enter` stops editing and keeps the filter — in the `content` scope it
 * runs the search: { type: "search-docs", query } — `esc` clears the query and closes the prompt. Anything
 * else — arrows, Ctrl-C — falls through to the usual keys. null when the prompt is closed
 * or the key is not the prompt's.
 */
function editSearchKey(state, key, dashboard) {
	const search = state.search;
	if (!search?.editing) return null;
	// A file-name filter lists other files with every letter: the cursor goes back to the first.
	const retyped = (query) => ({
		...state,
		search: { ...search, query },
		cursor: search.scope === "files" ? { ...state.cursor, files: 0 } : state.cursor,
	});
	// A pasted text is the query's, on one line.
	if (key.startsWith(PASTE)) return { state: normalize(retyped((search.query ?? "") + key.slice(PASTE.length).replace(/\s+/g, " ")), dashboard), effects: [] };
	if ([...key].length === 1) {
		const code = key.codePointAt(0);
		if (code >= 0x20 && code !== 0x7f) {
			return { state: normalize(retyped((search.query ?? "") + key), dashboard), effects: [] };
		}
	}
	switch (key) {
		case "backspace":
			return { state: normalize(retyped((search.query ?? "").slice(0, -1)), dashboard), effects: [] };
		case "tab": {
			if (search.scope === "ticket") return null; // the details search has one scope
			const other = { feature: "global", global: "feature", files: "content", content: "files" }[search.scope];
			// Back on the names, the places a content search found give way to the files.
			return { state: normalize({ ...state, search: { ...search, scope: other }, docSearch: other === "files" ? null : state.docSearch }, dashboard), effects: [] };
		}
		case "enter": {
			const kept = { ...state, search: { ...search, editing: false } };
			const query = String(search.query ?? "").trim();
			if (search.scope !== "content" || !query) return { state: normalize(kept, dashboard), effects: [] };
			// The content search reads files (and may ask an embedding model): an effect, run on enter.
			return {
				state: normalize({ ...kept, docSearch: { query, pending: true }, notice: null }, dashboard),
				effects: [{ type: "search-docs", query }],
			};
		}
		case "esc":
			return { state: normalize({ ...state, search: null, docSearch: null }, dashboard), effects: [] };
		default:
			return null;
	}
}

/**
 * `p`: toggle pause on the feature under the Queue or Resolved cursor — the folder row's or
 * the ticket row's (feature-pause, ticket 02). Emits { type: "toggle-pause", feature }; the
 * executor runs ticket 01's `feature pause|resume` and sets the ⏸/▶ notice. Works while a
 * runner is live: a live shift finishes and lands, the runner takes no further ticket of it.
 * The other tabs have no feature rows; an empty queue has no row under the cursor.
 */
function pauseKey(state, dashboard) {
	const norm = normalize(state, dashboard);
	if (norm.tab !== "queue" && norm.tab !== "resolved") return { state: norm, effects: [] };
	const row = actedRow(norm, dashboard);
	if (!row?.feature) return { state: norm, effects: [] };
	return { state: norm, effects: [{ type: "toggle-pause", feature: row.feature }] };
}

/**
 * `a` and `o`: open the document under the Queue or Resolved cursor — a ticket row's ticket
 * file, a feature row's `spec.md` (with the OpenSpec tracker, `dashboard.tracker`: the change's
 * `tasks.md` and `proposal.md`, the files a person writes, not the runner's own `.shiftwork.md`);
 * on the Files tab, the file under the cursor (a search's place: at its line). `a` opens it in
 * the reader, here in the terminal (`effect` "read": the executor reads the file and the reader
 * takes the tab's place); `o` in the annotate page ("annotate": the executor starts the page's
 * server once per TUI and opens the browser on the file). Emits { type: effect, path, line }.
 * The other tabs have no document under the cursor.
 */
function annotateKey(state, dashboard, effect) {
	const norm = normalize(state, dashboard);
	if (norm.tab === "files") {
		const row = fileRows(dashboard, norm)[norm.cursor.files];
		if (row?.kind === "dir") return { state: { ...norm, notice: `annotate: ${row.path}/ is a directory (enter opens it)` }, effects: [] };
		return openFileRow(norm, dashboard, effect);
	}
	if (norm.tab !== "queue" && norm.tab !== "resolved") {
		return { state: { ...norm, notice: "annotate: pick a ticket or a feature on the Queue or Resolved tab, or a file on the Files tab" }, effects: [] };
	}
	const row = actedRow(norm, dashboard);
	if (!row?.feature) return { state: { ...norm, notice: "annotate: nothing under the cursor" }, effects: [] };
	const openspec = dashboard?.tracker === "openspec";
	if (row.kind !== "ticket") {
		const path = openspec ? join("openspec", "changes", row.feature, "proposal.md") : join(".scratch", row.feature, "spec.md");
		return { state: { ...norm, notice: `opening ${row.feature}'s ${openspec ? "proposal" : "spec"}${inBrowser(effect)}…` }, effects: [{ type: effect, path }] };
	}
	const ticket = (dashboard?.tickets ?? []).find((t) => t.feature === row.feature && t.number === row.number);
	if (!ticket?.path) return { state: { ...norm, notice: `annotate: ${row.feature}/${row.number} has no file` }, effects: [] };
	// An OpenSpec task's `path` is the runner's state file; the task itself is a line of the change's tasks.md.
	const path = openspec ? join(dirname(ticket.path), "tasks.md") : ticket.path;
	return { state: { ...norm, notice: `opening ${row.feature}/${row.number}${inBrowser(effect)}…` }, effects: [{ type: effect, path }] };
}

/**
 * `n`: start the selected Queue ticket, refused with a notice unless it is a ready frontier
 * ticket and no runner is live. A ticket of a paused feature is refused with the pause's own
 * words (`feature <f> is paused (p resumes it)`). On the Resolved tab every ticket is resolved,
 * so the notice says it is not on the frontier: status resolved.
 */
function startSelected(state, dashboard) {
	const norm = normalize(state, dashboard);
	const run = state.run ?? dashboard?.run;
	if (run?.live) {
		return { state: { ...norm, notice: `a runner is already working (pid ${run.pid})` }, effects: [] };
	}
	if (dashboard?.stopFile) return { state: { ...norm, notice: STOP_FILE_REFUSAL }, effects: [] };
	const rows = folderRows(norm.tab, dashboard, norm);
	const row = norm.tab === "queue" || norm.tab === "resolved" ? actedRow(norm, dashboard) : rows[norm.cursor.queue];
	if (row?.kind !== "ticket") {
		if (detailsCoverList(norm)) return { state: { ...norm, notice: `${norm.details} is no longer in the tracker` }, effects: [] };
		const where = row ? `the feature ${row.feature}` : "an empty queue";
		return { state: { ...norm, notice: `no ticket selected: the cursor is on ${where}` }, effects: [] };
	}
	const spec = `${row.feature}/${row.number}`;
	if (isFeaturePaused(dashboard, row.feature)) {
		return { state: { ...norm, notice: `feature ${row.feature} is paused (p resumes it)` }, effects: [] };
	}
	const onFrontier = (dashboard?.frontier ?? []).some((t) => t.feature === row.feature && t.number === row.number);
	if (!onFrontier) {
		return { state: { ...norm, notice: `${spec} is not on the frontier: ${refusalReason(dashboard, row)}` }, effects: [] };
	}
	return {
		state: { ...norm, notice: `starting ${spec}…` },
		effects: [{ type: "start-runner", feature: null, ticket: spec }],
	};
}

/**
 * The ticket `n` would start now, as `feature/number`, for the footer to name: the Queue's cursor
 * ticket (or the one whose details are open) when it is on the frontier, its feature is not
 * paused, no runner is live and no STOP file or open plan is in the way. Null when `n` would be
 * refused — `startSelected` then says why.
 */
export function runTarget(dashboard, view) {
	const norm = normalize(view ?? {}, dashboard);
	if (norm.tab !== "queue" || planOpen(norm) || dashboard?.stopFile || (view?.run ?? dashboard?.run)?.live) return null;
	const row = actedRow(norm, dashboard);
	if (row?.kind !== "ticket" || isFeaturePaused(dashboard, row.feature)) return null;
	const onFrontier = (dashboard?.frontier ?? []).some((t) => t.feature === row.feature && t.number === row.number);
	return onFrontier ? `${row.feature}/${row.number}` : null;
}

/** Whether the feature is paused in this frame (ticket 01's `featurePaused` flag on its tickets). */
function isFeaturePaused(dashboard, feature) {
	return (dashboard?.tickets ?? []).some((t) => t.feature === feature && t.featurePaused);
}

/** Why a ticket is not on the frontier, in `run --ticket`'s words: claimed, blocked, or its status. */
function refusalReason(dashboard, row) {
	const claim = (dashboard?.claims ?? []).find((c) => c.ticket?.feature === row.feature && c.ticket?.number === row.number);
	if (claim) return `claimed by pid ${claim.pid}`;
	const tickets = dashboard?.tickets ?? [];
	const blockers = (row.blockedBy ?? []).filter((n) => tickets.find((t) => t.feature === row.feature && t.number === n)?.status !== RESOLVED);
	if (blockers.length) return `blocked by ${blockers.join(", ")}`;
	return `status ${row.status}`;
}

/**
 * Decode raw terminal input into key names: the arrow escape sequences, `pageup`, `pagedown`,
 * `home` and `end`, `enter`, `esc`, `tab`, `backspace`, Ctrl-C (as `"\x03"`, like today) and
 * printable characters — several keys may arrive in one chunk. A bracketed paste (pi-tui turns
 * the mode on and hands a paste over whole) is one key, `paste:<its text>`: a prompt that takes
 * text adds it, and nowhere do its letters and line breaks run as commands. Kitty keyboard-protocol CSI-u sequences (`ESC[<code>[;<mods>[:<event>]]u`,
 * which the terminal sends because pi-tui enables the protocol) decode to the same names:
 * `ESC[27u` is `esc`, `ESC[99;5u` is Ctrl-C; release events (`:3`) are dropped, repeats keep
 * the key — an arrow's too (`ESC[1;1:2B`), so a held arrow keeps moving. Unknown escape
 * sequences are consumed, not decoded into garbage.
 */
export function decodeKeys(data) {
	const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data ?? "");
	const keys = [];
	for (let i = 0; i < text.length; ) {
		const ch = text[i];
		if (ch === "\x1b") {
			const seq = text[i + 1];
			if ((seq === "[" || seq === "O") && ARROWS[text[i + 2]]) {
				keys.push(ARROWS[text[i + 2]]);
				i += 3;
				continue;
			}
			if (text.startsWith(PASTE_START, i)) {
				// A paste is one key, its text whole: its line breaks and letters are never keys.
				const from = i + PASTE_START.length;
				const end = text.indexOf(PASTE_END, from);
				const pasted = text.slice(from, end < 0 ? text.length : end);
				if (pasted) keys.push(`${PASTE}${pasted}`);
				i = end < 0 ? text.length : end + PASTE_END.length;
				continue;
			}
			if ((seq === "[" || seq === "O") && EDGES[text[i + 2]]) {
				keys.push(EDGES[text[i + 2]]);
				i += 3;
				continue;
			}
			if (seq === "[") {
				// Another CSI sequence (page keys, F keys, kitty CSI-u…): consume it through
				// its final byte; a CSI-u one and a key that moves the cursor decode to their keys.
				const rest = text.slice(i + 2);
				const end = rest.search(/[A-Za-z~]/);
				if (end < 0) {
					i = text.length;
					continue;
				}
				const key = rest[end] === "u" ? decodeCsiU(rest.slice(0, end)) : decodeFunctional(rest.slice(0, end), rest[end]);
				if (key !== null) keys.push(key);
				i += end + 3;
				continue;
			}
			keys.push("esc");
			i += 1;
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			keys.push("enter");
			i += 1;
			continue;
		}
		if (ch === "\t") {
			keys.push("tab");
			i += 1;
			continue;
		}
		if (ch === "\x7f" || ch === "\x08") {
			keys.push("backspace");
			i += 1;
			continue;
		}
		if (ch === "\x03") {
			keys.push("\x03");
			i += 1;
			continue;
		}
		const code = text.codePointAt(i);
		if (code >= 0x20 && code !== 0x7f) {
			keys.push(String.fromCodePoint(code));
			i += code > 0xffff ? 2 : 1;
			continue;
		}
		i += 1; // any other control byte is not a key
	}
	return keys;
}

/**
 * A key that moves the cursor, spelled with parameters: a page key or an end (`<n>~`), or — as a
 * terminal on the kitty protocol sends an arrow held down — `1;<mods>:<event>` before the arrow's
 * letter. A repeat is the key again, so a held arrow keeps scrolling; a release is no key; with
 * Ctrl, Alt or Cmd it is another key, and no key here.
 */
function decodeFunctional(params, final) {
	const [keyPart = "", modPart = ""] = params.split(";");
	const [mods = "", event = "1"] = modPart.split(":");
	if (event === "3") return null;
	if (((Number(mods) || 1) - 1) & (2 | 4 | 8 | 16 | 32)) return null;
	if (final === "~") return TILDE_KEYS[keyPart] ?? null;
	if (keyPart !== "" && keyPart !== "1") return null;
	return ARROWS[final] ?? EDGES[final] ?? null;
}

/** The kitty CSI-u codes with a key name the reducer understands: Esc, enter, tab, backspace. */
const CSI_U_KEYS = { 27: "esc", 13: "enter", 9: "tab", 127: "backspace" };

/**
 * Decode one kitty CSI-u sequence's parameters (`<code>[;<mods>[:<event>]]`): the named keys
 * map to their key names, `c` with Ctrl (mods 5) to `"\x03"`, other printables without Ctrl/Alt
 * to their character, release events (`:3`) to null (dropped). Any other combination — a
 * Ctrl/Alt-modified printable, a control code — is consumed (null) rather than a garbage key.
 */
function decodeCsiU(params) {
	const [keyPart = "", modPart = ""] = params.split(";");
	const code = Number(keyPart.split(":")[0]) || 0;
	const mods = Number(modPart.split(":")[0]) || 1; // the bitmask + 1
	const event = modPart.split(":")[1] ?? "1"; // 1 press, 2 repeat, 3 release
	if (event === "3") return null; // key released: not a key press
	const ctrl = (mods - 1) & 4;
	const alt = (mods - 1) & 2;
	if (code === 99 && ctrl) return "\x03"; // Ctrl-C keeps today's key name
	if (code in CSI_U_KEYS) return CSI_U_KEYS[code];
	if (!ctrl && !alt && code >= 0x20 && code !== 0x7f) return String.fromCodePoint(code);
	return null;
}

/**
 * Key handling for the interactive TUI: the latest dashboard state goes in through
 * `setDashboard`, keys through `handleKey` (decoded names go straight through), and `view`
 * (the tabbed view state: tab, cursors, collapsed features, the Files tab's open directories
 * and its content search's answer, details, selectedWorker, featureFilter, notice, dryRun,
 * search, and `reader`, the document open in the reader) is merged over the dashboard state
 * for rendering.
 * `onChange` fires after every change.
 * Effects are injectable so tests can drive them with a stub runner: `read` gives the reader
 * its document (`readDocument`), `saveMarks` writes its annotations (`saveReaderMarks`).
 */
export function createTuiControls({ root, start, stop, clearStop, plan, togglePause, annotate, read, saveMarks, searchDocs, onChange, onQuit } = {}) {
	// The annotate page's server, started by the first `o` and closed on quit.
	let annotateServer = null;
	// The ranked search of the markdown files, made by the first content search or the first
	// `o`: the Files tab and the page ask the same one.
	let docSearch = null;
	const openDocSearch = async () => {
		if (!docSearch) {
			const [{ createDocSearch }, { loadEmbeddingsConfig }] = await Promise.all([import("./annotate-search.js"), import("./embeddings.js")]);
			docSearch ??= createDocSearch(root, { embeddings: await loadEmbeddingsConfig(root) });
		}
		return docSearch;
	};
	const effects = {
		annotate:
			annotate ??
			(async (root_, effect) => {
				const opened = await openAnnotatePage(root_, effect.path, annotateServer, { line: effect.line, search: annotateServer ? undefined : await openDocSearch() });
				annotateServer = opened.server;
				return opened;
			}),
		read: read ?? readDocument,
		"save-annotations": saveMarks ?? saveReaderMarks,
		"search-docs": searchDocs ?? (async (_root, effect) => (await openDocSearch()).search(effect.query, { limit: 30 })),
		"start-runner": start ??
			((root_, effect) => startDetachedRunner(root_, { feature: effect.feature, ticket: effect.ticket, darkFactory: effect.darkFactory })),
		"stop-runner": stop ?? stopLiveRunner,
		"clear-stop": clearStop ?? removeStopFile,
		"dry-run": plan ?? ((root_, effect) => collectDryRunLines(root_, { feature: effect.feature })),
		"toggle-pause": togglePause ?? defaultTogglePause,
	};
	let dashboard = { run: null, tickets: [] };
	let view = {
		tab: "queue",
		cursor: { queue: 0, agents: 0, cooldowns: 0, log: 0, resolved: 0, github: 0, files: 0 },
		collapsed: [],
		openDirs: [],
		docSearch: null,
		details: null,
		selectedWorker: null,
		featureFilter: null,
		notice: null,
		dryRun: null,
		search: null,
		confirm: null,
		reader: null,
	};
	let quit = onQuit ?? (() => {});

	const emit = () => onChange?.(view);
	const setView = (next) => {
		view = next;
		emit();
	};

	async function execute(effect) {
		try {
			switch (effect.type) {
				case "start-runner": {
					const res = await effects["start-runner"](root, effect);
					// Live from this moment, not from the next second's frame: an `s` pressed at once finds it.
					if (res.started) dashboard = { ...dashboard, run: { ...(dashboard.run ?? {}), live: true, pid: res.pid } };
					setView({
						...view,
						notice: res.started ? `runner started (pid ${res.pid}) · logs: ${relative(root, res.logFile)}` : res.reason,
					});
					break;
				}
				case "stop-runner": {
					const res = await effects["stop-runner"](root, effect);
					const who = res?.pids?.length ? ` · runner pid ${res.pids.join(", ")} hands off and stops` : "";
					setView({ ...view, notice: res?.written === false ? "no runner is running: nothing to stop (STOP not written)" : `STOP file written${who}` });
					break;
				}
				case "clear-stop": {
					const res = await effects["clear-stop"](root, effect);
					if (res?.removed !== false) dashboard = { ...dashboard, stopFile: false };
					setView({
						...view,
						notice: res?.removed === false ? `runner pid ${res.pid} is still stopping: STOP stays until it has stopped` : "STOP file removed: a run can start again",
					});
					break;
				}
				case "dry-run": {
					const lines = await effects["dry-run"](root, effect);
					// The plan stays as the reader left it meanwhile: closed with esc, or still open.
					setView({ ...view, dryRun: { lines, open: Boolean(view.dryRun?.open), at: 0 } });
					break;
				}
				case "toggle-pause": {
					// The effect's action becomes the notice's word; the next frame refresh
					// re-reads the spec, so the frontier line and the ⏸ marker update.
					const action = await effects["toggle-pause"](root, effect, dashboard);
					setView({
						...view,
						notice: action === "resume" ? `▶ ${effect.feature} resumed` : `⏸ ${effect.feature} paused`,
					});
					break;
				}
				case "annotate": {
					const res = await effects.annotate(root, effect);
					setView({ ...view, notice: `annotate: ${res.path} · ${res.url}` });
					break;
				}
				case "read": {
					// The document takes the tab's place once it is read: a file that is gone leaves the list there.
					const doc = await effects.read(root, effect);
					const reader = openReader(doc, { line: effect.line });
					setView({ ...view, reader, notice: reader.claimedBy ? `runner pid ${reader.claimedBy} is working this ticket: read-only until the shift ends` : null });
					break;
				}
				case "save-annotations": {
					const reader = view.reader;
					if (!reader) break;
					let doc;
					try {
						doc = await effects["save-annotations"](root, { path: reader.path, marks: storedMarks(reader), base: reader.base, version: reader.version });
					} catch (error) {
						// Nothing a reader made is dropped: the marks stay here, said to be out of the file.
						const again = effect.close ? "esc again closes without them" : "esc tries again";
						setView({ ...view, reader: { ...view.reader, unsaved: true }, notice: `not saved: ${String(error.message).replace(/\.$/, "")} · ${again}` });
						break;
					}
					const count = doc.annotations.length;
					const saved = count ? `saved: ${count} ${count === 1 ? "annotation" : "annotations"} in ${reader.path}` : `saved: no annotations left in ${reader.path}`;
					setView({ ...view, reader: effect.close ? null : reloadReader(view.reader, doc), notice: saved });
					break;
				}
				case "search-docs": {
					const found = await effects["search-docs"](root, effect);
					// A newer search, or esc, has replaced this one meanwhile: its answer is dropped.
					if (view.docSearch?.query !== effect.query) break;
					setView({
						...view,
						docSearch: { query: effect.query, hits: found.hits, corrected: found.corrected ?? null, semantic: found.semantic ?? null },
						cursor: { ...view.cursor, files: 0 },
					});
					break;
				}
				case "quit":
					await annotateServer?.close().catch(() => {});
					await docSearch?.close().catch(() => {});
					quit();
					break;
			}
		} catch (error) {
			setView({
				...view,
				dryRun: effect.type === "dry-run" ? null : view.dryRun,
				docSearch: effect.type === "search-docs" ? null : view.docSearch,
				// A document that is not there (a feature with no spec.md) is said in the file's own words.
				notice: effect.type === "read" ? `cannot open ${error.message}` : `${effect.type} failed: ${error.message}`,
			});
		}
	}

	/** Merge a reducer's next state over the view; every action goes through this. */
	const apply = (state) => {
		setView({
			tab: state.tab ?? view.tab,
			cursor: state.cursor ?? view.cursor,
			collapsed: state.collapsed ?? view.collapsed,
			openDirs: state.openDirs ?? view.openDirs,
			docSearch: state.docSearch ?? null,
			details: state.details ?? null,
			selectedWorker: state.selectedWorker ?? null,
			featureFilter: state.featureFilter ?? null,
			notice: state.notice ?? null,
			dryRun: state.dryRun ?? null,
			search: state.search ?? null,
			confirm: state.confirm ?? null,
			reader: state.reader ?? null,
		});
	};

	return {
		get view() {
			return view;
		},
		setDashboard(state) {
			dashboard = state ?? { run: null, tickets: [] };
		},
		onQuit(fn) {
			quit = fn;
		},
		/** Feed one key through the reducer and run its effects. Returns the effects it ran. */
		async handleKey(key) {
			const features = [...new Set((dashboard.tickets ?? []).map((t) => t.feature))].sort();
			const { state, effects: list } = reduceKey({ ...view, run: dashboard.run, features }, key, dashboard);
			apply(state);
			for (const effect of list) await execute(effect);
			return list;
		},
		/** Feed one mouse action (`mouseAction`'s shape) through the reducer and run its effects. */
		async handleMouse(action) {
			const features = [...new Set((dashboard.tickets ?? []).map((t) => t.feature))].sort();
			const { state, effects: list } = reduceMouse({ ...view, run: dashboard.run, features }, action, dashboard);
			apply(state);
			for (const effect of list) await execute(effect);
			return list;
		},
	};
}

/**
 * A document for the reader: `effect.path` (absolute, or from the root) read as its source
 * lines and annotations (`readSource`). Throws when the file is missing or is not markdown.
 */
export async function readDocument(root, effect) {
	const { readSource } = await import("./annotate-docs.js");
	return readSource(root, relative(root, resolve(root, effect.path)).split(sep).join("/"));
}

/** How often a save merges with a list saved meanwhile and tries again, before it gives up. */
const MERGE_TRIES = 3;

/**
 * Write the reader's annotations (`marks`) to the document's block, as the annotate page's save
 * does: the file is read afresh and only the block changes. `version` names the list the marks
 * were made from (`base`); when the file holds another by now — a browser tab saved, an agent
 * deleted the items it acted on — the two are merged (`mergeAnnotations`: theirs stay, mine are
 * added, what I removed goes) and saved again. Throws with the reason when nothing was written:
 * a live runner holds the ticket, the file is gone, a note is missing.
 *
 * @returns the document as `readSource` gives it, after the write
 */
export async function saveReaderMarks(root, { path, marks, base, version }) {
	const { readSource, saveAnnotations } = await import("./annotate-docs.js");
	const { mergeAnnotations } = await import("./annotate-page/anchor.js");
	for (let attempt = 1; ; attempt++) {
		try {
			await saveAnnotations(root, path, marks, { base: version });
			return readSource(root, path);
		} catch (error) {
			if (!error?.data?.conflict || attempt >= MERGE_TRIES) throw error;
			const theirs = await readSource(root, path);
			marks = mergeAnnotations(base, marks, theirs.annotations);
			base = theirs.annotations;
			version = theirs.version;
		}
	}
}

/**
 * Open `path` (absolute, or from the root) in the annotate page: start the page's server unless
 * `server` is already running, then the browser on the file — at `deps.line` of it, when given.
 * Throws when the file is missing or is not markdown, before anything opens. `deps.search` is
 * the ranked search a new server answers with; `deps.start` and `deps.open` replace the server
 * and the browser in tests.
 *
 * @returns {Promise<{ path: string, url: string, server: object }>}
 */
export async function openAnnotatePage(root, path, server = null, deps = {}) {
	const { resolveDoc } = await import("./annotate-docs.js");
	const { openBrowser, startAnnotateServer } = await import("./annotate-server.js");
	const from = relative(root, resolve(root, path)).split(sep).join("/");
	await resolveDoc(root, from);
	const live = server ?? (await (deps.start ?? startAnnotateServer)({ root, search: deps.search }));
	const url = live.docUrl(from, { line: deps.line });
	(deps.open ?? openBrowser)(url);
	return { path: from, url, server: live };
}

/** Roots this process is starting a runner in right now: a second `r` mid-start is refused. */
const startingRunners = new Set();

/**
 * Why a runner can't start while a STOP file is there, and how to clear it. Short enough for a
 * notice on 80 columns: what to do is the part that must not be cut off.
 */
export const STOP_FILE_REFUSAL = "a STOP file blocks new runs: x removes it (or delete STOP in the repo root)";

/**
 * Start `shiftwork run` detached, like `/shift run`: output goes to logs/runner-<ts>.log,
 * and the run state is claimed at once so the dashboard is live before the runner's own
 * first write. Refused while a runner is live or this process is already starting one,
 * and while a STOP file is there — it would end the new run at once, and it may be an
 * operator's, so it is never removed here: the refusal says how to remove it (`x`).
 * `darkFactory: true` starts `run --dark-factory` instead, and the run state entry
 * records `mode: "dark-factory"` — the header shows it while the runner is live.
 */
export async function startDetachedRunner(root, { feature, ticket, darkFactory, bin } = {}) {
	const key = resolve(root);
	if (startingRunners.has(key)) return { started: false, reason: "a runner is already starting" };
	startingRunners.add(key);
	try {
		const runState = openRunState(root);
		const live = async () => {
			const current = await runState.read();
			return current?.live ? { started: false, reason: `a runner is already working (pid ${current.pid})` } : null;
		};
		const refused = await live();
		if (refused) return refused;
		if (existsSync(join(root, "STOP"))) return { started: false, reason: STOP_FILE_REFUSAL };
		const cli = bin ?? process.env.SHIFTWORK_BIN ?? fileURLToPath(new URL("../bin/shiftwork.js", import.meta.url));

		await mkdir(join(root, "logs"), { recursive: true });
		const logFile = join(root, "logs", `runner-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
		// Another process may have started one while the log dir was made: look again last thing.
		const raced = await live();
		if (raced) return raced;
		const args = [
			cli,
			"run",
			...(darkFactory ? ["--dark-factory"] : []),
			...(feature ? ["--feature", feature] : []),
			...(ticket ? ["--ticket", ticket] : []),
		];
		const log = openSync(logFile, "a");
		let child;
		try {
			child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: ["ignore", log, log] });
		} finally {
			// The child has its own copy of the descriptor; this process must not leak one per start.
			closeSync(log);
		}
		child.unref();
		await runState.update({
			pid: child.pid,
			running: true,
			startedAt: new Date().toISOString(),
			finishedAt: null,
			stoppedReason: null,
			mode: darkFactory ? "dark-factory" : null,
			workers: [],
			summary: { resolved: 0, needsInfo: 0 },
			logFile,
		});
		return { started: true, pid: child.pid, logFile };
	} finally {
		startingRunners.delete(key);
	}
}

/**
 * The default pause toggle (feature-pause, ticket 02): ticket 01's `feature pause|resume`,
 * decided by the frame's `featurePaused` flags — a paused feature resumes, anything else
 * pauses. Returns the action it ran ("pause" or "resume"), which the executor turns into
 * the ⏸/▶ notice. The interactive view re-collects the frame every second (REFRESH_MS),
 * so the frontier line and the feature row's ⏸ follow the spec.
 */
async function defaultTogglePause(root, effect, dashboard) {
	const action = isFeaturePaused(dashboard, effect.feature) ? "resume" : "pause";
	await featurePauseCommand({ root, action, feature: effect.feature, log: () => {} });
	return action;
}

/** Write the STOP file: the runner hands off (ticket 02), releases the ticket and exits. */
export async function writeStopFile(root) {
	await writeFile(join(root, "STOP"), `Stopped from shiftwork tui at ${new Date().toISOString()}\n`);
}

/**
 * `s` (and `g` on a live runner): stop the live runner as `shiftwork stop` does. With one live,
 * STOP is written (an earlier one is left as it is) so its shifts hand off and it exits; with none
 * nothing is written — a STOP left behind would block the next run. The run state is read here,
 * not from the last frame: a runner started a moment ago is found.
 *
 * @returns {Promise<{ written: boolean, pids: number[] }>}
 */
export async function stopLiveRunner(root) {
	const run = await openRunState(root).read();
	const pids = (run?.runners ?? []).filter((runner) => runner.live).map((runner) => runner.pid);
	if (!pids.length) return { written: false, pids };
	if (!existsSync(join(root, "STOP"))) await writeStopFile(root);
	return { written: true, pids };
}

/**
 * `x`: remove the STOP file, the operator's own decision to let runs start again. Kept while a
 * runner is live: it is still stopping on that file, and removing it would call the stop off.
 *
 * @returns {Promise<{ removed: boolean, pid?: number }>}
 */
export async function removeStopFile(root) {
	const run = await openRunState(root).read();
	if (run?.live) return { removed: false, pid: run.pid };
	await rm(join(root, "STOP"), { force: true });
	return { removed: true };
}
