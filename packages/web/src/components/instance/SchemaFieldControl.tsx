import React from 'react';
import { Eye, EyeOff, Lock } from 'lucide-react';
import {
  SECRET_MASK_SENTINEL,
  type ConfigFileField,
  type ConfigFileFieldValue,
  type SchemaConfigLockedField,
  type SchemaConfigSecretState,
} from '@serverforge/shared';
import { ToggleSwitch } from '../ToggleSwitch';

interface SchemaFieldControlProps {
  fileId: string;
  field: ConfigFileField;
  value: ConfigFileFieldValue | null | undefined;
  locked?: SchemaConfigLockedField;
  secretState?: SchemaConfigSecretState;
  isSecretRevealed: boolean;
  saving: boolean;
  onChange: (value: ConfigFileFieldValue | null) => void;
  onToggleRevealSecret: () => void;
}

export function SchemaFieldControl({
  fileId,
  field,
  value,
  locked,
  secretState,
  isSecretRevealed,
  saving,
  onChange,
  onToggleRevealSecret,
}: SchemaFieldControlProps) {
  const isLocked = Boolean(locked);
  const inputId = `schema-field-${fileId}-${field.key}`;

  if (field.type === 'boolean') {
    return (
      <div className="field">
        <ToggleSwitch
          id={inputId}
          checked={Boolean(value)}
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
          onChange={(checked) => onChange(checked)}
        />
      </div>
    );
  }

  return (
    <div className="field">
      <label
        htmlFor={inputId}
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
          id={inputId}
          value={value === null || value === undefined ? '' : String(value)}
          disabled={isLocked || saving}
          onChange={(e) => {
            const rawSelected = e.target.value;
            const matched = field.options?.find((opt) => String(opt.value) === rawSelected);
            onChange(matched ? matched.value : rawSelected);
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
          id={inputId}
          type="number"
          value={typeof value === 'number' ? value : ''}
          min={field.min}
          max={field.max}
          step={field.step ?? 'any'}
          disabled={isLocked || saving}
          onChange={(e) => {
            const next = e.target.value === '' ? null : Number(e.target.value);
            if (next === null || Number.isFinite(next)) {
              onChange(next);
            }
          }}
        />
      )}

      {field.type === 'secret' && (
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            id={inputId}
            type={isSecretRevealed ? 'text' : 'password'}
            value={typeof value === 'string' ? value : ''}
            disabled={isLocked || saving}
            placeholder={secretState?.hasValue ? SECRET_MASK_SENTINEL : 'Not set'}
            autoComplete="new-password"
            onChange={(e) => onChange(e.target.value)}
            style={{ flex: 1 }}
          />
          <button
            type="button"
            className="btn btn-sm"
            onClick={onToggleRevealSecret}
            disabled={saving}
            title={isSecretRevealed ? 'Hide secret' : 'Reveal secret'}
          >
            {isSecretRevealed ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        </div>
      )}

      {field.type === 'string' && (
        <input
          id={inputId}
          type="text"
          value={
            typeof value === 'string'
              ? value
              : value === null || value === undefined
                ? ''
                : String(value)
          }
          disabled={isLocked || saving}
          onChange={(e) => onChange(e.target.value)}
        />
      )}

      {(field.description ||
        (field.type === 'number' && (field.min !== undefined || field.max !== undefined))) && (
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
}
