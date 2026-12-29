# End-to-end tests

The end-to-end test of [docs/technical-plan.md](../../docs/technical-plan.md)
§6.7: real sync engines on simulated devices against the real Worker, in one
`bun test` process with no network.

## What is real and what is faked

| Piece                 | In these tests                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Worker                | The entry point's `fetch` (`apps/worker/src/index.ts`): CORS, router, every route                                                                                              |
| AccountDO and VaultDO | The real classes. `cloudflare:workers` is mocked with a bare base class, as in `index.test.ts`                                                                                 |
| Durable Object SQL    | `bun:sqlite` in memory (`fakeDurableObjectStorage`, plan §5.2)                                                                                                                 |
| R2                    | `MemoryBucket`, with R2's write-once `If-None-Match: *`                                                                                                                        |
| Sync engine           | The real `SyncEngine`, `HttpApiClient` and `fetchTransport` from `apps/plugin/src/sync`                                                                                        |
| Transport             | `fetchTransport` calling the Worker's `fetch` directly instead of the network                                                                                                  |
| Vault and index       | `MemoryVault` and `MemoryIndexStore`; a `ManualClock`, so pushes happen when a test calls `sync`                                                                               |
| Setup                 | The plugin's own account and device code (`apps/plugin/src/account.ts`, `devices.ts`): admin enrolment, keyring, authenticated pairing, X-Wing device wraps and vault registry |

No hand-written fake server is involved: every request goes through the
routes and the Durable Object logic that production runs. WebSockets are not
opened; the engines pull when the tests tell them to.

## Why a separate workspace

The suite imports both apps. `apps/plugin/src` is checked with the browser-only
`tsconfig.browser.json` (no Bun, no Workers types), and the Worker's sources
need `@cloudflare/workers-types`. Putting the suite in either app would mean
loosening that app's config. This workspace has its own `tsconfig.json`
(the test config plus Workers types), so both apps keep theirs. The sources
are imported by relative path, because neither app's package exports them.

## Files

| File               | What it holds                                                                    |
| ------------------ | -------------------------------------------------------------------------------- |
| `src/worker.ts`    | `InProcessWorker`: one deployment with its bindings, a request log, a transport  |
| `src/account.ts`   | The setup flows a device runs (plan §6.1), with the plugin's account client      |
| `src/device.ts`    | `Device`: a `MemoryVault` and a `SyncEngine` wired together like the plugin does |
| `src/sync.test.ts` | The scenarios                                                                    |

## Scenarios

- Setup: the second device pairs with the first (no passphrase), and both end
  up with the same MK and vault keys; a pairing code works once.
- Edits on both devices converge, including a push with a stale `baseSeq` that
  VaultDO rejects with 409. The server holds only ciphertext.
- A text conflict merges (three-way merge) on both devices.
- 200 notes arrive in a few batch requests, and a larger file in its own. A
  chunk lost from R2 fails only its note. With a Worker that has no batch
  route (its 405 comes from the real router), the plugin stops trying it and
  goes on with single requests.
- A binary conflict leaves a conflict copy on both devices.
- Rename chains travel as one rename (plus a put for an edit), in both
  directions; a rename chain carries the other device's edit of the old path.
- A deleted file against a modified one: the modify wins, either way round.
- A save on one device while it is downloading the other device's edit of the
  same note (the download is held in the transport) is kept: the local file
  keeps the save, the other edit becomes a conflict copy, and the save reaches
  the server.
- A fresh device starts from the latest checkpoint after GC pruned every commit
  before it, merges with a file it already had, and keeps syncing. The engine
  wrote that checkpoint itself (every 5 commits in this test).
- GC runs between a device's missing-chunk check and its commit, deleting a
  chunk the device reused without uploading. VaultDO refuses the commit with
  409 `missing_chunks`; the device uploads the chunk again and the retry
  lands, so every device (and a fresh one) can read the file.
- A device that fell behind gets 410 `commits_pruned` after GC (`planGc` and
  `runGc` with the admin secret), reloads the engine's latest checkpoint, keeps
  its offline edit and syncs on.
- GC with a five-day retention deletes only the chunk of a dropped version. A
  chunk that a kept version shares (deduplicated) survives, and so does the
  chunk of a renamed file. Every chunk a stored commit or checkpoint uses is
  still in R2, and fresh and existing devices keep syncing.
- A device revoked with `DELETE /v1/devices/:id` gets 401 from every route,
  keeps its unsynced changes queued, and its pairing codes stop working. The
  other device carries on.
- Pairing, revocation and MK rotation: paired devices never read the keyring.
  After a revocation, the rotate route refuses a stale keyring version and a
  wrong device set with 409. A rotation that races a new pairing and a new
  vault gets 409 twice and succeeds on fresh lists. Afterwards the remaining
  devices, the passphrase and the new recovery key open the new MK, the old
  recovery key and the revoked device's MK open nothing, the vault key and its
  commitment are unchanged, nothing in R2 or the commit log was rewritten, and
  syncing carries on.
- A compromised Worker or a stolen device token: a bare token (an old
  plugin, or a thief with `data.json`) gets 403 `management_proof_required`
  on keyring, device and revocation writes, a guessed key gets
  `invalid_management_proof`, and a replayed genuine proof gets
  `management_proof_replayed`. A Worker that lists an extra wrapped device
  during a rotation, or serves a registry older than the device has seen,
  is refused before any rotation request is sent. The honest rotation then
  reaches exactly the authorised devices and syncing carries on.
