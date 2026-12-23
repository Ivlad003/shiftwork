import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, stat, symlink, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { classifyError } from "./core/index.js";
import { execIn } from "./exec.js";
import { hintLegacySkillsExclude } from "./skills-exclude.js";
import { exitError, runAgent, spawnAgent } from "./spawn-agent.js";

/**
 * OpenCode backend: `opencode run -m <provider/model> --format json --auto <prompt>`.
 * Skills are delivered as symlinks in `.agents/skills/` inside the worktree, excluded from git.
 * The worker prompt is prepended to the prompt.
 * Options: { command?: "opencode", args?: string[], env?: object, timeoutMs?: number }
 */
const SAFETY_TIMEOUT_MS = 3 * 60 * 60_000;

export function createOpencodeBackend(options = {}) {
	const command = options.command ?? "opencode";

	return {
		name: "opencode",
		capabilities: { inPlaceHandoff: false, skills: "links" },

		async probe(model, { timeoutMs = 60_000 } = {}) {
			if (!(await isOnPath(command, options.env))) return false;
			const args = [
				"run",
				"-m",
				model,
				"--format",
				"json",
				"--auto",
				...(options.args ?? []),
				"Reply with exactly: OK",
			];
			const result = await runAgent(command, args, { env: { ...process.env, ...options.env }, timeoutMs });
			const output = `${result.stdout}\n${result.stderr}`;
			return !result.error && result.code === 0 && classifyError(output) === null;
		},

		async startShift({ cwd, route, prompt, systemPrompt }) {
			if (!(await isOnPath(command, options.env))) {
				// The runner knows a missing CLI by the backend's own command name, so a custom path follows it.
				return unavailableShift(command === "opencode" ? "opencode: command not found" : `opencode: command not found (${command})`);
			}

			const preload = await loadPreload(route.skills?.preload ?? []);
			const fullPrompt = [systemPrompt, preload.text, prompt].filter(Boolean).join("\n\n");

			const skillPaths = route.skills?.restricted ? route.skills.paths ?? [] : [];
			const skillsDir = join(cwd, ".agents", "skills");
			const skillLinks = skillPaths.length ? await linkSkills(skillsDir, skillPaths) : [];
			const unexcludeSkills = await excludeSkillsFromGit(cwd, skillLinks);

			const args = ["run", "-m", route.model, "--format", "json", "--auto"];
			args.push(...(options.args ?? []));
			args.push(fullPrompt);

			const queue = eventQueue();
			let stopping = false;
			const timeoutMs = options.timeoutMs ?? SAFETY_TIMEOUT_MS;
			const map = createOpencodeMapper();
			let ended = false;
			let streamError = null;

			const cleanup = async () => {
				for (const link of skillLinks) await unlink(link).catch(() => {});
				unexcludeSkills();
			};

			// close() after the process already ended waits for that ending's cleanup.
			let cleanupDone = null;
			const finish = async (stopReason, errorMessage) => {
				if (queue.closed) return cleanupDone;
				for (const mapped of map.flush()) queue.push(mapped);
				if (errorMessage) queue.push({ type: "error", message: errorMessage });
				if (!ended) queue.push({ type: "end", stopReason });
				queue.close();
				cleanupDone = cleanup();
				await cleanupDone;
			};

			const agent = spawnAgent(command, args, {
				cwd,
				env: { ...process.env, ...options.env },
				// A safety net only: budgets (maxWallMin) end shifts with a handoff long before this.
				timeoutMs,
				onLine(line) {
					if (!line.trim()) return;
					const event = parseJsonLine(line);
					if (!event) return;
					for (const mapped of map(event)) {
						if (mapped.type === "end") ended = true;
						if (mapped.type === "error") streamError = mapped.message;
						queue.push(mapped);
					}
				},
				onError: (error) => finish("error", error.message),
				onClose: ({ code, timedOut }) => {
					if (stopping) return;
					const message = timedOut
						? `opencode timed out after ${Math.round(timeoutMs / 60_000)} min (safety timeout)`
						: code !== 0 ? exitError(streamError, agent.stderrTail() || `opencode exited with code ${code}`) : undefined;
					finish(code === 0 ? "stop" : "error", message);
				},
			});

			return {
				capabilities: { inPlaceHandoff: false, skills: "links" },
				events: queue.iterate(),
				warnings: preload.warnings,
				async abort() {
					stopping = true;
					await agent.kill();
					await finish("aborted").catch(() => {});
				},
				async close() {
					stopping = true;
					await agent.kill();
					await finish("stop").catch(() => {});
				},
			};
		},
	};
}

function parseJsonLine(line) {
	try {
		return JSON.parse(line);
	} catch {
		return null;
	}
}

/**
 * Map OpenCode `--format json` events to ShiftEvents.
 *
 * OpenCode emits one JSON line per stream item. A single assistant message is
 * identified by its `messageID`; it may contain several parts (step_start,
 * tool_use, step_finish, text, ...). We count one turn per assistant message:
 * at its `step_finish`, the only part that has its usage and cost, or at
 * `flush()` with no usage when the stream ended before that part.
 *
 * Recorded fixture (`test/fixtures/opencode-stream.jsonl`) shows:
 * - `step_start` / `step_finish` bracketing a message
 * - `tool_use` carrying a completed tool call
 * - `text` carrying assistant text
 * - `step_finish` carrying `cost` and `tokens` (input, output, reasoning, cache)
 * - `error` carrying `{ type, message }` for failures such as provider limits
 */
export function createOpencodeMapper() {
	const seen = new Set();
	const turnEmitted = new Set();
	function map(event) {
		if (!event || typeof event !== "object") return [];
		const out = [];
		const messageID = event.part?.messageID;
		if (messageID) seen.add(messageID);

		if (event.type === "step_finish" && event.part) {
			const part = event.part;
			if (messageID && !turnEmitted.has(messageID)) {
				turnEmitted.add(messageID);
				const tokens = part.tokens ?? {};
				const cache = tokens.cache ?? {};
				const input = (tokens.input ?? 0) + (cache.read ?? 0) + (cache.write ?? 0);
				const output = (tokens.output ?? 0) + (tokens.reasoning ?? 0);
				// The turn carries the message's cost: a `cost` event beside it would count it twice.
				out.push({ type: "turn", model: undefined, usage: { input, output, totalTokens: input + output }, costUsd: part.cost ?? 0 });
				out.push({ type: "context", tokens: input });
			} else if (typeof part.cost === "number") {
				out.push({ type: "cost", costUsd: part.cost });
			}
		} else if (event.type === "text" && event.part?.text) {
			out.push({ type: "text", text: event.part.text });
		} else if (event.type === "tool_use" && event.part) {
			out.push(toolEvent(event.part.tool, event.part.state?.input));
		} else if (event.type === "error") {
			const message = event.error?.message ?? event.message ?? "opencode error";
			out.push({ type: "error", message });
		}
		return out;
	}
	// A message cut off before its step_finish still counts as a turn; its usage never arrived.
	map.flush = () => {
		const out = [];
		for (const messageID of seen) {
			if (turnEmitted.has(messageID)) continue;
			turnEmitted.add(messageID);
			out.push({ type: "turn", model: undefined, usage: { input: 0, output: 0, totalTokens: 0 }, costUsd: 0 });
		}
		return out;
	};
	return map;
}

const TOOL_INPUT_CHARS = 500;

/** A tool call for the shift log: the shell command, else the file path, else the arguments as
 * JSON — at most 500 chars. `shiftwork reflect` mines these for repeated steps. */
function toolEvent(name, args) {
	const input =
		typeof args === "string"
			? args
			: (args?.command ?? args?.cmd ?? args?.file_path ?? args?.filePath ?? args?.path ?? args?.pattern ?? args?.url ?? (args == null ? "" : JSON.stringify(args)));
	return { type: "tool", name: String(name ?? "tool"), input: String(Array.isArray(input) ? input.join(" ") : input).slice(0, TOOL_INPUT_CHARS) };
}

/** Stateless convenience for single events (tests); prefer createOpencodeMapper for a stream. */
export function mapOpencodeEvent(event) {
	return createOpencodeMapper()(event);
}

/**
 * Link granted skills into `skillsDir`. Whatever is already at a path is the repo's or the user's
 * own (tracked or not, even a link to the same skill: it cannot be told from one of ours): it is
 * left alone and not recorded, so it is never hidden from git nor removed. Returns the links
 * this shift made, to remove when it ends.
 */
async function linkSkills(skillsDir, skillPaths) {
	const links = [];
	await mkdir(skillsDir, { recursive: true });
	for (const skillPath of skillPaths) {
		const target = join(skillsDir, basename(skillPath));
		if (await lstat(target).catch(() => null)) continue;
		try {
			await symlink(skillPath, target);
			links.push(target);
		} catch {
			// EEXIST from a race or an unwritable dir: the skill is not delivered, nothing to clean up.
		}
	}
	return links;
}

/**
 * Hide this shift's skill links from git: one anchored line per link in `info/exclude`, under a
 * marker comment of this shift. That file belongs to the whole repository (every worktree and
 * the user's own checkout), so only the links are named, and a skill the ticket or the user adds
 * beside them stays visible. Returns the function that takes this shift's lines out again;
 * another shift linking the same skill keeps its own lines under its own marker.
 */
async function excludeSkillsFromGit(cwd, links) {
	if (!links.length) return () => {};
	// In a linked worktree `.git` is a file: ask git where info/exclude really lives (the common dir).
	let prefix;
	let excludeFile;
	try {
		const [first, second] = (await execIn(cwd)(["git", "rev-parse", "--show-prefix", "--git-path", "info/exclude"])).split("\n");
		prefix = first;
		excludeFile = resolve(cwd, second);
	} catch {
		return () => {};
	}
	const block = [`# shiftwork shift ${randomUUID()}: skill links, removed when the shift ends`, ...links.map((link) => `/${prefix}.agents/skills/${basename(link)}`)];
	// Read and write with no await between them: parallel shifts edit this one file.
	const read = () => {
		try {
			return readFileSync(excludeFile, "utf8");
		} catch {
			return "";
		}
	};
	mkdirSync(dirname(excludeFile), { recursive: true });
	const text = read();
	// A repo an earlier version worked in still hides the whole folder: said once, removed by `shiftwork migrate`.
	hintLegacySkillsExclude(excludeFile, text);
	writeFileSync(excludeFile, `${text}${!text || text.endsWith("\n") ? "" : "\n"}${block.join("\n")}\n`);
	return () => {
		try {
			const lines = read().split("\n");
			const at = lines.indexOf(block[0]);
			if (at < 0) return;
			let count = 1;
			while (count < block.length && lines[at + count] === block[count]) count++;
			lines.splice(at, count);
			writeFileSync(excludeFile, lines.join("\n"));
		} catch {
			// The repository is gone or read-only: nothing to tidy.
		}
	};
}

async function isOnPath(command, env) {
	try {
		// The command is an argument, not shell text: a path with a space stays one word.
		execFileSync("sh", ["-c", 'command -v "$1"', "sh", command], { stdio: "ignore", env: env ? { ...process.env, ...env } : process.env });
		return true;
	} catch {
		return false;
	}
}

function unavailableShift(reason) {
	const events = eventQueue();
	events.push({ type: "error", message: reason });
	events.push({ type: "end", stopReason: "error" });
	events.close();
	return {
		capabilities: { inPlaceHandoff: false, skills: "links" },
		events: events.iterate(),
		warnings: [`OpenCode backend not available: ${reason}`],
		async abort() {},
		async close() {},
	};
}

async function loadPreload(preloadPaths) {
	const warnings = [];
	const bodies = [];
	for (const skillPath of preloadPaths) {
		const file = await skillFile(skillPath).catch(() => {
			warnings.push(`missing skill path: ${skillPath}`);
			return null;
		});
		if (!file) continue;
		try {
			bodies.push(`<!-- Preloaded skill: ${file} -->\n${await readFile(file, "utf8")}`);
		} catch {
			warnings.push(`missing skill path: ${skillPath}`);
		}
	}
	return { text: bodies.join("\n\n"), warnings };
}

async function skillFile(skillPath) {
	const info = await stat(skillPath);
	return info.isDirectory() ? join(skillPath, "SKILL.md") : skillPath;
}

function eventQueue() {
	const items = [];
	let wake = null;
	const q = {
		closed: false,
		push(item) {
			if (q.closed) return;
			items.push(item);
			wake?.();
		},
		close() {
			q.closed = true;
			wake?.();
		},
		async *iterate() {
			for (;;) {
				if (items.length) {
					yield items.shift();
					continue;
				}
				if (q.closed) return;
				await new Promise((resolve) => {
					wake = resolve;
				});
				wake = null;
			}
		},
	};
	return q;
}
