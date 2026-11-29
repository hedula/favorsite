/**
 * Optional OpenAI-compatible chat-completions engine (decision supersedes rec_006).
 *
 * Off by default. The endpoint's origin is granted at runtime through
 * optional_host_permissions; the key lives in chrome.storage (local or session,
 * never sync). Requests run in the service worker, so the key never travels in
 * runtime messages. Only the sanitized AI batch is sent.
 */
import {
  buildOrganizerSystemPrompt,
  parseAndMapAiResponse,
  PLAN_RESPONSE_JSON_SCHEMA,
  type AiPlanResult,
  type PreparedAiBatch,
} from './ai-schema';
import { isTagOnlyInstruction } from './planner';

export type GenericAiKeyStorage = 'local' | 'session';

export interface GenericAiConfig {
  enabled: boolean;
  /** Base URL such as https://api.openai.com/v1 or http://localhost:11434/v1 */
  baseUrl: string;
  model: string;
  keyStorage: GenericAiKeyStorage;
}

export const DEFAULT_GENERIC_AI_CONFIG: GenericAiConfig = {
  enabled: false,
  baseUrl: '',
  model: '',
  keyStorage: 'session',
};

export const GENERIC_AI_CONFIG_KEY = 'favorsite.genericAi';
export const GENERIC_AI_SECRET_KEY = 'favorsite.genericAi.apiKey';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export interface ParsedEndpoint {
  /** Normalized base URL without a trailing slash or /chat/completions */
  baseUrl: string;
  completionsUrl: string;
  /** Host permission pattern, e.g. https://api.example.com/* (match patterns ignore ports) */
  originPattern: string;
  host: string;
  isLocal: boolean;
}

/** Validates a user-entered endpoint. Cloud endpoints must use https so the key is never sent in clear. */
export function parseGenericAiEndpoint(input: string): ParsedEndpoint {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('端點網址格式不正確，例如 https://api.openai.com/v1。');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('端點只能使用 http 或 https。');
  }
  if (url.username || url.password) {
    throw new Error('端點網址不能包含帳號或密碼，金鑰請填在「API 金鑰」欄位。');
  }
  const hostname = url.hostname.toLowerCase();
  const isLocal = LOCAL_HOSTS.has(hostname) || hostname.endsWith('.localhost');
  if (!isLocal && url.protocol !== 'https:') {
    throw new Error('雲端端點必須使用 https，避免金鑰與書籤資料以明文傳送。');
  }
  url.search = '';
  url.hash = '';
  const path = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  const baseUrl = `${url.origin}${path}`;
  return {
    baseUrl,
    completionsUrl: `${baseUrl}/chat/completions`,
    originPattern: `${url.protocol}//${url.hostname}/*`,
    host: url.host,
    isLocal,
  };
}

export function normalizeGenericAiConfig(raw: unknown): GenericAiConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<GenericAiConfig>;
  return {
    enabled: r.enabled === true,
    baseUrl: typeof r.baseUrl === 'string' ? r.baseUrl.trim().slice(0, 500) : '',
    model: typeof r.model === 'string' ? r.model.trim().slice(0, 200) : '',
    keyStorage: r.keyStorage === 'local' ? 'local' : 'session',
  };
}

function storageArea(kind: GenericAiKeyStorage): chrome.storage.StorageArea {
  return kind === 'local' ? chrome.storage.local : chrome.storage.session;
}

export async function loadGenericAiConfig(): Promise<GenericAiConfig> {
  try {
    const got = await chrome.storage.local.get(GENERIC_AI_CONFIG_KEY);
    return normalizeGenericAiConfig(got[GENERIC_AI_CONFIG_KEY]);
  } catch {
    return { ...DEFAULT_GENERIC_AI_CONFIG };
  }
}

export async function loadGenericAiKey(kind: GenericAiKeyStorage): Promise<string> {
  try {
    const got = await storageArea(kind).get(GENERIC_AI_SECRET_KEY);
    const value = got[GENERIC_AI_SECRET_KEY];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/**
 * Saves the config. `apiKey` undefined keeps the stored key (moving it if the storage
 * kind changed); an empty string removes it. The key is only ever kept in one area.
 */
export async function saveGenericAiConfig(
  config: GenericAiConfig,
  apiKey?: string,
): Promise<void> {
  const next = normalizeGenericAiConfig(config);
  const other: GenericAiKeyStorage = next.keyStorage === 'local' ? 'session' : 'local';
  const key = apiKey ?? ((await loadGenericAiKey(next.keyStorage)) || (await loadGenericAiKey(other)));
  await chrome.storage.local.set({ [GENERIC_AI_CONFIG_KEY]: next });
  await storageArea(other).remove(GENERIC_AI_SECRET_KEY);
  if (key) {
    await storageArea(next.keyStorage).set({ [GENERIC_AI_SECRET_KEY]: key.trim() });
  } else {
    await storageArea(next.keyStorage).remove(GENERIC_AI_SECRET_KEY);
  }
}

export interface ResolvedGenericAi {
  config: GenericAiConfig;
  endpoint: ParsedEndpoint;
  apiKey: string;
}

export type GenericAiReadiness =
  | { ready: true; resolved: ResolvedGenericAi }
  | { ready: false; reason: string };

/** Everything needed before a request: enabled, valid endpoint, model, and a granted origin. */
export async function resolveGenericAi(
  hasPermission: (pattern: string) => Promise<boolean> = (pattern) =>
    chrome.permissions.contains({ origins: [pattern] }),
): Promise<GenericAiReadiness> {
  const config = await loadGenericAiConfig();
  if (!config.enabled) return { ready: false, reason: '通用 AI API 未啟用。' };
  let endpoint: ParsedEndpoint;
  try {
    endpoint = parseGenericAiEndpoint(config.baseUrl);
  } catch (err) {
    return { ready: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (!config.model) return { ready: false, reason: '通用 AI API 尚未填寫模型名稱。' };
  if (!(await hasPermission(endpoint.originPattern))) {
    return { ready: false, reason: `尚未授權連線到 ${endpoint.host}，請到設定頁按「儲存並授權」。` };
  }
  return { ready: true, resolved: { config, endpoint, apiKey: await loadGenericAiKey(config.keyStorage) } };
}

export function describeEndpointError(status: number, host: string): string {
  if (status === 401 || status === 403) {
    return `${host} 拒絕請求（HTTP ${status}）：金鑰錯誤，或本機伺服器未允許擴充功能來源（Ollama 需設定 OLLAMA_ORIGINS=chrome-extension://*）。`;
  }
  if (status === 404) return `${host} 找不到 chat/completions 端點或模型（HTTP 404）。`;
  if (status === 429) return `${host} 回報請求過多或額度不足（HTTP 429）。`;
  return `${host} 回應 HTTP ${status}。`;
}

export async function requestGenericAiPlan(params: {
  resolved: ResolvedGenericAi;
  instruction: string;
  batch: PreparedAiBatch;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<AiPlanResult> {
  const { resolved, instruction, batch, fetchImpl = fetch, timeoutMs = 60_000 } = params;
  const { endpoint, config, apiKey } = resolved;
  const userPayload = JSON.stringify({
    instruction: instruction.trim(),
    newFolderParentId: batch.newFolderParentId,
    allowedOperations: isTagOnlyInstruction(instruction) ? ['addTag'] : undefined,
    existingFolders: batch.folders,
    bookmarks: batch.bookmarks,
  });
  const baseBody = {
    model: config.model,
    temperature: 0.2,
    messages: [
      { role: 'system', content: buildOrganizerSystemPrompt() },
      { role: 'user', content: userPayload },
    ],
  };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const post = (body: object) =>
    fetchImpl(endpoint.completionsUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });

  try {
    // strict:false because OpenAI's strict mode requires every property to be listed as required.
    let res = await post({
      ...baseBody,
      response_format: {
        type: 'json_schema',
        json_schema: { ...PLAN_RESPONSE_JSON_SCHEMA, strict: false },
      },
    });
    // Some compatible servers reject json_schema; retry once relying on the prompt alone.
    if (res.status === 400 || res.status === 422) {
      res = await post(baseBody);
    }
    if (!res.ok) throw new Error(describeEndpointError(res.status, endpoint.host));
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error(`${endpoint.host} 未回傳有效內容。`);
    }
    return parseAndMapAiResponse(content, batch);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`${endpoint.host} 回應逾時。`);
    }
    if (err instanceof TypeError) {
      throw new Error(`無法連線到 ${endpoint.host}（${err.message}）。`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
