/**
 * Per-device interface preferences (appearance, density, toolbar action target).
 *
 * Stored in chrome.storage.local (not synced) so the background service worker
 * can read the action target at startup, and mirrored to localStorage so every
 * extension page can apply the theme synchronously before first paint.
 */

export type ThemePreference = 'system' | 'light' | 'dark';
export type DensityPreference = 'comfortable' | 'compact';
export type ActionTarget = 'popup' | 'sidepanel' | 'studio';
export type BookmarkView = 'list' | 'grid';

export interface UiPrefs {
  theme: ThemePreference;
  density: DensityPreference;
  actionTarget: ActionTarget;
  bookmarkView: BookmarkView;
  /** Take a screenshot of the visible tab when it is bookmarked (needs activeTab or host access). */
  captureOnBookmark: boolean;
  /** Experimental: expose read-only bookmark search to browser agents via WebMCP on the studio page. */
  webMcpEnabled: boolean;
}

export const UI_PREFS_KEY = 'favorsite.uiPrefs';
export const POPUP_PATH = 'popup.html';
export const SIDEPANEL_PATH = 'sidepanel.html';

export const DEFAULT_UI_PREFS: UiPrefs = {
  theme: 'system',
  density: 'comfortable',
  actionTarget: 'popup',
  bookmarkView: 'list',
  captureOnBookmark: true,
  webMcpEnabled: false,
};

const THEMES: readonly ThemePreference[] = ['system', 'light', 'dark'];
const DENSITIES: readonly DensityPreference[] = ['comfortable', 'compact'];
const TARGETS: readonly ActionTarget[] = ['popup', 'sidepanel', 'studio'];
const VIEWS: readonly BookmarkView[] = ['list', 'grid'];

export function normalizeUiPrefs(value: unknown): UiPrefs {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<Record<keyof UiPrefs, unknown>>;
  return {
    theme: THEMES.includes(raw.theme as ThemePreference) ? (raw.theme as ThemePreference) : DEFAULT_UI_PREFS.theme,
    density: DENSITIES.includes(raw.density as DensityPreference)
      ? (raw.density as DensityPreference)
      : DEFAULT_UI_PREFS.density,
    actionTarget: TARGETS.includes(raw.actionTarget as ActionTarget)
      ? (raw.actionTarget as ActionTarget)
      : DEFAULT_UI_PREFS.actionTarget,
    bookmarkView: VIEWS.includes(raw.bookmarkView as BookmarkView)
      ? (raw.bookmarkView as BookmarkView)
      : DEFAULT_UI_PREFS.bookmarkView,
    captureOnBookmark:
      typeof raw.captureOnBookmark === 'boolean' ? raw.captureOnBookmark : DEFAULT_UI_PREFS.captureOnBookmark,
    webMcpEnabled: raw.webMcpEnabled === true,
  };
}

/** Sets data-theme / data-density on <html>. "system" removes data-theme so the CSS media query decides. */
export function applyUiPrefs(prefs: Pick<UiPrefs, 'theme' | 'density'>, root: HTMLElement = document.documentElement): void {
  if (prefs.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', prefs.theme);
  root.setAttribute('data-density', prefs.density);
}

function readMirror(): UiPrefs {
  try {
    const cached = globalThis.localStorage?.getItem(UI_PREFS_KEY);
    return normalizeUiPrefs(cached ? JSON.parse(cached) : null);
  } catch {
    return DEFAULT_UI_PREFS;
  }
}

function writeMirror(prefs: UiPrefs): void {
  try {
    globalThis.localStorage?.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // localStorage can be unavailable; chrome.storage remains the source of truth.
  }
}

export async function loadUiPrefs(): Promise<UiPrefs> {
  try {
    const stored = await chrome.storage.local.get(UI_PREFS_KEY);
    return normalizeUiPrefs(stored[UI_PREFS_KEY]);
  } catch {
    return readMirror();
  }
}

export async function saveUiPrefs(prefs: UiPrefs): Promise<void> {
  const normalized = normalizeUiPrefs(prefs);
  writeMirror(normalized);
  await chrome.storage.local.set({ [UI_PREFS_KEY]: normalized });
}

/**
 * Call once at the top of each page entry: applies the cached theme
 * synchronously, then reconciles with chrome.storage and follows later changes.
 */
export function bootUiPrefs(): void {
  applyUiPrefs(readMirror());
  void loadUiPrefs().then((prefs) => {
    writeMirror(prefs);
    applyUiPrefs(prefs);
  });
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[UI_PREFS_KEY]) return;
      const prefs = normalizeUiPrefs(changes[UI_PREFS_KEY].newValue);
      writeMirror(prefs);
      applyUiPrefs(prefs);
    });
  } catch {
    // Not running inside the extension (tests); the cached value is enough.
  }
}

/** Minimal chrome.action / chrome.sidePanel surface so the routing logic stays testable. */
export interface ActionApis {
  setPopup(details: { popup: string }): Promise<void>;
  setPanelBehavior?(behavior: { openPanelOnActionClick: boolean }): Promise<void>;
}

/**
 * Routes the toolbar icon. A popup must be cleared for action.onClicked to fire,
 * and the side panel only opens on click when openPanelOnActionClick is set.
 */
export async function applyActionTarget(target: ActionTarget, apis: ActionApis): Promise<void> {
  await apis.setPopup({ popup: target === 'popup' ? POPUP_PATH : '' });
  if (apis.setPanelBehavior) {
    await apis.setPanelBehavior({ openPanelOnActionClick: target === 'sidepanel' });
  }
}
