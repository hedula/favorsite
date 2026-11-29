import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendStudioMessage, type StudioMessage } from '@/core/protocol';
import { MockChromeBookmarks } from './mock-bookmarks';

async function setupWorker() {
  const bookmarks = new MockChromeBookmarks();
  const origin = 'chrome-extension://test-extension/';
  type Listener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
  let receive: Listener | undefined;
  const event = { addListener: () => {} };
  vi.stubGlobal('chrome', {
    bookmarks: Object.assign(bookmarks, {
      onCreated: event,
      onChanged: event,
      onMoved: event,
      onRemoved: event,
      onChildrenReordered: event,
    }),
    action: { onClicked: event, setPopup: async () => {} },
    sidePanel: { setPanelBehavior: async () => {} },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: event },
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => origin + path,
      onInstalled: event,
      onStartup: event,
      onMessage: { addListener: (listener: Listener) => { receive = listener; } },
      sendMessage: (message: StudioMessage | { type: 'BOOKMARKS_CHANGED' }) =>
        new Promise((resolve) => {
          if (message.type === 'BOOKMARKS_CHANGED') return resolve(undefined);
          if (!receive) throw new Error('Background message listener is missing');
          receive(message, { id: 'test-extension', url: origin + 'studio.html' }, resolve);
        }),
    },
  });
  vi.stubGlobal('defineBackground', (main: () => void) => ({ main }));
  const { default: background } = await import('@/entrypoints/background');
  await background.main();
  const parentOf = async (id: string) => (await bookmarks.get(id))[0].parentId;
  return { bookmarks, parentOf };
}

describe('MOVE_NODES (tree drag and batch move)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('indexedDB', new IDBFactory());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('moves a folder with a bookmark as one job, skips the folder\'s own contents, and undoes it', async () => {
    const { bookmarks, parentOf } = await setupWorker();
    const work = await bookmarks.create({ parentId: '1', title: 'Work' });
    const inner = await bookmarks.create({ parentId: work.id, title: 'Inner', url: 'https://inner.example/' });
    const loose = await bookmarks.create({ parentId: '1', title: 'Loose', url: 'https://loose.example/' });
    const archive = await bookmarks.create({ parentId: '2', title: 'Archive' });

    const result = await sendStudioMessage({
      type: 'MOVE_NODES',
      payload: { nodeIds: [work.id, inner.id, loose.id], toParentId: archive.id },
    });
    expect(result.moved).toBe(2);
    expect(result.job?.status).toBe('completed');
    expect(await parentOf(work.id)).toBe(archive.id);
    expect(await parentOf(inner.id)).toBe(work.id);
    expect(await parentOf(loose.id)).toBe(archive.id);

    const restored = await sendStudioMessage({ type: 'RESTORE_JOB', payload: { jobId: result.job!.jobId } });
    expect(restored.conflicts).toEqual([]);
    expect(await parentOf(work.id)).toBe('1');
    expect(await parentOf(loose.id)).toBe('1');
  });

  it('refuses to put a folder inside itself and reports what it skipped', async () => {
    const { bookmarks, parentOf } = await setupWorker();
    const outer = await bookmarks.create({ parentId: '1', title: 'Outer' });
    const child = await bookmarks.create({ parentId: outer.id, title: 'Child' });
    const result = await sendStudioMessage({ type: 'MOVE_NODES', payload: { nodeIds: [outer.id], toParentId: child.id } });
    expect(result).toMatchObject({ job: null, moved: 0, skipped: [{ nodeId: outer.id, reason: 'into_itself' }] });
    expect(await parentOf(outer.id)).toBe('1');
    await expect(
      sendStudioMessage({ type: 'MOVE_NODES', payload: { nodeIds: [outer.id], toParentId: 'missing' } }),
    ).rejects.toThrow('目的資料夾');
  });
});
