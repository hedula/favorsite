import { describe, expect, it, vi } from 'vitest';
import {
  CONTEXT_MENUS,
  handleCommand,
  handleMenuClick,
  MENU_OPEN_STUDIO,
  MENU_SAVE_LINK,
  MENU_SAVE_PAGE,
  normalizePendingLink,
  OPEN_SIDE_PANEL_COMMAND,
  pendingLinkFrom,
  type EntryApis,
} from '@/core/entry-shortcuts';

function apis() {
  const calls: string[] = [];
  const api: EntryApis = {
    openSidePanel: vi.fn((t) => void calls.push(`open:${JSON.stringify(t)}`)),
    setPendingLink: vi.fn((l) => void calls.push(`pending:${l ? l.url : 'null'}`)),
    openStudio: vi.fn(() => void calls.push('studio')),
  };
  return { api, calls };
}

describe('context menus', () => {
  it('defines unique ids limited to web pages', () => {
    expect(new Set(CONTEXT_MENUS.map((m) => m.id)).size).toBe(CONTEXT_MENUS.length);
    expect(CONTEXT_MENUS.find((m) => m.id === MENU_SAVE_PAGE)?.documentUrlPatterns).toEqual(['http://*/*', 'https://*/*']);
    expect(CONTEXT_MENUS.find((m) => m.id === MENU_SAVE_LINK)?.targetUrlPatterns).toEqual(['http://*/*', 'https://*/*']);
  });

  it('opens the side panel first (inside the gesture), then stores the link', async () => {
    const { api, calls } = apis();
    await handleMenuClick(
      { menuItemId: MENU_SAVE_LINK, linkUrl: 'https://example.com/a', selectionText: '  Example \n page ' },
      { id: 7, windowId: 3 },
      api,
    );
    expect(calls).toEqual(['open:{"windowId":3}', 'pending:https://example.com/a']);
    expect(vi.mocked(api.setPendingLink).mock.calls[0][0]).toMatchObject({ title: 'Example page' });
  });

  it('save page clears any stale link; open studio only opens the studio', async () => {
    const { api, calls } = apis();
    await handleMenuClick({ menuItemId: MENU_SAVE_PAGE }, { id: 7 }, api);
    await handleMenuClick({ menuItemId: MENU_OPEN_STUDIO }, undefined, api);
    expect(calls).toEqual(['open:{"tabId":7}', 'pending:null', 'studio']);
  });

  it('ignores non-web links and unknown ids', async () => {
    const { api, calls } = apis();
    await handleMenuClick({ menuItemId: MENU_SAVE_LINK, linkUrl: 'javascript:alert(1)' }, { windowId: 1 }, api);
    await handleMenuClick({ menuItemId: 'other' }, { windowId: 1 }, api);
    expect(calls).toEqual([]);
  });
});

describe('keyboard command', () => {
  it('opens the side panel for the window only for our command', async () => {
    const { api, calls } = apis();
    await handleCommand('something-else', { windowId: 2 }, api);
    await handleCommand(OPEN_SIDE_PANEL_COMMAND, { id: 4, windowId: 2 }, api);
    expect(calls).toEqual(['open:{"windowId":2}']);
  });
});

describe('pending link', () => {
  it('builds from a link click and falls back to the URL as title', () => {
    expect(pendingLinkFrom({ linkUrl: 'https://x.dev/' }, 5)).toEqual({ url: 'https://x.dev/', title: 'https://x.dev/', createdAt: 5 });
    expect(pendingLinkFrom({ linkUrl: 'ftp://x' })).toBeNull();
  });

  it('expires after 10 minutes and rejects malformed values', () => {
    const now = 1_000_000_000;
    const ok = { url: 'https://x.dev/', title: 'X', createdAt: now - 60_000 };
    expect(normalizePendingLink(ok, now)).toEqual(ok);
    expect(normalizePendingLink({ ...ok, createdAt: now - 11 * 60_000 }, now)).toBeNull();
    expect(normalizePendingLink({ ...ok, url: 'chrome://settings' }, now)).toBeNull();
    expect(normalizePendingLink({ ...ok, title: '' }, now)?.title).toBe('https://x.dev/');
    expect(normalizePendingLink(null, now)).toBeNull();
  });
});
