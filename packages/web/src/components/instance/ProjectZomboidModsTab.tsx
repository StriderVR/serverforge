import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderSearch,
  Map as MapIcon,
  Package,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Trash2,
} from 'lucide-react';
import type {
  ZomboidModFormat,
  ZomboidModsResponse,
  ZomboidWorkshopModEntry,
} from '@serverforge/shared';
import { api } from '../../api';
import type { PushToastFn } from '../ToastStack';

interface ProjectZomboidModsTabProps {
  instanceId: string;
  isRunning: boolean;
  onChanged?: () => void;
  onToast?: PushToastFn;
}

function formatFileSize(bytes: number | null): string | null {
  if (bytes === null || bytes <= 0) return null;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function normalizeModIdClient(raw: string): string {
  return raw.replace(/[\r\n]/g, '').trim().replace(/^\\+/, '').trim();
}

export function ProjectZomboidModsTab({
  instanceId,
  isRunning,
  onChanged,
  onToast,
}: ProjectZomboidModsTabProps) {
  const [data, setData] = useState<ZomboidModsResponse | null>(null);
  const [mods, setMods] = useState<ZomboidWorkshopModEntry[]>([]);
  const [modFormat, setModFormat] = useState<ZomboidModFormat>('b42');
  const [mapsInput, setMapsInput] = useState('');
  const [workshopInput, setWorkshopInput] = useState('');
  const [manualSubInputs, setManualSubInputs] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [fetchingMissing, setFetchingMissing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

  const loadMods = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getZomboidMods(instanceId);
      setData(res);
      setMods(res.mods);
      setModFormat(res.modFormat);
      setMapsInput(res.mapFolders.join(';'));
      setDirty(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Project Zomboid Workshop mods.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadMods();
  }, [instanceId]);

  const parsedMapFolders = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of mapsInput.split(';')) {
      const clean = part.trim();
      if (!clean || clean.toLowerCase() === 'muldraugh, ky' || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
    return out;
  }, [mapsInput]);

  const missingMods = useMemo(() => mods.filter((m) => m.subMods.length === 0), [mods]);

  const activeSubModIds = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const m of mods) {
      for (const s of m.subMods) {
        if (!s.enabled) continue;
        const clean = normalizeModIdClient(s.id);
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }, [mods]);

  const iniPreview = useMemo(() => {
    const workshopLine = mods.map((m) => m.workshopId).join(';');
    const modsLine = activeSubModIds
      .map((id) => (modFormat === 'b42' ? `\\${id}` : id))
      .join(';');
    const mapLine = [...parsedMapFolders, 'Muldraugh, KY'].join(';');
    return `WorkshopItems=${workshopLine}\nMods=${modsLine}\nMap=${mapLine}`;
  }, [mods, activeSubModIds, modFormat, parsedMapFolders]);

  const handleImportWorkshop = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = workshopInput.trim();
    if (!trimmed) return;
    setResolving(true);
    setError(null);
    setInfoNotice(null);
    try {
      const res = await api.resolveZomboidWorkshop(instanceId, trimmed);
      const existingIds = new Set(mods.map((m) => m.workshopId));
      const additions = res.items.filter((item) => !existingIds.has(item.workshopId));
      const skippedDupes = res.items.length - additions.length;

      if (additions.length > 0) {
        setMods((prev) => [...prev, ...additions]);
        const discoveredMaps = additions.flatMap((a) => a.mapFolders);
        if (discoveredMaps.length > 0) {
          const mergedMaps = Array.from(new Set([...parsedMapFolders, ...discoveredMaps]));
          setMapsInput(mergedMaps.join(';'));
        }
        setDirty(true);
      }

      const label =
        res.kind === 'collection'
          ? `Collection "${res.collectionTitle || `#${res.sourceId}`}"`
          : `Workshop item #${res.sourceId}`;
      const details: string[] = [`added ${additions.length} mod(s)`];
      if (skippedDupes > 0) details.push(`${skippedDupes} already in list`);
      if (res.skippedNonZomboidCount > 0) {
        details.push(`${res.skippedNonZomboidCount} non-Zomboid item(s) skipped`);
      }
      const missingNew = additions.filter((a) => a.subMods.length === 0).length;
      if (missingNew > 0) {
        details.push(`${missingNew} need Mod ID lookup (click "Fetch Missing via SteamCMD" or enter manually)`);
      }
      const msg = `Imported snapshot from ${label}: ${details.join(', ')}.`;
      setInfoNotice(msg);
      onToast?.('success', msg);
      setWorkshopInput('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to resolve Steam Workshop link or ID.';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setResolving(false);
    }
  };

  const handleFetchMissing = async () => {
    if (missingMods.length === 0) return;
    setFetchingMissing(true);
    setError(null);
    setInfoNotice(null);
    try {
      const targetIds = missingMods.map((m) => m.workshopId);
      const res = await api.fetchMissingZomboidMods(instanceId, targetIds);
      const resolvedCount = Object.keys(res.resolved).length;

      if (resolvedCount > 0) {
        const discoveredMaps: string[] = [];
        setMods((prev) =>
          prev.map((entry) => {
            const hit = res.resolved[entry.workshopId];
            if (!hit) return entry;
            discoveredMaps.push(...hit.mapFolders);
            return {
              ...entry,
              source: 'mod.info',
              subMods: hit.subMods,
              mapFolders: Array.from(new Set([...entry.mapFolders, ...hit.mapFolders])),
            };
          })
        );
        if (discoveredMaps.length > 0) {
          const mergedMaps = Array.from(new Set([...parsedMapFolders, ...discoveredMaps]));
          setMapsInput(mergedMaps.join(';'));
        }
        setDirty(true);
      }

      const msg =
        resolvedCount > 0
          ? `SteamCMD downloaded ${res.fetchedIds.length} item(s) and extracted Mod IDs from mod.info for ${resolvedCount} mod(s).${res.unresolvedIds.length > 0 ? ` ${res.unresolvedIds.length} still had no mod.info.` : ''}`
          : `SteamCMD finished, but no mod.info files were found for ${res.unresolvedIds.join(', ')}. Enter their Mod IDs manually below.`;
      setInfoNotice(msg);
      onToast?.(resolvedCount > 0 ? 'success' : 'info', msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'SteamCMD Workshop fetch failed.';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setFetchingMissing(false);
    }
  };

  const moveMod = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= mods.length) return;
    setMods((prev) => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
    setDirty(true);
  };

  const removeMod = (workshopId: string) => {
    setMods((prev) => prev.filter((m) => m.workshopId !== workshopId));
    setDirty(true);
  };

  const toggleSubMod = (workshopId: string, subModId: string) => {
    setMods((prev) =>
      prev.map((m) =>
        m.workshopId !== workshopId
          ? m
          : {
              ...m,
              subMods: m.subMods.map((s) =>
                s.id === subModId ? { ...s, enabled: !s.enabled } : s
              ),
            }
      )
    );
    setDirty(true);
  };

  const handleAddManualSubMod = (workshopId: string) => {
    const raw = manualSubInputs[workshopId] ?? '';
    const tokens = raw
      .split(/[;,]/)
      .map(normalizeModIdClient)
      .filter(Boolean);
    if (tokens.length === 0) return;

    setMods((prev) =>
      prev.map((m) => {
        if (m.workshopId !== workshopId) return m;
        const existing = new Set(m.subMods.map((s) => s.id));
        const nextSubs = [...m.subMods];
        for (const id of tokens) {
          if (!existing.has(id)) {
            nextSubs.push({ id, enabled: true, name: null, mapFolders: [] });
            existing.add(id);
          }
        }
        return {
          ...m,
          source: m.source === 'missing' ? 'manual' : m.source,
          subMods: nextSubs,
        };
      })
    );
    setManualSubInputs((prev) => ({ ...prev, [workshopId]: '' }));
    setDirty(true);
  };

  const handleSave = async (restartIfRunning: boolean) => {
    setSaving(true);
    setError(null);
    setInfoNotice(null);
    try {
      const res = await api.saveZomboidMods(instanceId, {
        mods,
        modFormat,
        mapFolders: parsedMapFolders,
        restartIfRunning,
      });
      setData(res);
      setMods(res.mods);
      setModFormat(res.modFormat);
      setMapsInput(res.mapFolders.join(';'));
      setDirty(false);
      onChanged?.();
      const msg =
        res.restarted
          ? `Saved ${res.mods.length} Workshop item(s) to INI and restarted server.`
          : `Saved ${res.mods.length} Workshop item(s) (${activeSubModIds.length} active Mod ID(s)) to server INI.`;
      setInfoNotice(msg);
      onToast?.('success', msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save Project Zomboid mods.';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <div className="alert alert-danger">{error}</div>}
      {infoNotice && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: 8,
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
            fontSize: 13,
          }}
        >
          {infoNotice}
        </div>
      )}

      {/* 1. Steam Workshop Collection / Item Import Card */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 12 }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Package size={16} /> Steam Workshop Mods &amp; Collections
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Paste a public Steam Workshop <strong>Collection URL/ID</strong> or individual{' '}
              <strong>Mod URL/ID</strong> — zero Steam API key required. Imports a one-time snapshot into your
              server&apos;s load order.
            </p>
          </div>
          <div className="btn-row">
            <a
              href="https://steamcommunity.com/app/108600/workshop/"
              target="_blank"
              rel="noreferrer"
              className="btn btn-sm"
            >
              <ExternalLink size={14} /> Open Steam Workshop
            </a>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadMods()}
              disabled={loading || saving || fetchingMissing}
              title="Reload saved mods and re-scan downloaded mod.info files on disk"
            >
              <FolderSearch size={14} /> Re-scan Disk
            </button>
          </div>
        </div>

        <form onSubmit={handleImportWorkshop} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            className="input"
            style={{ flex: '1 1 320px' }}
            placeholder="Paste Steam Collection URL, Mod URL (?id=...), or numeric Workshop ID..."
            value={workshopInput}
            onChange={(e) => setWorkshopInput(e.target.value)}
            disabled={resolving || saving}
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={resolving || saving || !workshopInput.trim()}
          >
            {resolving ? <RefreshCw size={14} className="spin" /> : <Plus size={14} />}{' '}
            {resolving ? 'Resolving...' : 'Import Snapshot'}
          </button>
        </form>
      </div>

      {/* 2. Active Mod Load Order & Build Format Toolbar */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 15 }}>
              Active Mod Load Order ({mods.length} Workshop item{mods.length === 1 ? '' : 's'} ·{' '}
              {activeSubModIds.length} active Mod ID{activeSubModIds.length === 1 ? '' : 's'})
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
              Libraries &amp; frameworks should be placed above mods that depend on them.
            </p>
          </div>

          <div className="btn-row" style={{ flexWrap: 'wrap' }}>
            <div
              role="group"
              aria-label="Project Zomboid INI Mod Format"
              style={{
                display: 'inline-flex',
                borderRadius: 6,
                border: '1px solid var(--border-subtle)',
                overflow: 'hidden',
              }}
            >
              <button
                type="button"
                className={`btn btn-sm ${modFormat === 'b42' ? 'btn-primary' : ''}`}
                style={{ borderRadius: 0, border: 'none' }}
                onClick={() => {
                  if (modFormat !== 'b42') {
                    setModFormat('b42');
                    setDirty(true);
                  }
                }}
              >
                Build 42 (\ModID)
              </button>
              <button
                type="button"
                className={`btn btn-sm ${modFormat === 'b41' ? 'btn-primary' : ''}`}
                style={{ borderRadius: 0, border: 'none' }}
                onClick={() => {
                  if (modFormat !== 'b41') {
                    setModFormat('b41');
                    setDirty(true);
                  }
                }}
              >
                Legacy Build 41
              </button>
            </div>

            {missingMods.length > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={fetchingMissing || saving}
                onClick={() => void handleFetchMissing()}
              >
                <Download size={14} />{' '}
                {fetchingMissing
                  ? 'Fetching via SteamCMD...'
                  : `Fetch ${missingMods.length} Missing via SteamCMD`}
              </button>
            )}
          </div>
        </div>

        {loading && mods.length === 0 ? (
          <p className="muted" style={{ fontSize: 13 }}>
            Loading Project Zomboid Workshop mods...
          </p>
        ) : mods.length === 0 ? (
          <div
            style={{
              padding: '20px 16px',
              borderRadius: 8,
              background: 'var(--bg-elevated)',
              border: '1px dashed var(--border-subtle)',
              textAlign: 'center',
            }}
          >
            <p style={{ margin: 0, fontWeight: 500 }}>No Steam Workshop mods configured (Vanilla server)</p>
            <p className="muted" style={{ margin: '6px 0 0', fontSize: 12 }}>
              Paste a Steam Workshop Collection URL or Mod ID above to populate your mod list automatically.
            </p>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 10 }}>
            {mods.map((mod, idx) => {
              const sizeStr = formatFileSize(mod.fileSizeBytes);
              const isMissing = mod.subMods.length === 0;
              return (
                <div
                  key={mod.workshopId}
                  style={{
                    padding: '12px 14px',
                    borderRadius: 8,
                    background: 'var(--bg-elevated)',
                    border: `1px solid ${isMissing ? 'var(--warning, #f59e0b)' : 'var(--border-subtle)'}`,
                    display: 'flex',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className="mono muted" style={{ fontSize: 12 }}>
                        #{idx + 1}
                      </span>
                      <a
                        href={mod.workshopUrl}
                        target="_blank"
                        rel="noreferrer"
                        style={{ fontWeight: 600, fontSize: 14, color: 'inherit', textDecoration: 'none' }}
                      >
                        {mod.title || `Workshop Item #${mod.workshopId}`}
                      </a>
                      <span className="mono muted" style={{ fontSize: 12 }}>
                        ({mod.workshopId})
                      </span>
                      {sizeStr && (
                        <span className="muted" style={{ fontSize: 12 }}>
                          · {sizeStr}
                        </span>
                      )}
                      {mod.source === 'mod.info' && (
                        <span
                          className="badge badge-running"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                        >
                          <CheckCircle2 size={11} /> Verified via mod.info
                        </span>
                      )}
                      {mod.source === 'description' && (
                        <span className="badge" style={{ fontSize: 11 }}>
                          Parsed from Steam
                        </span>
                      )}
                      {mod.source === 'manual' && (
                        <span className="badge" style={{ fontSize: 11 }}>
                          Manual Mod ID
                        </span>
                      )}
                      {isMissing && (
                        <span
                          className="badge badge-stopped"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                        >
                          <AlertTriangle size={11} /> Mod ID Missing
                        </span>
                      )}
                    </div>

                    {mod.subMods.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                        {mod.subMods.map((sub) => (
                          <label
                            key={sub.id}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 6,
                              padding: '4px 8px',
                              borderRadius: 6,
                              border: '1px solid var(--border-subtle)',
                              background: 'var(--bg-surface, transparent)',
                              cursor: 'pointer',
                              fontSize: 12,
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={sub.enabled}
                              onChange={() => toggleSubMod(mod.workshopId, sub.id)}
                            />
                            <code className="mono">
                              {modFormat === 'b42' ? `\\${sub.id}` : sub.id}
                            </code>
                          </label>
                        ))}
                      </div>
                    )}

                    {/* Inline Manual Mod ID entry (always visible when missing, or optional for adding extra sub-mods) */}
                    {isMissing && (
                      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                        <input
                          className="input mono"
                          style={{ flex: '1 1 220px', fontSize: 12, padding: '6px 10px' }}
                          placeholder="Type internal Mod ID from mod.info (or click Fetch via SteamCMD)..."
                          value={manualSubInputs[mod.workshopId] ?? ''}
                          onChange={(e) =>
                            setManualSubInputs((prev) => ({
                              ...prev,
                              [mod.workshopId]: e.target.value,
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddManualSubMod(mod.workshopId);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => handleAddManualSubMod(mod.workshopId)}
                          disabled={!(manualSubInputs[mod.workshopId] ?? '').trim()}
                        >
                          <Plus size={13} /> Add Mod ID
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="btn-row" style={{ flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={idx === 0}
                      onClick={() => moveMod(idx, -1)}
                      title="Move up in load order"
                      aria-label={`Move ${mod.title || mod.workshopId} up`}
                    >
                      <ArrowUp size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={idx === mods.length - 1}
                      onClick={() => moveMod(idx, 1)}
                      title="Move down in load order"
                      aria-label={`Move ${mod.title || mod.workshopId} down`}
                    >
                      <ArrowDown size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() => removeMod(mod.workshopId)}
                      title="Remove mod"
                      aria-label={`Remove ${mod.title || mod.workshopId}`}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 3. Custom Map Folders (Map=) & Live INI Preview */}
      <div className="card" style={{ display: 'grid', gap: 14 }}>
        <div>
          <label
            htmlFor="pz-map-folders"
            style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 14, marginBottom: 6 }}
          >
            <MapIcon size={15} /> Custom Map Folders (<code className="mono">Map=</code>)
          </label>
          <input
            id="pz-map-folders"
            className="input mono"
            style={{ width: '100%' }}
            placeholder="e.g. RavenCreek;BedfordFalls (leave blank for vanilla Muldraugh, KY)"
            value={mapsInput}
            onChange={(e) => {
              setMapsInput(e.target.value);
              setDirty(true);
            }}
          />
          <p className="muted" style={{ margin: '6px 0 0', fontSize: 12 }}>
            Auto-populated when map mods are imported or scanned. <code className="mono">Muldraugh, KY</code> is
            always appended last automatically.
          </p>
        </div>

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <span className="muted" style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase' }}>
              Generated Server INI Preview {data?.iniPath ? `(${data.iniPath.split(/[\\/]/).pop()})` : ''}
            </span>
            {dirty && (
              <span className="badge badge-stopped" style={{ fontSize: 11 }}>
                Unsaved changes
              </span>
            )}
          </div>
          <pre
            className="mono"
            style={{
              margin: 0,
              padding: '10px 12px',
              borderRadius: 8,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              fontSize: 12,
              overflowX: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >
            {iniPreview}
          </pre>
        </div>

        {/* Save / Save & Restart Action Bar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
            paddingTop: 10,
            borderTop: '1px solid var(--border-subtle)',
          }}
        >
          <span className="muted" style={{ fontSize: 12 }}>
            {isRunning
              ? 'Server is running. Restart after saving so Project Zomboid downloads and loads the updated Steam Workshop items.'
              : 'Changes are written directly to Zomboid/Server/<slug>.ini and take effect on next start.'}
          </span>
          <div className="btn-row">
            <button
              type="button"
              className={`btn btn-sm ${!isRunning ? 'btn-primary' : ''}`}
              disabled={saving || !dirty}
              onClick={() => void handleSave(false)}
            >
              <Save size={14} /> {saving ? 'Saving...' : dirty ? 'Save Changes' : 'Saved'}
            </button>
            {isRunning && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={saving}
                onClick={() => void handleSave(true)}
              >
                <RotateCw size={14} /> {saving ? 'Saving & Restarting...' : 'Save & Restart Server'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
