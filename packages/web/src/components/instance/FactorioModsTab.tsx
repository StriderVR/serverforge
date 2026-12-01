import React, { useEffect, useState } from 'react';
import { Download, ExternalLink, Package, RefreshCw, Search, Trash2 } from 'lucide-react';
import type { FactorioModsResponse, FactorioPortalModSummary } from '@serverforge/shared';
import { api } from '../../api';
import { ToggleSwitch } from '../ToggleSwitch';
import type { PushToastFn } from '../ToastStack';

interface FactorioModsTabProps {
  instanceId: string;
  isRunning: boolean;
  onChanged?: () => void;
  onToast?: PushToastFn;
}

function formatDownloads(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function FactorioModsTab({
  instanceId,
  isRunning,
  onChanged,
  onToast,
}: FactorioModsTabProps) {
  const [data, setData] = useState<FactorioModsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [toggling, setToggling] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [portalResults, setPortalResults] = useState<FactorioPortalModSummary[]>([]);
  const [installingMod, setInstallingMod] = useState<string | null>(null);
  const [credUsername, setCredUsername] = useState('');
  const [credToken, setCredToken] = useState('');
  const [showCredPrompt, setShowCredPrompt] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadMods = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getFactorioMods(instanceId);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Factorio mods');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadMods();
  }, [instanceId]);

  const handleToggle = async (modName: string, enabled: boolean) => {
    setToggling(modName);
    setError(null);
    try {
      const res = await api.toggleFactorioMod(instanceId, modName, enabled);
      setData(res);
      onChanged?.();
      onToast?.(
        'success',
        `${enabled ? 'Enabled' : 'Disabled'} "${modName}".${isRunning ? ' Restart server to apply.' : ''}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to toggle mod';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setToggling(null);
    }
  };

  const handleDelete = async (filename: string) => {
    setError(null);
    try {
      const res = await api.deleteFactorioMod(instanceId, filename);
      setData(res);
      onChanged?.();
      onToast?.('success', `Removed "${filename}".`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to remove mod';
      setError(msg);
      onToast?.('error', msg);
    }
  };

  const handleSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setSearching(true);
    setError(null);
    try {
      const res = await api.searchFactorioPortalMods(searchQuery, 1);
      setPortalResults(res.results);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to search Factorio Mod Portal';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSearching(false);
    }
  };

  const handleInstall = async (modName: string, version?: string) => {
    if (!data?.hasPortalCredentials && (!credUsername.trim() || !credToken.trim())) {
      setShowCredPrompt(true);
      setError('Enter your Factorio.com Username & Auth Token below to download mods from the Factorio Mod Portal.');
      return;
    }
    setInstallingMod(modName);
    setError(null);
    try {
      const res = await api.installFactorioPortalMod(instanceId, {
        modName,
        version,
        username: credUsername.trim() || undefined,
        token: credToken.trim() || undefined,
        saveCredentials: true,
      });
      setData(res.response);
      setShowCredPrompt(false);
      onChanged?.();
      onToast?.(
        'success',
        `Installed "${res.installed.name}"${res.installed.version ? ` v${res.installed.version}` : ''}.${isRunning ? ' Restart server to load it.' : ''}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to install mod';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setInstallingMod(null);
    }
  };

  const builtinMods = (data?.mods ?? []).filter((m) => m.builtin);
  const communityMods = (data?.mods ?? []).filter((m) => !m.builtin);
  const installedByName = new Map((data?.mods ?? []).map((m) => [m.name, m]));

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <div className="alert alert-danger">{error}</div>}

      {/* Installed Mods & Space Age DLC */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0 }}>Installed Mods &amp; Space Age DLC</h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Toggle Space Age expansion modules and community mods in <code>mods/mod-list.json</code>.
            </p>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => void loadMods()} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>

        {loading && !data ? (
          <p className="muted">Loading mods...</p>
        ) : (
          <div style={{ display: 'grid', gap: 14 }}>
            <div>
              <h4 style={{ margin: '0 0 8px', fontSize: 13, textTransform: 'uppercase', opacity: 0.75 }}>
                Official Modules
              </h4>
              <div style={{ display: 'grid', gap: 8 }}>
                {builtinMods.map((mod) => (
                  <div
                    key={mod.name}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '8px 12px',
                      borderRadius: 8,
                      border: '1px solid var(--border)',
                    }}
                  >
                    <ToggleSwitch
                      checked={mod.enabled}
                      disabled={mod.name === 'base' || toggling === mod.name}
                      label={
                        <span>
                          <strong>{mod.name}</strong>{' '}
                          {mod.name === 'base' && <span className="muted">(Required core game)</span>}
                        </span>
                      }
                      onChange={(checked) => void handleToggle(mod.name, checked)}
                    />
                    <span className="badge">{mod.enabled ? 'Enabled' : 'Disabled'}</span>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <h4 style={{ margin: '0 0 8px', fontSize: 13, textTransform: 'uppercase', opacity: 0.75 }}>
                Community Mods ({communityMods.length})
              </h4>
              {communityMods.length === 0 ? (
                <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                  No community mods installed yet. Search the Factorio Mod Portal below to install one.
                </p>
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {communityMods.map((mod) => (
                    <div
                      key={mod.name}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '8px 12px',
                        borderRadius: 8,
                        border: '1px solid var(--border)',
                        gap: 10,
                      }}
                    >
                      <ToggleSwitch
                        checked={mod.enabled}
                        disabled={toggling === mod.name}
                        label={
                          <span>
                            <strong>{mod.name}</strong>
                            {mod.version && <span className="muted"> v{mod.version}</span>}
                          </span>
                        }
                        onChange={(checked) => void handleToggle(mod.name, checked)}
                      />
                      <div className="btn-row">
                        {mod.filename && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={() => void handleDelete(mod.filename!)}
                            title={`Remove ${mod.filename}`}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Factorio Mod Portal Browser */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 12 }}>
          <div>
            <h3 style={{ margin: 0 }}>Factorio Mod Portal</h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Browse Factorio 2.0 mods from <code>mods.factorio.com</code> and install them directly to this server.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowCredPrompt((prev) => !prev)}
          >
            {data?.hasPortalCredentials ? 'Update Portal Credentials' : 'Set Factorio.com Credentials'}
          </button>
        </div>

        {showCredPrompt && (
          <div
            className="subcard"
            style={{ padding: 12, borderRadius: 10, border: '1px solid var(--border)', marginBottom: 12 }}
          >
            <p className="muted" style={{ margin: '0 0 8px', fontSize: 12 }}>
              Factorio&apos;s Mod Portal requires your Factorio.com Username &amp; Auth Token to download mod files (stored encrypted in ServerForge).{' '}
              <a href="https://factorio.com/profile" target="_blank" rel="noreferrer">
                Get your token <ExternalLink size={11} style={{ verticalAlign: 'middle' }} />
              </a>
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
              <input
                className="input"
                placeholder="Factorio.com Username"
                value={credUsername}
                onChange={(e) => setCredUsername(e.target.value)}
              />
              <input
                className="input"
                type="password"
                placeholder="Factorio.com Auth Token"
                value={credToken}
                onChange={(e) => setCredToken(e.target.value)}
              />
            </div>
          </div>
        )}

        <form onSubmit={(e) => void handleSearch(e)} style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <input
            className="input"
            style={{ flex: 1 }}
            placeholder="Search mods by name or slug (e.g. BottleneckLite, RateCalculator, Krastorio2)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={searching}>
            <Search size={14} /> {searching ? 'Searching...' : 'Search Portal'}
          </button>
        </form>

        {portalResults.length === 0 ? (
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            Click <strong>Search Portal</strong> to browse popular Factorio 2.0 mods or search for a specific mod.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: 10 }}>
            {portalResults.map((mod) => {
              const existing = installedByName.get(mod.name);
              const latestVersion = mod.latestRelease?.version ?? null;
              const isUpToDate = Boolean(existing?.installed && latestVersion && existing.version === latestVersion);
              return (
                <div
                  key={mod.name}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
                    padding: 12,
                    borderRadius: 10,
                    border: '1px solid var(--border)',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Package size={15} />
                      <strong>{mod.title}</strong>
                      <code style={{ fontSize: 11 }}>{mod.name}</code>
                      {latestVersion && <span className="badge">v{latestVersion}</span>}
                      <span className="muted" style={{ fontSize: 12 }}>
                        by {mod.owner} · {formatDownloads(mod.downloadsCount)} downloads
                      </span>
                    </div>
                    {mod.summary && (
                      <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
                        {mod.summary}
                      </p>
                    )}
                  </div>
                  <div className="btn-row" style={{ flexShrink: 0 }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${isUpToDate ? '' : 'btn-primary'}`}
                      disabled={installingMod === mod.name || !mod.latestRelease || isUpToDate}
                      onClick={() => void handleInstall(mod.name, latestVersion ?? undefined)}
                    >
                      <Download size={14} />{' '}
                      {installingMod === mod.name
                        ? 'Installing...'
                        : isUpToDate
                          ? 'Installed'
                          : existing?.installed
                            ? 'Update'
                            : 'Install'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
