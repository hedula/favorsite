import React, { useEffect, useId, useState } from 'react';
import {
  DEFAULT_GENERIC_AI_CONFIG,
  loadGenericAiConfig,
  loadGenericAiKey,
  parseGenericAiEndpoint,
  saveGenericAiConfig,
  type GenericAiConfig,
  type ParsedEndpoint,
} from '@/core/generic-ai';
import { IconSparkles } from './Icons';

function tryParse(url: string): ParsedEndpoint | null {
  try {
    return parseGenericAiEndpoint(url);
  } catch {
    return null;
  }
}

/** Opt-in OpenAI-compatible endpoint. Off by default; see the decision that supersedes rec_006. */
export function GenericAiSettings({ onChanged }: { onChanged?: () => void }) {
  const id = useId();
  const [config, setConfig] = useState<GenericAiConfig>(DEFAULT_GENERIC_AI_CONFIG);
  const [saved, setSaved] = useState<GenericAiConfig>(DEFAULT_GENERIC_AI_CONFIG);
  const [apiKey, setApiKey] = useState('');
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [granted, setGranted] = useState<boolean | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  const refresh = async () => {
    const next = await loadGenericAiConfig();
    setConfig(next);
    setSaved(next);
    setHasStoredKey(!!(await loadGenericAiKey(next.keyStorage)));
    const endpoint = tryParse(next.baseUrl);
    setGranted(endpoint ? await chrome.permissions.contains({ origins: [endpoint.originPattern] }) : null);
  };

  useEffect(() => {
    void refresh();
  }, []);

  const endpoint = tryParse(config.baseUrl);
  const patch = (p: Partial<GenericAiConfig>) => setConfig((c) => ({ ...c, ...p }));

  const save = (enabled: boolean) => {
    setError(null);
    setStatus(null);
    const next = { ...config, enabled };
    let parsed: ParsedEndpoint | null = null;
    if (enabled) {
      try {
        parsed = parseGenericAiEndpoint(next.baseUrl);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
      if (!next.model.trim()) {
        setError('請填寫模型名稱。');
        return;
      }
    }
    // permissions.request must run inside the click, before any other await.
    const permission = parsed
      ? chrome.permissions.request({ origins: [parsed.originPattern] })
      : Promise.resolve(true);
    void (async () => {
      try {
        const ok = await permission;
        if (!ok) {
          setError(`沒有取得 ${parsed?.host} 的連線權限，通用 AI API 維持關閉。`);
          return;
        }
        await saveGenericAiConfig({ ...next, baseUrl: parsed?.baseUrl ?? next.baseUrl }, apiKey || undefined);
        setApiKey('');
        await refresh();
        setStatus(enabled ? `已啟用，會連到 ${parsed?.host}。` : '已停用通用 AI API。');
        onChanged?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  };

  const disableAndForget = async () => {
    setError(null);
    try {
      const old = tryParse(saved.baseUrl);
      await saveGenericAiConfig({ ...config, enabled: false }, '');
      let revoked = true;
      if (old) {
        try {
          revoked = await chrome.permissions.remove({ origins: [old.originPattern] });
        } catch {
          revoked = false;
        }
      }
      await refresh();
      setStatus(revoked ? '已停用、刪除金鑰並撤回端點權限。' : '已停用並刪除金鑰；端點權限無法撤回，可到 Chrome 擴充功能頁移除。');
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const testConnection = async () => {
    setError(null);
    setStatus(null);
    const target = tryParse(saved.baseUrl);
    if (!target || !saved.enabled) {
      setError('請先儲存並啟用。');
      return;
    }
    setTesting(true);
    try {
      const key = await loadGenericAiKey(saved.keyStorage);
      const res = await fetch(`${target.baseUrl}/models`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        setError(`${target.host} 回應 HTTP ${res.status}。${res.status === 403 ? 'Ollama 需設定 OLLAMA_ORIGINS=chrome-extension://*。' : ''}`);
        return;
      }
      const body = (await res.json().catch(() => null)) as { data?: Array<{ id?: string }> } | null;
      const ids = body?.data?.map((m) => m.id).filter(Boolean) ?? [];
      setStatus(
        ids.length === 0
          ? `已連上 ${target.host}。`
          : ids.includes(saved.model)
            ? `已連上 ${target.host}，找到模型 ${saved.model}。`
            : `已連上 ${target.host}，但模型清單裡沒有 ${saved.model}。`,
      );
    } catch (err) {
      setError(`無法連線到 ${target.host}：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <section className="section-box" aria-labelledby={`${id}-title`}>
      <div className="section-title-group">
        <span className="icon-circle neutral">
          <IconSparkles size={17} />
        </span>
        <h2 id={`${id}-title`} className="section-title">通用 AI API（選用）</h2>
        <span className={`wf-badge ${saved.enabled ? 'ok-solid' : ''}`}>{saved.enabled ? '已啟用' : '關閉'}</span>
      </div>
      <p className="wf-muted" style={{ margin: 0 }}>
        OpenAI 相容的 chat/completions 端點，例如 OpenAI、OpenRouter，或本機的 Ollama、LM Studio。
        「自動」模式只在 Chrome 內建 AI 無法使用時才呼叫它。
      </p>

      <div className="form-field">
        <label htmlFor={`${id}-url`}>端點網址</label>
        <input
          id={`${id}-url`}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://api.openai.com/v1 或 http://localhost:11434/v1"
          value={config.baseUrl}
          onChange={(e) => patch({ baseUrl: e.target.value })}
        />
        {endpoint && (
          <span className="wf-muted">
            {endpoint.isLocal
              ? '本機端點：資料不會離開這台裝置。'
              : `雲端端點：產生方案時，範圍內書籤的標題、網域、既有標籤與資料夾名稱會送到 ${endpoint.host}。`}
          </span>
        )}
      </div>

      <div className="form-field">
        <label htmlFor={`${id}-model`}>模型名稱</label>
        <input
          id={`${id}-model`}
          autoComplete="off"
          spellCheck={false}
          placeholder="gpt-4.1-mini、llama3.1:8b…"
          value={config.model}
          onChange={(e) => patch({ model: e.target.value })}
        />
      </div>

      <div className="form-field">
        <label htmlFor={`${id}-key`}>API 金鑰{endpoint?.isLocal ? '（本機端點通常不需要）' : ''}</label>
        <input
          id={`${id}-key`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={hasStoredKey ? '已儲存金鑰；留空表示沿用' : '未設定'}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
        />
      </div>

      <fieldset className="choice-group">
        <legend>金鑰保存方式</legend>
        <label className="choice">
          <input
            type="radio"
            name={`${id}-keystore`}
            checked={config.keyStorage === 'session'}
            onChange={() => patch({ keyStorage: 'session' })}
          />
          只在這次瀏覽階段保留（關閉 Chrome 後要重新輸入）
        </label>
        <label className="choice">
          <input
            type="radio"
            name={`${id}-keystore`}
            checked={config.keyStorage === 'local'}
            onChange={() => patch({ keyStorage: 'local' })}
          />
          保存在這台裝置
        </label>
      </fieldset>
      <p className="wf-muted" style={{ margin: 0 }}>
        金鑰存在 Chrome 擴充功能儲存區，不會同步到其他裝置，但在磁碟上沒有加密。請使用可限制額度、可隨時撤銷的金鑰。
      </p>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="primary" onClick={() => save(true)}>
          儲存並授權
        </button>
        <button type="button" disabled={!saved.enabled || testing} onClick={() => void testConnection()}>
          {testing ? '測試中…' : '測試連線'}
        </button>
        {saved.enabled && (
          <button type="button" onClick={() => save(false)}>
            停用
          </button>
        )}
        {(saved.enabled || hasStoredKey || granted) && (
          <button type="button" className="danger" onClick={() => void disableAndForget()}>
            停用並刪除金鑰
          </button>
        )}
      </div>
      {saved.enabled && granted === false && (
        <div className="wf-banner warn" role="status"><span>端點權限已被撤回，請再按一次「儲存並授權」。</span></div>
      )}
      {status && <div className="wf-banner ok" role="status"><span>{status}</span></div>}
      {error && <div className="wf-banner danger" role="alert"><span>{error}</span></div>}
    </section>
  );
}
