import { useCallback, useEffect, useState } from 'react';

export type DeployViewMode = 'grid' | 'list';

const PINNED_GAMES_STORAGE_KEY = 'serverforge.ui.pinnedGames';
const PINNED_GAMES_SYNC_EVENT = 'sf-pinned-games-change';

const VIEW_MODE_STORAGE_KEY = 'serverforge.ui.deployViewMode';
const VIEW_MODE_SYNC_EVENT = 'sf-deploy-view-mode-change';

function readStoredPinnedGames(): string[] {
  try {
    const raw = window.localStorage.getItem(PINNED_GAMES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0))
    );
  } catch {
    return [];
  }
}

function writeStoredPinnedGames(keys: readonly string[]): void {
  try {
    window.localStorage.setItem(PINNED_GAMES_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // ignore storage errors in private browsing
  }
  window.dispatchEvent(new Event(PINNED_GAMES_SYNC_EVENT));
}

/**
 * Persists user-pinned deploy tile keys in browser localStorage with live cross-tab sync.
 */
export function usePinnedGames(): {
  pinnedKeys: ReadonlySet<string>;
  isPinned: (tileKey: string) => boolean;
  togglePin: (tileKey: string) => void;
} {
  const [list, setList] = useState<string[]>(() => readStoredPinnedGames());

  useEffect(() => {
    const onSync = () => setList(readStoredPinnedGames());
    window.addEventListener(PINNED_GAMES_SYNC_EVENT, onSync);
    window.addEventListener('storage', onSync);
    return () => {
      window.removeEventListener(PINNED_GAMES_SYNC_EVENT, onSync);
      window.removeEventListener('storage', onSync);
    };
  }, []);

  const togglePin = useCallback((tileKey: string) => {
    const current = readStoredPinnedGames();
    const next = current.includes(tileKey) ? current.filter((k) => k !== tileKey) : [...current, tileKey];
    setList(next);
    writeStoredPinnedGames(next);
  }, []);

  const pinnedKeys = new Set(list);
  const isPinned = useCallback((tileKey: string) => pinnedKeys.has(tileKey), [list]);

  return { pinnedKeys, isPinned, togglePin };
}

function readStoredViewMode(): DeployViewMode {
  try {
    const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    return raw === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

/**
 * Persists the One-Click Deploy gallery layout preference (`grid` or `list`) in localStorage.
 */
export function useDeployViewMode(): [DeployViewMode, (next: DeployViewMode) => void] {
  const [mode, setModeState] = useState<DeployViewMode>(() => readStoredViewMode());

  useEffect(() => {
    const onSync = () => setModeState(readStoredViewMode());
    window.addEventListener(VIEW_MODE_SYNC_EVENT, onSync);
    window.addEventListener('storage', onSync);
    return () => {
      window.removeEventListener(VIEW_MODE_SYNC_EVENT, onSync);
      window.removeEventListener('storage', onSync);
    };
  }, []);

  const setMode = useCallback((next: DeployViewMode) => {
    setModeState(next);
    try {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, next);
    } catch {
      // ignore storage errors in private browsing
    }
    window.dispatchEvent(new Event(VIEW_MODE_SYNC_EVENT));
  }, []);

  return [mode, setMode];
}
