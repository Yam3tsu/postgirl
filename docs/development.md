# Development

All commands run from the root of the Postgirl source repository. The desktop app uses Electron, plain JavaScript and CommonJS. You can edit the renderer directly and restart the app. There is no separate front-end build step.

## Prerequisites

| Tool | Purpose |
| --- | --- |
| Node.js 22.13 or newer and npm | Install dependencies and run the CLI and tests. Node.js 24 is the Linux development baseline. |
| Git on `PATH` | Shared workspaces and Git integration tests. |
| OpenSSL CLI with `req -addext` support | The mutual TLS test generates an ephemeral CA and two certificates in a temporary directory. OpenSSL 3 works on Linux. |
| Graphical desktop and OS keyring | Open the desktop app and persist sensitive fields. The Node test suite uses jsdom and test fixtures. |

```sh
npm ci
npm test
npm run test:coverage
npm run quality
```

`npm ci` installs the versions pinned by [package-lock.json](../package-lock.json). Installation and packaging may download Electron and build tools. `private: true` in the [manifest](../package.json) prevents accidental publication of the desktop app to the npm registry.

The test runner uses `node:test` and discovers `*.test.cjs` recursively under `test/`. Test fixtures use temporary profiles, local listeners and temporary Git repositories. The suite needs permission to open loopback ports and start child processes.

Run a focused test while iterating, for example

```sh
node --test test/curl.test.cjs test/renderer-curl.test.cjs
node --test --test-name-pattern="mutual TLS" test/request-auth.test.cjs
```

## Continuous integration

The [CI workflow](../.github/workflows/ci.yml) runs on pushes to `main`, pull requests targeting `main` and manual dispatch. The jobs run on Ubuntu. Each job installs the locked dependencies with `npm ci`. Only the package job needs the Electron binary.

| Check | Node.js | Reproduce locally |
| --- | --- | --- |
| Test suite | 22 and 24 | `npm test` |
| Coverage | 24 | `npm run test:coverage` |
| Quality and complexity | 24 | `npm run quality` |
| Linux x64 package | 24 | `npm run dist:linux` followed by `npm run check:linux` |

### Coverage

The Node.js runner enforces aggregate minimums of **95% lines, 80% branches and 85% functions**. The report includes `main.cjs`, `preload.cjs` and application scripts under `backend/`, `renderer/` and `scripts/`, including nested directories. The command prints a summary and writes `coverage.lcov`, which Git ignores. The [coverage check](../.github/quality/check-coverage.cjs) fails if an application module is missing from that report. Exercise new modules in tests so V8 measures them. When adding an application directory, update both the coverage command in [package.json](../package.json) and the [file list](../.github/quality/files.cjs).

### Quality and complexity

`npm run quality` checks syntax with `node --check` and runs the locked ESLint version with its recommended rules and [project configuration](../.github/quality/eslint.metrics.config.mjs). The [file list](../.github/quality/files.cjs) includes the application, examples, tests and quality scripts. A lint error, an incomplete result or an unrecognized metric message fails the check.

| Metric | Limit |
| --- | ---: |
| Cyclomatic complexity per function | 20 |
| Block nesting depth | 4 |
| Nested callbacks | 3 |
| Parameters per function | 6 |
| Statements per function | 60 |
| Lines per function | 150 |
| Lines per file | 600 |

All seven limits apply to every checked file. The [baseline](../.github/quality/baseline.json) has an empty `files` object. A single over-limit function or file fails the quality check. The test suite also checks that the exception list stays empty.

To reproduce a failure, run `npm run quality` and look for the file, rule and line numbers. Split a large handler by responsibility, give each helper a clear input and result, and rerun the affected tests. The `quality:update` script can record reductions in older baselines. It refuses to increase a budget or create an exception.

Pull requests also compare against the target commit when it contains a baseline. To repeat the comparison locally, set `QUALITY_BASE_SHA` to the full 40-character ID of a locally available target commit.

### Linux package check

After `npm run dist:linux`, run `npm run check:linux`. It checks the executable and the Electron and Chromium notices, then compares the packaged entry points, backend files and renderer assets byte for byte with the checkout. Rebuild after source edits. Use the isolated desktop check below to verify startup and interaction.

## Application structure

- [main.cjs](../main.cjs) starts the desktop or CLI. [preload.cjs](../preload.cjs) exposes product information and the workspace folder picker to the isolated renderer.
- [backend/server.cjs](../backend/server.cjs) creates a loopback HTTP listener on an assigned port. It serves the renderer, local API and mocks. [backend/http.cjs](../backend/http.cjs) reads bounded request bodies and decodes UTF-8 after collecting the bytes.
- [backend/routes/](../backend/routes/) groups endpoints by feature. Start at the `handlers` map in `server.cjs`. [backend/local-request.cjs](../backend/local-request.cjs) connects requests to workspace variables and cookies. [backend/mock.cjs](../backend/mock.cjs) matches incoming mock requests. Flows use [backend/flow-expression.cjs](../backend/flow-expression.cjs) for conditions and expressions.
- [backend/request.cjs](../backend/request.cjs) coordinates variables, scripts and execution. [request-input.cjs](../backend/request-input.cjs) prepares outbound URLs, headers and bodies. [request-auth.cjs](../backend/request-auth.cjs) applies authentication. [request-transport.cjs](../backend/request-transport.cjs) sends HTTP requests and reads responses.
- [backend/store.cjs](../backend/store.cjs) manages the profile's JSON state. Its write queue reports each failure to the caller and accepts later saves. Use `append` or `update` to undo a rejected insertion or record update.
- [renderer/index.html](../renderer/index.html) loads classic scripts in document order. [core.js](../renderer/core.js) creates `window.Postgirl` with shared state and UI helpers. Feature scripts keep their helpers local and expose the functions used by other features. [app.js](../renderer/app.js) loads last, wires the UI and starts the first refresh.
- [editor.js](../renderer/editor.js) reads and writes request fields, [workbench.js](../renderer/workbench.js) manages tabs and [workspace-git.js](../renderer/workspace-git.js) handles repository setup and conflict review. Follow a send action through [connections.js](../renderer/connections.js) and [response.js](../renderer/response.js).
- [test/renderer-editor.cjs](../test/renderer-editor.cjs) loads scripts from `index.html` into a jsdom window. [test/renderer.test.cjs](../test/renderer.test.cjs) runs a continuous desktop workflow with shared fixtures and separate steps for requests, flows, protocols, imports and workspaces.
- [AGENTS.md](../AGENTS.md) has a task-oriented guide to the remaining modules and tests.

## Start with an isolated Linux profile

Use a fresh directory for manual checks so saved workspaces and configured remotes remain untouched.

```sh
profile="$(mktemp -d)"
npm start -- --user-data-dir="$profile"
```

Try the [local example](../README.md), save a request, close the window and reopen the same directory to check persistence. Use another temporary directory for a [Git workspace](workspaces.md). Temporary profiles can contain credentials. Keep them private and remove your test files when finished.

## Build a desktop directory

| Command | Target | Entry point |
| --- | --- | --- |
| `npm run dist:linux` | Linux x64 | `dist/linux-unpacked/postgirl` |
| `npm run dist:windows` | Windows x64 | `dist/win-unpacked/Postgirl.exe` |
| `npm run dist:both` | Both x64 directories | Both of the above |

Keep all files in the chosen directory together. These commands produce unpacked directories. Verify startup and keyring behavior on each intended OS before shipping. The Linux smoke check above does not establish Windows runtime compatibility. Keep generated output out of source control and include the [project license](../LICENSE) and [third-party notices](../THIRD_PARTY_NOTICES.md) in release materials.

## Troubleshooting

**Linux startup and sandbox.** Launch as a regular desktop user. The `prestart` script and Linux packaging command run [scripts/linux-sandbox.cjs](../scripts/linux-sandbox.cjs). If necessary the script can link to an existing, correctly configured system helper with a matching API version. This link is machine-specific. For a build moved to another Linux machine, run `node scripts/linux-sandbox.cjs --packaged` from the source root with the build under `dist/linux-unpacked/`. If user namespaces are restricted and there is no compatible helper, configure sandbox support through the distribution.

**Profile selection.** Postgirl stores `local-store.json` under Electron's user data directory. An explicit `--user-data-dir` takes priority. When the default folder has no store, the desktop can reuse a matching older profile in place. Use a separate directory if you want to start fresh. Back up profiles before upgrading or switching machines.

**Encrypted values.** Electron's `safeStorage` protects selected values such as authentication fields, secret variables and cookies. Other profile contents may be readable. If a keyring is unavailable or decryption fails, unlock the same OS keyring in the same desktop session and restart. Preserve the existing profile. On Linux, older profiles keep their original keyring identity. If the first encrypted values in an older directory were saved under the Postgirl identity, try `npm start -- --postgirl-keyring`. To transfer data to another machine, use an [encrypted backup](usage.md).
