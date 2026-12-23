# One published package: the CLI, the core and the pi extension are `shiftwork`

Up to 0.4.0 Shiftwork was published as three packages that only made sense together: `shiftwork-core` (the logic), `shiftwork` (the CLI) and `pi-shiftwork` (the pi extension), the last two depending on the first by its exact version (ADR-0004). Every release raised three versions and two pinned dependencies in step, and published three packages in order. When publishing moved to GitHub Actions with npm trusted publishing, each package needed its own trusted publisher on npmjs.com, and the first release from CI went through for two packages and was refused for the third. Nothing gained from the split paid for that: nobody installs the core without the CLI, and the pi extension starts the CLI.

So from 0.5.0 there is one package, `shiftwork`, in `packages/cli`. It carries the CLI (`bin/shiftwork.js`), the core as the subpath export `shiftwork/core` (`src/core`, with its hand-written `index.d.ts`), and the pi extension and its skill through the `pi` key of its `package.json` (`src/pi/index.ts`, `skills/shiftwork`), so `npx shiftwork`, `import … from "shiftwork/core"` and `pi install npm:shiftwork` all come from the same tarball at the same version. `@earendil-works/pi-coding-agent` stays an optional peer dependency: the CLI works without pi installed. The extension starts the CLI of its own package instead of resolving another one.

The rule of ADR-0004 is kept, by a test instead of a package boundary: `test/core/boundary.test.js` fails when a file under `src/core` imports anything but a `node:` module or another file of the core. Inside the package the CLI and the extension import the core by path, not by name.

`opencode-shiftwork` stays a package of its own. It registers nothing yet, and OpenCode addresses a plugin by its package name, so there is nothing to fold in and a reason not to.

`shiftwork-core` and `pi-shiftwork` stay on npm at their last versions, deprecated with a pointer to `shiftwork`. A user of `shiftwork-core` changes the import to `shiftwork/core`; a user of `pi-shiftwork` runs `pi remove npm:pi-shiftwork` and `pi install npm:shiftwork`. The directory keeps the name `packages/cli`, so that paths in tickets, docs and history stay true.

## Considered and rejected

- **Keep three packages and fix only the release.** One version file and a script that publishes all three would hide the pinning, but not the three trusted publishers, the three READMEs or a release that can pass for one package and fail for another.
- **Assemble one tarball from three source packages at pack time.** The repo has no build step, and code would then run from one layout in tests and another once installed.
- **A scoped name (`@shiftwork/…`).** The reasons of ADR-0004 for unscoped names still hold, and one package needs no scope.
