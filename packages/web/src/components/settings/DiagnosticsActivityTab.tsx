import React, { useState } from 'react';
import { Activity, AlertTriangle, Bug, Check, Copy, Eye, EyeOff, KeyRound, RefreshCw, Trash2 } from 'lucide-react';
import type {
  AppDiagnosticEvent,
  AuditLogEntry,
  DiagnosticLevel,
  SystemSettings,
  SystemSettingsResponse,
} from '@serverforge/shared';
import { api } from '../../api';
import { copyTextToClipboard } from '../../utils/clipboard';
import type { ConfirmDialogOptions } from '../ConfirmModal';
import type { PushToastFn } from '../ToastStack';

interface DiagnosticsActivityTabProps {
  settings: SystemSettingsResponse;
  diagLogs: AppDiagnosticEvent[];
  diagFilter: 'all' | DiagnosticLevel;
  loadingDiag: boolean;
  auditLogs: AuditLogEntry[];
  onChange: (patch: Partial<SystemSettings>) => void;
  onSyncSavedSetting: (patch: Partial<SystemSettingsResponse>) => void;
  onOpenBugReporter: () => void;
  onFilterChange: (level: 'all' | DiagnosticLevel) => void;
  onRefreshDiagnostics: () => void;
  onClearedDiagnostics: () => void;
  onConfirm: (opts: ConfirmDialogOptions) => Promise<boolean>;
  onToast: PushToastFn;
}

export function DiagnosticsActivityTab({
  settings,
  diagLogs,
  diagFilter,
  loadingDiag,
  auditLogs,
  onChange,
  onSyncSavedSetting,
  onOpenBugReporter,
  onFilterChange,
  onRefreshDiagnostics,
  onClearedDiagnostics,
  onConfirm,
  onToast,
}: DiagnosticsActivityTabProps) {
  const [copiedDiagReport, setCopiedDiagReport] = useState(false);
  const [copiedDiagId, setCopiedDiagId] = useState<string | null>(null);
  const [showGhToken, setShowGhToken] = useState(false);

  const handleCopySystemReport = async () => {
    try {
      const report = await api.getSystemDiagnosticsReport();
      const ok = await copyTextToClipboard(report.markdown);
      if (ok) {
        setCopiedDiagReport(true);
        onToast('success', 'System diagnostics report copied to clipboard.');
        setTimeout(() => setCopiedDiagReport(false), 2000);
      }
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to build diagnostics report');
    }
  };

  const handleClearDiagnostics = async () => {
    const confirmed = await onConfirm({
      title: 'Clear Diagnostic Logs?',
      message: 'Remove all captured backend diagnostic events from the in-memory log buffer?',
      confirmLabel: 'Clear Logs',
      tone: 'danger',
    });
    if (!confirmed) return;

    try {
      await api.clearDiagnosticLogs();
      onClearedDiagnostics();
      onToast('info', 'Diagnostic logs cleared.');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Clear failed');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Hybrid In-Built Bug Reporter & Optional GitHub PAT */}
      <section className="panel">
        <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <KeyRound size={16} /> In-Built Bug Reporter (GitHub Integration)
          </h2>
          <button type="button" className="btn btn-sm btn-primary" onClick={onOpenBugReporter}>
            <Bug size={13} /> Open Bug Reporter
          </button>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            Reporting bugs works out-of-the-box with zero tokens via 1-click pre-filled GitHub Issue links. Optionally
            paste a fine-grained GitHub Personal Access Token (<code>Issues: Read and write</code> on{' '}
            <code>{settings.githubRepo}</code>) to enable 1-click direct submission right from the modal.
          </p>
          <div className="field">
            <label
              htmlFor="set-gh-issue-token"
              style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}
            >
              <span>Optional GitHub Personal Access Token (for direct in-app submission)</span>
              <a
                href="https://github.com/settings/personal-access-tokens/new"
                target="_blank"
                rel="noreferrer"
                style={{ fontSize: 12, fontWeight: 500, color: 'var(--accent)', textDecoration: 'underline' }}
                title={`Create a fine-grained PAT with Issues: Read and write on ${settings.githubRepo}`}
              >
                Create token on GitHub ↗
              </a>
              {settings.hasGithubIssueToken && (
                <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                  Encrypted &amp; saved ({settings.githubIssueTokenPreview || '••••••••'})
                </span>
              )}
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                id="set-gh-issue-token"
                type={showGhToken ? 'text' : 'password'}
                className="input mono"
                style={{ flex: 1, minWidth: 220 }}
                value={settings.githubIssueToken}
                onChange={(e) => onChange({ githubIssueToken: e.target.value })}
                placeholder={
                  settings.hasGithubIssueToken
                    ? `Saved (${settings.githubIssueTokenPreview || '••••••••'}) — paste a new token to replace`
                    : 'github_pat_... (stored encrypted in Secret Vault)'
                }
              />
              <button
                type="button"
                className="btn btn-sm"
                title={showGhToken ? 'Hide token' : 'Show token'}
                onClick={() => setShowGhToken((v) => !v)}
              >
                {showGhToken ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
              {settings.hasGithubIssueToken && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={async () => {
                    try {
                      const saved = await api.saveSettings({ clearGithubIssueToken: true });
                      onSyncSavedSetting({
                        githubIssueToken: '',
                        hasGithubIssueToken: saved.hasGithubIssueToken ?? false,
                        githubIssueTokenPreview: saved.githubIssueTokenPreview ?? '',
                      });
                      onToast('info', 'Saved GitHub Bug Reporter token cleared.');
                    } catch (err) {
                      onToast('error', err instanceof Error ? err.message : 'Failed to clear token');
                    }
                  }}
                >
                  Clear Token
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Bug size={16} /> Diagnostics &amp; App Logs
          </h2>
          <div className="btn-row">
            <button
              type="button"
              className={`btn btn-sm ${diagFilter === 'all' ? 'btn-primary' : ''}`}
              onClick={() => onFilterChange('all')}
            >
              All ({diagLogs.length})
            </button>
            <button
              type="button"
              className={`btn btn-sm ${diagFilter === 'error' ? 'btn-danger' : ''}`}
              onClick={() => onFilterChange('error')}
            >
              Errors
            </button>
            <button
              type="button"
              className={`btn btn-sm ${diagFilter === 'warn' ? 'btn-primary' : ''}`}
              onClick={() => onFilterChange('warn')}
            >
              Warnings
            </button>
            <button type="button" className="btn btn-sm" disabled={loadingDiag} onClick={onRefreshDiagnostics}>
              <RefreshCw size={13} className={loadingDiag ? 'spin' : ''} /> Refresh
            </button>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => void handleCopySystemReport()}>
              {copiedDiagReport ? <Check size={13} /> : <Copy size={13} />}
              {copiedDiagReport ? 'Copied Report!' : 'Copy System Diagnostics'}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={diagLogs.length === 0}
              onClick={() => void handleClearDiagnostics()}
            >
              <Trash2 size={13} /> Clear
            </button>
          </div>
        </div>
        <div className="panel-body" style={{ padding: 0, maxHeight: 360, overflowY: 'auto' }}>
          {diagLogs.length === 0 ? (
            <div style={{ padding: 18, color: 'var(--text-muted)', fontSize: 13 }}>
              No backend errors or warnings captured. API 4xx/5xx failures, crash watchdog alerts, and backup errors
              appear here automatically with secrets redacted.
            </div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Level</th>
                    <th>Source</th>
                    <th>Details</th>
                    <th style={{ width: 64 }} />
                  </tr>
                </thead>
                <tbody>
                  {diagLogs.map((ev) => (
                    <tr key={ev.id}>
                      <td className="mono tabular" style={{ whiteSpace: 'nowrap', fontSize: 11.5 }}>
                        {new Date(ev.timestamp).toLocaleTimeString()}
                      </td>
                      <td>
                        <span
                          className={`badge ${
                            ev.level === 'error'
                              ? 'badge-error'
                              : ev.level === 'warn'
                                ? 'badge-starting'
                                : 'badge-stopped'
                          }`}
                        >
                          {ev.level === 'error' && <AlertTriangle size={10} />}
                          {ev.level.toUpperCase()}
                        </span>
                      </td>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {ev.source}
                        {ev.statusCode ? ` (${ev.statusCode})` : ''}
                      </td>
                      <td style={{ fontSize: 12.5 }}>
                        <div style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{ev.message}</div>
                        {(ev.method || ev.path) && (
                          <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {ev.method} {ev.path}
                          </div>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          title="Copy error entry"
                          onClick={async () => {
                            const text =
                              `[${ev.timestamp}] [${ev.level.toUpperCase()}] [${ev.source}] ${ev.method ?? ''} ${ev.path ?? ''} ${ev.statusCode ?? ''} ${ev.message}${ev.details ? `\n${ev.details}` : ''}`.trim();
                            const ok = await copyTextToClipboard(text);
                            if (ok) {
                              setCopiedDiagId(ev.id);
                              setTimeout(() => setCopiedDiagId((cur) => (cur === ev.id ? null : cur)), 1800);
                            }
                          }}
                        >
                          {copiedDiagId === ev.id ? (
                            <Check size={12} color="var(--status-online)" />
                          ) : (
                            <Copy size={12} />
                          )}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Activity size={16} /> Recent Activity ({auditLogs.length})
          </h2>
        </div>
        <div className="panel-body" style={{ padding: 0, maxHeight: 320, overflowY: 'auto' }}>
          {auditLogs.length === 0 ? (
            <div style={{ padding: 18, color: 'var(--text-muted)' }}>No activity logged yet.</div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <tbody>
                  {auditLogs.map((log) => (
                    <tr key={log.id}>
                      <td>
                        <div style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{log.details || log.action}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {log.actor} ({log.source}) • {new Date(log.timestamp).toLocaleString()}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
