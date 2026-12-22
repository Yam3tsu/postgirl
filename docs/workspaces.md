# Git workspaces

A local workspace lives in your profile. Sharing gives that workspace its own Git working directory. You can commit locally with no remote, connect an existing workspace to a remote or open a checkout made by a teammate. Install Git on `PATH` and use a dedicated directory for each workspace.

![Sharing an existing workspace with an optional directory and remote](images/workspace.png)

## Decide what to share

A Git workspace is readable by everyone with repository access. Before the first push, review requests, scripts, examples, attachments, variables, history and reports. Data can remain in Git history after a later edit. Check the contents again before making a repository public.

The workspace serializer replaces recognized private values with `null` and tries to retain matching local values on pull. It also rejects some literal credentials in URLs and content. These checks are heuristic. Free text, request bodies, scripts, attachments and custom fields can still contain secrets. Use placeholders such as `{{accessToken}}`, set the value in each profile and mark the variable as secret. The profile's cookie jar, MCP configuration, editor session and Git connection details stay local.

## Start sharing

1. Open **Share** beside the workspace name in either **API Client** or **MCP**. Choose **Share current** to keep existing content or **New Git workspace** to start with a new name.
2. Select an empty directory or leave it blank to let Postgirl create one under the profile's `workspaces/` directory. Keep it separate from the application source repository.
3. Leave **Remote** blank for local commits, or enter an empty remote or an existing Postgirl workspace. A newly hosted repo with a generated README, license or other unrelated files will be rejected.
4. Choose **Share workspace** or **Create workspace**. The status at the bottom of the sidebar and the **Sync** button show the current connection.

Under **Sync → Connection**, use **Connect remote**, **Update remote** or **Disconnect remote**. Disconnecting removes `origin` and keeps the local repository. Explicitly connecting two independent Postgirl workspaces can combine their records under the remote workspace identity. Review the destination and [back up](usage.md) important data first.

For a local-only exercise, run `git init --bare /absolute/path/to/team.git` with an unused path and enter that absolute path as the remote. For hosted Git, configure a credential helper or SSH key for the desktop session. Background jobs disable terminal prompts. Keep credentials out of URLs.

## Open a teammate's workspace

Use Git to clone the trusted repository into a new directory. Open **Share** or **Sync**, select **Add clone**, browse to the checkout root and confirm. Postgirl reads its local branch and `origin`. A valid clone can be opened offline. A workspace already present in the profile cannot be added twice.

The checkout needs a local branch and a clean working tree. Postgirl validates the committed files before loading them. If you see **This repository is not a Postgirl workspace.**, check the directory, branch and remote. A source checkout, a generic Git repo or an empty clone is not a workspace. Preserve manual changes elsewhere before retrying. Do not edit the managed files to work around validation.

## Sync and conflicts

The desktop schedules sync about 600 ms after saves and checks linked workspaces every 45 seconds. With a remote it fetches changes, fast-forwards or merges as needed, and pushes local commits. Use **Sync now** for an immediate attempt. If the remote becomes unavailable, continue working locally and check the connection status when it returns.

Independent field edits can merge automatically. Variables with unique names merge by key. Ordered lists such as query parameters or multipart rows are treated as a unit.

1. Open **Conflicts → Review conflicts**. Requests appear in two read-only panes with matching sections and highlighted differences. Other records show their details.
2. Choose **Use local** or **Use incoming** for each conflicting file. Your choice determines conflicting fields, including deletions. Independent edits are kept.
3. Choose **Merge and sync**. If the comparison has changed, reopen it and review the current versions.

## Managed directory layout

New repositories use format `postgirl-workspace`, version 1. Postgirl writes a fixed `README.md`. Paths use stable record identifiers. Parent IDs and positions preserve nested folders and order. Directories with no records may be absent.

```text
README.md
workspace.json
globals.json
collections/<id>/collection.json
collections/<id>/folders/<id>.json
collections/<id>/requests/<id>.json
environments/
flows/
api-specs/
header-presets/
history/
runner-runs/
performance-runs/
```

Postgirl checks a limit of 20,000 JSON files and 128 MiB of workspace data. The [format implementation](../backend/workspace-format.cjs) defines the manifest, supported sections, private fields and validation rules.
