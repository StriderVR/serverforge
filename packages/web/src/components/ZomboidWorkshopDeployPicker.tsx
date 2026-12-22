import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ExternalLink,
  Map as MapIcon,
  Package,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type { ZomboidModFormat, ZomboidWorkshopModEntry } from '@serverforge/shared';
import { api } from '../api';

export interface ZomboidWorkshopDeploySelection {
  mods: ZomboidWorkshopModEntry[];
  modFormat: ZomboidModFormat;
  mapFolders: string[];
  workshopItems: string;
  modIds: string;
  manifestJson: string;
}

interface ZomboidWorkshopDeployPickerProps {
  mods: ZomboidWorkshopModEntry[];
  modFormat: ZomboidModFormat;
  mapsInput: string;
  onChange: (next: { mods: ZomboidWorkshopModEntry[]; modFormat: ZomboidModFormat; mapsInput: string }) => void;
}

function normalizeModIdClient(raw: string): string {
  return raw
    .replace(/[\r\n]/g, '')
    .trim()
    .replace(/^\\+/, '')
    .trim();
}

export function buildZomboidWorkshopConfigPatch(
  mods: ZomboidWorkshopModEntry[],
  modFormat: ZomboidModFormat,
  mapsInput: string
): Record<string, string> {
  const seenWorkshop = new Set<string>();
  const dedupedMods = mods.filter((m) => {
    if (seenWorkshop.has(m.workshopId)) return false;
    seenWorkshop.add(m.workshopId);
    return true;
  });

  const activeIds: string[] = [];
  const seenSub = new Set<string>();
  for (const m of dedupedMods) {
    for (const s of m.subMods) {
      if (!s.enabled) continue;
      const clean = normalizeModIdClient(s.id);
      if (!clean || seenSub.has(clean)) continue;
      seenSub.add(clean);
      activeIds.push(modFormat === 'b42' ? `\\${clean}` : clean);
    }
  }

  const cleanMaps = Array.from(
    new Set(
      mapsInput
        .split(';')
        .map((m) => m.trim())
        .filter((m) => Boolean(m) && m.toLowerCase() !== 'muldraugh, ky')
    )
  );

  const manifest = dedupedMods.map((m) => ({
    workshopId: m.workshopId,
    title: m.title,
    source: m.source,
    subMods: m.subMods.map((s) => ({
      id: normalizeModIdClient(s.id),
      enabled: s.enabled,
      name: s.name ?? null,
      mapFolders: s.mapFolders ?? [],
    })),
    mapFolders: m.mapFolders ?? [],
  }));

  return {
    WORKSHOP_ITEMS: dedupedMods.map((m) => m.workshopId).join(';'),
    MOD_IDS: activeIds.join(';'),
    MOD_FORMAT: modFormat,
    MAP_FOLDERS: cleanMaps.join(';'),
    ZOMBOID_MOD_MANIFEST: dedupedMods.length > 0 ? JSON.stringify(manifest) : '',
  };
}

export function ZomboidWorkshopDeployPicker({
  mods,
  modFormat,
  mapsInput,
  onChange,
}: ZomboidWorkshopDeployPickerProps) {
  const [workshopInput, setWorkshopInput] = useState('');
  const [manualSubInputs, setManualSubInputs] = useState<Record<string, string>>({});
  const [resolving, setResolving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const missingCount = useMemo(() => mods.filter((m) => m.subMods.length === 0).length, [mods]);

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

  const parsedMaps = useMemo(
    () =>
      Array.from(
        new Set(
          mapsInput
            .split(';')
            .map((m) => m.trim())
            .filter((m) => Boolean(m) && m.toLowerCase() !== 'muldraugh, ky')
        )
      ),
    [mapsInput]
  );

  const iniPreview = useMemo(() => {
    const workshopLine = mods.map((m) => m.workshopId).join(';');
    const modsLine = activeSubModIds.map((id) => (modFormat === 'b42' ? `\\${id}` : id)).join(';');
    const mapLine = [...parsedMaps, 'Muldraugh, KY'].join(';');
    return `WorkshopItems=${workshopLine}\nMods=${modsLine}\nMap=${mapLine}`;
  }, [mods, activeSubModIds, modFormat, parsedMaps]);

  const handleResolve = async () => {
    const trimmed = workshopInput.trim();
    if (!trimmed) return;
    setResolving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.resolveZomboidWorkshopStandalone(trimmed);
      const existing = new Set(mods.map((m) => m.workshopId));
      const additions = res.items.filter((item) => !existing.has(item.workshopId));
      const nextMods = [...mods, ...additions];
      const discoveredMaps = additions.flatMap((a) => a.mapFolders);
      const nextMaps =
        discoveredMaps.length > 0 ? Array.from(new Set([...parsedMaps, ...discoveredMaps])).join(';') : mapsInput;

      onChange({ mods: nextMods, modFormat, mapsInput: nextMaps });
      setWorkshopInput('');

      const label =
        res.kind === 'collection'
          ? `Collection "${res.collectionTitle || `#${res.sourceId}`}"`
          : `Workshop item #${res.sourceId}`;
      const skippedDupes = res.items.length - additions.length;
      const parts = [`added ${additions.length} mod(s)`];
      if (skippedDupes > 0) parts.push(`${skippedDupes} already present`);
      if (res.skippedNonZomboidCount > 0) {
        parts.push(`${res.skippedNonZomboidCount} non-Zomboid item(s) skipped`);
      }
      setNotice(`Imported snapshot from ${label}: ${parts.join(', ')}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to resolve Steam Workshop URL or ID.');
    } finally {
      setResolving(false);
    }
  };

  const moveMod = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= mods.length) return;
    const next = [...mods];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item);
    onChange({ mods: next, modFormat, mapsInput });
  };

  const removeMod = (workshopId: string) => {
    onChange({ mods: mods.filter((m) => m.workshopId !== workshopId), modFormat, mapsInput });
  };

  const toggleSubMod = (workshopId: string, subId: string) => {
    onChange({
      mods: mods.map((m) =>
        m.workshopId !== workshopId
          ? m
          : {
              ...m,
              subMods: m.subMods.map((s) => (s.id === subId ? { ...s, enabled: !s.enabled } : s)),
            }
      ),
      modFormat,
      mapsInput,
    });
  };

  const addManualSubMod = (workshopId: string) => {
    const tokens = (manualSubInputs[workshopId] ?? '').split(/[;,]/).map(normalizeModIdClient).filter(Boolean);
    if (tokens.length === 0) return;
    onChange({
      mods: mods.map((m) => {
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
      }),
      modFormat,
      mapsInput,
    });
    setManualSubInputs((prev) => ({ ...prev, [workshopId]: '' }));
  };

  return (
    <div
      style={{
        marginBottom: 16,
        padding: 14,
        borderRadius: 'var(--radius-sm)',
        background: 'var(--bg-elevated)',
        border: '1px solid var(--border-subtle)',
        display: 'grid',
        gap: 12,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        <div>
          <strong style={{ fontSize: 13.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Package size={15} /> Steam Workshop Collection &amp; Mod Importer
          </strong>
          <p className="muted" style={{ margin: '3px 0 0', fontSize: 12 }}>
            Paste any public Steam Workshop <strong>Collection URL/ID</strong> or individual <strong>Mod URL/ID</strong>{' '}
            — zero Steam API key required.
          </p>
        </div>
        <a
          href="https://steamcommunity.com/app/108600/workshop/"
          target="_blank"
          rel="noreferrer"
          className="btn btn-sm"
        >
          <ExternalLink size={13} /> Open Steam Workshop
        </a>
      </div>

      {error && (
        <div className="alert alert-danger" style={{ margin: 0 }}>
          {error}
        </div>
      )}
      {notice && (
        <div className="alert alert-info" style={{ margin: 0, fontSize: 12 }}>
          {notice}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input
          className="input"
          style={{ flex: '1 1 280px' }}
          placeholder="Paste Steam Collection URL, Mod URL (?id=...), or numeric Workshop ID..."
          value={workshopInput}
          onChange={(e) => setWorkshopInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleResolve();
            }
          }}
          disabled={resolving}
        />
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={resolving || !workshopInput.trim()}
          onClick={() => void handleResolve()}
        >
          {resolving ? <RefreshCw size={14} className="spin" /> : <Plus size={14} />}{' '}
          {resolving ? 'Resolving...' : 'Import Collection / Mod'}
        </button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="muted" style={{ fontSize: 12 }}>
            INI Format:
          </span>
          <div
            role="group"
            aria-label="Project Zomboid INI Format"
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
              onClick={() => onChange({ mods, modFormat: 'b42', mapsInput })}
            >
              Build 42 (\ModID)
            </button>
            <button
              type="button"
              className={`btn btn-sm ${modFormat === 'b41' ? 'btn-primary' : ''}`}
              style={{ borderRadius: 0, border: 'none' }}
              onClick={() => onChange({ mods, modFormat: 'b41', mapsInput })}
            >
              Legacy Build 41
            </button>
          </div>
        </div>
        <span className="muted" style={{ fontSize: 12 }}>
          {mods.length > 0
            ? `${mods.length} Workshop item${mods.length === 1 ? '' : 's'} · ${activeSubModIds.length} active Mod ID${activeSubModIds.length === 1 ? '' : 's'}`
            : 'No Workshop mods imported yet'}
        </span>
      </div>

      {missingCount > 0 && (
        <div
          style={{
            padding: '8px 10px',
            borderRadius: 6,
            border: '1px solid var(--warning, #f59e0b)',
            background: 'var(--bg-surface, transparent)',
            fontSize: 12,
          }}
        >
          <strong>
            {missingCount} mod{missingCount === 1 ? ' has' : 's have'} no Mod ID in Steam&apos;s description.
          </strong>{' '}
          Type the Mod ID inline below, or click <strong>Deploy &amp; Boot Now</strong> anyway and use{' '}
          <em>Fetch Missing via SteamCMD</em> inside <strong>Manage → Steam Workshop Mods</strong> right after deploy.
        </div>
      )}

      {mods.length > 0 && (
        <div style={{ display: 'grid', gap: 8 }}>
          {mods.map((mod, idx) => {
            const isMissing = mod.subMods.length === 0;
            return (
              <div
                key={mod.workshopId}
                style={{
                  padding: '10px 12px',
                  borderRadius: 6,
                  background: 'var(--bg-surface, transparent)',
                  border: `1px solid ${isMissing ? 'var(--warning, #f59e0b)' : 'var(--border-subtle)'}`,
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12.5 }}>
                    <span className="mono muted">#{idx + 1}</span>
                    <a
                      href={mod.workshopUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{ fontWeight: 600, color: 'inherit', textDecoration: 'none' }}
                    >
                      {mod.title || `Workshop Item #${mod.workshopId}`}
                    </a>
                    <span className="mono muted">({mod.workshopId})</span>
                    {isMissing ? (
                      <span
                        className="badge badge-stopped"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                      >
                        <AlertTriangle size={11} /> Mod ID Missing
                      </span>
                    ) : (
                      <span className="badge" style={{ fontSize: 11 }}>
                        {mod.source === 'manual' ? 'Manual Mod ID' : 'Parsed from Steam'}
                      </span>
                    )}
                  </div>

                  {mod.subMods.length > 0 ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                      {mod.subMods.map((sub) => (
                        <label
                          key={sub.id}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            padding: '3px 7px',
                            borderRadius: 5,
                            border: '1px solid var(--border-subtle)',
                            fontSize: 11.5,
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={sub.enabled}
                            onChange={() => toggleSubMod(mod.workshopId, sub.id)}
                          />
                          <code className="mono">{modFormat === 'b42' ? `\\${sub.id}` : sub.id}</code>
                        </label>
                      ))}
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                      <input
                        className="input mono"
                        style={{ flex: '1 1 200px', fontSize: 12, padding: '5px 8px' }}
                        placeholder="Optional: type Mod ID now (or fetch via SteamCMD after deploy)..."
                        value={manualSubInputs[mod.workshopId] ?? ''}
                        onChange={(e) => setManualSubInputs((prev) => ({ ...prev, [mod.workshopId]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addManualSubMod(mod.workshopId);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!(manualSubInputs[mod.workshopId] ?? '').trim()}
                        onClick={() => addManualSubMod(mod.workshopId)}
                      >
                        Add ID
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
                    aria-label={`Move ${mod.title || mod.workshopId} up`}
                  >
                    <ArrowUp size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={idx === mods.length - 1}
                    onClick={() => moveMod(idx, 1)}
                    aria-label={`Move ${mod.title || mod.workshopId} down`}
                  >
                    <ArrowDown size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => removeMod(mod.workshopId)}
                    aria-label={`Remove ${mod.title || mod.workshopId}`}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            );
          })}

          <div style={{ display: 'grid', gap: 6, paddingTop: 6, borderTop: '1px solid var(--border-subtle)' }}>
            <label
              htmlFor="deploy-pz-maps"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 600 }}
            >
              <MapIcon size={13} /> Custom Map Folders (<code className="mono">Map=</code>)
            </label>
            <input
              id="deploy-pz-maps"
              className="input mono"
              style={{ fontSize: 12 }}
              placeholder="e.g. RavenCreek;BedfordFalls (leave blank for vanilla Muldraugh, KY)"
              value={mapsInput}
              onChange={(e) => onChange({ mods, modFormat, mapsInput: e.target.value })}
            />
            <pre
              className="mono"
              style={{
                margin: 0,
                padding: '8px 10px',
                borderRadius: 6,
                background: 'var(--bg-surface, transparent)',
                border: '1px solid var(--border-subtle)',
                fontSize: 11.5,
                overflowX: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
              }}
            >
              {iniPreview}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
