import { describe, expect, it } from 'vitest';
import type { BookmarkProjection } from '@/core/types';
import {
  applySelectionClick,
  buildVisibleRows,
  computeFilterMatches,
  countInScope,
  describeMoveSkips,
  EMPTY_SELECTION,
  isUnsorted,
  planSelectionMove,
  pruneSelection,
  RECENT_WINDOW_MS,
  selectionBookmarkIds,
  sortedChildren,
  summarizeSelection,
  topLevelSelection,
  type TreeSource,
} from '@/core/library-tree';

function node(nodeId: string, parentId: string, index: number, extra: Partial<BookmarkProjection> = {}): BookmarkProjection {
  const isFolder = extra.isFolder ?? false;
  return {
    profileKey: 'p',
    nodeId,
    parentId,
    index,
    title: nodeId,
    url: isFolder ? undefined : `https://${nodeId}.example/`,
    domain: isFolder ? '' : `${nodeId}.example`,
    isFolder,
    isSystemFolder: false,
    writable: true,
    canAddChild: isFolder,
    path: nodeId,
    childCount: 0,
    ...extra,
  };
}

const folder = (id: string, parent: string, index: number, extra: Partial<BookmarkProjection> = {}) =>
  node(id, parent, index, { isFolder: true, ...extra });

/**
 * 0
 * ├─ 1 書籤列: [b1(index 0), A(index 1), b2(index 2)]
 * │   └─ A: [A1(folder), a1, a2]
 * │        └─ A1: [x1]
 * └─ 2 其他書籤: [B(folder), o1]
 *      └─ B: [b-in]
 */
function fixture(now = 1_000_000_000_000): TreeSource & { projections: BookmarkProjection[] } {
  const projections = [
    folder('0', '', 0, { writable: false, canAddChild: false, isSystemFolder: true }),
    folder('1', '0', 0, { writable: false, isSystemFolder: true }),
    folder('2', '0', 1, { writable: false, isSystemFolder: true }),
    node('b1', '1', 0, { dateAdded: now - 1000 }),
    folder('A', '1', 1),
    node('b2', '1', 2, { dateAdded: now - RECENT_WINDOW_MS - 1 }),
    folder('A1', 'A', 0),
    node('a1', 'A', 1),
    node('a2', 'A', 2, { writable: false }),
    node('x1', 'A1', 0),
    folder('B', '2', 0),
    node('o1', '2', 1),
    node('b-in', 'B', 0),
  ];
  const byId = new Map(projections.map((p) => [p.nodeId, p]));
  const childrenByParent = new Map<string, BookmarkProjection[]>();
  for (const p of projections) {
    if (!p.parentId) continue;
    const arr = childrenByParent.get(p.parentId) ?? [];
    arr.push(p);
    childrenByParent.set(p.parentId, arr);
  }
  return { byId, childrenByParent, projections };
}

const ids = (rows: { node: BookmarkProjection }[]) => rows.map((r) => r.node.nodeId);

describe('tree rows', () => {
  const src = fixture();

  it('lists sub-folders before bookmarks in each folder', () => {
    expect(sortedChildren(src, '1').map((n) => n.nodeId)).toEqual(['A', 'b1', 'b2']);
  });

  it('shows only expanded folders and remembers depth', () => {
    const rows = buildVisibleRows({ source: src, expandedIds: new Set(['1', 'A']), focusId: null, matchIds: null });
    expect(ids(rows)).toEqual(['1', 'A', 'A1', 'a1', 'a2', 'b1', 'b2', '2']);
    expect(rows.find((r) => r.node.nodeId === 'a1')?.depth).toBe(2);
    expect(rows.find((r) => r.node.nodeId === 'A1')).toMatchObject({ expanded: false, hasChildren: true });
  });

  it('filters keep only folders leading to matches and force them open', () => {
    const rows = buildVisibleRows({ source: src, expandedIds: new Set(), focusId: null, matchIds: new Set(['x1', 'o1']) });
    expect(ids(rows)).toEqual(['1', 'A', 'A1', 'x1', '2', 'o1']);
    expect(rows.filter((r) => r.node.isFolder).every((r) => r.forced && r.expanded)).toBe(true);
  });

  it('focus shows only that folder, starting at depth 0', () => {
    const rows = buildVisibleRows({ source: src, expandedIds: new Set(), focusId: 'A', matchIds: null });
    expect(ids(rows)).toEqual(['A1', 'a1', 'a2']);
    expect(rows[0].depth).toBe(0);
  });
});

describe('filters', () => {
  const now = 1_000_000_000_000;
  const src = fixture(now);
  const matches = computeFilterMatches({
    projections: src.projections,
    byId: src.byId,
    duplicateIds: new Set(['a1', 'b-in']),
    deadLinkIds: new Set(['x1']),
    now,
  });

  it('未分類 means directly inside a top-level folder', () => {
    expect([...matches.unsorted].sort()).toEqual(['b1', 'b2', 'o1']);
    expect(isUnsorted(src.byId.get('a1')!, src.byId)).toBe(false);
  });

  it('最近加入 is the last 30 days; counts follow the focused folder', () => {
    expect([...matches.recent]).toEqual(['b1']);
    expect(matches.all.size).toBe(7);
    expect(countInScope(matches.all, src.byId, 'A')).toBe(3);
    expect(countInScope(matches.duplicates, src.byId, 'A')).toBe(1);
    expect(countInScope(matches.deadlinks, src.byId, null)).toBe(1);
  });
});

describe('selection', () => {
  const visible = ['1', 'A', 'A1', 'a1', 'a2', 'b1'];

  it('click selects one row and sets the anchor', () => {
    expect(applySelectionClick(EMPTY_SELECTION, visible, 'a1', {})).toEqual({ ids: new Set(['a1']), anchorId: 'a1' });
  });

  it('Shift+click replaces the selection with the visible range, folders included', () => {
    const start = applySelectionClick(EMPTY_SELECTION, visible, 'a2', {});
    const withExtra = applySelectionClick(start, visible, 'b1', { toggle: true });
    const ranged = applySelectionClick({ ...withExtra, anchorId: 'a2' }, visible, 'A', { shift: true });
    expect(ranged.ids).toEqual(new Set(['A', 'A1', 'a1', 'a2']));
    expect(ranged.anchorId).toBe('a2');
  });

  it('⌘/Ctrl+click toggles one row', () => {
    const one = applySelectionClick(EMPTY_SELECTION, visible, 'a1', { toggle: true });
    const two = applySelectionClick(one, visible, 'b1', { toggle: true });
    expect(two.ids).toEqual(new Set(['a1', 'b1']));
    expect(applySelectionClick(two, visible, 'a1', { toggle: true }).ids).toEqual(new Set(['b1']));
  });

  it('summarizes bookmarks and folders separately and expands folders for AI scope', () => {
    const src = fixture();
    expect(summarizeSelection(['A', 'b1', 'B'], src.byId)).toEqual({ bookmarks: 1, folders: 2 });
    expect(selectionBookmarkIds(['A', 'b1'], src).sort()).toEqual(['a1', 'a2', 'b1', 'x1']);
  });

  it('prunes ids that disappeared and keeps identity when nothing changed', () => {
    const src = fixture();
    const state = { ids: new Set(['a1', 'gone']), anchorId: 'gone' };
    expect(pruneSelection(state, src.byId)).toEqual({ ids: new Set(['a1']), anchorId: null });
    const clean = { ids: new Set(['a1']), anchorId: 'a1' };
    expect(pruneSelection(clean, src.byId)).toBe(clean);
  });
});

describe('moving the selection', () => {
  const src = fixture();

  it('moves only the folder when the folder and its contents are both selected', () => {
    expect(topLevelSelection(['A', 'a1', 'x1', 'b1'], src.byId).sort()).toEqual(['A', 'b1']);
    expect(planSelectionMove(['A', 'a1', 'b1'], 'B', src.byId)).toEqual({ moveIds: ['A', 'b1'], skipped: [] });
  });

  it('never puts a folder into itself or below itself', () => {
    const plan = planSelectionMove(['A', 'o1'], 'A1', src.byId);
    expect(plan.moveIds).toEqual(['o1']);
    expect(plan.skipped).toEqual([{ nodeId: 'A', reason: 'into_itself' }]);
    expect(planSelectionMove(['A'], 'A', src.byId).skipped[0].reason).toBe('into_itself');
  });

  it('skips read-only items and items already in the destination', () => {
    const plan = planSelectionMove(['a2', 'a1', 'b-in'], 'B', src.byId);
    expect(plan.moveIds).toEqual(['a1']);
    expect(describeMoveSkips(plan.skipped)).toBe('1 項唯讀、1 項已在目的資料夾');
  });

  it('refuses a destination that cannot take children', () => {
    expect(planSelectionMove(['a1'], 'b1', src.byId).error).toBeDefined();
    expect(planSelectionMove(['a1'], '0', src.byId).error).toBeDefined();
  });
});
