// API route paths and R2 object keys. The builders validate their arguments,
// so a bad ID throws instead of producing a path or key outside its vault.

import { API_PREFIX } from "./constants.ts";
import { ChunkId, DeviceId, Seq, VaultId } from "./primitives.ts";

const vault = (vaultId: string) =>
  `${API_PREFIX}/vaults/${VaultId.parse(vaultId)}`;

/** Paths of the v1 API routes (§5.1), including the {@link API_PREFIX}. */
export const routes = {
  enroll: () => `${API_PREFIX}/enroll`,
  pairingCodes: () => `${API_PREFIX}/pairing-codes`,
  keyring: () => `${API_PREFIX}/keyring`,
  rotateKeyring: () => `${API_PREFIX}/keyring/rotate`,
  devices: () => `${API_PREFIX}/devices`,
  device: (deviceId: string) =>
    `${API_PREFIX}/devices/${DeviceId.parse(deviceId)}`,
  vaults: () => `${API_PREFIX}/vaults`,
  chunks: (vaultId: string) => `${vault(vaultId)}/chunks`,
  missingChunks: (vaultId: string) => `${vault(vaultId)}/chunks/missing`,
  chunkBatch: (vaultId: string) => `${vault(vaultId)}/chunks/batch`,
  chunk: (vaultId: string, chunkId: string) =>
    `${vault(vaultId)}/chunks/${ChunkId.parse(chunkId)}`,
  commits: (vaultId: string) => `${vault(vaultId)}/commits`,
  checkpoints: (vaultId: string) => `${vault(vaultId)}/checkpoints`,
  latestCheckpoint: (vaultId: string) => `${vault(vaultId)}/checkpoints/latest`,
  checkpoint: (vaultId: string, seq: number) =>
    `${vault(vaultId)}/checkpoints/${Seq.parse(seq)}`,
  ws: (vaultId: string) => `${vault(vaultId)}/ws`,
  cleanup: (vaultId: string) => `${vault(vaultId)}/cleanup`,
  gc: (vaultId: string) => `${vault(vaultId)}/gc`,
} as const;

/** Width checkpoint seqs are zero-padded to in R2 keys, so keys list in order. */
export const CHECKPOINT_SEQ_DIGITS = 16;

/** `vaults/<vaultId>/`: every R2 object of the vault is under this prefix. */
export function vaultPrefix(vaultId: string): string {
  return `vaults/${VaultId.parse(vaultId)}/`;
}

/** `vaults/<vaultId>/chunks/` */
export function chunksPrefix(vaultId: string): string {
  return `${vaultPrefix(vaultId)}chunks/`;
}

/** `vaults/<vaultId>/chunks/<id[0:2]>/<id>` */
export function chunkKey(vaultId: string, chunkId: string): string {
  const id = ChunkId.parse(chunkId);
  return `${chunksPrefix(vaultId)}${id.slice(0, 2)}/${id}`;
}

/** `vaults/<vaultId>/checkpoints/` */
export function checkpointsPrefix(vaultId: string): string {
  return `${vaultPrefix(vaultId)}checkpoints/`;
}

/**
 * `vaults/<vaultId>/checkpoints/<seq>`, with `seq` zero-padded to
 * {@link CHECKPOINT_SEQ_DIGITS} digits so R2 lists checkpoints in seq order.
 */
export function checkpointKey(vaultId: string, seq: number): string {
  const s = String(Seq.parse(seq)).padStart(CHECKPOINT_SEQ_DIGITS, "0");
  return `${checkpointsPrefix(vaultId)}${s}`;
}
