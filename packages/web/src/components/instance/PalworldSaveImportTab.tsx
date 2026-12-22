import React, { useEffect, useRef, useState } from 'react';
import { FolderInput, Info, RefreshCw, ShieldAlert, Upload } from 'lucide-react';
import type { PalworldImportSaveResult, PalworldLocalSavesResponse } from '@serverforge/shared';
import { api } from '../../api';
import type { ConfirmDialogOptions } from '../ConfirmModal';
import type { PushToastFn } from '../ToastStack';

interface PalworldSaveImportTabProps {
  instanceId: string;
  isRunning: boolean;
  onImported?: () => void;
  onConfirm?: (opts: ConfirmDialogOptions) => Promise<boolean>;
  onToast?: PushToastFn;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function PalworldSaveImportTab({
  instanceId,
  isRunning,
  onImported,
  onConfirm,
  onToast,
}: PalworldSaveImportTabProps) {
  const [scan, setScan] = useState<PalworldLocalSavesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [manualPath, setManualPath] = useState('');
  const [customServerName, setCustomServerName] = useState('');
  const [importing, setImporting] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [lastResult, setLastResult] = useState<PalworldImportSaveResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const zipInputRef = useRef<HTMLInputElement | null>(null);

  const loadLocalSaves = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getPalworldLocalSaves(instanceId);
      setScan(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to scan local Palworld saves');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadLocalSaves();
  }, [instanceId]);

  const confirmOverwriteIfNeeded = async (label: string): Promise<boolean> => {
    if (!onConfirm) return true;
    return onConfirm({
      title: 'Import Palworld Co-Op Save?',
      message: `Import "${label}" into this dedicated server? Any existing save in SaveGames/0/ will automatically be backed up first, and GameUserSettings.ini DedicatedServerName will be updated to match.${isRunning ? ' Stop and restart the server after importing so Palworld loads the new world.' : ''}`,
      confirmLabel: 'Backup Existing & Import',
    });
  };

  const handleImportFolder = async (sourcePath: string, label?: string) => {
    const clean = sourcePath.trim();
    if (!clean) return;
    if (!(await confirmOverwriteIfNeeded(label || clean))) return;

    setImporting(true);
    setError(null);
    try {
      const res = await api.importPalworldSaveFolder(instanceId, {
        sourcePath: clean,
        dedicatedServerName: customServerName.trim() || undefined,
      });
      setLastResult(res);
      onImported?.();
      onToast?.('success', `Imported Palworld save as "${res.dedicatedServerName}" (${res.copiedFiles} files).`);
      await loadLocalSaves();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Save import failed';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setImporting(false);
    }
  };

  const handleUploadZip = async (file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setError('Please select a .zip archive containing your Palworld save folder (Level.sav + Players/).');
      return;
    }
    if (!(await confirmOverwriteIfNeeded(file.name))) {
      if (zipInputRef.current) zipInputRef.current.value = '';
      return;
    }

    setImporting(true);
    setUploadPercent(0);
    setError(null);
    try {
      const res = await api.importPalworldSaveZip(instanceId, file, customServerName.trim() || undefined, (pct) =>
        setUploadPercent(pct)
      );
      setLastResult(res);
      onImported?.();
      onToast?.('success', `Imported ZIP save as "${res.dedicatedServerName}" (${res.copiedFiles} files).`);
      await loadLocalSaves();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'ZIP save import failed';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setImporting(false);
      setUploadPercent(0);
      if (zipInputRef.current) zipInputRef.current.value = '';
    }
  };

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <div className="alert alert-danger">{error}</div>}

      {/* Host GUID Migration Guidance */}
      <div className="alert alert-info" style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13 }}>
        <Info size={16} style={{ flexShrink: 0, marginTop: 2 }} />
        <div>
          <strong>Co-Op Host Player GUID Note:</strong> When migrating a single-player or 4-player co-op save onto a
          dedicated server, co-op guests keep their characters automatically, while the former host is saved under GUID{' '}
          <code>00000000000000000000000000000001.sav</code>. To transfer the host&apos;s character &amp; guild
          ownership, have the host join once and run a community GUID transfer tool (such as{' '}
          <code>palworld-host-save-fix</code>).
        </div>
      </div>

      {lastResult && (
        <div className="alert alert-success" style={{ fontSize: 13 }}>
          <strong>Import complete!</strong> Copied {lastResult.copiedFiles} file(s) ({lastResult.playerFileCount} player
          save(s)) to <code>SaveGames/0/{lastResult.dedicatedServerName}/</code> and updated{' '}
          <code>DedicatedServerName={lastResult.dedicatedServerName}</code> in <code>GameUserSettings.ini</code>.
          {lastResult.backupDir && (
            <div style={{ marginTop: 4 }}>
              Previous dedicated save safely backed up to <code>{lastResult.backupDir}</code>.
            </div>
          )}
        </div>
      )}

      {/* 1. Auto-Detected Host Local Saves */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 12 }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <FolderInput size={16} /> Co-Op / Local Save Import Helper
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Scans <code>{scan?.scannedRoot ?? '%LOCALAPPDATA%\\Pal\\Saved\\SaveGames'}</code> on the host PC, copies
              the selected world into <code>SaveGames/0/&lt;DedicatedServerName&gt;/</code>, and updates{' '}
              <code>GameUserSettings.ini</code> automatically.
            </p>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => void loadLocalSaves()} disabled={loading}>
            <RefreshCw size={14} /> Rescan
          </button>
        </div>

        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 14, fontSize: 12.5 }} className="muted">
          <span>
            Current <code>DedicatedServerName</code>:{' '}
            <strong>{scan?.currentDedicatedServerName ?? '(not set yet)'}</strong>
          </span>
          <span>
            Existing Dedicated Save:{' '}
            <strong>{scan?.existingDedicatedSavePresent ? 'Present (auto-backed up before import)' : 'None'}</strong>
          </span>
        </div>

        {scan?.hostLockdownActive && (
          <div
            className="alert alert-info"
            style={{ marginBottom: 14, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}
          >
            <ShieldAlert size={15} />
            <span>
              Host Filesystem Lockdown is enabled — host folder scanning is disabled. Use the{' '}
              <strong>Upload Save ZIP</strong> option below to import your world safely.
            </span>
          </div>
        )}

        {!scan?.hostLockdownActive && (
          <>
            {loading && !scan ? (
              <p className="muted">Scanning local Palworld saves...</p>
            ) : (scan?.candidates.length ?? 0) === 0 ? (
              <p className="muted" style={{ fontSize: 13 }}>
                No local co-op saves detected under <code>{scan?.scannedRoot}</code>. You can paste a folder path or
                upload a <code>.zip</code> below.
              </p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="data-table" style={{ width: '100%' }}>
                  <thead>
                    <tr>
                      <th>Save Hash</th>
                      <th>Steam User</th>
                      <th>Players</th>
                      <th>Size</th>
                      <th>Last Modified</th>
                      <th style={{ textAlign: 'right' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scan!.candidates.map((cand) => (
                      <tr key={cand.fullPath}>
                        <td className="mono" style={{ fontSize: 12 }}>
                          {cand.saveHash}
                        </td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          {cand.steamUserId}
                        </td>
                        <td className="tabular">{cand.playerFileCount}</td>
                        <td className="tabular">{formatBytes(cand.sizeBytes)}</td>
                        <td className="muted" style={{ fontSize: 12 }}>
                          {new Date(cand.modifiedAt).toLocaleString()}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={importing}
                            onClick={() => void handleImportFolder(cand.fullPath, cand.saveHash)}
                          >
                            Import World
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

      {/* 2. Manual Folder Path + ZIP Archive Upload */}
      <div className="form-grid">
        <div className="card">
          <h4 style={{ margin: '0 0 8px' }}>Import from Host Folder Path</h4>
          <p className="muted" style={{ margin: '0 0 12px', fontSize: 12.5 }}>
            Paste the full path to a Palworld save folder containing <code>Level.sav</code> and <code>Players/</code>.
          </p>
          <div style={{ display: 'grid', gap: 10 }}>
            <input
              className="input mono"
              placeholder="C:\Users\You\AppData\Local\Pal\Saved\SaveGames\7656119...\ABC123..."
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              disabled={importing || Boolean(scan?.hostLockdownActive)}
            />
            <input
              className="input"
              placeholder="Optional DedicatedServerName override (defaults to folder name)"
              value={customServerName}
              onChange={(e) => setCustomServerName(e.target.value)}
              disabled={importing}
            />
            <div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={importing || !manualPath.trim() || Boolean(scan?.hostLockdownActive)}
                onClick={() => void handleImportFolder(manualPath)}
              >
                <FolderInput size={14} /> {importing ? 'Importing...' : 'Import Folder'}
              </button>
            </div>
          </div>
        </div>

        <div className="card">
          <h4 style={{ margin: '0 0 8px' }}>Upload Zipped Save (.zip)</h4>
          <p className="muted" style={{ margin: '0 0 12px', fontSize: 12.5 }}>
            Ideal when managing ServerForge from another PC on your home LAN (or when Host Lockdown is enabled). Zip the
            folder containing <code>Level.sav</code> and upload it here.
          </p>
          <input
            ref={zipInputRef}
            type="file"
            accept=".zip"
            style={{ display: 'none' }}
            onChange={(e) => void handleUploadZip(e.target.files?.[0] ?? null)}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={importing}
            onClick={() => zipInputRef.current?.click()}
          >
            <Upload size={14} />{' '}
            {importing && uploadPercent > 0 ? `Uploading ${uploadPercent}%...` : 'Choose Save .zip'}
          </button>
        </div>
      </div>
    </div>
  );
}
