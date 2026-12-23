import { spawn } from "node:child_process";
import { registerChild } from "./signal-stop.js";

/** The most characters of a render's output that are read; a longer answer is not a rule set. */
const MAX_OUTPUT = 1_000_000;
/** The most characters of stderr a failure's reason is taken from. */
const MAX_STDERR = 2000;

/**
 * The arguments a render is run with, after the configured command:
 * `render <skill> --json --task <task> --files <a,b> --set <key>=<value> …`. `--files` is left
 * out when no file is known. The task and the files are arguments, never shell text.
 *
 * @param {{ skill: string, task?: string, files?: string[], facts?: Record<string, string> }} request
 * @returns {string[]}
 */
export function renderArgs({ skill, task = "", files = [], facts = {} }) {
	return [
		"render",
		skill,
		"--json",
		"--task",
		task,
		...(files.length ? ["--files", files.join(",")] : []),
		...Object.entries(facts).flatMap(([key, value]) => ["--set", `${key}=${value}`]),
	];
}

/**
 * The runner's context-gate render (`runFrontier`'s `contextGate`): runs `command` with
 * {@link renderArgs} in `cwd`, without a shell and in its own process group, and reads one JSON
 * object from its stdout: `{ text, included?, skipped?, error? }`.
 *
 * - Throws, with the reason, when the command cannot start, runs longer than `timeoutMs`, exits
 *   with a code other than 0, or prints something that is not such an object. The runner then
 *   leaves the skill's loader preloaded.
 * - `GATE_NO_LOG=1` is set for the command: its own adoption log counts renders an agent asked
 *   for, and must not appear as a new file in the ticket's worktree.
 *
 * @param {{ skill: string, task?: string, files?: string[], facts?: Record<string, string>, cwd: string, command: string[], timeoutMs: number }} request
 * @returns {Promise<{ text: string, included?: string[], skipped?: { id: string, why?: string }[], error?: string }>}
 */
export function renderContextGate({ cwd, command, timeoutMs, ...request }) {
	return new Promise((resolve, reject) => {
		const [program, ...first] = command;
		const child = spawn(program, [...first, ...renderArgs(request)], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
			env: { ...process.env, GATE_NO_LOG: "1" },
		});
		const unregister = registerChild(child.pid);
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let done = false;
		const killGroup = () => {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup();
		}, timeoutMs);
		const finish = (error, value) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			unregister();
			if (error) reject(error);
			else resolve(value);
		};
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			if (stdout.length < MAX_OUTPUT) stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr = (stderr + chunk).slice(-MAX_STDERR);
		});
		child.on("error", (error) => finish(new Error(`could not start \`${command.join(" ")}\`: ${error.message}`)));
		child.on("close", (code, signal) => {
			if (timedOut) return finish(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s (contextGate.timeoutSec)`));
			if (code !== 0) {
				const said = stderr.split("\n").find((line) => line.trim());
				return finish(new Error(said ? said.trim() : `\`${command.join(" ")} render\` ended with ${signal ?? `code ${code}`}`));
			}
			let answer;
			try {
				answer = JSON.parse(stdout);
			} catch {
				return finish(new Error(`\`${command.join(" ")} render --json\` did not print JSON`));
			}
			if (answer === null || typeof answer !== "object" || typeof answer.text !== "string") {
				return finish(new Error(`\`${command.join(" ")} render --json\` printed no "text"`));
			}
			finish(null, {
				text: answer.text,
				included: Array.isArray(answer.included) ? answer.included.filter((id) => typeof id === "string") : [],
				skipped: Array.isArray(answer.skipped) ? answer.skipped.filter((part) => typeof part?.id === "string") : [],
				...(typeof answer.error === "string" && answer.error ? { error: answer.error } : {}),
			});
		});
	});
}
