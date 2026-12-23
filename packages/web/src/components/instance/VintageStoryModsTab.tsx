import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Package, Power, RefreshCw, Search, Trash2, Upload } from 'lucide-react';
import type { VintageStoryInstalledModsResponse } from '@serverforge/shared';
import { api } from '../../api';
import type { PushToastFn } from '../ToastStack';
import { VintageStoryModDbBrowser } from './VintageStoryModDbBrowser';

interface VintageStoryModsTabProps {
  instanceId: string;
  isRunning: boolean;
  onChanged: () => void;
  onToast?: PushToastFn;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function VintageStoryModsTab({ instanceId, isRunning, onChanged, onToast }: VintageStoryModsTabProps) {
  const [subTab, setSubTab] = useState<'installed' | 'moddb'>('installed');
  const [data, setData] = useState<VintageStoryInstalledModsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [needsRestart, setNeedsRestart] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadMods = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getVintageStoryMods(instanceId);
      setData(res);
    } catch (err) {
      onToast?.('error', err instanceof Error ? err.message : 'Failed to load Vintage Story mods.');
    } finally {
      setLoading(false);
    }
  }, [instanceId, onToast]);

  useEffect(() => {
    void loadMods();
  }, [loadMods]);

  const installedModIds = useMemo(() => {
    const ids = new Set<string>();
    for (const mod of data?.mods ?? []) {
      if (mod.modInfo?.modid) ids.add(mod.modInfo.modid.toLowerCase());
    }
    return ids;
  }, [data]);

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      await api.uploadVintageStoryMod(instanceId, file);
      onToast?.('success', `Uploaded ${file.name} into Mods/`);
      if (isRunning) setNeedsRestart(true);
      await loadMods();
      onChanged();
    } catch (err) {
      onToast?.('error', err instanceof Error ? err.message : `Failed to upload ${file.name}.`);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleToggle = async (filename: string) => {
    setBusyFile(filename);
    try {
      const res = await api.toggleVintageStoryMod(instanceId, filename);
      onToast?.('success', `${res.enabled ? 'Enabled' : 'Disabled'} ${res.filename}`);
      if (isRunning) setNeedsRestart(true);
      await loadMods();
      onChanged();
    } catch (err) {
      onToast?.('error', err instanceof Error ? err.message : `Failed to toggle ${filename}.`);
    } finally {
      setBusyFile(null);
    }
  };

  const handleDelete = async (filename: string) => {
    setBusyFile(filename);
    try {
      await api.deleteVintageStoryMod(instanceId, filename);
      onToast?.('success', `Removed ${filename}`);
      if (isRunning) setNeedsRestart(true);
      await loadMods();
      onChanged();
    } catch (err) {
      onToast?.('error', err instanceof Error ? err.message : `Failed to remove ${filename}.`);
    } finally {
      setBusyFile(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section className="panel">
        <div className="panel-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Package size={16} /> Vintage Story Mods &amp; ModDB
          </h2>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,.cs"
              aria-label="Upload Vintage Story mod file"
              style={{ display: 'none' }}
              onChange={(e) => void handleUpload(e.target.files?.[0])}
            />
            <button
              type="button"
              className="btn btn-sm"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={14} /> {uploading ? 'Uploading...' : 'Upload .zip / .cs'}
            </button>
            <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void loadMods()}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>
        <div className="panel-body">
          <p style={{ marginTop: 0, marginBottom: 12, fontSize: 13, color: 'var(--text-secondary)' }}>
            Mods placed in <code>Mods/</code> are automatically offered and synced to joining Vintage Story players.
            {data?.serverVersion && (
              <>
                {' '}
                Server version: <strong>v{data.serverVersion}</strong> ({data.channel}).
              </>
            )}
          </p>

          {needsRestart && isRunning && (
            <div className="alert-banner alert-warning" style={{ marginBottom: 12 }}>
              Mods changed while the server is running. Restart the server to load the updated mod set.
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
            <button
              type="button"
              className={`btn btn-sm ${subTab === 'installed' ? 'btn-primary' : ''}`}
              onClick={() => setSubTab('installed')}
            >
              <Package size={14} /> Installed Mods ({data?.mods.length ?? 0})
            </button>
            <button
              type="button"
              className={`btn btn-sm ${subTab === 'moddb' ? 'btn-primary' : ''}`}
              onClick={() => setSubTab('moddb')}
            >
              <Search size={14} /> Browse ModDB
            </button>
          </div>

          {subTab === 'installed' ? (
            loading ? (
              <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Loading installed mods...</p>
            ) : !data || data.mods.length === 0 ? (
              <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                No mods installed in <code>Mods/</code> yet. Upload a <code>.zip</code> or <code>.cs</code> mod, or
                switch to <strong>Browse ModDB</strong> for one-click installs.
              </p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Mod</th>
                      <th>File</th>
                      <th>Version</th>
                      <th>Status</th>
                      <th>Size</th>
                      <th style={{ textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.mods.map((mod) => (
                      <tr key={mod.filename}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{mod.modInfo?.name ?? mod.filename}</div>
                          {mod.modInfo?.modid && (
                            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                              <code>{mod.modInfo.modid}</code>
                              {mod.modInfo.side ? ` · ${mod.modInfo.side}` : ''}
                            </div>
                          )}
                        </td>
                        <td>
                          <code>{mod.filename}</code>
                        </td>
                        <td>{mod.modInfo?.version ? `v${mod.modInfo.version}` : '—'}</td>
                        <td>
                          <span className={`badge ${mod.enabled ? 'badge-success' : ''}`}>
                            {mod.enabled ? 'Enabled' : 'Disabled'}
                          </span>
                        </td>
                        <td>{formatBytes(mod.sizeBytes)}</td>
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyFile === mod.filename}
                              onClick={() => void handleToggle(mod.filename)}
                            >
                              <Power size={13} /> {mod.enabled ? 'Disable' : 'Enable'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={busyFile === mod.filename}
                              onClick={() => void handleDelete(mod.filename)}
                              aria-label={`Delete ${mod.filename}`}
                            >
                              <Trash2 size={13} /> Remove
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : (
            <VintageStoryModDbBrowser
              instanceId={instanceId}
              serverVersion={data?.serverVersion ?? null}
              installedModIds={installedModIds}
              onInstalled={() => {
                if (isRunning) setNeedsRestart(true);
                void loadMods();
                onChanged();
              }}
              onToast={onToast}
            />
          )}
        </div>
      </section>
    </div>
  );
}
