#!/usr/bin/env node
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { detectTracker, formatTicketsTable, LIMIT_NAMES, loadConfig, loadTrackerConfig, openCooldowns, openRepoTracker, openRunState, runFrontier, shiftworkPath, VERSION, workerLabel } from "../src/core/index.js";
import { ensureShiftworkOnPath } from "../src/cli-path.js";

// A reader that has what it wants and closes the pipe (`shiftwork status | head -1`) ends the
// command early, and that is not an error: exit quietly with code 0, whatever the command.
// Any other stream error stays what it was without this listener: thrown, unless something else
// is listening for it.
for (const stream of [process.stdout, process.stderr]) {
	stream.on("error", (error) => {
		if (error?.code === "EPIPE") process.exit(0);
		if (stream.listenerCount("error") === 1) throw error;
	});
}

ensureShiftworkOnPath();

const HELP = `shiftwork ${VERSION} — autonomous agents working in shifts

Usage:
  shiftwork init [--model <provider/id>] [--ollama] [--force]
                                Create .shiftwork/shiftwork.json, the worker prompt and pi settings,
                                then print the next steps (the first ticket's file among them)
                                --ollama: also discover local Ollama models (OLLAMA_HOST),
                                add an ollama provider to ~/.pi/agent/models.json and a
                                local tier to .shiftwork/shiftwork.json
  shiftwork status [dir] [--dir <path>]
                                The queue in one line, then the frontier of ready tickets and
                                every ticket; "(no Verify)" marks an open ticket that a human
                                will have to check
  shiftwork feature pause <feature> [--dir <path>]
                                Freeze a feature: "paused" in its spec's Status line (added
                                under the title when the spec has none; the tickets untouched),
                                so none of its tickets stays on the frontier
  shiftwork feature resume <feature> [--dir <path>]
                                Thaw a paused feature back to "ready-for-agent"
  shiftwork run [options]       Work the frontier until nothing is left
  shiftwork tui [--once] [--dir <path>]
                                Full-screen dashboard: Queue, Agents, Cooldowns, Log, Resolved,
                                GitHub, Files (1–7, tab); n runs the selected ticket, r runs
                                the queue (it shows what would start and asks for r again),
                                s stops a live runner, x removes a STOP file, d opens the
                                dry-run plan, p pauses a feature, a opens the ticket or spec
                                under the cursor to read and annotate it in the terminal (o:
                                in the browser), / searches, g dark-factory; Files lists
                                the markdown files to open the same way
  shiftwork annotate [<file.md> | <dir>] [--list | --search "<query>"] [--no-open] [--port <n>] [--dir <path>]
                                Read a markdown file (a spec, a ticket, a doc) in the browser
                                and mark it up: select text, then comment, question, delete,
                                verify, unclear or replace; f finds the selection in this file
                                and the others. The annotations are saved in the document, in
                                a block at its end, and printed when Done is pressed (Ctrl-C
                                does the same); Done asks first about a note that is typed
                                and not saved; --list prints the ones already in the files;
                                --search prints the places in the files that answer a query,
                                the best first, a mistyped word forgiven (and by meaning with
                                an embedding model: shiftwork annotate --help)
  shiftwork logs [<feature>/<NN>] [-f|--follow] [--raw] [--all] [--dir <path>]
                                Read the agents' shift logs: the live runner's workers (else
                                the latest log), or one ticket's current attempt (--all: every
                                attempt); -f follows them as they are written (Ctrl-C stops)
  shiftwork reflect [--since <days>] [--min <n>] [--write] [--ab] [--dir <path>]
                                Find shell steps agents repeated in at least n (default 3)
                                shifts and suggest a script for each; --write saves the
                                report to .scratch/reflections/ and files an automate-* feature;
                                --ab adds the outcomes of focus and the advisor per arm
                                (on, shadow, control) and how often shifts read the pointers
  shiftwork stop [--dark-factory] [--wait [sec]] [--force] [--dir <path>]
                                Stop the live runner: write STOP so its shifts hand off and
                                it exits (nothing written when no runner is live);
                                --dark-factory only stops a dark-factory runner (exit 1 while
                                a plain run is live); --wait polls until it has stopped
                                (default 120 s, exit 1 on timeout) and removes the STOP file;
                                --force also sends it SIGTERM
  shiftwork tickets check <feature> [--min <n>] [--except NN] [--dir <path>]
                                Planning gate: exit 0 when at least n (default 1) tickets
                                besides the excepted ones (default 01) are ready-for-agent
                                or later, each with checkboxes and a Verify line, and every
                                Blocked-by number exists in the feature, with no Blocked-by cycle;
                                with a config that loads, Skills lines name only skillGroups
                                groups, separated by spaces
  shiftwork graph <feature> [--dir <path>]
                                Print the feature's tickets and Blocked-by edges as a Mermaid
                                flowchart (status in each label, cycles dashed); read-only
  shiftwork skills [--dir <path>]
                                Print the skill catalog: each group in skillGroups with its
                                skills' names and SKILL.md descriptions, missing paths, and
                                the tiers that grant or preload it; read-only
  shiftwork jobs <list|run|watch|status> [name...] [--force] [--retry-failed] [--dry-run] [--dir <path>]
                                Deterministic scripts from .shiftwork/jobs.json, item by item,
                                resumable; watch runs scheduled ones (see docs/guide.md "Jobs")
  shiftwork jobs run <name> --item <input> [--dir <path>]
                                Run that one item of the job afresh (a failure ticket's Verify);
                                exit 1 when the job has no such item
  shiftwork github labels [--create] [--dir <path>]
                                Check the dark-factory labels (github.labels) exist in the
                                GitHub repo: ✔ exists / ✖ missing per label, exit 1 when any
                                is missing; --create creates the missing ones with a colour
                                and a description, never edits or deletes one
                                (see docs/guide.md "Dark-factory: labels")
  shiftwork migrate [--dry-run] [--dir <path>]
                                Move Shiftwork's files (shiftwork.json, the worker prompt, run
                                state, cooldowns, locks, jobs.json and its item state) from the
                                legacy .pi/ to .shiftwork/; pi's own files stay in .pi/;
                                also removes the ".agents/skills/" line an earlier version
                                left in .git/info/exclude; refused while a runner is live
  shiftwork --version

Run options:
  --once                 Work exactly one ticket
  --dark-factory         Watch the repo's GitHub issues (the "github" config block):
                        every github.pollMin minutes import collaborators' issues,
                        report back on them, and work the frontier; STOP or a signal
                        ends it after the current shift; --once is one poll + one pass
                        (see docs/guide.md "Dark-factory mode")
  --ticket <feature>/<NN>
                        Work exactly that ticket (implies --once; refused with the reason
                        when it is not on the frontier; not with --feature or --parallel)
  --dry-run              Print the route of each frontier ticket; spend nothing. With
                        --ticket or --feature: only that ticket (its title, model,
                        budget and Verify) or feature, refused like the run would be;
                        "verify=manual" marks a ticket with no Verify line
  --feature <slug>       Only tickets of this feature
  --model <provider/id>  Default model (else "model" in .shiftwork/shiftwork.json)
  --thinking <level>     Default thinking level (default: medium)
  --max-attempts <n>     Attempts per ticket before needs-info (default: 3)
  --parallel <n>         Work up to n frontier tickets at once (default: 1, or "parallel"
                        in .shiftwork/shiftwork.json; > 1 needs worktree.enabled and one worktree
                        per ticket; "concurrency" caps the shifts per provider)
  --no-worktree          Work in the main checkout instead of a git worktree per ticket
  --no-budget            Lift every budget limit (turns, tokens, cost, time, context, stall),
                        for shifts and tickets, including tickets' Budget: lines
  --no-limit <limits>    Lift only these limits: tokens, cost, turns, time, context, stall
                        (comma-separated or repeated; adds to "unlimited" in the config)
  --no-review            Turn review shifts off for this run (they are on by default:
                        every ticket is reviewed once on the strongest configured
                        tier, on its branch before it lands — see "review" in
                        .shiftwork/shiftwork.json)
  --no-focus             Turn focus off for this run, like "focus": false in
                        .shiftwork/shiftwork.json: no focus file, no pointers in
                        prompts, whatever tickets' **Focus:** lines say
  --no-advisor           Turn the advisor off for this run, like "advisor": false in
                        .shiftwork/shiftwork.json: no advisor calls and no ### Advice
                        blocks, whatever tickets' **Advisor:** lines say
  --dir <path>           Repo root (default: current directory)
  -h, --help             Show this help (after a command: that command's own, exit 0)

Exit codes: 0 all resolved or nothing to do · 2 some tickets need info or a review reopened one · 3 stopped · 1 error`;

const [command = "help", ...rest] = process.argv.slice(2);

/** Commands whose `--help` is their own part of HELP; the others print a help of their own. */
const HELP_FROM_USAGE = new Set(["status", "init", "feature", "tickets", "run", "github", "graph", "skills", "reflect", "migrate"]);

/** Whether the arguments ask for help: `-h` or `--help` before any `--`. */
function asksHelp(args) {
	const end = args.indexOf("--");
	return (end < 0 ? args : args.slice(0, end)).some((arg) => arg === "-h" || arg === "--help");
}

/**
 * One command's help, cut from HELP so the two never disagree: its usage lines with what they
 * say, and for `run` its options and exit codes.
 */
function commandHelp(name) {
	const [usage, options = ""] = HELP.split("\n\nRun options:\n");
	const blocks = [];
	for (const line of usage.split("\n").slice(3)) {
		if (line.startsWith("  shiftwork ")) blocks.push([line]);
		else blocks.at(-1)?.push(line);
	}
	const own = blocks.filter((block) => new RegExp(`^  shiftwork ${name}(?: |$)`).test(block[0])).map((block) => block.join("\n"));
	const lines = [`shiftwork ${name}`, "", "Usage:", ...own];
	if (name === "run") lines.push("", "Run options:", options);
	else lines.push("", "  -h, --help             Show this help", "", '"shiftwork --help" lists every command.');
	return lines.join("\n");
}

try {
	switch (HELP_FROM_USAGE.has(command) && asksHelp(rest) ? "command-help" : command) {
		case "command-help":
			console.log(commandHelp(command));
			break;
		case "status":
			await status(rest);
			break;
		case "feature":
			process.exitCode = await feature(rest);
			break;
		case "tickets":
			process.exitCode = await tickets(rest);
			break;
		case "annotate": {
			const { annotate } = await import("../src/annotate.js");
			process.exitCode = await annotate(rest);
			break;
		}
		case "graph": {
			const { graph } = await import("../src/graph.js");
			process.exitCode = await graph(rest);
			break;
		}
		case "skills": {
			const { skillsCommand } = await import("../src/skills-command.js");
			process.exitCode = await skillsCommand(rest);
			break;
		}
		case "init": {
			const { init } = await import("../src/init.js");
			await init(rest);
			break;
		}
		case "run":
			process.exitCode = await run(rest);
			break;
		case "github":
			process.exitCode = await github(rest);
			break;
		case "stop": {
			const { stop } = await import("../src/stop.js");
			process.exitCode = await stop(rest);
			break;
		}
		case "logs": {
			const { logs } = await import("../src/logs.js");
			process.exitCode = await logs(rest);
			break;
		}
		case "reflect": {
			const { reflect } = await import("../src/reflect.js");
			process.exitCode = await reflect(rest);
			break;
		}
		case "migrate": {
			const { migrate } = await import("../src/migrate.js");
			process.exitCode = await migrate(rest);
			break;
		}
		case "jobs": {
			const { jobsCommand } = await import("../src/jobs.js");
			process.exitCode = await jobsCommand(rest);
			break;
		}
		case "tui": {
			const { tui } = await import("../src/tui.js");
			process.exitCode = await tui(rest);
			break;
		}
		case "-v":
		case "--version":
			console.log(VERSION);
			break;
		case "help":
		case "-h":
		case "--help":
			console.log(HELP);
			break;
		default:
			// A typo must not look like success to a script or a verify gate.
			console.error(`shiftwork: unknown command "${command}"\n`);
			console.error(HELP);
			process.exitCode = 1;
	}
} catch (error) {
	console.error(`shiftwork: ${error.message}`);
	process.exitCode = 1;
}

async function status(argv) {
	const { positionals, values } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: { dir: { type: "string" } },
	});
	const dir = values.dir ?? positionals[0] ?? process.cwd();
	// The tracker the runner works (`run` opens it the same way), so the list and the frontier
	// are the runner's. A config that does not load (no model yet, a bad field) is the run's to
	// report: its `tracker` choice is still read.
	const config = await loadTrackerConfig(dir, process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
	const tracker = await openRepoTracker(dir, config);
	const tickets = await tracker.list();
	const frontier = await tracker.frontier();
	// Key tickets by feature/number: OpenSpec tasks of one change share a tasks.md path.
	const keyOf = (t) => `${t.feature}/${t.number}`;
	const ready = new Set(frontier.map(keyOf));
	const claims = await tracker.activeClaims();
	const { firstTicketLines, formatStatusSummary, needsManualCheck, NO_VERIFY_HINT, NO_VERIFY_MARK, queueSummary } = await import("../src/queue-summary.js");
	const openspec = (await detectTracker(dir, config)) === "openspec";

	if (tickets.length === 0) {
		console.log(`No tickets found in ${openspec ? "openspec/changes/<change>/tasks.md" : ".scratch/<feature>/issues/*.md"}`);
		if (!openspec) {
			console.log("\nWrite the first one to .scratch/<feature>/issues/01-<slug>.md:\n");
			for (const line of firstTicketLines("    ")) console.log(line);
			console.log('\nThen "shiftwork run --dry-run" shows the route it would take.');
		}
	} else {
		// The whole queue in one line, before a list that can run to hundreds of lines.
		console.log(`${formatStatusSummary(queueSummary({ tickets, frontier, claims }))}\n`);
		// A ready ticket with no verify gate: said here, before a shift is paid for.
		const manual = (t) => (t.status === "ready-for-agent" || t.status === "claimed") && needsManualCheck(t);
		for (const t of tickets) {
			const mark = ready.has(keyOf(t)) ? "→" : " ";
			const claim = claims.find((c) => keyOf(c.ticket) === keyOf(t));
			const claimInfo = claim ? `  pid ${claim.pid}  age ${formatAge(Date.now() - new Date(claim.at).getTime())}` : "";
			const blocked = t.blockedBy.length ? `  blocked by ${t.blockedBy.join(", ")}` : "";
			console.log(`${mark} ${t.feature}/${t.number}  [${t.status ?? "?"}]  ${t.title ?? ""}${claimInfo}${blocked}${manual(t) ? `  (${NO_VERIFY_MARK})` : ""}`);
		}
		console.log(`\n${ready.size} ready of ${tickets.length} tickets (→ = frontier)`);
		if (tickets.some(manual)) console.log(`(${NO_VERIFY_MARK}): ${NO_VERIFY_HINT}`);
		const paused = new Set(tickets.filter((t) => t.featurePaused).map((t) => t.feature));
		const features = [...new Set(tickets.map((t) => t.feature))].sort();
		for (const feature of features) {
			console.log(`\n${feature}${paused.has(feature) ? "  ⏸ paused" : ""}`);
			console.log(formatTicketsTable(tickets.filter((t) => t.feature === feature)));
		}
	}

	if (claims.length === 0) {
		console.log("\nActive claims: none");
	} else {
		console.log("\nActive claims:");
		for (const c of claims) {
			console.log(`  ${c.ticket.feature}/${c.ticket.number}  pid ${c.pid}  age ${formatAge(Date.now() - new Date(c.at).getTime())}`);
		}
	}

	// Every running shift, across parallel workers and second runner processes.
	const run = await openRunState(dir).read();
	if (run?.live) {
		const workers = run.workers ?? [];
		console.log("\nRunning shifts:");
		if (!workers.length) console.log(`  runner pid ${run.pid} · between tickets`);
		for (const w of workers) {
			const t = w.ticket ?? {};
			console.log(
				`  ${t.feature ?? "?"}/${t.number ?? "?"}  pid ${run.pid}  ${workerLabel(w, "?")} · ${w.model ?? "?"}`,
		);
		}
	}

	// A STOP file ends a run at its first check: said here, where "why does nothing start" is asked.
	if (existsSync(join(dir, "STOP"))) console.log("\nSTOP file in the repo root: a run stops at once while it is there (delete STOP to run)");

	const cooldowns = (await openCooldowns(dir).active()).sort((a, b) => new Date(a.until) - new Date(b.until));
	if (cooldowns.length === 0) {
		console.log("Cooldowns: none");
	} else {
		console.log("Cooldowns:");
		const now = Date.now();
		for (const c of cooldowns) {
			const remaining = Math.max(0, new Date(c.until).getTime() - now);
			console.log(`  ${c.provider} (${c.kind ?? "limit"})  ${remaining > 0 ? `${formatAge(remaining)} remaining` : "expiring"}`);
		}
	}
}

/** `tickets check <feature>`: the planning ticket's verify gate. */
async function tickets(argv) {
	const [subcommand, ...rest] = argv;
	if (subcommand !== "check") {
		console.log(HELP);
		// Bare `tickets` asks for help; anything else is a typo, and a verify gate must not pass on it.
		return subcommand === undefined ? 0 : 1;
	}
	const { positionals, values } = parseArgs({
		args: rest,
		allowPositionals: true,
		options: {
			min: { type: "string" },
			except: { type: "string", multiple: true },
			dir: { type: "string" },
		},
	});
	const feature = positionals[0];
	if (!feature) throw new Error("usage: shiftwork tickets check <feature> [--min <n>] [--except NN] [--dir <path>]");
	const min = values.min === undefined ? 1 : Number(values.min);
	if (!Number.isInteger(min) || min < 1) throw new Error(`--min must be a positive integer, got "${values.min}"`);
	const { checkFeatureTickets, parseExcept, resolveTrackerRoot } = await import("../src/tickets-check.js");
	const except = parseExcept(values.except ?? ["01"]);
	const root = await resolveTrackerRoot({ dir: values.dir });
	// Skills lines are checked against the config's groups; a config that does not load
	// (none at all, or invalid) skips that check rather than failing the gate.
	const skillGroups = await loadConfig(root, process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")).then(
		(config) => config.skillGroups ?? {},
		() => undefined,
	);
	const { ok, problems, ready, asked } = await checkFeatureTickets({ root, feature, min, except, skillGroups });
	if (ok && asked) {
		console.log(`${feature}: plan needs information; no implementation tickets required`);
		return 0;
	}
	if (ok) {
		console.log(`${feature}: ${ready} ready ticket${ready === 1 ? "" : "s"} besides ${except.join(", ")} (need ${min})`);
		return 0;
	}
	for (const problem of problems) console.log(problem);
	return 1;
}

/** `feature pause|resume <feature>`: freeze or thaw one feature (see ../src/feature-pause.js). */
async function feature(argv) {
	const [subcommand, ...rest] = argv;
	if (subcommand !== "pause" && subcommand !== "resume") {
		console.log(HELP);
		return subcommand === undefined ? 0 : 1;
	}
	const { positionals, values } = parseArgs({
		args: rest,
		allowPositionals: true,
		options: { dir: { type: "string" } },
	});
	const name = positionals[0];
	if (!name) throw new Error(`usage: shiftwork feature ${subcommand} <feature> [--dir <path>]`);
	const root = values.dir ?? process.cwd();
	const { featurePauseCommand } = await import("../src/feature-pause.js");
	await featurePauseCommand({ root, action: subcommand, feature: name });
	return 0;
}

function formatAge(ms) {
	if (ms < 1000) return "0s";
	const sec = Math.floor(ms / 1000);
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m`;
	const h = Math.floor(min / 60);
	const remMin = min % 60;
	if (h < 24) return remMin ? `${h}h ${remMin}m` : `${h}h`;
	const d = Math.floor(h / 24);
	const remH = h % 24;
	return remH ? `${d}d ${remH}h` : `${d}d`;
}

/** `github labels [--create]`: check the dark-factory labels exist; `--create` creates the missing ones. */
async function github(argv) {
	const [subcommand, ...rest] = argv;
	if (subcommand !== "labels") {
		console.log(HELP);
		return 1;
	}
	const { values } = parseArgs({
		args: rest,
		options: {
			create: { type: "boolean" },
			dir: { type: "string" },
		},
	});
	const root = values.dir ?? process.cwd();
	const config = await loadConfig(root, process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
	const { githubLabelsCommand } = await import("../src/github-labels.js");
	return githubLabelsCommand({ root, config, create: values.create });
}

/** The review line printed at start: the tier and its scope, or why reviews are off. */
function reviewStartLine(config, noReview) {
	const review = config.review;
	if (review?.enabled) {
		const scope = review.features?.length && review.types?.length
			? `features ${review.features.join(", ")} and types ${review.types.join(", ")}`
			: review.features?.length ? `features ${review.features.join(", ")}` : review.types?.length ? `types ${review.types.join(", ")}` : "every ticket";
		return `shiftwork: review · ${review.tier} for ${scope}`;
	}
	if (noReview) return "shiftwork: review off (--no-review)";
	if (review?.reason) return `shiftwork: review off: ${review.reason}`;
	return "shiftwork: review off (config)";
}

/**
 * The advisor line printed at start, next to the review line (design §4.10): its tier, the advice
 * points that call it and its per-ticket limit, or why it is off. Nothing when the config leaves
 * the advisor off (no block, or `enabled: false`) and no flag turned it off.
 *
 * @param {Record<string, any>} config the run's config (`runConfig`)
 * @param {{ noAdvisor?: boolean, worktrees: boolean }} run `--no-advisor`, and whether tickets run
 *   in worktrees (`worktreesOn`: not under `--no-worktree` or `worktree.enabled: false`, and a git
 *   repo unless `enabled: true`): the advisor's undo needs a ticket's worktree and branch
 * @returns {string | undefined}
 */
function advisorStartLine(config, { noAdvisor, worktrees }) {
	const advisor = config.advisor;
	if (noAdvisor) return "shiftwork: advisor off (--no-advisor)";
	if (advisor?.enabled) {
		if (!worktrees) return "shiftwork: advisor off: needs worktrees";
		if (!advisor.on?.length) return "shiftwork: advisor off: advisor.on names no advice point";
		const scope = [
			...(advisor.features?.length ? [`features ${advisor.features.join(", ")}`] : []),
			...(advisor.types?.length ? [`types ${advisor.types.join(", ")}`] : []),
		];
		// Shadow calls keep their notes out of prompts; outside the sample, advice points are the control arm.
		const arms = [...(advisor.shadow ? ["shadow"] : []), ...(advisor.sample < 1 ? [`sample ${advisor.sample}`] : [])];
		return [`shiftwork: advisor · ${advisor.tier} tier after ${advisor.on.join(", ")}`, ...(scope.length ? [`for ${scope.join(" and ")}`] : []), `at most ${advisor.maxCalls} per ticket`, ...arms].join(" · ");
	}
	if (advisor?.reason) return `shiftwork: advisor off: ${advisor.reason}`;
	return undefined;
}

async function run(argv) {
	const { values } = parseArgs({
		args: argv,
		options: {
			once: { type: "boolean" },
			"dark-factory": { type: "boolean" },
			ticket: { type: "string" },
			"dry-run": { type: "boolean" },
			feature: { type: "string" },
			model: { type: "string" },
			thinking: { type: "string" },
			"max-attempts": { type: "string" },
			parallel: { type: "string" },
			"no-worktree": { type: "boolean" },
			"no-budget": { type: "boolean" },
			"no-limit": { type: "string", multiple: true },
			"no-review": { type: "boolean" },
			"no-focus": { type: "boolean" },
			"no-advisor": { type: "boolean" },
			dir: { type: "string" },
		},
	});
	// --dark-factory watches every issue's feature itself: it cannot work one
	// chosen ticket, one feature, several at once, or only print the route.
	if (values["dark-factory"]) {
		const combined = ["ticket", "feature", "parallel", "dry-run"].find((flag) => values[flag] !== undefined);
		if (combined !== undefined) {
			throw new Error(`--dark-factory cannot be combined with --${combined}`);
		}
	}
	if (values.ticket && (values.feature || values.parallel !== undefined)) {
		throw new Error("--ticket cannot be combined with --feature or --parallel: it works exactly one chosen ticket");
	}
	const root = values.dir ?? process.cwd();
	const loaded = await loadConfig(root, process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
	const { runConfig, startRun } = await import("../src/run-config.js");
	const config = runConfig(loaded, values, { root });
	if ((config.parallel ?? 1) > 1 && values["no-worktree"]) {
		throw new Error("--no-worktree cannot be combined with parallel > 1: every parallel ticket needs its own worktree");
	}

	if (config.unlimited.length) {
		const lifted = config.unlimited.length === Object.keys(LIMIT_NAMES).length ? "all limits" : config.unlimited.map((field) => Object.keys(LIMIT_NAMES).find((name) => LIMIT_NAMES[name] === field)).join(", ");
		console.error(`shiftwork: no budget for ${lifted}: shifts run until the agent stops${config.unlimited.includes("maxCostUsd") ? ", whatever it costs" : ""}`);
	}
	console.log(reviewStartLine(config, values["no-review"]));
	// Whether tickets run in worktrees, by createWorkspace's rule: the advisor's undo needs one (its
	// line and its dry-run column). Unset outside a git repo, the run has no workspace.
	const { worktreesOn } = await import("../src/git.js");
	const worktrees = await worktreesOn(root, config, values["no-worktree"]);
	const advisorLine = advisorStartLine(config, { noAdvisor: values["no-advisor"], worktrees });
	if (advisorLine) console.log(advisorLine);

	if (values["dry-run"]) {
		const { collectDryRunLines } = await import("../src/dry-run.js");
		const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
		// The plan checks its target as the run does: a ticket the run would refuse is refused here, with the same reason and exit code.
		for (const line of await collectDryRunLines(root, { feature: values.feature, ticket: values.ticket, config, agentDir, worktrees })) console.log(line);
		return 0;
	}

	// Failure tickets an earlier version wrote for jobs carried a gate that could pass having run
	// nothing: they get today's before a shift can take one of them.
	if (existsSync(shiftworkPath(root, "jobs.json"))) {
		try {
			const { refreshFailureTickets } = await import("../src/jobs.js");
			for (const path of await refreshFailureTickets(root)) console.log(`shiftwork: ${path}: Verify now re-runs its job item (--item)`);
		} catch {
			// A jobs file that does not load is `shiftwork jobs`' to report, not a reason to stop the run.
		}
	}

	const { createBackend } = await import("../src/backend-registry.js");
	const { createJevClassifier } = await import("../src/jev.js");
	const { createVerify, killRunningVerify } = await import("../src/verify.js");
	const { renderContextGate } = await import("../src/context-gate.js");
	const { installSignalStop, trackShifts } = await import("../src/signal-stop.js");
	const backend = trackShifts(createBackend({ pi: config.pi, claude: config.claude, codex: config.codex, opencode: config.opencode, grok: config.grok, cursor: config.cursor }));
	const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const classifyTicket = createJevClassifier({ config, agentDir });
	const workspace = await createWorkspace(root, config, values["no-worktree"]);
	console.log(`shiftwork: registry · max ${config.maxAttempts} attempts per ticket`);
	if ((config.parallel ?? 1) > 1) console.log(`shiftwork: parallel · up to ${config.parallel} tickets at once`);

	// A signal stops like a STOP file; a second one aborts the shifts, so no agent outlives the runner.
	const signalStop = installSignalStop({ root, abortShifts: () => backend.abortAll(), killVerify: killRunningVerify });
	const tracker = await openRepoTracker(root, config);
	let summary;
	try {
		// One config for either mode: the object runConfig built, this run's flags applied.
		const started = await startRun(values, {
			config,
			root,
			tracker,
			backend,
			verify: createVerify(config),
			contextGate: renderContextGate,
			workspace,
			classifyTicket,
			log: await shiftLogger(root),
			runFrontier,
			darkFactoryRun: async (options) => (await import("../src/dark-factory.js")).darkFactoryRun(options),
		});
		if ("exitCode" in started) return started.exitCode;
		summary = started.summary;
	} finally {
		signalStop.dispose();
	}

	for (const t of summary.resolved) {
		console.log(`✔ ${t.feature}/${t.number} resolved: ${t.reason}`);
		if (t.review?.followUp?.created) console.log(`  ↳ follow-up ${t.review.followUp.feature}/${t.review.followUp.number}: ${t.review.followUp.title}`);
		else if (t.review?.followUp?.chained) console.log(`  ↳ follow-up not filed (a follow-up files none of its own): ${t.review.followUp.title}`);
	}
	for (const t of summary.reopened ?? []) console.log(`✖ ${t.feature}/${t.number} reopened by review: ${t.reason}`);
	for (const t of summary.needsInfo) console.log(`✖ ${t.feature}/${t.number} needs-info: ${t.reason}`);
	if (summary.stoppedReason) console.log(`⚠ Stopped: ${summary.stoppedReason}`);
	if (!summary.resolved.length && !summary.needsInfo.length && !(summary.reopened ?? []).length && !summary.stoppedReason) {
		console.log("Nothing to do: the frontier is empty.");
		// Why, and what would fill it: no tickets, a blocker, a question for a person or a finished queue.
		const { emptyFrontierLines } = await import("../src/queue-summary.js");
		const frame = { tickets: await tracker.list(), frontier: [], claims: await tracker.activeClaims() };
		for (const line of emptyFrontierLines(frame, { feature: values.feature, tracker: await detectTracker(root, config) })) console.log(line);
	}
	return summary.exitCode;
}

/** A git worktree per ticket when root is a git repo, unless disabled (ticket 06): by the rule
 * `worktreesOn` gives the advisor's start line and dry-run column. */
async function createWorkspace(root, config, disabled) {
	const settings = config.worktree ?? {};
	const { createGitWorkspace, isGitRepo, worktreesOn } = await import("../src/git.js");
	if (!(await worktreesOn(root, config, disabled))) return undefined;
	// `enabled: true` counts as worktrees without asking git; outside a git repo the run stops here.
	if (settings.enabled === true && !(await isGitRepo(root))) throw new Error(`worktree.enabled is true but ${root} is not a git repository`);
	return createGitWorkspace({ root, target: settings.target, setup: settings.setup, dir: settings.dir });
}

/**
 * Append every shift event as NDJSON to logs/<feature>/<NN>/attempt-<n>[.<k>].jsonl: a
 * file of this run's own (an earlier run's attempt-<n>.jsonl is left alone), each shift
 * opening with a `start` event that names its backend, model and tier (dashboard.js).
 */
async function shiftLogger(root) {
	const { createShiftLogger } = await import("../src/dashboard.js");
	const log = createShiftLogger(root);
	return (entry) => {
		log(entry);
		const { ticket, event, dual } = entry;
		const who = `${ticket.feature}/${ticket.number}${dual ? `·${dual}` : ""}`;
		if (event.type === "turn") process.stdout.write(`  · ${who} turn (${event.usage.totalTokens} tokens)\n`);
	};
}
