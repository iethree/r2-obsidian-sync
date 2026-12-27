/**
 * @privatesync/crypto: key hierarchy, X-Wing KEM, Argon2id, AEAD envelope and chunk
 * IDs (docs/technical-plan.md §3). Pure TypeScript on the noble libraries and
 * hash-wasm, with no Node or Bun APIs, so it runs on Obsidian mobile.
 */

export { base32Decode, base32Encode } from "./base32.ts";
export { type BenchmarkResult, runBenchmark } from "./bench.ts";
export { randomBytes } from "./bytes.ts";
export {
  CHUNK_ID_LENGTH,
  CHUNK_SIZE,
  chunkId,
  decryptChunk,
  type EncryptChunkOptions,
  type EncryptedChunk,
  encryptChunk,
  isChunkId,
  pad,
  padmeLength,
  splitIntoChunks,
  unpad,
} from "./chunks.ts";
export {
  type AadContext,
  ALG_XCHACHA20_POLY1305,
  DecryptionError,
  ENVELOPE_OVERHEAD,
  ENVELOPE_VERSION,
  MAGIC,
  type ObjectType,
  open,
  seal,
} from "./envelope.ts";
export {
  type Argon2Backend,
  argon2id,
  DEFAULT_KDF_COST,
  deriveKeyFromPassphrase,
  detectArgon2Backend,
  KDF_LIMITS,
  type KdfParams,
  kdfParamsId,
  newKdfParams,
  normalizePassphrase,
  SALT_LENGTH,
  validateKdfParams,
} from "./kdf.ts";
export {
  type DeviceKeyPair,
  type DeviceWrap,
  deriveManagementKey,
  deriveVaultSubkeys,
  formatRecoveryKey,
  generateDeviceKeyPair,
  generateMasterKey,
  generateRecoveryKey,
  generateVaultKey,
  HKDF_INFO,
  hkdfSha256,
  KEY_LENGTH,
  managementMac,
  openDeviceRegistry,
  type PassphraseWrap,
  parseRecoveryKey,
  rewrapMasterKeyWithPassphrase,
  sealDeviceRegistry,
  unwrapMasterKeyForDevice,
  unwrapMasterKeyWithPassphrase,
  unwrapMasterKeyWithRecoveryKey,
  unwrapVaultKey,
  vaultKeyCommitment,
  type VaultSubkeys,
  wrapMasterKeyForDevice,
  wrapMasterKeyWithPassphrase,
  wrapMasterKeyWithRecoveryKey,
  wrapVaultKey,
} from "./keys.ts";
export {
  derivePairingKey,
  formatPairingCode,
  generatePairingSecret,
  normalizePairingCode,
  PAIRING_SECRET_LENGTH,
  PAIRING_SERVER_PART_LENGTH,
  pairingDeviceProof,
  pairingFingerprint,
  pairingWrapProof,
  type PairingWrapFields,
  type ParsedPairingCode,
  parsePairingCode,
  verifyPairingDeviceProof,
  verifyPairingWrapProof,
} from "./pairing.ts";
export {
  XWING_CIPHERTEXT_LENGTH,
  XWING_PUBLIC_KEY_LENGTH,
  XWING_SEED_LENGTH,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingKeygen,
  type XWingKeyPair,
  xwingPublicKey,
} from "./xwing.ts";
