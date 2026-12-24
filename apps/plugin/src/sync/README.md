# Sync engine

The sync engine from [docs/technical-plan.md](../../../../docs/technical-plan.md)
§4.1, §4.2, §6.2 and §6.3. It has no dependency on Obsidian, Node or Bun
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
| `conflict.ts`    | `ConflictResolver`, the keep-both default, conflict copy names                       |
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

The rules apply when a remote change meets a file with a local change not yet
pushed:

- **Remote put, local edit, different content:** the `ConflictResolver`
  decides. The default (`keepBothResolver`) keeps the local file and writes the
  remote version as `name (conflict <device> <yyyy-mm-dd hh.mm>).ext`. Both are
  then pushed. A resolver may instead return `{kind: "merged", data}`. The
  merged file replaces the local one and is pushed as an edit on top of the
  remote version. The three-way merge card plugs in here: `ConflictInput` gives
  the local bytes, the remote version and the base version, each loadable.
- **Remote put, local delete:** the modify wins and the file comes back.
- **Remote delete, local edit:** the edit wins and is uploaded again as a new
  file.
- **Remote rename, local edit of the old path:** the local file stays at the
  old path, and the synced version appears at the new path.
- **Same content on both sides:** no conflict; the index adopts the remote
  version.
