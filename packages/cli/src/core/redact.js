// An error's reason for a line that leaves this machine (design §3.11): the reconcile step posts a
// shift report and a `- Stopped:` reason to the GitHub issue in full, so no directory of this
// machine may be in it. No I/O beyond reading the home directory.

import { homedir as osHomedir } from "node:os";
import { resolve, sep } from "node:path";

/** The most characters of a reason, unless the caller asks for another limit. */
const MAX_REASON = 200;

/**
 * An error's reason, for a report line or a `- Stopped:` reason the reconcile step posts to an issue:
 * the message's first line that is not blank, without this machine's directories, cut to `max`
 * characters (the last one `…`); `unknown error` when nothing is left.
 *
 * A path under the repo root becomes repo-relative (the root alone `.`), then one under the home
 * directory starts with `~`. Both are resolved first, so a trailing slash (`HOME=/Users/me/`) still
 * matches. A directory whose name only starts with one of them (`/home/me2`) is another directory
 * and stays as it is. A home directory that cannot be read (`os.homedir()` throws when `HOME` is
 * unset and the user has no passwd entry) is left out: the reason never throws.
 *
 * `homedir` replaces `os.homedir`, for tests.
 *
 * @param {unknown} error an Error, or anything with a `message`, or a value turned into a string
 * @param {string} root the repo root
 * @param {{ max?: number, homedir?: () => string }} [options]
 * @returns {string}
 */
export function failureReason(error, root, { max = MAX_REASON, homedir = osHomedir } = {}) {
	const first =
		String(error?.message ?? error ?? "")
			.split("\n")
			.find((line) => line.trim()) ?? "";
	const line = withoutLocalPaths(first, root, homeOf(homedir)).trim();
	return (line.length > max ? `${line.slice(0, max - 1)}…` : line) || "unknown error";
}

/** The home directory, resolved, or undefined when it cannot be read or is empty. */
function homeOf(homedir) {
	try {
		const home = homedir();
		return home ? resolve(home) : undefined;
	} catch {
		return undefined;
	}
}

/** `text` with paths under `root` made repo-relative and paths under `home` started with `~`. */
function withoutLocalPaths(text, root, home) {
	let out = text;
	for (const [dir, short] of [
		[root ? resolve(root) : undefined, "."],
		[home, "~"],
	]) {
		// `resolve` drops trailing slashes but keeps the filesystem root, which is no directory to hide.
		if (!dir || dir === sep) continue;
		const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		// Only where the directory's own path starts: `/work/repo` inside `/outside/work/repo/x` is the
		// tail of another directory's name, and cutting it there would leave a path that is nowhere.
		const at = new RegExp(`(?<![\\p{L}\\p{N}_.~-])${escaped}(?:(${sep === "\\" ? "\\\\" : "/"})|(?![\\p{L}\\p{N}_.-]))`, "gu");
		out = out.replace(at, (_, slash) => (slash ? (short === "." ? "" : `${short}/`) : short));
	}
	return out;
}
