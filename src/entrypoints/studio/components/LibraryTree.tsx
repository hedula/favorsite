import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { BookmarkMetadata, BookmarkProjection, DuplicateGroup, LinkCheckRecord } from '@/core/types';
import { isLinkCheckCurrent } from '@/core/link-checker';
import {
  applySelectionClick,
  isWithin,
  sortedChildren,
  summarizeSelection,
  topLevelSelection,
  type LibraryFilter,
  type SelectionState,
  type TreeRow,
  type TreeSource,
} from '@/core/library-tree';
import { loadUiPrefs, saveUiPrefs, type BookmarkView } from '@/core/ui-prefs';
import { BookmarkThumb, PreviewDialog, useThumbnails } from './Thumbnails';
import { IconChevron, IconDownload, IconFolder, IconGlobe, IconLinkOff, IconSparkles } from './Icons';

export const FILTER_LABELS: Record<LibraryFilter, string> = {
  all: '全部',
  unsorted: '未分類',
  recent: '最近加入',
  duplicates: '重複',
  deadlinks: '失效',
};

const FILTER_HINTS: Record<LibraryFilter, string> = {
  all: '所有書籤',
  unsorted: '直接放在書籤列、其他書籤等最外層，不在任何資料夾內的書籤',
  recent: '30 天內加入的書籤',
  duplicates: '網址完全相同或疑似相同的書籤',
  deadlinks: '最近一次檢查為 404/410 或無法連線的書籤',
};

const DRAG_TYPE = 'text/favorsite-node-ids';

function renderLinkBadge(linkCheck?: LinkCheckRecord) {
  if (!linkCheck) return null;
  const n = linkCheck.httpStatus;
  const map: Partial<Record<LinkCheckRecord['status'], [string, string]>> = {
    dead_404_410: ['danger', `失效 ${n ?? 404}`],
    dead_unreachable: ['warn', '無法連線'],
    redirect: ['', `重導 ${n ?? 302}`],
    auth_blocked: ['warn', `需登入/受限 ${n ?? ''}`],
    rate_limited: ['warn', '限流 429'],
    server_error: ['warn', `伺服器錯誤 ${n ?? 500}`],
    timeout: ['warn', '逾時'],
    ok: ['ok', `正常 ${n ?? 200}`],
    skipped_private: ['', '已略過檢查'],
    skipped_sensitive: ['', '已略過檢查'],
    not_authorized: ['', '未授權檢查'],
  };
  const entry = map[linkCheck.status];
  if (!entry) return null;
  return (
    <span className={`wf-badge ${entry[0]}`} title={linkCheck.note}>
      {entry[1].trim()}
    </span>
  );
}

function formatDate(ts?: number): string {
  if (!ts) return '時間未知';
  try {
    return new Date(ts).toLocaleDateString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    return '時間未知';
  }
}

function isInteractive(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('button, input, select, a, textarea, label');
}

export interface LibraryTreeProps {
  source: TreeSource;
  rows: TreeRow[];
  metadataByNodeId: Map<string, BookmarkMetadata>;
  writableFolders: BookmarkProjection[];
  duplicateGroups: DuplicateGroup[];
  filter: LibraryFilter;
  filterCounts: Record<LibraryFilter, number>;
  /** Bookmarks in the current scope (focus + filter + search); shown as the heading count. */
  scopeBookmarkCount: number;
  focusFolder: BookmarkProjection | null;
  selection: SelectionState;
  activeNodeId: string | null;
  searchQuery: string;
  busy: boolean;
  onFilterChange: (filter: LibraryFilter) => void;
  onToggleExpand: (folderId: string) => void;
  onCollapseAll: () => void;
  onFocusFolder: (folderId: string | null) => void;
  onSelectionChange: (next: SelectionState) => void;
  onActivateNode: (nodeId: string) => void;
  /** Moves bookmarks/folders into a folder as one undoable job. */
  onMoveNodes: (nodeIds: string[], toParentId: string) => void;
  /** Reorders one node next to a sibling (keeps resolveMoveIndex semantics). */
  onReorder: (nodeId: string, toParentId: string, opts: { beforeSiblingId?: string; afterSiblingId?: string }) => void;
  onDeleteItem: (node: BookmarkProjection) => void;
  onExportBackup: () => void;
  onOpenCreateForm: (kind: 'bookmark' | 'folder') => void;
  onStartOrganize: () => void;
  onCheckLinks: () => void;
  onDeleteDuplicates: () => void;
}

export function LibraryTree(props: LibraryTreeProps) {
  const {
    source,
    rows,
    metadataByNodeId,
    writableFolders,
    duplicateGroups,
    filter,
    filterCounts,
    scopeBookmarkCount,
    focusFolder,
    selection,
    activeNodeId,
    searchQuery,
    busy,
  } = props;

  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [draggingIds, setDraggingIds] = useState<Set<string>>(new Set());
  const [movePickerNodeId, setMovePickerNodeId] = useState<string | null>(null);
  const [batchDestFolderId, setBatchDestFolderId] = useState('');
  const [view, setView] = useState<BookmarkView>('list');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [pendingFocusIds, setPendingFocusIds] = useState<string[] | null>(null);
  const dragCountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadUiPrefs().then((prefs) => setView(prefs.bookmarkView)).catch(() => {});
  }, []);

  const changeView = (next: BookmarkView) => {
    setView(next);
    void loadUiPrefs()
      .then((prefs) => saveUiPrefs({ ...prefs, bookmarkView: next }))
      .catch(() => {});
  };

  const filtering = filter !== 'all' || !!searchQuery.trim();
  const canReorder = !filtering;
  // Grid only makes sense for one folder's contents (decision 01e).
  const showGrid = view === 'grid' && !!focusFolder && filter !== 'duplicates';
  const gridItems = useMemo(() => rows.filter((r) => r.depth === 0).map((r) => r.node), [rows]);
  const visibleIds = useMemo(() => rows.map((r) => r.node.nodeId), [rows]);
  const previewable = useMemo(
    () => (showGrid ? gridItems : rows.map((r) => r.node)).filter((n) => !n.isFolder && n.url),
    [showGrid, gridItems, rows],
  );
  const thumbs = useThumbnails(useMemo(() => (showGrid ? previewable.map((n) => n.url!) : []), [showGrid, previewable]));
  const summary = summarizeSelection(selection.ids, source.byId);
  const hasExactDuplicates = duplicateGroups.some((g) => g.kind === 'exact');

  /** Restores keyboard focus after a move re-renders the list (WCAG 2.4.3). */
  useEffect(() => {
    if (!pendingFocusIds || busy) return;
    const current = document.activeElement as HTMLElement | null;
    const lost =
      !current ||
      current === document.body ||
      !current.isConnected ||
      (current as HTMLButtonElement).disabled === true ||
      pendingFocusIds.includes(current.id);
    if (lost) {
      for (const id of pendingFocusIds) {
        const el = document.getElementById(id) as HTMLButtonElement | null;
        if (el && !el.disabled) {
          el.focus();
          break;
        }
      }
    }
    setPendingFocusIds(null);
  }, [pendingFocusIds, busy, rows]);

  const click = (id: string, e: React.MouseEvent | React.KeyboardEvent, forceToggle = false) => {
    props.onSelectionChange(
      applySelectionClick(selection, visibleIds, id, {
        shift: e.shiftKey,
        toggle: forceToggle || e.metaKey || e.ctrlKey,
      }),
    );
  };

  /**
   * Page-level shortcuts (rows are clicked with the mouse, so focus is often on <body>):
   * ⌘/Ctrl+A selects every visible row, Esc clears the selection. Ignored in form fields and dialogs.
   */
  const shortcutsRef = useRef({ visibleIds, hasSelection: selection.ids.size > 0, onSelectionChange: props.onSelectionChange });
  shortcutsRef.current = { visibleIds, hasSelection: selection.ids.size > 0, onSelectionChange: props.onSelectionChange };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('input:not([type="checkbox"]), select, textarea, dialog, [contenteditable="true"]')) return;
      const { visibleIds: ids, hasSelection, onSelectionChange } = shortcutsRef.current;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && (target === document.body || target?.closest('.tree-list'))) {
        e.preventDefault();
        onSelectionChange({ ids: new Set(ids), anchorId: ids[0] ?? null });
      } else if (e.key === 'Escape' && hasSelection && !document.querySelector('dialog[open]')) {
        onSelectionChange({ ids: new Set(), anchorId: null });
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const onListKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    // Space on a bookmark title opens the preview; the title stays a normal button.
    if (e.key === ' ' && !e.repeat) {
      const id = target.dataset?.previewId;
      if (id) {
        e.preventDefault();
        setPreviewId(id);
      }
    }
  };

  const startDrag = (e: React.DragEvent, node: BookmarkProjection) => {
    // Dragging an unselected row first makes it the only selection.
    let ids = selection.ids;
    if (!ids.has(node.nodeId)) {
      ids = new Set([node.nodeId]);
      props.onSelectionChange({ ids, anchorId: node.nodeId });
    }
    const top = topLevelSelection(ids, source.byId).filter((id) => source.byId.get(id)?.writable);
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(top));
    e.dataTransfer.effectAllowed = 'move';
    const badge = dragCountRef.current;
    if (badge) {
      badge.textContent = `${top.length} 項`;
      e.dataTransfer.setDragImage(badge, -12, -12);
    }
    setDraggingIds(new Set(top));
  };

  const readDragged = (e: React.DragEvent): string[] => {
    try {
      const parsed = JSON.parse(e.dataTransfer.getData(DRAG_TYPE));
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  };

  const dropTargetFor = (node: BookmarkProjection): 'into' | 'before' | null => {
    if (node.isFolder) return node.canAddChild ? 'into' : null;
    return canReorder ? 'before' : null;
  };

  const sameKindSiblings = (node: BookmarkProjection) =>
    sortedChildren(source, node.parentId).filter((c) => c.isFolder === node.isFolder);

  /** `showPath`: rows shown outside the tree (duplicate groups) name their folder. */
  const renderRow = (row: TreeRow, showPath = false) => {
    const { node, depth } = row;
    const meta = metadataByNodeId.get(node.nodeId);
    const tags = meta?.tags ?? [];
    const selected = selection.ids.has(node.nodeId);
    const active = activeNodeId === node.nodeId;
    const movingHere = movePickerNodeId === node.nodeId;
    const label = node.isFolder ? node.title || '未命名資料夾' : node.title || '(無標題)';
    const children = source.childrenByParent.get(node.nodeId) ?? [];
    const siblings = canReorder && node.writable && !node.isFolder ? sameKindSiblings(node) : [];
    const pos = siblings.findIndex((s) => s.nodeId === node.nodeId);
    const target = dropTargetFor(node);

    return (
      <li
        key={node.nodeId}
        className={[
          'bookmark-row',
          'tree-item',
          node.isFolder ? 'folder-row' : '',
          selected ? 'selected' : '',
          active ? 'active' : '',
          dragOverId === node.nodeId ? 'drag-over' : '',
          draggingIds.has(node.nodeId) ? 'drag-source' : '',
        ].join(' ')}
        style={{ '--depth': depth } as React.CSSProperties}
        data-node-id={node.nodeId}
        draggable={node.writable}
        onClick={(e) => {
          if (!isInteractive(e.target)) click(node.nodeId, e);
        }}
        onDoubleClick={(e) => {
          if (node.isFolder && !isInteractive(e.target)) props.onFocusFolder(node.nodeId);
        }}
        onDragStart={(e) => startDrag(e, node)}
        onDragEnd={() => {
          setDraggingIds(new Set());
          setDragOverId(null);
        }}
        onDragOver={(e) => {
          if (!target || draggingIds.has(node.nodeId)) return;
          e.preventDefault();
          setDragOverId(node.nodeId);
        }}
        onDragLeave={() => {
          if (dragOverId === node.nodeId) setDragOverId(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragOverId(null);
          const ids = readDragged(e).filter((id) => id !== node.nodeId);
          if (ids.length === 0 || !target) return;
          if (target === 'into') props.onMoveNodes(ids, node.nodeId);
          else if (ids.length === 1) props.onReorder(ids[0], node.parentId, { beforeSiblingId: node.nodeId });
          else props.onMoveNodes(ids, node.parentId);
        }}
      >
        <span className="tree-indent" aria-hidden="true" />
        {node.isFolder ? (
          <button
            type="button"
            className="tree-toggle"
            aria-expanded={row.hasChildren ? row.expanded : undefined}
            aria-label={`${row.expanded ? '收合' : '展開'} ${label}`}
            disabled={!row.hasChildren || row.forced}
            onClick={() => props.onToggleExpand(node.nodeId)}
          >
            {row.hasChildren && (
              <span className={`tree-chevron ${row.expanded ? 'open' : ''}`}>
                <IconChevron size={14} />
              </span>
            )}
          </button>
        ) : (
          <span className="tree-toggle-spacer" aria-hidden="true" />
        )}
        <input
          type="checkbox"
          className="tree-check"
          aria-label={`選取 ${label}`}
          checked={selected}
          onChange={() => undefined}
          onClick={(e) => click(node.nodeId, e, !e.shiftKey)}
        />
        <div className={`bookmark-icon-tile ${node.isFolder ? 'folder' : ''}`}>
          {node.isFolder ? <IconFolder size={16} /> : <IconGlobe size={16} />}
        </div>

        <div className="bookmark-main">
          <div className="bookmark-title-line">
            <button
              id={`row-title-${node.nodeId}`}
              type="button"
              className="bookmark-title-btn"
              title={node.isFolder ? node.path : undefined}
              data-preview-id={!node.isFolder && node.url ? node.nodeId : undefined}
              aria-keyshortcuts={!node.isFolder && node.url ? 'Space' : undefined}
              onClick={(e) => {
                click(node.nodeId, e);
                if (!node.isFolder && !e.shiftKey && !e.metaKey && !e.ctrlKey) props.onActivateNode(node.nodeId);
              }}
            >
              {label}
            </button>
            {node.isFolder && (
              <span className="tree-folder-count">
                {children.filter((c) => !c.isFolder).length} 個書籤
                {children.some((c) => c.isFolder) ? `、${children.filter((c) => c.isFolder).length} 個資料夾` : ''}
              </span>
            )}
            {/* Top-level system folders accept children; only flag nodes the user can't change. */}
            {!node.writable && !node.isSystemFolder && <span className="wf-badge warn">唯讀</span>}
            {!node.isFolder && isLinkCheckCurrent(meta?.linkCheck, node.url) && renderLinkBadge(meta?.linkCheck)}
            {tags.map((tag) => (
              <span key={tag} className="wf-badge primary">#{tag}</span>
            ))}
          </div>
          {!node.isFolder && (
            <div className="bookmark-meta-line">
              {node.domain && <span className="bookmark-domain">{node.domain}</span>}
              {showPath && <span>位置：{source.byId.get(node.parentId)?.path || source.byId.get(node.parentId)?.title}</span>}
              <span>
                新增：{formatDate(meta?.originalDateAdded ?? node.dateAdded)}
                {meta?.originalDateAdded ? ' (原始備份)' : ''}
              </span>
            </div>
          )}

          {movingHere && (
            <div className="tree-move-picker">
              <select
                aria-label="選擇目的資料夾"
                autoFocus
                defaultValue={node.parentId}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setMovePickerNodeId(null);
                    setPendingFocusIds([`row-move-${node.nodeId}`]);
                  }
                }}
                onChange={(e) => {
                  const destId = e.target.value;
                  setMovePickerNodeId(null);
                  if (destId && destId !== node.parentId) {
                    const idx = visibleIds.indexOf(node.nodeId);
                    const neighbour = visibleIds[idx + 1] ?? visibleIds[idx - 1];
                    setPendingFocusIds([
                      `row-move-${node.nodeId}`,
                      ...(neighbour ? [`row-title-${neighbour}`] : []),
                      'bookmark-list-heading',
                    ]);
                    props.onMoveNodes([node.nodeId], destId);
                  } else {
                    setPendingFocusIds([`row-move-${node.nodeId}`]);
                  }
                }}
              >
                {writableFolders
                  .filter((f) => !node.isFolder || !isWithin(f.nodeId, node.nodeId, source.byId))
                  .map((f) => (
                    <option key={f.nodeId} value={f.nodeId}>
                      {f.path || f.title}
                    </option>
                  ))}
              </select>
              <button
                type="button"
                className="sm"
                onClick={() => {
                  setMovePickerNodeId(null);
                  setPendingFocusIds([`row-move-${node.nodeId}`]);
                }}
              >
                取消
              </button>
            </div>
          )}

        </div>
          <div className="bookmark-row-actions tree-actions">
            {!node.isFolder && node.url && (
              <button type="button" className="sm" aria-label={`預覽 ${label}`} onClick={() => setPreviewId(node.nodeId)}>
                預覽
              </button>
            )}
            {node.isFolder && focusFolder?.nodeId !== node.nodeId && (
              <button type="button" className="sm" aria-label={`只看 ${label}`} onClick={() => props.onFocusFolder(node.nodeId)}>
                只看此資料夾
              </button>
            )}
            {pos !== -1 && (
              <>
                <button
                  id={`row-up-${node.nodeId}`}
                  type="button"
                  className="sm"
                  disabled={pos === 0}
                  aria-label={`上移 ${label}`}
                  onClick={() => {
                    const prev = siblings[pos - 1];
                    if (!prev) return;
                    setPendingFocusIds([`row-up-${node.nodeId}`, `row-down-${node.nodeId}`, `row-title-${node.nodeId}`]);
                    props.onReorder(node.nodeId, node.parentId, { beforeSiblingId: prev.nodeId });
                  }}
                >
                  上移
                </button>
                <button
                  id={`row-down-${node.nodeId}`}
                  type="button"
                  className="sm"
                  disabled={pos === siblings.length - 1}
                  aria-label={`下移 ${label}`}
                  onClick={() => {
                    const next = siblings[pos + 1];
                    if (!next) return;
                    setPendingFocusIds([`row-down-${node.nodeId}`, `row-up-${node.nodeId}`, `row-title-${node.nodeId}`]);
                    props.onReorder(node.nodeId, node.parentId, { afterSiblingId: next.nodeId });
                  }}
                >
                  下移
                </button>
              </>
            )}
            {node.writable && (
              <>
                <button
                  id={`row-move-${node.nodeId}`}
                  type="button"
                  className="sm"
                  aria-expanded={movingHere}
                  aria-label={`移至… ${label}`}
                  onClick={() => setMovePickerNodeId(movingHere ? null : node.nodeId)}
                >
                  移至
                </button>
                <button
                  type="button"
                  className="sm danger"
                  aria-label={`刪除 ${label}`}
                  disabled={busy}
                  onClick={() => props.onDeleteItem(node)}
                >
                  刪除
                </button>
              </>
            )}
          </div>
      </li>
    );
  };

  const renderCard = (node: BookmarkProjection) => {
    const meta = metadataByNodeId.get(node.nodeId);
    const tags = meta?.tags ?? [];
    const selected = selection.ids.has(node.nodeId);
    const canPreview = !node.isFolder && !!node.url;
    const label = node.isFolder ? node.title || '未命名資料夾' : node.title || '(無標題)';
    return (
      <li
        key={node.nodeId}
        className={`bookmark-card ${activeNodeId === node.nodeId ? 'active' : ''} ${selected ? 'selected' : ''} ${draggingIds.has(node.nodeId) ? 'drag-source' : ''}`}
        draggable={node.writable}
        onDragStart={(e) => startDrag(e, node)}
        onDragEnd={() => setDraggingIds(new Set())}
        onDoubleClick={() => node.isFolder && props.onFocusFolder(node.nodeId)}
      >
        {canPreview ? (
          <button
            type="button"
            className="bookmark-card-thumb"
            tabIndex={-1}
            aria-label={`預覽 ${label}`}
            onClick={() => setPreviewId(node.nodeId)}
          >
            <BookmarkThumb url={node.url} domain={node.domain} thumb={thumbs.get(node.url!)} />
          </button>
        ) : (
          <div className="bookmark-card-thumb folder" aria-hidden="true">
            <IconFolder size={28} />
          </div>
        )}
        <div className="bookmark-card-body">
          <input
            type="checkbox"
            aria-label={`選取 ${label}`}
            checked={selected}
            style={{ marginTop: 3 }}
            onChange={() => undefined}
            onClick={(e) => click(node.nodeId, e, !e.shiftKey)}
          />
          <div className="bookmark-card-text">
            <button
              id={`row-title-${node.nodeId}`}
              type="button"
              className="bookmark-title-btn"
              data-preview-id={canPreview ? node.nodeId : undefined}
              aria-keyshortcuts={canPreview ? 'Space' : undefined}
              onClick={() => (node.isFolder ? props.onFocusFolder(node.nodeId) : props.onActivateNode(node.nodeId))}
            >
              {label}
            </button>
            <div className="bookmark-card-meta">
              {node.domain && <span className="bookmark-domain">{node.domain}</span>}
              {!node.writable && <span className="wf-badge warn">唯讀</span>}
              {!node.isFolder && isLinkCheckCurrent(meta?.linkCheck, node.url) && renderLinkBadge(meta?.linkCheck)}
              {tags.map((tag) => (
                <span key={tag} className="wf-badge primary">#{tag}</span>
              ))}
            </div>
          </div>
        </div>
      </li>
    );
  };

  const duplicateRows = (group: DuplicateGroup) =>
    group.nodeIds
      .map((id) => source.byId.get(id))
      .filter((n): n is BookmarkProjection => !!n)
      .map((node) => renderRow({ node, depth: 0, hasChildren: false, expanded: false, forced: false }, true));

  return (
    <>
      <div className="list-toolbar">
        <div className="list-toolbar-row">
          <div className="tree-heading-group">
            {focusFolder && (
              <button type="button" className="sm ghost" onClick={() => props.onFocusFolder(null)}>
                ← 全部書籤
              </button>
            )}
            <h2 className="list-heading" id="bookmark-list-heading" tabIndex={-1}>
              <span>{focusFolder ? focusFolder.path || focusFolder.title : '書籤'}</span>
              <span className="wf-badge">
                {filter === 'duplicates' ? `${duplicateGroups.length} 組` : `${scopeBookmarkCount} 筆`}
              </span>
            </h2>
          </div>
          <div className="tree-toolbar-actions">
            {focusFolder && filter !== 'duplicates' && (
              <div className="view-toggle" role="group" aria-label="檢視方式">
                <button type="button" className="sm" aria-pressed={view === 'list'} onClick={() => changeView('list')}>
                  清單
                </button>
                <button type="button" className="sm" aria-pressed={view === 'grid'} onClick={() => changeView('grid')}>
                  格狀
                </button>
              </div>
            )}
            {filter !== 'duplicates' && !showGrid && (
              <button type="button" className="sm" disabled={filtering} onClick={props.onCollapseAll}>
                全部收合
              </button>
            )}
            <button type="button" className="sm" disabled={busy} title="下載目前 Chrome 設定檔的書籤與標籤" onClick={props.onExportBackup}>
              <IconDownload size={14} />
              備份書籤
            </button>
            <button type="button" className="sm" onClick={() => props.onOpenCreateForm('bookmark')}>
              + 新增書籤
            </button>
            <button type="button" className="sm" onClick={() => props.onOpenCreateForm('folder')}>
              + 新增資料夾
            </button>
            <button type="button" className="sm" disabled={busy} onClick={props.onCheckLinks}>
              <IconLinkOff size={14} />
              檢查失效連結
            </button>
            <button type="button" className="sm" onClick={props.onStartOrganize}>
              <IconSparkles size={14} />
              整理此範圍
            </button>
          </div>
        </div>

        <div className="filter-bar" role="group" aria-label="篩選">
          {(Object.keys(FILTER_LABELS) as LibraryFilter[]).map((f) => (
            <button
              key={f}
              type="button"
              className={`filter-pill ${f === 'duplicates' && filterCounts.duplicates > 0 ? 'warn' : ''} ${f === 'deadlinks' && filterCounts.deadlinks > 0 ? 'danger' : ''}`}
              aria-pressed={filter === f}
              title={FILTER_HINTS[f]}
              onClick={() => props.onFilterChange(f)}
            >
              <span>{FILTER_LABELS[f]}</span>
              <span className="filter-count">{filterCounts[f]}</span>
            </button>
          ))}
        </div>

        {filter === 'duplicates' && duplicateGroups.length > 0 && (
          <div className="list-toolbar-row">
            <span className="wf-muted">
              {focusFolder
                ? '這裡只列出有副本在此資料夾的群組。要一次刪除所有完全重複的副本，請回到全部書籤；也可以逐筆刪除。'
                : hasExactDuplicates
                  ? '刪除完全相同網址的副本，每組保留最早加入的一筆。刪除前會備份。'
                  : '目前只有疑似重複。核對網址後，可按該筆書籤的「刪除」。'}
            </span>
            {!focusFolder && (
              <button type="button" className="sm danger" disabled={busy || !hasExactDuplicates} onClick={props.onDeleteDuplicates}>
                刪除重複書籤
              </button>
            )}
          </div>
        )}

        {filter !== 'duplicates' && (
          <div className="list-toolbar-row">
            <div className="tree-selection-bar">
              <button
                type="button"
                className="sm"
                disabled={visibleIds.length === 0}
                onClick={() => props.onSelectionChange({ ids: new Set(visibleIds), anchorId: visibleIds[0] ?? null })}
              >
                全選
              </button>
              {selection.ids.size > 0 && (
                <>
                  <span className="wf-badge" role="status">
                    已選 {summary.bookmarks} 個書籤
                    {summary.folders > 0 ? `、${summary.folders} 個資料夾` : ''}
                  </span>
                  <button type="button" className="sm" onClick={() => props.onSelectionChange({ ids: new Set(), anchorId: null })}>
                    清除選取
                  </button>
                  <select
                    aria-label="移動到資料夾"
                    value={batchDestFolderId}
                    onChange={(e) => setBatchDestFolderId(e.target.value)}
                  >
                    <option value="">移動到…</option>
                    {writableFolders.map((f) => (
                      <option key={f.nodeId} value={f.nodeId}>
                        {f.path || f.title}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="sm"
                    disabled={!batchDestFolderId || busy}
                    onClick={() => {
                      if (!batchDestFolderId) return;
                      props.onMoveNodes([...selection.ids], batchDestFolderId);
                      setBatchDestFolderId('');
                    }}
                  >
                    搬移
                  </button>
                </>
              )}
            </div>
            {searchQuery.trim() && <span className="wf-muted">搜尋條件：{searchQuery}</span>}
          </div>
        )}
      </div>

      {filter === 'duplicates' ? (
        <div className="duplicate-groups">
          {duplicateGroups.length === 0 ? (
            <p className="wf-muted">未偵測到重複或疑似重複的書籤。</p>
          ) : (
            duplicateGroups.map((group) => (
              <section key={group.groupId} className="section-box">
                <div className="duplicate-group-head">
                  <strong>{group.reason}</strong>
                  <span className={`wf-badge ${group.kind === 'exact' ? 'danger' : 'warn'}`}>
                    {group.kind === 'exact' ? '精確重複' : '疑似重複（需人工確認）'}
                  </span>
                </div>
                <div className="wf-mono wf-muted duplicate-group-key">{group.normalizedKey}</div>
                <ul className="bookmark-list tree-list" aria-label={`重複群組：${group.reason}`} onKeyDown={onListKeyDown}>
                  {duplicateRows(group)}
                </ul>
              </section>
            ))
          )}
        </div>
      ) : rows.length === 0 ? (
        <ul className="bookmark-list" aria-label="書籤樹狀清單">
          <li className="wf-muted tree-empty">{filtering ? '沒有符合的書籤。' : '此資料夾目前沒有項目。'}</li>
        </ul>
      ) : showGrid ? (
        <ul className="bookmark-grid" aria-label="書籤格狀檢視" onKeyDown={onListKeyDown}>
          {gridItems.map(renderCard)}
        </ul>
      ) : (
        <ul className="bookmark-list tree-list" aria-label="書籤樹狀清單" onKeyDown={onListKeyDown}>
          {rows.map((r) => renderRow(r))}
        </ul>
      )}

      <div ref={dragCountRef} className="drag-count" aria-hidden="true" />

      {previewId && (
        <PreviewDialog items={previewable} nodeId={previewId} onNavigate={setPreviewId} onClose={() => setPreviewId(null)} />
      )}
    </>
  );
}

