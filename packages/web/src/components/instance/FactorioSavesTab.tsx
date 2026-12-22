import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, Map as MapIcon, Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import type { FactorioMapGenPresetId, FactorioSavesResponse } from '@serverforge/shared';
import { api } from '../../api';
import { ToggleSwitch } from '../ToggleSwitch';
import type { PushToastFn } from '../ToastStack';

interface FactorioSavesTabProps {
  instanceId: string;
  isRunning: boolean;
  onChanged?: () => void;
  onToast?: PushToastFn;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function FactorioSavesTab({ instanceId, isRunning, onChanged, onToast }: FactorioSavesTabProps) {
  const [data, setData] = useState<FactorioSavesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [creating, setCreating] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newSaveName, setNewSaveName] = useState('new-factory');
  const [preset, setPreset] = useState<FactorioMapGenPresetId>('default');
  const [seedText, setSeedText] = useState('');
  const [setNewActive, setSetNewActive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadSaves = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getFactorioSaves(instanceId);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load saves');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSaves();
  }, [instanceId]);

  const handleUploadFile = async (file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setError('Please select a Factorio .zip save file.');
      return;
    }
    setUploading(true);
    setUploadPercent(0);
    setError(null);
    try {
      const res = await api.uploadFactorioSave(instanceId, file, true, (pct) => setUploadPercent(pct));
      setData(res.saves);
      onChanged?.();
      onToast?.('success', `Uploaded "${res.uploaded.filename}" and set as active save.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to upload save';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setUploading(false);
      setUploadPercent(0);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSelectSave = async (filename: string) => {
    setError(null);
    try {
      const res = await api.selectFactorioSave(instanceId, filename);
      setData(res);
      onChanged?.();
      onToast?.(
        'success',
        isRunning
          ? `Selected "${filename}". Restart the server to load it.`
          : `Selected "${filename}" as the active save.`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to select save';
      setError(msg);
      onToast?.('error', msg);
    }
  };

  const handleDeleteSave = async (filename: string) => {
    setError(null);
    try {
      const res = await api.deleteFactorioSave(instanceId, filename);
      setData(res);
      onChanged?.();
      onToast?.('success', `Deleted "${filename}".`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete save';
      setError(msg);
      onToast?.('error', msg);
    }
  };

  const handleCreateMap = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = newSaveName.trim();
    if (!trimmedName) {
      setError('Please enter a save name.');
      return;
    }
    const trimmedSeed = seedText.trim();
    const parsedSeed = trimmedSeed ? Number.parseInt(trimmedSeed, 10) : null;
    if (trimmedSeed && (Number.isNaN(parsedSeed) || parsedSeed! < 0 || parsedSeed! > 4294967295)) {
      setError('Seed must be a whole number between 0 and 4294967295 (or leave blank for random).');
      return;
    }

    setCreating(true);
    setError(null);
    try {
      const res = await api.createFactorioMap(instanceId, {
        saveName: trimmedName,
        preset,
        seed: parsedSeed,
        setAsActive: setNewActive,
      });
      setData(res.saves);
      setShowCreateModal(false);
      setSeedText('');
      onChanged?.();
      onToast?.(
        'success',
        `Generated new map "${res.created.filename}" (${res.created.preset}).${isRunning ? ' Restart server to load it.' : ''}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to generate map';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setCreating(false);
    }
  };

  const selectedPresetInfo = data?.mapGenPresets.find((p) => p.id === preset);

  return (
    <div className="card">
      <div className="section-header" style={{ marginBottom: 14 }}>
        <div>
          <h3 style={{ margin: 0 }}>Factorio Saves &amp; Map Generator</h3>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Upload an existing <code>.zip</code> save from your PC, switch active worlds, or generate a brand-new map
            with a preset and seed.
          </p>
        </div>
        <div className="btn-row">
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,application/zip"
            style={{ display: 'none' }}
            onChange={(e) => void handleUploadFile(e.target.files?.[0] ?? null)}
          />
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading || creating}
          >
            <Upload size={14} /> {uploading ? `Uploading (${uploadPercent}%)...` : 'Upload .zip Save'}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setShowCreateModal((prev) => !prev)}
            disabled={creating || uploading}
          >
            <Plus size={14} /> Generate New Map
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void loadSaves()} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="alert alert-danger" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      {showCreateModal && (
        <form
          onSubmit={(e) => void handleCreateMap(e)}
          className="subcard"
          style={{ padding: 14, borderRadius: 10, border: '1px solid var(--accent)', marginBottom: 16 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <MapIcon size={16} />
            <strong>Generate New Factorio Map</strong>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
            <div className="form-group">
              <label>Save Name</label>
              <input
                className="input"
                value={newSaveName}
                onChange={(e) => setNewSaveName(e.target.value)}
                placeholder="e.g. megabase-2026"
                required
              />
            </div>
            <div className="form-group">
              <label>Map-Gen Preset</label>
              <select
                className="input"
                value={preset}
                onChange={(e) => setPreset(e.target.value as FactorioMapGenPresetId)}
              >
                {(data?.mapGenPresets ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-group">
              <label>Seed (optional, blank = random)</label>
              <input
                className="input"
                type="number"
                min={0}
                max={4294967295}
                value={seedText}
                onChange={(e) => setSeedText(e.target.value)}
                placeholder="Random"
              />
            </div>
          </div>
          {selectedPresetInfo && (
            <p className="muted" style={{ margin: '8px 0 10px', fontSize: 12 }}>
              <strong>{selectedPresetInfo.name}:</strong> {selectedPresetInfo.description}
            </p>
          )}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 10,
            }}
          >
            <ToggleSwitch
              checked={setNewActive}
              label="Set as active save after generating"
              onChange={setSetNewActive}
            />
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowCreateModal(false)}
                disabled={creating}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn-primary btn-sm" disabled={creating}>
                {creating ? 'Generating Map...' : 'Create Map'}
              </button>
            </div>
          </div>
        </form>
      )}

      {loading && !data ? (
        <p className="muted">Loading saves...</p>
      ) : !data || data.saves.length === 0 ? (
        <p className="muted">
          No Factorio <code>.zip</code> saves found yet. Start the server once to auto-generate a map, upload a save, or
          click <strong>Generate New Map</strong>.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Save File</th>
                <th>Size</th>
                <th>Last Modified</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.saves.map((save) => (
                <tr key={save.filename}>
                  <td>
                    <code>{save.filename}</code>
                  </td>
                  <td>{formatBytes(save.sizeBytes)}</td>
                  <td>{new Date(save.modifiedAt).toLocaleString()}</td>
                  <td>
                    {save.isActive ? (
                      <span
                        className="badge badge-success"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                      >
                        <CheckCircle2 size={12} /> {save.isPinned ? 'Active (Pinned)' : 'Active (Latest)'}
                      </span>
                    ) : (
                      <span className="muted" style={{ fontSize: 12 }}>
                        Inactive
                      </span>
                    )}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
                      {!save.isActive && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => void handleSelectSave(save.filename)}
                        >
                          Set Active
                        </button>
                      )}
                      <a
                        className="btn btn-sm"
                        href={api.getFactorioSaveDownloadUrl(instanceId, save.filename)}
                        download={save.filename}
                      >
                        <Download size={14} /> Download
                      </a>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={isRunning && save.isActive}
                        title={
                          isRunning && save.isActive ? 'Stop the server before deleting the active save' : 'Delete save'
                        }
                        onClick={() => void handleDeleteSave(save.filename)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
