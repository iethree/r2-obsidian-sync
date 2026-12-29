# Sync engine

The sync engine from [docs/technical-plan.md](../../../../docs/technical-plan.md)
§4.1 to §4.4, §6.2 and §6.3. It has no dependency on Obsidian, Node or Bun
(`portable.test.ts` enforces this), so tests run it against an in-memory vault
and a fake server.

## Pieces

| File              | What it holds                                                                        |
| ----------------- | ------------------------------------------------------------------------------------ |
| `engine.ts`       | `SyncEngine`: change notifications, push, pull, apply, scan                          |
| `pull-plan.ts`    | `PullPlanner`: pending commits folded into the net change per file                   |
| `types.ts`        | `VaultAdapter`, `IndexStore`, `Clock` and the index records                          |
| `api.ts`          | `ApiClient`: the vault routes of §5.1                                                |
| `http-api.ts`     | `HttpApiClient`, over an injectable transport (`requestUrl` in the plugin, or fetch) |
| `index-store.ts`  | `IndexedDbIndexStore` (the plugin) and `MemoryIndexStore` (tests)                    |
| `queue.ts`        | `ChangeQueue`: the debounce (2 s quiet, 30 s max wait)                               |
| `codec.ts`        | Sealing and opening commits and checkpoints; SHA-256                                 |
| `assemble.ts`     | Downloading a file's chunks into one buffer, and the memory that takes               |
| `chunk-source.ts` | `ChunkSource`: every chunk download goes through it; batches, and one request limit  |
| `conflict.ts`     | `ConflictResolver`, the keep-both resolver, conflict copy names                      |
| `merge.ts`        | `mergeResolver`: the default, a three-way merge for text files                       |
| `merge-bases.ts`  | `MergeBases`: last synced content of text files, kept on the device for merges       |
| `snapshot.ts`     | The server log as data: decrypted commits, files folded from a checkpoint            |
| `checkpoints.ts`  | `CheckpointWriter`: a checkpoint every N commits                                     |
| `gc.ts`           | Retention policies, `planGc` (the dry run) and `runGc`                               |
| `testing/`        | `MemoryVault`, `FakeServer`, `ManualClock`, `TestDevice`                             |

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

**Pull.** A pull plans first, then applies. Planning (`PullPlanner`) starts
from the index, or from the latest checkpoint for a device with `lastSeq` 0.
It pages through `GET /commits?after=lastSeq` up to the head, checks the seqs
are contiguous, decrypts each commit and folds it into the net change per file.
Only the files touched are kept in memory, not the commits.
`decodeCommit` rejects a commit whose plaintext chunk list (if it has one)
differs from the chunks its changes use, so neither a device nor the server
can use the list to hide a chunk from GC.

The plan is then applied through the `VaultAdapter` in three steps:

1. **Deletes** of files that are gone.
2. **Moves** of files the device has under another name. A chain of renames is
   one move. Moves run in the order that frees each destination first. In a
   swap, one file is held in memory while the other moves.
3. **Puts**, one per changed file, with its final version. Only this step
   downloads anything, and each put is independent of the others. Content
   already at the path is not downloaded.

So a version that a later commit replaces is never downloaded, and neither is
a file that ends up deleted.

**Parallel downloads.** The puts download several files at once
(`applyPuts`), within two limits that all files share:

- **Requests:** 8 download requests in flight (`downloadConcurrency`), at most
  3 of them for one file. Uploads keep their own limit of 3 (`concurrency`).
- **Memory:** 32 MiB (`maxDownloadBytes`), the size of a push batch. A file
  counts as its own size plus its encrypted chunks in flight
  (`downloadBytes`), batch responses included, from before its first request until it is written. A
  file that needs more than the limit is downloaded alone, and so takes the
  file plus 3 chunks, as in plan §6.6. In practice, notes reach 8 requests
  and large attachments fewer. Settling a conflict adds the local file and
  the merge base (text up to 2 MiB), for one file at a time. Text waiting to
  be stored as a merge base adds up to about 8 MiB; then the index is saved.

**Batches.** `ApiChunkSource` decides how chunks map to requests. Chunks of up
to 256 KiB encrypted share a `POST chunks/batch` request, up to 48 chunks or
2 MiB. Larger ones, and a chunk with nothing to share a request with, use
`GET chunks/:id`. There is no timer:

- A request starts as soon as there is a slot, with every small chunk waiting
  at that point, up to the limits. So one note takes one request, at once.
- A batch that is not full waits only while more files are about to ask for
  their chunk (`ChunkSource.expect`: files being decided, which is local work)
  and another request for small chunks is in flight. It goes when either ends.
  Files waiting for memory do not count, so a batch never waits for memory
  that its own files hold.

The Worker reports each chunk it does not have, and that fails only its file,
with the 404 a single request gives. Chunks it left out are asked for again,
one by one if a whole batch was left out. Every chunk is decrypted and checked
against its ID by the file that asked for it, so a corrupt one also fails only
that file. A malformed response fails every file in the batch, as a network
error does. A Worker without the route answers 405 (or 404, but not
`vault_not_found`); the chunks are then requested one at a time, and so are
all others until the engine is opened again.

With a simulated 10 ms per request, 300 notes take 8 requests and about 30 ms,
against 300 requests and about 440 ms with one each.

Files finish in any order, but they are applied one at a time: the decision,
conflict handling, the guarded write and the index save. So two files cannot
pick the same conflict copy name or create the same folder at once, and names
that differ only in case are never written at the same moment. Each put is
first tried without its content. If the content is needed, it is downloaded
outside that turn, and the put is then decided again from the file as it is
by then.

A file reserves all its memory before its first request, and never waits for
memory during its turn, so files cannot block each other. Memory is given out
in order, so small files do not keep a large one waiting forever.

When a file fails, the pull starts no more of them. Requests already made
finish (or time out), files that then have all their chunks are applied, the
index is saved, and the pull rejects with the first error. `close()` stops a
pull too, but nothing more is written to the vault. Either way nothing is
still running when the pull settles. The request timeout starts when a request
gets its slot, not while it waits for one.

**Interrupted pulls.** `lastSeq` moves only when the whole plan is applied. The
index is saved after every 32 files or 8 MiB applied, and when a pull fails. The next pull
plans again from the same `lastSeq`. A record whose `syncedSeq` is after
`lastSeq` was written by the interrupted pull, so that file is done. A file
written but not yet in the index is recognised by its hash. A renamed file's
version may be known only from the index, under a path the pull has changed
since, so `SyncState.unfinished` keeps the version of every renamed file, and
where the file is now, until the pull is done.

**Behind a GC.** If GC pruned commits the device has not pulled, `GET
/commits` answers 410 `commits_pruned`. The engine then plans from the latest
checkpoint as if it had read the commits in between: a synced path missing
from the checkpoint is a remote delete, and each file in it that differs from
the synced version is a remote put, with the conflict rules below. Unpushed
changes survive. The server no longer has the version a local edit started
from, but the device does (see Merge bases), so text edits still merge. A
`reloaded` event tells the UI.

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
pulls, merges and conflict copies, edits following a rename, deletes and the
checkpoint reload after a 410. `MemoryVault` checks and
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
folds every commit in order, so the first pending `prevSha256` always equals
the local `syncedSha256`, and the question is whether the local file moved on.

A local change meets the net remote change, not each commit. Several remote
edits give one merge or one conflict copy, of the final version, named after
the device that wrote it. Remote edits that cancel out leave the local change
alone. A file deleted and then created again at the same path is a new file:
its old version is not used as a merge base.

- **Remote put, local edit, different content:** the `ConflictResolver`
  decides. The default, `mergeResolver` (`merge.ts`), does a line-based
  three-way merge with `node-diff3` for `.md`, `.canvas`, `.txt` and `.json`
  files. The base is the version this device last synced, kept on the device
  (see Merge bases) or else downloaded from the server. A clean merge replaces the local file, is pushed as a normal
  edit on top of the remote version, and emits a `conflict` event with kind
  `merged`. Edits to the same or adjacent lines, a file of another type, a
  file over 2 MiB, invalid UTF-8, a missing base (new on both sides, or
  neither the device nor the server has it) or a merged JSON file that no longer parses all give a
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

## Merge bases

Plan §4.2. A merge needs the version both sides started from, and the server
may have deleted it. So the device keeps the last synced content of every file
the resolver could merge (`ConflictResolver.usesBase`: the text types up to
2 MiB, not excluded).

**Why all of them.** Storing a base only when a file is about to change would
take less space, but nobody asks the plugin first. Obsidian and other apps
write files directly, also while the plugin is not running, and by the time
the engine sees the edit the old content is gone.

**Storage.** The `bases` object store of the index database, keyed by the
SHA-256 of the content, which is the record's `syncedSha256`. So a base always
belongs to the version the record names, a rename changes nothing, and equal
files share one entry. The content is compressed with `CompressionStream`
(deflate), or stored as it is if that is not smaller or the web view lacks it
(iOS before 16.4). Measured on 4,000 Markdown files, a 2 KB note takes about
42% of its size, an 8 KB one 33%. A vault with 5,000 notes of 2 KB (10 MB of
text) needs about 4 to 5 MB. Attachments cost nothing.

**Keeping them right.** `MergeBases.track` runs on every change of an index
record. It counts the paths that use each hash. New content (what was pushed
or downloaded, not what is on disk by then) is held until the next index save,
which writes it in the same transaction as the records. That save also removes
the hashes no path uses any more: the file was edited, deleted, excluded or
renamed to another type. A save writes only new bases. The engine keeps just
the hashes in memory and reads one base when a merge needs it. The content
must match the hash, or it counts as missing.

**Filling.** After each sync, `fillBases` looks for bases that are missing: an
index from before bases were kept, a path no longer excluded, a base that
could not be stored. If the file's content still has the synced hash, that is
the base. It reads up to 32 files or 4 MiB at a time, between pushes and
pulls, and never downloads anything. What is missing is worked out from the
index at each start, so it can be interrupted at any point. Unused entries
are found and removed at the start too.

**Failures.** If a save with bases fails (storage full), the index is saved
without them, sync goes on, and the affected files have no base. Filling
stops until a base can be stored again. A file without a base falls back to
the server, then to a conflict copy.

**Leaving a vault.** The bases are note text. Disconnecting deletes the
database (`IndexedDbIndexStore.remove`), and connecting to another vault
removes the old one's bases (`clearBases`). A plugin from before version 2 of
the database cannot open it after the upgrade.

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
