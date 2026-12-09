/**
 * Coalesces BrowserWorld heartbeat snapshots before they reach SQLite.
 *
 * The extension sends a BrowserWorld inventory with every bridge heartbeat
 * (every 5 s). The Object Library defines the current browser surface as the
 * tab rows that share the newest `updated_at`, so persisting a snapshot
 * rewrites one row, and five index entries, for every open window and page.
 * With a few hundred tabs that is most of the database, every 5 s, even when
 * nothing in the browser changed.
 *
 * This keeps the newest snapshot in memory and writes it only when
 *   - its projected content differs from what was last written, and
 *   - the minimum interval since the last write has passed,
 * or when a reader asks for the surface (`flush`). Another writer that
 * touches browser objects calls `invalidate` so the next heartbeat, or the
 * next read, restores the full surface.
 */

export const DEFAULT_BROWSER_WORLD_SNAPSHOT_MIN_PERSIST_INTERVAL_MS = 60_000;

export interface BrowserWorldSnapshot {
  browserWorld: unknown;
  observedAtMs?: number;
  browserContextKey?: string | null;
}

export type BrowserWorldSnapshotRecordResult =
  | 'persisted'
  | 'unchanged'
  | 'deferred'
  | 'ignored'
  | 'failed';

export interface BrowserWorldSnapshotCoalescerOptions {
  /** Content digest of the snapshot, or null when it holds no BrowserWorld. */
  digest: (snapshot: BrowserWorldSnapshot) => string | null;
  /** Writes the snapshot. Returns false when the write failed. */
  persist: (snapshot: BrowserWorldSnapshot) => boolean;
  minPersistIntervalMs?: number;
  nowMs?: () => number;
}

export class BrowserWorldSnapshotCoalescer {
  private readonly minPersistIntervalMs: number;
  private readonly nowMs: () => number;
  private latest: { snapshot: BrowserWorldSnapshot; digest: string } | null = null;
  private persistedDigest: string | null = null;
  private lastPersistAttemptMs: number | null = null;

  constructor(private readonly options: BrowserWorldSnapshotCoalescerOptions) {
    const interval = options.minPersistIntervalMs;
    this.minPersistIntervalMs =
      typeof interval === 'number' && Number.isFinite(interval) && interval >= 0
        ? interval
        : DEFAULT_BROWSER_WORLD_SNAPSHOT_MIN_PERSIST_INTERVAL_MS;
    this.nowMs = options.nowMs ?? Date.now;
  }

  public record(snapshot: BrowserWorldSnapshot): BrowserWorldSnapshotRecordResult {
    const digest = this.options.digest(snapshot);
    if (digest === null) return 'ignored';
    this.latest = { snapshot, digest };
    if (digest === this.persistedDigest) return 'unchanged';
    const now = this.nowMs();
    if (
      this.lastPersistAttemptMs !== null &&
      now - this.lastPersistAttemptMs < this.minPersistIntervalMs
    ) {
      return 'deferred';
    }
    return this.persistLatest(now, false) ? 'persisted' : 'failed';
  }

  /** Writes the newest snapshot if it has not been written yet. */
  public flush(): boolean {
    if (!this.latest || this.latest.digest === this.persistedDigest) return false;
    return this.persistLatest(this.nowMs(), true);
  }

  /** Another writer changed browser objects; the stored surface may be partial. */
  public invalidate(): void {
    this.persistedDigest = null;
  }

  /** The stored objects were cleared; write the next snapshot immediately. */
  public reset(): void {
    this.latest = null;
    this.persistedDigest = null;
    this.lastPersistAttemptMs = null;
  }

  private persistLatest(now: number, deferred: boolean): boolean {
    const latest = this.latest;
    if (!latest) return false;
    this.lastPersistAttemptMs = now;
    // A deferred snapshot is written later than it was observed. Stamp it with
    // the write time so its rows stay the newest ones in the table.
    const observed = latest.snapshot.observedAtMs;
    const snapshot = deferred
      ? {
          ...latest.snapshot,
          observedAtMs:
            typeof observed === 'number' && Number.isFinite(observed)
              ? Math.max(observed, now)
              : now,
        }
      : latest.snapshot;
    const ok = this.options.persist(snapshot);
    if (ok) this.persistedDigest = latest.digest;
    return ok;
  }
}
