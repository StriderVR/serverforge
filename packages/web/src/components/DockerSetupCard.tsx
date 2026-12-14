import React, { useState } from 'react';
import {
  AlertTriangle,
  Box,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  Play,
  RefreshCw,
  RotateCw,
  XCircle,
} from 'lucide-react';
import type { DockerReadinessStatus, DockerSetupActionResult } from '@serverforge/shared';
import { api } from '../api';
import { copyTextToClipboard } from '../utils/clipboard';
import type { PushToastFn } from './ToastStack';

export interface DockerSetupCardProps {
  mode: 'overview' | 'deploy' | 'instance' | 'settings';
  status: DockerReadinessStatus | null;
  loading?: boolean;
  busy?: boolean;
  onRefresh: () => Promise<unknown> | void;
  onReady?: () => Promise<unknown> | void;
  onStartNow?: () => Promise<unknown> | void;
  onRebootAndResume?: () => Promise<unknown> | void;
  onSwitchToNative?: () => Promise<unknown> | void;
  onToast?: PushToastFn;
}

export function DockerSetupCard({
  mode,
  status,
  loading = false,
  busy = false,
  onRefresh,
  onReady,
  onStartNow,
  onRebootAndResume,
  onSwitchToNative,
  onToast,
}: DockerSetupCardProps) {
  const [acting, setActing] = useState<'start' | 'install' | 'fix_networking' | null>(null);
  const [actionResult, setActionResult] = useState<DockerSetupActionResult | null>(null);
  const [showManual, setShowManual] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  if (loading && !status) {
    if (mode === 'overview') return null;
    return (
      <div
        className="alert alert-info"
        style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}
      >
        <Loader2 size={15} className="spin" />
        <span>Checking Docker Engine status...</span>
      </div>
    );
  }

  if (!status) {
    return null;
  }

  const handleFixDockerNetworking = async () => {
    setActing('fix_networking');
    setActionResult(null);
    try {
      const res = await api.fixDockerNetworking();
      setActionResult(res);
      await onRefresh();
      if (res.ok) {
        onToast?.('success', res.message);
        await onReady?.();
      } else {
        onToast?.('error', res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to repair Docker networking.';
      setActionResult({
        ok: false,
        state: status.state,
        needsReboot: false,
        method: 'manual',
        message: msg,
      });
      onToast?.('error', msg);
    } finally {
      setActing(null);
    }
  };

  if (status.ready) {
    if (status.wslMirroredConflict) {
      return (
        <section
          className="panel"
          style={{
            marginBottom: mode === 'settings' ? 0 : 16,
            borderColor: 'hsla(38, 92%, 56%, 0.55)',
            background: 'var(--bg-surface)',
          }}
        >
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <AlertTriangle size={18} style={{ color: 'var(--status-warn)', marginTop: 2, flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: 'hsl(38, 95%, 74%)' }}>
                  Windows WSL2 Networking Conflict Blocking Docker Ports
                </div>
                <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  Your <span className="mono">.wslconfig</span> uses <span className="mono">networkingMode=mirrored</span>,
                  which conflicts with Docker Desktop port forwarding on Windows so players on your LAN and internet cannot reach Docker servers.
                  Click below to switch WSL2 back to default NAT mode and restart Docker Desktop (running Docker servers will be stopped and restarted automatically).
                </p>
              </div>
            </div>

            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={acting !== null || busy}
                onClick={() => void handleFixDockerNetworking()}
              >
                {acting === 'fix_networking' ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <RotateCw size={14} />
                )}
                {acting === 'fix_networking'
                  ? 'Switching WSL2 to NAT & restarting Docker (~30–60s)...'
                  : 'Fix Docker Networking & Restart Docker'}
              </button>

              <button
                type="button"
                className="btn btn-sm"
                disabled={loading || acting !== null || busy}
                onClick={() => void onRefresh()}
              >
                <RefreshCw size={12} className={loading ? 'spin' : ''} />
                Re-check
              </button>

              {onSwitchToNative && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={acting !== null || busy}
                  onClick={() => void onSwitchToNative()}
                >
                  Switch to Local Native
                </button>
              )}
            </div>

            {actionResult && !actionResult.ok && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 12.5,
                  background: 'var(--status-danger-soft)',
                  color: 'hsl(0, 86%, 78%)',
                }}
              >
                <XCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{actionResult.message}</span>
              </div>
            )}
          </div>
        </section>
      );
    }

    if (mode !== 'settings') {
      return null;
    }
    return (
      <div
        className="alert alert-success"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          marginBottom: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
          <span style={{ wordBreak: 'break-word' }}>{status.summary}</span>
        </div>
        <button
          type="button"
          className="btn btn-sm"
          disabled={loading || busy}
          onClick={() => void onRefresh()}
        >
          <RefreshCw size={12} className={loading ? 'spin' : ''} />
          Re-check
        </button>
      </div>
    );
  }

  if (mode === 'overview' && (status.state === 'disabled_by_config' || status.state === 'unsupported')) {
    return null;
  }

  const needsReboot = Boolean(actionResult?.needsReboot || status.state === 'needs_reboot');
  const isStopped = status.state === 'installed_stopped' && !needsReboot;
  const isInstallable = (status.state === 'needs_wsl' || status.state === 'needs_install') && !needsReboot;
  const isWorking = acting !== null || busy;

  const handleStartDocker = async () => {
    setActing('start');
    setActionResult(null);
    try {
      const res = await api.startDockerRuntime();
      setActionResult(res);
      await onRefresh();
      if (res.ok) {
        onToast?.('success', res.message);
        await onReady?.();
        if (onStartNow) {
          await onStartNow();
        }
      } else {
        onToast?.('error', res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to start Docker.';
      setActionResult({
        ok: false,
        state: status.state,
        needsReboot: false,
        method: 'manual',
        message: msg,
      });
      onToast?.('error', msg);
    } finally {
      setActing(null);
    }
  };

  const handleInstallDocker = async () => {
    setActing('install');
    setActionResult(null);
    try {
      const res = await api.installDockerRuntime();
      setActionResult(res);
      await onRefresh();
      if (res.ok && !res.needsReboot) {
        onToast?.('success', res.message);
        await onReady?.();
        if (onStartNow) {
          await onStartNow();
        }
      } else if (res.ok && res.needsReboot) {
        onToast?.('info', res.message);
        await onReady?.();
      } else {
        onToast?.('error', res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to install Docker.';
      setActionResult({
        ok: false,
        state: status.state,
        needsReboot: false,
        method: 'manual',
        message: msg,
      });
      onToast?.('error', msg);
    } finally {
      setActing(null);
    }
  };

  const handleCopyCommand = async (cmd: string) => {
    const ok = await copyTextToClipboard(cmd);
    if (ok) {
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    }
  };

  const title = needsReboot
    ? 'Restart Server PC Once to Finish Docker Setup'
    : isStopped
      ? 'Docker Desktop Is Installed — Start Docker to Boot Containers'
      : status.state === 'needs_wsl'
        ? 'One-Time WSL2 & Docker Desktop Setup Needed'
        : status.state === 'needs_install'
          ? 'Docker Is Not Installed Yet'
          : 'Docker Runtime Unavailable';

  const manualCmd = status.manualCommand ?? actionResult?.details;

  return (
    <section
      className="panel"
      style={{
        marginBottom: mode === 'settings' ? 0 : 16,
        borderColor: needsReboot
          ? 'hsla(152, 74%, 52%, 0.45)'
          : isStopped
            ? 'hsla(210, 90%, 60%, 0.45)'
            : 'hsla(38, 92%, 56%, 0.45)',
        background: 'var(--bg-surface)',
      }}
    >
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
          {needsReboot ? (
            <CheckCircle2 size={18} style={{ color: 'var(--status-online)', marginTop: 2, flexShrink: 0 }} />
          ) : isStopped ? (
            <Box size={18} style={{ color: 'hsl(210, 90%, 68%)', marginTop: 2, flexShrink: 0 }} />
          ) : (
            <AlertTriangle size={18} style={{ color: 'var(--status-warn)', marginTop: 2, flexShrink: 0 }} />
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: needsReboot
                  ? 'hsl(152, 74%, 72%)'
                  : isStopped
                    ? 'hsl(210, 90%, 76%)'
                    : 'hsl(38, 95%, 74%)',
              }}
            >
              {title}
            </div>
            <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
              {status.summary}
            </p>
            {isInstallable && status.platform === 'win32' && (
              <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--text-muted)' }}>
                Downloads and installs Windows WSL2 + Docker Desktop silently (1 Windows Administrator UAC prompt; uses
                Docker Desktop&apos;s free Personal license).
              </p>
            )}
          </div>
        </div>

        <div className="btn-row">
          {needsReboot && onRebootAndResume ? (
            <button
              type="button"
              className="btn btn-success"
              disabled={isWorking}
              onClick={() => void onRebootAndResume()}
            >
              {busy ? <Loader2 size={14} className="spin" /> : <RotateCw size={14} />}
              {busy ? 'Restarting Server PC...' : 'Restart Server PC & Resume'}
            </button>
          ) : isStopped && status.canAutoStart ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={isWorking}
              onClick={() => void handleStartDocker()}
            >
              {acting === 'start' ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
              {acting === 'start' ? 'Starting Docker (up to ~60s)...' : 'Start Docker Now'}
            </button>
          ) : isInstallable && status.canAutoInstall ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={isWorking}
              onClick={() => void handleInstallDocker()}
            >
              {acting === 'install' ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
              {acting === 'install'
                ? 'Installing Docker & WSL2 (approve UAC prompt if shown)...'
                : 'Install & Set Up Docker'}
            </button>
          ) : null}

          <button
            type="button"
            className="btn btn-sm"
            disabled={loading || isWorking}
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
            Re-check
          </button>

          {onSwitchToNative && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={isWorking}
              onClick={() => void onSwitchToNative()}
            >
              Switch to Local Native
            </button>
          )}
        </div>

        {actionResult && !actionResult.ok && (
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              padding: '10px 12px',
              borderRadius: 'var(--radius-sm)',
              fontSize: 12.5,
              background: 'var(--status-danger-soft)',
              color: 'hsl(0, 86%, 78%)',
            }}
          >
            <XCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, flex: 1 }}>
              <span>{actionResult.message}</span>
              {actionResult.details && (
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: '6px 8px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-terminal)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: 11.5,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    color: 'var(--text-primary)',
                  }}
                >
                  {actionResult.details.slice(0, 800)}
                </pre>
              )}
            </div>
          </div>
        )}

        {(manualCmd || status.manualDownloadUrl) && !needsReboot && (
          <div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ paddingLeft: 0, color: 'var(--text-muted)' }}
              onClick={() => setShowManual((v) => !v)}
            >
              {showManual ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              Manual / Fallback Install Options
            </button>

            {showManual && (
              <div
                style={{
                  marginTop: 8,
                  padding: 10,
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                {manualCmd && (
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
                    <code className="mono" style={{ fontSize: 12, color: 'var(--text-primary)', wordBreak: 'break-all' }}>
                      {manualCmd}
                    </code>
                    <button type="button" className="btn btn-sm" onClick={() => void handleCopyCommand(manualCmd)}>
                      {copiedCmd ? <Check size={12} color="var(--status-online)" /> : <Copy size={12} />}
                      {copiedCmd ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                )}
                {status.manualDownloadUrl && (
                  <a
                    href={status.manualDownloadUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{ fontSize: 12, color: 'var(--accent)', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  >
                    Download official Docker Desktop installer directly <ExternalLink size={11} />
                  </a>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
