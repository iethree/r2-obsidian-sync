# End-to-end tests

The end-to-end test of [docs/technical-plan.md](../../docs/technical-plan.md)
§6.7: real sync engines on simulated devices against the real Worker, in one
`bun test` process with no network.

## What is real and what is faked

| Piece                 | In these tests                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| Worker                | The entry point's `fetch` (`apps/worker/src/index.ts`): CORS, router, every route                   |
| AccountDO and VaultDO | The real classes. `cloudflare:workers` is mocked with a bare base class, as in `index.test.ts`      |
| Durable Object SQL    | `bun:sqlite` in memory (`fakeDurableObjectStorage`, plan §5.2)                                      |
| R2                    | `MemoryBucket`, with R2's write-once `If-None-Match: *`                                             |
| Sync engine           | The real `SyncEngine`, `HttpApiClient` and `fetchTransport` from `apps/plugin/src/sync`             |
| Transport             | `fetchTransport` calling the Worker's `fetch` directly instead of the network                       |
| Vault and index       | `MemoryVault` and `MemoryIndexStore`; a `ManualClock`, so pushes happen when a test calls `sync`    |
| Setup                 | Real admin enrolment, keyring, pairing codes, X-Wing device wraps and vault registry (`account.ts`) |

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
| `src/account.ts`   | The account routes as a client, and the setup flows a device runs (plan §6.1)    |
| `src/device.ts`    | `Device`: a `MemoryVault` and a `SyncEngine` wired together like the plugin does |
| `src/sync.test.ts` | The scenarios                                                                    |

## Scenarios

- Setup: both devices end up with the same MK and vault keys; a pairing code
  works once.
- Edits on both devices converge, including a push with a stale `baseSeq` that
  VaultDO rejects with 409. The server holds only ciphertext.
- A text conflict merges (three-way merge) on both devices.
- A binary conflict leaves a conflict copy on both devices.
- Rename chains travel as one rename (plus a put for an edit), in both
  directions; a rename chain carries the other device's edit of the old path.
- A deleted file against a modified one: the modify wins, either way round.
- A fresh device starts from the latest checkpoint after GC pruned every commit
  before it, merges with a file it already had, and keeps syncing. The engine
  wrote that checkpoint itself (every 5 commits in this test).
- A device that fell behind gets 410 `commits_pruned` after GC (`planGc` and
  `runGc` with the admin secret), reloads the engine's latest checkpoint, keeps
  its offline edit and syncs on.
- GC with a five-day retention deletes only the chunk of a dropped version. A
  chunk that a kept version shares (deduplicated) survives, and so does the
  chunk of a renamed file. Every chunk a stored commit or checkpoint uses is
  still in R2, and fresh and existing devices keep syncing.
- A device revoked with `DELETE /v1/devices/:id` gets 401 from every route,
  keeps its unsynced changes queued, and its pairing codes stop working. The
  other device carries on. (Rotating MK after a revocation is card #10.)
