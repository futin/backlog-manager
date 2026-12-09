export interface WriteThroughOptions<T> {
  key(t: T): string;
  upsert(items: T[]): Promise<void>;
  remove(keys: string[]): Promise<void>;
}

/** Key order must not manufacture a change: `{a,b}` and `{b,a}` are the same document. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
    }
    return v;
  });
}

/**
 * The tier-1 write-through: memory is the truth and the caller never waits on Mongo. `sync(current)` records the caller's whole current state; what is
 * dirty is always derived by diffing that state against the last snapshot a batch SENT successfully — never against what was merely attempted — so a failed
 * batch needs no bookkeeping of its own: its items are still different from the sent snapshot and the next attempt picks them up, together with anything
 * newer. There is deliberately no queue of operations to replay (a replayed stale upsert could overwrite a newer one).
 *
 * Single-flight: one batch at a time, so batches never interleave. A `sync` during a flight only replaces the latest state; the flight re-diffs when its
 * batch ends and sends what changed meanwhile as one more batch.
 */
export class WriteThrough<T> {
  private static readonly RETRY_MS = 5_000;
  /** `sent` value for a key whose last call failed: Mongo's state for it is unknown. Stable JSON of an object never equals it. */
  private static readonly UNKNOWN = '\u0000unknown';

  /** Key -> stable JSON of what Mongo is known to hold (the last snapshot sent successfully). */
  private readonly sent = new Map<string, string>();
  /** Key -> the caller's latest item and its JSON. */
  private latest = new Map<string, { item: T; json: string }>();
  private flight: Promise<Error | null> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private error: { message: string; at: string } | null = null;

  constructor(private readonly opts: WriteThroughOptions<T>) {}

  /** Never throws and never awaits: the caller's memory change has already happened. */
  sync(current: T[]): void {
    const next = new Map<string, { item: T; json: string }>();
    for (const item of current) next.set(this.opts.key(item), { item, json: stableJson(item) });
    this.latest = next;
    this.start();
  }

  /** Resolves once nothing is dirty; rejects with the error of the attempt it awaited if that attempt failed. */
  async flush(): Promise<void> {
    this.start();
    const failure = this.flight ? await this.flight : null;
    if (failure) throw failure;
  }

  dirtyCount(): number {
    const { upserts, removes } = this.diff();
    return upserts.length + removes.length;
  }

  lastError(): { message: string; at: string } | null {
    return this.error;
  }

  private diff(): { upserts: Array<{ key: string; item: T; json: string }>; removes: string[] } {
    const upserts: Array<{ key: string; item: T; json: string }> = [];
    for (const [key, { item, json }] of this.latest) if (this.sent.get(key) !== json) upserts.push({ key, item, json });
    const removes = [...this.sent.keys()].filter((key) => !this.latest.has(key));
    return { upserts, removes };
  }

  private start(): void {
    // A running flight re-diffs when its batch ends, so it will see this state; a second one would interleave batches.
    if (this.flight) return;
    this.disarm();
    this.flight = this.drain().finally(() => {
      this.flight = null;
    });
  }

  private async drain(): Promise<Error | null> {
    for (;;) {
      const { upserts, removes } = this.diff();
      if (upserts.length === 0 && removes.length === 0) {
        this.error = null;
        return null;
      }
      let attempting: string[] = [];
      try {
        // Upserts first: if the second call fails, the worst left in Mongo is an extra document for a key memory has dropped, and the next diff removes it
        // (the key is still in `sent`). The other order could leave a new or changed document missing from Mongo with memory believing it was sent. A key is
        // either present or gone, so one diff never holds both operations for the same key.
        if (upserts.length > 0) {
          attempting = upserts.map((u) => u.key);
          await this.opts.upsert(upserts.map((u) => u.item));
          for (const u of upserts) this.sent.set(u.key, u.json);
        }
        if (removes.length > 0) {
          attempting = removes;
          await this.opts.remove(removes);
          for (const key of removes) this.sent.delete(key);
        }
      } catch (e) {
        // A rejected call may still have been applied (a timeout after the server committed). Mark every key of the failed call with a snapshot that equals
        // no stable JSON: an attempted upsert stays dirty and is re-sent, and if memory drops the key meanwhile a remove is still produced because the key is
        // in `sent`; an attempted remove stays in `sent`, so it is re-sent while the key is absent, and if the key comes back the sentinel forces an upsert
        // even when its JSON equals the old snapshot, so a remove Mongo did apply can never leave a live item missing.
        for (const key of attempting) this.sent.set(key, WriteThrough.UNKNOWN);
        const err = e instanceof Error ? e : new Error(String(e));
        this.error = { message: err.message, at: new Date().toISOString() };
        this.arm();
        return err;
      }
    }
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.start();
    }, WriteThrough.RETRY_MS);
    // A pending retry must never be the thing that keeps the process alive.
    this.timer.unref();
  }

  private disarm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
