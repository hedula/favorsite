import React, { useEffect, useState } from 'react';
import type { PromptApiStatus } from '@/core/prompt-api';
import { sendStudioMessage } from '@/core/protocol';
import { getBuildIdentity, type RuntimeStatus } from '@/core/runtime-status';
import type { AiProviderPreference, AppSettings, BookmarkProjection } from '@/core/types';
import { DEFAULT_THUMB_QUOTA_BYTES, defaultThumbnailStore, formatBytes, type ThumbnailUsage } from '@/core/thumbnails';
import { DEFAULT_UI_PREFS, applyUiPrefs, loadUiPrefs, saveUiPrefs, type UiPrefs } from '@/core/ui-prefs';
import { loadGenericAiConfig, parseGenericAiEndpoint } from '@/core/generic-ai';
import { GenericAiSettings } from './GenericAiSettings';
import { McpSettings } from './McpSettings';
import { OPEN_SIDE_PANEL_COMMAND } from '@/core/entry-shortcuts';
import type { WebMcpState } from '../useWebMcp';
import {
  IconHistory,
  IconShield,
  IconSparkles,
  IconSync,
} from './Icons';

interface SettingsViewProps {
  settings: AppSettings;
  folders: BookmarkProjection[];
  promptApiStatus: PromptApiStatus | null;
  webMcp?: WebMcpState;
  busy: boolean;
  onRefreshPromptApiStatus: () => Promise<void>;
  onSaveSettings: (settings: AppSettings) => Promise<void>;
  onRebuildIndex: () => Promise<void>;
}

export function SettingsView({
  settings,
  folders,
  promptApiStatus,
  webMcp,
  busy,
  onRefreshPromptApiStatus,
  onSaveSettings,
  onRebuildIndex,
}: SettingsViewProps) {
  const [aiProvider, setAiProvider] = useState<AiProviderPreference>(
    settings.aiProvider || 'auto',
  );
  const [includePath, setIncludePath] = useState(settings.includePathInAi);
  const [retention, setRetention] = useState(settings.backupRetentionCount);

  const [grantedPublicOrigins, setGrantedPublicOrigins] = useState<string[]>([]);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatus | null>(null);
  const studioBuild = getBuildIdentity();
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(DEFAULT_UI_PREFS);

  const [thumbUsage, setThumbUsage] = useState<ThumbnailUsage | null>(null);
  // undefined = still loading, '' = no shortcut assigned (e.g. conflict with another extension).
  const [sidePanelShortcut, setSidePanelShortcut] = useState<string | undefined>(undefined);

  useEffect(() => {
    chrome.commands
      ?.getAll()
      .then((cmds) => setSidePanelShortcut(cmds.find((c) => c.name === OPEN_SIDE_PANEL_COMMAND)?.shortcut ?? ''))
      .catch(() => setSidePanelShortcut(''));
  }, []);

  const refreshThumbUsage = () =>
    void defaultThumbnailStore.usage().then(setThumbUsage).catch(() => setThumbUsage(null));

  useEffect(() => {
    void loadUiPrefs().then(setUiPrefs);
    refreshThumbUsage();
  }, []);

  const clearThumbnails = async () => {
    if (!window.confirm('要刪除這台裝置上所有書籤截圖嗎？書籤本身不受影響，但截圖無法復原。')) return;
    try {
      await defaultThumbnailStore.clear();
      setStatusMsg('已清除所有截圖。');
      refreshThumbUsage();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const updateUiPrefs = async (patch: Partial<UiPrefs>) => {
    const next = { ...uiPrefs, ...patch };
    setUiPrefs(next);
    applyUiPrefs(next);
    try {
      await saveUiPrefs(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const renderChoices = <K extends keyof UiPrefs>(
    key: K,
    legend: string,
    options: Array<{ value: UiPrefs[K]; label: string }>,
  ) => (
    <fieldset className="choice-group">
      <legend>{legend}</legend>
      {options.map((opt) => (
        <label key={String(opt.value)} className="choice">
          <input
            type="radio"
            name={`ui-${String(key)}`}
            value={String(opt.value)}
            checked={uiPrefs[key] === opt.value}
            onChange={() => void updateUiPrefs({ [key]: opt.value } as Partial<UiPrefs>)}
          />
          {opt.label}
        </label>
      ))}
    </fieldset>
  );

  const refreshRuntimeStatus = async () => {
    try {
      const status = await sendStudioMessage({ type: 'GET_RUNTIME_STATUS' });
      setRuntimeStatus(status);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const refreshPublicOrigins = async () => {
    try {
      const all = await chrome.permissions.getAll();
      const ai = await loadGenericAiConfig();
      let aiOrigin: string | null = null;
      try {
        aiOrigin = ai.enabled ? parseGenericAiEndpoint(ai.baseUrl).originPattern : null;
      } catch {
        aiOrigin = null;
      }
      // The AI endpoint's origin is managed in its own section, not by the link-check revoke button.
      setGrantedPublicOrigins((all.origins ?? []).filter((o) => o !== aiOrigin));
    } catch {
      setGrantedPublicOrigins([]);
    }
  };

  useEffect(() => {
    void refreshPublicOrigins();
    void refreshRuntimeStatus();
  }, []);

  return (
    <div className="page-container">
      {statusMsg && (
        <div className="wf-banner ok" role="status">
          <span>{statusMsg}</span>
        </div>
      )}
      {errorMsg && (
        <div className="wf-banner danger" role="alert">
          <span>{errorMsg}</span>
        </div>
      )}

      <section className="section-box" aria-labelledby="settings-appearance">
        <h2 id="settings-appearance" className="section-title">外觀與開啟方式</h2>
        {renderChoices('theme', '主題', [
          { value: 'system', label: '跟隨系統' },
          { value: 'light', label: '淺色' },
          { value: 'dark', label: '深色' },
        ])}
        {renderChoices('density', '清單密度', [
          { value: 'comfortable', label: '舒適' },
          { value: 'compact', label: '緊湊' },
        ])}
        {renderChoices('actionTarget', '點工具列圖示時開啟', [
          { value: 'popup', label: '快速視窗' },
          { value: 'sidepanel', label: '側邊欄' },
          { value: 'studio', label: '全頁工作台' },
        ])}
        <div className="settings-shortcut-row">
          <span>開啟側邊欄的快捷鍵</span>
          {sidePanelShortcut === undefined ? null : sidePanelShortcut ? (
            <kbd className="wf-mono">{sidePanelShortcut}</kbd>
          ) : (
            <span className="wf-muted">未設定</span>
          )}
          <button
            type="button"
            className="sm ghost"
            onClick={() => void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })}
          >
            變更快捷鍵
          </button>
        </div>
        <p className="wf-muted" style={{ margin: 0 }}>
          在網頁或連結上按右鍵，也可以選「用 Favorsite 收藏這個頁面／連結」開啟側邊欄。偏好只存在這台裝置，不會同步。
        </p>
      </section>

      <section className="section-box" aria-labelledby="settings-screenshots">
        <h2 id="settings-screenshots" className="section-title">截圖預覽</h2>
        <label className="choice">
          <input
            type="checkbox"
            checked={uiPrefs.captureOnBookmark}
            onChange={(e) => void updateUiPrefs({ captureOnBookmark: e.target.checked })}
          />
          加入書籤時擷取目前網頁的截圖
        </label>
        <p className="wf-muted" style={{ margin: 0 }}>
          只在你按過 Favorsite 圖示的分頁上有效；用 Chrome 星號收藏、且沒有授權該網站時會略過。截圖縮成 480px
          寬存在本機，不會上傳。
        </p>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="wf-muted" aria-live="polite">
            {thumbUsage
              ? `${thumbUsage.count} 張，${formatBytes(thumbUsage.bytes)}／上限 ${formatBytes(DEFAULT_THUMB_QUOTA_BYTES)}（超過時先清最久沒看的）`
              : '讀取用量中…'}
          </span>
          <button type="button" className="sm danger" disabled={!thumbUsage?.count} onClick={() => void clearThumbnails()}>
            清除所有截圖
          </button>
        </div>
      </section>

      <section className="section-box" aria-label="版本與本機模型">
        <div className="section-header">
          <h2 className="section-title">版本與本機模型</h2>
          <button type="button" className="sm" onClick={() => void refreshRuntimeStatus()}>檢查版本與模型</button>
        </div>
        <div className="knowledge-build-info">
          <span>工作台版本 {studioBuild.extensionVersion}</span>
          <code>{studioBuild.buildId}</code>
        </div>
        {runtimeStatus && <>
          <div className="knowledge-build-info"><span>背景服務版本 {runtimeStatus.extensionVersion}</span><code>{runtimeStatus.buildId}</code></div>
          {runtimeStatus.buildId !== studioBuild.buildId && <div className="wf-banner warn" role="status">工作台與背景服務版本不同，請重新載入 Favorsite 並重開工作台。</div>}
          <div className={`wf-banner ${runtimeStatus.semanticModel.state === 'ready' ? 'ok' : 'warn'}`} role="status"><span>{runtimeStatus.semanticModel.reason}</span></div>
          <div className="wf-muted">語意模型 {runtimeStatus.semanticModel.modelId} · 首次查詢時載入</div>
        </>}
      </section>

      <section className="section-box">
        <div className="section-title-group">
          <span className="icon-circle primary">
            <IconSparkles size={18} />
          </span>
          <h2 className="section-title">
            AI 整理引擎
          </h2>
        </div>
        <p className="wf-muted" style={{ margin: 0 }}>
          可以使用桌面 Chrome 內建的 Gemini Nano、本機 Transformers.js 語意分類，或直接使用離線規則。
        </p>

        <div className="wf-banner" role="status" style={{ boxShadow: 'none' }}>
          <div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <strong>Gemini Nano 狀態</strong>
              <span
                className={`wf-badge ${promptApiStatus?.supported ? 'ok' : 'warn'}`}
              >
                {promptApiStatus ? promptApiStatus.availability : '偵測中…'}
              </span>
            </div>
            <div className="wf-muted" style={{ marginTop: 4 }}>
              {promptApiStatus?.reason ?? '正在檢查 Chrome 內建模型可用性…'}
            </div>
          </div>
          <button
            type="button"
            className="surface-btn"
            onClick={() => void onRefreshPromptApiStatus()}
          >
            <IconSync size={15} />
            重新偵測
          </button>
        </div>

        <div className="form-field">
          <label htmlFor="ai-provider">預設整理引擎策略</label>
          <select
            id="ai-provider"
            value={aiProvider}
            onChange={(e) =>
              setAiProvider(e.target.value as AiProviderPreference)
            }
          >
            <option value="auto">
              自動（推薦）：Chrome 內建 AI → 通用 AI API（若已啟用）→ 本機離線規則
            </option>
            <option value="chrome-prompt-api">
              Chrome Prompt API（Gemini Nano · 不支援時降級本機離線規則）
            </option>
            <option value="generic-api">通用 AI API（不支援時降級本機離線規則）</option>
            <option value="transformers-js" disabled={runtimeStatus?.semanticModel.state !== 'ready'}>本機語意分類（Transformers.js）</option>
            <option value="rule">一律使用本機離線規則（不呼叫 AI）</option>
          </select>
        </div>

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <input
            type="checkbox"
            checked={includePath}
            onChange={(e) => setIncludePath(e.target.checked)}
          />
          允許本機模型分析裁剪後的 URL 路徑。Query、fragment 與憑證會先排除。
        </label>
      </section>

      <GenericAiSettings onChanged={() => void refreshPublicOrigins()} />

      <McpSettings folders={folders} />

      <section className="section-box" aria-labelledby="settings-webmcp">
        <div className="section-title-group">
          <h2 id="settings-webmcp" className="section-title">WebMCP（實驗性）</h2>
          <span className={`wf-badge ${webMcp?.status === 'registered' ? 'ok-solid' : webMcp?.status === 'error' ? 'warn' : ''}`}>
            {webMcp?.status === 'registered'
              ? '已註冊'
              : webMcp?.status === 'error'
                ? '註冊失敗'
                : webMcp?.status === 'registering'
                  ? '註冊中'
                  : webMcp?.support === 'unsupported'
                    ? '瀏覽器不支援'
                    : '關閉'}
          </span>
        </div>
        <p className="wf-muted" style={{ margin: 0 }}>
          讓瀏覽器內建的 AI 代理在這個工作台頁面開著時，呼叫唯讀工具 <code>search_bookmarks</code> 搜尋你的書籤（標題、網址、資料夾、標籤）。
          不能修改書籤；關掉工作台或取消勾選就會移除。這是原型，用來確認代理能否看到擴充功能頁面上的工具。
        </p>
        <label className="choice-inline" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <input
            type="checkbox"
            checked={uiPrefs.webMcpEnabled}
            onChange={(e) => void updateUiPrefs({ webMcpEnabled: e.target.checked })}
          />
          在工作台頁面提供 WebMCP 搜尋工具
        </label>
        {uiPrefs.webMcpEnabled && webMcp?.support === 'unsupported' && (
          <div className="wf-banner warn" role="status">
            <span>這個 Chrome 沒有 <code>document.modelContext</code>。WebMCP 仍在 origin trial，需要較新版本的 Chrome 並開啟對應實驗功能。</span>
          </div>
        )}
        {webMcp?.status === 'error' && (
          <div className="wf-banner danger" role="alert">
            <span>註冊失敗：{webMcp.error}</span>
          </div>
        )}
      </section>

      <section className="section-box">
        <div className="section-title-group">
          <span className="icon-circle neutral">
            <IconHistory size={17} />
          </span>
          <h2 className="section-title">備份保留與本機索引</h2>
        </div>
        <div className="form-field">
          <label htmlFor="retention-count">本機快照保留數量上限</label>
          <input
            id="retention-count"
            type="number"
            min={5}
            max={200}
            value={retention}
            onChange={(e) => setRetention(Number(e.target.value) || 30)}
            style={{ maxWidth: 140 }}
          />
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              setErrorMsg(null);
              void onSaveSettings({
                ...settings,
                aiProvider,
                includePathInAi: includePath,
                backupRetentionCount: Math.max(5, retention),
              })
                .then(() => setStatusMsg('設定已儲存。'))
                .catch((err) =>
                  setErrorMsg(err instanceof Error ? err.message : String(err)),
                );
            }}
          >
            儲存設定
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setErrorMsg(null);
              void onRebuildIndex()
                .then(() => setStatusMsg('已依最新 Chrome 書籤樹重建本機索引。'))
                .catch((err) =>
                  setErrorMsg(err instanceof Error ? err.message : String(err)),
                );
            }}
          >
            重建本機索引
          </button>
        </div>
      </section>

      <section className="section-box">
        <div className="section-title-group">
          <span className="icon-circle secondary">
            <IconShield size={17} />
          </span>
          <h2 className="section-title">權限與隱私摘要</h2>
        </div>
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          <li>
            <strong>必要權限 — bookmarks</strong>：直接讀取與整理目前 Chrome
            設定檔的原生書籤樹。
          </li>
          <li>
            <strong>Chrome 內建 AI（Gemini Nano）</strong>：使用瀏覽器原生{' '}
            <code>LanguageModel</code> API，全程本機運算、無需額外權限與網路請求。
          </li>
          <li>
            <strong>通用 AI API（預設關閉）</strong>：啟用後只對你填寫的端點網域申請連線權限。
            使用雲端端點時，範圍內書籤的標題、網域、既有標籤與資料夾名稱會送到該端點，方案上會標示「資料會離開裝置」。
          </li>
          <li>
            <strong>
              選用主機權限 — 已授權之公開網站 ({grantedPublicOrigins.length} 個)
            </strong>
            ：僅於使用者執行「檢查失效連結」時依所選書籤網域申請，可隨時全部撤回。
          </li>
          <li>
            <strong>本機資料儲存</strong>：標籤、快照、方案與執行紀錄僅存於本機
            IndexedDB，不傳送任何外部遙測。
          </li>
        </ul>
        {grantedPublicOrigins.length > 0 && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              marginTop: 8,
            }}
          >
            <div className="wf-mono wf-muted" style={{ wordBreak: 'break-all' }}>
              {grantedPublicOrigins.join(', ')}
            </div>
            <div>
              <button
                type="button"
                className="danger sm"
                onClick={() => {
                  void (async () => {
                    await chrome.permissions.remove({
                      origins: grantedPublicOrigins,
                    });
                    await refreshPublicOrigins();
                    setStatusMsg('已撤回所有公開網站的失效連結檢查權限。');
                  })();
                }}
              >
                撤回所有失效連結檢查網站權限
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
