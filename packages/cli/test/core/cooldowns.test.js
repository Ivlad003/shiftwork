import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openCooldowns } from "../../src/core/index.js";

test("cooldowns survive a new openCooldowns (runner restart)", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-cd-"));
	const until = new Date(Date.now() + 60_000).toISOString();
	await openCooldowns(root).add("anthropic", until, "rate");

	const again = openCooldowns(root);
	const active = await again.active();
	assert.equal(active.length, 1);
	assert.equal(active[0].provider, "anthropic");
	assert.equal(active[0].kind, "rate");
	assert.equal(active[0].until, until);
	assert.equal(again.path, join(root, ".shiftwork", "shiftwork-state.json"));
});

test("active() hides expired cooldowns", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-cd-"));
	const store = openCooldowns(root);
	await store.add("openai", new Date("2020-01-01T00:00:00Z"), "quota");
	assert.deepEqual(await store.active(new Date("2026-01-01")), []);
});

test("two writers through separate stores never lose a cooldown (the shared lock)", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-cd-"));
	const until = new Date(Date.now() + 60_000).toISOString();
	const a = openCooldowns(root);
	const b = openCooldowns(root);

	await Promise.all([
		...[...Array(50).keys()].map((i) => a.add(`provider-a-${i}`, until, "limit")),
		...[...Array(50).keys()].map((i) => b.add(`provider-b-${i}`, until, "rate")),
	]);

	const active = await openCooldowns(root).active();
	assert.equal(active.length, 100, "all 100 cooldowns of both writers must be present");
});

test("a shorter cooldown never cuts a longer one short; a later end still pushes it out", async () => {
	const root = await mkdtemp(join(tmpdir(), "sw-cd-"));
	const store = openCooldowns(root);
	const at = new Date("2026-01-01T00:00:00Z");
	const fiveHours = new Date("2026-01-01T05:00:00Z");

	// One worker's exact usage limit, then a parallel worker's 5-minute server error.
	await store.add("anthropic", fiveHours, "usage", { at, exact: true });
	await store.add("anthropic", new Date("2026-01-01T00:05:00Z"), "server", { at });

	let [held] = await store.active(at);
	assert.equal(held.until, fiveHours.toISOString(), "the usage limit still stands");
	assert.equal(held.kind, "usage");
	assert.equal(held.exact, true);

	await store.add("anthropic", new Date("2026-01-01T09:00:00Z"), "quota", { at });
	[held] = await store.active(at);
	assert.equal(held.until, "2026-01-01T09:00:00.000Z", "a later end replaces the record");
	assert.equal(held.kind, "quota");
	assert.equal((await store.active(at)).length, 1);
});
