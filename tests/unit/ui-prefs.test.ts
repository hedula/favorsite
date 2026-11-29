import { describe, expect, it } from 'vitest';
import { applyActionTarget, applyUiPrefs, DEFAULT_UI_PREFS, normalizeUiPrefs, POPUP_PATH } from '@/core/ui-prefs';

describe('ui prefs', () => {
  it('falls back to defaults for missing or unknown values', () => {
    expect(normalizeUiPrefs(undefined)).toEqual(DEFAULT_UI_PREFS);
    expect(
      normalizeUiPrefs({ theme: 'neon', density: 'compact', actionTarget: 'tab', bookmarkView: 'grid', captureOnBookmark: 'yes' }),
    ).toEqual({
      theme: 'system',
      density: 'compact',
      actionTarget: 'popup',
      bookmarkView: 'grid',
      captureOnBookmark: true,
      webMcpEnabled: false,
    });
    expect(normalizeUiPrefs({ captureOnBookmark: false }).captureOnBookmark).toBe(false);
    expect(normalizeUiPrefs({ webMcpEnabled: 'yes' }).webMcpEnabled).toBe(false);
    expect(normalizeUiPrefs({ webMcpEnabled: true }).webMcpEnabled).toBe(true);
  });

  it('removes data-theme for system so the media query decides', () => {
    const attrs = new Map<string, string>();
    const root = {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
    } as unknown as HTMLElement;
    applyUiPrefs({ theme: 'dark', density: 'compact' }, root);
    expect(attrs.get('data-theme')).toBe('dark');
    expect(attrs.get('data-density')).toBe('compact');
    applyUiPrefs({ theme: 'system', density: 'comfortable' }, root);
    expect(attrs.has('data-theme')).toBe(false);
  });

  it.each([
    ['popup', POPUP_PATH, false],
    ['sidepanel', '', true],
    ['studio', '', false],
  ] as const)('routes the toolbar icon to %s', async (target, popup, panel) => {
    const calls: unknown[] = [];
    await applyActionTarget(target, {
      setPopup: async (d) => void calls.push(d),
      setPanelBehavior: async (b) => void calls.push(b),
    });
    expect(calls).toEqual([{ popup }, { openPanelOnActionClick: panel }]);
  });
});
