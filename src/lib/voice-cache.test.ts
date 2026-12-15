import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  type CachedVoiceChunk,
  computeVoiceCacheKey,
  getL1CacheEntry,
  setL1CacheEntry,
  sha256Hex,
  VoiceAudioCache,
} from "./voice-cache";

function makeChunk(bytes: number[], emotion: CachedVoiceChunk["emotion"] = "happy"): CachedVoiceChunk {
  return {
    buffer: new Uint8Array(bytes).buffer,
    contentType: "audio/wav",
    emotion,
  };
}

/**
 * Minimal in-memory IDBFactory mock implementing the subset of IndexedDB APIs
 * used by VoiceAudioCache (open, onupgradeneeded, objectStore, index, cursor).
 */
function createFakeIndexedDb(): {
  factory: IDBFactory;
  stores: Map<string, Map<string, Record<string, unknown>>>;
} {
  const stores = new Map<string, Map<string, Record<string, unknown>>>();

  const factory = {
    open(name: string) {
      const openReq: Partial<IDBOpenDBRequest> & {
        onsuccess: ((ev: Event) => unknown) | null;
        onerror: ((ev: Event) => unknown) | null;
        onupgradeneeded: ((ev: IDBVersionChangeEvent) => unknown) | null;
        onblocked: ((ev: Event) => unknown) | null;
      } = {
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };

      let storeMap = stores.get(name);
      const needsUpgrade = !storeMap;
      if (!storeMap) {
        storeMap = new Map();
        stores.set(name, storeMap);
      }

      const indexNames = new Set<string>();
      const storeNames = new Set<string>();
      if (!needsUpgrade) {
        storeNames.add("voice-entries");
        indexNames.add("lastAccessedAt");
      }

      const db = {
        objectStoreNames: {
          contains: (storeName: string) => storeNames.has(storeName),
        },
        createObjectStore: (storeName: string) => {
          storeNames.add(storeName);
          return {
            createIndex: (indexName: string) => {
              indexNames.add(indexName);
            },
          };
        },
        close: () => {},
        transaction: (storeName: string) => {
          let pendingOps = 0;
          let txCompleted = false;
          const tx: Partial<IDBTransaction> & {
            oncomplete: ((ev: Event) => unknown) | null;
            onerror: ((ev: Event) => unknown) | null;
            onabort: ((ev: Event) => unknown) | null;
          } = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: (() => storeApi) as unknown as IDBTransaction["objectStore"],
          };

          const finishOp = () => {
            pendingOps -= 1;
            if (pendingOps === 0 && !txCompleted) {
              queueMicrotask(() => {
                if (pendingOps === 0 && !txCompleted) {
                  txCompleted = true;
                  tx.oncomplete?.({} as Event);
                }
              });
            }
          };

          const wrapReq = <T,>(fn: () => T): IDBRequest<T> => {
            pendingOps += 1;
            const req: Partial<IDBRequest<T>> & {
              onsuccess: ((ev: Event) => unknown) | null;
              onerror: ((ev: Event) => unknown) | null;
            } = {
              onsuccess: null,
              onerror: null,
            };
            queueMicrotask(() => {
              try {
                (req as { result: T }).result = fn();
                req.onsuccess?.({} as Event);
                finishOp();
              } catch (err) {
                (req as { error: DOMException }).error = err as DOMException;
                req.onerror?.({} as Event);
                tx.onerror?.({} as Event);
              }
            });
            return req as IDBRequest<T>;
          };

          const currentStore = stores.get(name) ?? new Map();
          void storeName;

          const storeApi = {
            indexNames: {
              contains: (idxName: string) => indexNames.has(idxName),
            },
            createIndex: (idxName: string) => {
              indexNames.add(idxName);
            },
            get: (key: string) => wrapReq(() => currentStore.get(key)),
            put: (value: Record<string, unknown>) =>
              wrapReq(() => {
                currentStore.set(String(value.key), value);
                return value.key;
              }),
            delete: (key: string) =>
              wrapReq(() => {
                currentStore.delete(key);
                return undefined;
              }),
            clear: () =>
              wrapReq(() => {
                currentStore.clear();
                return undefined;
              }),
            count: () => wrapReq(() => currentStore.size),
            index: (idxName: string) => ({
              openCursor: (_range?: unknown, direction: IDBCursorDirection = "next") => {
                pendingOps += 1;
                const entries = [...currentStore.values()].sort((a, b) =>
                  direction === "prev"
                    ? Number(b[idxName] ?? 0) - Number(a[idxName] ?? 0)
                    : Number(a[idxName] ?? 0) - Number(b[idxName] ?? 0)
                );
                let cursorIndex = 0;
                const cursorReq: Partial<IDBRequest<IDBCursorWithValue | null>> & {
                  onsuccess: ((ev: Event) => unknown) | null;
                  onerror: ((ev: Event) => unknown) | null;
                } = {
                  onsuccess: null,
                  onerror: null,
                };

                const emitNext = () => {
                  queueMicrotask(() => {
                    if (cursorIndex >= entries.length) {
                      (cursorReq as { result: null }).result = null;
                      cursorReq.onsuccess?.({} as Event);
                      finishOp();
                      return;
                    }
                    const record = entries[cursorIndex];
                    let continued = false;
                    const cursor = {
                      primaryKey: record.key,
                      value: record,
                      delete: () =>
                        wrapReq(() => {
                          currentStore.delete(String(record.key));
                          return undefined;
                        }),
                      continue: () => {
                        continued = true;
                        cursorIndex += 1;
                        emitNext();
                      },
                    };
                    (cursorReq as { result: unknown }).result = cursor;
                    cursorReq.onsuccess?.({} as Event);
                    if (!continued) {
                      finishOp();
                    }
                  });
                };
                emitNext();
                return cursorReq as IDBRequest<IDBCursorWithValue | null>;
              },
            }),
          };

          return tx as unknown as IDBTransaction;
        },
      };

      queueMicrotask(() => {
        (openReq as { result: unknown }).result = db;
        if (needsUpgrade) {
          openReq.onupgradeneeded?.({} as IDBVersionChangeEvent);
        }
        openReq.onsuccess?.({} as Event);
      });

      return openReq as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return { factory, stores };
}

test("sha256Hex matches Node crypto sha256 across ASCII, Japanese UTF-8, and multi-block strings", () => {
  const samples = [
    "",
    "hello world",
    "ちょっと待って〜 大丈夫だよ! Ehh?!",
    "a".repeat(2500),
  ];
  for (const sample of samples) {
    const expected = createHash("sha256").update(sample, "utf8").digest("hex");
    assert.equal(sha256Hex(sample), expected);
  }
});

test("computeVoiceCacheKey is deterministic and distinguishes text, voice, and expressive flags", () => {
  const base = computeVoiceCacheKey("Yosh! Ready to go~", undefined, true);
  assert.equal(base, computeVoiceCacheKey("Yosh! Ready to go~", undefined, true));
  assert.equal(base, computeVoiceCacheKey("Yosh! Ready to go~", "", true));
  assert.equal(base, computeVoiceCacheKey("Yosh! Ready to go~", "   ", true));
  assert.equal(base, computeVoiceCacheKey("Yosh! Ready to go~", "default", true));

  const nonExpressive = computeVoiceCacheKey("Yosh! Ready to go~", undefined, false);
  assert.equal(
    nonExpressive,
    computeVoiceCacheKey("Yosh! Ready to go~", undefined, undefined)
  );
  assert.notEqual(base, nonExpressive);

  const customVoice = computeVoiceCacheKey("Yosh! Ready to go~", "Leda", true);
  assert.notEqual(base, customVoice);

  // Boundary collision resistance
  assert.notEqual(
    computeVoiceCacheKey("a|b", "c", true),
    computeVoiceCacheKey("a", "b|c", true)
  );
});

test("L1 map helpers maintain LRU order and update existing keys without extra eviction", () => {
  const map = new Map<string, number>();
  setL1CacheEntry(map, "a", 1, 2);
  setL1CacheEntry(map, "b", 2, 2);
  // Touch "a" so "b" becomes least recently used
  assert.equal(getL1CacheEntry(map, "a"), 1);
  // Updating "a" at capacity should not evict "b"
  setL1CacheEntry(map, "a", 10, 2);
  assert.deepEqual([...map.entries()], [
    ["b", 2],
    ["a", 10],
  ]);
  // Adding "c" evicts "b"
  setL1CacheEntry(map, "c", 3, 2);
  assert.deepEqual([...map.entries()], [
    ["a", 10],
    ["c", 3],
  ]);
});

test("VoiceAudioCache degrades cleanly to no-op when indexedDB is unavailable or throws", async () => {
  const ssrCache = new VoiceAudioCache({ idbFactory: null });
  const key = computeVoiceCacheKey("Hello Kaori", undefined, true);

  await ssrCache.set(key, [makeChunk([1, 2, 3])], { messageId: "m1" });
  assert.equal(await ssrCache.get(key), null);
  await ssrCache.touch(key);
  await ssrCache.delete(key);
  await ssrCache.clear();

  const throwingFactory = {
    open() {
      throw new Error("SecurityError: indexedDB disabled in private mode");
    },
  } as unknown as IDBFactory;
  const privateCache = new VoiceAudioCache({ idbFactory: throwingFactory });
  await privateCache.set(key, [makeChunk([4, 5, 6])]);
  assert.equal(await privateCache.get(key), null);
});

test("VoiceAudioCache persists across instances (page reload) and evicts LRU entries at maxEntries=25", async () => {
  const { factory } = createFakeIndexedDb();
  const session1 = new VoiceAudioCache({ idbFactory: factory, maxEntries: 25 });

  const keys: string[] = [];
  for (let i = 0; i < 25; i++) {
    const k = computeVoiceCacheKey(`message-${i}`, "Leda", true);
    keys.push(k);
    await session1.set(k, [makeChunk([i, i + 1], i % 2 === 0 ? "happy" : "shy")], {
      messageId: `msg-${i}`,
    });
  }

  // Simulate page reload with a fresh VoiceAudioCache instance reading the same IndexedDB
  const session2 = new VoiceAudioCache({ idbFactory: factory, maxEntries: 25 });

  // Access entry 0 so it becomes MRU, making entry 1 the oldest untouched LRU
  const hit0 = await session2.get(keys[0]);
  assert.ok(hit0);
  assert.equal(hit0.messageId, "msg-0");
  assert.deepEqual([...new Uint8Array(hit0.chunks[0].buffer)], [0, 1]);
  assert.equal(hit0.chunks[0].emotion, "happy");

  // Insert entry 25 (26th entry) -> should evict keys[1], keeping keys[0] and keys[25]
  const key25 = computeVoiceCacheKey("message-25", "Leda", true);
  await session2.set(key25, [makeChunk([25, 26], "excited")], { messageId: "msg-25" });

  assert.equal(await session2.get(keys[1]), null, "Least recently used entry should be evicted");
  assert.ok(await session2.get(keys[0]), "Recently read entry 0 should survive eviction");
  assert.ok(await session2.get(key25), "Newly inserted entry 25 should be present");

  await session2.delete(key25);
  assert.equal(await session2.get(key25), null);
  await session2.clear();
  assert.equal(await session2.get(keys[0]), null);
});

test("VoiceAudioCache LRU eviction remains deterministic across instances when Date.now() does not advance", async () => {
  const originalNow = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
    const { factory } = createFakeIndexedDb();
    const session1 = new VoiceAudioCache({ idbFactory: factory, maxEntries: 25 });
    const keys: string[] = [];
    for (let i = 0; i < 25; i++) {
      const k = computeVoiceCacheKey(`frozen-clock-${i}`, "Leda", true);
      keys.push(k);
      await session1.set(k, [makeChunk([i])], { messageId: `frozen-${i}` });
    }

    const session2 = new VoiceAudioCache({ idbFactory: factory, maxEntries: 25 });
    const hit0 = await session2.get(keys[0]);
    assert.ok(hit0);

    const key25 = computeVoiceCacheKey("frozen-clock-25", "Leda", true);
    await session2.set(key25, [makeChunk([25])], { messageId: "frozen-25" });

    assert.equal(await session2.get(keys[1]), null, "keys[1] should be evicted deterministically even on frozen clock");
    assert.ok(await session2.get(keys[0]), "Recently accessed keys[0] must survive eviction on frozen clock");
    assert.ok(await session2.get(key25), "Newly inserted key25 must remain cached");
  } finally {
    Date.now = originalNow;
  }
});
