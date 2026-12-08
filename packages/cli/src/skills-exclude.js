/**
 * The line Shiftwork up to 0.3.0 appended to the repository's `info/exclude` whenever a shift
 * linked skills into `.agents/skills/`. It hides the whole folder from git, for every worktree
 * and the main checkout: a skill a ticket adds there is never committed. Shifts now hide only
 * their own links, under a marker of their own, and take those lines out when they end — but
 * nothing took this one out. It reads like a line a user could have written, so it is removed
 * only on request: `shiftwork migrate`.
 */
export const LEGACY_SKILLS_EXCLUDE = ".agents/skills/";

const isLegacy = (line) => line.trim() === LEGACY_SKILLS_EXCLUDE;

/** Whether an `info/exclude` text still has the legacy line. */
export function hasLegacySkillsExclude(text) {
	return String(text ?? "").split("\n").some(isLegacy);
}

/** The text without the legacy line; every other line as it was. */
export function withoutLegacySkillsExclude(text) {
	return String(text ?? "")
		.split("\n")
		.filter((line) => !isLegacy(line))
		.join("\n");
}

export const LEGACY_SKILLS_EXCLUDE_HINT = (excludeFile) =>
	`shiftwork: ${excludeFile} still has "${LEGACY_SKILLS_EXCLUDE}" from an earlier version: git sees no skill added under .agents/skills/ — run "shiftwork migrate" to remove the line`;

let hinted = false;

/** Say once per process that the legacy line is still there. `warn` replaces the stderr line (tests). */
export function hintLegacySkillsExclude(excludeFile, text, warn) {
	if (!hasLegacySkillsExclude(text)) return;
	if (warn) return warn(LEGACY_SKILLS_EXCLUDE_HINT(excludeFile));
	if (hinted) return;
	hinted = true;
	process.stderr.write(`${LEGACY_SKILLS_EXCLUDE_HINT(excludeFile)}\n`);
}
