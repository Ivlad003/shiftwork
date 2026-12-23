import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classifyError } from "./core/index.js";
import { registerChild } from "./signal-stop.js";
import { runAgent } from "./spawn-agent.js";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/**
 * Find the pi installation to drive: an explicit root (`pi.root`), the package resolvable
 * from here, the `pi` on PATH (an npm bin, or the managed installer's shell launcher), or
 * a managed install in the pi agent dir. Returns { root, cli, index, version }.
 * `resolvePackage`, `which`, `env` and `home` are injectable for tests.
 */
export function locatePi({
	root,
	env = process.env,
	home = homedir(),
	resolvePackage = () => fileURLToPath(import.meta.resolve(PI_PACKAGE)),
	which = () => execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim(),
} = {}) {
	const candidates = [];
	if (root) candidates.push(root);
	try {
		candidates.push(packageRootOf(resolvePackage()));
	} catch {}
	try {
		const bin = which();
		if (bin) {
			const real = realpathSync(bin);
			// A managed install puts a shell launcher at <agentDir>/bin/pi.
			candidates.push(packageRootOf(real) ?? managedPiRoot(join(dirname(dirname(real)), "install")));
		}
	} catch {}
	const agentDir = env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent");
	if (env.PI_MANAGED_INSTALL_ROOT) candidates.push(managedPiRoot(env.PI_MANAGED_INSTALL_ROOT));
	candidates.push(managedPiRoot(join(agentDir, "install")));
	for (const candidate of candidates.filter(Boolean)) {
		const pkg = join(candidate, "package.json");
		if (!existsSync(pkg)) continue;
		const manifest = JSON.parse(readFileSync(pkg, "utf8"));
		if (manifest.name !== PI_PACKAGE) continue;
		const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
		return { root: candidate, cli: join(candidate, bin), index: join(candidate, "dist", "index.js"), version: manifest.version };
	}
	throw new Error(`pi not found: install it (https://pi.dev or "npm i -g ${PI_PACKAGE}") or set pi.root in .shiftwork/shiftwork.json`);
}

/** The pi package of a managed install's current release: <install>/releases/<current-version>/node_modules/<pi>. */
function managedPiRoot(installRoot) {
	try {
		const version = readFileSync(join(installRoot, "current-version"), "utf8").trim();
		if (!version || version.includes("/") || version.startsWith(".")) return undefined;
		return join(installRoot, "releases", version, "node_modules", ...PI_PACKAGE.split("/"));
	} catch {
		return undefined;
	}
}

/** The `provider/model` refs in `pi --list-models` output (a header row, then one model per row). */
export function parseModelList(text) {
	const refs = new Set();
	for (const line of String(text ?? "").split("\n")) {
		const [provider, model] = line.trim().split(/\s+/);
		if (!provider || !model || provider === "provider" || /:$/.test(provider)) continue;
		refs.add(`${provider}/${model}`);
	}
	return refs;
}

function packageRootOf(file) {
	for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
		if (existsSync(join(dir, "package.json"))) {
			const name = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
			if (name === PI_PACKAGE) return dir;
		}
	}
	return undefined;
}

/**
 * The pi backend: every shift is a fresh `pi --mode rpc --no-session` process (ADR-0002).
 * The user's global pi extensions (widgets, MCP, provider add-ons) are not loaded into a shift:
 * pi runs with `--no-extensions`, which keeps explicit `-e <path>` in `args` working. The
 * Shiftwork's own pi extension (`src/pi`) is not needed in a worker (the runner already restricts skills per
 * route). With the default `isolateExtensions: "auto"`, a model pi does not list without its
 * extensions (a provider an extension registers) runs with them loaded; `true` always isolates,
 * `false` never does.
 * Options: { root?, args?: string[], env?: object, timeoutMs?, isolateExtensions?: "auto" | boolean = "auto",
 * RpcClient? } — `RpcClient` replaces the located pi's client class (a test seam).
 */
export function createPiBackend(options = {}) {
	const pi = locatePi({ root: options.root });
	const mode = options.isolateExtensions ?? "auto";
	let RpcClient = options.RpcClient;
	// `pi --no-extensions --list-models`, read once per backend: the models a shift can use isolated.
	let builtin;
	const builtinModels = () =>
		(builtin ??= runAgent(process.execPath, [pi.cli, "--no-extensions", ...(options.args ?? []), "--list-models"], {
			env: { ...process.env, ...options.env },
			timeoutMs: 60_000,
		}).then(
			(result) => (result.code === 0 ? parseModelList(`${result.stdout}\n${result.stderr}`) : null),
			() => null,
		));
	/** The isolation flags for `model`. Unknown (the list failed): extensions load, as pi does by default. */
	const isolation = async (model) => {
		if (mode === false) return [];
		if (mode === true) return ["--no-extensions"];
		const listed = await builtinModels();
		return listed?.has(model) ? ["--no-extensions"] : [];
	};

	return {
		name: "pi",
		pi,

		/**
		 * Availability check before a ticket: one tiny `pi -p` request to `model`.
		 * True when pi exits cleanly and prints no provider limit.
		 */
		async probe(model, { timeoutMs = 60_000 } = {}) {
			const args = [pi.cli, "-p", "--no-session", "-ns", "-nc", ...(await isolation(model)), "--model", model, "--thinking", "off", ...(options.args ?? []), "Reply with exactly: OK"];
			const result = await runAgent(process.execPath, args, { env: { ...process.env, ...options.env }, timeoutMs });
			return !result.error && result.code === 0 && classifyError(`${result.stdout}\n${result.stderr}`) === null;
		},
		async startShift({ cwd, route, prompt, systemPrompt }) {
			RpcClient ??= (await import(pathToFileURL(pi.index).href)).RpcClient;
			const dir = await mkdtemp(join(tmpdir(), "shiftwork-shift-"));
			const promptFile = join(dir, "system.md");
			const preload = await loadPreload(route.skills?.preload ?? []);
			const fullSystemPrompt = [systemPrompt, preload.text].filter(Boolean).join("\n\n");
			await writeFile(promptFile, fullSystemPrompt ?? "");

			const args = ["--no-session", "--approve", ...(await isolation(route.model)), "--append-system-prompt", promptFile];
			if (route.thinking) args.push("--thinking", route.thinking);
			if (route.skills?.restricted) {
				args.push("-ns");
				for (const skillPath of route.skills.paths) args.push("--skill", skillPath);
			}
			args.push(...(options.args ?? []));
			const client = new RpcClient({ cliPath: pi.cli, cwd, env: options.env, model: route.model, args });

			const queue = eventQueue();
			let epoch = 0;
			// The swap in flight, or the compaction before it, if any: a settle's `end` read meanwhile
			// waits for it (see `events`).
			let swap = null;
			// pi's model list, read once when the shift starts (see `contextWindow`).
			let availableModels = [];
			// Settles seen and pi runs started (a prompt answered "started"): fewer settles than runs
			// means a run is still going. `staleSettle` is the number of an old run's settle that came
			// after a swap moved the epoch (see `swapModel`); 0 when there is none.
			let settles = 0;
			let startedRuns = 0;
			let staleSettle = 0;
			const finish = async (stopReason) => {
				if (queue.closed) return;
				// `final`: the shift's own end (stop, abort, exit, timeout), never an old model's settle.
				queue.push({ type: "end", stopReason, final: true });
				queue.close();
				clearTimeout(timer);
				await client.stop().catch(() => {});
				await rm(dir, { recursive: true, force: true });
			};
			// A safety net only: budgets (maxWallMin) end shifts with a handoff long before this.
			const timeoutMs = options.timeoutMs ?? 3 * 60 * 60_000;
			const timer = setTimeout(() => {
				queue.push({ type: "error", message: `shift timed out after ${Math.round(timeoutMs / 60_000)} min (safety timeout)` });
				client.abort().catch(() => {});
				finish("timeout");
			}, timeoutMs);

			let lastStop = null;
			client.onEvent((event) => {
				for (const raw of piRawEvents(event)) queue.push(raw);
				for (const mapped of mapPiEvent(event)) {
					if (mapped.type === "turn") lastStop = mapped.stopReason;
					queue.push(mapped);
				}
				// Context fill for budgets (maxContextPct): pi reports it through session stats.
				if (event.type === "message_end" && event.message?.role === "assistant") {
					client
						.getSessionStats()
						.then((stats) => {
							const usage = stats.contextUsage;
							if (usage?.percent != null) queue.push({ type: "context", percent: usage.percent, tokens: usage.tokens, contextWindow: usage.contextWindow });
						})
						.catch(() => {});
				}
				// Keep the process alive after settle so set_model + a follow-up prompt can continue the same shift.
				if (event.type === "agent_settled") {
					settles += 1;
					queue.push({ type: "end", stopReason: lastStop === "error" ? "error" : (lastStop ?? "stop"), epoch, seq: settles });
				}
			});

			try {
				await client.start();
				// Unexpected exit of the pi process ends the shift instead of hanging it.
				// RpcClient spawns pi itself (not detached): register it so a forced signal stop kills it.
				const unregister = registerChild(client.process?.pid);
				client.process?.once("exit", (code) => {
					unregister();
					if (!queue.closed) queue.push(piError(`pi exited with code ${code}: ${client.getStderr().slice(-500)}`));
					finish("error");
				});
				const models = client.getAvailableModels().catch(() => []);
				const disposition = await client.prompt(prompt);
				if (disposition === "started") startedRuns += 1;
				availableModels = (await models) ?? [];
				if (disposition === "handled") finish("stop");
			} catch (error) {
				queue.push(piError(error.message));
				await finish("error");
			}

			return {
				capabilities: { inPlaceHandoff: true },
				events: (async function* () {
					for await (const event of queue.iterate()) {
						if (event.type === "end" && !event.final) {
							// A reader can be waiting while a swap runs (the runner's wall-clock path), so a
							// settle is judged only once the swap (and a compaction before it) has moved the
							// epoch, or failed and left it. An old run's settle that came after the epoch moved
							// is dropped by its number.
							while (swap) await swap.catch(() => {});
							if (event.epoch < epoch || event.seq === staleSettle) continue;
						}
						if (event.type === "end") {
							yield { type: "end", stopReason: event.stopReason };
						} else {
							yield event;
						}
					}
				})(),
				warnings: preload.warnings,
				steer: (text) => client.steer(text),
				async abort() {
					await client.abort().catch(() => {});
					await finish("aborted");
				},
				async close() {
					await finish(lastStop === "error" ? "error" : (lastStop ?? "stop"));
				},
				/**
				 * Continue this shift on `model`. The epoch moves only once the model and thinking level
				 * are set: a settle that arrives while they are being set belongs to the old model, so its
				 * `end` is dropped and the shift goes on. The events hold such an `end` until the swap is
				 * done, even when a reader is already waiting for it. The continue text is a prompt with
				 * streaming behaviour "followUp": queued while pi streams, and a new pi run when pi has
				 * already settled (a bare `follow_up` would only queue then, and the shift would sit idle).
				 *
				 * The old run can also settle during the continue prompt's own round trip, after the epoch
				 * moved: pi takes the prompt once it has emitted `agent_settled`, then answers "started".
				 * So when a run was still going as the epoch moved and the prompt started a new one, the
				 * first settle after the move is the old run's, and its `end` is dropped by number. The
				 * number is taken before the prompt: its answer can come after the new run's own settle.
				 */
				async swapModel(model, thinking) {
					const slash = model.indexOf("/");
					const provider = slash === -1 ? model : model.slice(0, slash);
					const modelId = slash === -1 ? model : model.slice(slash + 1);
					const current = (async () => {
						await client.setModel(provider, modelId);
						if (thinking) await client.setThinkingLevel(thinking);
						// No await from here to the prompt: these three read the same moment.
						const wasRunning = settles < startedRuns;
						epoch += 1;
						const firstAfter = settles + 1;
						const disposition = await client.prompt("Continue the ticket. The model has been swapped; read the ticket's Comments for the handoff.", undefined, "followUp");
						if (disposition === "started") {
							startedRuns += 1;
							if (wasRunning) staleSettle = firstAfter;
						}
						// An extension that takes the text while pi is idle starts no run, so no settle would
						// come; the runner falls back to a fresh handoff on the throw.
						if (disposition === "handled" && settles >= startedRuns) throw new Error("pi handled the continue prompt without starting a run");
					})();
					swap = current;
					try {
						await current;
					} finally {
						if (swap === current) swap = null;
					}
				},
				/**
				 * Compact pi's context before a swap. pi aborts the run first, so every settle up to the
				 * compaction's end belongs to the old run: the compaction holds a settle's `end` as a swap
				 * does, and the epoch moves once it resolves. The runner compacts only right before
				 * `swapModel`, or falls back to a fresh handoff, whose abort gives the shift its own end.
				 */
				async compact(instructions) {
					const current = client.compact(instructions).then((result) => {
						epoch += 1;
						return result;
					});
					swap = current;
					try {
						return await current;
					} finally {
						if (swap === current) swap = null;
					}
				},
				/**
				 * The context window pi gives `model`, from the list read when the shift started. No
				 * round trip: the runner asks between its wall-clock tick and the swap, and a settle that
				 * landed in such a round trip would reach a waiting reader as the shift's end.
				 */
				async contextWindow(model) {
					const slash = model.indexOf("/");
					const provider = slash === -1 ? model : model.slice(0, slash);
					const id = slash === -1 ? model : model.slice(slash + 1);
					return availableModels.find((m) => m.provider === provider && m.id === id)?.contextWindow;
				},
				client,
			};
		},
	};
}

/** Map one pi JSON event to Shiftwork ShiftEvents. Exported for tests. */
export function mapPiEvent(event) {
	if (event.type === "tool_execution_start") return [toolEvent(event.toolName, event.args)];
	if (event.type !== "message_end" || event.message?.role !== "assistant") return [];
	const message = event.message;
	const usage = message.usage ?? {};
	const out = [
		{
			type: "turn",
			model: message.model,
			stopReason: message.stopReason,
			usage: { input: usage.input ?? 0, output: usage.output ?? 0, totalTokens: usage.totalTokens ?? 0 },
			costUsd: usage.cost?.total ?? 0,
		},
	];
	const text = (message.content ?? [])
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	if (text) out.push({ type: "text", text });
	if (message.stopReason === "error") out.push(piError(message.errorMessage ?? "provider error"));
	return out;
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

const AUTH_ERROR = /no api key found/i;

/**
 * A pi error event. `kind: "auth"` marks a missing credential ("No API key found for <provider>"):
 * not a provider limit to cool down, but a model this machine cannot use, so the runner can skip
 * it. The message is pi's, unchanged.
 */
function piError(message) {
	return AUTH_ERROR.test(message) ? { type: "error", message, kind: "auth" } : { type: "error", message };
}

const EXTENSION_ERROR_CHARS = 500;

/**
 * The `raw` events a pi RPC event becomes. Extension UI requests (widgets, status lines,
 * notifications) are dropped: nobody answers them in a shift and they bloat logs. An extension
 * error is kept, compact. Exported for tests.
 */
export function piRawEvents(event) {
	if (event?.type === "extension_ui_request") return [];
	if (event?.type === "extension_error") {
		const { extensionPath, event: hook, error } = event;
		return [{ type: "raw", event: { type: "extension_error", extensionPath, event: hook, error: String(error ?? "").slice(0, EXTENSION_ERROR_CHARS) } }];
	}
	return [{ type: "raw", event }];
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
