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

| File                  | What it holds                                                                     |
| --------------------- | --------------------------------------------------------------------------------- |
| `main.ts`             | The `Plugin`: events, timers, commands, status bar, unlock and lock               |
| `session.ts`          | `SyncSession`: the engine plus the push and pull triggers (§6.2, §6.3)            |
| `account.ts`          | Enrolment, creating and unlocking the account, the vault registry (§6.1)          |
| `keyring.ts`          | Converts the keyring and device wraps between crypto's bytes and protocol JSON    |
| `devices.ts`          | Device keys, pairing, revocation, MK rotation, the vault key commitment (§3.2)    |
| `vault-adapter.ts`    | The engine's `VaultAdapter` over `app.vault`, `fileManager` and `vault.adapter`   |
| `transport.ts`        | The engine's `HttpTransport` over `requestUrl`                                    |
| `head-socket.ts`      | The head-notification WebSocket, with reconnects and pings                        |
| `exclusions.ts`       | The `isExcluded` filter (§6.4)                                                    |
| `device-key-store.ts` | The device's X-Wing seed in Obsidian's secret storage                             |
| `status.ts`           | What the status bar shows                                                         |
| `settings.ts`         | `data.json`: defaults and validation                                              |
| `settings-tab.ts`     | The settings tab, built from sections                                             |
| `text-diff.ts`        | Text detection and line diffs for the file history modal                          |
| `gc-summary.ts`       | The text of the cleanup (GC) dry run and result                                   |
| `ui/`                 | Setup, unlock, conflicts, history, cleanup, pairing and rotation modals; sections |
| `testing/`            | `FakeAccountServer`: the account routes in memory, for the tests                  |

## Behaviour

- **Setup** (`ui/setup-modal.ts`): server URL with the admin secret or a pairing
  code, then create the account (passphrase, recovery key shown once) or unlock
  it, then pick or create the remote vault. `data.json` keeps the server,
  device token, vault ID and the vault key wrapped under MK. The wrapped key is
  not secret, and keeping it lets the plugin unlock offline.
- **Unlock** (plan §3.2): if "remember unlock" is on and Obsidian has
  `app.secretStorage` (1.11.4+), the device keeps an X-Wing seed there, and the
  server keeps a wrap of MK to its public key (`PUT /v1/devices/:id`). On
  launch the plugin fetches the wrap and decapsulates it. Otherwise it asks for
  the passphrase on every launch. A passphrase unlock (re)registers the wrap.
  Locking, or turning the setting off, clears the seed. Neither the seed nor
  MK is ever written to `data.json` or IndexedDB. An install that stored MK
  itself in secret storage (before device wraps) is moved over on its next
  launch, and the stored MK is deleted.
- **Vault key commitment**: the server knows each device's public key, so it
  could forge a wrap of another MK. `data.json` keeps, per vault,
  HKDF(VK, "r2os/v1/vk-commit"), recorded when the device got VK from the
  passphrase, a new account or authenticated pairing. An unlock from the
  device wrap must give a VK with the same commitment. Otherwise the plugin
  warns that the server may be compromised and asks for the passphrase.
- **Pairing** (Settings > Devices > Pair, and "Pairing code" in setup): the
  existing device shows a 20-character code, the server's 10 plus 10 secret
  ones the server never sees. The new device enrols with the server part, its
  X-Wing public key and an HMAC of the key under the code. The existing device
  polls `GET /v1/devices`, checks the HMAC, and stores a wrap of MK with an
  HMAC of its own. The new device polls for the wrap, checks that HMAC, and
  unlocks without the passphrase. Both show a fingerprint of the new key.
  Either side gives up after 10 minutes.
- **Revocation and rotation** (Settings > Devices): "Revoke" deletes the
  device's token and wrap at once, then opens the rotation dialog. Rotating
  needs the passphrase. The recovery key is either kept (typed in) or replaced
  by a new one, which is shown and confirmed first. `POST /v1/keyring/rotate`
  then replaces the keyring, every remaining device wrap and every vault's
  wrapped key in one transaction. Vault keys stay the same, so nothing is
  re-encrypted and running sessions carry on. If a revocation is not followed
  by a successful rotation, `rotationPending` in `data.json` keeps a warning
  in Settings > Devices.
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
display})`. The built-in sections use orders 0 to 30, Devices uses 60 and
  History and cleanup uses 70.
- **Conflicts**: `main.ts` passes no `conflictResolver` to `SyncEngine.open`,
  so the engine's default applies (the three-way text merge, else a conflict
  copy). `onSyncEvent` shows a notice for every conflict event, and lists
  conflict copies in the conflicts modal until the user clears them.
- **Unlock sources**: `plugin.unlockWith(mk, source)` takes `"trusted"` for MK
  from a source the server cannot forge (it records the vault key commitment
  and registers the device key), or `"device-wrap"` (it must match the
  commitment). A recovery-key unlock is `"trusted"`.
