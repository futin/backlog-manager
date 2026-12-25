import { DatabaseUnavailableError } from './database-unavailable.error';

export interface WriteThroughOptions<T> {
  key(t: T): string;
  /** `timeoutMS` is set only for the one batch that carries a `resend`'s whole state; without it the call keeps the connection's own limit. */
  upsert(items: T[], timeoutMS?: number): Promise<void>;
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
 * dirty is always derived by diffing that state against `sent`, the snapshot of what Mongo is known to hold. A batch that succeeds advances `sent` for its
 * keys. A batch that FAILS cannot say what Mongo now holds (a timeout may follow a commit), so every key of the failed call is marked UNKNOWN: a snapshot no
 * JSON ever equals. An attempted upsert therefore stays dirty and is re-sent; a key memory drops meanwhile is still in `sent`, so a remove is produced for
 * it; and a key that returns after an attempted remove is upserted even when its JSON equals the old one. There is deliberately no queue of operations to
 * replay (a replayed stale upsert could overwrite a newer one).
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
  /** True from `start` until `drain` has made its LAST diff — not until the flight's promise settles, which is a few microtasks later (see `start`). */
  private draining = false;
  private timer: NodeJS.Timeout | null = null;
  private error: { message: string; at: string } | null = null;
  /**
   * The last `sync` that could not be recorded (its `key()` or JSON threw), until a later `sync` replaces it. Kept apart from `error` because the diff never
   * sees it: a drain with nothing to send clears `error`, and without this `flush` would resolve and `lastError` go blank over a change Mongo never got.
   */
  private unrecorded: { error: Error; at: string } | null = null;
  private disposed = false;
  /** The limit a `resend` asked for, until the batch that carries its whole state takes it (`drain`). */
  private resendLimit: number | undefined;

  constructor(private readonly opts: WriteThroughOptions<T>) {}

  /**
   * Never throws and never awaits: the caller's memory change has already happened. A `key()` or an item that cannot be turned into JSON (a cycle, a BigInt)
   * is a bug in the caller's data, not a reason to fail its change: it is recorded as `lastError`, nothing is sent for this call, and the previous state stands.
   * Until a later `sync` succeeds, `flush` rejects with that error — a caller that flushes before acting must not be told an unrecorded change landed.
   * After `dispose` the state is still RECORDED, only never sent: `flush` judges "is everything written" from the diff, and a sync dropped on the floor would
   * leave a diff that says yes about a change Mongo never saw.
   */
  sync(current: T[]): void {
    const next = new Map<string, { item: T; json: string }>();
    try {
      for (const item of current) next.set(this.opts.key(item), { item, json: stableJson(item) });
    } catch (e) {
      this.unrecorded = { error: e instanceof Error ? e : new Error(String(e)), at: new Date().toISOString() };
      return;
    }
    this.unrecorded = null;
    this.latest = next;
    this.start();
  }

  /**
   * Teardown: cancels the retry timer and makes every later `sync` record without sending, so nothing calls a connection the owner is about to close. A
   * flight already running is left to finish the batch it is awaiting (its result is still recorded) but cannot re-arm the timer, and `drain` sends no further
   * batch after it: a `sync` recorded meanwhile stays dirty, which `flush` then reports as `DatabaseUnavailableError`.
   */
  dispose(): void {
    this.disposed = true;
    this.disarm();
  }

  /**
   * Records what Mongo is already known to hold — the documents the boot load just read — as both the sent snapshot and the caller's current state, so the
   * first `sync` after the load sends only what the owner changed since (a retention trim then becomes removes, not a re-upload of every document).
   */
  prime(items: T[]): void {
    this.sent.clear();
    this.latest = new Map();
    for (const item of items) {
      const key = this.opts.key(item);
      const json = stableJson(item);
      this.sent.set(key, json);
      this.latest.set(key, { item, json });
    }
  }

  /**
   * Resolves once nothing is dirty; rejects with the error of the attempt it awaited if that attempt failed. After `dispose` nothing more will ever be sent,
   * so a flush that would otherwise resolve over dirty entries — `start` returns early, there is no flight to await — rejects with
   * `DatabaseUnavailableError` instead: a caller that flushes BEFORE acting (the mention reply persists its `uncertain` mark, then POSTs) must not be told a
   * write landed when shutdown means it never will.
   */
  async flush(): Promise<void> {
    this.start();
    const failure = this.flight ? await this.flight : null;
    if (failure) throw failure;
    if (this.unrecorded) throw this.unrecorded.error;
    if (this.disposed && this.dirtyCount() > 0) throw new DatabaseUnavailableError();
  }

  /**
   * Sends the caller's WHOLE state again, because Mongo lost it: what Mongo holds for any key is now UNKNOWN, so every current item is dirty. The keys stay in
   * `sent`, never `prime([])`: a key memory has dropped is there only because its remove is still owed, and Mongo can hold that document in spite of the loss
   * (it was written to the new, empty volume before this call, then its remove failed). Forgetting it would resolve over a document that loads at the next
   * boot.
   *
   * Resolves once all of it landed and rejects when an attempt failed, as `flush` does. `timeoutMS` is for the one upsert that carries the whole state, which
   * may take longer than the limit a single live change keeps; the removes, a change synced meanwhile and a batch retried later by the timer are on the
   * ordinary one.
   */
  async resend(current: T[], timeoutMS?: number): Promise<void> {
    this.resendLimit = timeoutMS;
    try {
      for (const key of this.sent.keys()) this.sent.set(key, WriteThrough.UNKNOWN);
      this.sync(current);
      await this.flush();
    } finally {
      this.resendLimit = undefined;
    }
  }

  dirtyCount(): number {
    const { upserts, removes } = this.diff();
    return upserts.length + removes.length;
  }

  lastError(): { message: string; at: string } | null {
    return this.unrecorded ? { message: this.unrecorded.error.message, at: this.unrecorded.at } : this.error;
  }

  private diff(): { upserts: Array<{ key: string; item: T; json: string }>; removes: string[] } {
    const upserts: Array<{ key: string; item: T; json: string }> = [];
    for (const [key, { item, json }] of this.latest) if (this.sent.get(key) !== json) upserts.push({ key, item, json });
    const removes = [...this.sent.keys()].filter((key) => !this.latest.has(key));
    return { upserts, removes };
  }

  private start(): void {
    // A running flight re-diffs when its batch ends, so it will see this state; a second one would interleave batches.
    // `draining`, not `flight`: a drain with nothing to send returns without awaiting, yet `flight` stays set until its `finally` runs — and a sync in that gap
    // would be told "a flight will re-diff this" by a flight that already has.
    if (this.draining || this.disposed) return;
    this.disarm();
    this.draining = true;
    // A sync can land after this drain's last diff but before this `finally` and start the NEXT flight; only clear `flight` if it is still this one, or the
    // newer flight is forgotten and `flush` resolves with an item still dirty.
    const f: Promise<Error | null> = this.drain().finally(() => {
      if (this.flight === f) this.flight = null;
    });
    this.flight = f;
  }

  private async drain(): Promise<Error | null> {
    for (;;) {
      const { upserts, removes } = this.diff();
      if (upserts.length === 0 && removes.length === 0) {
        this.error = null;
        this.draining = false;
        return null;
      }
      // Disposed while the previous batch was in flight: the owner is closing the connection, so what changed meanwhile stays dirty rather than being sent
      // on it. The first pass of the loop never lands here — `start` refuses to begin a drain after `dispose`.
      if (this.disposed) {
        this.draining = false;
        return null;
      }
      let attempting: string[] = [];
      try {
        // Upserts first: if the second call fails, the worst left in Mongo is an extra document for a key memory has dropped, and the next diff removes it
        // (the key is still in `sent`). The other order could leave a new or changed document missing from Mongo with memory believing it was sent. A key is
        // either present or gone, so one diff never holds both operations for the same key.
        if (upserts.length > 0) {
          attempting = upserts.map((u) => u.key);
          // Taken once: the first upsert after `resend` set it is the one with the whole state, and whatever this drain sends next is a live change.
          const limit = this.resendLimit;
          this.resendLimit = undefined;
          await this.opts.upsert(
            upserts.map((u) => u.item),
            limit
          );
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
        this.draining = false;
        if (!this.disposed) this.arm();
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
