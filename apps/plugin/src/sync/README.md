# Sync engine

The sync engine from [docs/technical-plan.md](../../../../docs/technical-plan.md)
§4.1 to §4.3, §6.2 and §6.3. It has no dependency on Obsidian, Node or Bun
(`portable.test.ts` enforces this), so tests run it against an in-memory vault
and a fake server.

## Pieces

| File             | What it holds                                                                        |
| ---------------- | ------------------------------------------------------------------------------------ |
| `engine.ts`      | `SyncEngine`: change notifications, push, pull, apply, scan                          |
| `types.ts`       | `VaultAdapter`, `IndexStore`, `Clock` and the index records                          |
| `api.ts`         | `ApiClient`: the vault routes of §5.1                                                |
| `http-api.ts`    | `HttpApiClient`, over an injectable transport (`requestUrl` in the plugin, or fetch) |
| `index-store.ts` | `IndexedDbIndexStore` (the plugin) and `MemoryIndexStore` (tests)                    |
| `queue.ts`       | `ChangeQueue`: the debounce (2 s quiet, 30 s max wait)                               |
| `codec.ts`       | Sealing and opening commits and checkpoints; SHA-256                                 |
| `conflict.ts`    | `ConflictResolver`, the keep-both resolver, conflict copy names                      |
| `merge.ts`       | `mergeResolver`: the default, a three-way merge for text files                       |
| `history.ts`     | `VersionHistory`: versions and deleted files from the log; `restoreVersion`          |
| `testing/`       | `MemoryVault`, `FakeServer`, `ManualClock`, `TestDevice`                             |

## Wiring it up

```ts
const engine = await SyncEngine.open({
  vaultId,
  deviceId,
  keys: deriveVaultSubkeys(vk),
  vault: adapter,
  api: new HttpApiClient({ baseUrl, deviceToken, transport }),
  index: await IndexedDbIndexStore.open(vaultId),
  isExcluded,
});
// vault events → engine.notifyChange(path) / engine.notifyRename(from, to)
await engine.sync({ scan: true }); // on start
// on a WebSocket head, every 60 s, on resume: engine.pull()
// on visibilitychange to hidden, on quit: engine.flush()
```

## How it works

**Local changes.** Vault events only mark paths dirty. When a push runs, each
dirty path is compared with its index record: the file has a local change when
its SHA-256 differs from `syncedSha256` (a missing file counts as `null`). That
gives a put, a delete or nothing. A queued rename becomes a `rename` change when
the old path is gone and the new path holds a file the server does not have yet;
a put follows if the content changed too. Rename chains are joined first.

**Push.** Read, hash, split into 4 MiB chunks, compute chunk IDs, ask the server
which are missing, encrypt and upload those with 3 in flight, then send one
encrypted commit built on `lastSeq`. A batch over 32 MiB or 500 files becomes
several commits. On a 409 the engine pulls (applying the other commits, with
the conflict rules below), plans the changes again from the same paths, and
retries, up to 5 times. A failed automatic push goes back on the queue and is
retried after 30 s.

**Pull.** A device with `lastSeq` 0 first loads the latest checkpoint, if any.
Then it pages through `GET /commits?after=lastSeq`, checks the seqs are
contiguous, decrypts each commit and applies it through the `VaultAdapter`. The
index and `lastSeq` are written after each commit. Applying a commit twice is
harmless, because a put whose content is already there only updates the index.

**Echo suppression.** Before each write, delete or rename the engine records the
path and the hash it is writing. When the vault event for it arrives, the
engine checks the file still has that hash and drops the event.

**Rollback detection.** The index keeps the highest head the server has
reported. A lower head later, from a listing or a 409, raises `RollbackError`
and emits a `rollback` event. The engine then refuses to sync until it is
reopened, and reopening detects it again.

**Envelope binding.** Commits and checkpoints are sealed under k_meta. The
envelope's AAD object ID is the decimal seq: `baseSeq + 1` for a commit, the
snapshot seq for a checkpoint. The server therefore cannot replay or reorder
commits, or serve a checkpoint as another seq.

## Conflicts

Plan §4.3. The rules apply when a remote change meets a file with a local
change not yet pushed. A local change is a current hash that differs from
`syncedSha256`, so this also covers the plan's `prevSha256` test: the engine
applies every commit in order, so a remote `prevSha256` always equals the
local `syncedSha256`, and the question is whether the local file moved on.

- **Remote put, local edit, different content:** the `ConflictResolver`
  decides. The default, `mergeResolver` (`merge.ts`), does a line-based
  three-way merge with `node-diff3` for `.md`, `.canvas`, `.txt` and `.json`
  files. The base is the version this device last synced, downloaded from
  the server. A clean merge replaces the local file, is pushed as a normal
  edit on top of the remote version, and emits a `conflict` event with kind
  `merged`. Edits to the same or adjacent lines, a file of another type, a
  file over 2 MiB, invalid UTF-8, a missing base (new on both sides, or its
  chunks are gone) or a merged JSON file that no longer parses all give a
  conflict copy instead: the local file stays, and the remote version is
  written as `name (conflict <device> <yyyy-mm-dd hh.mm>).ext`. Both are then
  pushed, and a `conflict` event with kind `both-modified` and the
  `copyPath` tells the UI. `keepBothResolver` always copies.
- **Remote put, local delete:** the modify wins and the file comes back
  (`delete-vs-modify`, `kept: "remote"`).
- **Remote delete, local edit:** the edit wins and is uploaded again as a new
  file (`delete-vs-modify`, `kept: "local"`).
- **Remote rename, local edit of the old path:** if the new path is free, the
  local file moves there with its edit, which is then pushed as a put. A
  later remote edit of the new path meets it in the resolver as above.
- **Remote put, local rename not yet pushed:** the remote edit follows the
  file to its new name. An unedited file takes the remote content; an edited
  one goes to the resolver, with its conflict copy next to the new name. The
  rename is then pushed as a rename of the remote version.
- **Same content on both sides:** no conflict; the index adopts the remote
  version.

## Version history

Plan §6.5. `VersionHistory` (`history.ts`) is separate from the engine and only
reads from the server. It decrypts the commit log once, then fetches only the
commits after the last one it saw, and tracks each file from its first put to
its delete, following renames.

- `versions(path)`: every version of the file at `path`, newest first, with
  seq, time, device, size, SHA-256 and chunks. It includes the file's versions
  under earlier names and versions of files deleted at `path` before it. A
  rename adds a version with the same content and `kind: "rename"`.
- `deletedFiles()`: files whose last change was a delete and whose path is
  still free, one per path, with the version before the delete.
- `content(version)`: downloads, decrypts and checks a version. Throws
  `VersionUnavailableError` if GC deleted its chunks.

If GC pruned the start of the log (a 410), history starts from the latest
checkpoint: its files appear as versions with `kind: "checkpoint"` and no
device, and `startSeq` says where history begins. If the server's log is
shorter than what was replayed, history is rebuilt; the engine reports the
rollback.

`restoreVersion` writes a version's content back to the vault and pushes it
through the normal push path, so it lands as a new commit on top of the
current one. A file already at the path is pushed first, so unsynced edits
stay in history; if they cannot be pushed it throws `UnsyncedChangesError` and
writes nothing. `restoreDeleted` restores a deleted file to its old path, or
to `name (restored).ext` if another file took it.
