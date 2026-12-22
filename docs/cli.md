# Collection runner and CLI

## Run a JSON file

Install dependencies with `npm ci`. Start `node examples/server.cjs` in one terminal. From the repository root in another terminal, try

```sh
node backend/cli.cjs help
node backend/cli.cjs requests examples/health.postgirl_collection.json --format text
node backend/cli.cjs run examples/health.postgirl_collection.json -i Health -r cli
node backend/cli.cjs run examples/health.postgirl_collection.json -n 2 -r junit
```

The first run sends one GET request. The second runs the same check twice and prints a JUnit report. Stop the example server with Ctrl+C.

A target ending in `.json` uses a disposable, in-memory store and cookie jar. File runs leave your desktop profile alone. Requests and scripts can still affect the services they call. Use trusted collections and review [what imports preserve](usage.md).

## Run a saved collection

Use the Electron entry point for desktop data. Close the desktop window before using the same profile from a separate process. On Linux, after [building](development.md), run

```sh
./dist/linux-unpacked/postgirl --cli list --format text
./dist/linux-unpacked/postgirl --cli history --format text
```

Copy an ID from `list` into `--cli requests <collection-id>` or `--cli run <collection-id>`. Use the actual ID in place of the placeholder. In development use `npm start -- --cli list`. Put Electron profile options before `--cli`.

Saved runs use the active workspace and its keyring. The CLI disables automatic Git sync for its process. Open the desktop to synchronize saved changes. The plain Node entry point supports help and collection files.

## Run options

| Option | Meaning |
| --- | --- |
| `-i`, `--request` | Select a request or folder by ID, name or path such as `Orders/List orders`. Repeat to combine selections. Use paths or IDs for ambiguous names. |
| `-e`, `--environment` | Supply an environment JSON file for file runs, or an environment ID for a saved collection. |
| `-g`, `--globals` | Load a Globals JSON file for a file run. |
| `--env-var key=value`, `--global-var key=value` | Override file values. Repeat for multiple variables. Avoid passing secrets in command arguments. |
| `-d`, `--iterations` | Read a CSV with a header row or a JSON array of flat objects. Each row supplies values for one iteration. |
| `-n`, `--iteration-count` | Run 1–100 iterations. A shorter count truncates input. A longer count repeats the last row. |
| `--delay` | Wait 0–30,000 milliseconds between requests. |
| `--bail` | Stop on a failure. |
| `-r`, `--format` | Choose one reporter. JSON is the default. `text` and `cli` print readable output. `junit` is available for runs. |

The file limits are 20 MiB per collection, 2 MiB each for environment and Globals files, and 10 MiB for runner data with up to 100 rows. `collection run` is an alias for `run`.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded and the run reported no failures. |
| `1` | Invalid arguments or input, backend error or failed runner job. |
| `2` | The run report contains request errors or failed tests. |

### Generated commands

Select **Postgirl CLI · Collection** and click **Code snippet** to generate a POSIX shell script that expects `postgirl` on `PATH`. **External CLI** uses `COLLECTION_CLI` for the path to one executable supporting `collection run <file>`. Both can write request details into a temporary collection. Review the snippet, file paths and warnings before running or sharing it.
