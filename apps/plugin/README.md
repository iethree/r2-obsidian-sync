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
`<vault>/.obsidian/plugins/privatesync/`. The `obsidian` npm package provides
types only; Obsidian supplies the module at runtime.

`src/portable.test.ts` fails if the plugin, crypto or protocol sources, or
anything they import, use a Node built-in. It also builds `main.js` with the
package's build script and fails if the bundle requires anything other than
`obsidian` (plan §6.6).

## Layout

The Obsidian-free modules have tests. The modules that import `obsidian` at
runtime only connect those modules to Obsidian.

| File                  | What it holds                                                                   |
| --------------------- | ------------------------------------------------------------------------------- |
| `main.ts`             | The `Plugin`: events, timers, commands, status bar, unlock and lock             |
| `session.ts`          | `SyncSession`: the engine plus the push and pull triggers (§6.2, §6.3)          |
| `account.ts`          | Enrolment, creating and unlocking the account, the vault registry (§6.1)        |
| `keyring.ts`          | Converts the keyring and device wraps between crypto's bytes and protocol JSON  |
| `devices.ts`          | Device keys, pairing, revocation, MK rotation, the vault key commitment (§3.2)  |
| `registry.ts`         | The device registry: authorised device keys, rollback checks, migration (§3.2)  |
| `recovery.ts`         | Unlocking with the recovery key, then the forced passphrase reset (§3.2)        |
| `vault-adapter.ts`    | The engine's `VaultAdapter` over `app.vault`, `fileManager` and `vault.adapter` |
| `transport.ts`        | The engine's `HttpTransport` over `requestUrl`                                  |
| `head-socket.ts`      | The head-notification WebSocket, with reconnects and pings                      |
| `exclusions.ts`       | The `isExcluded` filter (§6.4)                                                  |
| `device-key-store.ts` | The device's X-Wing seed in Obsidian's secret storage                           |
| `status.ts`           | What the status bar shows                                                       |
| `progress-notice.ts`  | Notices for long syncs: live on mobile, a summary everywhere                    |
| `settings.ts`         | `data.json`: defaults and validation                                            |
| `settings-tab.ts`     | The settings tab, built from sections                                           |
| `text-diff.ts`        | Text detection and line diffs for the file history modal                        |
| `gc-summary.ts`       | The text of the cleanup (GC) dry run and result                                 |
| `ui/`                 | Setup, unlock, conflicts, history, cleanup, pairing, rotation, benchmark modals |
| `testing/`            | `FakeAccountServer`: the account routes in memory, for the tests                |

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
- **Recovery key** (`ui/recovery-flow.ts`, over `recovery.ts`): "Use recovery
  key instead" under the passphrase in the unlock modal and setup. The typed
  key's checksum catches typos before any request; then it opens the
  keyring's `recoveryWrappedMK`. A wrong key fails the unwrap, and each case
  has its own message. The user must then choose a new passphrase: MK is
  wrapped under it (same KDF cost, new salt) and stored with
  `PUT /v1/keyring`, conditional on the keyring version, keeping the recovery
  wrap as it was. On a 409 the plugin re-reads the keyring and retries,
  unless the recovery wrap changed (MK was rotated elsewhere), which stops
  it. Only then does it unlock, as a `"trusted"` source.
- **Vault key commitment**: the server knows each device's public key, so it
  could forge a wrap of another MK. `data.json` keeps, per vault,
  HKDF(VK, "r2os/v1/vk-commit"), recorded when the device got VK from the
  passphrase, the recovery key, a new account or authenticated pairing. An
  unlock from the device wrap must give a VK with the same commitment.
  Otherwise the plugin warns that the server may be compromised and asks for
  the passphrase.
- **Pairing** (Settings > Devices > Pair, and "Pairing code" in setup): the
  existing device shows a 20-character code, the server's 10 plus 10 secret
  ones the server never sees. The new device enrols with the server part, its
  X-Wing public key and an HMAC of the key under the code. The existing device
  polls `GET /v1/devices`, checks the HMAC, and stores a wrap of MK with an
  HMAC of its own. The new device polls for the wrap, checks that HMAC, and
  unlocks without the passphrase. Both show a fingerprint of the new key.
  Either side gives up after 10 minutes.
- **Device registry** (`registry.ts`): the device keys the account's devices
  authorised, sealed under MK in the keyring. Pairing, revocation and a
  device's own new key update it before the wrap is written; rotation wraps
  only to its keys and refuses a server device list with more. Settings >
  Devices flags listed devices it does not authorise. `deviceRegistryVersion`
  in `data.json` is the highest version seen, to refuse a rolled-back one. An
  account from before the registry gets one when the first updated device
  unlocks and the user confirms its devices (`ui/confirm-devices-modal.ts`).
- **Management proofs**: keyring writes, rotation and device wrap writes and
  deletes carry an HMAC under HKDF(MK, "r2os/v1/management")
  (`AccountClient` makes it), so they need MK, not only the device token.
- **Revocation and rotation** (Settings > Devices, while unlocked): "Revoke"
  removes the device from the registry, deletes its token and wrap, then
  opens the rotation dialog. Rotating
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
  60 s, and when the app returns to the foreground or the network comes back
  (`online`). Those last two also push anything still pending, such as a
  background flush the OS cut short. With config sync on, the 60 s tick also
  scans, since vault events do not cover `.obsidian/`. On resume, the head
  socket reconnects if it has heard nothing for two ping intervals, since a
  suspended phone can leave a dead socket that still reads as open.
- **Progress** (`src/sync/progress.ts`): a `ProgressMeter` wraps the engine's
  `VaultAdapter` and `ApiClient` and counts files read and written, chunks
  uploaded out of those the server asked for, and bytes. Once a run is long
  (20 files, 3 chunks or 8 MiB), the status bar shows the counts, for example
  `Sync: ↑ 12/40 · 48 MiB`. Obsidian mobile has no status bar, so there a
  notice shows them instead. A long run that took 10 s or more, or that showed
  the notice, ends with a "Sync finished." summary.
- **Memory** (plan §6.6): Obsidian's mobile adapter has no ranged read, so a
  pushed file is in memory once; its chunks are views into it, and each upload
  slot (3) encrypts one chunk just before sending it. A pulled file is
  assembled in one buffer (`src/sync/assemble.ts`). `src/sync/large-file.test.ts`
  checks this with a 48 MiB file.
- **Crypto benchmark** (`ui/benchmark-modal.ts`): the command "Run crypto
  benchmark (debug)" runs `@privatesync/crypto`'s `runBenchmark()` and shows which
  Argon2 backend unlocking uses. See
  [docs/mobile-testing.md](../../docs/mobile-testing.md).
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
