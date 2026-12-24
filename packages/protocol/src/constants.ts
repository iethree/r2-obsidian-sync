/** Version of the HTTP API. Every route starts with {@link API_PREFIX}. */
export const API_VERSION = 1;

/** Path prefix of every API route, for example `/v1/keyring`. */
export const API_PREFIX = `/v${API_VERSION}`;

/** Files are split into chunks of at most this many plaintext bytes (4 MiB). */
export const CHUNK_SIZE = 4 * 1024 * 1024;

/**
 * Largest encrypted chunk the Worker accepts. A chunk is at most
 * {@link CHUNK_SIZE} plaintext bytes (Padmé padding never pads past a power of
 * two), plus the envelope header and AEAD tag. The extra 1 KiB is slack for
 * that overhead.
 */
export const MAX_CHUNK_OBJECT_BYTES = CHUNK_SIZE + 1024;

/** Most chunk IDs in one `chunks/missing` request or one `gc` request. */
export const MAX_IDS_PER_REQUEST = 1000;

/** Most commits one `GET commits` response returns. */
export const MAX_COMMITS_PER_PAGE = 1000;

/** Clients write a checkpoint after this many commits (§4.1). */
export const CHECKPOINT_INTERVAL = 500;

/** Header for `ADMIN_SECRET` on `POST /v1/vaults/:v/gc`. */
export const ADMIN_SECRET_HEADER = "X-R2OS-Admin-Secret";

/** Content type of chunk and checkpoint bodies (encrypted envelopes). */
export const OCTET_STREAM = "application/octet-stream";
