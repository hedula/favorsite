/**
 * Single-column library tree (decision 01e, 2026-11-29).
 *
 * Folders and bookmarks share one list: folder rows expand to show their contents.
 * Everything here is pure so selection, filtering and move rules can be unit-tested.
 * See .development_document/1_decisions/2026-11-29-library-single-column-tree.md.
 */
import type { BookmarkProjection } from './types';

export type LibraryFilter = 'all' | 'unsorted' | 'recent' | 'duplicates' | 'deadlinks';

export const LIBRARY_FILTERS: LibraryFilter[] = ['all', 'unsorted', 'recent', 'duplicates', 'deadlinks'];

/** "最近加入" = added in the last 30 days (not defined by the decision; chosen here). */
export const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Chrome's hidden root. Its children are 書籤列 / 其他書籤 / 行動裝置書籤. */
export const ROOT_ID = '0';

export interface TreeSource {
  byId: Map<string, BookmarkProjection>;
  childrenByParent: Map<string, BookmarkProjection[]>;
}

export interface TreeRow {
  node: BookmarkProjection;
  depth: number;
  /** Folder has at least one child (shown or not). */
  hasChildren: boolean;
  /** Children are rendered below this row. */
  expanded: boolean;
  /** Expanded because a filter or search needs it, not because the user opened it. */
  forced: boolean;
}

/** Children of a folder: sub-folders first, then bookmarks, each in Chrome order. */
export function sortedChildren(source: TreeSource, folderId: string): BookmarkProjection[] {
  const children = source.childrenByParent.get(folderId) ?? [];
  const folders = children.filter((c) => c.isFolder).sort((a, b) => a.index - b.index);
  const bookmarks = children.filter((c) => !c.isFolder).sort((a, b) => a.index - b.index);
  return [...folders, ...bookmarks];
}

/** True when `nodeId` is `ancestorId` itself or sits anywhere below it. */
export function isWithin(nodeId: string, ancestorId: string, byId: Map<string, BookmarkProjection>): boolean {
  let current: string | undefined = nodeId;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    if (current === ancestorId) return true;
    seen.add(current);
    current = byId.get(current)?.parentId;
  }
  return false;
}

/** "未分類": a bookmark placed directly in a top-level folder (書籤列, 其他書籤…), not inside any folder. */
export function isUnsorted(node: BookmarkProjection, byId: Map<string, BookmarkProjection>): boolean {
  if (node.isFolder) return false;
  const parent = byId.get(node.parentId);
  return !!parent && parent.parentId === ROOT_ID;
}

export interface FilterInputs {
  projections: BookmarkProjection[];
  byId: Map<string, BookmarkProjection>;
  duplicateIds: Set<string>;
  deadLinkIds: Set<string>;
  now?: number;
}

/** Bookmark ids matching each filter. `all` is every bookmark. */
export function computeFilterMatches(input: FilterInputs): Record<LibraryFilter, Set<string>> {
  const now = input.now ?? Date.now();
  const out: Record<LibraryFilter, Set<string>> = {
    all: new Set(),
    unsorted: new Set(),
    recent: new Set(),
    duplicates: new Set(),
    deadlinks: new Set(),
  };
  for (const node of input.projections) {
    if (node.isFolder) continue;
    out.all.add(node.nodeId);
    if (isUnsorted(node, input.byId)) out.unsorted.add(node.nodeId);
    if (node.dateAdded && now - node.dateAdded <= RECENT_WINDOW_MS) out.recent.add(node.nodeId);
    if (input.duplicateIds.has(node.nodeId)) out.duplicates.add(node.nodeId);
    if (input.deadLinkIds.has(node.nodeId)) out.deadlinks.add(node.nodeId);
  }
  return out;
}

/** Number of matches inside the current scope (the focused folder, or everything). */
export function countInScope(matches: Set<string>, byId: Map<string, BookmarkProjection>, focusId: string | null): number {
  if (!focusId) return matches.size;
  let n = 0;
  for (const id of matches) if (id !== focusId && isWithin(id, focusId, byId)) n++;
  return n;
}

export interface VisibleRowsInput {
  source: TreeSource;
  expandedIds: Set<string>;
  /** Show only this folder's contents (double-click "聚焦"). */
  focusId: string | null;
  /**
   * Ids that pass the active filter/search, or null for "no filtering".
   * When set, only folders on the way to a match are kept, and they are forced open.
   */
  matchIds: Set<string> | null;
}

export function buildVisibleRows({ source, expandedIds, focusId, matchIds }: VisibleRowsInput): TreeRow[] {
  const rootId = focusId ?? ROOT_ID;
  // Folders that lead to at least one match below them.
  let leadsToMatch: Set<string> | null = null;
  if (matchIds) {
    leadsToMatch = new Set();
    for (const id of matchIds) {
      let parent = source.byId.get(id)?.parentId;
      while (parent && parent !== rootId && !leadsToMatch.has(parent)) {
        leadsToMatch.add(parent);
        parent = source.byId.get(parent)?.parentId;
      }
    }
  }

  const rows: TreeRow[] = [];
  const walk = (folderId: string, depth: number) => {
    for (const node of sortedChildren(source, folderId)) {
      if (matchIds && leadsToMatch) {
        const keep = matchIds.has(node.nodeId) || (node.isFolder && leadsToMatch.has(node.nodeId));
        if (!keep) continue;
      }
      const hasChildren = node.isFolder && (source.childrenByParent.get(node.nodeId)?.length ?? 0) > 0;
      const forced = !!leadsToMatch && node.isFolder && leadsToMatch.has(node.nodeId);
      const expanded = node.isFolder && hasChildren && (forced || expandedIds.has(node.nodeId));
      rows.push({ node, depth, hasChildren, expanded, forced });
      if (expanded) walk(node.nodeId, depth + 1);
    }
  };
  walk(rootId, 0);
  return rows;
}

// ---------------------------------------------------------------- selection

export interface SelectionState {
  ids: Set<string>;
  /** Start point for Shift ranges. */
  anchorId: string | null;
}

export const EMPTY_SELECTION: SelectionState = { ids: new Set(), anchorId: null };

/**
 * - click: select only this row and make it the anchor;
 * - Shift+click: every visible row between the anchor and this row (folders included), replacing the selection;
 * - ⌘/Ctrl+click or checkbox: add or remove this row.
 */
export function applySelectionClick(
  state: SelectionState,
  visibleIds: string[],
  id: string,
  mods: { shift?: boolean; toggle?: boolean },
): SelectionState {
  if (mods.shift && state.anchorId) {
    const a = visibleIds.indexOf(state.anchorId);
    const b = visibleIds.indexOf(id);
    if (a !== -1 && b !== -1) {
      const [start, end] = a < b ? [a, b] : [b, a];
      return { ids: new Set(visibleIds.slice(start, end + 1)), anchorId: state.anchorId };
    }
  }
  if (mods.toggle) {
    const ids = new Set(state.ids);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    return { ids, anchorId: id };
  }
  return { ids: new Set([id]), anchorId: id };
}

/** Drops ids that no longer exist (after a refresh). Returns the same object when nothing changed. */
export function pruneSelection(state: SelectionState, byId: Map<string, BookmarkProjection>): SelectionState {
  let changed = false;
  const ids = new Set<string>();
  for (const id of state.ids) {
    if (byId.has(id)) ids.add(id);
    else changed = true;
  }
  const anchorGone = !!state.anchorId && !byId.has(state.anchorId);
  if (!changed && !anchorGone) return state;
  return { ids, anchorId: anchorGone ? null : state.anchorId };
}

export function summarizeSelection(ids: Iterable<string>, byId: Map<string, BookmarkProjection>) {
  let bookmarks = 0;
  let folders = 0;
  for (const id of ids) {
    const node = byId.get(id);
    if (!node) continue;
    if (node.isFolder) folders++;
    else bookmarks++;
  }
  return { bookmarks, folders };
}

/** Removes nodes whose ancestor is also selected: a selected folder carries its contents. */
export function topLevelSelection(ids: Iterable<string>, byId: Map<string, BookmarkProjection>): string[] {
  const set = new Set(ids);
  return [...set].filter((id) => {
    let parent = byId.get(id)?.parentId;
    const seen = new Set<string>();
    while (parent && !seen.has(parent)) {
      if (set.has(parent)) return false;
      seen.add(parent);
      parent = byId.get(parent)?.parentId;
    }
    return byId.has(id);
  });
}

/** Bookmarks covered by the selection: selected bookmarks plus every bookmark inside selected folders. */
export function selectionBookmarkIds(ids: Iterable<string>, source: TreeSource): string[] {
  const out = new Set<string>();
  const visit = (folderId: string) => {
    for (const child of source.childrenByParent.get(folderId) ?? []) {
      if (child.isFolder) visit(child.nodeId);
      else out.add(child.nodeId);
    }
  };
  for (const id of ids) {
    const node = source.byId.get(id);
    if (!node) continue;
    if (node.isFolder) visit(node.nodeId);
    else out.add(node.nodeId);
  }
  return [...out];
}

export type MoveSkipReason = 'read_only' | 'into_itself' | 'already_there' | 'missing';

export interface MovePlan {
  moveIds: string[];
  skipped: Array<{ nodeId: string; reason: MoveSkipReason }>;
  /** Set when the destination itself cannot take children. */
  error?: string;
}

/**
 * Decides what a move of the selection into `destId` actually moves:
 * top-level nodes only, never a folder into itself or its descendants, never read-only nodes.
 */
export function planSelectionMove(ids: Iterable<string>, destId: string, byId: Map<string, BookmarkProjection>): MovePlan {
  const dest = byId.get(destId);
  if (!dest || !dest.isFolder || !dest.canAddChild) {
    return { moveIds: [], skipped: [], error: '目的資料夾不存在或不可寫入。' };
  }
  const moveIds: string[] = [];
  const skipped: MovePlan['skipped'] = [];
  for (const id of topLevelSelection(ids, byId)) {
    const node = byId.get(id);
    if (!node) skipped.push({ nodeId: id, reason: 'missing' });
    else if (!node.writable) skipped.push({ nodeId: id, reason: 'read_only' });
    else if (node.isFolder && isWithin(destId, id, byId)) skipped.push({ nodeId: id, reason: 'into_itself' });
    else if (node.parentId === destId) skipped.push({ nodeId: id, reason: 'already_there' });
    else moveIds.push(id);
  }
  return { moveIds, skipped };
}

export function describeMoveSkips(skipped: MovePlan['skipped']): string {
  const counts = new Map<MoveSkipReason, number>();
  for (const s of skipped) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
  const parts: string[] = [];
  if (counts.get('into_itself')) parts.push(`${counts.get('into_itself')} 個資料夾不能放進自己裡面`);
  if (counts.get('read_only')) parts.push(`${counts.get('read_only')} 項唯讀`);
  if (counts.get('already_there')) parts.push(`${counts.get('already_there')} 項已在目的資料夾`);
  if (counts.get('missing')) parts.push(`${counts.get('missing')} 項已不存在`);
  return parts.join('、');
}
