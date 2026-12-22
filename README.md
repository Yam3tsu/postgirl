# Postgirl

Postgirl is a desktop API client for building, testing and sharing requests. Start with a local workspace. When you want to collaborate, connect it to a dedicated Git repository. The desktop app and the built-in collection runner work without a hosted account.

![Postgirl on Linux with a collection of order requests and a Git workspace](docs/images/client.png)

## Run from source

Use Node.js 22.13 or newer with npm. Node.js 24 is the tested development version. The desktop app needs a graphical session and uses the OS keyring to save credentials. Install Git for shared workspaces.

From the repository root, run

```sh
npm ci
npm start
```

The first install downloads dependencies and Electron. On Linux, run as a regular user. See [development and troubleshooting](docs/development.md) for the sandbox, keyring, tests and packaging.

## Try a request locally

1. Start the [example service](examples/server.cjs) in another terminal with `node examples/server.cjs`.
2. In **API Client**, choose **New request** and paste the following command into the URL field.

   ```sh
   curl -H "Accept: application/json" http://127.0.0.1:3210/health
   ```

3. Check **Headers** and click **Send**. The response should be `200` with `{"status":"ok"}`.
4. Choose **Import → Collection, API or data file** and open the [sample collection](examples/health.postgirl_collection.json). Run **Health** and check **Test Results**.

You can also run the same collection from a terminal while the service is running.

```sh
node backend/cli.cjs run examples/health.postgirl_collection.json -r cli
```

Look for `PASS Service is healthy`. Stop the example service with Ctrl+C.

## Guides

- [Using Postgirl](docs/usage.md) covers request tabs, cURL, variables, scripts, protocols, imports and encrypted backups.
- [Git workspaces](docs/workspaces.md) explains what gets shared, how to add a clone and how to resolve conflicts.
- [Running collections](docs/cli.md) covers file runs, saved collections, iteration data, reports and exit codes.
- [Development](docs/development.md) describes the project structure, prerequisites, Linux and Windows build targets, and verification.
- [AGENTS.md](AGENTS.md) maps common changes to the implementation and focused tests.

## Before sharing

Review requests, scripts, history, reports and files before connecting a remote. The Git repository and ordinary JSON exports can contain sensitive data. Use the encrypted backup for a portable copy of your profile. Run scripts, MCP servers and imported collections only when you trust their source.

## Contributing and license

Include a test that demonstrates the change. Run `npm test`, `npm run test:coverage` and `npm run quality` with Git and OpenSSL on your path. See the [CI checks](docs/development.md#continuous-integration) for the coverage thresholds, complexity limits and Linux package check. All seven complexity limits apply to application code, tests, examples and quality scripts without file exceptions. For visible changes, include a screenshot with sample data.

Postgirl is licensed under [GPL-3.0-only](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for dependency information.
