import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  Play,
  RefreshCw,
  Rocket,
  RotateCw,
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
  onStartNow?: () => Promise<unknown> | void;
  onRebootAndResume?: () => Promise<unknown> | void;
}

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
  onStartNow,
  onRebootAndResume,
}: FactorioSetupCardProps) {
  const [showAdvanced, setShowAdvanced] = useState(
    () => Boolean(values.FACTORIO_SOURCE.trim() || values.FACTORIO_USERNAME.trim())
  );
  const [pickingFolder, setPickingFolder] = useState(false);
  const [pickerMessage, setPickerMessage] = useState<string | null>(null);
  const [installingRuntime, setInstallingRuntime] = useState(false);
  const [installResult, setInstallResult] = useState<FactorioRuntimeInstallResult | null>(null);
  const [copiedWslCmd, setCopiedWslCmd] = useState(false);

  const handleEnableAndAutoDownload = async () => {
    setInstallingRuntime(true);
    setInstallResult(null);
    try {
      const res = await api.installFactorioRuntime();
      setInstallResult(res);
      await onRescan();
      // If WSL2 became ready immediately without a reboot, autonomously start downloading & booting right away!
      if (res.ok && !res.needsReboot && mode === 'instance' && onStartNow) {
        await onStartNow();
      }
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
        <span>Checking Factorio server readiness...</span>
      </div>
    );
  }

  if (error && !readiness) {
    return (
      <div className="alert alert-error alert-with-actions" style={{ marginBottom: 16 }}>
        <span>
          <strong>Factorio Check Failed:</strong> {error}
        </span>
        <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void onRescan()}>
          <RefreshCw size={12} className={loading ? 'spin' : ''} /> Retry
        </button>
      </div>
    );
  }

  // Ready state: clean 1-line green banner
  if (readiness?.ready && !dirty) {
    return (
      <div
        className="alert alert-success"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          marginBottom: 16,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
          <span style={{ wordBreak: 'break-word' }}>{readiness.summary}</span>
        </div>
        {mode === 'instance' && onStartNow && (
          <button
            type="button"
            className="btn btn-sm btn-success"
            disabled={busy || loading}
            onClick={() => void onStartNow()}
          >
            {busy ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
            Start &amp; Auto-Download
          </button>
        )}
      </div>
    );
  }

  const hasSavedTokenMask = values.FACTORIO_TOKEN === SECRET_MASK_SENTINEL;
  const hasCredentials =
    Boolean(values.FACTORIO_USERNAME.trim()) && Boolean(values.FACTORIO_TOKEN.trim());
  const canSaveCustom = Boolean(values.FACTORIO_SOURCE.trim()) || hasCredentials || Boolean(readiness?.ready);
  const needsReboot = Boolean(installResult?.needsReboot || readiness?.wslState === 'needs_reboot');

  return (
    <section
      className="panel"
      style={{
        marginBottom: 18,
        borderColor: needsReboot ? 'hsla(152, 74%, 52%, 0.45)' : 'hsla(38, 92%, 56%, 0.45)',
        background: 'var(--bg-surface)',
      }}
    >
      <div
        className="panel-body"
        style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
          {needsReboot ? (
            <CheckCircle2 size={18} style={{ color: 'var(--status-online)', marginTop: 2, flexShrink: 0 }} />
          ) : (
            <AlertTriangle size={18} style={{ color: 'var(--status-warn)', marginTop: 2, flexShrink: 0 }} />
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: needsReboot ? 'hsl(152, 74%, 72%)' : 'hsl(38, 95%, 74%)',
              }}
            >
              {needsReboot ? 'Restart Server PC Once to Finish Setup' : 'One-Time Windows Linux Runtime Needed'}
            </div>
            <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
              {needsReboot
                ? 'Windows’ built-in Linux runtime (WSL2) is now enabled and ready to activate. Click once below to restart the server PC — when it comes back online, ServerForge will automatically download and launch Factorio (and every future Factorio server will be instant 1-click).'
                : 'Factorio’s developers only publish the free dedicated server for Linux. Click once below to enable Windows’ built-in Linux runtime (1 admin prompt on the server PC) — ServerForge will then automatically download and start the free Factorio server with no Steam or account login.'}
            </p>
          </div>
        </div>

        <div className="btn-row">
          {needsReboot ? (
            onRebootAndResume ? (
              <button
                type="button"
                className="btn btn-success"
                disabled={busy}
                onClick={() => void onRebootAndResume()}
              >
                {busy ? <Loader2 size={14} className="spin" /> : <RotateCw size={14} />}
                {busy ? 'Restarting Server PC...' : 'Restart Server PC & Auto-Start Factorio'}
              </button>
            ) : null
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={installingRuntime || loading || busy}
              onClick={() => void handleEnableAndAutoDownload()}
            >
              {installingRuntime ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
              {installingRuntime
                ? 'Enabling Windows Linux Runtime (Approve Admin Prompt on Server PC)...'
                : 'Enable & Auto-Download Factorio'}
            </button>
          )}
        </div>

        {installResult && !installResult.needsReboot && (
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
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, flex: 1 }}>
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

        <div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ paddingLeft: 0, color: 'var(--text-muted)' }}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            Advanced: Use an existing local Factorio folder/ZIP or Factorio.com login instead
          </button>

          {showAdvanced && (
            <div
              style={{
                marginTop: 10,
                padding: 12,
                borderRadius: 'var(--radius-sm)',
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
              }}
            >
              <div className="field" style={{ margin: 0 }}>
                <label htmlFor={`factorio-setup-source-${mode}`}>
                  Local Factorio Folder, <code>factorio.exe</code>, or ZIP Path (Optional)
                </label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    id={`factorio-setup-source-${mode}`}
                    type="text"
                    className="input mono"
                    style={{ flex: '1 1 240px' }}
                    placeholder="e.g. D:\SteamLibrary\steamapps\common\Factorio"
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
                    Browse
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={loading || busy}
                    onClick={() => void onRescan()}
                  >
                    <RefreshCw size={12} className={loading ? 'spin' : ''} />
                    Rescan
                  </button>
                </div>
                {pickerMessage && (
                  <span className="field-hint">{pickerMessage}</span>
                )}
                {readiness?.sourceValidation && (
                  <span
                    className="field-hint"
                    style={{
                      color: readiness.sourceValidation.valid ? 'hsl(152, 74%, 72%)' : 'hsl(0, 86%, 78%)',
                    }}
                  >
                    {readiness.sourceValidation.message}
                  </span>
                )}
              </div>

              <div className="form-grid" style={{ gap: 10 }}>
                <div className="field" style={{ margin: 0 }}>
                  <label htmlFor={`factorio-setup-user-${mode}`}>Factorio.com Username (Optional)</label>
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
                    Factorio.com Token (Optional){' '}
                    <a
                      href="https://factorio.com/profile"
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: 'var(--accent)', textDecoration: 'none', marginLeft: 4 }}
                    >
                      Get token <ExternalLink size={11} style={{ verticalAlign: 'middle' }} />
                    </a>
                  </label>
                  <input
                    id={`factorio-setup-token-${mode}`}
                    type="password"
                    className="input"
                    placeholder={hasSavedTokenMask ? 'Saved token on file' : 'Paste token from factorio.com/profile'}
                    value={hasSavedTokenMask ? '' : values.FACTORIO_TOKEN}
                    onChange={(e) => onChangeValues({ FACTORIO_TOKEN: e.target.value })}
                  />
                </div>
              </div>

              {mode === 'instance' && onSaveAndStart && (
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-sm btn-success"
                    disabled={busy || !canSaveCustom}
                    onClick={() => void onSaveAndStart(values)}
                  >
                    {busy ? <Loader2 size={13} className="spin" /> : <Rocket size={13} />}
                    Save &amp; Start Server
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
