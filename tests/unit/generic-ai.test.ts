import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orchestrateOrganizePlan } from '@/core/ai-orchestrator';
import { buildProjections } from '@/core/bookmark-engine';
import {
  GENERIC_AI_CONFIG_KEY,
  GENERIC_AI_SECRET_KEY,
  loadGenericAiKey,
  normalizeGenericAiConfig,
  parseGenericAiEndpoint,
  resolveGenericAi,
  saveGenericAiConfig,
  type GenericAiReadiness,
} from '@/core/generic-ai';
import { createDefaultSettings } from '@/core/store';
import type { PlanScope } from '@/core/types';
import { MockChromeBookmarks } from './mock-bookmarks';

function memoryArea() {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (key: string) => (data.has(key) ? { [key]: data.get(key) } : {}),
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) data.set(k, v);
    },
    remove: async (key: string) => void data.delete(key),
  };
}

describe('generic AI endpoint parsing', () => {
  it('normalizes a cloud base URL and derives a port-free origin pattern', () => {
    const e = parseGenericAiEndpoint(' https://api.example.com/v1/chat/completions/?x=1#y ');
    expect(e).toEqual({
      baseUrl: 'https://api.example.com/v1',
      completionsUrl: 'https://api.example.com/v1/chat/completions',
      originPattern: 'https://api.example.com/*',
      host: 'api.example.com',
      isLocal: false,
    });
  });

  it('allows plain http only for local endpoints', () => {
    expect(parseGenericAiEndpoint('http://localhost:11434/v1')).toMatchObject({
      originPattern: 'http://localhost/*',
      host: 'localhost:11434',
      isLocal: true,
    });
    expect(parseGenericAiEndpoint('http://127.0.0.1:1234/v1').isLocal).toBe(true);
    expect(() => parseGenericAiEndpoint('http://api.example.com/v1')).toThrow(/https/);
    expect(() => parseGenericAiEndpoint('https://user:pw@api.example.com/v1')).toThrow(/帳號或密碼/);
    expect(() => parseGenericAiEndpoint('ftp://api.example.com')).toThrow();
    expect(() => parseGenericAiEndpoint('not a url')).toThrow();
  });

  it('defaults to disabled with session-only key storage', () => {
    expect(normalizeGenericAiConfig(undefined)).toEqual({
      enabled: false,
      baseUrl: '',
      model: '',
      keyStorage: 'session',
    });
    expect(normalizeGenericAiConfig({ enabled: 'yes', keyStorage: 'sync' })).toMatchObject({
      enabled: false,
      keyStorage: 'session',
    });
  });
});

describe('generic AI config storage', () => {
  let local: ReturnType<typeof memoryArea>;
  let session: ReturnType<typeof memoryArea>;

  beforeEach(() => {
    local = memoryArea();
    session = memoryArea();
    vi.stubGlobal('chrome', { storage: { local, session } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the key in exactly one area and moves it when the storage kind changes', async () => {
    const config = { enabled: true, baseUrl: 'https://api.example.com/v1', model: 'm', keyStorage: 'session' as const };
    await saveGenericAiConfig(config, 'sk-test');
    expect(session.data.get(GENERIC_AI_SECRET_KEY)).toBe('sk-test');
    expect(local.data.has(GENERIC_AI_SECRET_KEY)).toBe(false);
    expect(local.data.get(GENERIC_AI_CONFIG_KEY)).not.toHaveProperty('apiKey');

    await saveGenericAiConfig({ ...config, keyStorage: 'local' });
    expect(local.data.get(GENERIC_AI_SECRET_KEY)).toBe('sk-test');
    expect(session.data.has(GENERIC_AI_SECRET_KEY)).toBe(false);

    await saveGenericAiConfig({ ...config, keyStorage: 'local' }, '');
    expect(await loadGenericAiKey('local')).toBe('');
  });

  it('is not ready until enabled, configured, and the origin is granted', async () => {
    expect(await resolveGenericAi(async () => true)).toMatchObject({ ready: false });
    await saveGenericAiConfig({ enabled: true, baseUrl: 'https://api.example.com/v1', model: 'm', keyStorage: 'session' }, 'k');
    const denied = await resolveGenericAi(async () => false);
    expect(denied).toMatchObject({ ready: false });
    expect(!denied.ready && denied.reason).toContain('api.example.com');
    const granted = await resolveGenericAi(async (pattern) => pattern === 'https://api.example.com/*');
    expect(granted).toMatchObject({ ready: true, resolved: { apiKey: 'k', endpoint: { host: 'api.example.com' } } });
  });
});

describe('engine order with the generic API', () => {
  async function setup() {
    const mock = new MockChromeBookmarks();
    const inbox = await mock.create({ parentId: '1', title: 'Inbox' });
    await mock.create({ parentId: inbox.id, title: 'Cloudflare Workers KV Docs', url: 'https://developers.cloudflare.com/kv/' });
    await mock.create({ parentId: inbox.id, title: 'Cloudflare R2 Storage', url: 'https://developers.cloudflare.com/r2/' });
    const flattened = buildProjections(await mock.getTree(), 'prof_g');
    const scope: PlanScope = { type: 'folder', folderId: inbox.id, targetFolderIds: [inbox.id] };
    return { inbox, flattened, scope };
  }

  function ready(baseUrl: string): GenericAiReadiness {
    return {
      ready: true,
      resolved: {
        config: { enabled: true, baseUrl, model: 'test-model', keyStorage: 'session' },
        endpoint: parseGenericAiEndpoint(baseUrl),
        apiKey: 'sk-test',
      },
    };
  }

  function fakeFetch(calls: Array<{ url: string; body: any; headers: Record<string, string> }>, firstStatus = 200) {
    return (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url, body, headers: init.headers as Record<string, string> });
      if (calls.length === 1 && firstStatus !== 200) return new Response('bad', { status: firstStatus });
      const payload = JSON.parse(body.messages[1].content);
      const content = JSON.stringify({
        operations: [
          { type: 'createFolder', tempFolderId: 't_kv', parentId: payload.newFolderParentId, title: 'KV', reason: 'kv' },
          { type: 'createFolder', tempFolderId: 't_r2', parentId: payload.newFolderParentId, title: 'R2', reason: 'r2' },
          { type: 'moveBookmark', nodeId: 'b1', toTempFolderId: 't_kv', reason: 'kv' },
          { type: 'moveBookmark', nodeId: 'b2', toTempFolderId: 't_r2', reason: 'r2' },
        ],
      });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    }) as unknown as typeof fetch;
  }

  it('falls through Prompt API to a cloud endpoint, sends only the sanitized batch, and marks egress', async () => {
    const { inbox, flattened, scope } = await setup();
    const calls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
    const plan = await orchestrateOrganizePlan({
      preferredProvider: 'auto',
      flattened,
      scope,
      instruction: '依 KV、R2 分類',
      metadataByNodeId: new Map(),
      profileKey: 'prof_g',
      snapshotId: 'snap_g',
      baseParentId: inbox.id,
      settings: createDefaultSettings('prof_g'),
      lmGlobal: undefined,
      genericAi: ready('https://api.example.com/v1'),
      genericAiFetch: fakeFetch(calls),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.example.com/v1/chat/completions');
    expect(calls[0].headers.authorization).toBe('Bearer sk-test');
    expect(calls[0].body.model).toBe('test-model');
    expect(calls[0].body.response_format.json_schema.strict).toBe(false);
    const sent = calls[0].body.messages[1].content as string;
    expect(sent).toContain('developers.cloudflare.com');
    expect(sent).not.toContain('https://developers.cloudflare.com/kv/');
    expect(plan.source).toBe('generic-api');
    expect(plan.fallbackFrom).toBe('chrome-prompt-api');
    expect(plan.egressHost).toBe('api.example.com');
    expect(plan.warnings.some((w) => w.startsWith('資料會離開裝置'))).toBe(true);
    expect(plan.operations.filter((o) => o.type === 'moveBookmark')).toHaveLength(2);
  });

  it('retries without response_format when the server rejects it, and local endpoints carry no egress mark', async () => {
    const { inbox, flattened, scope } = await setup();
    const calls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
    const plan = await orchestrateOrganizePlan({
      preferredProvider: 'generic-api',
      flattened,
      scope,
      instruction: '依 KV、R2 分類',
      metadataByNodeId: new Map(),
      profileKey: 'prof_g',
      snapshotId: 'snap_g2',
      baseParentId: inbox.id,
      settings: createDefaultSettings('prof_g'),
      genericAi: ready('http://localhost:11434/v1'),
      genericAiFetch: fakeFetch(calls, 400),
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].body.response_format).toBeUndefined();
    expect(plan.source).toBe('generic-api');
    expect(plan.egressHost).toBeUndefined();
    expect(plan.fallbackFrom).toBeUndefined();
    expect(plan.warnings.some((w) => w.startsWith('資料會離開裝置'))).toBe(false);
  });

  it('degrades to rules with a reason (still marking egress) when the endpoint fails, and skips it silently in auto mode when disabled', async () => {
    const { inbox, flattened, scope } = await setup();
    const failing = (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch;
    const base = {
      flattened,
      scope,
      instruction: '依 KV、R2 分類',
      metadataByNodeId: new Map(),
      profileKey: 'prof_g',
      snapshotId: 'snap_g3',
      baseParentId: inbox.id,
      settings: createDefaultSettings('prof_g'),
    };
    const failed = await orchestrateOrganizePlan({
      ...base,
      preferredProvider: 'generic-api',
      genericAi: ready('https://api.example.com/v1'),
      genericAiFetch: failing,
    });
    expect(failed.source).toBe('rule');
    expect(failed.fallbackFrom).toBe('generic-api');
    expect(failed.egressHost).toBe('api.example.com');
    expect(failed.warnings.some((w) => w.includes('HTTP 401'))).toBe(true);

    const auto = await orchestrateOrganizePlan({
      ...base,
      preferredProvider: 'auto',
      lmGlobal: undefined,
      genericAi: { ready: false, reason: '通用 AI API 未啟用。' },
    });
    expect(auto.source).toBe('rule');
    expect(auto.warnings.some((w) => w.includes('通用 AI API'))).toBe(false);
  });
});
