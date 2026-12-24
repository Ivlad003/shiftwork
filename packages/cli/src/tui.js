import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "./core/index.js";
import { collectDashboardState, dashboardLayout, REFRESH_MS, renderDashboard } from "./dashboard.js";
import { createTuiControls, decodeKeys, mouseAction } from "./tui-controls.js";

const HELP = `shiftwork tui — live dashboard

Usage:
  shiftwork tui [--dir <path>]  Full-screen tabs: Queue, Agents, Cooldowns, Log, Resolved, GitHub, Files; refreshes every second
  shiftwork tui --once          Print one frame and exit

Keys: 1–7 and tab switch tabs · ↑↓/j k move · ←→ fold · enter opens details
(an agent's log, or an issue's feature in the Queue, or on the Resolved tab
if the feature is done) · n runs the selected ticket alone — the footer names
it (n run pay/01) while the cursor is on one it can start (refused with
feature <f> is paused (p resumes it) while its feature is paused) · p pauses
or resumes the feature under the cursor — its folder row or one of its
ticket rows (the notice says ⏸ <f> paused / ▶ <f> resumed; the next frame,
within a second, shows the frontier without the paused feature's tickets)
· a opens the document under the cursor in the reader, here in the terminal, to
read and annotate it: a ticket row's ticket, a feature row's spec (see The
reader below); o opens the same document in the browser page of shiftwork
annotate — the notice shows the page's address, and the page stops with the TUI
· the Files tab (7) lists the repo's markdown files as a tree: ←→ or enter fold a
directory, enter (or a) opens the file in the reader, o in the browser page; /
there filters the files by name as you type, and tab in the prompt turns it into
a search of their content, run on enter — the places that answer the query, the
best first, a mistyped word forgiven (and by meaning too when an embedding model
is set, see shiftwork annotate --help); enter on a place opens its file at that
line
· r runs the whole queue (under a feature filter, that feature) in a detached
runner, and asks first: the first r says what it would start (how many tickets
are ready, which goes first, how many wait behind), r again starts it, esc or
any other key cancels; the footer says the same before you press it
(r run the queue (2 ready)); a second r while a runner is live is refused
· s stops the live runner: it writes STOP so the runner hands off and stops;
with no runner live it writes nothing, as shiftwork stop
· while a STOP file is in the repo root no run can start: a line under the
header says so for as long as the file is there (! STOP file in the repo root:
no run can start · x removes it), r, n and g are refused with the same way out,
and x removes the file (not while a runner is still stopping on it)
· d plans the queue (a dry-run, nothing starts) and opens the plan over the tab,
each route wrapped to the width: ↑↓ scroll it, esc closes it, f plans the next
filter; a ticket's details keep its Route line · f cycles the feature
filter · g toggles dark-factory (starts run --dark-factory detached when no
runner is live, writes STOP when one is; the header shows dark-factory while it
runs) · / opens a search prompt: on the Queue or Resolved tab it filters the list
to tickets whose number or title contains the query (case-insensitive) — tab
toggles the scope between all features and the feature under the cursor, enter
keeps the filter, esc clears it; with a ticket's details open it highlights the
matches inside the details ([…] brackets, reverse video in colour) — enter there
stops typing and keeps the search, and enter again scrolls to the next match —
a kept details search keeps its keys in the footer
(enter next match · esc clear) instead of the tab's. While you type, letters — n, r, s, d, f, p, q and digits
included — go to the query, not their commands, and a pasted text goes in whole
(Ctrl-C still quits); the header shows the prompt on its own line
(/ query · scope) and the footer swaps in the search keys while you type · 
q quits. The mouse works in the interactive view: click a tab label to
switch tabs, click a row to move the cursor there (click it again to open it,
like enter), the wheel moves the cursor. The Resolved tab (5) lists the
features whose tickets are all resolved, off the Queue, with the same rows,
cursor, fold and enter → details as the Queue's (n there is refused: status
resolved). The GitHub tab lists the issues run --dark-factory imported:
number, title, feature, state (planning, working, needs-info, done, closed)
and the time of the last sync.

A Queue or Resolved ticket row reads \`<status column>  NN title\`: the column
is fixed-width and comes before the number and title, so on a narrow terminal
the words stay whole and the title is what gets clipped. Its legend:
▶ working glm-5.3 (or pid N when another runner's live claim holds it) — a
live worker or claim holds it · ● next #1 — its place in the order the runner
will take the frontier · ⧗ waits 01, 03 — blocked by unresolved tickets, only
the unresolved ones listed · ? needs you — needs-info; the details view shows
the reason from the last shift report · ✋ for human — ready-for-human ·
○ triage — needs-triage · ✔ done — resolved · ✖ wontfix · ⏸ paused — its feature
is paused (p resumes it). A ready ticket with no Verify line carries
(no Verify) after its number: a shift on it can only end needs-info for a
human to check, and its details say how to add the line. A feature row
counts its tickets: \`2/6 done · 2 next · 1 needs you\`, zero parts omitted, and
the Queue tab opens with the same count for the whole queue (or the filtered
feature): \`Queue: 3/8 done · 2 next · 1 waits · 1 needs you\`. An empty Queue
says why: no tickets yet (with the smallest ticket to write), all done (press 5
for the Resolved tab), or nothing matches the search. The
details view's first line carries the same label, plus the reason line for a
needs-you ticket. --once and the plain-text fallback print the same words
without colour.

The reader (a, or enter on a file) shows a markdown document in place of the
list, as it is written: its lines numbered and wrapped to the width, the
annotations it has under the lines they are about (↳ question · L12–14: Why?)
and a bar in the margin beside those lines. It makes the annotations shiftwork
annotate makes, without the browser, and writes each to the same block in the
file at once. ↑↓/j k move the cursor · f and b a page forward and back · g and G
to the first and last line · n and N to the next and previous annotation · the
wheel moves it too. A type key marks the cursor's line — c comment, q question,
d delete, v verify, u unclear, r replace: d, v and u at once; c, q and r after
their note, typed on the last line of the screen (enter saves it, esc drops it,
a pasted text goes in whole). To mark several lines press space on the first,
move to the last, then the type key. w is a comment on the whole document. On an
annotation's row e (or enter) edits its note and x removes it. o opens the
document in the browser page at the cursor's line. esc goes back to the list.
While the reader is open every key is its own: r, d, q and the digits do not
run, plan, quit or switch tabs (Ctrl-C quits). An annotation made here quotes
the plain text of its lines, so the page finds it in the same place; a save
keeps annotations written meanwhile (a browser tab, an agent that deleted the
items it acted on). When a save fails the annotation stays in the reader, the
head line says NOT SAVED and the notice says why: esc tries again, and only a
second esc leaves without it (Ctrl-C asks the same way). A ticket a live runner
holds opens read-only.

On a narrow terminal the header gives up the date, then the name and version,
then the seconds, then the tab words (3 Cool, 5 Done, 6 GH), then every word
but the open tab's — the tab numbers, which are the keys, stay. At 80 columns
all seven tabs are whole. A notice too long for the width wraps onto a second
line.

The interactive view is built on @earendil-works/pi-tui (TuiAltScreen, or TUI on
older pi-tui), resolved
from the user's pi install. It is in colour: the cursor row is highlighted
across the width, the status column is coloured (done green, working cyan,
next bold, waits dim, needs you yellow), live workers are cyan, cooldowns are
red. Set NO_COLOR to turn colour off; --once and the plain-text fallback stay
colourless (and list every feature, resolved ones included, like --once).
Without pi-tui a plain-text fallback prints a frame every second; the same
keys work there where they make sense.`;

/**
 * The `shiftwork tui` command. `--once` prints one frame and exits (the tests drive this).
 * `options` (tests): `loaded` skips resolving pi-tui, `tty` overrides stdout.isTTY,
 * `interactive` / `fallback` replace the two views.
 */
export async function tui(argv, options = {}) {
	const { values } = parseArgs({
		args: argv,
		options: {
			once: { type: "boolean" },
			dir: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		console.log(HELP);
		return 0;
	}
	// Absolute, so a ticket's path (the root joined with its place) is one whatever `--dir` was typed as:
	// the reader and the annotate page open the file by it.
	const root = resolve(values.dir ?? process.cwd());

	if (values.once || !(options.tty ?? process.stdout.isTTY)) {
		const state = await collectDashboardState(root);
		process.stdout.write(`${renderDashboard(state).join("\n")}\n`);
		return 0;
	}

	const loaded = options.loaded ?? (await loadPiTui({ piRoot: await configuredPiRoot(root) }));
	if (loaded.kit && tuiScreen(loaded.kit)) return (options.interactive ?? interactive)(root, loaded.kit);
	const error = loaded.error ?? new Error("pi-tui exports no screen class (TuiAltScreen, TUI or TuiMainScreen)");
	return (options.fallback ?? fallback)(root, error);
}

/**
 * The screen class the loaded pi-tui exports (github#16): `TuiAltScreen` on
 * current pi-tui, `TUI` on 0.80.x, then `TuiMainScreen`; undefined when none is
 * a constructor, so `tui()` takes the plain-text fallback instead of throwing.
 */
export function tuiScreen(kit) {
	for (const name of ["TuiAltScreen", "TUI", "TuiMainScreen"]) {
		if (typeof kit?.[name] === "function") return kit[name];
	}
	return undefined;
}

/** `pi.root` from the merged config, or undefined (a broken config must not stop the dashboard). */
async function configuredPiRoot(root) {
	try {
		const config = await loadConfig(root, process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
		return config.pi?.root;
	} catch {
		return undefined;
	}
}

/** Resolve `@earendil-works/pi-tui` from the user's pi install, like RpcClient: { kit } or { error }. */
export async function loadPiTui({ piRoot, locate } = {}) {
	try {
		locate ??= (await import("./pi-backend.js")).locatePi;
		const pi = locate({ root: piRoot });
		const require = createRequire(join(pi.root, "package.json"));
		const entry = require.resolve("@earendil-works/pi-tui");
		return { kit: await import(pathToFileURL(entry).href) };
	} catch (error) {
		return { error };
	}
}

/** Terminal columns/rows, with a floor so a 0×0 stub still yields a frame. */
function terminalSize(terminal) {
	return {
		width: Math.max(1, terminal.columns || 80),
		height: Math.max(1, terminal.rows || 24),
	};
}

/**
 * Re-paint when the terminal reports a resize. TuiAltScreen's own onResize only
 * re-renders the last Text; the dashboard has to be rebuilt at the new size.
 */
function onTerminalResize(terminal, handler) {
	const start = terminal.start.bind(terminal);
	terminal.start = (onInput, onResize) =>
		start(onInput, () => {
			handler();
			onResize?.();
		});
}

/**
 * Full-screen dashboard on pi-tui's alternate screen: sized to the terminal,
 * re-rendered on resize, keys decoded then reduced, mouse events mapped through
 * the last layout's hit map to reducer actions (GitHub #5). `options.terminal`
 * and `options.onKey` are for the stub-terminal tests.
 */
export async function interactive(root, kit, options = {}) {
	const { ProcessTerminal, Text } = kit;
	const Screen = tuiScreen(kit);
	if (!Screen) throw new Error("pi-tui exports no screen class (TuiAltScreen, TUI or TuiMainScreen)");
	const terminal = options.terminal ?? new ProcessTerminal();
	const ui = new Screen(terminal, false);
	const text = new Text("", 0, 0);
	let last = null; // the last dashboard state
	let layout = null; // the last frame's hit map (rows, tabs) for the mouse layer
	let chain = Promise.resolve(); // keys and mouse run one at a time, in order
	const color = !process.env.NO_COLOR;
	const paint = () => {
		if (!last) return;
		layout = dashboardLayout({ ...last, ...controls.view }, { ...terminalSize(terminal), color });
		text.setText(layout.lines.join("\n"));
		ui.requestRender();
		// The Files tab was just opened: its files are read at once, not at the next second's frame.
		if (controls.view.tab === "files" && last.files == null) refresh().catch(() => {});
	};
	// The layout root: the Text wrapped so it can take mouse events — each one is
	// mapped through the last layout to a reducer action and fed to the controls.
	// It is a full pi-tui Component: TuiAltScreen calls `invalidate()` on its roots
	// (at start on iTerm2, on the cell-size reply on Kitty, Ghostty, WezTerm, Warp).
	const layoutRoot = {
		render: (width) => text.render(width),
		invalidate: () => text.invalidate(),
		handleMouse: (event) => {
			const action = mouseAction(event, layout);
			if (!action) return undefined;
			chain = chain.then(async () => controls.handleMouse(action)).catch(() => {});
			return { handled: true };
		},
	};
	if (typeof ui.setLayoutRoot === "function") ui.setLayoutRoot(layoutRoot);
	else ui.addChild(layoutRoot);
	const controls = createTuiControls({ root, onChange: paint });
	onTerminalResize(terminal, paint);
	const refresh = singleFlight(async () => {
		last = await collectDashboardState(root, { view: controls.view });
		controls.setDashboard(last);
		paint();
	});
	const quit = new Promise((resolve) => {
		controls.onQuit(resolve);
	});
	ui.addInputListener((data) => {
		const keys = decodeKeys(data);
		if (!keys.length) return;
		chain = chain
			.then(async () => {
				for (const key of keys) {
					options.onKey?.(key);
					await controls.handleKey(key);
				}
			})
			.catch(() => {});
		return { consume: true };
	});
	let timer;
	let stopped = false;
	const stop = () => {
		if (stopped) return false;
		stopped = true;
		clearInterval(timer);
		detach();
		ui.stop();
		return true;
	};
	// A kill, a hangup, an uncaught throw or process.exit must not leave the
	// terminal on the alternate screen with mouse tracking on.
	const detach = restoreTerminalOnExit(() => {
		try {
			stop();
		} catch {
			// Restoring by hand below is what matters now.
		}
		try {
			terminal.write(RESTORE_TERMINAL);
		} catch {
			// The terminal is gone.
		}
	}, options.exit);
	ui.start();
	try {
		timer = setInterval(() => refresh().catch(() => {}), REFRESH_MS);
		// The real terminal holds the process open via stdin. A ref'd timer here
		// survives a test that fails before q, and `npm test` never exits.
		timer.unref();
		await refresh();
		await quit;
	} finally {
		stop();
	}
	return 0;
}

/** Mouse tracking off, main screen back, cursor shown: what an abnormal exit writes. */
export const RESTORE_TERMINAL = "\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1049l\x1b[?25h";

const EXIT_SIGNALS = { SIGTERM: 15, SIGHUP: 1 };

/**
 * Run `restore` once if the process is killed (SIGTERM, SIGHUP), exits, or dies
 * of an uncaught exception, then let it end as it would have (128 + signal).
 * Returns a detach that removes every handler, for the normal stop.
 */
export function restoreTerminalOnExit(restore, exit = (code) => process.exit(code)) {
	let done = false;
	const once = () => {
		if (done) return;
		done = true;
		restore();
	};
	const onSignal = (signal) => {
		once();
		exit(128 + (EXIT_SIGNALS[signal] ?? 15));
	};
	for (const signal of Object.keys(EXIT_SIGNALS)) process.on(signal, onSignal);
	process.on("exit", once);
	process.on("uncaughtExceptionMonitor", once);
	return () => {
		done = true;
		for (const signal of Object.keys(EXIT_SIGNALS)) process.off(signal, onSignal);
		process.off("exit", once);
		process.off("uncaughtExceptionMonitor", once);
	};
}

/** Wrap an async refresh so a slow one is never overlapped: calls while it runs share its promise. */
function singleFlight(run) {
	let inFlight = null;
	return () => {
		inFlight ??= Promise.resolve()
			.then(run)
			.finally(() => {
				inFlight = null;
			});
		return inFlight;
	};
}

/** Plain-text fallback when pi-tui isn't resolvable: a frame every second, with the same keys. */
async function fallback(root, error) {
	const reason = error?.message ? ` (${error.message})` : "";
	process.stdout.write(
		`shiftwork tui: pi's TUI library not found${reason}, plain-text mode (1–7 tabs · n run ticket · p pause · a read and annotate · o the same in the browser · r run queue (asks first) · s stop · x remove STOP · d dry-run · f filter · g dark-factory · q quit)\n`,
	);
	let last = null;
	const paint = () => {
		if (!last) return;
		process.stdout.write(`\n${renderDashboard({ ...last, ...controls.view }).join("\n")}\n`);
	};
	const controls = createTuiControls({ root, onChange: paint });
	const frame = singleFlight(async () => {
		last = await collectDashboardState(root, { view: controls.view });
		controls.setDashboard(last);
		paint();
	});
	// Armed after the first frame: if that one throws, no interval is left holding the process.
	await frame();
	const timer = setInterval(() => frame().catch(() => {}), REFRESH_MS);
	try {
		await runFallbackKeys(controls);
	} finally {
		clearInterval(timer);
	}
	return 0;
}

/** Feed stdin's keys to the controls until q; without a TTY, run until the process is killed. */
async function runFallbackKeys(controls) {
	const quit = new Promise((resolve) => controls.onQuit(resolve));
	if (process.stdin.isTTY) {
		process.stdin.setRawMode(true);
		process.stdin.resume();
		let chain = Promise.resolve();
		process.stdin.on("data", (data) => {
			chain = chain
				.then(async () => {
					for (const key of decodeKeys(data)) await controls.handleKey(key);
				})
				.catch(() => {});
		});
		await quit;
		process.stdin.setRawMode(false);
		process.stdin.pause();
	} else {
		// Nothing to read keys from: run until the process is killed.
		await new Promise(() => {});
	}
}
