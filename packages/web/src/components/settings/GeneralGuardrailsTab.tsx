import React, { useCallback, useEffect, useState } from 'react';
import { Bell, Box, Clock, ExternalLink, Moon, Send, Shield } from 'lucide-react';
import type { DockerReadinessStatus, RuntimeKind, SleepGuardStatus, SystemSettings } from '@serverforge/shared';
import { api } from '../../api';
import { DockerSetupCard } from '../DockerSetupCard';
import type { PushToastFn } from '../ToastStack';
import { ToggleSwitch } from '../ToggleSwitch';

interface GeneralGuardrailsTabProps {
  settings: SystemSettings;
  onChange: (patch: Partial<SystemSettings>) => void;
  onSaved?: () => void;
  onStartReconnecting?: (label: string, expectedVersion?: string) => void;
  onToast?: PushToastFn;
}

export function GeneralGuardrailsTab({
  settings,
  onChange,
  onSaved,
  onStartReconnecting,
  onToast,
}: GeneralGuardrailsTabProps) {
  const [sleepGuard, setSleepGuard] = useState<SleepGuardStatus | null>(null);
  const [testingToast, setTestingToast] = useState(false);
  const [dockerStatus, setDockerStatus] = useState<DockerReadinessStatus | null>(null);
  const [dockerLoading, setDockerLoading] = useState(false);
  const [dockerRebootBusy, setDockerRebootBusy] = useState(false);

  const loadDockerStatus = useCallback(async () => {
    setDockerLoading(true);
    try {
      const status = await api.getDockerStatus();
      setDockerStatus(status);
    } catch {
      // ignore if unavailable
    } finally {
      setDockerLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDockerStatus();
  }, [loadDockerStatus]);

  const loadSleepGuard = useCallback(async () => {
    try {
      const status = await api.getSleepGuardStatus();
      setSleepGuard(status);
    } catch {
      // ignore if endpoint unavailable
    }
  }, []);

  useEffect(() => {
    void loadSleepGuard();
  }, [loadSleepGuard, settings.sleepGuardEnabled]);

  const handleSendTestToast = async () => {
    setTestingToast(true);
    try {
      const res = await api.sendTestToast();
      onToast?.(res.ok ? 'success' : 'info', res.message);
    } catch (err) {
      onToast?.('error', err instanceof Error ? err.message : 'Failed to send test toast.');
    } finally {
      setTestingToast(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="settings-grid-two">
        <section className="panel">
          <div className="panel-header">
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Shield size={16} /> Host Resource Guardrails
            </h2>
          </div>
          <div className="panel-body">
            <p className="settings-card-desc">
              Protect your server PC from RAM exhaustion when friends boot multiple game servers simultaneously.
            </p>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="set-max-concurrent">Max Concurrent Running Servers</label>
                <input
                  id="set-max-concurrent"
                  type="number"
                  min={1}
                  max={32}
                  className="input tabular"
                  value={settings.maxConcurrentServers}
                  onChange={(e) => onChange({ maxConcurrentServers: Number(e.target.value) })}
                />
                <span className="field-hint">Hard cap on how many servers can run at once.</span>
              </div>

              <div className="field">
                <label htmlFor="set-ram-reserve">Host OS RAM Reserve (GB)</label>
                <input
                  id="set-ram-reserve"
                  type="number"
                  min={1}
                  max={64}
                  className="input tabular"
                  value={settings.hostRamReserveGb}
                  onChange={(e) => onChange({ hostRamReserveGb: Number(e.target.value) })}
                />
                <span className="field-hint">Always kept free so Windows 11 stays responsive.</span>
              </div>

              <div className="field full">
                <label htmlFor="set-max-modpack-upload">Max Custom Modpack ZIP Upload Size (MB)</label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    id="set-max-modpack-upload"
                    type="number"
                    min={100}
                    max={16384}
                    step={256}
                    className="input tabular"
                    style={{ maxWidth: 160 }}
                    value={settings.maxModpackUploadMb ?? 2048}
                    onChange={(e) => onChange({ maxModpackUploadMb: Number(e.target.value) })}
                  />
                  <div className="btn-row">
                    {[
                      { label: '1 GB', mb: 1024 },
                      { label: '2 GB', mb: 2048 },
                      { label: '4 GB', mb: 4096 },
                      { label: '8 GB', mb: 8192 },
                    ].map((preset) => (
                      <button
                        key={preset.mb}
                        type="button"
                        className={`btn btn-sm ${(settings.maxModpackUploadMb ?? 2048) === preset.mb ? 'btn-primary' : ''}`}
                        onClick={() => onChange({ maxModpackUploadMb: preset.mb })}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
                <span className="field-hint">
                  Streamed directly to disk (100 MB – 16 GB). Default 2048 MB (2 GB) comfortably covers heavy packs like All The Mods; raise it if a friend&apos;s private pack is larger.
                </span>
              </div>

              <div className="field full">
                <label htmlFor="set-github-repo">GitHub Releases Repository (for App Updates)</label>
                <input
                  id="set-github-repo"
                  className="input mono"
                  value={settings.githubRepo}
                  onChange={(e) => onChange({ githubRepo: e.target.value })}
                />
                <span className="field-hint">
                  Default: <code className="mono">StriderVR/serverforge</code>
                </span>
              </div>
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Clock size={16} /> Temp Boot &amp; Idle Auto-Shutdown
            </h2>
          </div>
          <div className="panel-body">
            <p className="settings-card-desc">
              Temp-booted servers stay online indefinitely while players are connected (never hard-kicked) and save &amp;
              shut down automatically after remaining empty for the grace window below. Games without live player counts
              clean up at the scheduled nightly reboot.
            </p>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="set-idle">Empty-Server Auto-Shutdown (minutes at 0 players)</label>
                <input
                  id="set-idle"
                  type="number"
                  min={0}
                  max={240}
                  className="input tabular"
                  value={settings.defaultIdleTimeoutMinutes}
                  onChange={(e) => onChange({ defaultIdleTimeoutMinutes: Number(e.target.value) })}
                />
                <span className="field-hint">
                  After boot grace, temp-booted servers save &amp; stop once empty this long. Set to 0 to keep up until
                  nightly reboot.
                </span>
              </div>

              <div className="field">
                <label htmlFor="set-warn">Countdown Warning Lead Time (minutes)</label>
                <input
                  id="set-warn"
                  type="number"
                  min={1}
                  max={60}
                  className="input tabular"
                  value={settings.warningBeforeStopMinutes}
                  onChange={(e) => onChange({ warningBeforeStopMinutes: Number(e.target.value) })}
                />
                <span className="field-hint">
                  Surfaced live inside the Discord App Splash Screen when a server approaches idle auto-shutdown.
                </span>
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Windows Native Always-On Host: Sleep Guard (#95) & Desktop Toasts (#96) */}
      <div className="settings-grid-two">
        <section className="panel">
          <div className="panel-header">
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Moon size={16} /> Windows Sleep &amp; Hibernation Guard
            </h2>
            {sleepGuard && (
              <span
                className={`badge ${
                  !sleepGuard.supported
                    ? 'badge-stopped'
                    : sleepGuard.active
                      ? 'badge-running'
                      : sleepGuard.enabled
                        ? 'badge-starting'
                        : 'badge-stopped'
                }`}
              >
                {!sleepGuard.supported
                  ? 'Windows Only'
                  : sleepGuard.active
                    ? `Sleep Guard Active (${sleepGuard.runningServerCount} running)`
                    : sleepGuard.enabled
                      ? 'Standby (0 running)'
                      : 'Disabled'}
              </span>
            )}
          </div>
          <div className="panel-body">
            <p className="settings-card-desc">
              Automatically prevents Windows 11 from going to sleep or hibernating while one or more game servers are
              running, and releases the wake-lock as soon as all servers stop.
            </p>
            <ToggleSwitch
              id="set-sleep-guard"
              checked={settings.sleepGuardEnabled}
              onChange={(checked) => onChange({ sleepGuardEnabled: checked })}
              label="Prevent Windows sleep while servers are running"
              description="Uses Win32 SetThreadExecutionState (ES_SYSTEM_REQUIRED). Normal power saving resumes once all servers are stopped."
            />
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Bell size={16} /> Windows Desktop Toast Notifications
            </h2>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleSendTestToast()}
              disabled={testingToast}
            >
              <Send size={13} />
              {testingToast ? 'Sending...' : 'Send Test Toast'}
            </button>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <p className="settings-card-desc" style={{ marginBottom: 0 }}>
              Opt-in native Windows 11 desktop notifications for critical host events without needing the browser tab open.
            </p>
            <ToggleSwitch
              id="set-win-toast-master"
              checked={settings.windowsToastEnabled}
              onChange={(checked) => onChange({ windowsToastEnabled: checked })}
              label="Enable Windows Desktop Toast Notifications"
              description="Off by default. Non-blocking native notifications with zero console flashes."
            />
            {settings.windowsToastEnabled && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  paddingTop: 8,
                  borderTop: '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
                }}
              >
                <ToggleSwitch
                  id="set-win-toast-crash"
                  checked={settings.windowsToastOnCrash}
                  onChange={(checked) => onChange({ windowsToastOnCrash: checked })}
                  label="Server Crash Alerts"
                />
                <ToggleSwitch
                  id="set-win-toast-disk"
                  checked={settings.windowsToastOnLowDisk}
                  onChange={(checked) => onChange({ windowsToastOnLowDisk: checked })}
                  label="Low Disk Space Alerts (< 5 GB free)"
                />
                <ToggleSwitch
                  id="set-win-toast-update"
                  checked={settings.windowsToastOnUpdateReady}
                  onChange={(checked) => onChange({ windowsToastOnUpdateReady: checked })}
                  label="ServerForge Update Ready"
                />
                <ToggleSwitch
                  id="set-win-toast-reboot"
                  checked={settings.windowsToastOnRebootWarning}
                  onChange={(checked) => onChange({ windowsToastOnRebootWarning: checked })}
                  label="Scheduled Reboot Warnings"
                />
              </div>
            )}
          </div>
        </section>
      </div>

      <section className="panel">
        <div className="panel-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ExternalLink size={16} /> Windows Launch Behavior
          </h2>
        </div>
        <div className="panel-body">
          <p className="settings-card-desc">
            Disabling automatic browser launch saves browser RAM on dedicated server PCs while keeping the dashboard
            accessible remotely and via the Windows system tray icon.
          </p>
          <ToggleSwitch
            id="set-open-browser-on-launch"
            checked={settings.openBrowserOnLaunch}
            onChange={(checked) => onChange({ openBrowserOnLaunch: checked })}
            label="Auto-open dashboard in browser on launch"
            description="Opens the web dashboard automatically when ServerForge.exe starts. Turn off for quiet system-tray startup (you can also pass --no-browser or set SERVERFORGE_NO_BROWSER=1)."
          />
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Box size={16} /> Container Runtime &amp; Docker Auto-Setup
          </h2>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <p className="settings-card-desc" style={{ marginBottom: 0 }}>
            Choose the default runtime used when deploying new game servers. Existing servers keep their current runtime,
            and Windrose always uses Native Windows until a Linux container image exists.
          </p>
          <div className="field" style={{ maxWidth: 420 }}>
            <label htmlFor="set-default-runtime">Default Runtime for New Deployments</label>
            <select
              id="set-default-runtime"
              className="select"
              value={settings.defaultRuntime ?? 'docker'}
              onChange={(e) => onChange({ defaultRuntime: e.target.value as RuntimeKind })}
            >
              <option value="docker">Docker Container — Recommended (isolated sandbox &amp; loopback RCON)</option>
              <option value="native">Local Native Process — Direct host execution</option>
            </select>
          </div>
          <DockerSetupCard
            mode="settings"
            status={dockerStatus}
            loading={dockerLoading}
            busy={dockerRebootBusy}
            onRefresh={loadDockerStatus}
            onReady={() => onSaved?.()}
            onRebootAndResume={async () => {
              setDockerRebootBusy(true);
              try {
                await api.triggerPcReboot(true, 'Activating Docker & WSL2 on server PC');
                onStartReconnecting?.(
                  'Restarting server PC to activate Docker & WSL2 — ServerForge will reconnect automatically...'
                );
              } catch (err) {
                onToast?.('error', err instanceof Error ? err.message : 'Failed to restart server PC');
                setDockerRebootBusy(false);
              }
            }}
            onToast={onToast}
          />
        </div>
      </section>
    </div>
  );
}
