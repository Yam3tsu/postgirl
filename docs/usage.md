# Using Postgirl

Follow the [local example](../README.md) to send a request without an external API.

## Workspaces, requests and history

Switch workspaces in the top bar. Collections, environments, Globals, Flows and history belong to a workspace. The cookie jar and MCP server configuration belong to the desktop profile. **Share** and **Sync** are available from both **API Client** and **MCP**. See [Git workspaces](workspaces.md) before sharing.

Create a collection with the plus button beside the filter. Add folders to organize requests. Choose **New request**, set a method and URL, edit the request tabs and click **Send**. Click **Save** to keep your changes. The layout button switches between stacked and side-by-side panes.

Saved tabs and their layout reopen on startup. Drafts and responses stay in memory while the window is open. **History** opens a detached copy so you can inspect or rerun a past request. **Cancel** stops waiting for an HTTP response. It cannot undo work already performed by a server.

If a save fails, check disk access and the [OS keyring](development.md#troubleshooting), then retry. A failed workspace deletion keeps the workspace available. Rejected collection imports, variable changes and MCP server updates keep the previous data. A later successful save does not retry those rejected edits.

## Paste cURL

Paste a complete `curl` command into the URL field. The parser reads text locally and fills the draft without executing a shell or sending the request. It accepts common multiline commands, headers, query parameters, authentication, cookies and body formats. A cookie from the command appears in the `Cookie` header. Check the preview and any warnings before sending.

The draft keeps its request identity, folder and scripts. Pasting can replace its URL, method, headers, auth and body. Use a new tab to keep both versions. File references are placeholders. Select the local files yourself. Some command-line options have no equivalent in the editor. For a new collection use **Import → cURL command**.

## Variables and scripts

Use **Variables** to edit the active environment and workspace Globals. Use `{{baseUrl}}/health` in the URL or reference variables in request fields. For HTTP requests the more specific scope wins, in ascending order from Globals to collection, environment and iteration data. Disabled entries are skipped. A script can also set local variables for the current execution.

**Scripts** provides pre-request and post-response code. Collection and folder scripts can apply to multiple requests. For example, a post-response test can check the local service.

```js
pm.test('Service is healthy', () => {
  pm.expect(pm.response.code).to.equal(200);
  pm.expect(pm.response.json().status).to.equal('ok');
});
```

The script API includes `pm.request`, `pm.response`, `pm.variables`, `pm.environment`, `pm.collectionVariables`, `pm.globals`, `pm.iterationData` and `pm.sendRequest`. Support is partial. Scripts can send requests and modify state. Review them before running them, including those received through Git.

## Requests and tools

- **HTTP** supports query and header rows, raw bodies, forms, files, authentication and cookies. Request-level mutual TLS uses a PEM certificate and private key. Redirects are disabled for these requests. OAuth token exchanges have separate configuration.
- **GraphQL**, **gRPC**, **WebSocket** and **MQTT** have protocol-specific controls. For gRPC, supply local proto files. Streaming uses finite message lists. The editor does not discover services through server reflection.
- **Response** includes body, preview, cookies, headers and test results. The PDF preview renders one page at a time with local PDF.js.
- **Run collection** runs selected requests with optional JSON or CSV data. Pause takes effect after the active request. See the [CLI guide](cli.md) for automated runs. **Flows** connects steps in a graph.
- **Performance** generates traffic against the selected target. Use an authorized service and start with low concurrency. **Mock** lets you define local example responses.
- **MCP** connects to a local command over stdio or a server over Streamable HTTP or SSE. A local command starts a process with your user permissions. Review the command, arguments and environment before connecting.

## Import, export and restore

**Import → Collection, API or data file** accepts collection JSON, environment and Globals files, data exports, OpenAPI/Swagger, HAR and GraphQL schemas. OpenAPI conversion resolves local references. Check the generated requests and auth settings before sending. Shared variables with duplicate names need particular care because incoming Globals take priority.

| Operation | Effect |
| --- | --- |
| Export a collection, environment or Globals | Creates a readable JSON file. Review values, headers, examples and scripts before sharing. |
| Import a data export | Adds supported records to the current workspace. Review the import summary for skipped sections. |
| **More → Export encrypted backup** | Saves a passphrase-protected copy of the profile data. Git connections and repository directories are excluded. |
| **Import → Restore backup** | Replaces the profile's stored data across workspaces after confirmation. Finish active collection runs first. Git links need to be configured again. |

Postgirl writes the collection ID to `info.id` and sets `info.schema` to `urn:postgirl:collection/v2.1.0/collection.json`. Environment and Globals exports use `variableScope`. Globals also include `exportedAt` and `exportedUsing`. Earlier namespaced variable scopes are recognized on import. Tools that require a specific schema URL or producer-specific metadata may need an adapter. Opaque imported fields can be retained for later export even when the editor cannot change them.

For backups, use a passphrase of 12 to 1,024 UTF-8 bytes and keep it separately. The payload limit is 32 MiB and the backup file limit is 48 MiB. Export a backup of the current profile before replacing it. For keyring and profile issues see [troubleshooting](development.md).
