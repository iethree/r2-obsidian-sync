/**
 * Maps `items` through `fn` with at most `limit` calls in flight, keeping the
 * order of the results. After the first failure it starts no new calls, waits
 * for those in flight, then rejects with that failure. So nothing still runs
 * once it settles.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]!, i);
      } catch (e) {
        failure ??= { error: e };
      }
    }
  };
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    worker,
  );
  await Promise.all(workers);
  // Widened: TypeScript does not see the workers assign it.
  const failed = failure as { error: unknown } | null;
  if (failed) throw failed.error;
  return results;
}

/**
 * Runs tasks that share a capacity: request slots, or bytes of memory. A
 * task waits until its amount fits. One that needs more than the whole
 * capacity runs alone. Tasks start in the order they asked, so a big one is
 * not overtaken forever by small ones.
 */
export class Limiter {
  private used = 0;
  private readonly waiting: { amount: number; start: () => void }[] = [];

  constructor(private readonly capacity: number) {}

  /** Whether a task is waiting. Right after `run`, that includes its task. */
  get blocked(): boolean {
    return this.waiting.length > 0;
  }

  async run<T>(amount: number, task: () => Promise<T>): Promise<T> {
    await new Promise<void>((start) => {
      this.waiting.push({ amount, start });
      this.startWaiting();
    });
    try {
      return await task();
    } finally {
      this.used -= amount;
      this.startWaiting();
    }
  }

  private startWaiting(): void {
    for (let next = this.waiting[0]; next; next = this.waiting[0]) {
      if (this.used > 0 && this.used + next.amount > this.capacity) return;
      this.waiting.shift();
      this.used += next.amount;
      next.start();
    }
  }
}

/** Runs async tasks one at a time, in the order they were queued. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => {});
    return result;
  }

  /** Resolves once every task queued so far has settled. */
  idle(): Promise<void> {
    return this.tail.then(() => {});
  }
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}
