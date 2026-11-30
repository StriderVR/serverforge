import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Loader2,
  Play,
  RefreshCw,
  Rocket,
  Sparkles,
  XCircle,
} from 'lucide-react';
import {
  SECRET_MASK_SENTINEL,
  type FactorioEdition,
  type FactorioReadinessResult,
  type FactorioRuntimeInstallResult,
} from '@serverforge/shared';
import { api } from '../api';
import { copyTextToClipboard } from '../utils/clipboard';

export interface FactorioConfigValues {
  FACTORIO_SOURCE: string;
  FACTORIO_USERNAME: string;
  FACTORIO_TOKEN: string;
  FACTORIO_EDITION: FactorioEdition;
}

export interface FactorioSetupCardProps {
  mode: 'deploy' | 'instance';
  values: FactorioConfigValues;
  readiness: FactorioReadinessResult | null;
  loading: boolean;
  dirty?: boolean;
  busy?: boolean;
  error?: string | null;
  onChangeValues: (patch: Partial<FactorioConfigValues>) => void;
  onRescan: (overrideValues?: Partial<FactorioConfigValues>) => Promise<unknown> | void;
  onSaveAndStart?: (values: FactorioConfigValues) => Promise<unknown> | void;
  onSaveOnly?: (values: FactorioConfigValues) => Promise<unknown> | void;
  onStartNow?: () => Promise<unknown> | void;
}

type SetupTabId = 'auto' | 'autodetect' | 'local' | 'account';

export function FactorioSetupCard({
  mode,
  values,
  readiness,
  loading,
  dirty = false,
  busy = false,
  error = null,
  onChangeValues,
  onRescan,
  onSaveAndStart,
  onSaveOnly,
  onStartNow,
}: FactorioSetupCardProps) {
  const [activeTab, setActiveTab] = useState<SetupTabId>(() => {
    if (values.FACTORIO_SOURCE.trim()) return 'local';
    if (values.FACTORIO_USERNAME.trim() || values.FACTORIO_TOKEN.trim()) return 'account';
    return 'auto';
  });
  const [pickingFolder, setPickingFolder] = useState(false);
  const [pickerMessage, setPickerMessage] = useState<string | null>(null);
  const [installingRuntime, setInstallingRuntime] = useState(false);
  const [installResult, setInstallResult] = useState<FactorioRuntimeInstallResult | null>(null);
  const [copiedWslCmd, setCopiedWslCmd] = useState(false);

  const handleInstallFreeRuntime = async () => {
    setInstallingRuntime(true);
    setInstallResult(null);
    try {
      const res = await api.installFactorioRuntime();
      setInstallResult(res);
      await onRescan();
    } catch (err) {
      setInstallResult({
        ok: false,
        needsReboot: false,
        method: 'manual',
        wslState: readiness?.wslState ?? 'needs_enable',
        message: err instanceof Error ? err.message : 'Failed to enable Windows Linux runtime (WSL2).',
      });
    } finally {
      setInstallingRuntime(false);
    }
  };

  const handleBrowseFolder = async () => {
    setPickerMessage(null);
    setPickingFolder(true);
    try {
      const picked = await api.pickImportFolder(values.FACTORIO_SOURCE.trim() || undefined);
      if (picked.folderPath) {
        onChangeValues({ FACTORIO_SOURCE: picked.folderPath });
        await onRescan({ FACTORIO_SOURCE: picked.folderPath });
      } else if (picked.reason && !picked.cancelled) {
        setPickerMessage(picked.reason);
      }
    } catch (err) {
      setPickerMessage(err instanceof Error ? err.message : 'Folder picker is unavailable on this host.');
    } finally {
      setPickingFolder(false);
    }
  };

  const handleCopyWsl = async () => {
    const ok = await copyTextToClipboard('wsl --install --no-distribution');
    if (ok) {
      setCopiedWslCmd(true);
      setTimeout(() => setCopiedWslCmd(false), 1800);
    }
  };

  if (loading && !readiness) {
    return (
      <div
        className="alert alert-info"
        style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}
      >
        <Loader2 size={15} className="spin" />
        <span>Checking Factorio server readiness on this PC...</span>
      </div>
    );
  }

  if (error && !readiness) {
    return (
      <div className="alert alert-error alert-with-actions" style={{ marginBottom: 16 }}>
        <span>
          <strong>Factorio Readiness Check Failed:</strong> {error}
        </span>
        <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void onRescan()}>
          <RefreshCw size={12} className={loading ? 'spin' : ''} /> Retry
        </button>
      </div>
    );
  }

  // Compact green readiness banner when ready AND (in deploy mode OR no unsaved setup changes in instance mode)
  if (readiness?.ready && (mode === 'deploy' || !dirty)) {
    return (
      <div
        className="alert alert-success"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          marginBottom: 16,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
            <span style={{ wordBreak: 'break-word' }}>{readiness.summary}</span>
          </div>
          <div className="btn-row" style={{ flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading || busy}
              onClick={() => void onRescan()}
            >
              <RefreshCw size={12} className={loading ? 'spin' : ''} />
              {loading ? 'Scanning...' : 'Rescan'}
            </button>
            {mode === 'instance' && onStartNow && (
              <button
                type="button"
                className="btn btn-sm btn-success"
                disabled={busy || loading}
                onClick={() => void onStartNow()}
              >
                {busy ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                Start Server
              </button>
            )}
          </div>
        </div>
        {readiness.sourceValidation && !readiness.sourceValidation.valid && (
          <div style={{ fontSize: 12, color: 'hsl(38, 95%, 72%)', paddingLeft: 24 }}>
            Note: Custom <code>FACTORIO_SOURCE</code> was not valid ({readiness.sourceValidation.message}), so
            ServerForge will use the automatic setup above unless you update it.
          </div>
        )}
      </div>
    );
  }

  const hasCredentials =
    Boolean(values.FACTORIO_USERNAME.trim()) && Boolean(values.FACTORIO_TOKEN.trim());
  const hasSavedTokenMask = values.FACTORIO_TOKEN === SECRET_MASK_SENTINEL;
  const canSaveAndStart = Boolean(readiness?.ready) || hasCredentials || Boolean(values.FACTORIO_SOURCE.trim());

  const tabs: Array<{ id: SetupTabId; label: string; icon: React.ReactNode }> = [
    { id: 'auto', label: 'Auto-Install Free Server', icon: <Sparkles size={13} /> },
    { id: 'autodetect', label: 'Steam / GOG Auto-Detect', icon: <HardDrive size={13} /> },
    { id: 'local', label: 'Local Folder / ZIP', icon: <FolderOpen size={13} /> },
    { id: 'account', label: 'Factorio.com Login', icon: <Download size={13} /> },
  ];

  return (
    <section
      className="panel"
      style={{
        marginBottom: 18,
        borderColor: readiness?.ready ? 'hsla(152, 66%, 45%, 0.45)' : 'hsla(38, 92%, 56%, 0.45)',
        background: 'var(--bg-surface)',
      }}
    >
      <div
        className="panel-header"
        style={{
          background: readiness?.ready ? 'var(--status-online-soft)' : 'var(--status-warn-soft)',
          borderBottomColor: readiness?.ready
            ? 'hsla(152, 66%, 45%, 0.25)'
            : 'hsla(38, 92%, 56%, 0.25)',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
          {readiness?.ready ? (
            <CheckCircle2 size={18} style={{ color: 'var(--status-online)', marginTop: 2, flexShrink: 0 }} />
          ) : (
            <AlertTriangle size={18} style={{ color: 'var(--status-warn)', marginTop: 2, flexShrink: 0 }} />
          )}
          <div>
            <h3
              style={{
                margin: 0,
                fontSize: 14,
                color: readiness?.ready ? 'hsl(152, 74%, 72%)' : 'hsl(38, 95%, 72%)',
              }}
            >
              {readiness?.ready ? 'Factorio Setup Ready to Save & Boot' : 'One-Time Factorio Server Runtime Setup'}
            </h3>
            <p style={{ margin: '3px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
              {readiness?.ready
                ? readiness.summary
                : "Factorio's developers only publish the free no-login dedicated server for Linux. Enable Windows' built-in Linux runtime once below so ServerForge can auto-download Factorio automatically, or use an existing install."}
            </p>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-sm"
          disabled={loading || busy || installingRuntime}
          onClick={() => void onRescan()}
        >
          <RefreshCw size={12} className={loading ? 'spin' : ''} />
          {loading ? 'Scanning...' : 'Rescan PC'}
        </button>
      </div>

      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="btn-row" role="tablist" aria-label="Factorio Windows setup methods">
          {tabs.map((t) => {
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
                onClick={() => setActiveTab(t.id)}
              >
                {t.icon}
                {t.label}
              </button>
            );
          })}
        </div>

        {activeTab === 'auto' && (
          <div
            style={{
              padding: 14,
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ fontSize: 13.5, color: 'var(--text-primary)', fontWeight: 600 }}>
                Auto-Download Free Official Factorio Server (No Steam or Login Needed)
              </div>
              <span
                className={`badge ${readiness?.wslAvailable ? 'badge-running' : 'badge-stopped'}`}
                style={{ fontSize: 11 }}
              >
                <span className="badge-dot" />
                {readiness?.wslState === 'ready'
                  ? 'LINUX RUNTIME READY'
                  : readiness?.wslState === 'engine_ready_no_distro'
                    ? 'WSL2 READY (AUTO-DOWNLOAD ON START)'
                    : 'WSL2 NOT ENABLED YET'}
              </span>
            </div>

            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-secondary)' }}>
              Click below to enable Windows&apos; built-in Linux runtime (WSL2) once. ServerForge will then
              automatically download a lightweight 29 MB Linux runtime plus the free official Factorio server (Base
              Game &amp; Space Age) with zero Microsoft Store or Ubuntu account prompts.
            </p>

            <div className="field" style={{ margin: 0 }}>
              <label>Game Edition</label>
              <div className="btn-row">
                <button
                  type="button"
                  className={`btn btn-sm ${values.FACTORIO_EDITION === 'alpha' ? 'btn-primary' : ''}`}
                  onClick={() => onChangeValues({ FACTORIO_EDITION: 'alpha' })}
                >
                  Base Game (2.0)
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${values.FACTORIO_EDITION === 'expansion' ? 'btn-primary' : ''}`}
                  onClick={() => onChangeValues({ FACTORIO_EDITION: 'expansion' })}
                >
                  Space Age DLC
                </button>
              </div>
            </div>

            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={installingRuntime || loading || busy}
                onClick={() => void handleInstallFreeRuntime()}
              >
                {installingRuntime ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                {installingRuntime
                  ? 'Enabling Windows Linux Runtime (Approve UAC Prompt)...'
                  : 'Auto-Install Free Factorio Runtime'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={loading || installingRuntime || busy}
                onClick={() => void onRescan()}
              >
                <RefreshCw size={12} className={loading ? 'spin' : ''} />
                Re-check Status
              </button>
            </div>

            {installResult && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 12.5,
                  background: installResult.ok
                    ? installResult.needsReboot
                      ? 'var(--status-warn-soft)'
                      : 'var(--status-online-soft)'
                    : 'var(--status-danger-soft)',
                  color: installResult.ok
                    ? installResult.needsReboot
                      ? 'hsl(38, 95%, 74%)'
                      : 'hsl(152, 74%, 72%)'
                    : 'hsl(0, 86%, 78%)',
                }}
              >
                {installResult.ok ? (
                  <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                ) : (
                  <XCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                )}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
                  <span>{installResult.message}</span>
                  {!installResult.ok && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '6px 10px',
                        borderRadius: 'var(--radius-sm)',
                        background: 'var(--bg-terminal)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <code className="mono" style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                        wsl --install --no-distribution
                      </code>
                      <button type="button" className="btn btn-sm" onClick={() => void handleCopyWsl()}>
                        {copiedWslCmd ? <Check size={12} color="var(--status-online)" /> : <Copy size={12} />}
                        {copiedWslCmd ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {readiness?.dockerAvailable && (
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Docker is also running on this PC — you can switch Execution Runtime to Docker instead.
              </div>
            )}
          </div>
        )}

        {activeTab === 'autodetect' && (
          <div
            style={{
              padding: 14,
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 600 }}>
              Use an Existing Steam or GOG Factorio Install on This PC
            </div>
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-secondary)' }}>
              ServerForge automatically scans the Windows Registry, all Steam libraries (
              <code>libraryfolders.vdf</code>), GOG Galaxy, and common install folders across drives{' '}
              <code>C:</code>–<code>G:</code>. Your server saves, mods, and configs stay isolated inside this
              ServerForge instance.
            </p>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={loading || busy}
                onClick={() => void onRescan()}
              >
                <RefreshCw size={13} className={loading ? 'spin' : ''} />
                {loading ? 'Scanning PC...' : 'Rescan PC for Steam / GOG Factorio'}
              </button>
            </div>
          </div>
        )}

        {activeTab === 'local' && (
          <div
            style={{
              padding: 14,
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 600 }}>
              Point to a Local Factorio Folder, <code>factorio.exe</code>, or Official ZIP
            </div>
            <div className="field" style={{ margin: 0 }}>
              <label htmlFor={`factorio-setup-source-${mode}`}>
                Factorio Folder, <code>factorio.exe</code>, ZIP Path, or URL (<code>FACTORIO_SOURCE</code>)
              </label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  id={`factorio-setup-source-${mode}`}
                  type="text"
                  className="input mono"
                  style={{ flex: '1 1 260px' }}
                  placeholder="e.g. D:\SteamLibrary\steamapps\common\Factorio or C:\Downloads\Factorio_2.0.zip"
                  value={values.FACTORIO_SOURCE}
                  onChange={(e) => onChangeValues({ FACTORIO_SOURCE: e.target.value })}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={pickingFolder || busy}
                  onClick={() => void handleBrowseFolder()}
                >
                  {pickingFolder ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />}
                  Browse...
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={loading || !values.FACTORIO_SOURCE.trim()}
                  onClick={() => void onRescan({ FACTORIO_SOURCE: values.FACTORIO_SOURCE })}
                >
                  {loading ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                  Validate Path
                </button>
              </div>
              <span className="field-hint">
                Tip: Quotes from Windows Explorer&apos;s &ldquo;Copy as path&rdquo; are stripped automatically.
              </span>
            </div>

            {pickerMessage && (
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{pickerMessage}</div>
            )}

            {readiness?.sourceValidation && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '8px 10px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 12.5,
                  background: readiness.sourceValidation.valid
                    ? 'var(--status-online-soft)'
                    : 'var(--status-danger-soft)',
                  color: readiness.sourceValidation.valid ? 'hsl(152, 74%, 72%)' : 'hsl(0, 86%, 78%)',
                }}
              >
                {readiness.sourceValidation.valid ? (
                  <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                ) : (
                  <XCircle size={14} style={{ flexShrink: 0 }} />
                )}
                <span style={{ wordBreak: 'break-word' }}>{readiness.sourceValidation.message}</span>
              </div>
            )}
          </div>
        )}

        {activeTab === 'account' && (
          <div
            style={{
              padding: 14,
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 600 }}>
                Auto-Download Native Windows 64-bit ZIP via Factorio.com
              </div>
              <a
                href="https://factorio.com/profile"
                target="_blank"
                rel="noreferrer"
                className="btn btn-sm"
                style={{ textDecoration: 'none' }}
              >
                Open factorio.com/profile <ExternalLink size={12} />
              </a>
            </div>
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-secondary)' }}>
              If you prefer running native Windows <code>factorio.exe</code> without WSL2, enter your Factorio.com
              Username and Auth Token (click <em>Reveal</em> next to Token on your profile page). Your token is
              encrypted at rest and never printed in debug reports.
            </p>
            <div className="form-grid" style={{ gap: 12 }}>
              <div className="field" style={{ margin: 0 }}>
                <label htmlFor={`factorio-setup-user-${mode}`}>Factorio.com Username</label>
                <input
                  id={`factorio-setup-user-${mode}`}
                  type="text"
                  className="input"
                  placeholder="your-factorio-username"
                  value={values.FACTORIO_USERNAME}
                  onChange={(e) => onChangeValues({ FACTORIO_USERNAME: e.target.value })}
                />
              </div>
              <div className="field" style={{ margin: 0 }}>
                <label htmlFor={`factorio-setup-token-${mode}`}>
                  Factorio.com Auth Token {hasSavedTokenMask ? '(saved)' : ''}
                </label>
                <input
                  id={`factorio-setup-token-${mode}`}
                  type="password"
                  className="input"
                  placeholder={hasSavedTokenMask ? 'Saved token on file — enter new token to replace' : 'Paste token from factorio.com/profile'}
                  value={hasSavedTokenMask ? '' : values.FACTORIO_TOKEN}
                  onChange={(e) => onChangeValues({ FACTORIO_TOKEN: e.target.value })}
                />
              </div>
            </div>
            <div className="field" style={{ margin: 0 }}>
              <label>Windows ZIP Edition</label>
              <div className="btn-row">
                <button
                  type="button"
                  className={`btn btn-sm ${values.FACTORIO_EDITION === 'alpha' ? 'btn-primary' : ''}`}
                  onClick={() => onChangeValues({ FACTORIO_EDITION: 'alpha' })}
                >
                  Base Game (2.0)
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${values.FACTORIO_EDITION === 'expansion' ? 'btn-primary' : ''}`}
                  onClick={() => onChangeValues({ FACTORIO_EDITION: 'expansion' })}
                >
                  Space Age DLC
                </button>
              </div>
              <span className="field-hint">
                Select Space Age if your Factorio.com account owns the Space Age expansion and players will join with
                Space Age enabled.
              </span>
            </div>
          </div>
        )}

        {mode === 'deploy' ? (
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
            You can still create this server now (without starting it yet) and finish runtime setup on the next
            screen, or click <strong>Auto-Install Free Factorio Runtime</strong> above.
          </div>
        ) : (
          <div
            className="btn-row"
            style={{
              paddingTop: 10,
              borderTop: '1px solid var(--border-subtle)',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {dirty
                ? 'Unsaved Factorio setup changes — save to apply and boot.'
                : 'Once the free runtime is enabled or an install is configured above, start your Factorio server directly.'}
            </span>
            <div className="btn-row">
              {dirty && onSaveOnly && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => void onSaveOnly(values)}
                >
                  Save Setup
                </button>
              )}
              {onSaveAndStart && (
                <button
                  type="button"
                  className="btn btn-sm btn-success"
                  disabled={busy || !canSaveAndStart}
                  onClick={() => void onSaveAndStart(values)}
                >
                  {busy ? <Loader2 size={13} className="spin" /> : <Rocket size={13} />}
                  {dirty ? 'Save & Start Server' : 'Start Server'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
