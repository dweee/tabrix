import { describe, expect, it } from '@jest/globals';
import { BrowserObjectRepository, MemoryTraceRepository, openMemoryDb } from './db';
import {
  BrowserWorldSnapshotCoalescer,
  type BrowserWorldSnapshot,
} from './mke-browser-world-snapshot-coalescer';
import { MkeMemoryTraceService } from './mke-memory-trace-service';

const NOW_MS = Date.UTC(2026, 11, 8, 12, 0, 0);

function world(tabs: Array<{ tabId: number; title: string; active?: boolean }>): unknown {
  return {
    status: 'fresh',
    windows: [{ windowId: 10, focused: true, state: 'normal', tabCount: tabs.length }],
    tabs: tabs.map((tab) => ({
      tabId: tab.tabId,
      windowId: 10,
      active: tab.active === true,
      status: 'complete',
      openedBy: 'user_or_page',
      canTabrixOperate: true,
      url: `https://example.test/page-${tab.tabId}`,
      title: tab.title,
    })),
  };
}

describe('BrowserWorldSnapshotCoalescer', () => {
  function setup(minPersistIntervalMs = 60_000) {
    let now = NOW_MS;
    const persisted: BrowserWorldSnapshot[] = [];
    const coalescer = new BrowserWorldSnapshotCoalescer({
      digest: (snapshot) =>
        snapshot.browserWorld === null ? null : JSON.stringify(snapshot.browserWorld),
      persist: (snapshot) => {
        persisted.push(snapshot);
        return true;
      },
      minPersistIntervalMs,
      nowMs: () => now,
    });
    return {
      coalescer,
      persisted,
      advance: (ms: number) => {
        now += ms;
      },
      now: () => now,
    };
  }

  it('writes the first snapshot and skips identical heartbeats', () => {
    const { coalescer, persisted, advance } = setup();
    expect(coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS })).toBe('persisted');
    for (let i = 0; i < 100; i += 1) {
      advance(5_000);
      expect(coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS + i })).toBe('unchanged');
    }
    expect(persisted).toHaveLength(1);
    expect(coalescer.flush()).toBe(false);
  });

  it('defers a changed snapshot until the interval has passed', () => {
    const { coalescer, persisted, advance } = setup();
    coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS });
    advance(5_000);
    expect(coalescer.record({ browserWorld: 'b', observedAtMs: NOW_MS + 5_000 })).toBe('deferred');
    advance(5_000);
    expect(coalescer.record({ browserWorld: 'c', observedAtMs: NOW_MS + 10_000 })).toBe('deferred');
    expect(persisted).toHaveLength(1);
    advance(50_000);
    expect(coalescer.record({ browserWorld: 'c', observedAtMs: NOW_MS + 60_000 })).toBe(
      'persisted',
    );
    expect(persisted.map((snapshot) => snapshot.browserWorld)).toEqual(['a', 'c']);
  });

  it('flushes the newest deferred snapshot with the write time', () => {
    const { coalescer, persisted, advance, now } = setup();
    coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS });
    advance(5_000);
    coalescer.record({ browserWorld: 'b', observedAtMs: NOW_MS + 5_000 });
    advance(2_000);
    expect(coalescer.flush()).toBe(true);
    expect(persisted[1]).toMatchObject({ browserWorld: 'b', observedAtMs: now() });
    expect(coalescer.flush()).toBe(false);
  });

  it('drops a deferred change that reverted before it was written', () => {
    const { coalescer, persisted, advance } = setup();
    coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS });
    advance(5_000);
    coalescer.record({ browserWorld: 'b', observedAtMs: NOW_MS + 5_000 });
    advance(5_000);
    expect(coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS + 10_000 })).toBe(
      'unchanged',
    );
    expect(coalescer.flush()).toBe(false);
    expect(persisted).toHaveLength(1);
  });

  it('rewrites an unchanged snapshot after another writer invalidated it', () => {
    const { coalescer, persisted, advance } = setup();
    coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS });
    coalescer.invalidate();
    expect(coalescer.flush()).toBe(true);
    coalescer.invalidate();
    advance(60_000);
    expect(coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS + 60_000 })).toBe(
      'persisted',
    );
    expect(persisted).toHaveLength(3);
  });

  it('writes immediately after a reset and ignores empty payloads', () => {
    const { coalescer, persisted, advance } = setup();
    coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS });
    coalescer.reset();
    advance(1_000);
    expect(coalescer.record({ browserWorld: 'a', observedAtMs: NOW_MS + 1_000 })).toBe('persisted');
    expect(coalescer.record({ browserWorld: null })).toBe('ignored');
    expect(persisted).toHaveLength(2);
  });

  it('retries a failed write only after the interval', () => {
    let now = NOW_MS;
    let ok = false;
    let attempts = 0;
    const coalescer = new BrowserWorldSnapshotCoalescer({
      digest: (snapshot) => String(snapshot.browserWorld),
      persist: () => {
        attempts += 1;
        return ok;
      },
      nowMs: () => now,
    });
    expect(coalescer.record({ browserWorld: 'a' })).toBe('failed');
    now += 5_000;
    expect(coalescer.record({ browserWorld: 'a' })).toBe('deferred');
    ok = true;
    now += 60_000;
    expect(coalescer.record({ browserWorld: 'a' })).toBe('persisted');
    expect(attempts).toBe(2);
  });
});

describe('MkeMemoryTraceService BrowserWorld heartbeat writes', () => {
  function setup() {
    let now = NOW_MS;
    const { db } = openMemoryDb({ dbPath: ':memory:' });
    const browserObjectRepo = new BrowserObjectRepository(db);
    const traceService = new MkeMemoryTraceService(
      new MemoryTraceRepository(db),
      browserObjectRepo,
      { nowMs: () => now },
    );
    const record = (browserWorld: unknown) =>
      traceService.recordBrowserWorldSnapshot({
        browserWorld,
        observedAtMs: now,
        browserContextKey: 'heartbeat-conn',
      });
    return {
      db,
      browserObjectRepo,
      traceService,
      record,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it('does not rewrite the Object Library for identical heartbeats', () => {
    const { db, browserObjectRepo, traceService, record, advance } = setup();
    try {
      const tabs = [
        { tabId: 1, title: 'One', active: true },
        { tabId: 2, title: 'Two' },
      ];
      expect(record(world(tabs))).toBe('persisted');
      const changesAfterFirst = db.prepare('SELECT total_changes() AS n').get() as { n: number };
      for (let i = 0; i < 50; i += 1) {
        advance(5_000);
        expect(record(world(tabs))).toBe('unchanged');
      }
      const changesAfterIdle = db.prepare('SELECT total_changes() AS n').get() as { n: number };
      expect(changesAfterIdle.n).toBe(changesAfterFirst.n);

      const surface = browserObjectRepo.listCurrentBrowserSurface({ limit: 10, offset: 0 });
      expect(surface.map((object) => object.tabId).sort()).toEqual([1, 2]);
      expect(surface.every((object) => object.observationCount === 1)).toBe(true);
    } finally {
      traceService.discardPendingAsyncWrites();
      db.close();
    }
  });

  it('keeps the whole surface current when a deferred change is flushed', () => {
    const { db, browserObjectRepo, traceService, record, advance } = setup();
    try {
      record(
        world([
          { tabId: 1, title: 'One', active: true },
          { tabId: 2, title: 'Two' },
        ]),
      );
      advance(5_000);
      const changed = world([
        { tabId: 1, title: 'One' },
        { tabId: 2, title: 'Two' },
        { tabId: 3, title: 'Three', active: true },
      ]);
      expect(record(changed)).toBe('deferred');
      expect(browserObjectRepo.countCurrentBrowserSurface()).toBe(2);

      expect(traceService.flushBrowserWorldSnapshot()).toBe(true);
      const surface = browserObjectRepo.listCurrentBrowserSurface({ limit: 10, offset: 0 });
      expect(surface.map((object) => object.tabId).sort()).toEqual([1, 2, 3]);
      expect(surface.find((object) => object.tabId === 3)?.isActive).toBe(true);
      expect(traceService.flushBrowserWorldSnapshot()).toBe(false);

      advance(60_000);
      expect(record(world([{ tabId: 3, title: 'Three', active: true }]))).toBe('persisted');
      expect(
        browserObjectRepo
          .listCurrentBrowserSurface({ limit: 10, offset: 0 })
          .map((object) => object.tabId),
      ).toEqual([3]);
    } finally {
      traceService.discardPendingAsyncWrites();
      db.close();
    }
  });
});
