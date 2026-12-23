import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const core = join(pkg, "src", "core");

/** Every module a file names: `from "x"`, `import "x"`, `import("x")`, `require("x")`. */
function specifiers(text) {
	const found = [];
	for (const m of text.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']/g)) {
		found.push(m[1] ?? m[2] ?? m[3]);
	}
	return found;
}

// The core used to be its own package (`shiftwork-core`), and the package boundary kept it free of
// pi, OpenCode and the CLI (ADR-0004). It is a directory of the `shiftwork` package now (ADR-0009),
// so this test keeps the boundary: the core reaches only Node's own modules and its own files.
test("the core imports nothing but node: modules and its own files", () => {
	const files = readdirSync(core, { recursive: true }).filter((name) => /\.(js|ts)$/.test(name));
	assert.ok(files.includes("index.js"), "the core is where this test looks for it");
	const outside = [];
	for (const name of files) {
		for (const specifier of specifiers(readFileSync(join(core, name), "utf8"))) {
			const own = specifier.startsWith("./") && !specifier.includes("/../");
			if (!specifier.startsWith("node:") && !own) outside.push(`${name}: ${specifier}`);
		}
	}
	assert.deepEqual(outside, []);
});

test("the check itself sees every form of import", () => {
	const text = ['import a from "../tui.js";', "import '../x.js';", 'const b = await import("some-package");', 'const c = require("./ok.js");', 'export { d } from "./d.js";'].join("\n");
	assert.deepEqual(specifiers(text), ["../tui.js", "../x.js", "some-package", "./ok.js", "./d.js"]);
});

test("the package offers the core as shiftwork/core, with its types", () => {
	const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
	assert.deepEqual(manifest.exports["./core"], { types: "./src/core/index.d.ts", default: "./src/core/index.js" });
	assert.equal(manifest.dependencies, undefined, "the package has no runtime dependencies");
});

test("shiftwork/core resolves to the core from inside the package", async () => {
	const byName = await import("shiftwork/core");
	const byPath = await import("../../src/core/index.js");
	assert.equal(byName.VERSION, byPath.VERSION);
	assert.equal(byName.runFrontier, byPath.runFrontier);
});
