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

/**
 * Largest checkpoint object the Worker accepts (32 MiB). The Worker holds the
 * body in memory while it stores it.
 */
export const MAX_CHECKPOINT_OBJECT_BYTES = 32 * 1024 * 1024;

/**
 * Largest `POST commits` request body the Worker accepts (1 MiB of JSON).
 * Clients split bigger changes across several commits.
 */
export const MAX_COMMIT_REQUEST_BYTES = 1024 * 1024;

/** Most chunk IDs in one `chunks/missing` request. */
export const MAX_IDS_PER_REQUEST = 1000;

/**
 * Most chunk IDs in one `chunks/batch` request. The Workers Free plan allows
 * 50 subrequests per request, and 1,000 to Cloudflare's own services. The
 * route makes one R2 read per ID and two Durable Object calls (the token and
 * the vault), so 48 stays within even the lower limit.
 */
export const MAX_BATCH_IDS = 48;

/**
 * Most chunk bytes in one `chunks/batch` response (2 MiB). The Worker holds
 * the response in memory, and its 128 MB are shared by all the requests it is
 * serving. A chunk that is larger itself is only served by `GET chunks/:id`.
 */
export const MAX_BATCH_BYTES = 2 * 1024 * 1024;

/** Most commits one `GET commits` response returns. */
export const MAX_COMMITS_PER_PAGE = 1000;

/**
 * Most chunk IDs in one `gc` request. The Worker hashes, parses and checks
 * the list within the 10 ms of CPU time the Workers Free plan allows, and
 * deletes the chunks with a single R2 call.
 */
export const MAX_GC_CHUNKS = 500;

/** Most commits one `gc` request prunes. */
export const MAX_PRUNE_COMMITS = 1000;

/**
 * A chunk no commit lists is deleted only once it is this old (3 days): it
 * may belong to a push that is still uploading. Even 4 GiB at the slowest rate
 * a request may have before it times out (32 KiB/s) take a day and a half.
 */
export const LEFTOVER_CHUNK_MIN_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** Clients write a checkpoint after this many commits (§4.1). */
export const CHECKPOINT_INTERVAL = 500;

/**
 * Header carrying the management proof that sensitive requests need on top of
 * the device token (keyring writes, rotation, device wrap writes, revocation,
 * cleanup). See `managementProofMessage`.
 */
export const MANAGEMENT_PROOF_HEADER = "X-R2OS-Management";

/**
 * How far a management proof's timestamp may be from the server's clock,
 * either way. Proofs are also single-use, by nonce.
 */
export const MANAGEMENT_PROOF_MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * WebSocket subprotocol of `GET /v1/vaults/:v/ws`. The server echoes it in
 * `Sec-WebSocket-Protocol`.
 */
export const WS_PROTOCOL = "r2os.v1";

/**
 * Browsers cannot set `Authorization` on a WebSocket, so a client may offer
 * the device token as a second subprotocol, `r2os.token.<deviceToken>`,
 * instead. See `wsProtocols`.
 */
export const WS_TOKEN_PROTOCOL_PREFIX = "r2os.token.";

/**
 * A client may send {@link WS_PING} on the WebSocket to keep it open; the
 * server answers {@link WS_PONG} without waking the Durable Object.
 */
export const WS_PING = "ping";
export const WS_PONG = "pong";

/** Content type of chunk and checkpoint bodies (encrypted envelopes). */
export const OCTET_STREAM = "application/octet-stream";
