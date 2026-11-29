import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { domainHue, isCapturableUrl, ThumbnailStore, type ThumbnailRecord } from '@/core/thumbnails';
import { validateStudioMessage } from '@/core/protocol';

function record(url: string, bytes: number, lastViewedAt: number): ThumbnailRecord {
  return {
    url,
    data: new Uint8Array(bytes).buffer,
    mimeType: 'image/webp',
    width: 480,
    height: 300,
    bytes,
    capturedAt: lastViewedAt,
    lastViewedAt,
  };
}

describe('thumbnail store', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
  });

  it('stores, reads back and reports usage', async () => {
    const store = new ThumbnailStore('t1', 10_000);
    await store.put(record('https://a.test/', 100, 1));
    await store.put(record('https://b.test/', 200, 2));
    const found = await store.getMany(['https://a.test/', 'https://missing.test/', 'https://a.test/']);
    expect([...found.keys()]).toEqual(['https://a.test/']);
    expect(new Uint8Array(found.get('https://a.test/')!.data).byteLength).toBe(100);
    expect(await store.usage()).toEqual({ count: 2, bytes: 300 });
    await store.clear();
    expect(await store.usage()).toEqual({ count: 0, bytes: 0 });
  });

  it('evicts the least recently viewed thumbnails beyond the quota, never the new one', async () => {
    const store = new ThumbnailStore('t2', 250);
    await store.put(record('https://old.test/', 100, 1));
    await store.put(record('https://mid.test/', 100, 2));
    await store.touch('https://old.test/', 10);
    const { evicted } = await store.put(record('https://new.test/', 100, 3));
    expect(evicted).toBe(1);
    const left = await store.getMany(['https://old.test/', 'https://mid.test/', 'https://new.test/']);
    expect([...left.keys()].sort()).toEqual(['https://new.test/', 'https://old.test/']);
  });

  it('keeps a single oversized capture rather than deleting it immediately', async () => {
    const store = new ThumbnailStore('t3', 50);
    await store.put(record('https://a.test/', 40, 1));
    await store.put(record('https://big.test/', 80, 2));
    expect([...(await store.getMany(['https://a.test/', 'https://big.test/'])).keys()]).toEqual(['https://big.test/']);
  });
});

describe('thumbnail helpers', () => {
  it('only captures http(s) pages', () => {
    expect(isCapturableUrl('https://example.com/a')).toBe(true);
    expect(isCapturableUrl('chrome://settings')).toBe(false);
    expect(isCapturableUrl(undefined)).toBe(false);
  });

  it('derives a stable hue per domain', () => {
    expect(domainHue('Example.com')).toBe(domainHue('example.com'));
    expect(domainHue('example.com')).toBeGreaterThanOrEqual(0);
    expect(domainHue('example.com')).toBeLessThan(360);
  });

  it('validates the capture message payload', () => {
    expect(validateStudioMessage({ type: 'CAPTURE_THUMBNAIL', payload: { tabId: 3 } })).toBeNull();
    expect(validateStudioMessage({ type: 'CAPTURE_THUMBNAIL', payload: { tabId: '3' } })).not.toBeNull();
    expect(validateStudioMessage({ type: 'CAPTURE_THUMBNAIL' })).not.toBeNull();
  });
});
