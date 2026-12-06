# Pi Tree Versioning

[简体中文](README.zh-CN.md)

Keep file history alongside pi's native session tree: save checkpoints after each processing round, inspect changes, and restore saved files when navigating, forking, or on demand at the current position. The interface supports English and Simplified Chinese.

**With file restoration enabled (the default), `/tree` or `/fork` can overwrite unsnapshotted edits.** Read the [restoration rules](#restoring-files) before using these commands.

## Install

The extension supports the **latest version of Pi** (`@earendil-works/pi-coding-agent`). You also need Git, Node.js, and the npm CLI.

```sh
pi install npm:pi-tree-versioning
```

Alternatively, install directly from Git:

```sh
pi install git:github.com/nosweet789/pi-tree-versioning
```

Pi downloads the extension and installs its dependencies. Start pi in the Git project you want to work on, or use `/reload` in an existing session.

To try it for one invocation:

```sh
pi -e npm:pi-tree-versioning
```

Temporary loading leaves package declarations unchanged. Downloaded files are cached, and session history, snapshots, and saved extension preferences use their normal storage.

`pi install` adds the package to your user settings. Add `--local` to use the project's `.pi/settings.json`; project resources load after you grant trust. Other existing settings are preserved.

### Update or remove

```sh
pi update npm:pi-tree-versioning
pi remove npm:pi-tree-versioning
```

Use the same source and scope as installation, adding `--local` for a project install. Plain `pi update` updates pi itself. To pin an extension version, append `@<version>` to its npm source or `@<tag-or-commit>` to its Git source. Pinned sources do not update to newer versions. Removing the extension leaves saved snapshots on disk.

### Load a local checkout

Run `npm ci` in the checkout, then load it from your working project:

```sh
pi -e /absolute/path/to/pi-tree-versioning
```

For a persistent local installation, use `pi install /absolute/path/to/pi-tree-versioning`. Keep that checkout and its dependencies available: pi loads local paths in place.

## View changes

In a Git working tree, the extension captures a **session baseline** on activation, including existing uncommitted edits. Each complete processing round saves a checkpoint when pi settles and waits for input, including interruption and error stops. Steering, queued input, and automatic retries stay within the continuous round.

If a session starts outside a Git working tree and has no saved file history, the extension skips file versioning. Chat and native `/tree`, `/fork`, and `/clone` still work without restoring files. `/tree-versioning-diff` explains why no diff is available.

Each checkpoint adds a card listing the changed files and how many lines were added and deleted in each text file. Above the list, the card uses the round's saved net diff to show the total number of changed files and the nonzero counts for modified, added, and deleted files. Type changes count as modifications in the summary. Bold paths and themed diff colors distinguish file statuses, additions, deletions, and context; status text and `+`/`-` markers remain visible. Use pi's **expand tool output** action, **Ctrl+O** by default, to inspect text patches. Binary files show change summaries. An unchanged round still gets a checkpoint and an empty-diff card.

When native `/tree` lands on a checkpoint whose saved card isn't on the current branch, a round diff preview appears above the editor, even with file restoration off. Use the same tool-output toggle to expand it. If the diff doesn't fit, `/tree-versioning-diff round` opens the full comparison in the scrollable viewer. Widen the terminal if the preview can't show the whole command.

To view the current branch's saved total diff:

```text
/tree-versioning-diff
```

The read-only viewer compares the session baseline with the current branch's saved checkpoint. Above the file list, it shows the total number of files that differ between those endpoints and nonzero counts for modified, added, and deleted files. Type changes count as modifications in the summary. Later disk edits belong to the workspace comparison described below.

The viewer opens in the bottom input area, like pi's `/tree` and `/resume`, and restores your input and focus when closed. Its panel uses at most half the terminal height, shrinking for short content or other widgets. Long diffs scroll inside the panel. Close help stays at the bottom; if the key guide is too wide, scroll to the start for the complete guide. If the terminal is too small or other widgets fill the input area, enlarge the window or reduce those widgets to see both content and controls.

Default viewer keys are **Ctrl+O** to expand patches, **↑/↓** to scroll, **Page Up/Page Down** to move by page, and **Escape** to close. Your pi keybindings apply. Use `/tree-versioning-diff help` for help; in RPC, print, or JSON mode, query `session_diff` with `scope: "session"`.

Cards display the comparison saved at capture time and render in the current language and theme after reopening. They are for display only; agent queries through the tools below enter model context normally. Paths and code retain their original text, with terminal control bytes shown as visible escapes. Review session exports before sharing, because cards can contain source text.

## Restoring files

File restoration is **on by default**. Use these commands to check the switch, change it, or restore files at your current position:

```text
/tree-versioning-restore
/tree-versioning-restore off
/tree-versioning-restore on
/tree-versioning-restore here
```

No argument, or `help`, shows the current state and usage (on stderr in print and JSON modes). The choice is saved globally in the extension's `tree-versioning/preferences.json`, under the pi data directory. It applies across workspaces, new sessions, session switches, reloads, and restarts; a new session does **not** reset it to on. Other already-running pi instances pick up the saved choice when their extension runtime reloads, for example with `/reload`.

With restoration **off**, `/tree` and `/fork` keep current disk files and `here` is unavailable. Baseline and checkpoint capture, diff cards and queries, and fork/clone snapshot inheritance continue normally. A subsequent round records the actual disk state, even if it differs from the conversation's historical position.

Turning restoration off invalidates pending restores that have not started writing; turning it back on cannot revive them. `on` does **not** restore the current position immediately or replay earlier navigation. Switching does not interrupt a synchronous write already in progress.

**Restoration directly applies the target snapshot. It overwrites unsnapshotted managed-file edits and deletes new managed files absent from the target, without merging or making a backup.** Native `/tree` and `/fork` do not add a file restoration confirmation. Back up important edits before restoring.

Use `/tree-versioning-restore here` to restore saved files without moving in the session tree or creating a checkpoint. The dialog identifies the actual checkpoint or session baseline and asks for confirmation before writing. If you decline, confirmation is unavailable, or the request becomes stale (for example, because you change position or turn restoration off), it writes no files. The dialog shows the terminal keys (default: **y** to restore, **Escape** to cancel). If the whole warning does not fit, enlarge the terminal before confirming. RPC clients must support confirmation dialogs.

This table applies only when the session has file versioning active.

| Operation | File behavior with restoration on |
| --- | --- |
| Successful `/tree` navigation | Restore the actual destination's saved state |
| Successful `/fork` in the same workspace | Inherit history, then restore the fork destination |
| Confirmed `/tree-versioning-restore here` | Restore the current position's saved state without navigating |
| `/clone` in the same workspace | Inherit history and keep current disk edits |
| Startup, reload, reopening, or session switching | Read history or establish a baseline; keep current files |
| Cancelled/failed navigation or fork, or selecting the current destination | Keep current files |

Checkpoints represent **complete processing rounds**, rather than every message or tool step. At a destination without its own checkpoint, restoration follows that destination's ancestors to the nearest preceding checkpoint, or an applicable baseline. The notification names the state actually restored. Pi's native destination is authoritative: selecting a user message resumes at its parent.

A fork or clone inherits the source baseline and only the copied path's checkpoints. Saved-session comparisons continue from that inherited baseline. Once inheritance completes, the child owns its snapshots independently, so clearing the source history later leaves the child's history usable. This inheritance applies within the same Git working tree. If a copied label cannot be distinguished from a label added during startup, the extension reports that inheritance is unavailable rather than restoring from an unverified node. If more than one fork or clone request could have produced the same native copy, the extension only inherits history that agrees across those requests. It only restores automatically if all matching requests still authorize restoration. Otherwise, with restoration enabled and history available, use `/tree-versioning-restore here` to review and confirm the target.

### When an operation fails

- **Preference failures:** if loading or reading preferences before a save fails, the extension reports the error and disables restoration for that runtime; file-history initialization and collection remain independent. Damaged preferences are left untouched: correct the file, then reload or retry the command. If the new preferences cannot be written, the previous choice remains. If they were saved but the lock could not be removed, the new choice is already in effect; the error concerns lock cleanup.
- **Busy preference lock:** preference saves are serialized across pi processes. If the lock stays busy for five seconds, the save fails and this runtime disables restoration rather than assuming the saved switch is safe. A terminated writer can leave `tree-versioning/preferences.json.lock` under the pi data directory. Stop all pi processes using that data directory before removing this lock directory and retrying.
- **Capture failure:** the extension reports that the round was not recorded. If only the diff comparison fails, the checkpoint remains recorded and its card reports the comparison error.
- **Missing, damaged, or uncovered history:** files stay in place and the extension reports the unavailable history. Queries report an error rather than an empty diff or a substitute from another branch.
- **Restore failure:** the native conversation destination remains selected, and **files may be partially restored**. If a fork already succeeded, the child session remains. Inspect the files and resolve the error, then use `/tree-versioning-restore here` to retry at the current position.

On first activation in an existing session, the baseline covers the activation position and new descendants. Earlier nodes and descendants already present at activation remain uncovered. Opening or reloading a session does not retry a failed restoration.

## Agent tools

Ask the agent to inspect restoration status and file history using these read-only tools:

- `tree_versioning_status`: no parameters; returns the current runtime's effective `{ "restoreEnabled": true }` or `{ "restoreEnabled": false }`. It does not scan files, restore them, or change preferences. Use the user command above to change the switch.
- `session_checkpoints`: list the session's baseline, checkpoints, native node associations, applicable snapshot, and frozen repository coverage.
- `session_diff`: compare saved states or the current workspace, with explicit endpoints and repository coverage.

| `scope` | From | To |
| --- | --- | --- |
| `workspace` (default) | Current path's nearest checkpoint, or applicable baseline | Current disk files |
| `turn` | Selected checkpoint's preceding checkpoint, or applicable baseline | Selected checkpoint |
| `session` | Session baseline | Current path's saved checkpoint |

For `turn`, optional `checkpointId` selects an ID from `session_checkpoints`; omitting it uses the current path's nearest checkpoint. Optional `files` filters by exact outer-workspace-relative paths, including nested prefixes such as `nested/notes.txt`. Copy the reported path verbatim. For `@notes.txt`, a literal `@notes.txt` at either endpoint takes precedence; otherwise it is shorthand for `notes.txt`. Without a literal match, the path after `@` must be a valid relative path. An empty array selects no files; globs are not supported.

A filename component that is not valid UTF-8 is displayed as `./bytes:<lowercase hex>`. Keep the `./` when filtering: `dir/./bytes:ff` names a single byte `ff`, while `dir/bytes:ff` names the ordinary text file. On POSIX, accessing Git through directory names containing these bytes also requires `/bin/sh`. If two directories have the same decoded spelling, the extension uses the physical launch directory for its own file history; it does not change how other Pi tools resolve paths. Pi itself may reject the decoded working directory as missing before extensions start. If that happens, launch Pi from a UTF-8 directory in the intended working tree, if one is available.

Before the first checkpoint, `session` compares the baseline to itself and `turn` reports `no_checkpoint`. A missing or damaged required snapshot is an error. Queries leave workspace files, the native tree position, and checkpoints unchanged; the normal end-of-round capture still runs after an agent round containing only queries.

Tool output is limited to approximately **50 KiB / 2000 lines**. Larger results provide `output.fullOutputPath`, a private temporary JSON file containing the full result. In that case, omitted `files`, `checkpoints`, or `coverage` data is in the export, not empty; `output.totalRepositories` gives the repository count.

## Nested repositories

To include ordinary independent repositories inside your workspace, set a search depth, then start a **new session**:

```text
/tree-versioning-repository-depth 1
/new
```

The default is **0** (only the outer repository). Depth counts directory levels from the outer Git root: `nested/` is depth 1 and `packages/example/` is depth 2. It does not reset at each repository. Without an argument, the command shows the configured depth and the current session's actual coverage. The setting is saved per workspace in the extension's preferences; it does not change Git or pi settings.

A new baseline automatically includes **all qualifying repositories** within the depth, including repositories under parent-ignored directories—not only those the agent edits. Each repository uses its own tracked-file and ignore rules. Cards and queries show the covered repository paths (`.` means the outer root), and file paths retain their outer-workspace prefix.

**Included repositories participate in file restoration.** With restoration on, `/tree` and `/fork` can overwrite their unsnapshotted managed edits without a backup. `/clone` inherits coverage and history without restoring files.

Coverage is fixed when the baseline is created. Raising or lowering the setting, reloading, or reopening does not change an existing session; fork/clone inherit the source coverage regardless of the current preference. Earlier-format sessions remain root-only. Repositories created later are not automatically enrolled. If a newly created repository intersects saved managed paths, capture and restoration fail rather than treating the transition as ordinary file deletion.

Search does not follow directory symlinks or enter Git administrative data, submodules, or nested worktrees/redirected Git directories. It is limited to 10,000 examined directory entries, 256 repositories including the outer root, and a 30-second discovery budget. Search failures or exhausted limits do not publish a partial baseline. Missing, inaccessible, replaced, or administratively relocated enrolled repositories prevent capture and fail restoration preflight before any repository's files are written. Resolve the problem before retrying; Git branch or HEAD changes alone do not change repository identity.

## File scope and storage

By default, the extension manages the **whole outer Git working tree**, including when pi starts in a subdirectory. Enrolled nested repositories use the same rules independently:

- Tracked files, including tracked paths that match ignore rules.
- Non-ignored untracked files.
- File additions, deletions, binary contents, executable flags, and symbolic links.

Files ignored and untracked by their owning repository, unenrolled nested repositories, Git administrative data, submodule contents, and paths outside the outer working tree are excluded. Symbolic links are stored as links rather than followed. The extension preserves Git HEAD, branch selection, and the index.

On POSIX, restoring over an existing regular file keeps its current read/write permission bits and applies the saved executable flag. If the file must be recreated without a regular predecessor, it starts with owner-only access. Snapshots do not record ownership, ACLs, or special mode bits.

Snapshots live under `~/.pi/agent/tree-versioning/<session-id>/`, following `PI_CODING_AGENT_DIR` when set. Keep the pi data directory and session files outside the managed working tree. Persistent sessions retain their file history across restarts; `--no-session` conversations end with the process.

New round checkpoints within a session share one full snapshot when their managed file states are identical. Each round keeps its own checkpoint and diff card. The baseline is stored separately, and forks and clones keep their own copies of inherited data. Existing snapshots stay readable without migration.

Snapshots are cleaned up manually. If removing a session's history, remove its snapshot directory as a whole rather than deleting individual files that checkpoints may share. Cross-machine synchronization is not supported. Large worktrees can use substantial memory and disk space, and long restores can pause the UI. Concurrent file writes and multi-file restoration have no cross-file atomicity guarantee.

## Language

Choose the extension's interface language:

```text
/tree-versioning-language en
/tree-versioning-language zh-CN
/tree-versioning-language auto
```

Use `/tree-versioning-language help` to see the current preference. The selection is saved in the extension's `tree-versioning/preferences.json` and carries across sessions and restarts. Existing cards render in the selected language; checkpoints and comparison results remain the same.

`auto` checks `LC_ALL`, `LC_MESSAGES`, `LANG`, then the system locale. Simplified Chinese locales (`zh`, `zh-CN`, `zh-SG`, and `zh-Hans` variants) select `zh-CN`; other locales use English. Explicit `en` or `zh-CN` takes precedence.

Language selection applies to this extension's UI. Pi's native UI follows its own settings; tool names, parameters, status codes, file paths, and code retain their original form.

## License

[MIT](LICENSE). Copyright (c) 2026 nosweet789.
