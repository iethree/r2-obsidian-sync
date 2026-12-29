# @privatesync/crypto

Keys, X-Wing, Argon2id, the AEAD envelope and chunk IDs, per
[docs/technical-plan.md §3](../../docs/technical-plan.md). The sources use the
noble libraries, hash-wasm and WebCrypto only, with no Node or Bun APIs, so the
package runs on Obsidian mobile. `src/portable.test.ts` enforces this.

## Formats

**Envelope:** `"R2OS" | version 0x01 | alg 0x01 | nonce[24] | ciphertext+tag`.
The cipher is XChaCha20-Poly1305. The AAD is
`header[6] | lp(vaultId) | lp(type) | lp(id)`, where `lp(x)` is a big-endian
u32 byte length followed by the UTF-8 bytes. Account-scoped objects (the
`mk-*` wraps) use `""` as their `vaultId`. A failed open always throws
`DecryptionError`.

| Wrap or object                 | Key                                       | AAD `type` / `id`                    |
| ------------------------------ | ----------------------------------------- | ------------------------------------ |
| MK, passphrase                 | Argon2id(NFC(passphrase), kdf)            | `mk-passphrase` / `kdfParamsId(kdf)` |
| MK, recovery                   | HKDF(recoveryKey, `r2os/v1/kek/recovery`) | `mk-recovery` / `""`                 |
| MK, device                     | HKDF(X-Wing ss, `r2os/v1/kek/device`)     | `mk-device` / deviceId               |
| VK                             | HKDF(MK, `r2os/v1/kek/vault-key`)         | `vault-key` / vaultId                |
| Chunk                          | k_content                                 | `chunk` / chunk ID                   |
| Commit, checkpoint, vault name | k_meta                                    | `commit`, `checkpoint`, `vault-name` |
| Device registry                | HKDF(MK, `r2os/v1/device-registry`)       | `device-registry` / `""`             |

HKDF is HKDF-SHA256 with an empty salt and a 32-byte output. The vault
subkeys are `HKDF(VK, "r2os/v1/vault/k_content" | "…/k_meta" | "…/k_id")`.

**Chunk ID:** `base32(HMAC-SHA256(k_id, plaintext))`: RFC 4648, lowercase,
unpadded, 52 characters. Files split into 4 MiB chunks. Before encryption, the
chunk plaintext is framed as `data | 0x80 | 0x00*`. With the optional Padmé
setting, the frame is padded to `padmeLength(len + 1)`. Decryption removes the
frame either way, so changing the setting does not break old chunks.

**Recovery key:** 32 random bytes plus a 3-byte checksum, printed as base32
in 14 groups of 4 characters.

**Vault key commitment:** `HKDF(VK, "r2os/v1/vk-commit")`. It is public and
does not change when MK is rotated, so a device can check that a VK it got
through a device wrap (which the server could forge) is the one it had.

**Management key:** `HKDF(MK, "r2os/v1/management")`. The Worker stores it
and checks `managementMac(key, message)`, HMAC-SHA256 over the request text
that `managementProofMessage` in the protocol builds, before keyring writes,
rotation, device writes and cleanup (`gc`). It changes when MK is rotated.

**Pairing** (`src/pairing.ts`): the code is the server's 10 Crockford base32
characters plus 10 secret ones, shown as `XXXXX-XXXXX-XXXXX-XXXXX` and read
case-insensitively. Only the server part goes to the server. The pairing key
is `K = HKDF(serverPart | secret, "r2os/v1/pairing/key")`. The new device
sends `HMAC(K, lp("r2os/v1/pairing/device-key") | lp(publicKey))`. The
existing device stores its wrap with
`HMAC(K, lp("r2os/v1/pairing/wrap") | lp(deviceId) | lp(publicKey) | lp(kemCiphertext) | lp(wrappedMK))`.
The fingerprint shown on both devices is base32 of the first 5 bytes of
`SHA-256("r2os/v1/pairing/fingerprint" | publicKey)`.

**Rotation:** `rewrapMasterKeyWithPassphrase` derives the passphrase KEK once,
checks it opens the old wrap, and seals the new MK with the same KDF
parameters.

**X-Wing:** this package uses `ml_kem768_x25519` from `@noble/post-quantum`.
It matches draft-connolly-cfrg-xwing-kem-11: `src/xwing.test.ts` passes the
draft's Appendix C vectors (`src/testdata/`).

**Argon2id:** the defaults are m = 64 MiB, t = 3, p = 1, with a 16-byte salt,
chosen to unlock in about 1–2 s on a mid-range phone (the reasoning and the
measurements are at `DEFAULT_KDF_COST` in `src/kdf.ts`). The parameters are
stored with the wrap and bound into its AAD, so new defaults apply only to new
keyrings. hash-wasm computes Argon2id when WebAssembly is available. Otherwise
`@noble/hashes` computes it in pure JS, for example in iOS Lockdown Mode.
`detectArgon2Backend()` says which one this device uses.

## Benchmark

`bun run bench` (in this directory) times Argon2id on both backends, and 4 MiB
chunk encryption and decryption. `runBenchmark()` is exported, so the plugin
can run the benchmark on a phone: its "Run crypto benchmark" command does
(see [docs/mobile-testing.md](../../docs/mobile-testing.md)). Pass `"auto"` as
a backend to time the one unlocking would use; the result names it.
