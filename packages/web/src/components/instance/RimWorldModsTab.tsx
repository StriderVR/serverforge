import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Download, Package, Plus, RefreshCw, RotateCw, Save } from 'lucide-react';
import type { RimWorldModPolicy, RimWorldWorkshopModEntry } from '@serverforge/shared';
import { api } from '../../api';
import type { PushToastFn } from '../ToastStack';
import { RimWorldDlcBar, RimWorldModList } from './RimWorldModList';

interface RimWorldModsTabProps {
  instanceId: string;
  isRunning: boolean;
  onChanged?: () => void;
  onToast?: PushToastFn;
}

export function RimWorldModsTab({ instanceId, isRunning, onChanged, onToast }: RimWorldModsTabProps) {
  const [mods, setMods] = useState<RimWorldWorkshopModEntry[]>([]);
  const [allowAllMods, setAllowAllMods] = useState(false);
  const [enforceSettings, setEnforceSettings] = useState(false);
  const [steamWorkshopUrl, setSteamWorkshopUrl] = useState('');
  const [workshopInput, setWorkshopInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [fetchingMissing, setFetchingMissing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadMods = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getRimWorldMods(instanceId);
      setMods(res.mods);
      setAllowAllMods(res.allowAllMods);
      setEnforceSettings(res.enforceSettings);
      setSteamWorkshopUrl(res.steamWorkshopUrl);
      setDirty(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load RimWorld Together Workshop mods.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadMods();
  }, [instanceId]);

  const missingWorkshopIds = useMemo(
    () => mods.filter((m) => !m.packageId.trim() && m.workshopId).map((m) => m.workshopId!),
    [mods]
  );

  const modConfigPreview = useMemo(() => {
    const entries = mods
      .filter((m) => m.packageId.trim())
      .map((m) => ({
        Type: m.policy === 'optional' ? 1 : 0,
        ModName: m.name,
        ModID: m.packageId.trim().toLowerCase(),
        Settings: null,
      }));
    return JSON.stringify(
      { AllowAllMods: allowAllMods, EnforceSettings: enforceSettings, ModOrder: null, ModConfigs: entries },
      null,
      2
    );
  }, [mods, allowAllMods, enforceSettings]);

  const handleImportWorkshop = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = workshopInput.trim();
    if (!trimmed) return;
    setResolving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.resolveInstanceRimWorldMods(instanceId, trimmed);
      setMods((prev) => {
        const next = [...prev];
        for (const item of res.items) {
          const exists = next.some(
            (m) =>
              (item.workshopId && m.workshopId === item.workshopId) ||
              (item.packageId && m.packageId.toLowerCase() === item.packageId.toLowerCase())
          );
          if (!exists) next.push(item);
        }
        return next;
      });
      if (res.collectionUrl && !steamWorkshopUrl.trim()) setSteamWorkshopUrl(res.collectionUrl);
      setWorkshopInput('');
      setDirty(true);
      const msg =
        res.kind === 'collection'
          ? `Imported ${res.items.length} RimWorld mod(s) from "${res.collectionTitle ?? res.sourceId}".`
          : `Added ${res.items[0]?.name ?? `Workshop #${res.sourceId}`}.`;
      setNotice(msg);
      onToast?.('success', msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to resolve Steam Workshop URL or ID.');
    } finally {
      setResolving(false);
    }
  };

  const handleFetchMissing = async () => {
    if (missingWorkshopIds.length === 0) return;
    setFetchingMissing(true);
    setError(null);
    try {
      const res = await api.fetchMissingRimWorldMods(instanceId, missingWorkshopIds);
      setMods((prev) =>
        prev.map((m) => {
          if (!m.workshopId || !res.resolved[m.workshopId]) return m;
          const info = res.resolved[m.workshopId];
          return {
            ...m,
            packageId: info.packageId,
            name: info.name || m.name,
            supportedVersions: info.supportedVersions,
            source: 'about.xml',
          };
        })
      );
      setDirty(true);
      const msg = `Resolved ${Object.keys(res.resolved).length} package ID(s) from About.xml via SteamCMD.`;
      setNotice(msg);
      onToast?.('success', msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch Workshop metadata via SteamCMD.');
    } finally {
      setFetchingMissing(false);
    }
  };

  const handleDlcChange = (dlc: { packageId: string; name: string }, state: 'off' | RimWorldModPolicy) => {
    setMods((prev) => {
      const filtered = prev.filter((m) => m.packageId.toLowerCase() !== dlc.packageId);
      if (state === 'off') return filtered;
      return [
        ...filtered,
        {
          workshopId: null,
          packageId: dlc.packageId,
          name: dlc.name,
          policy: state,
          isBuiltin: false,
          previewUrl: null,
          workshopUrl: null,
          fileSizeBytes: null,
          updatedAt: null,
          supportedVersions: [],
          source: 'builtin',
        },
      ];
    });
    setDirty(true);
  };

  const handleSave = async (restartIfRunning: boolean) => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.updateRimWorldMods(instanceId, {
        allowAllMods,
        enforceSettings,
        steamWorkshopUrl: steamWorkshopUrl.trim(),
        mods,
        restartIfRunning,
      });
      setMods(res.mods);
      setAllowAllMods(res.allowAllMods);
      setEnforceSettings(res.enforceSettings);
      setSteamWorkshopUrl(res.steamWorkshopUrl);
      setDirty(false);
      const msg = res.restarted
        ? 'Saved Configs/ModConfig.json and restarted the server.'
        : 'Saved Configs/ModConfig.json successfully.';
      setNotice(msg);
      onToast?.('success', msg);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save RimWorld Together mods.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      <section className="panel">
        <div className="panel-header">
          <h3 style={{ display: 'flex', alignItems: 'center', gap: 8, margin: 0 }}>
            <Package size={16} /> Mod Enforcement &amp; Steam Workshop Import
          </h3>
          <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void loadMods()}>
            <RefreshCw size={13} /> Reload
          </button>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={!allowAllMods}
                onChange={(e) => {
                  setAllowAllMods(!e.target.checked);
                  setDirty(true);
                }}
              />
              <span>Enforce Mod List (reject unlisted mods)</span>
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={enforceSettings}
                onChange={(e) => {
                  setEnforceSettings(e.target.checked);
                  setDirty(true);
                }}
              />
              <span>Enforce Mod Settings</span>
            </label>
          </div>
          <div className="field">
            <label htmlFor="rw-workshop-collection-url">Steam Workshop Collection URL (shared with clients)</label>
            <input
              id="rw-workshop-collection-url"
              type="text"
              className="input"
              placeholder="https://steamcommunity.com/sharedfiles/filedetails/?id=..."
              value={steamWorkshopUrl}
              onChange={(e) => {
                setSteamWorkshopUrl(e.target.value);
                setDirty(true);
              }}
            />
          </div>
          <form onSubmit={(e) => void handleImportWorkshop(e)} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              type="text"
              className="input"
              style={{ flex: 1, minWidth: 260 }}
              placeholder="Paste Steam Workshop Collection URL, Mod URL, or numeric ID..."
              value={workshopInput}
              onChange={(e) => setWorkshopInput(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={resolving || !workshopInput.trim()}>
              <Plus size={14} /> {resolving ? 'Resolving...' : 'Import from Steam Workshop'}
            </button>
          </form>
          {missingWorkshopIds.length > 0 && (
            <div
              className="alert alert-warning"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <AlertTriangle size={15} /> {missingWorkshopIds.length} Workshop mod(s) are missing a RimWorld
                packageId.
              </span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={fetchingMissing}
                onClick={() => void handleFetchMissing()}
              >
                <Download size={13} /> {fetchingMissing ? 'Fetching...' : 'Fetch Missing Package IDs via SteamCMD'}
              </button>
            </div>
          )}
        </div>
      </section>

      <RimWorldDlcBar mods={mods} onChangeDlc={handleDlcChange} />

      <section className="panel">
        <div className="panel-header">
          <h3 style={{ margin: 0 }}>Configured Mods ({mods.length})</h3>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={saving || !dirty}
              onClick={() => void handleSave(false)}
            >
              <Save size={13} /> {saving ? 'Saving...' : 'Save ModConfig.json'}
            </button>
            {isRunning && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={saving || !dirty}
                onClick={() => void handleSave(true)}
              >
                <RotateCw size={13} /> Save &amp; Restart
              </button>
            )}
          </div>
        </div>
        <div className="panel-body">
          <RimWorldModList
            mods={mods}
            previewJson={modConfigPreview}
            onChangePolicy={(idx, policy) => {
              setMods((prev) => prev.map((m, i) => (i === idx ? { ...m, policy } : m)));
              setDirty(true);
            }}
            onChangePackageId={(idx, packageId) => {
              setMods((prev) => prev.map((m, i) => (i === idx ? { ...m, packageId, source: 'manual' } : m)));
              setDirty(true);
            }}
            onRemove={(idx) => {
              setMods((prev) => prev.filter((_, i) => i !== idx));
              setDirty(true);
            }}
          />
        </div>
      </section>
    </div>
  );
}
