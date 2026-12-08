import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { createPiBackend, locatePi, mapPiEvent, parseModelList, piRawEvents } from "../src/pi-backend.js";

const fixture = fileURLToPath(new URL("./fixtures/scripted-provider.ts", import.meta.url));

async function shiftWith(script) {
	const cwd = await mkdtemp(join(tmpdir(), "sw-pi-"));
	const agentDir = await mkdtemp(join(tmpdir(), "sw-pi-home-"));
	const backend = createPiBackend({
		args: ["--offline", "-ns", "-ne", "-e", fixture],
		env: { PI_CODING_AGENT_DIR: agentDir, SHIFTWORK_SCRIPT: JSON.stringify(script) },
		timeoutMs: 60_000,
	});
	const shift = await backend.startShift({
		cwd,
		route: { model: "scripted/s1", thinking: "off" },
		prompt: "Do the ticket.",
		systemPrompt: "You are a test worker.",
	});
	const events = [];
	for await (const event of shift.events) {
		if (event.type !== "raw") events.push(event);
		if (event.type === "end") break;
	}
	await shift.close?.();
	return { cwd, events, shift };
}

test("a real pi shift runs tools and maps events to turns, text and end", { timeout: 90_000 }, async () => {
	const { cwd, events } = await shiftWith([
		{ tool: { name: "write", args: { path: "done.txt", content: "ok\n" } } },
		{ text: "Finished the ticket." },
	]);

	assert.equal(await readFile(join(cwd, "done.txt"), "utf8"), "ok\n");
	assert.equal(events.filter((e) => e.type === "turn").length, 2);
	assert.ok(events.some((e) => e.type === "text" && e.text.includes("Finished the ticket.")));
	assert.deepEqual(events.at(-1), { type: "end", stopReason: "stop" });
	const context = events.filter((e) => e.type === "context");
	assert.ok(context.length >= 1, "context fill is reported for maxContextPct budgets");
	assert.ok(context[0].percent > 0 && context[0].percent < 100);
});

test("a provider error in a real pi shift becomes an error event and ends the shift", { timeout: 90_000 }, async () => {
	const { events } = await shiftWith([{ error: "429 Too Many Requests: rate limit exceeded" }]);

	assert.ok(events.some((e) => e.type === "error" && /429/.test(e.message)));
	assert.equal(events.at(-1).type, "end");
});

test("a skill outside the set is not advertised", { timeout: 90_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-pi-skills-"));
	const agentDir = await mkdtemp(join(tmpdir(), "sw-pi-home-"));
	const alpha = join(cwd, "alpha");
	const beta = join(cwd, "beta");
	await mkdir(alpha, { recursive: true });
	await mkdir(beta, { recursive: true });
	await writeFile(join(alpha, "SKILL.md"), "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha body.");
	await writeFile(join(beta, "SKILL.md"), "---\nname: beta\ndescription: Beta skill\n---\nBeta body.");

	const backend = createPiBackend({
		args: ["--offline", "-ns", "-ne", "-e", fixture],
		env: { PI_CODING_AGENT_DIR: agentDir, SHIFTWORK_SCRIPT: "[]", SHIFTWORK_RECORD_SKILLS: "1" },
		timeoutMs: 60_000,
	});
	const shift = await backend.startShift({
		cwd,
		route: { model: "scripted/s1", thinking: "off", skills: { paths: [alpha], preload: [], restricted: true } },
		prompt: "hi",
		systemPrompt: "sys",
	});
	for await (const event of shift.events) {
		if (event.type === "end") break;
	}
	await shift.close?.();

	const recorded = JSON.parse(await readFile(join(cwd, "shiftwork-skills.json"), "utf8"));
	assert.deepEqual(recorded.skills, ["alpha"]);
});

test("preloaded skill bodies appear in the system prompt passed to the backend", { timeout: 90_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-pi-preload-"));
	const agentDir = await mkdtemp(join(tmpdir(), "sw-pi-home-"));
	const skill = join(cwd, "alpha");
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha preloaded body.");

	const backend = createPiBackend({
		args: ["--offline", "-ns", "-ne", "-e", fixture],
		env: { PI_CODING_AGENT_DIR: agentDir, SHIFTWORK_SCRIPT: "[]", SHIFTWORK_RECORD_SYSTEM: "1" },
		timeoutMs: 60_000,
	});
	const shift = await backend.startShift({
		cwd,
		route: { model: "scripted/s1", thinking: "off", skills: { paths: [skill], preload: [skill], restricted: true } },
		prompt: "hi",
		systemPrompt: "Worker prompt.",
	});
	for await (const event of shift.events) {
		if (event.type === "end") break;
	}
	await shift.close?.();

	const system = await readFile(join(cwd, "shiftwork-system.md"), "utf8");
	assert.match(system, /Worker prompt\./);
	assert.match(system, /Alpha preloaded body\./);
});

test("a missing skill path does not crash the shift and is reported as a warning", { timeout: 90_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-pi-missing-"));
	const agentDir = await mkdtemp(join(tmpdir(), "sw-pi-home-"));
	const backend = createPiBackend({
		args: ["--offline", "-ns", "-ne", "-e", fixture],
		env: { PI_CODING_AGENT_DIR: agentDir, SHIFTWORK_SCRIPT: "[]" },
		timeoutMs: 60_000,
	});
	const shift = await backend.startShift({
		cwd,
		route: { model: "scripted/s1", thinking: "off", skills: { paths: [], preload: [join(cwd, "no-such-skill")] } },
		prompt: "hi",
		systemPrompt: "sys",
	});
	for await (const event of shift.events) {
		if (event.type === "end") break;
	}
	await shift.close?.();

	assert.ok(shift.warnings.some((w) => /missing skill path/.test(w)));
});

test("set_model mid-shift switches the live session", { timeout: 90_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "sw-pi-swap-"));
	const agentDir = await mkdtemp(join(tmpdir(), "sw-pi-home-"));
	const backend = createPiBackend({
		args: ["--offline", "-ns", "-ne", "-e", fixture],
		env: {
			PI_CODING_AGENT_DIR: agentDir,
			SHIFTWORK_SCRIPT: JSON.stringify([
				{ tool: { name: "write", args: { path: "one.txt", content: "a\n" } } },
				{ text: "continuing after the tool" },
				{ text: "after the swap" },
				{ text: "settled" },
			]),
		},
		timeoutMs: 60_000,
	});
	const shift = await backend.startShift({
		cwd,
		route: { model: "scripted/s1", thinking: "off" },
		prompt: "Do the ticket.",
		systemPrompt: "You are a test worker.",
	});
	const events = [];
	let swapped = false;
	for await (const event of shift.events) {
		if (event.type === "raw") continue;
		events.push(event);
		if (!swapped && event.type === "turn") {
			swapped = true;
			await shift.swapModel("scripted/s2", "off");
		}
		if (event.type === "end") break;
	}
	const state = await shift.client.getState().catch(() => null);
	await shift.close?.();

	assert.equal(await readFile(join(cwd, "one.txt"), "utf8"), "a\n");
	const models = events.filter((e) => e.type === "turn").map((e) => e.model);
	const swappedToS2 = models.some((m) => m === "s2" || m === "scripted/s2") || state?.model?.id === "s2";
	assert.ok(swappedToS2, `set_model mid-shift should land on s2; turns=${JSON.stringify(models)} state=${state?.model?.id ?? "none"}`);
	// The run the continue text joined settles once, and that settle is the shift's end (not its safety timeout).
	assert.deepEqual(events.at(-1), { type: "end", stopReason: "stop" });
});

/**
 * A pi package root that is never run: `locatePi({ root })` accepts it, and its bin writes
 * `marker` if anything runs it (`pi --list-models`, a probe).
 */
async function fakePiRoot() {
	const root = await mkdtemp(join(tmpdir(), "sw-pi-fake-"));
	const marker = join(root, "ran.txt");
	await writeFile(join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.99.1", bin: { pi: "cli.js" } }));
	await writeFile(join(root, "cli.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" "));\n`);
	return { root, marker };
}

const assistantEnd = (model) => ({ type: "message_end", message: { role: "assistant", model, stopReason: "stop", content: [{ type: "text", text: `turn on ${model}` }], usage: {} } });

/**
 * An offline stand-in for pi's RpcClient. It records each call as { name, args } and acts as
 * pi does where a swap depends on it: a prompt while idle starts a pi run (on a later tick, an
 * assistant turn on the current model, any queued input, then `agent_settled`); a prompt with
 * a streaming behaviour while a run streams, or a bare follow_up at any time, only queues.
 * `holdSettle` keeps a run streaming after its first turn until `client.settle()`; `gate`
 * holds `setModel` until it resolves. `compact` aborts a streaming run first, as pi does (so
 * that run settles), and answers on a later tick; `getAvailableModels` only counts in
 * `modelLists`, so the call lists stay the swap's own.
 */
function stubPi() {
	const stub = { calls: [], client: null, holdSettle: false, gate: null, modelLists: 0 };
	stub.RpcClient = class {
		constructor(options) {
			this.options = options;
			this.model = options.model.slice(options.model.indexOf("/") + 1);
			this.listeners = [];
			this.queued = [];
			this.streaming = false;
			this.settles = 0;
			stub.client = this;
		}
		onEvent(listener) {
			this.listeners.push(listener);
			return () => {};
		}
		emit(event) {
			for (const listener of this.listeners) listener(event);
		}
		run() {
			this.streaming = true;
			setImmediate(() => {
				this.emit(assistantEnd(this.model));
				if (!stub.holdSettle) this.settle();
			});
		}
		settle() {
			while (this.queued.length) {
				this.queued.shift();
				this.emit(assistantEnd(this.model));
			}
			this.streaming = false;
			this.settles += 1;
			this.emit({ type: "agent_settled" });
		}
		async start() {}
		async stop() {}
		async abort() {}
		getStderr() {
			return "";
		}
		async getSessionStats() {
			return {};
		}
		async prompt(...args) {
			stub.calls.push({ name: "prompt", args });
			if (this.streaming) {
				if (!args[2]) throw new Error("a prompt while streaming needs a streaming behaviour");
				this.queued.push(args[0]);
				return "queued";
			}
			this.run();
			return "started";
		}
		async followUp(...args) {
			stub.calls.push({ name: "followUp", args });
			this.queued.push(args[0]);
			return "queued";
		}
		async steer(...args) {
			stub.calls.push({ name: "steer", args });
			this.queued.push(args[0]);
			return "queued";
		}
		async setModel(...args) {
			stub.calls.push({ name: "setModel", args });
			await stub.gate?.promise;
			this.model = args[1];
			return { provider: args[0], id: args[1] };
		}
		async setThinkingLevel(...args) {
			stub.calls.push({ name: "setThinkingLevel", args });
		}
		async compact(...args) {
			stub.calls.push({ name: "compact", args });
			if (this.streaming) this.settle();
			await new Promise((resolve) => setImmediate(resolve));
			return { summary: "compacted" };
		}
		async getAvailableModels() {
			stub.modelLists += 1;
			return [
				{ provider: "p", id: "m1", contextWindow: 200_000 },
				{ provider: "p", id: "m2", contextWindow: 32_000 },
			];
		}
	};
	return stub;
}

/** A pi shift on the stub: a fake package root, isolation forced on so no `pi --list-models` runs. */
async function stubShift(stub) {
	const { root, marker } = await fakePiRoot();
	const backend = createPiBackend({ root, isolateExtensions: true, RpcClient: stub.RpcClient, timeoutMs: 5_000 });
	const shift = await backend.startShift({
		cwd: await mkdtemp(join(tmpdir(), "sw-pi-stub-")),
		route: { model: "p/m1", thinking: "off" },
		prompt: "Do the ticket.",
		systemPrompt: "sys",
	});
	return { shift, marker };
}

/** The shift's events up to and including the first that matches `last`, raw events left out. */
async function eventsUntil(events, last) {
	const seen = [];
	for (;;) {
		const { value, done } = await events.next();
		if (done) return seen;
		if (value.type === "raw") continue;
		seen.push(value);
		if (last(value)) return seen;
	}
}

const untilEnd = (events) => eventsUntil(events, (event) => event.type === "end");

function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/**
 * `promise`'s value, or a "nothing within" message if it has not settled in `ms`: a dropped `end`
 * fails the test at once instead of at the shift's safety timeout.
 */
async function within(promise, ms = 1_000) {
	let timer;
	const late = new Promise((resolve) => {
		timer = setTimeout(() => resolve(`nothing within ${ms} ms`), ms);
	});
	try {
		return await Promise.race([promise, late]);
	} finally {
		clearTimeout(timer);
	}
}

test("swapModel continues with a prompt whose streaming behaviour is followUp, never a bare follow_up", async () => {
	const stub = stubPi();
	const { shift, marker } = await stubShift(stub);
	try {
		await untilEnd(shift.events);
		await shift.swapModel("p/m2", "high");

		assert.deepEqual(stub.calls.map((call) => call.name), ["prompt", "setModel", "setThinkingLevel", "prompt"]);
		assert.deepEqual(stub.calls[1].args, ["p", "m2"]);
		assert.deepEqual(stub.calls[2].args, ["high"]);
		const [text, images, streamingBehavior] = stub.calls[3].args;
		assert.match(text, /^Continue the ticket\./);
		assert.equal(images, undefined);
		assert.equal(streamingBehavior, "followUp");
		assert.equal(stub.calls[3].args.length, 3);
		assert.ok(!stub.calls.some((call) => call.name === "followUp"));
		assert.equal(existsSync(marker), false, "no pi --list-models (or any pi process) ran");
		assert.ok(stub.client.options.args.includes("--no-extensions"));
	} finally {
		await shift.close();
	}
});

test("a swap after pi settled starts a new pi run, and its settle is the shift's next end", async () => {
	const stub = stubPi();
	const { shift } = await stubShift(stub);
	try {
		const first = await untilEnd(shift.events);
		assert.deepEqual(first.map((e) => [e.type, e.model ?? e.stopReason ?? e.text]), [["turn", "m1"], ["text", "turn on m1"], ["end", "stop"]]);
		assert.equal(stub.client.streaming, false, "pi has settled");

		await shift.swapModel("p/m2");
		const second = await untilEnd(shift.events);

		assert.deepEqual(second.at(-1), { type: "end", stopReason: "stop" });
		assert.ok(second.some((e) => e.type === "turn" && e.model === "m2"), `the continue prompt ran on m2: ${JSON.stringify(second)}`);
		assert.equal(stub.client.settles, 2);
	} finally {
		await shift.close();
	}
});

test("the epoch moves before the continue prompt goes out, so a new run that settles before the prompt's answer ends the shift", async () => {
	const stub = stubPi();
	const { shift } = await stubShift(stub);
	try {
		await untilEnd(shift.events);
		// RpcClient reads pi's stdout in chunks: the "started" answer, the new run's turn and its
		// agent_settled can come in one, so the listener sees that settle before prompt() resolves.
		const prompt = stub.client.prompt.bind(stub.client);
		stub.client.prompt = async (...args) => {
			if (args[2] !== "followUp") return prompt(...args);
			stub.calls.push({ name: "prompt", args });
			stub.client.emit(assistantEnd(stub.client.model));
			stub.client.settle();
			return "started";
		};
		await shift.swapModel("p/m2");

		const rest = await within(untilEnd(shift.events));
		assert.ok(Array.isArray(rest), `the new run's settle ended the shift: ${rest}`);
		assert.ok(rest.some((e) => e.type === "turn" && e.model === "m2"), `a turn on m2 came before the end: ${JSON.stringify(rest)}`);
		assert.deepEqual(rest.at(-1), { type: "end", stopReason: "stop" });
		assert.equal(stub.client.settles, 2, "the end is the continue prompt's own settle");
	} finally {
		await shift.close();
	}
});

test("a swap while pi streams queues the continue text into that run, and that run's one settle is the shift's next end", async () => {
	const stub = stubPi();
	stub.holdSettle = true;
	const { shift } = await stubShift(stub);
	try {
		await eventsUntil(shift.events, (event) => event.type === "text");
		await shift.swapModel("p/m2", "high");
		assert.equal(stub.calls.at(-1).args[2], "followUp");
		assert.equal(stub.client.queued.length, 1, "the continue prompt answered queued and joined the streaming run");

		const waiting = within(untilEnd(shift.events));
		stub.client.settle();
		const rest = await waiting;
		assert.ok(Array.isArray(rest), `that run's settle ended the shift: ${rest}`);
		assert.ok(rest.some((e) => e.type === "turn" && e.model === "m2"), `a turn on m2 came before the end: ${JSON.stringify(rest)}`);
		assert.deepEqual(rest.at(-1), { type: "end", stopReason: "stop" });
		assert.equal(rest.filter((e) => e.type === "end").length, 1);
		assert.equal(stub.client.settles, 1, "one run, one settle");
	} finally {
		await shift.close();
	}
});

test("a settle that arrives while setModel is pending does not end the shift", async () => {
	const stub = stubPi();
	stub.holdSettle = true;
	const { shift } = await stubShift(stub);
	try {
		// The budget trips on a turn while pi is still streaming, as in the runner.
		const first = await eventsUntil(shift.events, (event) => event.type === "turn");
		assert.equal(first.at(-1).model, "m1");
		assert.equal(stub.client.streaming, true);

		stub.gate = deferred();
		const swapping = shift.swapModel("p/m2", "high");
		assert.deepEqual(stub.calls.at(-1), { name: "setModel", args: ["p", "m2"] });
		// The old model's run settles while setModel is still pending.
		stub.holdSettle = false;
		stub.client.settle();
		assert.equal(stub.client.settles, 1);
		stub.gate.resolve();
		await swapping;
		assert.equal(stub.calls.at(-1).args[2], "followUp");

		const rest = await untilEnd(shift.events);
		assert.ok(rest.some((e) => e.type === "turn" && e.model === "m2"), `the shift went on to the continue prompt's run: ${JSON.stringify(rest)}`);
		assert.deepEqual(rest.at(-1), { type: "end", stopReason: "stop" });
		assert.equal(rest.filter((e) => e.type === "end").length, 1);
		assert.equal(stub.client.settles, 2, "the end is the continue prompt's own settle");
	} finally {
		await shift.close();
	}
});

test("a settle read by a waiting reader while setModel is pending does not end the shift", async () => {
	const stub = stubPi();
	stub.holdSettle = true;
	const { shift } = await stubShift(stub);
	try {
		const first = await eventsUntil(shift.events, (event) => event.type === "text");
		assert.deepEqual(first.map((e) => e.type), ["turn", "text"]);

		// The runner's wall-clock path: its next() stays pending while a tick runs the swap.
		const waiting = eventsUntil(shift.events, () => true);
		stub.gate = deferred();
		const swapping = shift.swapModel("p/m2", "high");
		stub.holdSettle = false;
		stub.client.settle();
		// setModel is a round trip to pi: the old settle reaches the reader while it is still pending.
		await new Promise((resolve) => setImmediate(resolve));
		stub.gate.resolve();
		await swapping;

		const [next] = await waiting;
		assert.deepEqual([next.type, next.model], ["turn", "m2"], `the waiting read gave the continue prompt's turn: ${JSON.stringify(next)}`);
		const rest = await untilEnd(shift.events);
		assert.deepEqual(rest.at(-1), { type: "end", stopReason: "stop" });
		assert.equal(rest.filter((e) => e.type === "end").length, 1);
		assert.equal(stub.client.settles, 2, "the only end is the continue prompt's own settle");
	} finally {
		await shift.close();
	}
});

/**
 * Make the stub act as pi does when a run settles during the continue prompt's round trip: pi
 * takes a prompt that lands while it emits `agent_settled` only after that settle, so the old
 * run's settle goes out first and then the prompt starts a new run and answers "started".
 */
function settleDuringContinuePrompt(stub) {
	const prompt = stub.client.prompt.bind(stub.client);
	stub.client.prompt = async (...args) => {
		if (args[2] === "followUp") {
			stub.holdSettle = false;
			stub.client.settle();
			await new Promise((resolve) => setImmediate(resolve));
		}
		return prompt(...args);
	};
}

test("an old run's settle during the continue prompt's round trip does not end the shift", async () => {
	const stub = stubPi();
	stub.holdSettle = true;
	const { shift } = await stubShift(stub);
	try {
		// The swap comes on the m1 run's last turn: pi settles while the continue prompt is on its way.
		await eventsUntil(shift.events, (event) => event.type === "text");
		settleDuringContinuePrompt(stub);
		await shift.swapModel("p/m2", "high");
		assert.equal(stub.calls.at(-1).args[2], "followUp");

		const rest = await untilEnd(shift.events);
		assert.ok(rest.some((e) => e.type === "turn" && e.model === "m2"), `a turn on m2 came before the first end: ${JSON.stringify(rest)}`);
		assert.deepEqual(rest.at(-1), { type: "end", stopReason: "stop" });
		assert.equal(stub.client.settles, 2, "the end is the continue prompt's own settle");
	} finally {
		await shift.close();
	}
});

test("an old run's settle during the continue prompt's round trip does not end the shift for a waiting reader", async () => {
	const stub = stubPi();
	stub.holdSettle = true;
	const { shift } = await stubShift(stub);
	try {
		await eventsUntil(shift.events, (event) => event.type === "text");
		// The runner's wall-clock path: its next() stays pending while a tick runs the swap.
		const waiting = eventsUntil(shift.events, () => true);
		settleDuringContinuePrompt(stub);
		await shift.swapModel("p/m2", "high");

		const [next] = await waiting;
		assert.deepEqual([next.type, next.model], ["turn", "m2"], `the waiting read gave the continue prompt's turn: ${JSON.stringify(next)}`);
		const rest = await untilEnd(shift.events);
		assert.deepEqual(rest.at(-1), { type: "end", stopReason: "stop" });
		assert.equal(rest.filter((e) => e.type === "end").length, 1);
		assert.equal(stub.client.settles, 2, "the only end is the continue prompt's own settle");
	} finally {
		await shift.close();
	}
});

test("a second swap on a continue run's last turn: that run's settle during the prompt does not end the shift", async () => {
	const stub = stubPi();
	const { shift } = await stubShift(stub);
	try {
		await untilEnd(shift.events);
		// Swap 1 after the settle starts run 2, which streams on.
		stub.holdSettle = true;
		await shift.swapModel("p/m2");
		await eventsUntil(shift.events, (e) => e.type === "text");
		// Swap 2 on run 2's last turn: run 2 settles during the continue prompt's round trip.
		settleDuringContinuePrompt(stub);
		await shift.swapModel("p/m3");
		const rest = await within(untilEnd(shift.events));
		assert.ok(Array.isArray(rest), String(rest));
		assert.ok(rest.some((e) => e.type === "turn" && e.model === "m3"), `a turn on m3 came before the end: ${JSON.stringify(rest)}`);
		assert.equal(stub.client.settles, 3);
	} finally {
		await shift.close();
	}
});

test("a continue prompt an extension handles while pi is idle makes swapModel throw, so the runner hands off fresh", async () => {
	const stub = stubPi();
	const { shift } = await stubShift(stub);
	try {
		await untilEnd(shift.events);
		stub.client.prompt = async (...args) => {
			stub.calls.push({ name: "prompt", args });
			return "handled";
		};
		await assert.rejects(shift.swapModel("p/m2"), /handled the continue prompt/);
	} finally {
		await shift.close();
	}
});

test("the runner's in-place path, contextWindow then compact then swapModel, keeps a waiting reader on the shift", async () => {
	const stub = stubPi();
	stub.holdSettle = true;
	const { shift } = await stubShift(stub);
	try {
		await eventsUntil(shift.events, (event) => event.type === "text");
		// The m1 run streams on; the continue prompt's run will settle by itself.
		stub.holdSettle = false;

		// tryInPlace after a wall-clock tick: the runner's next() is already waiting.
		const waiting = eventsUntil(shift.events, () => true);
		assert.equal(await shift.contextWindow("p/m2"), 32_000);
		// pi's compact aborts the streaming run first: that run settles before the compaction resolves.
		await shift.compact("summarize");
		assert.equal(stub.client.settles, 1);
		await shift.swapModel("p/m2", "high");

		const [next] = await waiting;
		assert.deepEqual([next.type, next.model], ["turn", "m2"], `the waiting read gave the continue prompt's turn: ${JSON.stringify(next)}`);
		const rest = await untilEnd(shift.events);
		assert.deepEqual(rest.at(-1), { type: "end", stopReason: "stop" });
		assert.equal(rest.filter((e) => e.type === "end").length, 1);
		assert.equal(stub.client.settles, 2, "the only end is the continue prompt's own settle");
		assert.deepEqual(stub.calls.map((call) => call.name), ["prompt", "compact", "setModel", "setThinkingLevel", "prompt"]);
	} finally {
		await shift.close();
	}
});

test("contextWindow answers from the model list read at start, before any pi event can land", async () => {
	const stub = stubPi();
	const { shift } = await stubShift(stub);
	try {
		assert.equal(stub.modelLists, 1);
		const macrotask = new Promise((resolve) => setImmediate(() => resolve("a macrotask ran first")));
		assert.equal(await Promise.race([shift.contextWindow("p/m2"), macrotask]), 32_000);
		assert.equal(await shift.contextWindow("p/m1"), 200_000);
		assert.equal(await shift.contextWindow("q/m9"), undefined);
		assert.equal(stub.modelLists, 1, "no round trip to pi per call");
	} finally {
		await shift.close();
	}
});

test("an abort while a swap is in flight still gives the shift its own end", async () => {
	const stub = stubPi();
	stub.holdSettle = true;
	const { shift } = await stubShift(stub);
	try {
		await eventsUntil(shift.events, (event) => event.type === "text");
		const waiting = untilEnd(shift.events);
		stub.gate = deferred();
		const swapping = shift.swapModel("p/m2");
		await shift.abort();
		stub.gate.resolve();
		await swapping;

		assert.deepEqual(await waiting, [{ type: "end", stopReason: "aborted" }]);
	} finally {
		await shift.close();
	}
});

test("mapPiEvent ignores everything but finished assistant messages", () => {
	assert.deepEqual(mapPiEvent({ type: "message_end", message: { role: "user", content: "hi" } }), []);
	assert.deepEqual(mapPiEvent({ type: "turn_end" }), []);
	const [turn, text] = mapPiEvent({
		type: "message_end",
		message: {
			role: "assistant",
			model: "m",
			stopReason: "stop",
			content: [{ type: "text", text: "done" }],
			usage: { input: 5, output: 2, totalTokens: 7, cost: { total: 0.5 } },
		},
	});
	assert.deepEqual(turn, { type: "turn", model: "m", stopReason: "stop", usage: { input: 5, output: 2, totalTokens: 7 }, costUsd: 0.5 });
	assert.deepEqual(text, { type: "text", text: "done" });
});

test("probe reports a model that answers as available and a limit error as unavailable", { timeout: 120_000 }, async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "sw-pi-probe-"));
	const backendWith = (script) =>
		createPiBackend({
			args: ["--offline", "-ne", "-e", fixture],
			env: { PI_CODING_AGENT_DIR: agentDir, SHIFTWORK_SCRIPT: JSON.stringify(script) },
		});

	assert.equal(await backendWith([{ text: "OK" }]).probe("scripted/s1"), true);
	assert.equal(await backendWith([{ error: '429: {"type":"GoUsageLimitError","message":"Go usage limit exceeded"}' }]).probe("scripted/s1"), false);
});

/** A pi managed install like the official installer's: <agentDir>/bin/pi is a shell launcher into install/releases/<v>. */
async function fakeManagedInstall(version = "9.9.9") {
	// The real path: on macOS tmpdir() is /var/… while locatePi resolves symlinks to /private/var/….
	const home = await realpath(await mkdtemp(join(tmpdir(), "sw-pi-managed-")));
	const agentDir = join(home, ".pi", "agent");
	const pkg = join(agentDir, "install", "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
	await mkdir(join(pkg, "dist", "bundle"), { recursive: true });
	await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version, bin: { pi: "dist/bundle/cli.js" } }));
	await writeFile(join(agentDir, "install", "current-version"), `${version}\n`);
	await mkdir(join(agentDir, "bin"), { recursive: true });
	const launcher = join(agentDir, "bin", "pi");
	await writeFile(launcher, "#!/bin/sh\nexec true\n");
	await chmod(launcher, 0o755);
	await mkdir(join(home, ".local", "bin"), { recursive: true });
	const onPath = join(home, ".local", "bin", "pi");
	await symlink(launcher, onPath);
	return { home, agentDir, pkg, onPath, version };
}

const noPackage = () => {
	throw new Error("not resolvable");
};

test("locatePi follows a managed-install shell launcher on PATH to its current release", async () => {
	const m = await fakeManagedInstall();
	const pi = locatePi({ resolvePackage: noPackage, which: () => m.onPath, env: {} });
	assert.equal(pi.root, m.pkg);
	assert.equal(pi.cli, join(m.pkg, "dist", "bundle", "cli.js"));
	assert.equal(pi.version, m.version);
});

test("locatePi finds a managed install in the pi agent dir when pi is not on PATH", async () => {
	const m = await fakeManagedInstall();
	assert.equal(locatePi({ resolvePackage: noPackage, which: () => "", env: { PI_CODING_AGENT_DIR: m.agentDir } }).root, m.pkg);
	assert.equal(locatePi({ resolvePackage: noPackage, which: () => "", env: { PI_MANAGED_INSTALL_ROOT: join(m.agentDir, "install") } }).root, m.pkg);
	assert.equal(locatePi({ resolvePackage: noPackage, which: () => "", env: {}, home: m.home }).root, m.pkg);
});

test("locatePi takes an explicit root first and names pi.root when nothing is found", async () => {
	const m = await fakeManagedInstall();
	assert.equal(locatePi({ root: m.pkg, resolvePackage: noPackage, which: () => "", env: {} }).root, m.pkg);
	const empty = await mkdtemp(join(tmpdir(), "sw-pi-none-"));
	assert.throws(() => locatePi({ resolvePackage: noPackage, which: () => "", env: {}, home: empty }), /pi\.root/);
});

test("a pi shift does not load the user's global extensions unless isolateExtensions is false", { timeout: 120_000 }, async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "sw-pi-ext-home-"));
	await mkdir(join(agentDir, "extensions"), { recursive: true });
	const marker = join(agentDir, "loaded.txt");
	await writeFile(
		join(agentDir, "extensions", "global.ts"),
		`import { writeFileSync } from "node:fs";\nexport default function () {\n\twriteFileSync(${JSON.stringify(marker)}, "loaded");\n}\n`,
	);
	const runShift = async (extra) => {
		const backend = createPiBackend({
			args: ["--offline", "-ns", "-e", fixture],
			env: { PI_CODING_AGENT_DIR: agentDir, SHIFTWORK_SCRIPT: JSON.stringify([{ text: "done" }]) },
			timeoutMs: 60_000,
			...extra,
		});
		const shift = await backend.startShift({ cwd: await mkdtemp(join(tmpdir(), "sw-pi-ext-")), route: { model: "scripted/s1", thinking: "off" }, prompt: "p", systemPrompt: "s" });
		for await (const event of shift.events) if (event.type === "end") break;
		await shift.close?.();
	};

	await runShift({});
	assert.equal(existsSync(marker), false, "global extensions stay out of a shift; explicit -e still loads");
	await runShift({ isolateExtensions: false });
	assert.equal(existsSync(marker), true, "the opt-out loads them again");
});

test("auto isolation loads the extensions for a model pi only knows through one", { timeout: 120_000 }, async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "sw-pi-ext-home-"));
	await mkdir(join(agentDir, "extensions"), { recursive: true });
	const marker = join(agentDir, "loaded.txt");
	await writeFile(
		join(agentDir, "extensions", "global.ts"),
		`import { writeFileSync } from "node:fs";\nexport default function () {\n\twriteFileSync(${JSON.stringify(marker)}, "loaded");\n}\n`,
	);
	const backend = createPiBackend({
		args: ["--offline", "-ns", "-e", fixture],
		env: { PI_CODING_AGENT_DIR: agentDir, SHIFTWORK_SCRIPT: JSON.stringify([{ text: "done" }]) },
		timeoutMs: 60_000,
	});
	// Not listed without extensions: a provider some extension would register.
	const shift = await backend.startShift({ cwd: await mkdtemp(join(tmpdir(), "sw-pi-ext-")), route: { model: "extprovider/m1", thinking: "off" }, prompt: "p", systemPrompt: "s" });
	for await (const event of shift.events) if (event.type === "end") break;
	await shift.close?.();
	assert.equal(existsSync(marker), true, "a model missing from pi's extension-free list keeps the extensions");
});

test("parseModelList reads provider/model refs from pi --list-models", () => {
	const text = [
		'Warning: No models match pattern "x/y"',
		"provider        model                       context  max-out  thinking  images",
		"anthropic       claude-haiku-4-5            200K     64K      yes       yes",
		"opencode-go     glm-5.3                     200K     64K      yes       no",
		"",
	].join("\n");
	assert.deepEqual([...parseModelList(text)], ["anthropic/claude-haiku-4-5", "opencode-go/glm-5.3"]);
});

test("pi extension UI requests are dropped and an extension error stays a compact raw event", () => {
	assert.deepEqual(piRawEvents({ type: "extension_ui_request", id: "1", method: "setWidget", widgetLines: ["mic"] }), []);
	const [raw] = piRawEvents({ type: "extension_error", extensionPath: "/x/pi-free.ts", event: "session_start", error: "e".repeat(5000) });
	assert.equal(raw.type, "raw");
	assert.equal(raw.event.type, "extension_error");
	assert.equal(raw.event.extensionPath, "/x/pi-free.ts");
	assert.ok(raw.event.error.length <= 500);
	const event = { type: "message_end", message: { role: "assistant" } };
	assert.deepEqual(piRawEvents(event), [{ type: "raw", event }]);
});

test("a missing API key is an error event with kind auth, so the runner can skip that model", () => {
	const events = mapPiEvent({
		type: "message_end",
		message: { role: "assistant", stopReason: "error", errorMessage: 'No API key found for "openrouter"', content: [], usage: {} },
	});
	assert.deepEqual(events.at(-1), { type: "error", message: 'No API key found for "openrouter"', kind: "auth" });
	const other = mapPiEvent({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "429 rate limit", content: [], usage: {} } });
	assert.deepEqual(other.at(-1), { type: "error", message: "429 rate limit" });
});

test("mapPiEvent turns tool_execution_start into a tool event: the command for bash, the path for file tools", () => {
	assert.deepEqual(mapPiEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "npm test" } }), [
		{ type: "tool", name: "bash", input: "npm test" },
	]);
	assert.deepEqual(mapPiEvent({ type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: { path: "src/a.js" } }), [
		{ type: "tool", name: "read", input: "src/a.js" },
	]);
	assert.deepEqual(mapPiEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash" }), []);
});
