// The subset of the R2 bucket API the vault routes use (§5.2). `R2Bucket`
// satisfies it, so `index.ts` passes `env.BUCKET` as is; tests pass the
// in-memory fake in `memory-bucket.test-helpers.ts`.

export interface BlobInfo {
  readonly size: number;
  readonly uploaded: Date;
}

export interface BlobBody extends BlobInfo {
  readonly body: ReadableStream;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface BlobPutOptions {
  /** Conditional headers. The routes only send `If-None-Match: *`. */
  onlyIf: Headers;
  httpMetadata: { contentType: string };
}

export interface BlobList {
  objects: { key: string; uploaded: Date }[];
  truncated: boolean;
  cursor?: string;
}

export interface BlobStore {
  head(key: string): Promise<BlobInfo | null>;
  get(key: string): Promise<BlobBody | null>;
  /** Returns `null`, and stores nothing, if the `onlyIf` condition fails. */
  put(
    key: string,
    value: ArrayBuffer,
    options: BlobPutOptions,
  ): Promise<BlobInfo | null>;
  /** Deletes up to 1000 keys. Missing keys are ignored. */
  delete(keys: string[]): Promise<void>;
  /** Keys under `prefix` in ascending order, up to 1000 per page. */
  list(options: { prefix: string; cursor?: string }): Promise<BlobList>;
}

/**
 * `onlyIf` for a write-once put: R2 stores the object only if nothing exists
 * at the key yet, atomically.
 */
export function ifAbsent(): Headers {
  return new Headers({ "If-None-Match": "*" });
}

/** Runs `fn` over `items` with at most `limit` calls in flight. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}
