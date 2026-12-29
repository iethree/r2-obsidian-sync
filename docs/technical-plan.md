# PrivateSync: technical plan

Based on the **Spec** doc. The spec's requirements and how this plan meets each one:

| Requirement | How it is met |
|---|---|
| Sync vaults to a Cloudflare R2 bucket | A Cloudflare Worker in front of R2, with one Durable Object per vault that orders the changes |
| End-to-end encryption, post-quantum | All content and file names are encrypted on the device. Keys are wrapped with a hybrid ML-KEM-768 + X25519 KEM (X-Wing) and with a passphrase put through Argon2id. Data is encrypted with 256-bit symmetric keys (XChaCha20-Poly1305) |
| Obsidian plugin, automatic backup on change with a debounce | Vault events go into a debounced queue, which is encrypted, uploaded and committed in batches |
| Multiple vaults | Each vault has its own ID, its own key and its own Durable Object. One account holds many vaults |
| Only the latest version of each file | Devices sync to the latest version, and the server keeps nothing older: the plugin removes replaced versions in the background (§4.4) |
| Obsidian mobile | Pure TypeScript with no Node APIs, `isDesktopOnly: false`, HTTP through `requestUrl`, and chunks of bounded size |

---

## 1. Architecture

```
┌──────────────── Obsidian (desktop / iOS / Android) ────────────────┐
│  Plugin                                                             │
│   ├─ Watcher: vault.on(create|modify|delete|rename) → debounce queue│
│   ├─ Sync engine: local index (IndexedDB), push, pull, merge        │
│   ├─ Crypto: @privatesync/crypto (pure TS: noble libs + WebCrypto)  │
│   └─ UI: setup/unlock, status bar, settings                         │
└───────────────┬─────────────────────────────────────────────────────┘
                │ HTTPS (requestUrl) + WebSocket (change notifications)
                │ only ciphertext and opaque IDs cross this line
┌───────────────▼──────────── Cloudflare ─────────────────────────────┐
│  Worker (API, auth)                                                 │
│   ├─ AccountDO (1): device tokens, keyring, device key wraps,       │
│   │                 vault registry (encrypted names)                │
│   ├─ VaultDO (one per vault, SQLite): commit log with sequence      │
│   │                 numbers, checkpoint pointers, WebSocket fan-out │
│   └─ R2 bucket: encrypted chunks and checkpoints                    │
└─────────────────────────────────────────────────────────────────────┘
```

**Why a Worker, not direct S3 access from the plugin.**
- R2 credentials with write access would otherwise sit on every device, including phones.
- A Durable Object gives a single writer for each vault. Commits get a strict order with compare-and-append, which conflict detection needs.
- The server can enforce append-only writes. A stolen device token can then read ciphertext and add data, but cannot destroy what is stored. Deletion needs a management proof, made from the master key (§3.2, §4.4).
- WebSocket hibernation pushes "new head" notifications to open devices cheaply.

Cost: one small Worker deployment. That fits easily within a personal Workers plan.

## 2. Threat model

**Protects against:** compromise of Cloudflare, R2 or the Worker; network attackers; and "harvest now, decrypt later" by a future quantum adversary. Content and file names stay confidential and tamper-evident. A compromised Worker cannot get MK wrapped to a key of its own: devices wrap MK only to keys in the device registry (§3.2), which only an MK holder can change, and refuse a device list that has more. A stolen device token (from a device's `data.json`) cannot change keys, wraps or devices, or delete anything: those requests also need a management proof made from MK.

**Cleanup and its key.** Cleanup (§4.4) deletes data for good, and the server has no older version to fall back on. What stands between an attacker and that:
- *The key.* Cleanup runs unattended, so the plugin must be able to make management proofs while the vault is unlocked. It holds MK in memory then anyway (pairing and rotation need it), and forgets it on lock. For each cleanup request it derives the management key from MK, makes one proof and wipes the derived key. Neither key is written to disk, and `ADMIN_SECRET` no longer authorises any deletion. So cleanup adds no secret to an unlocked device; a compromised one can delete the vault's data, as it already could by syncing deletions.
- *A stolen device token* cannot prune or delete. It can add data: garbage chunks, commits that do not decrypt, or garbage in the place of a checkpoint. A device reads a checkpoint back, decrypts it and compares it with the log before anything is deleted, so garbage stops that cleanup, and the user is told. The thief can hold up cleanup like this, and use up storage and quotas, until the token is revoked. Chunks they upload are removed as leftovers after 3 days.
- *The server* can always delete or withhold what it stores, and it holds the management key, so proofs do not protect against it. It cannot make a device accept a false checkpoint. It can lie about which chunks it has; it could just as well delete them.
- *Mistakes.* There is no undo. A deletion or an overwrite that syncs is final once a cleanup has run, usually within a day. Only Obsidian's trash and File recovery, on each device, or a separate backup can help.

**Does not protect against:**
- A compromised unlocked device.
- Someone who can read the files of a device. The vault itself is not encrypted on the device, and the plugin's IndexedDB holds a second, unencrypted copy of the synced text of notes (§4.2), next to paths and hashes. It never holds keys. That copy lives in Obsidian's app data, not in the vault folder, so deleting or encrypting the vault folder does not cover it. A deleted, excluded or changed note's old text is removed from it at the next sync, though the browser engine may leave traces on disk for a while. Disconnecting the vault in settings deletes the database; uninstalling the plugin without that does not.
- Denial of service, or the server deleting or holding back data. Clients do detect rollback of the commit sequence, and of the device registry to a version older than one they have seen. A device that has never seen a newer registry cannot tell.
- Trust on first use when an account made before the device registry is upgraded: the first device to unlock after the update asks the user to confirm the devices the server lists, and the first keyring write sets the management key. A server already compromised at that moment, or a stolen token used before it, could get in first.
- Metadata: the server sees object counts, rough sizes, edit timing and which device made a commit. Optional size padding (§3.5) reduces what sizes reveal.

**Single user:** one account, several devices, no sharing between users.

## 3. Cryptography (`packages/crypto`)

Every primitive is pure TypeScript or WebCrypto, so the same code runs in Electron, iOS WKWebView and Android WebView. Libraries: `@noble/post-quantum`, `@noble/curves`, `@noble/ciphers` and `@noble/hashes` (all audited, with no dependencies). Argon2id can use `hash-wasm`, which is much faster than pure JS on phones.

### 3.1 Where the "post-quantum" comes from
- Symmetric encryption with 256-bit keys (XChaCha20-Poly1305, HKDF/HMAC-SHA-256) already resists quantum attack. Grover's algorithm leaves about 128 bits of security.
- Quantum computers break public-key crypto. The design uses public-key crypto in one place only: wrapping the master key to a device. That uses **X-Wing** (draft-connolly-cfrg-xwing-kem): ML-KEM-768 (FIPS 203) combined with X25519. Data stays safe if either one holds.
- Recent versions of `@noble/post-quantum` ship an ML-KEM-768 + X25519 hybrid export. Check it during the crypto card. Otherwise build the X-Wing combiner from `ml_kem768` and `x25519` following the draft, and test it against the draft's test vectors.

### 3.2 Key hierarchy
```
passphrase ──Argon2id(salt, m=64MiB,t=3,p=1)──► KEK_pw ─┐
                                                        ├─ wraps ─► MK (master key, 32B random)
device X-Wing keypair ──encaps(MK)──────────────────────┘                │
                                                                          ├─ HKDF ─► k_registry (seals the device registry)
                                                                          ├─ HKDF ─► k_mgmt     (management proofs; the Worker stores it)
                                                                          ├─ wraps ─► VK_vault (32B random, one per vault)
                                                                          │              │
                                                                          │   HKDF-SHA256(VK, info)
                                                                          │     ├─ k_content  (chunk encryption)
                                                                          │     ├─ k_meta     (commits, checkpoints, vault name)
                                                                          │     └─ k_id       (HMAC key for chunk IDs)
```
- **Keyring** (stored in AccountDO): `{v:1, kdf:{alg,m,t,p,salt}, wrappedMK, recoveryWrappedMK?, deviceRegistry?}`. The KDF parameters travel with the keyring, so they can be retuned for mobile without breaking existing data.
- **Device wraps**: `{deviceId, xwingPublicKey, kemCiphertext, wrappedMK}`. A device keeps its X-Wing secret seed locally. Use Obsidian's secret storage API if the installed version has one; otherwise ask for the passphrase each time the app starts (a setting).
- **Device registry**: `{v:1, version, devices:[{deviceId, xwingPublicKey, addedAt}]}`, sealed under `HKDF(MK, "r2os/v1/device-registry")` and stored in the keyring as `deviceRegistry`. It lists the keys the account's own devices authorised to hold a wrap of MK. Pairing adds the new device (after its key proof checks out), revoking removes it, a device that makes a new key replaces its entry, and rotation re-seals it under the new MK. Every wrap of MK to another device's key goes to a key in the registry, never to one only the Worker lists. A rotation refuses, sending nothing, if the Worker lists a wrapped device the registry does not authorise. `version` only goes up (across rotations too); each device keeps the highest it has seen in `data.json` and refuses a lower one, or a missing registry once it has seen one. Accounts made before the registry get one on the first unlock after the update, from the devices the user confirms (trust on first use).
- **Management key**: `HKDF(MK, "r2os/v1/management")`. The Worker stores it (it reveals nothing about MK) and accepts `PUT /v1/keyring`, `POST /v1/keyring/rotate`, `PUT /v1/devices/:id`, `DELETE /v1/devices/:id` and `POST /v1/vaults/:v/gc` only with an `X-R2OS-Management: <ms>.<nonce>.<hmac>` header: HMAC-SHA256 under the key over the method, path, body hash, time and nonce. It allows ±5 minutes of clock skew and accepts each nonce once. The first keyring write sets the key; rotation replaces it with the new MK's in the same transaction. An MK-derived key rather than `ADMIN_SECRET` because the device already holds MK while unlocked, so pairing, revoking, rotating and cleaning up need nothing more from the user, and the admin secret stays off other devices. The Worker refuses these requests with 403 for an account that has no management key yet.
- **Revoking a device:** remove it from the registry, delete its wrap and token, then rotate MK. Only the vault keys get rewrapped; no data is re-encrypted.
- **Losing the passphrase:** paired devices can still unlock. Losing every device and the passphrase loses the data. Setup shows this warning and offers a printable recovery key: a random 256-bit key that wraps MK as one more keyring entry.

### 3.3 Objects
- **AEAD:** XChaCha20-Poly1305 everywhere. Its 24-byte random nonces are safe to generate at random with no counter to manage.
- **Envelope:** `magic "R2OS" | version u8 | alg u8 | nonce[24] | ciphertext+tag`. The AAD binds the object to its context (`vaultId`, object type, object ID), so the server cannot swap one object for another.
- **Chunk ID** = `base32(HMAC-SHA256(k_id, plaintext))`. It gives deduplication within a vault without letting the server confirm guesses about known content.

### 3.4 Chunking
Files are split into 4 MiB chunks. Each chunk is one R2 object, so a request stays bounded (memory on mobile, the Worker's body size limit). Most notes are a single chunk. A file version is `{chunks:[id…], size, sha256}` inside an encrypted commit. After reassembly the client checks the file against the sha256, which catches truncation and reordering.

### 3.5 Optional padding
A setting pads chunk plaintext to Padmé lengths (at most about 12% overhead), so exact file sizes don't leak. It is off by default.

### 3.6 Tests
- Known-answer tests for X-Wing, HKDF and Argon2id.
- Round trips for every object type.
- Tamper tests: flip a bit, swap the AAD, truncate. Each must fail closed.
- A performance benchmark of Argon2id and chunk encryption, to run on a phone.

## 4. Sync protocol (`packages/protocol`)

Shared TypeScript types and zod schemas, with a version on every format.

### 4.1 Commit log
Each vault has an append-only sequence of commits held in VaultDO's SQLite. The payload is encrypted with `k_meta`; the server sees only `seq`, `deviceId`, `createdAt` and the size.

A decrypted commit:
```ts
{ id, deviceId, baseSeq, ts,
  changes: [
    { op: "put",    path, chunks, size, sha256, mtime, prevSha256 },
    { op: "delete", path, prevSha256 },
    { op: "rename", from, to, prevSha256 } ] }
```
- **Push:** `POST /commits {baseSeq, payload, chunks}`. VaultDO accepts it only if `baseSeq == head`, then assigns `seq = head+1`. Otherwise it returns `409 {head}`: the client pulls, rebases and retries. `chunks` lists, in plaintext, exactly the chunk IDs the commit references (the server sees them as R2 keys anyway). VaultDO also requires each to be stored and not being deleted by a cleanup, in the same transaction as the append; otherwise it returns `409 missing_chunks {ids}` and the client uploads them and retries. Readers reject a commit whose list differs from its decrypted changes.
- **Pull:** `GET /commits?after=seq`. The client reads every pending commit first and works out the net change per file, then downloads and applies only final versions. Renames of files it already has are local moves. Up to 8 download requests run at once across files; small chunks share a request (§5.1, `chunks/batch`) and large ones get their own. Meanwhile the files being downloaded take at most 32 MiB of memory together (a file that needs more is downloaded alone). Files may finish in any order, but they are applied to the vault one at a time. The last `seq` advances only once all of it is applied, so an interrupted pull starts again from the same commits and skips the files already done. A version can be replaced and cleaned up while a device downloads it. The device then gets a 404 (or a 410 for the commits), plans again from the newest state, up to 5 plans in one pull, and downloads the newer version. If there is no newer state, the content is really lost, and the pull fails with the name of the file.
- **Checkpoints:** at each cleanup (§4.4), and every 500 commits in case cleanup is held up, a client uploads an encrypted full snapshot `{seq, files:{path→fileVersion}}` to R2. A new device downloads the latest checkpoint and replays the commits after it.
- **Rollback detection:** the client stores the highest `seq` it has seen and warns if the server later reports a lower head.

### 4.2 Local state (in the plugin's IndexedDB, keyed by vault ID)
- For each path: `{sha256, size, mtime, syncedSeq, syncedSha256}`.
- The pending-change queue, the device ID, and the last `seq` seen.
- Merge bases: the last synced content of each text file that can be merged (§4.3), up to 2 MiB each, compressed and keyed by its SHA-256. It is written in the same transaction as the file's entry, and removed once no file uses it. Every such file has one, since other apps overwrite files without telling the plugin first. This takes about 40% of the size of the text: some 4 to 5 MB for 5,000 notes of 2 KB. Existing installs fill it from files whose content still matches `syncedSha256`, without downloading. If it cannot be stored, sync goes on without it.
- While a pull that renames files is being applied: the final version of each renamed file and where the file is now, so that an interrupted pull can resume.

### 4.3 Conflicts
A remote change conflicts when its `prevSha256` differs from the local `syncedSha256` **and** the file also has a local change not yet pushed.
- **Text files** (`.md`, `.canvas`, `.txt`, `.json`): try a three-way merge with `node-diff3` (pure JS). The base version is the one kept on the device (§4.2). If it is missing, the device tries the server, which has it until a cleanup deletes it, and then treats the merge as failed. A clean merge is committed as normal.
- **Anything else, or a failed merge:** keep the local version and write the remote one as `name (conflict <device> <yyyy-mm-dd hh.mm>).ext`. Show a notice.
- **Delete against a modify:** the modify wins and the file is restored.

### 4.4 Cleanup: only the latest version is kept
The server keeps the latest version of each file and nothing older. It cannot read commits, so a device works out what is unused, in the background after a sync. There is no setting and no button. Nothing older is kept to fall back on, so everything is checked first, and when in doubt nothing is deleted.

**Steps**, at the head H of a device that has caught up (no unfinished pull, no commits it knows of and has not applied, all merge bases stored):
1. Fold the files at H from the server's log alone: the checkpoint the log starts at, plus the commits up to H. Compare them with the device's own index.
2. Upload that as the checkpoint for H, unless there is one. Read it back, decrypt it and compare it with the fold.
3. List the chunks in R2 and check that every chunk of the checkpoint is there and not being deleted. The rest are candidates: chunks last listed by a commit up to H, and chunks no commit lists that are at least 3 days old.
4. `prune`: delete the commits before H and the older checkpoints, 1,000 commits a request. The Worker first checks that the checkpoint for H is recorded and in R2. From the first request on, readers get 410 `commits_pruned` and start from the checkpoint, so nobody sees a log with a gap.
5. `delete`: delete the candidates, 500 a request. The Worker accepts this only while the log is pruned up to exactly H.
6. `finish`: record that this cleanup is done, or that something is left.

If a check in steps 1 to 3 fails, nothing has been deleted, and the user is told in plain words. The device tries again after 24 hours.

**Interruptions.** Until step 4 nothing is lost. After it, only garbage is left, and any later cleanup finds it by listing R2, on any device and also at a later seq. Nothing about a cleanup in progress needs to be remembered.

**Several devices.** VaultDO keeps a registry of stored chunks, with the last commit that lists each one. In one transaction, `delete` drops the candidates that a commit after H lists and marks the others, before R2 deletes them. From then on a commit that lists a marked or deleted chunk gets `409 missing_chunks`, and the pushing device uploads it again. If a commit after H does not say which chunks it uses (from an old plugin), `delete` is refused, and the next cleanup starts after that commit. Two cleanups at once are safe: one that finds the log pruned past its H stops. A device that downloads a version just as it is replaced plans again (§4.1). A device that was offline for long gets 410, starts from the checkpoint and keeps its unpushed edits, which merge with the bases it holds (§4.2).

**Leftovers.** A chunk whose push never committed is in no commit. The Worker records the time of the last upload or repeat of it, and deletes it only 3 days after that, whatever the client says. That is far longer than an upload takes. If a device is offline in the middle of a push for longer, it asks which chunks are missing when it goes on, and its commit is refused until they are all there.

**When.** `GET /cleanup` tells how many commits there were since the last cleanup and how long ago that was, so the triggers hold for the vault and not per device:

| Since the last cleanup | Next one |
|---|---|
| 200 commits or more | After at least 1 hour |
| 1 to 199 commits | After 24 hours |
| None | After 7 days (leftovers only) |
| It is unfinished | After 6 hours |

A checkpoint lists every file, so it is not written after every edit: at most hourly, and at least 200 commits apart when more often than daily. A small vault edited all day is cleaned up a few times a day; one that is hardly used, within about a day of a change. Each device looks 10 to 120 s after its first sync and then every 22 to 38 min, at random, so that they do not start together.

**Limits.** One cleanup prunes at most 5,000 commits and deletes at most 3,000 chunks, which writes about 17,000 rows. An unfinished one runs at most four times a day, so it stays below the 100,000 rows a day that the Free plan allows an account's Durable Objects. The first cleanup of a vault with a long history takes several rounds.

## 5. Worker (`apps/worker`)

Built with Wrangler, a plain-fetch router, the R2 binding `BUCKET`, the Durable Objects `AccountDO` and `VaultDO` (SQLite-backed), and the secret `ADMIN_SECRET`. Wrangler is used for dev and deploy only. Tests use `bun test` (see 5.2).

### 5.1 API (v1; every route needs `Authorization: Bearer <deviceToken>` except enrolment; keyring writes, rotation, device writes and `gc` also need a management proof, §3.2)
| Route | Purpose |
|---|---|
| `POST /v1/enroll` | Exchanges `ADMIN_SECRET` (first device) or a one-time pairing code (later devices) for a device token. The token is stored hashed |
| `GET/PUT /v1/keyring` | Opaque keyring, with the sealed device registry. The PUT is conditional on a version number and needs a management proof |
| `POST /v1/keyring/rotate` | Replaces the keyring, the management key, every device wrap and every vault's `wrappedVK` at once. Needs a management proof |
| `GET /v1/devices` | Every enrolled device |
| `GET/PUT/DELETE /v1/devices/:id` | Device wrap (`DELETE` revokes it). `PUT` and `DELETE` need a management proof |
| `GET/POST /v1/vaults` | Vault registry: `{vaultId, encName, wrappedVK}` |
| `POST /v1/vaults/:v/chunks/missing` | Takes a list of IDs and returns those not yet stored (deduplication before upload) |
| `PUT/GET /v1/vaults/:v/chunks/:id` | Idempotent and write-once (R2 `onlyIf` / `If-None-Match: *`) |
| `POST /v1/vaults/:v/chunks/batch` | Takes up to 48 IDs and returns the stored chunks, at most 2 MiB of them, in one binary response (see 5.2) |
| `POST /v1/vaults/:v/commits`, `GET …?after=` | Commit log |
| `PUT/GET /v1/vaults/:v/checkpoints[/latest]` | Snapshots |
| `GET /v1/vaults/:v/ws` | Hibernating WebSocket that sends `{"head": n}` |
| `GET /v1/vaults/:v/chunks?cursor=` | The chunks in R2, up to 1000 a page: ID, age, the last commit that lists it, whether it is being deleted |
| `GET /v1/vaults/:v/cleanup` | The head, where the log starts, and when and up to where the last cleanup ran |
| `POST /v1/vaults/:v/gc` | One step of a cleanup: `prune`, `delete` or `finish` (§4.4). Needs a management proof |

R2 keys: `vaults/<vaultId>/chunks/<id[0:2]>/<id>` and `vaults/<vaultId>/checkpoints/<seq>`.

### 5.2 Other details
- **CORS:** allow the Obsidian origins (`app://obsidian.md`, `capacitor://localhost`, `http://localhost`) for the WebSocket. `requestUrl` is not subject to CORS.
- **Batch reads:** the `chunks/batch` response has one record per requested ID (`packages/protocol/src/chunk-batch.ts`): the chunk with its length, or that it is missing, or that the Worker left it out. It leaves a chunk out when the response would pass 2 MiB, or when R2 fails to read it; the client asks for those again. The limits follow from [those of Workers](https://developers.cloudflare.com/workers/platform/limits/), which the Free plan sets at 50 subrequests, 6 connections waiting for a response and 10 ms of CPU time per request, and 128 MB of memory per isolate. So 48 R2 reads and two Durable Object calls (token, vault) make 50, 6 reads run at once, and the response is small enough to build in memory. A Worker without the route answers 405, and the client then uses single requests until it restarts.
- **Tests:** `bun test`. Write the DO and route logic against small interfaces: a SQL executor, a blob store, a clock. Tests run that logic with fakes (`bun:sqlite` standing in for DO SQLite, an in-memory R2). Cover auth, append-only rules, 409 on a stale `baseSeq`, chunk write-once, cleanup authorisation and WebSocket notification. Optionally add a smoke test through Miniflare or `wrangler dev`.

## 6. Plugin (`apps/plugin`)

Built with `bun build` (`--format=cjs --target=browser`, with `obsidian`, `electron` and `@codemirror/*` external) into `main.js`, following the layout of Obsidian's sample plugin. The manifest sets `isDesktopOnly: false`.

### 6.1 Setup and unlock
1. **Server:** enter the Worker URL plus the admin secret or a pairing code.
2. **Account:** create one (set the passphrase and save the recovery key) or unlock an existing one.
3. **Vault:** connect this Obsidian vault to a new or existing remote vault. Each Obsidian vault is a separate plugin instance with its own `data.json`, which is how several vaults are supported.

### 6.2 Watcher and push
- Register `create`, `modify`, `delete` and `rename` on `app.vault`. Ignore events caused by the plugin's own writes: keep a set of path→sha256 pairs it just wrote.
- **Debounce:** a file is ready after 2 s with no further edits. The whole queue is pushed at the latest 30 s after its first change. Changes are then batched into one commit. The queue also flushes when the app goes into the background (`visibilitychange`) and when it quits.
- **Push pipeline:** read with `vault.readBinary`, hash, chunk, ask the server which chunks are missing, encrypt and upload those with limited concurrency (3), then commit.

### 6.3 Pull
Pulls run:
- when the layout is ready;
- when a WebSocket head notification arrives;
- every 60 s as a fallback;
- when the app returns to the foreground.

Changes are applied through the vault API (`vault.modifyBinary`, `vault.createBinary`, `fileManager.renameFile`, `vault.trash`).

### 6.4 Excluded paths
- **Always excluded:** the plugin's own folder under `.obsidian/plugins/`, because its `data.json` holds the device token.
- **`.obsidian/` config:** vault events do not cover it. Syncing it is opt-in, by polling `adapter.list`/`stat`, and always excludes `workspace*.json`.
- **User list:** exclusions as glob patterns, set in settings.

### 6.5 UI
- **Status bar:** synced, syncing, offline, locked or conflict.
- **Commands:** sync now, lock.
- **No version history:** a deleted or overwritten file cannot be recovered from the server, and old versions are removed from it without a setting or a button. A notice appears only if a check before a deletion fails. Obsidian's own trash and File recovery are the only fallback.
- **Settings:** debounce, excluded paths, config sync, padding, devices (pair or revoke).

### 6.6 Mobile rules
- No `fs`, `path`, `Buffer` or `crypto` imports from Node. A test or check script fails if the plugin, `crypto` or `protocol` sources (or the plugin bundle) import Node built-ins.
- Hold at most one 4 MiB chunk in memory per upload slot.
- Files being downloaded share 32 MiB, encrypted chunks included. A file that needs more is downloaded alone and holds the file plus at most 3 chunks.
- Merge bases stay in IndexedDB. Only the one being merged is loaded, and at most about 8 MiB of new ones wait in memory to be saved.
- Show progress for long first syncs.
- The plugin runs only while the app is open, so sync on open and on resume.

### 6.7 Tests
The sync engine has no dependency on Obsidian. It talks to a `VaultAdapter` interface and to an API client. Unit tests run it against an in-memory vault and a fake server. An end-to-end test runs two simulated devices against the Worker logic (the `bun test` fakes from 5.2) and covers: edits on both sides, conflicts, rename chains, a deleted file against a modified one, and a fresh device starting from a checkpoint.

## 7. Repository layout

```
/package.json            Bun workspaces, shared tsconfig; bun test, bun check, bun fmt (see AGENTS.md)
/packages/crypto         keys, X-Wing, Argon2id, AEAD envelope, chunk IDs
/packages/protocol       schemas and types for every object and API payload
/apps/worker             Worker, AccountDO, VaultDO, wrangler config
/apps/plugin             Obsidian plugin (manifest.json, main.ts, sync engine, UI)
/docs                    deploy guide, threat model, format spec
```

## 8. Delivery plan (one card each, in order)

| # | Card | Depends on | Size |
|---|---|---|---|
| 1 | Monorepo scaffold: Bun workspaces, shared tsconfig, `bun test`/`bun check`/`bun fmt` scripts, empty packages and apps | none | S |
| 2 | `crypto`: key hierarchy, X-Wing hybrid KEM, Argon2id, AEAD envelope, HKDF subkeys, chunk IDs, tests and benchmark | 1 | M |
| 3 | `protocol`: schemas and types for keyring, device wrap, vault record, commit, checkpoint and API payloads | 1 | S |
| 4 | Worker: AccountDO (enrolment, tokens, keyring, devices, vault registry) | 3 | M |
| 5 | Worker: VaultDO commit log, R2 chunks, checkpoints, WebSocket, cleanup endpoint | 3, 4 | M |
| 6 | Sync engine core with no Obsidian dependency: local index, chunk/encrypt/upload, commits, pull and apply, tested against a fake server | 2, 3 | L |
| 7 | Conflict handling: three-way merge for text, conflict copies, delete against modify | 6 | M |
| 8 | Obsidian plugin shell: setup and unlock, watcher with debounce, status bar, settings, mobile-safe build | 6 | M |
| 10 | Device pairing (X-Wing wrap with a pairing code), revocation and MK rotation | 4, 8 | M |
| 11 | Checkpoints and client-driven cleanup | 5, 6 | M |
| 12 | End-to-end tests with two devices against the Worker | 5, 7 | M |
| 13 | Mobile hardening on real iOS and Android devices; Argon2 parameter tuning | 8 | S |
| 14 | Deploy docs: creating the R2 bucket, `wrangler deploy`, secrets, installing the plugin (BRAT/manual) | 5, 8 | XS |

Cards 2 and 3 can run in parallel after card 1. So can 4/5 and 6, and later 10 and 11. Card 9 (version history) was dropped.

## 9. Open questions (the defaults are in use until the user decides otherwise)

1. **Sync or backup:** the plan assumes full two-way sync between devices, including mobile. Is a one-way backup with restore enough?
2. **Config sync:** should `.obsidian/` settings, themes and plugins sync? The plan has it opt-in and off by default.
3. **Retention:** decided. The server keeps only the latest version of each file (§4.4).
4. **Unlocking:** remember the device key, which needs secret storage or else lives in plugin storage, or ask for the passphrase every time the app starts?
5. **Architecture:** is a Worker with Durable Objects acceptable? The alternative is the plugin talking straight to R2 with S3 credentials: simpler to deploy, but weaker (see §1).
