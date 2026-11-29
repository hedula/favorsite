import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { sendStudioMessage, type BootstrapState } from '@/core/protocol';
import type { BookmarkProjection } from '@/core/types';
import { bootUiPrefs } from '@/core/ui-prefs';
import { formatBytes } from '@/core/thumbnails';
import { normalizePendingLink, PENDING_LINK_KEY, type PendingLink } from '@/core/entry-shortcuts';
import { IconBookmark, IconSearch, IconSparkles } from '../studio/components/Icons';
import { BookmarkThumb, useThumbnails } from '../studio/components/Thumbnails';
import '@/styles/theme.css';

bootUiPrefs();

type StudioTab = 'workspace' | 'knowledge' | 'organize' | 'history' | 'settings';

interface CurrentPage {
  tabId?: number;
  title: string;
  url?: string;
}

const MAX_RESULTS = 30;

function isBookmarkableUrl(url: string | undefined): url is string {
  return !!url && /^https?:\/\//i.test(url);
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function searchProjections(projections: BookmarkProjection[], query: string): BookmarkProjection[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  return projections
    .filter((p) => !p.isFolder && p.url)
    .filter((p) => {
      const haystack = `${p.title}\n${p.url}\n${p.path}`.toLowerCase();
      return terms.every((t) => haystack.includes(t));
    })
    .slice(0, MAX_RESULTS);
}

function SidePanelApp() {
  const [state, setState] = useState<BootstrapState | null>(null);
  const [tabPage, setPage] = useState<CurrentPage | null>(null);
  const [pendingLink, setPendingLink] = useState<PendingLink | null>(null);
  // A link chosen from the right-click menu takes the place of the current page until saved or dismissed.
  const page: CurrentPage | null = pendingLink ? { title: pendingLink.title, url: pendingLink.url } : tabPage;
  const [folderId, setFolderId] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string | null>(null);

  const refreshState = useCallback(async () => {
    try {
      setState(await sendStudioMessage({ type: 'GET_BOOTSTRAP_STATE' }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshPage = useCallback(async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      // tab.url is only visible while activeTab is granted (e.g. the panel was opened from the toolbar icon).
      setPage(tab ? { tabId: tab.id, title: tab.title ?? '', url: tab.url } : null);
    } catch {
      setPage(null);
    }
  }, []);

  useEffect(() => {
    const read = () =>
      chrome.storage.session
        .get(PENDING_LINK_KEY)
        .then((v) => setPendingLink(normalizePendingLink(v[PENDING_LINK_KEY])))
        .catch(() => setPendingLink(null));
    void read();
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && changes[PENDING_LINK_KEY]) void read();
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, []);

  const dismissPendingLink = () => {
    setPendingLink(null);
    void chrome.storage.session.remove(PENDING_LINK_KEY).catch(() => {});
  };

  useEffect(() => {
    void refreshState();
    void refreshPage();
    const onActivated = () => void refreshPage();
    const onUpdated = (_id: number, info: chrome.tabs.TabChangeInfo) => {
      if (info.status === 'complete' || info.title || info.url) void refreshPage();
    };
    const onRuntimeMessage = (msg: unknown) => {
      if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'BOOKMARKS_CHANGED') {
        void refreshState();
      }
    };
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    };
  }, [refreshPage, refreshState]);

  const folders = useMemo(
    () => (state?.projections ?? []).filter((p) => p.isFolder && p.canAddChild && p.nodeId !== '0'),
    [state],
  );

  useEffect(() => {
    if (!folderId && folders.length > 0) setFolderId(folders[0].nodeId);
  }, [folderId, folders]);

  const existing = useMemo(
    () =>
      page?.url
        ? (state?.projections ?? []).filter((p) => !p.isFolder && p.url === page.url)
        : [],
    [page, state],
  );

  const pageThumbs = useThumbnails(isBookmarkableUrl(page?.url) ? [page.url] : []);
  const pageThumb = page?.url ? pageThumbs.get(page.url) : undefined;

  const results = useMemo(() => searchProjections(state?.projections ?? [], query), [state, query]);

  const openStudio = async (tab?: StudioTab) => {
    await sendStudioMessage({ type: 'OPEN_STUDIO', payload: { tab } });
  };

  const addBookmark = async () => {
    if (!page || !isBookmarkableUrl(page.url) || !folderId) return;
    setBusy(true);
    setError(null);
    setMessage('');
    try {
      await sendStudioMessage({
        type: 'CREATE_BOOKMARK',
        payload: { parentId: folderId, title: page.title || page.url, url: page.url },
      });
      const folder = folders.find((f) => f.nodeId === folderId);
      setMessage(`已加入「${folder?.path || folder?.title || '書籤'}」。`);
      if (pendingLink) dismissPendingLink();
      await refreshState();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const capturePage = async () => {
    if (page?.tabId === undefined) return;
    setBusy(true);
    setError(null);
    setMessage('正在收錄目前頁面的正文…');
    try {
      const result = await sendStudioMessage({ type: 'CAPTURE_CURRENT_PAGE', payload: { tabId: page.tabId } });
      setMessage(`已${result.created ? '收錄' : '更新'}「${result.source.title}」，共 ${result.source.chunkCount} 段。`);
    } catch (err) {
      setMessage('');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const captureScreenshot = async () => {
    if (page?.tabId === undefined) return;
    setBusy(true);
    setError(null);
    setMessage('');
    try {
      const result = await sendStudioMessage({ type: 'CAPTURE_THUMBNAIL', payload: { tabId: page.tabId } });
      setMessage(`已擷取截圖（${formatBytes(result.bytes)}）。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const canAdd = isBookmarkableUrl(page?.url) && existing.length === 0 && !!folderId && !busy;

  return (
    <main className="sidepanel-shell">
      <header className="popup-header">
        <div className="popup-brand">
          <div className="brand-mark">
            <img src="/icons/icon-128.png" alt="" width={32} height={32} />
          </div>
          <div>
            <div className="brand-title">Favorsite</div>
            <div className="brand-subtitle">側邊欄</div>
          </div>
        </div>
        <button type="button" className="sm" onClick={() => void openStudio('workspace')}>
          開啟工作台
        </button>
      </header>

      {error && (
        <div className="wf-banner danger" role="alert">
          <span>{error}</span>
        </div>
      )}
      {message && (
        <div className="wf-banner ok" role="status" aria-live="polite">
          <span>{message}</span>
        </div>
      )}

      <section className="section-box" aria-labelledby="sp-current">
        <div className="section-title-group">
          <span className="icon-circle primary">
            <IconBookmark size={16} />
          </span>
          <h2 id="sp-current" className="section-title">{pendingLink ? '要收藏的連結' : '目前頁面'}</h2>
          {pendingLink && (
            <button type="button" className="sm ghost sp-heading-action" onClick={dismissPendingLink}>
              改回目前頁面
            </button>
          )}
        </div>
        {!page && <p className="wf-muted sp-flush">讀取目前分頁中…</p>}
        {page && (
          <div className="sp-page">
            {isBookmarkableUrl(page.url) && (
              <div className="sp-thumb">
                <BookmarkThumb url={page.url} domain={hostnameOf(page.url)} thumb={pageThumb} />
              </div>
            )}
            <div className="sp-page-title">{page.title || '（沒有標題）'}</div>
            {page.url ? (
              <div className="wf-mono wf-muted sp-url">{page.url}</div>
            ) : (
              <div className="wf-muted">按工具列的 Favorsite 圖示後，才能讀取這個分頁的網址。</div>
            )}
          </div>
        )}
        {existing.length > 0 ? (
          <div className="wf-banner ok" role="status">
            <span>已收藏於「{existing.map((e) => e.path).join('」「')}」</span>
          </div>
        ) : (
          page?.url &&
          isBookmarkableUrl(page.url) && (
            <div className="form-field">
              <label htmlFor="sp-folder">加入到</label>
              <select id="sp-folder" value={folderId} onChange={(e) => setFolderId(e.target.value)}>
                {folders.map((f) => (
                  <option key={f.nodeId} value={f.nodeId}>
                    {f.path || f.title}
                  </option>
                ))}
              </select>
            </div>
          )
        )}
        <div className="sp-actions">
          <button type="button" className="primary sp-main-action" disabled={!canAdd} onClick={() => void addBookmark()}>
            加入書籤
          </button>
          <button type="button" disabled={busy || page?.tabId === undefined} onClick={() => void capturePage()}>
            收錄本文
          </button>
          <button
            type="button"
            disabled={busy || page?.tabId === undefined || !isBookmarkableUrl(page?.url)}
            onClick={() => void captureScreenshot()}
          >
            {pageThumb ? '重新擷取截圖' : '擷取截圖'}
          </button>
        </div>
      </section>

      <section className="section-box" aria-labelledby="sp-search">
        <h2 id="sp-search" className="section-title">搜尋書籤</h2>
        <label className="studio-search-wrap sp-search">
          <IconSearch size={16} />
          <input
            type="search"
            aria-label="搜尋書籤標題、網址或資料夾"
            placeholder="標題、網址或資料夾"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {query.trim() && (
          <>
            <div className="wf-muted sp-count" aria-live="polite">
              {results.length === MAX_RESULTS ? `前 ${MAX_RESULTS} 筆` : `${results.length} 筆`}
            </div>
            {results.length > 0 && (
              <ul className="sp-results">
                {results.map((r) => (
                  <li key={r.nodeId}>
                    <a className="sp-result" href={r.url} target="_blank" rel="noreferrer">
                      <span className="sp-result-title">{r.title || r.url}</span>
                      <span className="wf-mono wf-muted sp-url">{r.domain || r.url}</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {!state && !error && <p className="wf-muted sp-flush">正在讀取書籤…</p>}
      </section>

      <section className="section-box" aria-labelledby="sp-organize">
        <div className="section-title-group">
          <span className="icon-circle secondary">
            <IconSparkles size={16} />
          </span>
          <h2 id="sp-organize" className="section-title">整理</h2>
        </div>
        <p className="wf-muted sp-flush">整理方案要逐項預覽差異，請在工作台完成。套用前會自動建立快照，可整批復原。</p>
        <div className="sp-actions">
          <button type="button" onClick={() => void openStudio('organize')}>AI 整理</button>
          <button type="button" onClick={() => void openStudio('history')}>歷程</button>
          <button type="button" className="ghost" onClick={() => void openStudio('settings')}>設定</button>
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <SidePanelApp />
  </React.StrictMode>,
);
