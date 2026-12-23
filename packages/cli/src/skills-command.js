import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, shiftworkPath, skillCatalog } from "./core/index.js";

import { resolveTrackerRoot } from "./tickets-check.js";

/** The start of the line printed, with exit 0, when the config lists no skill group (see `noGroupsLine`). */
export const NO_GROUPS = "no skill groups configured";

/**
 * The line printed when the config lists no skill group, naming the files the groups would go in:
 * the repo's config (`.shiftwork/shiftwork.json`, or `.pi/shiftwork.json` in legacy mode; see
 * `stateDir`) and the user-level one, when given. `skillsCommand` passes absolute paths: from a
 * linked worktree the repo's config is the main checkout's, not the worktree's own copy.
 *
 * @param {{ project?: string, user?: string }} [files]
 * @returns {string}
 */
export function noGroupsLine({ project, user } = {}) {
	const where = [project, user && `the user config ${user}`].filter(Boolean).join(", or ");
	return where ? `${NO_GROUPS} (skillGroups and skillSources in ${where})` : NO_GROUPS;
}

/**
 * The tiers that grant a skill group (`tiers.<name>.skills`) and those that also preload it
 * (`tiers.<name>.preload`), in config order.
 *
 * @returns {{ grants: string[], preloads: string[] }}
 */
export function groupTiers(config, group) {
	const tiers = Object.entries(config?.tiers ?? {});
	return {
		grants: tiers.filter(([, tier]) => tier?.skills?.includes(group)).map(([name]) => name),
		preloads: tiers.filter(([, tier]) => tier?.preload?.includes(group)).map(([name]) => name),
	};
}

/**
 * The catalog as text: per group, the tiers that grant or preload it, then each skill's name and
 * path with its description below, or `missing:` and the path that could not be read. A path is
 * shown relative to `relativeTo` when inside it, and in full otherwise or without `relativeTo`.
 * The last line counts groups, skills and missing ones. With no group, only
 * `noGroupsLine(configFiles)`.
 *
 * @param {Awaited<ReturnType<typeof skillCatalog>>} catalog
 * @param {Record<string, unknown>} config the config the catalog was read from (its tiers)
 * @param {{ relativeTo?: string | null, configFiles?: { project?: string, user?: string } }} [options]
 * `relativeTo`: the directory the reader is in. `skillsCommand` passes none from a linked worktree,
 * whose relative paths would read as the worktree's own files rather than the main checkout's.
 * @returns {string[]}
 */
export function formatSkillCatalog(catalog, config, { relativeTo, configFiles } = {}) {
	if (catalog.groups.length === 0) return [noGroupsLine(configFiles)];
	const shown = (path) => {
		if (!relativeTo) return path;
		const rel = relative(relativeTo, path);
		return rel && rel.split(sep)[0] !== ".." && !isAbsolute(rel) ? rel : path;
	};
	const lines = [];
	let skills = 0;
	let missing = 0;
	for (const group of catalog.groups) {
		const { grants, preloads } = groupTiers(config, group.name);
		// No "+group" hint for an ungranted group: on a tier without `skills` a ticket's `+group`
		// restricts the shift to the ticket's groups (on pi `-ns`, which drops every native skill).
		const tiers = grants.length
			? grants.map((name) => (preloads.includes(name) ? `${name} (preloaded)` : name)).join(", ")
			: "none";
		lines.push(`${group.name} · tiers: ${tiers}`);
		if (group.skills.length === 0) lines.push("  (no skills)");
		for (const skill of group.skills) {
			skills++;
			if (skill.missing) {
				missing++;
				lines.push(`  ${skill.name}  missing: ${skill.path ? shown(skill.path) : `unknown skill source "${skill.source}"`}`);
				continue;
			}
			lines.push(`  ${skill.name}  ${shown(skill.path)}`);
			if (skill.description) lines.push(`    ${skill.description}`);
		}
	}
	const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
	lines.push("", `${count(catalog.groups.length, "group")}, ${count(skills, "skill")}${missing ? `, ${missing} missing` : ""}`);
	return lines;
}

/**
 * `shiftwork skills [--dir <path>]`: print the skill catalog read from the config's
 * `skillGroups` / `skillSources` (sources resolved against the repo root). Read-only.
 * Without `--dir`, a linked git worktree reads the main checkout's config, as the runner and
 * `tickets check` do ({@link resolveTrackerRoot}): a plan shift runs in its ticket's worktree,
 * whose committed config may lack the groups the runner routes and the gate checks with.
 * There the skill paths are printed in full; with `--dir` or in the root itself, relative to it.
 * Throws (exit 1 from the bin) when the root is not a directory, so a mistyped `--dir` (or a
 * current directory or main checkout that is gone) does not read as a repo with no skill config,
 * and when a config file does not validate. The error names `--dir` only when it was given.
 *
 * @param {string[]} argv
 * @param {{ log?: (line: string) => void, agentDir?: string, cwd?: string, exec?: (args: string[]) => Promise<string> }} [options]
 * `cwd` (default `process.cwd()`) and `exec` go to {@link resolveTrackerRoot} when `--dir` is omitted.
 * @returns {Promise<number>} exit code: 0, also when no group is configured or a skill is missing
 */
export async function skillsCommand(argv, { log = console.log, agentDir, cwd = process.cwd(), exec } = {}) {
	const { values } = parseArgs({ args: argv, options: { dir: { type: "string" } } });
	const root = await resolveTrackerRoot({ cwd, dir: values.dir, exec });
	const info = statSync(root, { throwIfNoEntry: false });
	if (!info?.isDirectory()) {
		const what = values.dir
			? `--dir ${root}`
			: root === cwd
				? `current directory ${root}`
				: `main checkout ${root} (of the linked worktree ${cwd})`;
		throw new Error(`${what}: ${info ? "not a directory" : "no such directory"}`);
	}
	const userDir = agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	// The files loadConfig reads: the repo's (legacy `.pi/` too, see stateDir) over the user's.
	// Absolute, for the empty message: from a linked worktree they are the main checkout's.
	const projectFile = shiftworkPath(resolve(root), "shiftwork.json");
	const userFile = resolve(userDir, "shiftwork.json");
	let config;
	try {
		config = await loadConfig(root, userDir);
	} catch (error) {
		// No config file at all fails validation (no route) but configures no group either.
		if (existsSync(projectFile) || existsSync(userFile)) throw error;
		config = {};
	}
	const catalog = await skillCatalog(config, root);
	const configFiles = { project: projectFile, user: userFile };
	// Skill paths relative to the root only when the user is there (or named it with --dir): from a
	// linked worktree they are the main checkout's files, printed in full.
	const relativeTo = values.dir || root === cwd ? root : null;
	for (const line of formatSkillCatalog(catalog, config, { relativeTo, configFiles })) log(line);
	return 0;
}
