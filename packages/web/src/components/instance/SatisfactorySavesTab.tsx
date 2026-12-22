import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, Play, Plus, RefreshCw, Save, Upload } from 'lucide-react';
import type { SatisfactorySavesResponse } from '@serverforge/shared';
import { api } from '../../api';
import { ToggleSwitch } from '../ToggleSwitch';
import type { PushToastFn } from '../ToastStack';

interface SatisfactorySavesTabProps {
  instanceId: string;
  isRunning: boolean;
  onChanged?: () => void;
  onToast?: PushToastFn;
}

function formatBytes(bytes: number): string {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null || seconds <= 0) return '—';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
}

export function SatisfactorySavesTab({ instanceId, isRunning, onChanged, onToast }: SatisfactorySavesTabProps) {
  const [data, setData] = useState<SatisfactorySavesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [loadAfterUpload, setLoadAfterUpload] = useState(true);
  const [namedSaveInput, setNamedSaveInput] = useState('');
  const [savingNamed, setSavingNamed] = useState(false);
  const [loadingSaveName, setLoadingSaveName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadSaves = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getSatisfactorySaves(instanceId);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Satisfactory saves');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSaves();
  }, [instanceId, isRunning]);

  const handleUpload = async (file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.sav')) {
      setError('Please select a Satisfactory .sav file.');
      return;
    }
    setUploading(true);
    setUploadPercent(0);
    setError(null);
    try {
      const res = await api.uploadSatisfactorySave(
        instanceId,
        file,
        loadAfterUpload && Boolean(data?.paired && isRunning),
        (pct) => setUploadPercent(pct)
      );
      setData(res.saves);
      onChanged?.();
      onToast?.(
        'success',
        `Uploaded "${res.uploaded.filename}"${res.backupFile ? ` (previous save backed up)` : ''}${res.loadedViaApi ? ' and loaded on server.' : '.'}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to upload .sav file';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setUploading(false);
      setUploadPercent(0);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleCreateNamedSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = namedSaveInput.trim();
    if (!clean) return;
    setSavingNamed(true);
    setError(null);
    try {
      const res = await api.createSatisfactorySave(instanceId, clean);
      setData(res.saves);
      setNamedSaveInput('');
      onChanged?.();
      onToast?.('success', `Saved world as "${res.created.saveName}".`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to trigger named save';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSavingNamed(false);
    }
  };

  const handleLoadSave = async (saveName: string) => {
    setLoadingSaveName(saveName);
    setError(null);
    try {
      const res = await api.loadSatisfactorySave(instanceId, saveName, false);
      setData(res.saves);
      onChanged?.();
      onToast?.('success', `Loaded "${res.loaded.saveName}" on the Satisfactory server.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load save';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setLoadingSaveName(null);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <div className="alert alert-danger">{error}</div>}

      <div className="card">
        <div className="section-header" style={{ marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0 }}>Satisfactory .sav Save Manager</h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Upload single-player <code>.sav</code> factories, download server saves, trigger Named Saves, or switch
              active saves via the HTTPS API. Overwriting an existing save automatically creates a safety backup.
            </p>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => void loadSaves()} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>

        {data?.apiWarning && (
          <div className="alert alert-info" style={{ marginBottom: 14, fontSize: 12.5 }}>
            {data.apiWarning}
          </div>
        )}

        {/* Upload .sav & Trigger Named Save Row */}
        <div className="form-grid" style={{ marginBottom: 18 }}>
          <div
            style={{
              padding: 14,
              borderRadius: 10,
              border: '1px dashed var(--border-strong)',
              background: 'var(--bg-elevated)',
              display: 'grid',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <strong style={{ fontSize: 13.5 }}>Upload .sav File</strong>
              <input
                ref={fileInputRef}
                type="file"
                accept=".sav"
                style={{ display: 'none' }}
                onChange={(e) => void handleUpload(e.target.files?.[0] ?? null)}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} /> {uploading ? `Uploading ${uploadPercent}%...` : 'Choose .sav File'}
              </button>
            </div>
            <ToggleSwitch
              checked={loadAfterUpload}
              onChange={setLoadAfterUpload}
              label="Load save immediately via HTTPS API (when running & paired)"
            />
            <span className="muted" style={{ fontSize: 12 }}>
              <code>.sav</code> uploads are safely whitelisted even when Host Lockdown is enabled.
            </span>
          </div>

          <form
            onSubmit={handleCreateNamedSave}
            style={{
              padding: 14,
              borderRadius: 10,
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-elevated)',
              display: 'grid',
              gap: 10,
            }}
          >
            <strong style={{ fontSize: 13.5 }}>Trigger Live Named Save</strong>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input"
                placeholder="e.g. Phase4_Milestone_Backup"
                value={namedSaveInput}
                onChange={(e) => setNamedSaveInput(e.target.value)}
                disabled={!isRunning || !data?.paired || savingNamed}
              />
              <button
                type="submit"
                className="btn btn-sm"
                disabled={!isRunning || !data?.paired || savingNamed || !namedSaveInput.trim()}
              >
                <Save size={14} /> {savingNamed ? 'Saving...' : 'Save Now'}
              </button>
            </div>
            <span className="muted" style={{ fontSize: 12 }}>
              {isRunning && data?.paired
                ? 'Triggers SaveGame immediately via the Satisfactory HTTPS API.'
                : 'Start and pair the Satisfactory server in the Satisfactory Settings tab to trigger live Named Saves.'}
            </span>
          </form>
        </div>

        {/* Saves Table */}
        {loading && !data ? (
          <p className="muted">Scanning Satisfactory saves...</p>
        ) : (data?.saves.length ?? 0) === 0 ? (
          <div className="empty-state" style={{ padding: 24 }}>
            <Plus size={22} className="muted" />
            <p className="muted" style={{ marginTop: 8 }}>
              No <code>.sav</code> files found yet in <code style={{ fontSize: 11.5 }}>{data?.savesDir}</code>. Upload a
              single-player factory save above to get started!
            </p>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Save Name</th>
                  <th>Session</th>
                  <th>Play Time</th>
                  <th>Size</th>
                  <th>Modified</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {data!.saves.map((save) => (
                  <tr key={save.filename}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <strong className="mono" style={{ fontSize: 12.5 }}>
                          {save.saveName}
                        </strong>
                        {save.isActive && (
                          <span className="badge badge-running" style={{ fontSize: 10.5 }}>
                            <CheckCircle2 size={11} /> Active
                          </span>
                        )}
                      </div>
                    </td>
                    <td>{save.sessionName}</td>
                    <td className="tabular">{formatDuration(save.playDurationSeconds)}</td>
                    <td className="tabular">{formatBytes(save.sizeBytes)}</td>
                    <td className="muted" style={{ fontSize: 12 }}>
                      {new Date(save.modifiedAt).toLocaleString()}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={!isRunning || !data?.paired || loadingSaveName === save.saveName}
                          title={
                            isRunning && data?.paired
                              ? 'Load this save live via Satisfactory HTTPS API'
                              : 'Start & pair server to switch saves live'
                          }
                          onClick={() => void handleLoadSave(save.saveName)}
                        >
                          <Play size={12} /> {loadingSaveName === save.saveName ? 'Loading...' : 'Load'}
                        </button>
                        <a
                          className="btn btn-sm"
                          href={api.getSatisfactorySaveDownloadUrl(instanceId, save.saveName)}
                          download={save.filename}
                        >
                          <Download size={12} /> Download
                        </a>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
