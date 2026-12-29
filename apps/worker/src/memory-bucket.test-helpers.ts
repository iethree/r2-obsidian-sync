// An in-memory R2 bucket for tests: the `BlobStore` subset of `R2Bucket`,
// including R2's write-once `If-None-Match: *` conditional put.

import type {
  BlobBody,
  BlobInfo,
  BlobList,
  BlobPutOptions,
  BlobStore,
} from "./blobs.ts";

interface StoredObject {
  bytes: Uint8Array<ArrayBuffer>;
  uploaded: Date;
  contentType: string;
}

export class MemoryBucket implements BlobStore {
  readonly objects = new Map<string, StoredObject>();
  /** Every key passed to `delete`, in order. */
  readonly deletedKeys: string[] = [];
  /** Every key passed to `head`, in order. */
  readonly headKeys: string[] = [];
  /** Every key passed to `get`, in order. */
  readonly getKeys: string[] = [];
  /** Runs before each `get` reads, so a test can delay or fail it. */
  beforeGet: ((key: string) => Promise<void>) | undefined;
  /**
   * Runs after each `put` returns, before its caller resumes, so a test can
   * slip another request in between.
   */
  afterPut: ((key: string) => Promise<void>) | undefined;
  /** Runs before each `delete`, so a test can delay or fail it. */
  beforeDelete: ((keys: string[]) => Promise<void>) | undefined;

  /** @param pageSize keys per `list` page (R2's is 1000). */
  constructor(
    private readonly pageSize = 1000,
    private readonly now: () => Date = () => new Date(0),
  ) {}

  async head(key: string): Promise<BlobInfo | null> {
    this.headKeys.push(key);
    const object = this.objects.get(key);
    return object ? info(object) : null;
  }

  async get(key: string): Promise<BlobBody | null> {
    this.getKeys.push(key);
    await this.beforeGet?.(key);
    const object = this.objects.get(key);
    if (!object) return null;
    const { body } = new Response(object.bytes);
    return {
      ...info(object),
      body: body!,
      arrayBuffer: () => new Response(body).arrayBuffer(),
    };
  }

  async put(
    key: string,
    value: ArrayBuffer,
    options: BlobPutOptions,
  ): Promise<BlobInfo | null> {
    const conditions = [...options.onlyIf.keys()];
    if (
      conditions.length !== 1 ||
      options.onlyIf.get("If-None-Match") !== "*"
    ) {
      throw new Error(`MemoryBucket supports only If-None-Match: *`);
    }
    let result: BlobInfo | null = null;
    if (!this.objects.has(key)) {
      const object = {
        bytes: new Uint8Array(value.slice(0)),
        uploaded: this.now(),
        contentType: options.httpMetadata.contentType,
      };
      this.objects.set(key, object);
      result = info(object);
    }
    await this.afterPut?.(key);
    return result;
  }

  async delete(keys: string[]): Promise<void> {
    if (keys.length > 1000) throw new Error("R2 deletes at most 1000 keys");
    await this.beforeDelete?.(keys);
    for (const key of keys) {
      this.deletedKeys.push(key);
      this.objects.delete(key);
    }
  }

  async list(options: { prefix: string; cursor?: string }): Promise<BlobList> {
    // Like R2's, the cursor is a position in key order (here: the last key
    // returned), so deletes between pages do not shift later pages.
    const after = options.cursor;
    const keys = [...this.objects.keys()]
      .filter((k) => k.startsWith(options.prefix))
      .filter((k) => after === undefined || k > after)
      .sort();
    const page = keys.slice(0, this.pageSize);
    const truncated = page.length < keys.length;
    return {
      objects: page.map((key) => ({
        key,
        uploaded: this.objects.get(key)!.uploaded,
      })),
      truncated,
      cursor: truncated ? page.at(-1) : undefined,
    };
  }

  /** The stored bytes at `key`, or `undefined`. */
  bytes(key: string): Uint8Array | undefined {
    return this.objects.get(key)?.bytes;
  }
}

function info(object: StoredObject): BlobInfo {
  return { size: object.bytes.byteLength, uploaded: object.uploaded };
}
