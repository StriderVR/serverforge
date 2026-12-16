import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Code, Eye, EyeOff, Lock, RefreshCw, Save } from 'lucide-react';
import {
  SECRET_MASK_SENTINEL,
  type ConfigFileField,
  type ConfigFileFieldValue,
  type ConfigFileSpec,
  type SchemaConfigReadResponse,
} from '@serverforge/shared';
import { api } from '../../api';
import { ToggleSwitch } from '../ToggleSwitch';
import type { PushToastFn } from '../ToastStack';

interface SchemaSettingsTabProps {
  instanceId: string;
  configFiles: ConfigFileSpec[];
  isRunning: boolean;
  onSaved?: () => void;
  onToast?: PushToastFn;
}

export function SchemaSettingsTab({
  instanceId,
  configFiles,
  isRunning,
  onSaved,
  onToast,
}: SchemaSettingsTabProps) {
  const [selectedFileId, setSelectedFileId] = useState<string>(configFiles[0]?.id ?? '');
  const [data, setData] = useState<SchemaConfigReadResponse | null>(null);
  const [draft, setDraft] = useState<Record<string, ConfigFileFieldValue | null>>({});
  const [dirtyKeys, setDirtyKeys] = useState<Set<string>>(new Set());
  const [revealedSecrets, setRevealedSecrets] = useState<Set<string>>(new Set());
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState('');
  const [rawDirty, setRawDirty] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!configFiles.some((f) => f.id === selectedFileId)) {
      setSelectedFileId(configFiles[0]?.id ?? '');
    }
  }, [configFiles, selectedFileId]);

  const loadConfig = async (fileId: string, revealSecrets = false) => {
    if (!fileId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.getInstanceSchemaConfig(instanceId, fileId, { revealSecrets });
      setData(res);
      setDraft({ ...res.values });
      setRawText(res.rawContent);
      setDirtyKeys(new Set());
      setRawDirty(false);
      if (revealSecrets) {
        const allSecretKeys = res.fields.filter((f) => f.type === 'secret').map((f) => f.key);
        setRevealedSecrets(new Set(allSecretKeys));
      } else {
        setRevealedSecrets(new Set());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load configuration file');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setRawMode(false);
    void loadConfig(selectedFileId, false);
  }, [instanceId, selectedFileId]);

  const groupedFields = useMemo(() => {
    const groups = new Map<string, ConfigFileField[]>();
    for (const field of data?.fields ?? []) {
      const cat = field.category || 'General';
      const existing = groups.get(cat);
      if (existing) {
        existing.push(field);
      } else {
        groups.set(cat, [field]);
      }
    }
    return Array.from(groups.entries());
  }, [data?.fields]);

  const isDirty = rawMode ? rawDirty : dirtyKeys.size > 0;

  const updateField = (key: string, value: ConfigFileFieldValue | null) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setDirtyKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const handleToggleRevealSecret = async (fieldKey: string) => {
    if (revealedSecrets.has(fieldKey)) {
      setRevealedSecrets((prev) => {
        const next = new Set(prev);
        next.delete(fieldKey);
        return next;
      });
      return;
    }

    const secretInfo = data?.secretState[fieldKey];
    if (secretInfo?.hasValue && !secretInfo.revealed && !dirtyKeys.has(fieldKey)) {
      try {
        const res = await api.getInstanceSchemaConfig(instanceId, selectedFileId, { revealSecrets: true });
        setData(res);
        setDraft((prev) => ({ ...prev, [fieldKey]: res.values[fieldKey] }));
        setRawText(res.rawContent);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to reveal secret value';
        setError(msg);
        onToast?.('error', msg);
        return;
      }
    }

    setRevealedSecrets((prev) => {
      const next = new Set(prev);
      next.add(fieldKey);
      return next;
    });
  };

  const handleToggleRawMode = async () => {
    if (rawMode) {
      setRawMode(false);
      return;
    }
    const hasUnrevealedSecret = Object.values(data?.secretState ?? {}).some(
      (s) => s.hasValue && !s.revealed
    );
    if (hasUnrevealedSecret && selectedFileId) {
      await loadConfig(selectedFileId, true);
    }
    setRawMode(true);
  };

  const handleSave = async () => {
    if (!data || !selectedFileId) return;
    setSaving(true);
    setError(null);
    try {
      let res: SchemaConfigReadResponse;
      if (rawMode) {
        res = await api.updateInstanceSchemaConfig(instanceId, selectedFileId, {
          rawContent: rawText,
          createIfMissing: true,
        });
      } else {
        const valuesToSubmit: Record<string, ConfigFileFieldValue | null> = {};
        for (const field of data.fields) {
          if (data.lockedFields[field.key]) continue;
          if (!dirtyKeys.has(field.key) && data.exists) continue;
          const val = draft[field.key];
          if (field.type === 'secret' && val === SECRET_MASK_SENTINEL) continue;
          if (val !== undefined) {
            valuesToSubmit[field.key] = val;
          }
        }
        res = await api.updateInstanceSchemaConfig(instanceId, selectedFileId, {
          values: valuesToSubmit,
          createIfMissing: true,
        });
      }

      setData(res);
      setDraft({ ...res.values });
      setRawText(res.rawContent);
      setDirtyKeys(new Set());
      setRawDirty(false);
      setRevealedSecrets(new Set());
      onSaved?.();
      onToast?.(
        'success',
        res.restartRequired && isRunning
          ? `Saved ${res.label}. Restart the server to apply changes.`
          : `Saved ${res.label}.`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save configuration';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const renderFieldControl = (field: ConfigFileField) => {
    const locked = data?.lockedFields[field.key];
    const isLocked = Boolean(locked);
    const val = draft[field.key];

    if (field.type === 'boolean') {
      return (
        <div className="field" key={field.key}>
          <ToggleSwitch
            id={`schema-field-${selectedFileId}-${field.key}`}
            checked={Boolean(val)}
            disabled={isLocked || saving}
            label={
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span>{field.label}</span>
                {locked && (
                  <span className="badge badge-muted" style={{ fontSize: 11 }}>
                    <Lock size={11} style={{ marginRight: 3 }} />
                    {locked.reason === 'bindSystem' ? `System (${locked.bindSystem})` : 'Read-only'}
                  </span>
                )}
              </span>
            }
            description={field.description}
            onChange={(checked) => updateField(field.key, checked)}
          />
        </div>
      );
    }

    return (
      <div className="field" key={field.key}>
        <label
          htmlFor={`schema-field-${selectedFileId}-${field.key}`}
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
        >
          <span>{field.label}</span>
          {locked && (
            <span className="badge badge-muted" style={{ fontSize: 11 }}>
              <Lock size={11} style={{ marginRight: 3 }} />
              {locked.reason === 'bindSystem' ? `Managed (${locked.bindSystem})` : 'Read-only'}
            </span>
          )}
        </label>

        {field.type === 'select' && (
          <select
            id={`schema-field-${selectedFileId}-${field.key}`}
            value={val === null || val === undefined ? '' : String(val)}
            disabled={isLocked || saving}
            onChange={(e) => {
              const rawSelected = e.target.value;
              const matched = field.options?.find((opt) => String(opt.value) === rawSelected);
              updateField(field.key, matched ? matched.value : rawSelected);
            }}
          >
            {(field.options ?? []).map((opt) => (
              <option key={String(opt.value)} value={String(opt.value)}>
                {opt.label}
              </option>
            ))}
          </select>
        )}

        {field.type === 'number' && (
          <input
            id={`schema-field-${selectedFileId}-${field.key}`}
            type="number"
            value={typeof val === 'number' ? val : ''}
            min={field.min}
            max={field.max}
            step={field.step ?? 'any'}
            disabled={isLocked || saving}
            onChange={(e) => {
              const next = e.target.value === '' ? null : Number(e.target.value);
              if (next === null || Number.isFinite(next)) {
                updateField(field.key, next);
              }
            }}
          />
        )}

        {field.type === 'secret' && (
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              id={`schema-field-${selectedFileId}-${field.key}`}
              type={revealedSecrets.has(field.key) ? 'text' : 'password'}
              value={typeof val === 'string' ? val : ''}
              disabled={isLocked || saving}
              placeholder={data?.secretState[field.key]?.hasValue ? SECRET_MASK_SENTINEL : 'Not set'}
              autoComplete="new-password"
              onChange={(e) => updateField(field.key, e.target.value)}
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleToggleRevealSecret(field.key)}
              disabled={saving}
              title={revealedSecrets.has(field.key) ? 'Hide secret' : 'Reveal secret'}
            >
              {revealedSecrets.has(field.key) ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        )}

        {field.type === 'string' && (
          <input
            id={`schema-field-${selectedFileId}-${field.key}`}
            type="text"
            value={typeof val === 'string' ? val : val === null || val === undefined ? '' : String(val)}
            disabled={isLocked || saving}
            onChange={(e) => updateField(field.key, e.target.value)}
          />
        )}

        {(field.description || (field.type === 'number' && (field.min !== undefined || field.max !== undefined))) && (
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            {field.description}
            {field.type === 'number' && (field.min !== undefined || field.max !== undefined) && (
              <span>
                {field.description ? ' · ' : ''}
                Range: {field.min ?? '−∞'} to {field.max ?? '∞'}
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="card">
      <div className="section-header" style={{ marginBottom: 14 }}>
        <div>
          <h3 style={{ margin: 0 }}>{data?.label ?? 'Game Settings'}</h3>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            {data ? (
              <>
                Schema-driven editor for <code>{data.path}</code> ({data.format}). Unknown keys and comments are preserved.
              </>
            ) : (
              'Loading configuration schema...'
            )}
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className={`btn btn-sm ${rawMode ? 'btn-primary' : ''}`}
            onClick={() => void handleToggleRawMode()}
            disabled={loading || saving || !data}
          >
            <Code size={14} /> {rawMode ? 'Visual Editor' : 'Raw File'}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void loadConfig(selectedFileId, rawMode)}
            disabled={loading || saving}
          >
            <RefreshCw size={14} /> Refresh
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleSave()}
            disabled={loading || saving || !data || (!isDirty && data.exists)}
          >
            <Save size={14} /> {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      </div>

      {configFiles.length > 1 && (
        <div className="btn-row" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
          {configFiles.map((file) => (
            <button
              key={file.id}
              type="button"
              className={`btn btn-sm ${selectedFileId === file.id ? 'btn-primary' : ''}`}
              onClick={() => setSelectedFileId(file.id)}
              disabled={loading || saving}
            >
              {file.label}
            </button>
          ))}
        </div>
      )}

      {isDirty && data?.restartRequired && (
        <div
          className="alert alert-warn"
          style={{ marginBottom: 14, display: 'flex', alignItems: 'center', gap: 8 }}
        >
          <AlertTriangle size={16} />
          <span>
            {isRunning
              ? 'Unsaved changes — this config file requires a server restart after saving to take effect.'
              : 'Unsaved changes — click Save Changes before starting the server.'}
          </span>
        </div>
      )}

      {data && !data.exists && !loading && (
        <div className="alert" style={{ marginBottom: 14, fontSize: 13 }}>
          <code>{data.path}</code> has not been created yet. Showing schema defaults — saving will create the file automatically.
        </div>
      )}

      {error && (
        <div className="alert alert-error" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      {loading && !data ? (
        <p className="muted">Loading configuration...</p>
      ) : rawMode ? (
        <div>
          {Object.keys(data?.lockedFields ?? {}).some(
            (k) => data?.lockedFields[k]?.reason === 'bindSystem'
          ) && (
            <p className="muted" style={{ fontSize: 12, marginTop: 0 }}>
              System-managed fields (such as allocated ports) are automatically enforced by ServerForge on save.
            </p>
          )}
          <textarea
            value={rawText}
            onChange={(e) => {
              setRawText(e.target.value);
              setRawDirty(true);
            }}
            rows={20}
            spellCheck={false}
            style={{
              width: '100%',
              fontFamily: 'var(--font-mono, monospace)',
              fontSize: 13,
              lineHeight: 1.5,
            }}
          />
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {groupedFields.map(([category, fields]) => (
            <div key={category} className="subcard" style={{ padding: 14 }}>
              <h4 style={{ margin: '0 0 12px', fontSize: 14 }}>{category}</h4>
              <div className="form-grid">{fields.map((field) => renderFieldControl(field))}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
