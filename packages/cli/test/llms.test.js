import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { buildFullText, extractLinks } from "../../../scripts/llms.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

test("llms.txt follows the llmstxt.org structure", async () => {
	const llms = await readFile(path.join(repoRoot, "llms.txt"), "utf8");
	const lines = llms.split("\n");
	assert.match(lines[0], /^# \S/); // H1 title
	assert.match(lines.find((l) => l.startsWith("> ")) ?? "", />/); // summary blockquote
	const sections = [...llms.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
	assert.ok(sections.length > 0, "has at least one section");
	for (const section of sections) {
		const body = llms.slice(llms.indexOf(`## ${section}`));
		assert.ok(
			extractLinks(body).length > 0,
			`section "${section}" has at least one link`,
		);
	}
});

test("every link in llms.txt resolves to a file", async () => {
	const llms = await readFile(path.join(repoRoot, "llms.txt"), "utf8");
	const links = extractLinks(llms);
	assert.ok(links.length >= 10, `found links (${links.length})`);
	for (const link of links) {
		const resolved = path.join(repoRoot, link);
		const info = await stat(resolved).catch(() => null);
		assert.ok(info?.isFile(), `link resolves to a file: ${link}`);
	}
});

test("llms.txt links every ADR in docs/adr, under its title", async () => {
	const llms = await readFile(path.join(repoRoot, "llms.txt"), "utf8");
	const adrs = (await readdir(path.join(repoRoot, "docs/adr"))).filter((f) => /^\d{4}-.+\.md$/.test(f)).sort();
	assert.ok(adrs.includes("0008-focus-and-advisor.md"), "ADR-0008 exists");
	for (const file of adrs) {
		const text = await readFile(path.join(repoRoot, "docs/adr", file), "utf8");
		const title = text.match(/^# (.+)$/m)?.[1];
		assert.ok(title, `${file} has a title`);
		assert.ok(llms.includes(`- [${title}](docs/adr/${file})`), `llms.txt links ${file} as "${title}"`);
	}
});

/**
 * Every `**Term**:` entry of CONTEXT.md, by term: its definition (the lines
 * after the term), its raw `_Avoid_:` text, and the phrases those lines list,
 * split on `,` and `;` with the `for the severity:` prefix dropped.
 * @param {string} context
 * @returns {Map<string, { definition: string, avoidText: string, avoid: string[] }>}
 */
function glossaryEntries(context) {
	const entries = new Map();
	for (const match of context.matchAll(/^\*\*(.+?)\*\*:\n((?:.+\n?)*)/gm)) {
		const lines = match[2].split("\n").filter(Boolean);
		const avoidLines = lines.filter((line) => line.startsWith("_Avoid_: ")).map((line) => line.slice("_Avoid_: ".length));
		const avoid = avoidLines
			.flatMap((line) => line.replace("for the severity:", "").split(/[,;]/))
			.map((phrase) => phrase.trim())
			.filter(Boolean);
		const definition = lines.filter((line) => !line.startsWith("_Avoid_: ")).join("\n");
		entries.set(match[1], { definition, avoidText: avoidLines.join("\n"), avoid });
	}
	return entries;
}

test("CONTEXT.md defines the focus and advisor terms, each with an _Avoid_ line", async () => {
	const context = await readFile(path.join(repoRoot, "CONTEXT.md"), "utf8");
	const terms = ["Focus", "Focus file", "Context pointer", "Focus call", "Approach", "Skill catalog", "Advisor", "Advisor call", "Advice point", "Advice note"];
	const entries = glossaryEntries(context);
	for (const term of terms) {
		assert.ok(entries.has(term), `CONTEXT.md defines **${term}**`);
		assert.ok(entries.get(term).definition, `**${term}** has a definition`);
		assert.ok(entries.get(term).avoid.length > 0, `**${term}** has an _Avoid_ line`);
	}
	assert.ok(entries.get("Advisor").avoid.includes("orchestrator"), "the advisor is never called the orchestrator");
	assert.match(entries.get("Advice note").definition, /critical, concern or nit/);
	assert.match(entries.get("Advice note").avoidText, /for the severity: blocker\b/, "no severity is called blocker");
	for (const term of terms) {
		assert.doesNotMatch(entries.get(term).definition, /\bblocker\b/i, `**${term}** does not say blocker`);
	}

	// No new entry uses a phrase another entry lists under _Avoid_, as a whole
	// word, singular or plural. A defined term used as itself is fine: these
	// avoided words are each the name (or the first word) of an entry.
	const usedAsItself = new Map([["claim", "Claim"], ["provider", "Provider"], ["backend", "Backend"], ["budget", "Budget"], ["frozen", "Frozen path"]]);
	for (const own of usedAsItself.values()) {
		assert.ok(entries.has(own), `CONTEXT.md defines **${own}**, so the word may stand for it`);
	}
	const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// "summary" also matches "summaries", "tests" also matches "test".
	const anyNumber = (phrase) => {
		const singular = phrase.replace(/(?<=[^s])s$/, "");
		return singular.endsWith("y") ? `${escape(singular.slice(0, -1))}(?:y|ies)` : `${escape(singular)}(?:s|es)?`;
	};
	for (const term of terms) {
		const { definition } = entries.get(term);
		for (const [other, { avoid }] of entries) {
			if (other === term) continue;
			for (const phrase of avoid) {
				if (usedAsItself.has(phrase.toLowerCase())) continue;
				assert.doesNotMatch(
					definition,
					new RegExp(`\\b${anyNumber(phrase)}\\b`, "i"),
					`**${term}** uses "${phrase}", which **${other}** lists under _Avoid_`,
				);
			}
		}
	}
});

test("ADR-0008 records the decision, the options with reasons, and the consequences", async () => {
	const adr = await readFile(path.join(repoRoot, "docs/adr/0008-focus-and-advisor.md"), "utf8");
	for (const heading of ["## Decision", "## Considered Options", "## Consequences"]) {
		assert.match(adr, new RegExp(`^${heading}$`, "m"), `has ${heading}`);
	}
	for (const other of ["ADR-0003", "ADR-0004", "ADR-0005", "ADR-0006"]) {
		assert.ok(adr.includes(other), `names ${other}`);
	}
	assert.match(adr, /2026-12-06/, "records the operator's choices of 2026-12-06");
});

test("npm run llms is deterministic", async () => {
	// The same command `npm run llms` runs (`node scripts/llms.mjs` from the
	// repo root): running it twice gives the same llms-full.txt.
	const run = () =>
		execFileSync("node", ["scripts/llms.mjs"], { cwd: repoRoot, encoding: "utf8" });
	run();
	const first = await readFile(path.join(repoRoot, "llms-full.txt"), "utf8");
	run();
	const second = await readFile(path.join(repoRoot, "llms-full.txt"), "utf8");
	assert.equal(second, first);

	const { text, links } = await buildFullText(repoRoot);
	assert.equal(text, second, "buildFullText matches the generated file");
	for (const link of links) {
		assert.match(text, new RegExp(`^# ${link.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
	}
});
