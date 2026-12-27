# Sync engine

The sync engine from [docs/technical-plan.md](../../../../docs/technical-plan.md)
§4.1 to §4.4, §6.2 and §6.3. It has no dependency on Obsidian, Node or Bun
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
| `snapshot.ts`    | The server log as data: decrypted commits, files folded from a checkpoint            |
| `checkpoints.ts` | `CheckpointWriter`: a checkpoint every N commits                                     |
| `gc.ts`          | Retention policies, `planGc` (the dry run) and `runGc`                               |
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
encrypted commit built on `lastSeq`, with the IDs of every chunk it references
in plaintext (`commitChunks`; the server sees them as R2 keys anyway). A batch over 32 MiB or 500 files becomes
several commits. On a 409 the engine pulls (applying the other commits, with
the conflict rules below), plans the changes again from the same paths, and
retries, up to 5 times. On a 409 `missing_chunks` (GC deleted a chunk the push
reused after the missing check) it uploads those chunks too and retries,
within the same 5 attempts. A failed automatic push goes back on the queue and is
retried after 30 s.

**Pull.** A device with `lastSeq` 0 first loads the latest checkpoint, if any.
Then it pages through `GET /commits?after=lastSeq`, checks the seqs are
contiguous, decrypts each commit and applies it through the `VaultAdapter`.
`decodeCommit` rejects a commit whose plaintext chunk list (if it has one)
differs from the chunks its changes use, so neither a device nor the server
can use the list to hide a chunk from GC. The
index and `lastSeq` are written after each commit. Applying a commit twice is
harmless, because a put whose content is already there only updates the index.

**Behind a GC.** If GC pruned commits the device has not pulled, `GET
/commits` answers 410 `commits_pruned`. The engine then loads the latest
checkpoint as if it had applied the commits in between: a synced path missing
from the checkpoint is a remote delete, and each file in it is a remote put,
with the conflict rules below. Unpushed changes survive. The base version of a
local edit is usually gone by then, so a text edit that both sides made
becomes a conflict copy instead of a merge. A `reloaded` event tells the UI.

**Guarded changes.** The engine decides what to do with a file from a read,
then waits (for a download, a merge base) before it acts, and the user can
save in between. So every write and delete goes through
`VaultAdapter.writeIfUnchanged` or `deleteIfUnchanged`, which name the SHA-256
the decision was made on (`null`: no file) and do nothing if the file changed.
A refused change is decided again from the file as it is now: a remote put
then meets the new local edit in the resolver, and a remote delete keeps it.
A merge refused 3 times in a row becomes a conflict copy, which leaves the
local file alone. A remote rename moves the file as it is and hashes the new
path afterwards, so a save just before the move is pushed. This covers normal
pulls, merges and conflict copies, edits following a rename, deletes, the
checkpoint reload after a 410 and `restoreVersion`. `MemoryVault` checks and
acts in one synchronous step, and its `beforeGuarded` hook lets a test save at
that exact moment. `ObsidianVaultAdapter` uses `vault.process` (atomic) for
text and `createBinary` (refuses to overwrite) for new files. Binary writes,
deletes and the config folder recheck just before acting, which leaves a
short window; the comment at the top of `vault-adapter.ts` describes it.

**Echo suppression.** Before each write, delete or rename the engine records the
path and the hash it is writing. When the vault event for it arrives, the
engine checks the file still has that hash and drops the event. A user save
never matches, so it is queued, even if it lands while the engine's write is
in progress; a refused write takes its echo back.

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
stay in history. The write is conditional on the file still holding what was
pushed, so a save after that push is pushed too before the restore tries
again. If edits cannot be pushed it throws `UnsyncedChangesError` and writes
nothing. `restoreDeleted` restores a deleted file to its old path, or
to `name (restored).ext` if another file took it.

## Checkpoints and GC

Plan §4.1 and §4.4.

**Checkpoints.** After each push, pull or scan, `CheckpointWriter` checks
whether `lastSeq` crossed a multiple of `checkpointInterval` (default 500; 0
turns writing off). If it did, the writer fetches the latest checkpoint, folds
the commits after it up to that multiple, and uploads the result. The fold
uses only the server's log (`snapshot.ts`), not this device's index, so paths
this device excludes are still in the checkpoint. Devices that cross the same
multiple race for the same seq; the loser's 409 is ignored. A failure emits an
`error` event and the next sync tries again. Nothing is requested until
`lastSeq` reaches a multiple.

**Retention.** `{mode: "all"}` (the default) keeps every version, so GC
deletes nothing. `{mode: "days", days}` keeps every version from the last
`days` days, judged by the server's `createdAt`, plus the vault as it was at
the cutoff. The server prunes only a prefix of the log, and only up to a
stored checkpoint. Thinning inside the kept range (say, one version a day)
would leave commits that point at deleted chunks, and a lagging device would
fail when it replays them. So older history collapses into the checkpoint at
the cutoff.

**GC.** `planGc` reads the log: everything from seq 0, or after a 410 the
oldest checkpoint and the commits after it. Every chunk those use is a
candidate. `pruneBefore` is the seq just before the first commit inside the
window, or the head if every commit is older. The chunks still in use are
those of the vault at `pruneBefore` and of every put after it. The other
candidates are deleted. The plan is the dry run, and the UI shows it.
`runGc` then:

1. re-reads the log after the plan's head and keeps any chunk a newer commit
   uses;
2. uploads the checkpoint at `pruneBefore` if none is stored there;
3. calls `POST /gc` with `pruneBefore` and the first 1000 chunk IDs, then the
   remaining IDs in batches of 1000. Each request carries `head`, the head the
   re-read reached.

Pruning goes first. If a later batch fails, the leftover chunks only cost
storage, whereas chunks deleted from commits still in the log would break
replays. The admin secret is an argument and is never stored.

Other devices can keep syncing while GC runs. VaultDO keeps a registry of
stored chunks. Before it deletes chunks it marks them, and it refuses (409
`missing_chunks`) any commit that lists a marked or deleted chunk, so a device
that skipped uploading a chunk because the server still had it uploads it
again. VaultDO also keeps any listed chunk that a commit after `head` lists,
since GC could not have seen that use.

Limit: a chunk from a push that never committed is not in any commit, so GC
cannot find it.
