import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { namedPaths, normalizeHead } from "./focus.js";
import { failureReason } from "./redact.js";
import { skillName } from "./skills.js";

/** The most files a render is asked about: the branch's changed files first, then what the ticket names. */
export const MAX_GATE_FILES = 40;

/** The most characters of ticket text a render gets as its task. */
export const MAX_GATE_TASK = 4000;
const SHELL_WORD = /^[\w.\/:@+-]+$/;

/** The most characters of a failed render's reason in a report line. */
const MAX_REASON = 160;

/** Focus pointers that are code to read; a blocker, an ADR and the vocabulary are not what a rule is about. */
const FILE_POINTERS = new Set(["named", "symbol", "call"]);

/**
 * The ticket lines the runner reads for itself (`**Verify:** npm test`, bold or plain): how the
 * ticket is run, never what the work is about. `**What to build:**` is not one of them.
 */
const RUNNER_LINE = /^[ \t]*(?:\*\*)?(?:Status|Type|Model|Skills|Budget|Verify|Frozen|Focus|Advisor|Dual|Blocked by):(?:\*\*)?[^\n]*(?:\n|$)/gim;

/**
 * The context-gate skills among a route's preloaded skills: the sources `contextGate.skills`
 * names whose path the route preloads, in the order the config names them. None with the block
 * off or absent. A named source the route only grants, without preloading it, is not listed: the
 * shift gets its loader as a skill and renders the rules itself.
 *
 * @param {{ contextGate?: { enabled?: boolean, skills?: string[] }, skillSources?: Record<string, string> } & Record<string, unknown>} config
 * @param {{ skills?: { preload?: string[] } } | undefined} route
 * @returns {{ source: string, path: string }[]}
 */
export function contextGateSources(config, route) {
	const block = config?.contextGate;
	if (!block?.enabled) return [];
	const preload = route?.skills?.preload ?? [];
	const sources = [];
	for (const source of block.skills ?? []) {
		const path = config.skillSources?.[source];
		if (typeof path === "string" && preload.includes(path)) sources.push({ source, path });
	}
	return sources;
}

/**
 * What a render is asked: the ticket as its task, the files the work is known to touch, and the
 * facts only the runner knows.
 *
 * - `task`: the ticket's title and its head (`normalizeHead`) without the lines the runner reads
 *   for itself (`**Verify:** npm test` must not read as a ticket about tests), at most 4000
 *   characters.
 * - `files`, root-relative, at most 40, each once: `changed` (the files the ticket's branch
 *   already changed: a retry or a handoff knows them), then the paths that text names
 *   (`namedPaths`), then the focus pointers that are code (`named`, `symbol`, `call`). A path
 *   that is absolute or under `.scratch/` is left out.
 * - `facts`: `runner` (`shiftwork`), `type`, `tier`, `backend`, `provider`, `model`, `attempt`,
 *   `feature`, and `dual` for a dual-shift candidate; a fact without a value is left out.
 *
 * @param {{ ticket: { feature?: string, number?: string, title?: string }, head?: string, root: string, route?: Record<string, unknown>, attempt?: number, changed?: string[], focus?: { pointers?: { kind: string, path: string }[] } | null, dual?: string }} o
 * @returns {{ task: string, files: string[], facts: Record<string, string> }}
 */
export function contextGateRequest({ ticket, head = "", root, route = {}, attempt, changed = [], focus, dual }) {
	const body = normalizeHead(head).replace(RUNNER_LINE, "").replace(/\n{3,}/g, "\n\n").trim();
	const title = String(ticket?.title ?? "").trim();
	const task = [body.includes(title) ? "" : title, body].filter(Boolean).join("\n\n").slice(0, MAX_GATE_TASK);

	const files = [];
	const add = (path) => {
		if (typeof path !== "string" || path === "" || isAbsolute(path)) return;
		const clean = path.split("\\").join("/").replace(/^\.\//, "");
		if (clean.startsWith("../") || clean === ".scratch" || clean.startsWith(".scratch/")) return;
		if (files.length < MAX_GATE_FILES && !files.includes(clean)) files.push(clean);
	};
	for (const path of changed) add(path);
	// From the same text as the task: a file a `Verify` or `Frozen` line names is not what the work is about.
	for (const path of namedPaths(body, root).paths) add(path);
	for (const pointer of focus?.pointers ?? []) if (FILE_POINTERS.has(pointer.kind)) add(pointer.path);

	const facts = {};
	const known = {
		runner: "shiftwork",
		type: route.type,
		tier: route.tier,
		backend: route.backend,
		provider: route.provider,
		model: route.model,
		attempt,
		feature: ticket?.feature,
		dual,
	};
	for (const [key, value] of Object.entries(known)) {
		if (value !== undefined && value !== null && String(value) !== "") facts[key] = String(value);
	}
	return { task, files, facts };
}

/**
 * A render's rules as the preloaded text of a shift: a heading, one paragraph on what they were
 * assembled from (so the shift knows which files they cover and which parts were left out),
 * the rules, and the command that gets the rules for files outside that list.
 *
 * @param {{ skill: string, ticket: { feature?: string, number?: string }, result: { text: string, included?: string[], skipped?: { id: string }[], error?: string }, files: string[], command: string[], facts?: Record<string, string> }} o
 */
export function formatContextGate({ skill, ticket, result, files, command, facts = {} }) {
	// The shift's own render gets the runner's facts too, or it would assemble another selection
	// (no `type=bug` part). A value that is not a plain word stays out of a line meant for a shell.
	const sets = Object.entries(facts)
		.filter(([key, value]) => SHELL_WORD.test(key) && SHELL_WORD.test(String(value)))
		.map(([key, value]) => ` --set ${key}=${value}`)
		.join("");
	const shown = files.slice(0, 8).join(", ") + (files.length > 8 ? ` and ${files.length - 8} more` : "");
	const included = result.included ?? [];
	const skipped = (result.skipped ?? []).map((part) => part.id).filter(Boolean);
	const about = result.error
		? `The context gate could not assemble \`${skill}\` for ticket ${ticket.feature}/${ticket.number}, so this is its whole rule set, not a selection.`
		: [
				`Assembled by the context gate for ticket ${ticket.feature}/${ticket.number}`,
				files.length ? `, for these files: ${shown}.` : ", with no files known yet: only the parts that apply to every task are here.",
				included.length ? ` Parts: ${included.join(", ")}.` : "",
				skipped.length ? ` Left out, since they are about other files or tasks: ${skipped.join(", ")}.` : "",
			].join("");
	return [
		`# Rules for this ticket: ${skill}`,
		about,
		result.text.trim(),
		"---",
		`When your work reaches code outside that list, get the rules for it before you change it: \`${[...command, "render", skill].join(" ")} --task "<the task in one sentence>" --files <paths, comma-separated>${sets}\`. The ticket and other files under \`.scratch/\` need no rules.`,
	].join("\n\n");
}

/**
 * The `- Context gate:` report line of a shift's renders: per skill `<skill>: <parts>
 * (<n> files, <n> chars)`, `<skill>: whole rule set (<reason>)` for the gate's own fallback, or
 * `<skill>: failed (<reason>), loader preloaded`. None when nothing was rendered.
 *
 * @param {{ skill: string, ok: boolean, included?: string[], files?: number, chars?: number, error?: string }[]} outcomes
 * @returns {string[]}
 */
export function contextGateLines(outcomes) {
	if (!outcomes?.length) return [];
	const one = (o) => {
		if (!o.ok) return `${o.skill}: failed (${o.error}), loader preloaded`;
		if (o.error) return `${o.skill}: whole rule set (${o.error})`;
		const parts = o.included?.length ? o.included.join(", ") : "base rules only";
		return `${o.skill}: ${parts} (${o.files} ${o.files === 1 ? "file" : "files"}, ${o.chars} chars)`;
	};
	return [`- Context gate: ${outcomes.map(one).join("; ")}`];
}

/** Where a shift's rendered rules are kept: the runner's own, outside the repo and its worktrees. */
function renderedPath(root, ticket, source, dual) {
	const safe = (text) => String(text ?? "").replace(/[^\w.-]+/g, "_");
	const repo = createHash("sha1").update(resolve(root)).digest("hex").slice(0, 8);
	const name = [ticket.feature, ticket.number, dual, source].filter(Boolean).map(safe).join("-");
	return join(tmpdir(), "shiftwork-context-gate", repo, `${name}.md`);
}

/**
 * A shift's route with its context-gate skills rendered for the ticket (docs/guide.md, "Rules
 * assembled per ticket"): each preloaded skill source `contextGate.skills` names is rendered by
 * `render` in the shift's working tree, written to a file of the runner's own, and that file
 * takes the loader's place among the route's preloaded paths. Every backend then pastes the
 * rules themselves where it pasted the loader.
 *
 * - Nothing to do (the block off, no `render`, no such source preloaded) gives the route as it
 *   was and no lines.
 * - Fails open, per skill: a render that throws, gives no text or gives more than
 *   `contextGate.maxChars` leaves that skill's loader preloaded, and the shift renders the rules
 *   itself as it would without the runner. It never stops a shift.
 * - The granted skill list is unchanged: the loader stays a skill of the shift, so it can render
 *   again for files it reaches later.
 *
 * @param {{ root: string, cwd?: string, ticket: object, head?: string, config: Record<string, unknown>, route: object, attempt?: number, changed?: string[], focus?: object | null, dual?: string, render?: (request: object) => Promise<object>, log?: (event: object) => void }} o
 * @returns {Promise<{ route: object, lines: string[] }>}
 */
export async function applyContextGate({ root, cwd = root, ticket, head, config, route, attempt, changed = [], focus, dual, render, log = () => {} }) {
	const sources = typeof render === "function" ? contextGateSources(config, route) : [];
	if (sources.length === 0) return { route, lines: [] };
	// A config the runner was given unvalidated still works: the block's defaults, as `validateConfig` fills them.
	const block = config.contextGate;
	const command = typeof block.command === "string" ? block.command.split(/\s+/).filter(Boolean) : (block.command ?? ["node", "gate.mjs"]);
	const timeoutMs = (block.timeoutSec ?? 20) * 1000;
	const maxChars = block.maxChars ?? 20000;
	const request = contextGateRequest({ ticket, head, root, route, attempt, changed, focus, dual });
	const swapped = new Map();
	const outcomes = [];
	for (const { source, path } of sources) {
		let skill = source;
		try {
			skill = await skillName(resolve(root, path));
			const result = await render({ skill, ...request, cwd, command, timeoutMs });
			if (typeof result?.text !== "string" || result.text.trim() === "") throw new Error(result?.error ? String(result.error) : "the render gave no rules");
			const text = formatContextGate({ skill, ticket, result, files: request.files, command, facts: request.facts });
			if (text.length > maxChars) throw new Error(`${text.length} characters, over contextGate.maxChars (${maxChars})`);
			const file = renderedPath(root, ticket, source, dual);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, `${text}\n`);
			swapped.set(path, file);
			const error = result.error ? failureReason(result.error, root, { max: MAX_REASON }) : undefined;
			outcomes.push({ source, skill, ok: true, included: result.included ?? [], files: request.files.length, chars: text.length, ...(error ? { error } : {}) });
		} catch (error) {
			outcomes.push({ source, skill, ok: false, error: failureReason(error, root, { max: MAX_REASON }) });
		}
		log({ type: "context-gate", ...outcomes.at(-1) });
	}
	const lines = contextGateLines(outcomes);
	if (swapped.size === 0) return { route, lines };
	const preload = route.skills.preload.map((path) => swapped.get(path) ?? path);
	return { route: { ...route, skills: { ...route.skills, preload } }, lines };
}
