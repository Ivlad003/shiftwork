import { existsSync, readFileSync } from "node:fs";
import { shiftworkPath, validateConfig } from "./core/index.js";

/**
 * The config one `shiftwork run` works with: the loaded config with this run's flags applied,
 * validated. Its one result is what both `runFrontier` and `darkFactoryRun` receive (`startRun`).
 *
 * - `--model`, `--thinking`, `--max-attempts` and `--parallel` replace the config's values.
 * - `--no-budget` and `--no-limit` lift limits (`unlimitedFrom`).
 * - `--no-review` sets `review: false`, `--no-focus` sets `focus: false` and `--no-advisor` sets
 *   `advisor: false` for this run, as the same values in the config would; a ticket line cannot
 *   turn any of them back on.
 * - `workerPrompt` is `.shiftwork/shiftwork-worker.md` under `root`, `advisorInstructions`
 *   `.shiftwork/shiftwork-advisor.md` (appended to `ADVISOR_PROMPT`, never a replacement) and
 *   `focusInstructions` `.shiftwork/shiftwork-focus.md` (appended to `FOCUS_CALL_PROMPT` the same
 *   way, design §3.14), each when it exists.
 *
 * Validating the result again gives the same config.
 *
 * @param {Record<string, unknown>} loaded the config `loadConfig` returned
 * @param {Record<string, unknown>} values the parsed `run` flags
 * @param {{ root: string }} options
 */
export function runConfig(loaded, values, { root }) {
	return validateConfig({
		...loaded,
		model: values.model ?? loaded.model,
		thinking: values.thinking ?? loaded.thinking,
		maxAttempts: values["max-attempts"] ? Number(values["max-attempts"]) : loaded.maxAttempts,
		parallel: values.parallel !== undefined ? Number(values.parallel) : loaded.parallel,
		unlimited: unlimitedFrom(values, loaded.unlimited),
		// `--no-review` turns reviews off for this one run, like `review: false` in the config.
		review: values["no-review"] ? false : loaded.review,
		// `--no-focus` turns focus off for this one run, like `focus: false` in the config.
		focus: values["no-focus"] ? false : loaded.focus,
		// `--no-advisor` turns the advisor off for this one run, like `advisor: false` in the config.
		advisor: values["no-advisor"] ? false : loaded.advisor,
		workerPrompt: readOptional(shiftworkPath(root, "shiftwork-worker.md")),
		advisorInstructions: readOptional(shiftworkPath(root, "shiftwork-advisor.md")),
		focusInstructions: readOptional(shiftworkPath(root, "shiftwork-focus.md")),
	});
}

/**
 * Start one `shiftwork run` on `config`, the one object `runConfig` built: `darkFactoryRun` under
 * `--dark-factory`, else `runFrontier`. Both get that same object, so a flag `runConfig` applied
 * (`--no-review`, `--no-focus`, `--no-advisor`) holds in either mode.
 *
 * @param {Record<string, unknown>} values the parsed `run` flags
 * @param {{ config: Record<string, unknown>, root: string, tracker: unknown, backend: unknown, verify: unknown, contextGate?: unknown, workspace?: unknown, classifyTicket?: unknown, log: (entry: object) => void, runFrontier: (options: Record<string, unknown>) => Promise<object>, darkFactoryRun: (options: Record<string, unknown>) => Promise<number> }} run
 * @returns {Promise<{ exitCode: number } | { summary: object }>} the dark-factory run's exit code, or the frontier run's summary
 */
export async function startRun(values, { config, root, tracker, backend, verify, contextGate, workspace, classifyTicket, log, runFrontier, darkFactoryRun }) {
	const shared = { root, tracker, backend, verify, contextGate, config, workspace, classifyTicket };
	if (values["dark-factory"]) return { exitCode: await darkFactoryRun({ ...shared, shiftLog: log, once: values.once }) };
	return { summary: await runFrontier({ ...shared, log, options: { once: values.once, feature: values.feature, ticket: values.ticket } }) };
}

/** `--no-budget` lifts every limit; `--no-limit tokens,time` (repeatable) adds to the config's `unlimited`. */
export function unlimitedFrom(values, configured) {
	if (values["no-budget"]) return true;
	const named = (values["no-limit"] ?? []).flatMap((list) => list.split(",")).map((s) => s.trim()).filter(Boolean);
	if (!named.length) return configured;
	if (configured === true) return true;
	return [...(Array.isArray(configured) ? configured : []), ...named];
}

function readOptional(path) {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}
