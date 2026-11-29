/**
 * Context menu entries and the keyboard command (v2 proposal, manifest summary).
 *
 * Every entry only opens a Favorsite surface; nothing is written to bookmarks until the
 * user confirms in that surface. A context-menu click or keyboard command is a user
 * gesture and grants activeTab, so the side panel can read the current tab's URL.
 */

export const OPEN_SIDE_PANEL_COMMAND = 'open-side-panel';
export const PENDING_LINK_KEY = 'favorsite.pendingLink';

export const MENU_SAVE_PAGE = 'favorsite-save-page';
export const MENU_SAVE_LINK = 'favorsite-save-link';
export const MENU_OPEN_STUDIO = 'favorsite-open-studio';

export interface MenuDefinition {
  id: string;
  title: string;
  contexts: chrome.contextMenus.ContextType[];
  documentUrlPatterns?: string[];
  targetUrlPatterns?: string[];
}

const WEB_PAGES = ['http://*/*', 'https://*/*'];

export const CONTEXT_MENUS: MenuDefinition[] = [
  { id: MENU_SAVE_PAGE, title: '用 Favorsite 收藏這個頁面', contexts: ['page'], documentUrlPatterns: WEB_PAGES },
  { id: MENU_SAVE_LINK, title: '用 Favorsite 收藏這個連結', contexts: ['link'], targetUrlPatterns: WEB_PAGES },
  { id: MENU_OPEN_STUDIO, title: '開啟 Favorsite 工作台', contexts: ['action'] },
];

export interface PendingLink {
  url: string;
  title: string;
  createdAt: number;
}

/** Builds the pending link from a link click. Only http(s) targets are accepted. */
export function pendingLinkFrom(info: { linkUrl?: string; selectionText?: string }, now = Date.now()): PendingLink | null {
  const url = info.linkUrl;
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const selected = info.selectionText?.trim().replace(/\s+/g, ' ').slice(0, 300);
  return { url, title: selected || url, createdAt: now };
}

/** Accepts a stored value only if it still looks like a fresh pending link (10 minutes). */
export function normalizePendingLink(raw: unknown, now = Date.now()): PendingLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Partial<PendingLink>;
  if (typeof v.url !== 'string' || !/^https?:\/\//i.test(v.url)) return null;
  if (typeof v.createdAt !== 'number' || now - v.createdAt > 10 * 60_000 || v.createdAt > now + 60_000) return null;
  return { url: v.url, title: typeof v.title === 'string' && v.title ? v.title : v.url, createdAt: v.createdAt };
}

export interface EntryApis {
  openSidePanel: (target: { tabId?: number; windowId?: number }) => Promise<void> | void;
  setPendingLink: (link: PendingLink | null) => Promise<void> | void;
  openStudio: () => Promise<void> | void;
}

/**
 * Handles a context menu click. sidePanel.open must run inside the user gesture, so it is
 * called before anything awaits; the side panel picks up the pending link from storage.
 */
export function handleMenuClick(
  info: { menuItemId: string | number; linkUrl?: string; selectionText?: string },
  tab: { id?: number; windowId?: number } | undefined,
  apis: EntryApis,
): Promise<unknown> {
  const tasks: Array<Promise<void> | void> = [];
  switch (info.menuItemId) {
    case MENU_SAVE_PAGE:
      tasks.push(apis.openSidePanel(panelTarget(tab)));
      tasks.push(apis.setPendingLink(null));
      break;
    case MENU_SAVE_LINK: {
      const link = pendingLinkFrom(info);
      if (!link) break;
      tasks.push(apis.openSidePanel(panelTarget(tab)));
      tasks.push(apis.setPendingLink(link));
      break;
    }
    case MENU_OPEN_STUDIO:
      tasks.push(apis.openStudio());
      break;
    default:
      break;
  }
  return Promise.all(tasks);
}

export function handleCommand(command: string, tab: { id?: number; windowId?: number } | undefined, apis: EntryApis) {
  if (command !== OPEN_SIDE_PANEL_COMMAND) return Promise.resolve();
  return Promise.resolve(apis.openSidePanel(panelTarget(tab)));
}

function panelTarget(tab: { id?: number; windowId?: number } | undefined): { tabId?: number; windowId?: number } {
  // Opening for the window keeps the panel when the user switches tabs.
  if (tab?.windowId !== undefined && tab.windowId >= 0) return { windowId: tab.windowId };
  if (tab?.id !== undefined && tab.id >= 0) return { tabId: tab.id };
  return {};
}
