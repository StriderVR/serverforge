import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Download, ExternalLink, RefreshCw, Search } from 'lucide-react';
import type { VintageStoryModDbDetail, VintageStoryModDbSummary } from '@serverforge/shared';
import { api } from '../../api';
import type { PushToastFn } from '../ToastStack';

interface VintageStoryModDbBrowserProps {
  instanceId: string;
  serverVersion: string | null;
  installedModIds: Set<string>;
  onInstalled: () => void;
  onToast?: PushToastFn;
}

export function VintageStoryModDbBrowser({
  instanceId,
  serverVersion,
  installedModIds,
  onInstalled,
  onToast,
}: VintageStoryModDbBrowserProps) {
  const [query, setQuery] = useState('');
  const [gameVersion, setGameVersion] = useState(serverVersion ?? '');
  const [orderBy, setOrderBy] = useState<'downloads' | 'trendingpoints' | 'lastreleased'>('downloads');
  const [versions, setVersions] = useState<string[]>([]);
  const [results, setResults] = useState<VintageStoryModDbSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [expandedModId, setExpandedModId] = useState<number | null>(null);
  const [detailsByMod, setDetailsByMod] = useState<Record<number, VintageStoryModDbDetail>>({});
  const [loadingDetailId, setLoadingDetailId] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getVintageStoryModDbGameVersions()
      .then((res) => {
        if (active) setVersions(res.versions.slice(0, 40));
      })
      .catch(() => {
        // Non-fatal: users can still search without version filter
      });
    return () => {
      active = false;
    };
  }, []);

  const runSearch = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.searchVintageStoryModDb({
        q: query.trim() || undefined,
        gameVersion: gameVersion.trim() || undefined,
        orderBy,
        limit: 24,
      });
      setResults(res.mods);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to search Vintage Story ModDB.');
    } finally {
      setLoading(false);
    }
  }, [gameVersion, orderBy, query]);

  useEffect(() => {
    void runSearch();
  }, [runSearch]);

  const handleInstall = async (mod: VintageStoryModDbSummary, releaseId?: number) => {
    const busyKey = releaseId ? `${mod.modId}:${releaseId}` : String(mod.modId);
    setInstallingId(busyKey);
    try {
      const res = await api.installVintageStoryMod(instanceId, {
        modId: mod.modId,
        releaseId,
        gameVersion: gameVersion.trim() || serverVersion || undefined,
      });
      const compatNote = res.compatible ? '' : ' (fallback release — verify version compatibility)';
      onToast?.('success', `Installed ${res.installed.filename}${compatNote}`);
      onInstalled();
    } catch (err) {
      onToast?.('error', err instanceof Error ? err.message : `Failed to install ${mod.name}.`);
    } finally {
      setInstallingId(null);
    }
  };

  const toggleReleases = async (modId: number) => {
    if (expandedModId === modId) {
      setExpandedModId(null);
      return;
    }
    setExpandedModId(modId);
    if (detailsByMod[modId]) return;
    setLoadingDetailId(modId);
    try {
      const detail = await api.getVintageStoryModDbDetail(modId);
      setDetailsByMod((prev) => ({ ...prev, [modId]: detail }));
    } catch (err) {
      onToast?.('error', err instanceof Error ? err.message : 'Failed to load mod releases.');
    } finally {
      setLoadingDetailId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
        style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}
      >
        <input
          type="text"
          className="input"
          placeholder="Search Vintage Story ModDB (e.g. Carry On, Better Ruins, Primitive Survival)..."
          aria-label="Search Vintage Story ModDB"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ flex: '1 1 260px' }}
        />
        <select
          className="select"
          aria-label="Filter by Vintage Story version"
          value={gameVersion}
          onChange={(e) => setGameVersion(e.target.value)}
          style={{ width: 170 }}
        >
          <option value="">All game versions</option>
          {serverVersion && !versions.includes(serverVersion) && (
            <option value={serverVersion}>v{serverVersion} (server)</option>
          )}
          {versions.map((v) => (
            <option key={v} value={v}>
              v{v}
              {serverVersion === v ? ' (server)' : ''}
            </option>
          ))}
        </select>
        <select
          className="select"
          aria-label="Sort ModDB results"
          value={orderBy}
          onChange={(e) => setOrderBy(e.target.value as 'downloads' | 'trendingpoints' | 'lastreleased')}
          style={{ width: 160 }}
        >
          <option value="downloads">Most Downloaded</option>
          <option value="trendingpoints">Trending</option>
          <option value="lastreleased">Recently Updated</option>
        </select>
        <button type="submit" className="btn btn-primary" disabled={loading}>
          <Search size={14} />
          {loading ? 'Searching...' : 'Search'}
        </button>
      </form>

      {error && (
        <div className="alert-banner alert-error" style={{ margin: 0 }}>
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => void runSearch()}>
            <RefreshCw size={13} /> Retry
          </button>
        </div>
      )}

      {!loading && !error && results.length === 0 && (
        <p style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
          No Vintage Story mods matched your search criteria.
        </p>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {results.map((mod) => {
          const isInstalled = mod.modIdStrs.some((id) => installedModIds.has(id.toLowerCase()));
          const isExpanded = expandedModId === mod.modId;
          const detail = detailsByMod[mod.modId];
          const modUrl = mod.urlAlias
            ? `https://mods.vintagestory.at/${mod.urlAlias}`
            : `https://mods.vintagestory.at/show/mod/${mod.modId}`;

          return (
            <div key={mod.modId} className="panel" style={{ padding: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 300px', minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 14 }}>{mod.name}</strong>
                    <span className="badge">{mod.side || 'both'}</span>
                    {isInstalled && <span className="badge badge-success">Installed</span>}
                    <a
                      href={modUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'inline-flex', gap: 4 }}
                    >
                      ModDB <ExternalLink size={12} />
                    </a>
                  </div>
                  <p style={{ margin: '4px 0 6px', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    {mod.summary || 'No description provided.'}
                  </p>
                  <div
                    style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'flex', gap: 12, flexWrap: 'wrap' }}
                  >
                    <span>By {mod.author}</span>
                    <span>{mod.downloads.toLocaleString()} downloads</span>
                    {mod.modIdStrs.length > 0 && <code>{mod.modIdStrs[0]}</code>}
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void toggleReleases(mod.modId)}
                    aria-label={`Show releases for ${mod.name}`}
                  >
                    {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />} Releases
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={installingId !== null}
                    onClick={() => void handleInstall(mod)}
                  >
                    <Download size={14} />
                    {installingId === String(mod.modId)
                      ? 'Installing...'
                      : isInstalled
                        ? 'Update / Reinstall'
                        : 'Install'}
                  </button>
                </div>
              </div>

              {isExpanded && (
                <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
                  {loadingDetailId === mod.modId ? (
                    <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>Loading releases...</span>
                  ) : detail && detail.releases.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {detail.releases.slice(0, 8).map((rel) => {
                        const relKey = `${mod.modId}:${rel.releaseId}`;
                        return (
                          <div
                            key={rel.releaseId}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: 10,
                              fontSize: 12.5,
                              padding: '6px 8px',
                              borderRadius: 6,
                              background: 'var(--bg-subtle)',
                            }}
                          >
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                              <strong>v{rel.modVersion || '?'}</strong>
                              <code>{rel.filename}</code>
                              {rel.gameVersions.length > 0 && (
                                <span style={{ color: 'var(--text-secondary)' }}>
                                  VS {rel.gameVersions.slice(0, 4).join(', ')}
                                  {rel.gameVersions.length > 4 ? '…' : ''}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={installingId !== null}
                              onClick={() => void handleInstall(mod, rel.releaseId)}
                            >
                              {installingId === relKey ? 'Installing...' : 'Install Release'}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      No downloadable releases found.
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
