/**
 * Experimental WebMCP prototype (v2 proposal step 5).
 *
 * Registers a single read-only `search_bookmarks` tool on the full-page studio through
 * `document.modelContext.registerTool()`. The open question this prototype answers is
 * whether a browser agent can discover tools on a chrome-extension:// page at all; if it
 * cannot, external access stays with the desktop MCP bridge.
 *
 * Off by default. Cleanup is AbortSignal-based (unregisterTool no longer exists).
 * Thrown errors are not forwarded to agents, so failures are returned as values.
 * Minimal local types are used instead of the webmcp-types package to avoid a dependency
 * for an origin-trial API that is still changing.
 */
import type { BookmarkProjection } from './types';

export const WEBMCP_SEARCH_TOOL = 'search_bookmarks';
export const WEBMCP_MAX_RESULTS = 25;

export interface WebMcpToolDescriptor {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; untrustedContentHint?: boolean; consequentialHint?: boolean };
  execute: (input: unknown, ctx?: { signal?: AbortSignal }) => unknown | Promise<unknown>;
}

export interface ModelContextLike {
  registerTool(tool: WebMcpToolDescriptor, options?: { signal?: AbortSignal }): Promise<unknown> | unknown;
}

export type WebMcpSupport = 'supported' | 'unsupported';

export function getModelContext(doc: Document | undefined = globalThis.document): ModelContextLike | undefined {
  if (!doc || !('modelContext' in doc)) return undefined;
  const ctx = (doc as unknown as { modelContext?: ModelContextLike }).modelContext;
  return ctx && typeof ctx.registerTool === 'function' ? ctx : undefined;
}

export function detectWebMcp(doc?: Document): WebMcpSupport {
  return getModelContext(doc) ? 'supported' : 'unsupported';
}

export interface SearchBookmarksResult {
  results?: Array<{ title: string; url: string; domain: string; folder: string; tags: string[] }>;
  total?: number;
  error?: string;
}

/** Pure handler: validates agent input and shapes results. Only http(s) bookmarks are returned. */
export function runSearchBookmarksTool(
  input: unknown,
  search: (query: string) => BookmarkProjection[],
  tagsOf: (nodeId: string) => string[] = () => [],
): SearchBookmarksResult {
  const raw = (input && typeof input === 'object' ? input : {}) as { query?: unknown; limit?: unknown };
  const query = typeof raw.query === 'string' ? raw.query.trim().slice(0, 200) : '';
  if (!query) {
    return { error: 'query is required. Use words, domain:example.com, or tag:name.' };
  }
  const requested = typeof raw.limit === 'number' && Number.isFinite(raw.limit) ? Math.floor(raw.limit) : 10;
  const limit = Math.min(WEBMCP_MAX_RESULTS, Math.max(1, requested));
  const matches = search(query).filter((b) => !b.isFolder && !!b.url && /^https?:\/\//i.test(b.url));
  return {
    total: matches.length,
    results: matches.slice(0, limit).map((b) => ({
      title: b.title,
      url: b.url!,
      domain: b.domain,
      folder: b.path,
      tags: tagsOf(b.nodeId),
    })),
  };
}

export function buildSearchBookmarksTool(
  search: (query: string) => BookmarkProjection[],
  tagsOf?: (nodeId: string) => string[],
): WebMcpToolDescriptor {
  return {
    name: WEBMCP_SEARCH_TOOL,
    title: 'Search Favorsite bookmarks',
    description:
      'Search the user\'s Chrome bookmarks by keyword (Chinese and English), with optional domain:example.com and tag:name filters. Read-only; returns title, URL, folder path and tags.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords, optionally with domain: or tag: filters.' },
        limit: { type: 'integer', minimum: 1, maximum: WEBMCP_MAX_RESULTS, description: 'Maximum results (default 10).' },
      },
      required: ['query'],
    },
    // Bookmark titles are user/site supplied text, so agents should treat them as untrusted.
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    execute: (input) => {
      try {
        return runSearchBookmarksTool(input, search, tagsOf);
      } catch (err) {
        return { error: `Search failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };
}

/**
 * Registers the prototype tools and returns a disposer. Resolves to null when the page
 * has no document.modelContext. Registration failures are reported, not thrown.
 */
export async function registerWebMcpTools(params: {
  search: (query: string) => BookmarkProjection[];
  tagsOf?: (nodeId: string) => string[];
  modelContext?: ModelContextLike;
}): Promise<{ dispose: () => void; tools: string[] } | { error: string } | null> {
  const ctx = params.modelContext ?? getModelContext();
  if (!ctx) return null;
  const controller = new AbortController();
  try {
    await ctx.registerTool(buildSearchBookmarksTool(params.search, params.tagsOf), { signal: controller.signal });
  } catch (err) {
    controller.abort();
    return { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
  }
  return { dispose: () => controller.abort(), tools: [WEBMCP_SEARCH_TOOL] };
}
