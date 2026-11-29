import { orchestrateOrganizePlan } from '@/core/ai-orchestrator';
import { resolveGenericAi } from '@/core/generic-ai';
import { exportBackupPayload, exportSnapshotBackupPayload, restoreBackupToFolder } from '@/core/backup';
import {
  buildProjections,
  computeScopeFingerprint,
  createChromeBookmarkAdapter,
  extractFullSnapshotNodes,
  extractSnapshotNodes,
  isSafeBookmarkUrl,
  resolveMoveIndex,
  wouldCreateCycle,
} from '@/core/bookmark-engine';
import {
  applyApprovedPlan,
  reconcileInterruptedJobs,
  resolveJobStep,
  restoreJob,
} from '@/core/executor';
import { runBatchLinkCheck } from '@/core/link-checker';
import { isKnowledgeMessage } from '@/core/knowledge-protocol';
import { executeMcpKnowledgeTool, handleKnowledgeMessage } from '@/core/knowledge-service';
import { ensureNativeBridge, setNativeToolHandler } from '@/core/native-bridge';
import { getBuildIdentity } from '@/core/runtime-status';
import {
  generateDeadLinkCleanupPlan,
  generateDuplicateCleanupPlan,
  getDirectDuplicateOperations,
} from '@/core/planner';
import {
  UNKNOWN_STUDIO_MESSAGE,
  isTrustedExtensionSender,
  summarizeSnapshot,
  validateStudioMessage,
  type BootstrapState,
  type StudioMessage,
  type StudioResponse,
} from '@/core/protocol';
import { defaultStore } from '@/core/store';
import { defaultThumbnailStore, encodeThumbnail, isCapturableUrl, THUMBNAILS_CHANGED } from '@/core/thumbnails';
import {
  CONTEXT_MENUS,
  handleCommand,
  handleMenuClick,
  PENDING_LINK_KEY,
  type EntryApis,
} from '@/core/entry-shortcuts';
import { planSelectionMove } from '@/core/library-tree';
import { applyActionTarget, loadUiPrefs, normalizeUiPrefs, UI_PREFS_KEY, type ActionTarget } from '@/core/ui-prefs';
import type { BookmarkApiAdapter, BookmarkMetadata, OrganizePlan, PlanScope, Snapshot } from '@/core/types';

// Ephemeral guard ONLY to tell whether a 'running'/'restoring' job is live in THIS SW turn
// vs orphaned by a terminated SW (persisted truth remains in IndexedDB).
const liveWorkerJobIds = new Set<string>();
let directDeletionsInProgress = 0;

function makeSnapshotId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `snap_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function notifyBookmarkChange(reason: string): Promise<void> {
  try {
    await chrome.runtime.sendMessage({
      type: 'BOOKMARKS_CHANGED',
      reason,
      timestamp: Date.now(),
    });
  } catch {
    // No open extension pages listening — expected when Studio/Popup are closed
  }
}

async function applyDirectDeletion(
  adapter: BookmarkApiAdapter,
  snapshot: Snapshot,
  plan: OrganizePlan,
) {
  const settings = await defaultStore.getSettings(plan.profileKey);
  await defaultStore.saveSnapshot(snapshot);
  await defaultStore.savePlan(plan);
  directDeletionsInProgress++;
  try {
    const job = await applyApprovedPlan({
      adapter,
      store: defaultStore,
      plan,
      approvedRevision: plan.revision,
    });
    // Retention cleanup must not conceal the result of a committed deletion.
    await defaultStore.pruneSnapshots(plan.profileKey, settings.backupRetentionCount).catch(() => {});
    return job;
  } finally {
    directDeletionsInProgress--;
    await notifyBookmarkChange('removed');
  }
}

async function refreshProjections(): Promise<{
  profileKey: string;
  flattened: ReturnType<typeof buildProjections>;
}> {
  const adapter = createChromeBookmarkAdapter();
  const profileKey = await defaultStore.getOrCreateProfileKey();
  const tree = await adapter.getTree();
  const flattened = buildProjections(tree, profileKey);
  await defaultStore.replaceProjections(profileKey, flattened.projections);
  return { profileKey, flattened };
}

async function openStudioTab(tab?: string): Promise<void> {
  const baseUrl = chrome.runtime.getURL('/studio.html');
  const targetUrl = tab ? `${baseUrl}#${tab}` : baseUrl;
  await chrome.tabs.create({ url: targetUrl });
}

const entryApis: EntryApis = {
  // Called synchronously inside the click/command so the user gesture is kept.
  openSidePanel: (target) => chrome.sidePanel.open(target as chrome.sidePanel.OpenOptions),
  setPendingLink: (link) =>
    link ? chrome.storage.session.set({ [PENDING_LINK_KEY]: link }) : chrome.storage.session.remove(PENDING_LINK_KEY),
  openStudio: () => openStudioTab(),
};

function registerContextMenus(): void {
  chrome.contextMenus?.removeAll(() => {
    for (const menu of CONTEXT_MENUS) {
      chrome.contextMenus.create(menu, () => void chrome.runtime.lastError);
    }
  });
}

async function routeToolbarAction(target?: ActionTarget): Promise<void> {
  try {
    const resolved = target ?? (await loadUiPrefs()).actionTarget;
    await applyActionTarget(resolved, {
      setPopup: (details) => chrome.action.setPopup(details),
      setPanelBehavior: chrome.sidePanel?.setPanelBehavior
        ? (behavior) => chrome.sidePanel.setPanelBehavior(behavior)
        : undefined,
    });
  } catch (err) {
    console.warn('[Favorsite] toolbar action routing failed', err);
  }
}

/**
 * Screenshots the visible area of an active tab and stores a 480px WebP thumbnail.
 * captureVisibleTab needs activeTab (the user invoked Favorsite on this tab) or host access.
 */
async function captureTabThumbnail(tabId: number) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) throw new Error('只能擷取目前顯示中的分頁。');
  if (!isCapturableUrl(tab.url)) {
    throw new Error('無法讀取這個分頁的網址。請在該分頁按一下 Favorsite 圖示後再擷取（僅支援 http/https 網頁）。');
  }
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 90 });
  const encoded = await encodeThumbnail(await (await fetch(dataUrl)).blob());
  const now = Date.now();
  const { evicted } = await defaultThumbnailStore.put({ url: tab.url, ...encoded, capturedAt: now, lastViewedAt: now });
  chrome.runtime.sendMessage({ type: THUMBNAILS_CHANGED, url: tab.url }).catch(() => {});
  return { url: tab.url, bytes: encoded.bytes, width: encoded.width, height: encoded.height, evicted };
}

/** Best effort: when the bookmarked URL is the page on screen, keep a screenshot of it. */
async function captureOnBookmarkCreated(url: string | undefined): Promise<void> {
  if (!isCapturableUrl(url)) return;
  try {
    if (!(await loadUiPrefs()).captureOnBookmark) return;
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id === undefined || tab.url !== url) return;
    await captureTabThumbnail(tab.id);
  } catch (err) {
    // Expected when Favorsite has no activeTab grant on that tab (e.g. bookmarked with Chrome's star).
    console.debug('[Favorsite] screenshot on bookmark skipped', err);
  }
}

async function handleStudioMessage(
  message: StudioMessage,
): Promise<StudioResponse> {
  if (isKnowledgeMessage(message)) {
    return { ok: true, data: await handleKnowledgeMessage(message) };
  }
  const adapter = createChromeBookmarkAdapter();
  const profileKey = await defaultStore.getOrCreateProfileKey();

  switch (message.type) {
    case 'GET_BOOTSTRAP_STATE': {
      await reconcileInterruptedJobs({
        adapter,
        store: defaultStore,
        profileKey,
        activeJobIds: liveWorkerJobIds,
      });
      const { flattened } = await refreshProjections();
      const [metadata, plans, jobs, snapshots, settings, lock] =
        await Promise.all([
          defaultStore.getAllMetadata(profileKey),
          defaultStore.listPlans(profileKey),
          defaultStore.listJobs(profileKey),
          defaultStore.listSnapshots(profileKey),
          defaultStore.getSettings(profileKey),
          defaultStore.getJobLock(profileKey),
        ]);

      const state: BootstrapState = {
        runtime: getBuildIdentity(),
        profileKey,
        projections: flattened.projections,
        metadata,
        plans,
        jobs,
        snapshots: snapshots.map(summarizeSnapshot),
        settings,
        hasActiveLock: Boolean(lock),
      };
      return { ok: true, data: state };
    }

    case 'REBUILD_INDEX': {
      const { flattened } = await refreshProjections();
      return { ok: true, data: { count: flattened.projections.length } };
    }

    case 'CREATE_BOOKMARK': {
      const { parentId, title, url, index } = message.payload;
      const { flattened } = await refreshProjections();
      const parent = flattened.byId.get(parentId);
      if (!parent || !parent.isFolder || !parent.canAddChild) {
        return { ok: false, error: '目的資料夾不存在或不可寫入。' };
      }
      const cleanTitle = title.trim();
      if (!cleanTitle) {
        return { ok: false, error: '標題不可為空。' };
      }
      if (url !== undefined) {
        const cleanUrl = url.trim();
        if (!isSafeBookmarkUrl(cleanUrl)) {
          return {
            ok: false,
            error: '網址格式無效或協定不支援（需為 http/https 等合法網址）。',
          };
        }
        const created = await adapter.create({
          parentId,
          title: cleanTitle,
          url: cleanUrl,
          index,
        });
        await notifyBookmarkChange('created');
        return { ok: true, data: { nodeId: created.id } };
      } else {
        const created = await adapter.create({
          parentId,
          title: cleanTitle,
          index,
        });
        await notifyBookmarkChange('created');
        return { ok: true, data: { nodeId: created.id } };
      }
    }

    case 'UPDATE_BOOKMARK': {
      const { nodeId, title, url, tags } = message.payload;
      const { flattened } = await refreshProjections();
      const node = flattened.byId.get(nodeId);
      if (!node || !node.writable) {
        return { ok: false, error: '此節點受保護或不可編輯。' };
      }
      const cleanTitle = title.trim();
      if (!cleanTitle) {
        return { ok: false, error: '標題不可為空。' };
      }
      const changes: { title: string; url?: string } = { title: cleanTitle };
      if (!node.isFolder && url !== undefined) {
        const cleanUrl = url.trim();
        if (!isSafeBookmarkUrl(cleanUrl)) {
          return { ok: false, error: '網址格式無效。' };
        }
        changes.url = cleanUrl;
      }
      await adapter.update(nodeId, changes);

      // A link-check result belongs to the URL it probed; drop it once the URL changes
      // so a fixed bookmark can never be proposed for dead-link removal.
      const urlChanged = changes.url !== undefined && changes.url !== node.url;
      const existing = await defaultStore.getMetadata(profileKey, nodeId);
      if (Array.isArray(tags) || (urlChanged && existing?.linkCheck)) {
        await defaultStore.upsertMetadata({
          profileKey,
          nodeId,
          tags: Array.isArray(tags) ? tags : existing?.tags ?? [],
          originalDateAdded: existing?.originalDateAdded,
          linkCheck: urlChanged ? undefined : existing?.linkCheck,
          updatedAt: Date.now(),
        });
      }
      await notifyBookmarkChange('updated');
      return { ok: true, data: { nodeId } };
    }

    case 'MOVE_BOOKMARK': {
      const {
        nodeId,
        toParentId,
        desiredFinalIndex,
        beforeSiblingId,
        afterSiblingId,
      } = message.payload;
      const { flattened } = await refreshProjections();
      const node = flattened.byId.get(nodeId);
      const dest = flattened.byId.get(toParentId);

      if (!node || !node.writable) {
        return { ok: false, error: '此項目受系統或企業原則保護，無法移動。' };
      }
      if (!dest || !dest.isFolder || !dest.canAddChild) {
        return { ok: false, error: '目的資料夾不存在或不可寫入。' };
      }
      if (node.isFolder && wouldCreateCycle(nodeId, toParentId, flattened.byId)) {
        return { ok: false, error: '無法將資料夾移入自身或其子資料夾。' };
      }

      const liveDestChildren = await adapter.getChildren(toParentId);
      const moveIdx = resolveMoveIndex({
        liveTargetChildIds: liveDestChildren.map((c) => c.id),
        movingNodeId: nodeId,
        sameParent: node.parentId === toParentId,
        desiredFinalIndex,
        beforeSiblingId,
        afterSiblingId,
      });

      await adapter.move(nodeId, {
        parentId: toParentId,
        ...(moveIdx !== undefined ? { index: moveIdx } : {}),
      });
      await notifyBookmarkChange('moved');
      return { ok: true, data: { nodeId } };
    }

    case 'MOVE_NODES': {
      const { nodeIds, toParentId } = message.payload;
      const { flattened } = await refreshProjections();
      const decided = planSelectionMove(nodeIds, toParentId, flattened.byId);
      if (decided.error) return { ok: false, error: decided.error };
      if (decided.moveIds.length === 0) {
        return { ok: true, data: { job: null, moved: 0, skipped: decided.skipped } };
      }
      const dest = flattened.byId.get(toParentId)!;
      const movedNodes = decided.moveIds.map((id) => flattened.byId.get(id)!);
      const scope: PlanScope = {
        type: 'selection',
        bookmarkIds: movedNodes.filter((n) => !n.isFolder).map((n) => n.nodeId),
        targetFolderIds: [
          ...new Set([toParentId, ...movedNodes.map((n) => n.parentId), ...movedNodes.filter((n) => n.isFolder).map((n) => n.nodeId)]),
        ],
      };
      const now = Date.now();
      const snapshot: Snapshot = {
        snapshotId: makeSnapshotId(),
        schemaVersion: 1,
        profileKey,
        createdAt: now,
        reason: 'manual',
        label: `搬移前快照：${movedNodes.length} 項至「${dest.title}」`,
        scope,
        nodes: extractSnapshotNodes(flattened, scope),
        metadata: await defaultStore.getAllMetadata(profileKey),
      };
      const plan: OrganizePlan = {
        planId: `plan_${snapshot.snapshotId}`,
        profileKey,
        revision: 1,
        snapshotId: snapshot.snapshotId,
        scope,
        scopeFingerprint: computeScopeFingerprint(flattened, scope),
        instruction: `搬移 ${movedNodes.length} 項至「${dest.path || dest.title}」`,
        source: 'manual',
        operations: movedNodes.map((n, i) => ({
          opId: `move_${i + 1}`,
          type: 'moveBookmark' as const,
          enabled: true,
          reason: '手動搬移',
          nodeId: n.nodeId,
          bookmarkTitle: n.title,
          bookmarkUrl: n.url,
          fromParentId: n.parentId,
          fromIndex: n.index,
          fromPath: flattened.byId.get(n.parentId)?.path ?? '',
          toParentId,
          toPath: dest.path || dest.title,
        })),
        status: 'draft',
        warnings: [],
        createdAt: now,
        updatedAt: now,
      };
      await defaultStore.saveSnapshot(snapshot);
      await defaultStore.savePlan(plan);
      try {
        const job = await applyApprovedPlan({ adapter, store: defaultStore, plan, approvedRevision: plan.revision });
        const settings = await defaultStore.getSettings(profileKey);
        await defaultStore.pruneSnapshots(profileKey, settings.backupRetentionCount).catch(() => {});
        return { ok: true, data: { job, moved: job.completedCount, skipped: decided.skipped } };
      } finally {
        await notifyBookmarkChange('nodes_moved');
      }
    }

    case 'REMOVE_BOOKMARK': {
      const { nodeId, recursive } = message.payload;
      const { flattened } = await refreshProjections();
      const node = flattened.byId.get(nodeId);
      if (!node || !node.writable) {
        return { ok: false, error: '此節點受保護或為系統資料夾，無法移除。' };
      }
      if (node.isFolder && !recursive && node.childCount > 0) {
        return {
          ok: false,
          error: '資料夾內仍有項目，請先清空或明確選擇移除整個資料夾。',
        };
      }

      // Preserve recoverable snapshot before removal
      const allMeta = await defaultStore.getAllMetadata(profileKey);
      const snapshot: Snapshot = {
        snapshotId: makeSnapshotId(),
        schemaVersion: 1,
        profileKey,
        createdAt: Date.now(),
        reason: 'delete',
        label: `移除前快照：${node.title || node.url || node.nodeId}`,
        scope: {
          type: 'selection',
          bookmarkIds: [nodeId],
          targetFolderIds: node.parentId ? [node.parentId] : [],
        },
        nodes: extractFullSnapshotNodes(flattened),
        metadata: allMeta,
      };
      if (!node.isFolder) {
        const plan: OrganizePlan = {
          planId: `plan_${snapshot.snapshotId}`,
          profileKey,
          revision: 1,
          snapshotId: snapshot.snapshotId,
          scope: snapshot.scope,
          scopeFingerprint: computeScopeFingerprint(flattened, snapshot.scope),
          instruction: `刪除書籤「${node.title || node.url}」`,
          source: 'manual',
          operations: [{
            opId: 'delete-bookmark',
            type: 'removeBookmark',
            enabled: true,
            reason: '手動刪除書籤',
            nodeId: node.nodeId,
            bookmarkTitle: node.title,
            bookmarkUrl: node.url,
            parentId: node.parentId,
            index: node.index,
            path: node.path,
          }],
          status: 'draft',
          warnings: [],
          createdAt: snapshot.createdAt,
          updatedAt: snapshot.createdAt,
        };
        const job = await applyDirectDeletion(adapter, snapshot, plan);
        return { ok: true, data: { snapshotId: snapshot.snapshotId, job } };
      }

      await defaultStore.saveSnapshot(snapshot);
      if (recursive) {
        await adapter.removeTree(nodeId);
      } else {
        await adapter.remove(nodeId);
      }

      const settings = await defaultStore.getSettings(profileKey);
      await defaultStore.pruneSnapshots(profileKey, settings.backupRetentionCount);
      await notifyBookmarkChange('removed');
      return { ok: true, data: { snapshotId: snapshot.snapshotId } };
    }

    case 'UPDATE_TAGS': {
      const { nodeId, tags } = message.payload;
      const { flattened } = await refreshProjections();
      const target = flattened.byId.get(nodeId);
      if (!target || target.isFolder) {
        return { ok: false, error: '找不到此書籤，無法更新標籤。' };
      }
      const existing = await defaultStore.getMetadata(profileKey, nodeId);
      const cleaned = Array.from(
        new Set(tags.map((t) => t.trim()).filter(Boolean)),
      );
      await defaultStore.upsertMetadata({
        profileKey,
        nodeId,
        tags: cleaned,
        originalDateAdded: existing?.originalDateAdded,
        linkCheck: existing?.linkCheck,
        updatedAt: Date.now(),
      });
      return { ok: true, data: { nodeId, tags: cleaned } };
    }

    case 'CREATE_PLAN': {
      const {
        scope,
        instruction,
        mode,
        baseParentId,
        precomputedChromeAiDraft,
        precomputedChromeAiError,
        semanticDraft,
      } = message.payload;
      const { flattened } = await refreshProjections();
      const allMeta = await defaultStore.getAllMetadata(profileKey);
      const metaMap = new Map<string, BookmarkMetadata>(
        allMeta.map((m) => [m.nodeId, m]),
      );

      // Save scope snapshot before generating plan
      const snapshot: Snapshot = {
        snapshotId: makeSnapshotId(),
        schemaVersion: 1,
        profileKey,
        createdAt: Date.now(),
        reason: 'organize',
        label: `整理快照：${instruction.trim().slice(0, 40) || '未命名整理'}`,
        scope,
        nodes: extractSnapshotNodes(flattened, scope),
        metadata: allMeta,
      };
      await defaultStore.saveSnapshot(snapshot);

      const settings = await defaultStore.getSettings(profileKey);
      const genericAi =
        mode === 'auto' || mode === 'generic-api' ? await resolveGenericAi() : undefined;
      const plan = await orchestrateOrganizePlan({
        preferredProvider: mode,
        flattened,
        scope,
        instruction,
        metadataByNodeId: metaMap,
        profileKey,
        snapshotId: snapshot.snapshotId,
        baseParentId,
        settings,
        precomputedChromeAiDraft,
        precomputedChromeAiError,
        semanticDraft,
        genericAi,
      });

      await defaultStore.savePlan(plan);
      await defaultStore.pruneSnapshots(profileKey, settings.backupRetentionCount);
      return { ok: true, data: plan };
    }

    case 'SAVE_PLAN': {
      await defaultStore.savePlan(message.payload.plan);
      return { ok: true, data: message.payload.plan };
    }

    case 'APPLY_PLAN': {
      const { planId, approvedRevision, resumeJobId } = message.payload;
      const plan = await defaultStore.getPlan(planId);
      if (!plan) {
        return { ok: false, error: '找不到指定的整理方案。' };
      }
      const guardKey = resumeJobId ?? `plan:${planId}`;
      liveWorkerJobIds.add(guardKey);
      try {
        const job = await applyApprovedPlan({
          adapter,
          store: defaultStore,
          plan,
          approvedRevision,
          resumeJobId,
          onBeforeStepWrite: () => {
            // Also register the concrete jobId once created
          },
        });
        await notifyBookmarkChange('plan_applied');
        return { ok: true, data: job };
      } finally {
        liveWorkerJobIds.delete(guardKey);
      }
    }

    case 'RESTORE_JOB': {
      const targetJobId = message.payload.jobId;
      liveWorkerJobIds.add(targetJobId);
      try {
        const job = await restoreJob({
          adapter,
          store: defaultStore,
          jobId: targetJobId,
        });
        await notifyBookmarkChange('job_restored');
        return { ok: true, data: job };
      } finally {
        liveWorkerJobIds.delete(targetJobId);
      }
    }

    case 'RESOLVE_JOB_STEP': {
      const { jobId, opId, resolution } = message.payload;
      if (!['skip', 'retry', 'adopt'].includes(resolution)) {
        return { ok: false, error: '未知的處理方式。' };
      }
      const job = await resolveJobStep({
        adapter,
        store: defaultStore,
        jobId,
        opId,
        resolution,
      });
      return { ok: true, data: job };
    }

    case 'EXPORT_BACKUP': {
      const tree = await adapter.getTree();
      const metadata = await defaultStore.getAllMetadata(profileKey);
      const payload = exportBackupPayload({ tree, metadata, profileKey });
      return { ok: true, data: payload };
    }

    case 'EXPORT_SNAPSHOT': {
      const snapshot = await defaultStore.getSnapshot(message.payload.snapshotId);
      const payload = exportSnapshotBackupPayload(snapshot, profileKey);
      return { ok: true, data: payload };
    }

    case 'RESTORE_BACKUP': {
      const { backup, targetParentId, branchTitle } = message.payload;
      const result = await restoreBackupToFolder({
        adapter,
        store: defaultStore,
        profileKey,
        payload: backup,
        targetParentId,
        branchTitle,
      });
      await notifyBookmarkChange('backup_restored');
      return { ok: true, data: result };
    }

    case 'SAVE_SETTINGS': {
      const next = { ...message.payload.settings, profileKey };
      await defaultStore.saveSettings(next);
      return { ok: true, data: next };
    }

    case 'PRUNE_SNAPSHOTS': {
      const removed = await defaultStore.pruneSnapshots(
        profileKey,
        Math.max(1, message.payload.retainCount),
      );
      return { ok: true, data: { removed } };
    }

    case 'CHECK_LINKS': {
      const { bookmarkIds } = message.payload;
      const { flattened } = await refreshProjections();
      const targets = bookmarkIds
        .map((id) => flattened.byId.get(id))
        .filter((n): n is NonNullable<typeof n> => Boolean(n && !n.isFolder));

      const batchResult = await runBatchLinkCheck({
        bookmarks: targets,
        isOriginAuthorized: async (originPattern) =>
          chrome.permissions.contains({ origins: [originPattern] }),
      });

      // Persist check results ONLY to Studio local metadata
      for (const [nodeId, linkCheck] of Object.entries(batchResult.results)) {
        const existing = await defaultStore.getMetadata(profileKey, nodeId);
        await defaultStore.upsertMetadata({
          profileKey,
          nodeId,
          tags: existing?.tags ?? [],
          originalDateAdded: existing?.originalDateAdded,
          linkCheck,
          updatedAt: Date.now(),
        });
      }

      return { ok: true, data: batchResult };
    }

    case 'CREATE_DEAD_LINK_PLAN': {
      const { scope, action, baseParentId, includeUnreachable } = message.payload;
      const { flattened } = await refreshProjections();
      const allMeta = await defaultStore.getAllMetadata(profileKey);
      const metaMap = new Map<string, BookmarkMetadata>(
        allMeta.map((m) => [m.nodeId, m]),
      );

      // Save full recoverable snapshot before any quarantine/removal plan
      const snapshot: Snapshot = {
        snapshotId: makeSnapshotId(),
        schemaVersion: 1,
        profileKey,
        createdAt: Date.now(),
        reason: action === 'remove' ? 'delete' : 'organize',
        label:
          action === 'remove'
            ? '失效連結移除前快照'
            : '失效連結移至待清理前快照',
        scope,
        nodes: extractFullSnapshotNodes(flattened),
        metadata: allMeta,
      };
      await defaultStore.saveSnapshot(snapshot);

      const plan = generateDeadLinkCleanupPlan({
        flattened,
        scope,
        metadataByNodeId: metaMap,
        profileKey,
        snapshotId: snapshot.snapshotId,
        action,
        baseParentId,
        includeUnreachable,
      });

      await defaultStore.savePlan(plan);
      const settings = await defaultStore.getSettings(profileKey);
      await defaultStore.pruneSnapshots(profileKey, settings.backupRetentionCount);
      return { ok: true, data: plan };
    }

    case 'CREATE_DUPLICATE_PLAN':
    case 'DELETE_DUPLICATES': {
      const applyImmediately = message.type === 'DELETE_DUPLICATES';
      const { scope } = message.payload;
      const { flattened } = await refreshProjections();
      const allMeta = await defaultStore.getAllMetadata(profileKey);
      const metaMap = new Map<string, BookmarkMetadata>(
        allMeta.map((m) => [m.nodeId, m]),
      );
      const snapshotId = makeSnapshotId();
      const plan = generateDuplicateCleanupPlan({
        flattened,
        scope,
        metadataByNodeId: metaMap,
        profileKey,
        snapshotId,
        instruction: '刪除重複書籤',
      });
      if (applyImmediately) {
        plan.operations = getDirectDuplicateOperations(plan.operations);
        if (plan.operations.length === 0) return { ok: true, data: null };
      }

      const snapshot: Snapshot = {
        snapshotId,
        schemaVersion: 1,
        profileKey,
        createdAt: plan.createdAt,
        reason: 'delete',
        label: '重複書籤刪除前備份',
        scope,
        nodes: extractFullSnapshotNodes(flattened),
        metadata: allMeta,
      };
      if (!applyImmediately) {
        await defaultStore.saveSnapshot(snapshot);
        await defaultStore.savePlan(plan);
        const settings = await defaultStore.getSettings(profileKey);
        await defaultStore.pruneSnapshots(profileKey, settings.backupRetentionCount);
        return { ok: true, data: plan };
      }
      const job = await applyDirectDeletion(adapter, snapshot, plan);
      return { ok: true, data: job };
    }

    case 'CAPTURE_THUMBNAIL': {
      return { ok: true, data: await captureTabThumbnail(message.payload.tabId) };
    }

    case 'OPEN_STUDIO': {
      await openStudioTab(message.payload?.tab);
      return { ok: true, data: { opened: true } };
    }

    default:
      return { ok: false, error: UNKNOWN_STUDIO_MESSAGE };
  }
}

export default defineBackground(() => {
  setNativeToolHandler(executeMcpKnowledgeTool);
  void routeToolbarAction();
  // Fires only when the toolbar target is "studio" (no popup, side panel not bound to the click).
  chrome.action.onClicked.addListener(() => {
    void openStudioTab();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[UI_PREFS_KEY]) {
      void routeToolbarAction(normalizeUiPrefs(changes[UI_PREFS_KEY].newValue).actionTarget);
    }
  });
  // Synchronous top-level event listener registration (MV3 Service Worker lifecycle rule)
  chrome.contextMenus?.onClicked.addListener((info, tab) => {
    handleMenuClick(info, tab, entryApis).catch((err) => console.warn('[Favorsite] context menu failed', err));
  });
  chrome.commands?.onCommand.addListener((command, tab) => {
    handleCommand(command, tab, entryApis).catch((err) => console.warn('[Favorsite] command failed', err));
  });
  chrome.runtime.onInstalled.addListener(() => {
    registerContextMenus();
    void (async () => {
      const profileKey = await defaultStore.getOrCreateProfileKey();
      const adapter = createChromeBookmarkAdapter();
      await reconcileInterruptedJobs({
        adapter,
        store: defaultStore,
        profileKey,
      });
      await ensureNativeBridge();
    })();
  });

  chrome.runtime.onStartup.addListener(() => {
    void (async () => {
      const profileKey = await defaultStore.getOrCreateProfileKey();
      const adapter = createChromeBookmarkAdapter();
      await reconcileInterruptedJobs({
        adapter,
        store: defaultStore,
        profileKey,
      });
      await ensureNativeBridge();
    })();
  });

  chrome.bookmarks.onCreated.addListener((_id, node) => {
    void notifyBookmarkChange('chrome_created');
    void captureOnBookmarkCreated(node?.url);
  });
  chrome.bookmarks.onChanged.addListener(() => {
    void notifyBookmarkChange('chrome_changed');
  });
  chrome.bookmarks.onMoved.addListener(() => {
    void notifyBookmarkChange('chrome_moved');
  });
  chrome.bookmarks.onRemoved.addListener(() => {
    if (directDeletionsInProgress === 0) void notifyBookmarkChange('chrome_removed');
  });
  chrome.bookmarks.onChildrenReordered.addListener(() => {
    void notifyBookmarkChange('chrome_reordered');
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isTrustedExtensionSender(sender)) {
      sendResponse({
        ok: false,
        error: '拒絕未受信任來源的訊息。',
      } satisfies StudioResponse);
      return false;
    }

    if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
      return false;
    }

    // Ignore internal broadcast notifications
    if (message.type === 'BOOKMARKS_CHANGED' || message.type === 'KNOWLEDGE_CHANGED' ||
      message.type === 'KNOWLEDGE_PROGRESS' || message.type === THUMBNAILS_CHANGED ||
      message.type === 'FAVORSITE_OFFSCREEN') {
      return false;
    }

    const invalid = validateStudioMessage(message);
    if (invalid) {
      sendResponse({ ok: false, error: invalid } satisfies StudioResponse);
      return false;
    }

    (async () => {
      try {
        const result = await handleStudioMessage(message as StudioMessage);
        sendResponse(result);
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        sendResponse({ ok: false, error: errorMsg } satisfies StudioResponse);
      }
    })();

    return true;
  });
  void ensureNativeBridge().catch(() => {});
});
