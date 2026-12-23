import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSkillFrontmatter, skillCatalog } from "../../src/core/index.js";

/** A temp root with the given files: { "skills/tdd/SKILL.md": "text" }. */
async function makeRoot(files = {}) {
	const root = await mkdtemp(join(tmpdir(), "shiftwork-skills-"));
	for (const [rel, text] of Object.entries(files)) {
		await mkdir(join(root, rel, ".."), { recursive: true });
		await writeFile(join(root, rel), text);
	}
	return root;
}

const skill = (frontmatter, body = "# Skill\n\nBody text.\n") => `---\n${frontmatter}\n---\n\n${body}`;

test("parseSkillFrontmatter: a folded `description: >` block joins its lines with spaces", () => {
	const fields = parseSkillFrontmatter(skill("name: tdd\ndescription: >\n  Test-driven development.\n  Use when writing tests first.\nlicense: MIT"));

	assert.deepEqual(fields, { name: "tdd", description: "Test-driven development. Use when writing tests first.", license: "MIT" });
});

test("parseSkillFrontmatter: quoted one-line values, with their escapes", () => {
	assert.deepEqual(parseSkillFrontmatter(skill('name: "git-helper"\ndescription: "Commit, push and \\"rebase\\" safely." # trailing comment')), {
		name: "git-helper",
		description: 'Commit, push and "rebase" safely.',
	});
	assert.deepEqual(parseSkillFrontmatter(skill("name: 'design'\ndescription: 'The team''s design system: tokens, colours'")), {
		name: "design",
		description: "The team's design system: tokens, colours",
	});
});

test("parseSkillFrontmatter: a literal `|` block keeps its line breaks; chomping and indentation indicators are read", () => {
	assert.equal(parseSkillFrontmatter(skill("description: |\n  First line.\n  Second line.\n\nname: x")).description, "First line.\nSecond line.");
	assert.equal(parseSkillFrontmatter(skill("description: >-\n    Folded,\n    stripped.\n")).description, "Folded, stripped.");
	assert.equal(parseSkillFrontmatter(skill("description: |2\n    indented\n  kept")).description, "  indented\nkept");
});

test("parseSkillFrontmatter: plain values continued on indented lines, CRLF, and no frontmatter at all", () => {
	assert.equal(parseSkillFrontmatter(skill("description: A long\n  description, continued.")).description, "A long description, continued.");
	assert.equal(parseSkillFrontmatter(skill("description:\n  Starts on the next line.")).description, "Starts on the next line.");
	assert.deepEqual(parseSkillFrontmatter("---\r\nname: crlf\r\ndescription: Windows line ends.\r\n---\r\n"), { name: "crlf", description: "Windows line ends." });
	assert.deepEqual(parseSkillFrontmatter("﻿---\nname: bom\n---\n"), { name: "bom" });
	assert.deepEqual(parseSkillFrontmatter("# A skill without frontmatter\n\nname: not a field\n"), {});
	assert.deepEqual(parseSkillFrontmatter("---\nname: never closed\n"), {});
});

test("parseSkillFrontmatter: nested mappings and lists are skipped, never read as text", () => {
	const fields = parseSkillFrontmatter(skill("name: tdd\nmetadata:\n  name: inner\n  version: 2\nallowed-tools:\n  - Read\n  - Grep\ndescription: Outer."));

	assert.deepEqual(fields, { name: "tdd", description: "Outer." });
});

test("skillCatalog: groups in config order, a directory source means its SKILL.md, a relative source resolves against root", async () => {
	const root = await makeRoot({
		"skills/tdd/SKILL.md": skill("name: tdd\ndescription: >\n  Test-driven development:\n  red, green, refactor."),
		"skills/git/SKILL.md": skill('name: git-helper\ndescription: "Commit and push safely."'),
		"docs/design.md": skill("description: The design system."),
	});
	const config = {
		skillGroups: { testing: ["tdd"], git: ["git"], design: ["design"] },
		skillSources: { tdd: "skills/tdd", git: join(root, "skills", "git", "SKILL.md"), design: "./docs/design.md" },
	};

	const catalog = await skillCatalog(config, root);

	assert.deepEqual(catalog.warnings, []);
	assert.deepEqual(catalog.groups, [
		{ name: "testing", skills: [{ source: "tdd", name: "tdd", description: "Test-driven development: red, green, refactor.", path: join(root, "skills", "tdd", "SKILL.md"), missing: false }] },
		{ name: "git", skills: [{ source: "git", name: "git-helper", description: "Commit and push safely.", path: join(root, "skills", "git", "SKILL.md"), missing: false }] },
		// No frontmatter name: the skill's directory name.
		{ name: "design", skills: [{ source: "design", name: "docs", description: "The design system.", path: join(root, "docs", "design.md"), missing: false }] },
	]);
});

test("skillCatalog: a missing path gives missing: true and a warning, and the directory name stands in for the name", async () => {
	const root = await makeRoot({ "skills/tdd/SKILL.md": skill("name: tdd\ndescription: TDD.") });
	const config = {
		skillGroups: { core: ["tdd", "gone", "empty"], other: ["gone"] },
		skillSources: { tdd: "skills/tdd", gone: "skills/gone", empty: "skills/empty-dir" },
	};
	await mkdir(join(root, "skills", "empty-dir"), { recursive: true });

	const catalog = await skillCatalog(config, root);

	const [core, other] = catalog.groups;
	assert.deepEqual(core.skills[1], { source: "gone", name: "gone", description: "", path: join(root, "skills", "gone"), missing: true });
	// A directory without a SKILL.md is missing too, at its SKILL.md path.
	assert.deepEqual(core.skills[2], { source: "empty", name: "empty-dir", description: "", path: join(root, "skills", "empty-dir", "SKILL.md"), missing: true });
	assert.equal(core.skills[0].missing, false);
	assert.equal(other.skills[0].missing, true);
	// One warning per unreadable file, however many groups list it.
	assert.deepEqual(catalog.warnings, [
		`skill source "gone" in group "core": cannot read ${join(root, "skills", "gone")}`,
		`skill source "empty" in group "core": cannot read ${join(root, "skills", "empty-dir", "SKILL.md")}`,
	]);
});

test("skillCatalog: a source name skillSources lacks is missing, with the planner's warning", async () => {
	const catalog = await skillCatalog({ skillGroups: { core: ["nosuch"] }, skillSources: {} }, await makeRoot());

	assert.deepEqual(catalog.groups, [{ name: "core", skills: [{ source: "nosuch", name: "nosuch", description: "", path: null, missing: true }] }]);
	assert.deepEqual(catalog.warnings, ['unknown skill source "nosuch" in group "core"']);
});

test("skillCatalog: a description is put on one line and cut to 300 characters", async () => {
	const long = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
	const root = await makeRoot({
		"a/SKILL.md": skill(`name: a\ndescription: |\n  ${long.slice(0, 200)}\n  ${long.slice(200)}`),
		"b/SKILL.md": skill("name: b\ndescription: Short."),
	});

	const catalog = await skillCatalog({ skillGroups: { g: ["a", "b"] }, skillSources: { a: "a", b: "b" } }, root);

	const [a, b] = catalog.groups[0].skills;
	assert.ok(long.length > 300);
	assert.ok(a.description.length <= 300, `cut: ${a.description.length}`);
	assert.doesNotMatch(a.description, /\n/);
	assert.ok(a.description.endsWith("…"));
	assert.ok(long.replace(/\s+/g, " ").startsWith(a.description.slice(0, -1)));
	assert.equal(b.description, "Short.");
});

test("skillCatalog: no skill config gives no groups and no warnings", async () => {
	assert.deepEqual(await skillCatalog({}, await makeRoot()), { groups: [], warnings: [] });
	assert.deepEqual(await skillCatalog({ skillGroups: {}, skillSources: { x: "x" } }, await makeRoot()), { groups: [], warnings: [] });
});
