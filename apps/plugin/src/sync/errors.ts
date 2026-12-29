/** Base class of the errors the sync engine raises itself. */
export class SyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncError";
  }
}

/**
 * The server reported a head below one it reported before (plan §4.1): it
 * lost or is hiding commits. The engine stops syncing that vault until the
 * user decides what to do.
 */
export class RollbackError extends SyncError {
  constructor(
    readonly head: number,
    readonly highestSeq: number,
  ) {
    super(
      `server head ${head} is below the highest seq this device has seen (${highestSeq})`,
    );
    this.name = "RollbackError";
  }
}

/** The server sent something that breaks the protocol. */
export class ProtocolError extends SyncError {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

/**
 * Cleanup found something wrong before it deleted anything, so it deleted
 * nothing. The message is for the user.
 */
export class CleanupRefusedError extends SyncError {
  constructor(message: string) {
    super(message);
    this.name = "CleanupRefusedError";
  }
}

/** Downloaded content does not match the size or SHA-256 its commit promised. */
export class IntegrityError extends SyncError {
  constructor(message: string) {
    super(message);
    this.name = "IntegrityError";
  }
}
