import type { Emotion } from "@/animation/ExpressionController";

export type CachedVoiceChunk = {
  buffer: ArrayBuffer;
  contentType: string;
  emotion: Emotion;
};

export type VoiceCacheEntry = {
  key: string;
  messageId?: string;
  chunks: CachedVoiceChunk[];
};

type StoredVoiceCacheRecord = {
  key: string;
  messageId?: string;
  chunks: CachedVoiceChunk[];
  byteSize: number;
  createdAt: number;
  lastAccessedAt: number;
};

export const DEFAULT_VOICE_CACHE_DB = "kaori-voice-cache";
export const DEFAULT_VOICE_CACHE_STORE = "voice-entries";
export const DEFAULT_VOICE_CACHE_MAX_ENTRIES = 25;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * Synchronous pure-JS SHA-256 hex digest that works identically in SSR, plain HTTP
 * browser origins (where crypto.subtle may be unavailable), and Node tests.
 */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLength - 8, highBits, false);
  view.setUint32(paddedLength - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((part) => part.toString(16).padStart(8, "0"))
    .join("");
}

export function normalizeVoiceCacheVoice(voice?: string): string {
  const trimmed = typeof voice === "string" ? voice.trim() : "";
  return trimmed || "default";
}

export function computeVoiceCacheKey(
  text: string,
  voice?: string,
  expressive?: boolean
): string {
  const payload = JSON.stringify([
    text,
    normalizeVoiceCacheVoice(voice),
    Boolean(expressive),
  ]);
  return `kaori-tts-v1:${sha256Hex(payload)}`;
}

export function getL1CacheEntry<T>(cache: Map<string, T>, key: string): T | undefined {
  const entry = cache.get(key);
  if (entry === undefined) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

export function setL1CacheEntry<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  maxEntries = 10
): void {
  if (maxEntries <= 0) return;
  if (cache.has(key)) {
    cache.delete(key);
  }
  while (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function resolveIndexedDb(explicit?: IDBFactory | null): IDBFactory | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof globalThis !== "undefined" && "indexedDB" in globalThis && globalThis.indexedDB) {
      return globalThis.indexedDB;
    }
  } catch {
    // Accessing indexedDB can throw SecurityError in restricted/private contexts
  }
  return null;
}

function isValidCachedChunks(value: unknown): value is CachedVoiceChunk[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      "buffer" in item &&
      item.buffer !== null &&
      typeof item.buffer === "object" &&
      "byteLength" in item.buffer &&
      typeof (item.buffer as ArrayBuffer).byteLength === "number" &&
      (item.buffer as ArrayBuffer).byteLength > 0 &&
      typeof (item as CachedVoiceChunk).contentType === "string" &&
      typeof (item as CachedVoiceChunk).emotion === "string"
  );
}

export type VoiceCacheOptions = {
  dbName?: string;
  storeName?: string;
  maxEntries?: number;
  idbFactory?: IDBFactory | null;
};

let globalLastTimestamp = 0;

export class VoiceAudioCache {
  private readonly dbName: string;
  private readonly storeName: string;
  private readonly maxEntries: number;
  private readonly explicitIdbFactory?: IDBFactory | null;
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private lastTimestamp = 0;

  constructor(options: VoiceCacheOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_VOICE_CACHE_DB;
    this.storeName = options.storeName ?? DEFAULT_VOICE_CACHE_STORE;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_VOICE_CACHE_MAX_ENTRIES);
    this.explicitIdbFactory = options.idbFactory;
  }

  private nextTimestamp(minFloor = 0): number {
    const now = Date.now();
    const base = Math.max(globalLastTimestamp, this.lastTimestamp, minFloor);
    const next = now > base ? now : base + 1;
    this.lastTimestamp = next;
    globalLastTimestamp = next;
    return next;
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;

    const factory = resolveIndexedDb(this.explicitIdbFactory);
    if (!factory) {
      return Promise.resolve(null);
    }

    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const request = factory.open(this.dbName, 1);

        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(this.storeName)) {
            const store = db.createObjectStore(this.storeName, { keyPath: "key" });
            store.createIndex("lastAccessedAt", "lastAccessedAt", { unique: false });
          } else if (request.transaction) {
            const store = request.transaction.objectStore(this.storeName);
            if (!store.indexNames.contains("lastAccessedAt")) {
              store.createIndex("lastAccessedAt", "lastAccessedAt", { unique: false });
            }
          }
        };

        request.onsuccess = () => {
          const db = request.result;
          db.onclose = () => {
            this.dbPromise = null;
          };
          db.onversionchange = () => {
            db.close();
            this.dbPromise = null;
          };
          resolve(db);
        };

        request.onerror = () => {
          this.dbPromise = null;
          resolve(null);
        };

        request.onblocked = () => {
          this.dbPromise = null;
          resolve(null);
        };
      } catch {
        this.dbPromise = null;
        resolve(null);
      }
    });

    return this.dbPromise;
  }

  async get(key: string): Promise<VoiceCacheEntry | null> {
    try {
      const db = await this.openDb();
      if (!db) return null;

      return await new Promise<VoiceCacheEntry | null>((resolve) => {
        try {
          const tx = db.transaction(this.storeName, "readwrite");
          const store = tx.objectStore(this.storeName);
          let resultEntry: VoiceCacheEntry | null = null;

          const req = store.get(key);
          req.onsuccess = () => {
            const record = req.result as StoredVoiceCacheRecord | undefined;
            if (!record) return;
            if (!isValidCachedChunks(record.chunks)) {
              store.delete(key);
              return;
            }

            resultEntry = {
              key: record.key,
              messageId: record.messageId,
              chunks: record.chunks.map((chunk) => ({
                buffer: chunk.buffer.slice(0),
                contentType: chunk.contentType,
                emotion: chunk.emotion,
              })),
            };

            store.put({
              ...record,
              lastAccessedAt: this.nextTimestamp(
                typeof record.lastAccessedAt === "number" ? record.lastAccessedAt : 0
              ),
            });
          };

          tx.oncomplete = () => resolve(resultEntry);
          tx.onerror = () => resolve(resultEntry);
          tx.onabort = () => resolve(resultEntry);
        } catch {
          resolve(null);
        }
      });
    } catch {
      return null;
    }
  }

  async set(
    key: string,
    chunks: CachedVoiceChunk[],
    meta?: { messageId?: string }
  ): Promise<void> {
    if (!isValidCachedChunks(chunks)) return;

    try {
      const db = await this.openDb();
      if (!db) return;

      const now = this.nextTimestamp();
      const copiedChunks = chunks.map((chunk) => ({
        buffer: chunk.buffer.slice(0),
        contentType: chunk.contentType,
        emotion: chunk.emotion,
      }));
      const byteSize = copiedChunks.reduce((sum, c) => sum + c.buffer.byteLength, 0);

      const record: StoredVoiceCacheRecord = {
        key,
        messageId: meta?.messageId,
        chunks: copiedChunks,
        byteSize,
        createdAt: now,
        lastAccessedAt: now,
      };

      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(this.storeName, "readwrite");
          const store = tx.objectStore(this.storeName);
          const putReq = store.put(record);

          putReq.onsuccess = () => {
            const countReq = store.count();
            countReq.onsuccess = () => {
              const count = countReq.result;
              if (count <= this.maxEntries) return;

              let remaining = count - this.maxEntries;
              const cursorReq = store.index("lastAccessedAt").openCursor(null, "next");
              cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor || remaining <= 0) return;

                if (cursor.primaryKey !== key) {
                  cursor.delete();
                  remaining -= 1;
                }
                if (remaining > 0) {
                  cursor.continue();
                }
              };
            };
          };

          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } catch {
      // Gracefully degrade when storage is blocked or quota is exceeded
    }
  }

  async touch(key: string): Promise<void> {
    try {
      const db = await this.openDb();
      if (!db) return;

      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(this.storeName, "readwrite");
          const store = tx.objectStore(this.storeName);
          const req = store.get(key);
          req.onsuccess = () => {
            const record = req.result as StoredVoiceCacheRecord | undefined;
            if (!record) return;
            store.put({
              ...record,
              lastAccessedAt: this.nextTimestamp(
                typeof record.lastAccessedAt === "number" ? record.lastAccessedAt : 0
              ),
            });
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } catch {
      // Ignore touch errors
    }
  }

  async delete(key: string): Promise<void> {
    try {
      const db = await this.openDb();
      if (!db) return;

      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(this.storeName, "readwrite");
          tx.objectStore(this.storeName).delete(key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } catch {
      // Ignore delete errors
    }
  }

  async clear(): Promise<void> {
    try {
      const db = await this.openDb();
      if (!db) return;

      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(this.storeName, "readwrite");
          tx.objectStore(this.storeName).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } catch {
      // Ignore clear errors
    }
  }
}

export const defaultVoiceCache = new VoiceAudioCache();

export function getCachedVoiceEntry(key: string): Promise<VoiceCacheEntry | null> {
  return defaultVoiceCache.get(key);
}

export function setCachedVoiceEntry(
  key: string,
  chunks: CachedVoiceChunk[],
  meta?: { messageId?: string }
): Promise<void> {
  return defaultVoiceCache.set(key, chunks, meta);
}

export function touchCachedVoiceEntry(key: string): Promise<void> {
  return defaultVoiceCache.touch(key);
}

export function deleteCachedVoiceEntry(key: string): Promise<void> {
  return defaultVoiceCache.delete(key);
}

export function clearVoiceCache(): Promise<void> {
  return defaultVoiceCache.clear();
}
