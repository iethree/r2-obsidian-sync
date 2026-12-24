# Obsidian plugin

The plugin of [docs/technical-plan.md](../../docs/technical-plan.md) §6, around
the sync engine in [`src/sync/`](src/sync/README.md).

## Build and install

```sh
bun run build   # in this folder: writes main.js
```

The build runs `bun build --format=cjs --target=browser`, with `obsidian`,
`electron` and `@codemirror/*` external. To install the plugin by hand, copy
`manifest.json`, `main.js` and `styles.css` into
`<vault>/.obsidian/plugins/r2os-sync/`. The `obsidian` npm package provides
types only; Obsidian supplies the module at runtime.

`src/portable.test.ts` fails if the plugin, crypto or protocol sources, or
anything they import, use a Node built-in. It also builds `main.js` with the
package's build script and fails if the bundle requires anything other than
`obsidian` (plan §6.6).

## Layout

The Obsidian-free modules have tests. The modules that import `obsidian` at
runtime only connect those modules to Obsidian.

| File               | What it holds                                                                     |
| ------------------ | --------------------------------------------------------------------------------- |
| `main.ts`          | The `Plugin`: events, timers, commands, status bar, unlock and lock               |
| `session.ts`       | `SyncSession`: the engine plus the push and pull triggers (§6.2, §6.3)            |
| `account.ts`       | Enrolment, creating and unlocking the account, the vault registry (§6.1)          |
| `keyring.ts`       | Converts the keyring between crypto's raw-byte wraps and protocol's JSON          |
| `vault-adapter.ts` | The engine's `VaultAdapter` over `app.vault`, `fileManager` and `vault.adapter`   |
| `transport.ts`     | The engine's `HttpTransport` over `requestUrl`                                    |
| `head-socket.ts`   | The head-notification WebSocket, with reconnects and pings                        |
| `exclusions.ts`    | The `isExcluded` filter (§6.4)                                                    |
| `unlock-store.ts`  | Remembering the unlock in Obsidian's secret storage                               |
| `status.ts`        | What the status bar shows                                                         |
| `settings.ts`      | `data.json`: defaults and validation                                              |
| `settings-tab.ts`  | The settings tab, built from sections                                             |
| `text-diff.ts`     | Text detection and line diffs for the file history modal                          |
| `gc-summary.ts`    | The text of the cleanup (GC) dry run and result                                   |
| `ui/`              | The setup, unlock, conflicts, file history and cleanup modals; retention settings |

## Behaviour

- **Setup** (`ui/setup-modal.ts`): server URL with the admin secret or a pairing
  code, then create the account (passphrase, recovery key shown once) or unlock
  it, then pick or create the remote vault. `data.json` keeps the server,
  device token, vault ID and the vault key wrapped under MK. The wrapped key is
  not secret, and keeping it lets the plugin unlock offline.
- **Unlock**: if "remember unlock" is on and Obsidian has `app.secretStorage`
  (1.11.4+), MK is stored there. Otherwise the plugin asks for the passphrase
  on every launch. Locking, or turning the setting off, clears the stored
  secret. Keys are never written to `data.json` or IndexedDB.
- **Watcher**: vault `create`/`modify`/`delete`/`rename` events, registered
  after layout ready. A folder event also triggers a scan. Changes are pushed
  after the debounce, and at once when the app goes to the background
  (`visibilitychange`) or quits.
- **Pull**: on unlock (with a scan for offline edits), on a WebSocket head, every
  60 s, and when the app returns to the foreground. With config sync on, the
  60 s tick also scans, since vault events do not cover `.obsidian/`.
- **Remote changes**: renames are applied with `vault.rename`, not
  `fileManager.renameFile`. The device that made the rename already updated
  the links, and those edits arrive as commits of their own. Deletes go
  through `fileManager.trashFile`, so they follow the user's trash setting.
- **Version history** (`ui/history-modal.ts`, over `src/sync/history.ts`):
  "Show file history" (a command, and "Show sync history" in the file menu)
  lists every version of the file with its time, device and size. Selecting
  one shows a preview, or for text a diff against the current file. "Restore
  this version" writes it back and pushes it as a new version; history is
  never rewritten. If the file has local edits, they are pushed first so they
  stay in history; if that fails, the restore stops. "Restore a deleted file"
  lists files deleted and not recreated, and restores the last version of
  the chosen one to its old path, or to `name (restored).ext` if that path is
  taken.
- **History and cleanup** (`ui/retention-section.ts`, `ui/gc-modal.ts`): the
  checkpoint interval (default 500 commits), the retention policy (every
  version, the default, or every version from the last N days) and the
  "Clean up old versions" command. The command shows a dry run first.
  Deleting asks for the server's admin secret, which lives only in the
  modal and is never saved. See `src/sync/README.md` for how GC works.

## Extension points

- **Settings sections**: `plugin.registerSettingsSection({id, title, order,
display})`. The built-in sections use orders 0 to 30. Version history, devices
  and retention can use 50, 60 and 70.
- **Conflicts**: `main.ts` passes no `conflictResolver` to `SyncEngine.open`,
  so the engine's default applies (the three-way text merge, else a conflict
  copy). `onSyncEvent` shows a notice for every conflict event, and lists
  conflict copies in the conflicts modal until the user clears them.
- **Unlock**: `UnlockStore` stores MK itself for now. The device pairing card
  replaces it with an X-Wing device key pair, whose seed goes in secret
  storage, and a device wrap of MK on the server.
