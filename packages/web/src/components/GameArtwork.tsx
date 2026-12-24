import React, { useCallback, useEffect, useState } from 'react';
import { resolveTemplateBoxArtUrl } from '@serverforge/shared';

const SHOW_BOX_ART_STORAGE_KEY = 'serverforge.ui.showBoxArt';
const BOX_ART_SYNC_EVENT = 'sf-boxart-change';

function readStoredShowBoxArt(): boolean {
  try {
    const raw = window.localStorage.getItem(SHOW_BOX_ART_STORAGE_KEY);
    if (raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

/**
 * Shared preference hook controlling whether online game box art is shown
 * across Deploy, Templates, and Overview pages. Defaults to `true`.
 */
export function useShowBoxArt(): [boolean, (next: boolean) => void] {
  const [showBoxArt, setShowBoxArtState] = useState<boolean>(() => readStoredShowBoxArt());

  useEffect(() => {
    const onSync = () => setShowBoxArtState(readStoredShowBoxArt());
    window.addEventListener(BOX_ART_SYNC_EVENT, onSync);
    window.addEventListener('storage', onSync);
    return () => {
      window.removeEventListener(BOX_ART_SYNC_EVENT, onSync);
      window.removeEventListener('storage', onSync);
    };
  }, []);

  const setShowBoxArt = useCallback((next: boolean) => {
    setShowBoxArtState(next);
    try {
      window.localStorage.setItem(SHOW_BOX_ART_STORAGE_KEY, String(next));
    } catch {
      // ignore storage errors in private browsing
    }
    window.dispatchEvent(new Event(BOX_ART_SYNC_EVENT));
  }, []);

  return [showBoxArt, setShowBoxArt];
}

function getGameMonogram(name: string): string {
  const words = name
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return 'SF';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[1][0]}`.toUpperCase();
}

export interface GameArtworkProps {
  name: string;
  accentColor?: string;
  boxArtUrl?: string;
  steamStoreAppId?: number;
  size?: 'sm' | 'md' | 'card' | 'hero';
  className?: string;
}

/**
 * Renders online game header artwork in Steam's native 460:215 landscape aspect ratio.
 * Zero image files are stored locally — falls back seamlessly to a clean accent-tinted
 * monogram tile for non-Steam games (like Minecraft) or offline hosts.
 */
export function GameArtwork({
  name,
  accentColor,
  boxArtUrl,
  steamStoreAppId,
  size = 'md',
  className = '',
}: GameArtworkProps) {
  const url = resolveTemplateBoxArtUrl({ boxArtUrl, steamStoreAppId });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);

  const showImg = Boolean(url && failedUrl !== url);
  const accent = accentColor || '#6366f1';
  const monogram = getGameMonogram(name);

  return (
    <div
      className={`game-art game-art-${size} ${className}`.trim()}
      style={{
        background: `linear-gradient(135deg, ${accent}38 0%, ${accent}14 60%, var(--bg-elevated) 100%)`,
        borderColor: `${accent}44`,
      }}
      aria-hidden="true"
    >
      {showImg ? (
        <img
          src={url!}
          alt=""
          loading="lazy"
          decoding="async"
          className={`game-art-img ${loadedUrl === url ? 'loaded' : ''}`}
          onLoad={() => setLoadedUrl(url)}
          onError={() => setFailedUrl(url)}
        />
      ) : null}
      {(!showImg || loadedUrl !== url) && (
        <span className="game-art-fallback" style={{ color: accent }}>
          {monogram}
        </span>
      )}
    </div>
  );
}
