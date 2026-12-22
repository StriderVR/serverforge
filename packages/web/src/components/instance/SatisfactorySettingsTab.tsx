import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  KeyRound,
  RefreshCw,
  RotateCw,
  Save,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Unlink,
} from 'lucide-react';
import type {
  SatisfactoryAdvancedGameSettings,
  SatisfactoryApiStatusResponse,
  SatisfactoryBranch,
  SatisfactoryServerOptions,
  SatisfactorySettingsResponse,
} from '@serverforge/shared';
import { api } from '../../api';
import type { ConfirmDialogOptions } from '../ConfirmModal';
import { ToggleSwitch } from '../ToggleSwitch';
import type { PushToastFn } from '../ToastStack';

interface SatisfactorySettingsTabProps {
  instanceId: string;
  isRunning: boolean;
  onChanged?: () => void;
  onConfirm?: (opts: ConfirmDialogOptions) => Promise<boolean>;
  onToast?: PushToastFn;
}

const NETWORK_QUALITY_LABELS: Record<number, string> = {
  0: 'Low (25 KB/s)',
  1: 'Medium (50 KB/s)',
  2: 'High (100 KB/s)',
  3: 'Ultra (200 KB/s — Recommended)',
};

export function SatisfactorySettingsTab({
  instanceId,
  isRunning,
  onChanged,
  onConfirm,
  onToast,
}: SatisfactorySettingsTabProps) {
  const [status, setStatus] = useState<SatisfactoryApiStatusResponse | null>(null);
  const [settingsData, setSettingsData] = useState<SatisfactorySettingsResponse | null>(null);
  const [optionsDraft, setOptionsDraft] = useState<SatisfactoryServerOptions | null>(null);
  const [agsDraft, setAgsDraft] = useState<SatisfactoryAdvancedGameSettings | null>(null);
  const [agsEnabled, setAgsEnabled] = useState(false);
  const [joinPasswordInput, setJoinPasswordInput] = useState('');
  const [clearJoinPassword, setClearJoinPassword] = useState(false);

  const [pairMode, setPairMode] = useState<'password' | 'token'>('password');
  const [pairPassword, setPairPassword] = useState('');
  const [pairToken, setPairToken] = useState('');
  const [pairing, setPairing] = useState(false);

  const [switchingBranch, setSwitchingBranch] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [st, cfg] = await Promise.all([
        api.getSatisfactoryStatus(instanceId),
        api.getSatisfactorySettings(instanceId),
      ]);
      setStatus(st);
      setSettingsData(cfg);
      setOptionsDraft(cfg.serverOptions);
      setAgsDraft(cfg.advancedGameSettings);
      setAgsEnabled(cfg.agsCreativeEnabled);
      setJoinPasswordInput('');
      setClearJoinPassword(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Satisfactory status & settings');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [instanceId, isRunning]);

  const handlePair = async (trustNewCertificate = true) => {
    setPairing(true);
    setError(null);
    try {
      const res = await api.pairSatisfactoryApi(instanceId, {
        mode: pairMode,
        password: pairMode === 'password' ? pairPassword : undefined,
        token: pairMode === 'token' ? pairToken : undefined,
        trustNewCertificate,
      });
      setStatus(res);
      setPairPassword('');
      setPairToken('');
      onChanged?.();
      onToast?.('success', 'Paired Satisfactory 1.1+ HTTPS API and pinned server TLS certificate.');
      await loadAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to pair Satisfactory API';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setPairing(false);
    }
  };

  const handleUnpair = async () => {
    const ok = onConfirm
      ? await onConfirm({
          title: 'Unpair Satisfactory HTTPS API?',
          message:
            'This clears the encrypted API token and pinned certificate fingerprint. Live telemetry and graceful API saves will be disabled until you pair again.',
          confirmLabel: 'Unpair API',
          tone: 'danger',
        })
      : true;
    if (!ok) return;

    setPairing(true);
    setError(null);
    try {
      await api.unpairSatisfactoryApi(instanceId);
      onChanged?.();
      onToast?.('success', 'Unpaired Satisfactory HTTPS API.');
      await loadAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to unpair Satisfactory API';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setPairing(false);
    }
  };

  const handleSaveSettings = async (restartAfterSave: boolean) => {
    if (!optionsDraft || !agsDraft) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.saveSatisfactorySettings(instanceId, {
        serverOptions: {
          ...optionsDraft,
          joinPassword: joinPasswordInput.trim() || undefined,
          clearJoinPassword,
        },
        advancedGameSettings: agsDraft,
        enableAdvancedGameSettings: agsEnabled,
        restartAfterSave,
      });
      setSettingsData(res);
      setOptionsDraft(res.serverOptions);
      setAgsDraft(res.advancedGameSettings);
      setAgsEnabled(res.agsCreativeEnabled);
      setJoinPasswordInput('');
      setClearJoinPassword(false);
      onChanged?.();
      onToast?.(
        'success',
        res.restarted
          ? 'Satisfactory settings saved and server restarted.'
          : res.source === 'hybrid'
            ? 'Satisfactory settings applied live via HTTPS API and saved to INI.'
            : 'Satisfactory settings saved to INI files.'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save Satisfactory settings';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const handleSwitchBranch = async (targetBranch: SatisfactoryBranch) => {
    if (!status || status.branch === targetBranch) return;
    const isDowngrade = status.branch === 'experimental' && targetBranch === 'public';

    const confirmed = onConfirm
      ? await onConfirm({
          title: isDowngrade ? 'Downgrade from Experimental to Stable?' : 'Switch Satisfactory to Experimental Branch?',
          message: isDowngrade
            ? 'WARNING: Saves played on the Experimental branch are often incompatible with Stable (public) until Stable catches up. ServerForge will automatically create a full pre-switch world backup before running SteamCMD.'
            : 'ServerForge will create a mandatory pre-switch world backup, then run SteamCMD with "-beta experimental" to install the Experimental dedicated server build.',
          confirmLabel: isDowngrade ? 'Backup & Downgrade to Stable' : 'Backup & Switch to Experimental',
          tone: isDowngrade ? 'danger' : 'primary',
        })
      : true;
    if (!confirmed) return;

    setSwitchingBranch(true);
    setError(null);
    try {
      const res = await api.switchSatisfactoryBranch(instanceId, {
        branch: targetBranch,
        confirmDowngrade: isDowngrade,
        restartIfRunning: true,
      });
      onChanged?.();
      onToast?.('success', res.summary);
      await loadAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to switch Satisfactory Steam branch';
      setError(msg);
      onToast?.('error', msg);
    } finally {
      setSwitchingBranch(false);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <div className="alert alert-danger">{error}</div>}

      {/* 1. HTTPS Dedicated Server API Pairing & Live Telemetry (#114) */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <KeyRound size={16} /> Satisfactory 1.1+ HTTPS API Pairing
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Connect directly to port <span className="mono">{status?.apiPort ?? 7777}</span> (HTTPS) for live session
              &amp; tick-rate telemetry, graceful SaveGame + Shutdown, and live save/settings controls. Tokens are
              encrypted in <code>SecretVault</code> with TOFU TLS certificate pinning.
            </p>
          </div>
          <div className="btn-row">
            <button type="button" className="btn btn-sm" onClick={() => void loadAll()} disabled={loading}>
              <RefreshCw size={14} /> Refresh
            </button>
            {status?.paired && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void handleUnpair()}
                disabled={pairing}
              >
                <Unlink size={14} /> Unpair
              </button>
            )}
          </div>
        </div>

        {status?.certMismatch && (
          <div className="alert alert-danger" style={{ marginBottom: 14 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div>
                <strong>TLS Certificate Fingerprint Changed:</strong> Expected{' '}
                <span className="mono">{status.certMismatch.expected.slice(0, 23)}...</span>, received{' '}
                <span className="mono">{status.certMismatch.received.slice(0, 23)}...</span>. Re-pair below with
                &ldquo;Trust New Certificate&rdquo; if you reinstalled or regenerated the server cert.
              </div>
            </div>
          </div>
        )}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            marginBottom: 14,
            padding: '10px 12px',
            borderRadius: 8,
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          {status?.paired ? (
            <span className="badge badge-running">
              <ShieldCheck size={12} /> Paired ({status.tokenPreview || 'Encrypted'})
            </span>
          ) : (
            <span className="badge badge-stopped">
              <ShieldOff size={12} /> Not Paired
            </span>
          )}
          {status?.certFingerprint && (
            <span className="muted mono" style={{ fontSize: 11.5 }} title={status.certFingerprint}>
              TLS SHA-256: {status.certFingerprint.slice(0, 23)}…
            </span>
          )}
          {status?.liveState && (
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginLeft: 'auto', fontSize: 12.5 }}>
              <span>
                Session: <strong>{status.liveState.activeSessionName || 'No session loaded'}</strong>
              </span>
              <span>
                Players:{' '}
                <strong className="tabular">
                  {status.liveState.numConnectedPlayers} / {status.liveState.playerLimit}
                </strong>
              </span>
              <span>
                Tick Rate: <strong className="tabular">{status.liveState.averageTickRate.toFixed(1)} TPS</strong>
              </span>
              {status.liveState.gamePhase && (
                <span>
                  Phase: <strong>{status.liveState.gamePhase}</strong>
                </span>
              )}
              {status.liveState.isGamePaused && <span className="badge badge-stopping">Paused</span>}
            </div>
          )}
        </div>

        {status?.error && !status.certMismatch && (
          <div className="alert alert-info" style={{ marginBottom: 14, fontSize: 12.5 }}>
            {status.error}
          </div>
        )}

        <div className="form-grid" style={{ alignItems: 'end' }}>
          <div className="field">
            <label htmlFor="sat-pair-mode">Pairing Method</label>
            <select
              id="sat-pair-mode"
              className="input"
              value={pairMode}
              onChange={(e) => setPairMode(e.target.value as 'password' | 'token')}
            >
              <option value="password">Admin Password Login (PasswordLogin)</option>
              <option value="token">Paste Existing API Token</option>
            </select>
          </div>
          {pairMode === 'password' ? (
            <div className="field">
              <label htmlFor="sat-pair-pass">Server Administrator Password</label>
              <input
                id="sat-pair-pass"
                type="password"
                className="input"
                placeholder="Set in Satisfactory Server Manager"
                value={pairPassword}
                onChange={(e) => setPairPassword(e.target.value)}
              />
            </div>
          ) : (
            <div className="field">
              <label htmlFor="sat-pair-token">Satisfactory API Bearer Token</label>
              <input
                id="sat-pair-token"
                type="password"
                className="input mono"
                placeholder="Paste token from Server Manager -> Generate Token"
                value={pairToken}
                onChange={(e) => setPairToken(e.target.value)}
              />
            </div>
          )}
          <div className="field">
            <button
              type="button"
              className="btn btn-primary"
              disabled={pairing || (pairMode === 'password' ? !pairPassword.trim() : !pairToken.trim())}
              onClick={() => void handlePair(true)}
            >
              <CheckCircle2 size={14} />{' '}
              {pairing
                ? 'Pairing...'
                : status?.certMismatch
                  ? 'Re-pair & Re-trust Certificate'
                  : status?.paired
                    ? 'Re-pair API'
                    : 'Pair & Pin Certificate'}
            </button>
          </div>
        </div>
      </div>

      {/* 2. Steam Branch Switcher: Stable (public) vs Experimental (#117) */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 12 }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <GitBranch size={16} /> Steam Release Branch
            </h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              Switch between Satisfactory <strong>Stable (public)</strong> and{' '}
              <strong>Experimental (-beta experimental)</strong>. A full world backup is always created automatically
              before SteamCMD updates files.
            </p>
          </div>
          <span className={`badge ${status?.branch === 'experimental' ? 'badge-starting' : 'badge-running'}`}>
            Active: {status?.branch === 'experimental' ? 'Experimental' : 'Stable (public)'}
          </span>
        </div>

        <div className="btn-row" style={{ gap: 10 }}>
          <button
            type="button"
            className={`btn ${status?.branch !== 'experimental' ? 'btn-primary' : ''}`}
            disabled={switchingBranch || status?.branch !== 'experimental'}
            onClick={() => void handleSwitchBranch('public')}
          >
            Stable (public)
          </button>
          <button
            type="button"
            className={`btn ${status?.branch === 'experimental' ? 'btn-primary' : ''}`}
            disabled={switchingBranch || status?.branch === 'experimental'}
            onClick={() => void handleSwitchBranch('experimental')}
          >
            Experimental (-beta experimental)
          </button>
          {switchingBranch && (
            <span className="muted" style={{ fontSize: 12.5 }}>
              Backing up world &amp; switching branch via SteamCMD...
            </span>
          )}
        </div>

        {status?.branch === 'experimental' && (
          <div
            className="alert alert-info"
            style={{ marginTop: 12, fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 8 }}
          >
            <AlertTriangle size={14} />
            <span>
              Downgrading from Experimental back to Stable requires confirmation and triggers an automatic safety backup
              because Experimental saves may not load on older Stable builds.
            </span>
          </div>
        )}
      </div>

      {/* 3. Visual Server Settings & Advanced Game Settings (AGS) (#116) */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: 14 }}>
          <div>
            <h3 style={{ margin: 0 }}>Server Settings &amp; Advanced Game Settings (AGS)</h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
              {settingsData?.source === 'hybrid'
                ? 'Connected live via Satisfactory HTTPS API — edits apply immediately and persist to INI files.'
                : 'Editing local Unreal INI config files (GameUserSettings.ini / Game.ini / Engine.ini). Pair while running for live hot-apply.'}
            </p>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={loading || saving || !optionsDraft}
              onClick={() => void handleSaveSettings(false)}
            >
              <Save size={14} /> {saving ? 'Saving...' : 'Save Settings'}
            </button>
            {isRunning && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={loading || saving || !optionsDraft}
                onClick={() => void handleSaveSettings(true)}
              >
                <RotateCw size={14} /> Save &amp; Restart
              </button>
            )}
          </div>
        </div>

        {settingsData?.apiWarning && (
          <div className="alert alert-info" style={{ marginBottom: 14, fontSize: 12.5 }}>
            {settingsData.apiWarning}
          </div>
        )}

        {loading && !optionsDraft ? (
          <p className="muted">Loading Satisfactory settings...</p>
        ) : optionsDraft && agsDraft ? (
          <div style={{ display: 'grid', gap: 18 }}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="sat-server-name">Server Name</label>
                <input
                  id="sat-server-name"
                  className="input"
                  value={optionsDraft.serverName}
                  onChange={(e) => setOptionsDraft({ ...optionsDraft, serverName: e.target.value })}
                />
              </div>

              <div className="field">
                <label htmlFor="sat-max-players">Max Players (1–32)</label>
                <input
                  id="sat-max-players"
                  type="number"
                  className="input tabular"
                  min={1}
                  max={32}
                  value={optionsDraft.maxPlayers}
                  onChange={(e) =>
                    setOptionsDraft({
                      ...optionsDraft,
                      maxPlayers: Math.max(1, Math.min(32, Number(e.target.value) || 4)),
                    })
                  }
                />
              </div>

              <div className="field">
                <label htmlFor="sat-autosave-interval">Autosave Interval (seconds, 0 = off)</label>
                <input
                  id="sat-autosave-interval"
                  type="number"
                  className="input tabular"
                  min={0}
                  max={86400}
                  step={30}
                  value={optionsDraft.autosaveIntervalSeconds}
                  onChange={(e) =>
                    setOptionsDraft({
                      ...optionsDraft,
                      autosaveIntervalSeconds: Math.max(0, Number(e.target.value) || 0),
                    })
                  }
                />
              </div>

              <div className="field">
                <label htmlFor="sat-autosave-count">Rolling Autosave Slots</label>
                <input
                  id="sat-autosave-count"
                  type="number"
                  className="input tabular"
                  min={1}
                  max={20}
                  value={optionsDraft.autosaveCount}
                  onChange={(e) =>
                    setOptionsDraft({
                      ...optionsDraft,
                      autosaveCount: Math.max(1, Math.min(20, Number(e.target.value) || 5)),
                    })
                  }
                />
              </div>

              <div className="field">
                <label htmlFor="sat-net-quality">Network Quality</label>
                <select
                  id="sat-net-quality"
                  className="input"
                  value={optionsDraft.networkQuality}
                  onChange={(e) => setOptionsDraft({ ...optionsDraft, networkQuality: Number(e.target.value) })}
                >
                  {Object.entries(NETWORK_QUALITY_LABELS).map(([val, label]) => (
                    <option key={val} value={val}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label htmlFor="sat-join-pass">
                  Join Password {settingsData?.hasJoinPassword ? '(Configured)' : '(Optional)'}
                </label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    id="sat-join-pass"
                    type="password"
                    className="input"
                    placeholder={
                      settingsData?.hasJoinPassword ? 'Leave blank to keep existing' : 'Optional player password'
                    }
                    value={joinPasswordInput}
                    disabled={clearJoinPassword}
                    onChange={(e) => setJoinPasswordInput(e.target.value)}
                  />
                  {settingsData?.hasJoinPassword && (
                    <button
                      type="button"
                      className={`btn btn-sm ${clearJoinPassword ? 'btn-danger' : ''}`}
                      onClick={() => {
                        setClearJoinPassword((v) => !v);
                        setJoinPasswordInput('');
                      }}
                    >
                      {clearJoinPassword ? 'Will Clear' : 'Clear'}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div style={{ display: 'grid', gap: 10 }}>
              <ToggleSwitch
                checked={optionsDraft.autoPause}
                onChange={(v) => setOptionsDraft({ ...optionsDraft, autoPause: v })}
                label="Auto-Pause Simulation When Empty"
                description="Freezes factory power & production ticks when 0 pioneers are connected."
              />
              <ToggleSwitch
                checked={optionsDraft.autosaveOnDisconnect}
                onChange={(v) => setOptionsDraft({ ...optionsDraft, autosaveOnDisconnect: v })}
                label="Autosave on Last Player Disconnect"
                description="Automatically saves the world when the final player leaves."
              />
              <ToggleSwitch
                checked={!optionsDraft.disableSeasonalEvents}
                onChange={(v) => setOptionsDraft({ ...optionsDraft, disableSeasonalEvents: !v })}
                label="Seasonal Events (FICSMAS)"
                description="Enable Coffee Stain's seasonal FICSMAS and holiday events."
              />
            </div>

            {/* Advanced Game Settings (AGS) */}
            <div
              style={{
                borderTop: '1px solid var(--border-subtle)',
                paddingTop: 14,
                display: 'grid',
                gap: 12,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Sparkles size={15} />
                  <strong>Advanced Game Settings (AGS / Creative Rules)</strong>
                </div>
                <ToggleSwitch checked={agsEnabled} onChange={setAgsEnabled} label="Enable AGS Rules" />
              </div>

              {agsEnabled && (
                <div style={{ display: 'grid', gap: 12 }}>
                  <div className="alert alert-info" style={{ fontSize: 12 }}>
                    Enabling Advanced Game Settings flags the active save as a Creative/AGS world (disabling Steam/Epic
                    achievements on that save).
                  </div>
                  <div className="form-grid">
                    <div className="field">
                      <label htmlFor="sat-ags-keep">Keep Inventory on Death</label>
                      <select
                        id="sat-ags-keep"
                        className="input"
                        value={agsDraft.keepInventoryMode}
                        onChange={(e) =>
                          setAgsDraft({
                            ...agsDraft,
                            keepInventoryMode: e.target.value as SatisfactoryAdvancedGameSettings['keepInventoryMode'],
                          })
                        }
                      >
                        <option value="KeepNothing">Drop Everything</option>
                        <option value="KeepEquipment">Keep Equipment Only</option>
                        <option value="KeepEverything">Keep Everything</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="sat-ags-phase">Space Elevator Phase (0–6)</label>
                      <input
                        id="sat-ags-phase"
                        type="number"
                        className="input tabular"
                        min={0}
                        max={6}
                        value={agsDraft.setGamePhase}
                        onChange={(e) =>
                          setAgsDraft({
                            ...agsDraft,
                            setGamePhase: Math.max(0, Math.min(6, Number(e.target.value) || 0)),
                          })
                        }
                      />
                    </div>
                  </div>
                  <div className="form-grid">
                    <ToggleSwitch
                      checked={agsDraft.noPower}
                      onChange={(v) => setAgsDraft({ ...agsDraft, noPower: v })}
                      label="No Power Required"
                    />
                    <ToggleSwitch
                      checked={agsDraft.noCost}
                      onChange={(v) => setAgsDraft({ ...agsDraft, noCost: v })}
                      label="No Build Cost"
                    />
                    <ToggleSwitch
                      checked={agsDraft.noUnlockCost}
                      onChange={(v) => setAgsDraft({ ...agsDraft, noUnlockCost: v })}
                      label="No Unlock Cost"
                    />
                    <ToggleSwitch
                      checked={agsDraft.flightMode}
                      onChange={(v) => setAgsDraft({ ...agsDraft, flightMode: v })}
                      label="Flight Mode"
                    />
                    <ToggleSwitch
                      checked={agsDraft.godMode}
                      onChange={(v) => setAgsDraft({ ...agsDraft, godMode: v })}
                      label="God Mode (No Damage)"
                    />
                    <ToggleSwitch
                      checked={agsDraft.disableArachnidCreatures}
                      onChange={(v) => setAgsDraft({ ...agsDraft, disableArachnidCreatures: v })}
                      label="Disable Arachnid Creatures"
                    />
                    <ToggleSwitch
                      checked={agsDraft.giveAllTiers}
                      onChange={(v) => setAgsDraft({ ...agsDraft, giveAllTiers: v })}
                      label="Unlock All Milestone Tiers"
                    />
                    <ToggleSwitch
                      checked={agsDraft.unlockInstantAltRecipes}
                      onChange={(v) => setAgsDraft({ ...agsDraft, unlockInstantAltRecipes: v })}
                      label="Unlock All Alternate Recipes"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
