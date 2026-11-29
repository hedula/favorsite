import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { BookmarkSearchIndex } from '@/core/search';
import { loadUiPrefs, normalizeUiPrefs, UI_PREFS_KEY } from '@/core/ui-prefs';
import { detectWebMcp, registerWebMcpTools, type WebMcpSupport } from '@/core/webmcp';

export interface WebMcpState {
  support: WebMcpSupport;
  enabled: boolean;
  status: 'off' | 'unsupported' | 'registering' | 'registered' | 'error';
  tools: string[];
  error?: string;
}

/**
 * Registers the WebMCP prototype tools on this studio page while the experimental
 * preference is on, and unregisters them (AbortSignal) when it is turned off or the page closes.
 */
export function useWebMcp(
  searchIndexRef: MutableRefObject<BookmarkSearchIndex>,
  tagsOf: (nodeId: string) => string[],
): WebMcpState {
  const support = detectWebMcp();
  const [enabled, setEnabled] = useState(false);
  const [state, setState] = useState<Omit<WebMcpState, 'support' | 'enabled'>>({ status: 'off', tools: [] });
  const tagsRef = useRef(tagsOf);
  tagsRef.current = tagsOf;

  useEffect(() => {
    void loadUiPrefs().then((prefs) => setEnabled(prefs.webMcpEnabled));
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[UI_PREFS_KEY]) {
        setEnabled(normalizeUiPrefs(changes[UI_PREFS_KEY].newValue).webMcpEnabled);
      }
    };
    try {
      chrome.storage.onChanged.addListener(onChanged);
      return () => chrome.storage.onChanged.removeListener(onChanged);
    } catch {
      return undefined;
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setState({ status: 'off', tools: [] });
      return;
    }
    if (support !== 'supported') {
      setState({ status: 'unsupported', tools: [] });
      return;
    }
    let cancelled = false;
    let dispose: (() => void) | undefined;
    setState({ status: 'registering', tools: [] });
    void registerWebMcpTools({
      search: (query) => searchIndexRef.current.search({ query }),
      tagsOf: (nodeId) => tagsRef.current(nodeId),
    }).then((result) => {
      if (!result) {
        if (!cancelled) setState({ status: 'unsupported', tools: [] });
      } else if ('error' in result) {
        if (!cancelled) setState({ status: 'error', tools: [], error: result.error });
      } else if (cancelled) {
        result.dispose();
      } else {
        dispose = result.dispose;
        setState({ status: 'registered', tools: result.tools });
      }
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [enabled, support, searchIndexRef]);

  return { support, enabled, ...state };
}
