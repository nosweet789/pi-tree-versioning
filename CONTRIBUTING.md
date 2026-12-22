# Development

Run the following commands from the root of a Git checkout. You don't need a global Pi installation or model credentials.

## Prerequisites

- Put Node.js, npm, and Git on your `PATH`. The locked Pi packages require Node.js 22.19.0 or newer.
- Both test suites need a filesystem that supports hard links, such as NTFS on Windows.
- The full suite also needs `mkfifo` and a POSIX filesystem with symbolic links, executable bits, and named pipes. Permission tests need an unprivileged user; tests specific to case-insensitive paths skip on case-sensitive volumes. Packaging also requires `tar`.

## Build and test

```sh
npm ci
npm run build
```

Pi loads [src/index.ts](src/index.ts) directly. `npm run build` calls `npm run typecheck` (`tsc --noEmit`); there is no generated bundle.

[CI](.github/workflows/ci.yml) uses Node.js 22.24.0. Pull requests and pushes to `main` run on Ubuntu and Windows. To run only the macOS job, select **Actions → CI → Run workflow** on GitHub or run `gh workflow run ci.yml` from the checkout.

After the build, run the same tests locally:

- Ubuntu and macOS: `npm test` runs the full suite.
- Windows: `npm run test:inheritance` runs the cross-platform snapshot inheritance suite. It covers persistent and ephemeral forks and clones, restoration, and diff queries. The directory replacement regressions use native Windows renames and simulate the Windows restriction on other platforms.

Both commands run the test files serially with deterministic model fixtures. The [test preload](test/isolate.mjs) gives tests a temporary home, Pi data directory, cache, and Git configuration, and removes the temporary home on exit. Keep the preload when running a single file:

```sh
node --import ./test/isolate.mjs --import tsx --test --test-concurrency=1 test/diff-views.test.ts
```

## Packaging

```sh
npm run test:package
```

This checks the `npm pack --dry-run --json` file list against an actual archive, using `tar` to list its contents and read the license. It also exercises local and Git installs and temporary loading with the checkout's Pi CLI. The Git test creates a temporary repository from the current files, builds and tests an independent clone, then runs regressions against the installed extension. The Git source is local, but dependency installs use a fresh npm cache and need registry access. Nothing is published.

## Host compatibility

The extension targets the latest version of Pi. `npm ci` installs the Pi development packages locked in [package-lock.json](package-lock.json). Run the build, test, and packaging commands above with the latest Pi release.
