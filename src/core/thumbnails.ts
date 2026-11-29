/**
 * Local screenshot thumbnails, keyed by exact bookmark URL.
 *
 * Kept in its own IndexedDB database so the main store schema does not change.
 * Every extension page shares the chrome-extension:// origin with the service
 * worker, so pages read thumbnails directly; only capture goes through the worker
 * (captureVisibleTab is a worker-side API).
 */

export const THUMB_WIDTH = 480;
export const THUMB_MIME = 'image/webp';
export const THUMB_QUALITY = 0.8;
export const DEFAULT_THUMB_QUOTA_BYTES = 200 * 1024 * 1024;
export const THUMBNAILS_CHANGED = 'THUMBNAILS_CHANGED';

const DB_NAME = 'favorsite_thumbnails';
const DB_VERSION = 1;
const STORE = 'thumbs';
const BY_LAST_VIEWED = 'byLastViewed';

export interface ThumbnailRecord {
  url: string;
  /** Encoded image bytes; ArrayBuffer clones reliably across IndexedDB implementations. */
  data: ArrayBuffer;
  mimeType: string;
  width: number;
  height: number;
  bytes: number;
  capturedAt: number;
  lastViewedAt: number;
}

export interface ThumbnailUsage {
  count: number;
  bytes: number;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function isCapturableUrl(url: string | undefined): url is string {
  return !!url && /^https?:\/\//i.test(url);
}

export class ThumbnailStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(
    private readonly dbName = DB_NAME,
    private readonly quotaBytes = DEFAULT_THUMB_QUOTA_BYTES,
  ) {}

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const s = db.createObjectStore(STORE, { keyPath: 'url' });
          s.createIndex(BY_LAST_VIEWED, 'lastViewedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Failed to open thumbnail database'));
    });
    return this.dbPromise;
  }

  async close(): Promise<void> {
    if (!this.dbPromise) return;
    (await this.dbPromise).close();
    this.dbPromise = null;
  }

  /** Saves a thumbnail, then evicts the least recently viewed ones beyond the quota. */
  async put(record: ThumbnailRecord): Promise<{ evicted: number }> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(record);
    await txDone(tx);
    return { evicted: await this.enforceQuota(record.url) };
  }

  async get(url: string): Promise<ThumbnailRecord | undefined> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readonly');
    const item = (await reqToPromise(tx.objectStore(STORE).get(url))) as ThumbnailRecord | undefined;
    await txDone(tx);
    return item;
  }

  async getMany(urls: readonly string[]): Promise<Map<string, ThumbnailRecord>> {
    const wanted = Array.from(new Set(urls.filter(Boolean)));
    const found = new Map<string, ThumbnailRecord>();
    if (wanted.length === 0) return found;
    const db = await this.open();
    const tx = db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const results = await Promise.all(wanted.map((url) => reqToPromise(store.get(url))));
    await txDone(tx);
    results.forEach((item, i) => {
      if (item) found.set(wanted[i], item as ThumbnailRecord);
    });
    return found;
  }

  /** Marks a thumbnail as viewed so quota eviction keeps it longer. */
  async touch(url: string, now = Date.now()): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const item = (await reqToPromise(store.get(url))) as ThumbnailRecord | undefined;
    if (item) store.put({ ...item, lastViewedAt: now });
    await txDone(tx);
  }

  async delete(url: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(url);
    await txDone(tx);
  }

  async clear(): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    await txDone(tx);
  }

  async usage(): Promise<ThumbnailUsage> {
    const db = await this.open();
    const tx = db.transaction(STORE, 'readonly');
    const usage = { count: 0, bytes: 0 };
    await new Promise<void>((resolve, reject) => {
      const req = tx.objectStore(STORE).openCursor();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return resolve();
        usage.count++;
        usage.bytes += (cursor.value as ThumbnailRecord).bytes;
        cursor.continue();
      };
    });
    await txDone(tx);
    return usage;
  }

  private async enforceQuota(keepUrl?: string): Promise<number> {
    let { bytes } = await this.usage();
    if (bytes <= this.quotaBytes) return 0;
    const db = await this.open();
    const tx = db.transaction(STORE, 'readwrite');
    let evicted = 0;
    await new Promise<void>((resolve, reject) => {
      const req = tx.objectStore(STORE).index(BY_LAST_VIEWED).openCursor();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || bytes <= this.quotaBytes) return resolve();
        const item = cursor.value as ThumbnailRecord;
        if (item.url !== keepUrl) {
          cursor.delete();
          bytes -= item.bytes;
          evicted++;
        }
        cursor.continue();
      };
    });
    await txDone(tx);
    return evicted;
  }
}

export const defaultThumbnailStore = new ThumbnailStore();

/** Scales a captured screenshot down to THUMB_WIDTH and re-encodes it as WebP. Worker/page only. */
export async function encodeThumbnail(
  source: Blob,
): Promise<Pick<ThumbnailRecord, 'data' | 'mimeType' | 'width' | 'height' | 'bytes'>> {
  const bitmap = await createImageBitmap(source);
  try {
    const width = Math.min(THUMB_WIDTH, bitmap.width);
    const height = Math.max(1, Math.round((bitmap.height * width) / bitmap.width));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('無法建立縮圖畫布。');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: THUMB_MIME, quality: THUMB_QUALITY });
    const data = await blob.arrayBuffer();
    return { data, mimeType: blob.type || THUMB_MIME, width, height, bytes: data.byteLength };
  } finally {
    bitmap.close();
  }
}

/** Stable hue (0–359) for a domain, used by the no-screenshot placeholder. */
export function domainHue(domain: string): number {
  let hash = 0;
  for (const ch of domain.toLowerCase()) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return hash % 360;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
