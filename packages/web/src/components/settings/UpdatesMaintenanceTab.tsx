import React, { useEffect, useState } from 'react';
import { Download, History, Power, RefreshCw, RotateCcw, Search, Slash } from 'lucide-react';
import {
  DEFAULT_DAILY_REBOOT_DELAYED_MESSAGE,
  DEFAULT_DAILY_REBOOT_FINAL_MESSAGE,
  DEFAULT_DAILY_REBOOT_NOW_MESSAGE,
  DEFAULT_DAILY_REBOOT_WARNING_MESSAGE,
  type MaintenanceStatus,
  type SystemSettings,
  type SystemSettingsResponse,
  type UpdaterReleaseOption,
  type UpdaterStatus,
  type WindowsAutostartStatus,
  type WindowsRebootInspection,
} from '@serverforge/shared';
import { api } from '../../api';
import type { ConfirmDialogOptions } from '../ConfirmModal';
import type { PushToastFn } from '../ToastStack';
import { ToggleSwitch } from '../ToggleSwitch';

interface UpdatesMaintenanceTabProps {
  settings: SystemSettingsResponse;
  maintenance: MaintenanceStatus | null;
  updaterStatus: UpdaterStatus | null;
  updaterProgress: { stage: string; percent: number; message: string } | null;
  onChange: (patch: Partial<SystemSettings>) => void;
  onSyncSavedSetting: (patch: Partial<SystemSettingsResponse>) => void;
  onRefreshUpdater: (force?: boolean) => Promise<void>;
  onStartReconnecting: (label: string, expectedVersion?: string) => void;
  onConfirm: (opts: ConfirmDialogOptions) => Promise<boolean>;
  onToast: PushToastFn;
}

export function UpdatesMaintenanceTab({
  settings,
  maintenance,
  updaterStatus,
  updaterProgress,
  onChange,
  onSyncSavedSetting,
  onRefreshUpdater,
  onStartReconnecting,
  onConfirm,
  onToast,
}: UpdatesMaintenanceTabProps) {
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const [resumeOnUpdate, setResumeOnUpdate] = useState(true);
  const [updateLog, setUpdateLog] = useState<string | null>(null);
  const [showUpdateLog, setShowUpdateLog] = useState(false);
  const [releases, setReleases] = useState<UpdaterReleaseOption[]>([]);
  const [loadingReleases, setLoadingReleases] = useState(false);
  const [selectedTag, setSelectedTag] = useState('');
  const [switchingChannel, setSwitchingChannel] = useState(false);
  const [warnPlayersBeforeUpdate, setWarnPlayersBeforeUpdate] = useState(true);

  const [rebootingPc, setRebootingPc] = useState(false);
  const [inspection, setInspection] = useState<WindowsRebootInspection | null>(null);
  const [scanningReboots, setScanningReboots] = useState(false);
  const [disablingTask, setDisablingTask] = useState<string | null>(null);
  const [autostart, setAutostart] = useState<WindowsAutostartStatus | null>(null);
  const [loadingAutostart, setLoadingAutostart] = useState(false);
  const [togglingAutostart, setTogglingAutostart] = useState(false);
  const [warningMinutesDraft, setWarningMinutesDraft] = useState<string>(() =>
    (settings.dailyRebootWarningMinutes ?? [15, 5, 1]).join(', ')
  );
  const [lastNonZeroGraceMinutes, setLastNonZeroGraceMinutes] = useState<number>(() =>
    settings.dailyRebootMaxGraceMinutes > 0 ? settings.dailyRebootMaxGraceMinutes : 60
  );

  useEffect(() => {
    setWarningMinutesDraft((settings.dailyRebootWarningMinutes ?? [15, 5, 1]).join(', '));
  }, [settings.dailyRebootWarningMinutes?.join(',')]);

  useEffect(() => {
    if (settings.dailyRebootMaxGraceMinutes > 0) {
      setLastNonZeroGraceMinutes(settings.dailyRebootMaxGraceMinutes);
    }
  }, [settings.dailyRebootMaxGraceMinutes]);

  const gracePeriodEnabled = settings.dailyRebootDelayIfPlayersOnline && settings.dailyRebootMaxGraceMinutes > 0;

  const handleToggleGracePeriod = (enabled: boolean) => {
    if (enabled) {
      const restored =
        settings.dailyRebootMaxGraceMinutes > 0 ? settings.dailyRebootMaxGraceMinutes : lastNonZeroGraceMinutes || 60;
      onChange({
        dailyRebootDelayIfPlayersOnline: true,
        dailyRebootMaxGraceMinutes: restored,
      });
    } else {
      if (settings.dailyRebootMaxGraceMinutes > 0) {
        setLastNonZeroGraceMinutes(settings.dailyRebootMaxGraceMinutes);
      }
      onChange({ dailyRebootDelayIfPlayersOnline: false });
    }
  };

  const loadAutostart = async () => {
    setLoadingAutostart(true);
    try {
      const st = await api.getWindowsAutostartStatus();
      setAutostart(st);
    } catch {
      // non-fatal
    } finally {
      setLoadingAutostart(false);
    }
  };

  const handleToggleAutostart = async (nextEnabled: boolean) => {
    setTogglingAutostart(true);
    try {
      const updated = await api.setWindowsAutostart(nextEnabled, 'startup_shortcut');
      setAutostart(updated);
      const methodLabel =
        updated.method === 'xdg_autostart'
          ? 'Linux XDG autostart'
          : updated.method === 'logon_task'
            ? 'Logon Scheduled Task'
            : 'Windows Startup folder';
      onToast(
        'success',
        updated.enabled
          ? `ServerForge will now start automatically on login (${methodLabel}).`
          : 'Disabled ServerForge system startup.'
      );
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to update system startup');
      await loadAutostart();
    } finally {
      setTogglingAutostart(false);
    }
  };

  const loadReleases = async (refresh = false) => {
    setLoadingReleases(true);
    try {
      const list = await api.getUpdaterReleases(refresh);
      setReleases(list);
    } catch {
      // non-fatal
    } finally {
      setLoadingReleases(false);
    }
  };

  useEffect(() => {
    void loadReleases(false);
    void loadAutostart();
  }, []);

  const handleChannelChange = async (nextChannel: 'stable' | 'experimental') => {
    setSwitchingChannel(true);
    try {
      const saved = await api.saveSettings({ updateChannel: nextChannel });
      onSyncSavedSetting({ updateChannel: saved.updateChannel });
      await Promise.all([onRefreshUpdater(true), loadReleases(true)]);
      onToast(
        'info',
        nextChannel === 'experimental'
          ? 'Switched to Experimental channel (includes Pre-Releases).'
          : 'Switched to Stable channel.'
      );
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to update channel');
    } finally {
      setSwitchingChannel(false);
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    try {
      await Promise.all([onRefreshUpdater(true), loadReleases(true)]);
      onToast('info', 'Checked GitHub Releases for updates.');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleApplyUpdate = async (explicitTag?: string) => {
    const targetRelease = explicitTag ? releases.find((r) => r.tag === explicitTag) : null;
    const targetVer = targetRelease?.version ?? updaterStatus?.latestVersion;
    if (!targetVer) return;

    const runningCount = updaterStatus?.runningServers.length ?? 0;
    const intervals = (settings.dailyRebootWarningMinutes ?? [15, 5, 1]).join('m, ') + 'm';
    const willWarn = warnPlayersBeforeUpdate && runningCount > 0;
    const actionLabel = targetRelease ? `Switch to ${targetRelease.tag}` : `Update to v${targetVer}`;
    const confirmMsg =
      runningCount > 0
        ? willWarn
          ? `${actionLabel}? Players on ${runningCount} running server(s) will be warned first (using your Scheduled Reboot intervals: ${intervals}) before servers are saved & stopped${resumeOnUpdate ? ' and automatically rebooted afterward.' : ' and left stopped.'}`
          : `${actionLabel}? ${runningCount} running server(s) will be gracefully saved & stopped immediately${resumeOnUpdate ? ' and automatically rebooted afterward.' : ' and left stopped.'}`
        : `Download and switch ServerForge to v${targetVer} and restart now?`;

    const confirmed = await onConfirm({
      title: actionLabel,
      message: confirmMsg,
      confirmLabel: willWarn
        ? 'Start Warning Countdown'
        : targetRelease
          ? 'Switch Version & Restart'
          : 'Update & Restart',
      tone: 'primary',
    });
    if (!confirmed) return;

    setApplyingUpdate(true);
    try {
      const res = await api.applyUpdate(resumeOnUpdate, explicitTag, willWarn);
      if (res.scheduled) {
        onToast(
          'info',
          `Player warning countdown started for ServerForge v${res.targetVersion} (${intervals}). You can skip the wait or cancel from the banner above.`
        );
        setApplyingUpdate(false);
        return;
      }
      onStartReconnecting(`Switching to ServerForge v${res.targetVersion} and restarting...`, res.targetVersion);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Update failed');
      setApplyingUpdate(false);
    }
  };

  const handleManualRebootPc = async () => {
    const resume = settings.dailyRebootResumePolicy === 'resume_running';
    const confirmed = await onConfirm({
      title: 'Reboot Server PC Now?',
      message:
        'ServerForge will gracefully save & stop all running game servers and immediately reboot the Windows server PC.',
      confirmLabel: 'Save All & Reboot PC',
      tone: 'danger',
    });
    if (!confirmed) return;

    setRebootingPc(true);
    try {
      await api.triggerPcReboot(resume, 'Manual reboot requested from Web Dashboard');
      onStartReconnecting('Server PC is rebooting — waiting for ServerForge to come back online...');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Failed to reboot PC');
      setRebootingPc(false);
    }
  };

  const handleInspectReboots = async () => {
    setScanningReboots(true);
    try {
      const res = await api.inspectWindowsReboots();
      setInspection(res);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Inspection failed');
    } finally {
      setScanningReboots(false);
    }
  };

  const handleDisableTask = async (taskPath: string, taskName: string) => {
    const confirmed = await onConfirm({
      title: 'Disable Windows Scheduled Task?',
      message: `Disable Windows Scheduled Task "${taskPath}${taskName}" so it no longer interrupts running game servers?`,
      confirmLabel: 'Disable Task',
      tone: 'danger',
    });
    if (!confirmed) return;

    setDisablingTask(taskName);
    try {
      await api.disableWindowsTask(taskPath, taskName);
      onToast('success', `Disabled Scheduled Task "${taskName}".`);
      await handleInspectReboots();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : 'Could not disable task');
    } finally {
      setDisablingTask(null);
    }
  };

  const installMode = updaterStatus?.installMode ?? 'exe';
  const installableReleases = releases.filter((r) => {
    if (installMode === 'exe' && !r.hasExeAsset) return false;
    if (settings.updateChannel === 'stable' && r.prerelease) return false;
    return true;
  });
  const selectedRelease = installableReleases.find((r) => r.tag === selectedTag) ?? null;

  return (
    <div className="settings-grid-two">
      <section className="panel">
        <div className="panel-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Download size={16} /> App Updates &amp; Version Selector
          </h2>
          <span className={`badge ${updaterStatus?.updateAvailable ? 'badge-starting' : 'badge-stopped'} mono`}>
            v{updaterStatus?.currentVersion ?? '...'}
          </span>
        </div>
        <div className="panel-body">
          {updaterStatus?.error && <div className="alert alert-error">{updaterStatus.error}</div>}
          {updaterStatus?.pendingExeBuild && updaterStatus.pendingVersion && (
            <div className="alert alert-info" style={{ marginBottom: 12 }}>
              <strong>Release v{updaterStatus.pendingVersion} is still building:</strong> Windows CI has not finished
              attaching <code>ServerForge.exe</code> yet. Check again in ~2 minutes.
            </div>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
              flexWrap: 'wrap',
              marginBottom: 14,
            }}
          >
            <div>
              <div style={{ fontWeight: 600 }}>
                {updaterStatus?.updateAvailable
                  ? `Update Ready: v${updaterStatus.latestVersion}${updaterStatus.isPrerelease ? ' (Pre-Release)' : ''}`
                  : updaterStatus?.latestVersion
                    ? `Up to date (latest: v${updaterStatus.latestVersion})`
                    : 'Check GitHub for latest build'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Repo: <span className="mono">{updaterStatus?.githubRepo ?? settings.githubRepo}</span> • Mode:{' '}
                <span className="mono">{installMode}</span>
                {updaterStatus?.exeSizeBytes ? ` • ${(updaterStatus.exeSizeBytes / (1024 * 1024)).toFixed(1)} MB` : ''}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={checkingUpdate || applyingUpdate}
              onClick={() => void handleCheckUpdate()}
            >
              <RefreshCw size={13} className={checkingUpdate ? 'spin' : ''} />{' '}
              {checkingUpdate ? 'Checking...' : 'Check Now'}
            </button>
          </div>

          {/* Update Channel Toggle */}
          <div className="field" style={{ marginBottom: 14 }}>
            <label htmlFor="set-update-channel">Release Channel</label>
            <select
              id="set-update-channel"
              className="input"
              disabled={switchingChannel || applyingUpdate}
              value={settings.updateChannel}
              onChange={(e) => void handleChannelChange(e.target.value as 'stable' | 'experimental')}
            >
              <option value="stable">Stable Releases Only (Recommended)</option>
              <option value="experimental">Experimental / Pre-Releases (Early Testing)</option>
            </select>
            <span className="field-hint">
              Switch to Experimental to test RC/beta pre-release builds on your server PC before they promote to Stable.
            </span>
          </div>

          {updaterStatus?.updateAvailable && (
            <div style={{ marginBottom: 14 }}>
              {updaterStatus.releaseNotes && (
                <pre
                  style={{
                    margin: '0 0 10px',
                    padding: 10,
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-terminal)',
                    border: '1px solid var(--border-subtle)',
                    maxHeight: 130,
                    overflowY: 'auto',
                    fontSize: 11.5,
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {updaterStatus.releaseNotes}
                </pre>
              )}

              <label className="checkbox-row" style={{ paddingTop: 0 }}>
                <input type="checkbox" checked={resumeOnUpdate} onChange={(e) => setResumeOnUpdate(e.target.checked)} />
                <span>
                  Save &amp; stop running servers before updating, then automatically reboot them afterward
                  {updaterStatus.runningServers.length > 0
                    ? ` (${updaterStatus.runningServers.length} running now)`
                    : ''}
                </span>
              </label>

              {updaterStatus.runningServers.length > 0 && (
                <label className="checkbox-row" style={{ paddingTop: 4 }}>
                  <input
                    type="checkbox"
                    checked={warnPlayersBeforeUpdate}
                    onChange={(e) => setWarnPlayersBeforeUpdate(e.target.checked)}
                  />
                  <span>
                    Warn players in-game &amp; Discord before resetting (uses Scheduled Reboot intervals:{' '}
                    {(settings.dailyRebootWarningMinutes ?? [15, 5, 1]).join('m, ')}m)
                  </span>
                </label>
              )}

              <button
                id="apply-update-btn"
                type="button"
                className="btn btn-primary"
                disabled={applyingUpdate}
                onClick={() => void handleApplyUpdate()}
                style={{ marginTop: 10 }}
              >
                <Download size={14} />
                {applyingUpdate ? 'Updating...' : `Update to v${updaterStatus.latestVersion} & Restart`}
              </button>
            </div>
          )}

          {/* Version Selector & Rollback */}
          <div
            style={{
              marginTop: 12,
              paddingTop: 12,
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13 }}>
              <History size={14} /> Version Selector &amp; Rollback
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <select
                className="input mono"
                style={{ flex: 1, minWidth: 220 }}
                disabled={loadingReleases || applyingUpdate}
                value={selectedTag}
                onChange={(e) => setSelectedTag(e.target.value)}
              >
                <option value="">
                  {loadingReleases
                    ? 'Loading GitHub releases...'
                    : `Select a release to install or roll back (${installableReleases.length} available)`}
                </option>
                {installableReleases.map((rel) => {
                  const sizeMb = rel.exeSizeBytes ? ` · ${(rel.exeSizeBytes / (1024 * 1024)).toFixed(1)} MB` : '';
                  const tagLabel = rel.prerelease ? 'Pre-Release' : 'Stable';
                  const currentTag = rel.isCurrent ? ' (Installed)' : '';
                  return (
                    <option key={rel.tag} value={rel.tag}>
                      {rel.tag} [{tagLabel}]{currentTag}
                      {sizeMb}
                    </option>
                  );
                })}
              </select>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!selectedRelease || selectedRelease.isCurrent || applyingUpdate}
                onClick={() => selectedRelease && void handleApplyUpdate(selectedRelease.tag)}
              >
                <Download size={13} /> {selectedRelease?.isCurrent ? 'Already Installed' : 'Install Selected Version'}
              </button>
            </div>
            <span className="field-hint">
              Only releases with a compiled <code>ServerForge.exe</code> attached are listed. Make a manual backup of{' '}
              <code>data/</code> before rolling back across major versions.
            </span>
          </div>

          {updaterProgress && (
            <div style={{ marginTop: 10, marginBottom: 10 }}>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>
                {updaterProgress.message}
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${updaterProgress.percent}%` }} />
              </div>
            </div>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              marginTop: 8,
              paddingTop: 12,
              borderTop: '1px solid var(--border-subtle)',
              flexWrap: 'wrap',
            }}
          >
            <ToggleSwitch
              id="set-auto-update-on-boot"
              checked={settings.autoUpdateOnBoot}
              onChange={(checked) => onChange({ autoUpdateOnBoot: checked })}
              label="Auto-apply new GitHub Releases on PC boot"
            />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={async () => {
                if (showUpdateLog) {
                  setShowUpdateLog(false);
                  return;
                }
                const res = await api.getUpdaterLog().catch(() => ({ log: null }));
                setUpdateLog(res.log);
                setShowUpdateLog(true);
              }}
            >
              {showUpdateLog ? 'Hide Update Log' : 'View Update Log'}
            </button>
          </div>

          {showUpdateLog && (
            <pre
              style={{
                margin: '10px 0 0',
                padding: 10,
                borderRadius: 'var(--radius-sm)',
                background: 'var(--bg-terminal)',
                border: '1px solid var(--border-subtle)',
                maxHeight: 160,
                overflowY: 'auto',
                fontSize: 11,
                whiteSpace: 'pre-wrap',
              }}
            >
              {updateLog || 'No update log recorded yet.'}
            </pre>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Power size={16} /> Managed Daily PC Reboot
          </h2>
          <span className={`badge ${settings.dailyRebootEnabled ? 'badge-running' : 'badge-stopped'}`}>
            <span className="badge-dot" />
            {settings.dailyRebootEnabled ? `DAILY ${settings.dailyRebootTime}` : 'DISABLED'}
          </span>
        </div>
        <div className="panel-body">
          {/* OS Startup Registration (#177, #179) */}
          <div
            style={{
              padding: 12,
              marginBottom: 14,
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <ToggleSwitch
                id="set-windows-autostart"
                disabled={!autostart?.supported || togglingAutostart || loadingAutostart}
                checked={Boolean(autostart?.enabled)}
                onChange={(checked) => void handleToggleAutostart(checked)}
                label={<span style={{ fontWeight: 600 }}>Start ServerForge on system startup</span>}
              />
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span
                  className={`badge ${
                    autostart?.enabled
                      ? 'badge-running'
                      : autostart?.legacyAtStartupTaskDetected
                        ? 'badge-starting'
                        : 'badge-stopped'
                  }`}
                >
                  {loadingAutostart
                    ? 'Checking...'
                    : !autostart?.supported
                      ? 'UNSUPPORTED'
                      : autostart.enabled
                        ? autostart.method === 'xdg_autostart'
                          ? 'ON (XDG Autostart)'
                          : autostart.method === 'logon_task'
                            ? 'ON (Logon Task)'
                            : 'ON (Startup Folder)'
                        : autostart.legacyAtStartupTaskDetected
                          ? 'LEGACY TASK'
                          : 'OFF'}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={loadingAutostart || togglingAutostart}
                  onClick={() => void loadAutostart()}
                  title="Refresh live OS startup state"
                >
                  <RefreshCw size={12} className={loadingAutostart ? 'spin' : ''} />
                </button>
              </div>
            </div>

            {autostart?.legacyAtStartupTaskDetected && (
              <div className="alert alert-info" style={{ marginTop: 10, marginBottom: 6 }}>
                <strong>Legacy startup task detected:</strong> The old <code>ServerForge</code> At-startup task uses
                Interactive logon and does not run until someone signs in.
                <div style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={togglingAutostart}
                    onClick={() => void handleToggleAutostart(true)}
                  >
                    Replace with Startup Folder Entry
                  </button>
                </div>
              </div>
            )}

            {autostart?.notes.map((note, idx) => (
              <div key={idx} style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>
                {note}
              </div>
            ))}
          </div>

          <p className="settings-card-desc">
            Keep your server PC fast with a scheduled daily reset that warns players in-game, on Discord, and in the
            dashboard before gracefully saving &amp; stopping all running servers.
          </p>

          <div style={{ marginBottom: settings.dailyRebootEnabled ? 14 : 0 }}>
            <ToggleSwitch
              id="set-daily-reboot"
              checked={settings.dailyRebootEnabled}
              onChange={(checked) => onChange({ dailyRebootEnabled: checked })}
              label={<span style={{ fontWeight: 600 }}>Enable Daily Maintenance Reboot</span>}
            />
          </div>

          {settings.dailyRebootEnabled && (
            <>
              <div className="form-grid" style={{ gap: 12 }}>
                <div className="field">
                  <label htmlFor="set-reboot-time">Reboot Time (24h local PC time)</label>
                  <input
                    id="set-reboot-time"
                    type="time"
                    className="input mono"
                    value={settings.dailyRebootTime}
                    onChange={(e) => onChange({ dailyRebootTime: e.target.value })}
                  />
                </div>

                <div className="field">
                  <label htmlFor="set-resume-policy">After Daily Reboot</label>
                  <select
                    id="set-resume-policy"
                    className="select"
                    value={settings.dailyRebootResumePolicy}
                    onChange={(e) =>
                      onChange({
                        dailyRebootResumePolicy: e.target.value as 'resume_running' | 'autostart_only',
                      })
                    }
                  >
                    <option value="resume_running">Resume all servers that were running (Recommended)</option>
                    <option value="autostart_only">Start only servers marked Auto-Start</option>
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="set-warning-minutes">Warning Minutes Before Reset</label>
                  <input
                    id="set-warning-minutes"
                    type="text"
                    className="input mono"
                    placeholder="15, 5, 1"
                    value={warningMinutesDraft}
                    onChange={(e) => {
                      setWarningMinutesDraft(e.target.value);
                      const parsed = e.target.value
                        .split(',')
                        .map((s) => Number.parseInt(s.trim(), 10))
                        .filter((n) => Number.isFinite(n) && n >= 1 && n <= 240);
                      if (parsed.length > 0) {
                        onChange({
                          dailyRebootWarningMinutes: Array.from(new Set(parsed)).sort((a, b) => b - a),
                        });
                      }
                    }}
                  />
                  <span className="field-hint">Comma-separated minutes before reset (default: 15, 5, 1).</span>
                </div>

                <div className="field" style={{ justifyContent: 'center' }}>
                  <ToggleSwitch
                    id="set-grace-period-toggle"
                    checked={gracePeriodEnabled}
                    onChange={handleToggleGracePeriod}
                    label="Enable Player Grace Period"
                    description="Delay in 15m steps while players are online (setting 0m turns this OFF)"
                  />
                </div>

                {gracePeriodEnabled && (
                  <div className="field">
                    <label htmlFor="set-max-grace">Max Grace Period (minutes)</label>
                    <input
                      id="set-max-grace"
                      type="number"
                      min={0}
                      max={240}
                      className="input mono"
                      value={settings.dailyRebootMaxGraceMinutes}
                      onChange={(e) => {
                        const v = Number.parseInt(e.target.value, 10);
                        if (Number.isFinite(v)) {
                          const clamped = Math.max(0, Math.min(240, v));
                          if (clamped === 0) {
                            onChange({
                              dailyRebootMaxGraceMinutes: 0,
                              dailyRebootDelayIfPlayersOnline: false,
                            });
                          } else {
                            setLastNonZeroGraceMinutes(clamped);
                            onChange({
                              dailyRebootMaxGraceMinutes: clamped,
                              dailyRebootDelayIfPlayersOnline: true,
                            });
                          }
                        }
                      }}
                    />
                    <span className="field-hint">
                      After this cap (default 60m), a final 1-min warning is sent and the reset proceeds. Set to 0 to
                      turn off.
                    </span>
                  </div>
                )}
              </div>

              {/* Customisable Warning Messages (#175) */}
              <div
                style={{
                  marginTop: 14,
                  paddingTop: 12,
                  borderTop: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div style={{ fontWeight: 600, fontSize: 13 }}>
                  Customisable Warning Messages{' '}
                  <span style={{ fontWeight: 400, fontSize: 11.5, color: 'var(--text-muted)' }}>
                    (placeholders: <code>{'{minutes}'}</code>, <code>{'{time}'}</code>, <code>{'{graceMinutes}'}</code>)
                  </span>
                </div>

                {(
                  [
                    {
                      key: 'dailyRebootWarningMessage',
                      label: 'Countdown warning',
                      defaultVal: DEFAULT_DAILY_REBOOT_WARNING_MESSAGE,
                      previewMins: settings.dailyRebootWarningMinutes?.[0] ?? 15,
                      previewTime: settings.dailyRebootTime,
                    },
                    {
                      key: 'dailyRebootDelayedMessage',
                      label: 'Delayed (players still online)',
                      defaultVal: DEFAULT_DAILY_REBOOT_DELAYED_MESSAGE,
                      previewMins: 15,
                      previewTime: settings.dailyRebootTime,
                    },
                    {
                      key: 'dailyRebootFinalMessage',
                      label: 'Final 1-minute warning',
                      defaultVal: DEFAULT_DAILY_REBOOT_FINAL_MESSAGE,
                      previewMins: 1,
                      previewTime: settings.dailyRebootTime,
                    },
                    {
                      key: 'dailyRebootNowMessage',
                      label: 'Restarting now',
                      defaultVal: DEFAULT_DAILY_REBOOT_NOW_MESSAGE,
                      previewMins: 0,
                      previewTime: settings.dailyRebootTime,
                    },
                  ] as const
                ).map((item) => {
                  const currentVal = settings[item.key] ?? item.defaultVal;
                  const preview = (currentVal || item.defaultVal)
                    .replace(/\{minutes\}/g, String(item.previewMins))
                    .replace(/\{time\}/g, item.previewTime)
                    .replace(/\{graceMinutes\}/g, String(settings.dailyRebootMaxGraceMinutes ?? 60));
                  return (
                    <div key={item.key} className="field" style={{ gap: 4 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <label htmlFor={`set-${item.key}`}>{item.label}</label>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {currentVal.length}/200
                          </span>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={currentVal === item.defaultVal}
                            onClick={() => onChange({ [item.key]: item.defaultVal })}
                            title="Reset to default message"
                            style={{ padding: '2px 6px', fontSize: 11 }}
                          >
                            <RotateCcw size={11} /> Reset
                          </button>
                        </div>
                      </div>
                      <input
                        id={`set-${item.key}`}
                        type="text"
                        maxLength={200}
                        className="input"
                        value={currentVal}
                        onChange={(e) => onChange({ [item.key]: e.target.value })}
                      />
                      <span className="field-hint">
                        Preview: <span className="mono">{preview}</span>
                      </span>
                    </div>
                  );
                })}
              </div>

              {maintenance?.nextRebootAt && (
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 12 }}>
                  Next scheduled reboot:{' '}
                  <strong className="tabular">{new Date(maintenance.nextRebootAt).toLocaleString()}</strong>
                  {maintenance.plannedWarningTimes?.length > 0 && (
                    <div style={{ marginTop: 4 }}>
                      Planned warnings:{' '}
                      {maintenance.plannedWarningTimes
                        .map(
                          (w) =>
                            `${new Date(w.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (${w.minutesBefore}m)`
                        )
                        .join(', ')}
                    </div>
                  )}
                </div>
              )}

              {maintenance && maintenance.runningServerCapabilities?.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 10 }}>
                  <div style={{ fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4 }}>
                    Running Servers — Warning Delivery:
                  </div>
                  {maintenance.runningServerCapabilities.map((srv) => (
                    <div key={srv.id} style={{ marginBottom: 2 }}>
                      <strong>{srv.name}</strong> ({srv.gameName}):{' '}
                      {srv.inGameWarningsSupported
                        ? 'In-game chat + Discord + Dashboard'
                        : 'Discord + Dashboard only (in-game broadcast unsupported)'}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          <div
            className="btn-row"
            style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border-subtle)' }}
          >
            <button
              id="scan-reboots-btn"
              type="button"
              className="btn btn-sm"
              disabled={scanningReboots}
              onClick={() => void handleInspectReboots()}
            >
              <Search size={13} /> {scanningReboots ? 'Scanning Windows...' : 'Scan Existing Auto-Reboots'}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={rebootingPc}
              onClick={() => void handleManualRebootPc()}
            >
              <Power size={13} /> {rebootingPc ? 'Rebooting...' : 'Save All & Reboot PC Now'}
            </button>
          </div>

          {inspection && (
            <div
              style={{
                marginTop: 14,
                padding: 12,
                borderRadius: 'var(--radius-sm)',
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border-subtle)',
                fontSize: 12.5,
              }}
            >
              {inspection.notes.map((n, idx) => (
                <div key={idx} style={{ marginBottom: 8, color: 'var(--text-secondary)' }}>
                  {n}
                </div>
              ))}

              {inspection.scheduledRebootTasks.length > 0 && (
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>Conflicting Windows Scheduled Tasks:</div>
                  {inspection.scheduledRebootTasks.map((task) => (
                    <div
                      key={`${task.taskPath}${task.taskName}`}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        padding: '6px 8px',
                        background: 'var(--bg-surface)',
                        borderRadius: 'var(--radius-sm)',
                        marginBottom: 6,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="mono" style={{ fontWeight: 600 }}>
                          {task.taskPath}
                          {task.taskName}
                        </div>
                        <div
                          className="mono"
                          style={{ fontSize: 11, color: 'var(--text-muted)', wordBreak: 'break-all' }}
                        >
                          {task.command}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={disablingTask === task.taskName}
                        onClick={() => void handleDisableTask(task.taskPath, task.taskName)}
                      >
                        <Slash size={12} /> Disable
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {inspection.recentRestarts.length > 0 && (
                <div>
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>Recent Windows Restarts (Event ID 1074):</div>
                  {inspection.recentRestarts.slice(0, 4).map((ev, i) => (
                    <div key={i} style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 4 }}>
                      <span className="tabular">{new Date(ev.timestamp).toLocaleString()}</span> —{' '}
                      <span className="mono" style={{ color: 'var(--text-primary)' }}>
                        {ev.process}
                      </span>{' '}
                      ({ev.reason})
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
