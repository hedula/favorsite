import { describe, expect, it } from 'vitest';
import type { BookmarkProjection } from '@/core/types';
import {
  buildSearchBookmarksTool,
  detectWebMcp,
  registerWebMcpTools,
  runSearchBookmarksTool,
  WEBMCP_MAX_RESULTS,
  type ModelContextLike,
  type WebMcpToolDescriptor,
} from '@/core/webmcp';

function bm(nodeId: string, url: string | undefined, extra: Partial<BookmarkProjection> = {}): BookmarkProjection {
  return {
    profileKey: 'p',
    nodeId,
    parentId: '1',
    index: 0,
    title: `Title ${nodeId}`,
    url,
    domain: url ? new URL(url).hostname : '',
    isFolder: false,
    isSystemFolder: false,
    writable: true,
    canAddChild: false,
    path: '書籤列 / Docs',
    childCount: 0,
    ...extra,
  };
}

describe('WebMCP search_bookmarks tool', () => {
  const items = [
    bm('1', 'https://developers.cloudflare.com/kv/'),
    bm('2', 'javascript:alert(1)'),
    bm('3', undefined, { isFolder: true }),
    ...Array.from({ length: 40 }, (_, i) => bm(`x${i}`, `https://example.com/${i}`)),
  ];

  it('returns errors as values for a missing query', () => {
    expect(runSearchBookmarksTool({}, () => items)).toEqual({ error: expect.stringContaining('query') });
    expect(runSearchBookmarksTool(null, () => items).error).toBeDefined();
    expect(runSearchBookmarksTool({ query: '   ' }, () => items).error).toBeDefined();
  });

  it('keeps only http(s) bookmarks, clamps the limit, and includes tags', () => {
    let seen = '';
    const out = runSearchBookmarksTool(
      { query: '  kv  ', limit: 999 },
      (q) => {
        seen = q;
        return items;
      },
      (id) => (id === '1' ? ['cloudflare'] : []),
    );
    expect(seen).toBe('kv');
    expect(out.total).toBe(41);
    expect(out.results).toHaveLength(WEBMCP_MAX_RESULTS);
    expect(out.results?.[0]).toEqual({
      title: 'Title 1',
      url: 'https://developers.cloudflare.com/kv/',
      domain: 'developers.cloudflare.com',
      folder: '書籤列 / Docs',
      tags: ['cloudflare'],
    });
    expect(out.results?.some((r) => r.url.startsWith('javascript:'))).toBe(false);
    expect(runSearchBookmarksTool({ query: 'a', limit: 0 }, () => items).results).toHaveLength(1);
    expect(runSearchBookmarksTool({ query: 'a' }, () => items).results).toHaveLength(10);
  });

  it('describes itself as read-only with a valid name and object schema', async () => {
    const tool = buildSearchBookmarksTool(() => {
      throw new Error('index gone');
    });
    expect(tool.name).toMatch(/^[A-Za-z0-9_.-]{1,128}$/);
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, untrustedContentHint: true });
    expect(tool.inputSchema).toMatchObject({ type: 'object', required: ['query'] });
    expect(await tool.execute({ query: 'x' })).toEqual({ error: 'Search failed: index gone' });
  });
});

describe('WebMCP registration', () => {
  it('is unsupported without document.modelContext', async () => {
    expect(detectWebMcp({} as Document)).toBe('unsupported');
    expect(detectWebMcp({ modelContext: { registerTool: () => undefined } } as unknown as Document)).toBe('supported');
  });

  it('registers with an AbortSignal and unregisters on dispose', async () => {
    const registered: Array<{ tool: WebMcpToolDescriptor; signal?: AbortSignal }> = [];
    const ctx: ModelContextLike = {
      registerTool: async (tool, options) => void registered.push({ tool, signal: options?.signal }),
    };
    const result = await registerWebMcpTools({ search: () => [], modelContext: ctx });
    expect(result && 'tools' in result && result.tools).toEqual(['search_bookmarks']);
    expect(registered[0].tool.name).toBe('search_bookmarks');
    expect(registered[0].signal?.aborted).toBe(false);
    if (result && 'dispose' in result) result.dispose();
    expect(registered[0].signal?.aborted).toBe(true);
  });

  it('reports a registration failure instead of throwing', async () => {
    const ctx: ModelContextLike = {
      registerTool: async () => {
        throw new DOMException('not allowed here', 'NotAllowedError');
      },
    };
    expect(await registerWebMcpTools({ search: () => [], modelContext: ctx })).toEqual({
      error: 'NotAllowedError: not allowed here',
    });
  });
});
