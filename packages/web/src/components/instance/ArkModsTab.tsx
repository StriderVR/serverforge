import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ExternalLink,
  Package,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Trash2,
} from 'lucide-react';
import type { ArkCurseForgeModSummary, ArkModEntry, ArkModsResponse } from '@serverforge/shared';
import { api } from '../../api';
import { ToggleSwitch } from '../ToggleSwitch';
import type { PushToastFn } from '../ToastStack';

interface ArkModsTabProps {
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

export function ArkModsTab({ instanceId, isRunning, onChanged, onToast }: ArkModsTabProps) {
  const [data, setData] = useState<ArkModsResponse | null>(null);
  const [orderedMods, setOrderedMods] = useState<ArkModEntry[]>([]);
  const [autoManaged, setAutoManaged] = useState(false);
  const [manualIdInput, setManualIdInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ArkCurseForgeModSummary[]>([]);
  const [searching, setSearching] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadMods = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getArkMods(instanceId);
      setData(res);
      setOrderedMods(res.mods);
      setAutoManaged(res.autoManagedMods);
      setDirty(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load ARK: ASA mods');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadMods();
  }, [instanceId]);

  const addModEntry = (entry: ArkModEntry) => {
    if (orderedMods.some((m) => m.id === entry.id)) {
      onToast?.('info', `Mod #${entry.id} is already in your load order.`);
      return;
    }
    const wasEmpty = orderedMods.length === 0;
    setOrderedMods((prev) => [...prev, entry]);
    if (wasEmpty) {
      setAutoManaged(true);
    }
    setDirty(true);
  };

  const handleAddManual = (e: React.FormEvent) => {
    e.preventDefault();
    const parts = manualIdInput
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;

    const invalid = parts.find((p) => !/^\d+$/.test(p));
    if (invalid) {
      setError(`"${invalid}" is not a valid numeric CurseForge Mod ID.`);
      return;
    }

    setError(null);
    const wasEmpty = orderedMods.length === 0;
    setOrderedMods((prev) => {
      const next = [...prev];
      for (const id of parts) {
        if (!next.some((m) => m.id === id)) {
          next.push({
            id,
            name: null,
            summary: null,
            logoUrl: null,
            websiteUrl: null,
            downloadCount: null,
          });
        }
      }
      return next;
    });
    if (wasEmpty) setAutoManaged(true);
    setManualIdInput('');
    setDirty(true);
  };

  const moveMod = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= orderedMods.length) return;
    setOrderedMods((prev) => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
    setDirty(true);
  };

  const removeMod = (id: string) => {
    setOrderedMods((prev) => prev.filter((m) => m.id !== id));
    setDirty(true);
  };

  const handleSave = async (restartAfterSave: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.saveArkMods(instanceId, {
        modIds: orderedMods.map((m) => m.id),
        autoManagedMods: autoManaged,
        restartAfterSave,
      });
      setData(res);
      setOrderedMods(res.mods);
      setAutoManaged(res.autoManagedMods);
      setDirty(false);
      onChanged?.();
      onToast?.(
        'success',
        restartAfterSave && isRunning
          ? `Saved ${res.modIds.length} ARK mod(s) and restarted server.`
          : `Saved ${res.modIds.length} ARK mod(s) to launch arguments.`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save ARK mods';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    setSearching(true);
    setError(null);
    try {
      const res = await api.searchArkMods(searchQuery, 15);
      setSearchResults(res.results);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to search CurseForge ARK: ASA mods';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSearching(false);
    }
  };

  const liveArgsPreview = [
    orderedMods.length > 0 ? `-mods=${orderedMods.map((m) => m.id).join(',')}` : '',
    autoManaged ? '-automanagedmods' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <div className="alert alert-danger">{error}</div>}

      {/* 1. Active Mod Load Order (-mods=) */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Package size={16} /> ARK: ASA Crossplay Mod Load Order
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Add, remove, and reorder CurseForge ARK: Survival Ascended mods. Order matters — first mod loads highest
              priority.
            </p>
          </div>
          <div className="btn-row">
            <button type="button" className="btn btn-sm" onClick={() => void loadMods()} disabled={loading || saving}>
              <RefreshCw size={14} /> Refresh
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={saving || !dirty}
              onClick={() => void handleSave(false)}
            >
              <Save size={14} /> {saving ? 'Saving...' : dirty ? 'Save Mod Order' : 'Saved'}
            </button>
            {isRunning && (
              <button type="button" className="btn btn-sm" disabled={saving} onClick={() => void handleSave(true)}>
                <RotateCw size={14} /> Save &amp; Restart
              </button>
            )}
          </div>
        </div>

        <div
          style={{
            marginBottom: 14,
            padding: '10px 12px',
            borderRadius: 8,
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
            display: 'grid',
            gap: 10,
          }}
        >
          <ToggleSwitch
            checked={autoManaged}
            onChange={(v) => {
              setAutoManaged(v);
              setDirty(true);
            }}
            label="Pass -automanagedmods on Server Boot"
            description="Automatically lets ArkAscendedServer.exe download & keep CurseForge crossplay mods updated on startup."
          />
          <div style={{ fontSize: 12 }} className="muted">
            Launch flags preview: <code className="mono">{liveArgsPreview || '(no mod flags — vanilla server)'}</code>
          </div>
        </div>

        {/* Manual Numeric Mod ID Entry (always available, no API key needed) */}
        <form onSubmit={handleAddManual} style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <input
            className="input mono"
            placeholder="Add CurseForge Mod ID(s) manually (e.g. 928793, 932975)"
            value={manualIdInput}
            onChange={(e) => setManualIdInput(e.target.value)}
          />
          <button type="submit" className="btn btn-sm" disabled={!manualIdInput.trim()}>
            <Plus size={14} /> Add Mod ID
          </button>
        </form>

        {loading && !data ? (
          <p className="muted">Loading configured ARK mods...</p>
        ) : orderedMods.length === 0 ? (
          <div className="muted" style={{ padding: 14, fontSize: 13 }}>
            No mods configured yet. Search CurseForge below or enter numeric Mod IDs above.
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 8 }}>
            {orderedMods.map((mod, idx) => (
              <div
                key={mod.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--bg-elevated)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <span className="badge badge-stopped tabular" style={{ minWidth: 28, justifyContent: 'center' }}>
                    #{idx + 1}
                  </span>
                  {mod.logoUrl && (
                    <img
                      src={mod.logoUrl}
                      alt=""
                      width={32}
                      height={32}
                      style={{ borderRadius: 6, objectFit: 'cover', flexShrink: 0 }}
                    />
                  )}
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong>{mod.name || `CurseForge Mod ${mod.id}`}</strong>
                      <code className="mono" style={{ fontSize: 11.5 }}>
                        ID: {mod.id}
                      </code>
                      {mod.websiteUrl && (
                        <a
                          href={mod.websiteUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="muted"
                          title="Open on CurseForge"
                        >
                          <ExternalLink size={12} />
                        </a>
                      )}
                    </div>
                    {mod.summary && (
                      <div className="muted" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {mod.summary}
                      </div>
                    )}
                  </div>
                </div>
                <div className="btn-row" style={{ flexShrink: 0 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={idx === 0}
                    title="Move up (higher load priority)"
                    onClick={() => moveMod(idx, -1)}
                  >
                    <ArrowUp size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={idx === orderedMods.length - 1}
                    title="Move down"
                    onClick={() => moveMod(idx, 1)}
                  >
                    <ArrowDown size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    title="Remove mod"
                    onClick={() => removeMod(mod.id)}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. CurseForge ARK: ASA Crossplay Mod Search (gameId=83374) */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 12 }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Search size={16} /> Browse CurseForge ARK: ASA Mods
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Searches CurseForge crossplay mods for ARK: Survival Ascended (<code>gameId=83374</code>).
            </p>
          </div>
        </div>

        {data && !data.hasCurseForgeApiKey && (
          <div className="alert alert-info" style={{ marginBottom: 12, fontSize: 12.5 }}>
            No CurseForge Core API key is configured yet. Add your free key in <strong>Settings -&gt; General</strong>{' '}
            to enable search, or paste numeric Mod IDs directly into the field above.
          </div>
        )}

        <form onSubmit={handleSearch} style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <input
            className="input"
            placeholder="Search ARK: ASA mods (e.g. Super Spyglass, Pelayori's Cryo Storage, Automated Ark)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            disabled={!data?.hasCurseForgeApiKey || searching}
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={!data?.hasCurseForgeApiKey || searching}>
            <Search size={14} /> {searching ? 'Searching...' : 'Search'}
          </button>
        </form>

        {searchResults.length > 0 && (
          <div style={{ display: 'grid', gap: 10 }}>
            {searchResults.map((mod) => {
              const alreadyAdded = orderedMods.some((m) => m.id === String(mod.id));
              return (
                <div
                  key={mod.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '10px 12px',
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    {mod.logoUrl && (
                      <img
                        src={mod.logoUrl}
                        alt=""
                        width={36}
                        height={36}
                        style={{ borderRadius: 6, objectFit: 'cover', flexShrink: 0 }}
                      />
                    )}
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong>{mod.name}</strong>
                        <code className="mono" style={{ fontSize: 11.5 }}>
                          {mod.id}
                        </code>
                        <span className="muted" style={{ fontSize: 11.5 }}>
                          {formatDownloads(mod.downloadCount)} downloads
                        </span>
                      </div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {mod.summary}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`btn btn-sm ${alreadyAdded ? '' : 'btn-primary'}`}
                    disabled={alreadyAdded}
                    onClick={() =>
                      addModEntry({
                        id: String(mod.id),
                        name: mod.name,
                        summary: mod.summary,
                        logoUrl: mod.logoUrl,
                        websiteUrl: mod.websiteUrl,
                        downloadCount: mod.downloadCount,
                      })
                    }
                  >
                    {alreadyAdded ? 'Added' : '+ Add'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
