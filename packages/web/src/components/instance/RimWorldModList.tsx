import React from 'react';
import { ExternalLink, Shield, Trash2 } from 'lucide-react';
import type { RimWorldModPolicy, RimWorldWorkshopModEntry } from '@serverforge/shared';

export const OFFICIAL_RIMWORLD_DLCS: ReadonlyArray<{ packageId: string; name: string }> = [
  { packageId: 'ludeon.rimworld.royalty', name: 'Royalty' },
  { packageId: 'ludeon.rimworld.ideology', name: 'Ideology' },
  { packageId: 'ludeon.rimworld.biotech', name: 'Biotech' },
  { packageId: 'ludeon.rimworld.anomaly', name: 'Anomaly' },
  { packageId: 'ludeon.rimworld.odyssey', name: 'Odyssey' },
];

interface RimWorldDlcBarProps {
  mods: RimWorldWorkshopModEntry[];
  onChangeDlc: (dlc: { packageId: string; name: string }, state: 'off' | RimWorldModPolicy) => void;
}

export function RimWorldDlcBar({ mods, onChangeDlc }: RimWorldDlcBarProps) {
  return (
    <section className="panel">
      <div className="panel-header">
        <h3 style={{ margin: 0 }}>Official RimWorld DLCs</h3>
      </div>
      <div className="panel-body" style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        {OFFICIAL_RIMWORLD_DLCS.map((dlc) => {
          const found = mods.find((m) => m.packageId.toLowerCase() === dlc.packageId);
          const value = found ? found.policy : 'off';
          return (
            <label key={dlc.packageId} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <span>{dlc.name}</span>
              <select
                className="select"
                aria-label={`${dlc.name} DLC policy`}
                value={value}
                onChange={(e) => onChangeDlc(dlc, e.target.value as 'off' | RimWorldModPolicy)}
              >
                <option value="off">Not Included</option>
                <option value="required">Required</option>
                <option value="optional">Optional</option>
              </select>
            </label>
          );
        })}
      </div>
    </section>
  );
}

interface RimWorldModListProps {
  mods: RimWorldWorkshopModEntry[];
  previewJson?: string;
  onChangePolicy: (idx: number, policy: RimWorldModPolicy) => void;
  onChangePackageId: (idx: number, packageId: string) => void;
  onRemove: (idx: number) => void;
}

function formatSize(bytes: number | null): string | null {
  if (bytes === null || bytes <= 0) return null;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function RimWorldModList({
  mods,
  previewJson,
  onChangePolicy,
  onChangePackageId,
  onRemove,
}: RimWorldModListProps) {
  if (mods.length === 0) {
    return (
      <div className="muted" style={{ padding: '16px 0', fontSize: 13 }}>
        No mods configured yet. Import a Steam Workshop collection or mod ID above, or toggle official DLCs.
      </div>
    );
  }

  return (
    <>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {mods.map((mod, idx) => {
          const sizeLabel = formatSize(mod.fileSizeBytes);
          const missingPkg = !mod.packageId.trim();
          return (
            <div
              key={`${mod.workshopId ?? 'local'}-${mod.packageId || mod.name}-${idx}`}
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                padding: '10px 12px',
                borderRadius: 8,
                border: missingPkg ? '1px solid var(--warning, #f59e0b)' : '1px solid var(--border)',
                background: 'var(--bg-elevated, rgba(255,255,255,0.02))',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 220, flex: 1 }}>
                {mod.previewUrl ? (
                  <img
                    src={mod.previewUrl}
                    alt={mod.name}
                    style={{ width: 40, height: 40, borderRadius: 6, objectFit: 'cover', flexShrink: 0 }}
                  />
                ) : (
                  <div
                    style={{
                      width: 40,
                      height: 40,
                      borderRadius: 6,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: 'var(--bg-subtle, rgba(255,255,255,0.06))',
                      flexShrink: 0,
                    }}
                  >
                    <Shield size={16} />
                  </div>
                )}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13.5 }}>{mod.name}</strong>
                    {mod.isBuiltin && (
                      <span className="badge" style={{ fontSize: 11 }}>
                        Essential
                      </span>
                    )}
                    {mod.supportedVersions.map((ver) => (
                      <span key={ver} className="badge" style={{ fontSize: 11 }}>
                        RW {ver}
                      </span>
                    ))}
                    {sizeLabel && (
                      <span className="muted" style={{ fontSize: 11.5 }}>
                        {sizeLabel}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
                    {mod.isBuiltin ? (
                      <code style={{ fontSize: 12 }}>{mod.packageId}</code>
                    ) : (
                      <input
                        type="text"
                        className="input"
                        aria-label={`Package ID for ${mod.name}`}
                        placeholder="author.modname (required for ModConfig.json)"
                        value={mod.packageId}
                        onChange={(e) => onChangePackageId(idx, e.target.value)}
                        style={{ fontSize: 12, padding: '3px 8px', minWidth: 220, maxWidth: 300 }}
                      />
                    )}
                    {mod.workshopUrl && (
                      <a
                        href={mod.workshopUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="muted"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}
                      >
                        Workshop #{mod.workshopId} <ExternalLink size={11} />
                      </a>
                    )}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <select
                  className="select"
                  aria-label={`Policy for ${mod.name}`}
                  value={mod.policy}
                  disabled={mod.isBuiltin}
                  onChange={(e) => onChangePolicy(idx, e.target.value as RimWorldModPolicy)}
                  style={{ minWidth: 112 }}
                >
                  <option value="required">Required</option>
                  <option value="optional">Optional</option>
                </select>
                {!mod.isBuiltin && (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    title={`Remove ${mod.name}`}
                    onClick={() => onRemove(idx)}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {previewJson && (
        <details style={{ marginTop: 14 }}>
          <summary className="muted" style={{ cursor: 'pointer', fontSize: 12.5 }}>
            Preview generated Configs/ModConfig.json
          </summary>
          <pre style={{ marginTop: 8, fontSize: 12, overflowX: 'auto' }}>{previewJson}</pre>
        </details>
      )}
    </>
  );
}
