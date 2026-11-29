import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { BookmarkProjection } from '@/core/types';
import { defaultThumbnailStore, domainHue, THUMBNAILS_CHANGED } from '@/core/thumbnails';

export interface LoadedThumbnail {
  src: string;
  capturedAt: number;
}

/**
 * Loads stored thumbnails for the given URLs as object URLs and reloads them when the
 * worker reports a new capture. Object URLs are revoked when replaced or unmounted.
 */
export function useThumbnails(urls: readonly string[]): Map<string, LoadedThumbnail> {
  const key = useMemo(() => Array.from(new Set(urls)).sort().join('\n'), [urls]);
  const [thumbs, setThumbs] = useState<Map<string, LoadedThumbnail>>(() => new Map());
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const onMessage = (msg: unknown) => {
      if (msg && typeof msg === 'object' && (msg as { type?: string }).type === THUMBNAILS_CHANGED) {
        setVersion((v) => v + 1);
      }
    };
    try {
      chrome.runtime.onMessage.addListener(onMessage);
      return () => chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      return undefined;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const created: string[] = [];
    const wanted = key ? key.split('\n') : [];
    void defaultThumbnailStore
      .getMany(wanted)
      .then((records) => {
        if (cancelled) return;
        const next = new Map<string, LoadedThumbnail>();
        for (const [url, record] of records) {
          const src = URL.createObjectURL(new Blob([record.data], { type: record.mimeType }));
          created.push(src);
          next.set(url, { src, capturedAt: record.capturedAt });
        }
        setThumbs(next);
      })
      .catch(() => {
        if (!cancelled) setThumbs(new Map());
      });
    return () => {
      cancelled = true;
      for (const src of created) URL.revokeObjectURL(src);
    };
  }, [key, version]);

  return thumbs;
}

function faviconUrl(pageUrl: string): string | null {
  try {
    const url = new URL(chrome.runtime.getURL('/_favicon/'));
    url.searchParams.set('pageUrl', pageUrl);
    url.searchParams.set('size', '32');
    return url.toString();
  } catch {
    return null;
  }
}

/** Screenshot when there is one; otherwise a domain-tinted tile with the site's favicon. */
export function BookmarkThumb({
  url,
  domain,
  thumb,
  large = false,
}: {
  url?: string;
  domain?: string;
  thumb?: LoadedThumbnail;
  large?: boolean;
}) {
  if (thumb) {
    return <img className="thumb-img" src={thumb.src} alt="" loading={large ? 'eager' : 'lazy'} decoding="async" />;
  }
  const label = domain || '';
  const icon = url ? faviconUrl(url) : null;
  return (
    <div
      className={`thumb-fallback ${large ? 'large' : ''}`}
      style={{ '--thumb-hue': String(domainHue(label || url || '')) } as React.CSSProperties}
    >
      {icon && <img src={icon} alt="" width={large ? 32 : 24} height={large ? 32 : 24} loading="lazy" />}
      {label && <span className="thumb-fallback-domain">{label}</span>}
    </div>
  );
}

function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString('zh-TW', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Modal screenshot preview. Space or Esc closes; ← → step through the bookmarks in view.
 * The native <dialog> provides the backdrop, focus containment and focus return.
 */
export function PreviewDialog({
  items,
  nodeId,
  onNavigate,
  onClose,
}: {
  items: BookmarkProjection[];
  nodeId: string;
  onNavigate: (nodeId: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const index = items.findIndex((item) => item.nodeId === nodeId);
  const item = items[index];
  const thumbs = useThumbnails(item?.url ? [item.url] : []);
  const thumb = item?.url ? thumbs.get(item.url) : undefined;

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    if (thumb && item?.url) void defaultThumbnailStore.touch(item.url).catch(() => {});
  }, [thumb, item?.url]);

  if (!item) return null;
  const go = (delta: number) => {
    const next = items[index + delta];
    if (next) onNavigate(next.nodeId);
  };

  return (
    <dialog
      ref={ref}
      className="preview-dialog"
      aria-labelledby="preview-title"
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={onClose}
      onKeyDown={(e) => {
        const tag = (e.target as HTMLElement).tagName;
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          go(-1);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          go(1);
        } else if (e.key === ' ' && tag !== 'BUTTON' && tag !== 'A') {
          e.preventDefault();
          ref.current?.close();
        }
      }}
    >
      <header className="preview-header">
        <div className="preview-heading">
          <h1 id="preview-title" className="preview-title">{item.title || item.url || '(無標題)'}</h1>
          {item.url && <div className="wf-mono wf-muted preview-url">{item.url}</div>}
        </div>
        <form method="dialog">
          <button type="submit" className="sm ghost" autoFocus>關閉</button>
        </form>
      </header>
      <div className="preview-media">
        <BookmarkThumb url={item.url} domain={item.domain} thumb={thumb} large />
      </div>
      <p className="wf-muted preview-note" aria-live="polite">
        {thumb
          ? `截圖時間：${formatDateTime(thumb.capturedAt)}`
          : '還沒有截圖。打開這個網頁並按 Favorsite 圖示，再按「擷取截圖」。'}
      </p>
      <footer className="preview-footer">
        <span className="wf-muted">
          {index + 1} / {items.length} · ← → 切換 · 空白鍵關閉
        </span>
        <div className="preview-actions">
          <button type="button" className="sm" disabled={index <= 0} onClick={() => go(-1)}>上一筆</button>
          <button type="button" className="sm" disabled={index >= items.length - 1} onClick={() => go(1)}>下一筆</button>
          {item.url && (
            <a className="btn-link sm" href={item.url} target="_blank" rel="noreferrer">開啟網頁</a>
          )}
        </div>
      </footer>
    </dialog>
  );
}
