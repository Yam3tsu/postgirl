# Working on Postgirl

This repository is a standalone Electron desktop API client. Run commands from the directory containing `package.json`. Read [README.md](README.md) for the user flow and [docs/development.md](docs/development.md) for setup and packaging. Work on the source tree. `node_modules/`, `dist/` and local profiles are generated or private.

## Start here

1. Check `git status --short --branch` and inspect the affected files, including untracked work. Preserve unrelated changes.
2. Use Node.js 24 with npm, Git and OpenSSL 3 on `PATH`. Run `npm ci` on a fresh checkout or after dependency changes. An existing installation can be reused for source-only edits.
3. Reproduce the behavior with a focused `node --test` command from the table below. Add a regression test for a bug or a unit test for new behavior. Exercise the renderer or server too when a change crosses that boundary.
4. For interactive checks use an isolated profile. On Linux, run `profile="$(mktemp -d)"` followed by `npm start -- --user-data-dir="$profile"`. Reuse that same directory to test a restart. Default profiles can contain real credentials and automatically syncing Git workspaces.

## Follow an operation through the code

- `main.cjs` selects the profile, starts Electron or dispatches `--cli`. `preload.cjs` exposes the small `window.localApp` bridge. Keep context isolation, sandboxing and the renderer's Node access settings intact.
- `backend/server.cjs` creates the backend, serves static files and routes `/api/*` and `/mock/*` on an ephemeral loopback port. `handleApi` strips the `/api` prefix and dispatches by the first path segment. Check the `handlers` map and `backend/routes/`. HTTP helpers live in `backend/http.cjs`, workspace execution in `backend/local-request.cjs` and mock matching in `backend/mock.cjs`. The renderer's `api()` helper adds the prefix in `renderer/core.js`.
- `renderer/index.html` defines the CSS and classic script order. `core.js` initializes `window.Postgirl`. Keep feature helpers in their own block, export only the needed functions and defer cross-feature calls until startup or a user action. `app.js` loads last and binds the UI. Follow request edits in `editor.js`, `auth.js` and `mock-editor.js`, then sends in `connections.js` and `response.js`.
- `workbench.js` manages draft tabs, saved tab references and layouts. `workspace-git.js` owns the connection and conflict dialogs. `performance-charts.js` draws run comparisons. Check later stylesheets such as `workbench.css` for overrides before changing `style.css`.
- `renderer/curl.js`, `exchange.js`, `mock-regex.js` and `runner-data.js` are also used from Node. Keep these shared helpers free of DOM and Electron dependencies. For a new renderer script check the load order in `index.html`, the shared loader in `test/renderer-editor.cjs` and the window fixtures in `test/renderer-fixtures.cjs`.

## Find the relevant tests

Paths in the middle column are relative to `backend/` unless otherwise marked. Run `node --test test/store.test.cjs test/backup.test.cjs` or substitute any of the test stems below using `test/<stem>.test.cjs`.

| Change | Start with | Focused test stems |
| --- | --- | --- |
| Startup, OS keyring, packaging | `profile.cjs`, `store.cjs`, `main.cjs` at the root, `scripts/linux-sandbox.cjs` at the root | `profile`, `store`, `electron-shell`, `linux-sandbox` |
| Request editor, tabs, cURL, method colors | `renderer/`, `editor-session.cjs`, `curl.cjs` | `editor-session`, `curl`, `renderer-curl`, `method-colors`, `renderer` |
| HTTP, auth, cookies, scripts | `http.cjs`, `request.cjs`, `request-{input,auth,transport}.cjs`, `auth-http.cjs`, `cookie-jar.cjs`, `script-*.cjs` and auth-specific modules | `http`, `request-input`, `request`, `request-auth`, `request-scripts`, `auth-http`, `cookie-server`, `script-runtime`, `renderer-scripts` |
| Collections, data files, backups | `collection.cjs`, `globals.cjs`, `data-backup.cjs`, `import-metadata.cjs`, `backup.cjs` | `formats`, `globals`, `data-backup`, `store`, `backup`, `server`, `server-import`, `server-mock` |
| CLI, runs, flows, performance | `cli.cjs`, `cli-files.cjs`, `runner.cjs`, `runner-sequence.cjs`, `flow-*.cjs`, `routes/{runs,flows}.cjs`, `performance*.cjs` | `cli`, `examples`, `runner`, `runner-sequence`, `flow`, `flow_graph`, `performance`, `server-flows`, `server-runner`, `renderer-data` |
| Shared workspace sync | `workspace-format.cjs`, `workspace-git.cjs`, `workspace-merge.cjs`, `workspace-sync.cjs` | `workspace-format`, `workspace-git`, `renderer-workspace-git` |
| Protocols, imports, code snippets | `grpc.cjs`, `mqtt.cjs`, `websocket.cjs`, `mcp.cjs`, `openapi.cjs`, `graphql-schema.cjs`, `codegen*.cjs` | `grpc`, `mqtt`, `websocket`, `mcp`, `server-protocols`, `formats`, `formats-har`, `formats-openapi`, `graphql-schema`, `codegen` and language-specific suites |
| CI and quality checks | `.github/workflows/ci.yml`, `.github/quality/` and `package.json` at the root | `quality`, `documentation` |

## Preserve data and behavior

- Use CommonJS `.cjs` for backend modules and tests. Follow adjacent JavaScript style, generally two spaces and single quotes. Prefer a small helper with direct tests over duplicating logic in large handlers. Use `node:path` for filesystem paths and argument arrays for child processes. Keep Windows paths in mind.
- `Store.load()` reads and migrates `local-store.json`. `Store.save()` encrypts sensitive fields on a cloned snapshot and queues file replacement. A null data path is disposable. Preserve the existing file on load or decryption failure. Check both new and existing stores when changing the model.
- For a persisted field, trace creation, editor read/write, validation, serialization, backup/restore and the Git projection. Decide which values belong only in the profile. Test workspace isolation and a save/reopen round trip. Collection roots use `items`, folders use `item`. Imported records retain original metadata in `importSource`. Keep user data and disabled fields through round trips.
- `git.cjs` supplies general Git operations and remote validation. The separate `workspace-*.cjs` modules manage automatic sync. Preserve the fixed README, versioned manifest, clean checkout checks, local credential slots and conflict review. A read-only upgrade should leave the Git commit unchanged. See [docs/workspaces.md](docs/workspaces.md).
- Treat imported scripts, local commands and remote workspaces as potentially active input. Use synthetic data, loopback services and temporary bare remotes. Keep tests independent of real accounts, user profiles and live APIs. Avoid logging sensitive bodies, keys or tokens.

## Verify and hand off

- `test/helpers.cjs` provides `makeTempDir`, `withBackend`, `api`, `startHttpServer` and `waitFor`. Use `t.after` to close extra listeners and remove fixtures. `test/renderer-editor.cjs` loads actual scripts in document order with jsdom. Prefer checking observable UI state to fixed sleeps.
- Run `npm test`, `npm run test:coverage` and `npm run quality` after code changes. CI runs tests on Node.js 22 and 24. Minimums are 95% lines, 80% branches and 85% functions on Node.js 24. Every application module must appear in `coverage.lcov`. Keep `package.json` and `.github/quality/files.cjs` aligned for new source directories.
- Keep the `files` object in `.github/quality/baseline.json` empty. Resolve violations in the affected code, including test helpers. The [CI guide](docs/development.md#continuous-integration) describes all seven metrics and the target branch check.
- For desktop or packaging changes run `npm run dist:linux`, then `npm run check:linux` and launch `./dist/linux-unpacked/postgirl --user-data-dir="$profile"` on Linux. Use the [example collection](examples/health.postgirl_collection.json) with `node examples/server.cjs`. Distinguish built targets from platforms actually exercised.
- Update the relevant [user guide](docs/usage.md), [CLI reference](docs/cli.md) or workspace guide when behavior changes. For dependency changes keep the manifest, lockfile and [third-party notices](THIRD_PARTY_NOTICES.md) consistent. Review the diff, report test results and call out any remaining limitations.
