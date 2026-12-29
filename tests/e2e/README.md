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

| File                  | What it holds                                                                    |
| --------------------- | -------------------------------------------------------------------------------- |
| `src/worker.ts`       | `InProcessWorker`: one deployment with its bindings, a request log, a transport  |
| `src/account.ts`      | The setup flows a device runs (plan §6.1), with the plugin's account client      |
| `src/device.ts`       | `Device`: a `MemoryVault` and a `SyncEngine` wired together like the plugin does |
| `src/sync.test.ts`    | The scenarios                                                                    |
| `src/cleanup.test.ts` | The scenarios for cleanup                                                        |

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
- A fresh device starts from the latest checkpoint after the commits before it
  were pruned, merges with a file it already had, and keeps syncing. The engine
  wrote that checkpoint itself (every 5 commits in this test).
- Cleanup (`cleanup.test.ts`) leaves only the latest versions in R2 and in the
  log. After each scenario, a fresh device must rebuild every file, and the
  bucket must hold exactly the chunks of those files. Covered are:
  - a device that was offline for a long time: it gets 410, reloads from the
    checkpoint, and keeps and merges its offline edits;
  - a bare device token, the admin secret the old way, and a guessed key: each
    is refused, and nothing is deleted;
  - garbage in the checkpoint's place, and a chunk lost from R2: the cleanup
    stops before it deletes;
  - a cleanup between a device's missing-chunk check and its commit: VaultDO
    refuses the commit with 409 `missing_chunks`, and the device uploads the
    chunk again;
  - two devices cleaning up at once;
  - leftovers of a push that stopped half way: kept while young, then removed;
  - a vault from before chunk lists, with a long history;
  - each request of a cleanup lost in turn, before or after the Worker acted on
    it, and an R2 delete that fails;
  - random histories: three devices edit, rename, delete, go offline, sync and
    clean up at random, some of it at the same moment. No unpushed edit may be
    lost. `CLEANUP_SEEDS=1500 bun test tests/e2e/src/cleanup.test.ts` runs more
    of them than the default 40.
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
