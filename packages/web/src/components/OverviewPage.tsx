import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpCircle,
  Check,
  Clock,
  Copy,
  Cpu,
  HardDrive,
  MemoryStick,
  Play,
  Plus,
  RotateCw,
  Search,
  Server,
  Square,
  Timer,
  Trash2,
} from 'lucide-react';
import {
  computeCpuUsageMetrics,
  CPU_PRIORITY_LABELS,
  formatCpuLimitSummary,
  type DockerReadinessStatus,
  type GameTemplate,
  type HostMetrics,
  type InstanceUpdateCheckResult,
  type RuntimeKind,
} from '@serverforge/shared';
import { api, formatHostSourceLabel, formatIdleLeaseBadge, type InstanceWithJoin } from '../api';
import { copyTextToClipboard } from '../utils/clipboard';
import type { ConfirmDialogOptions } from './ConfirmModal';
import { CpuBudgetBar } from './CpuBudgetBar';
import { DockerSetupCard } from './DockerSetupCard';
import { GameArtwork, useShowBoxArt } from './GameArtwork';
import type { PushToastFn } from './ToastStack';

interface OverviewPageProps {
  metrics: HostMetrics | null;
  instances: InstanceWithJoin[];
  catalog: GameTemplate[];
  onRefresh: () => void;
  onSelectInstance: (id: string) => void;
  onGoToDeploy: () => void;
  onStartReconnecting?: (label: string, expectedVersion?: string) => void;
  onConfirm?: (opts: ConfirmDialogOptions) => Promise<boolean>;
  onToast?: PushToastFn;
}

type FleetStatusFilter = 'all' | 'running' | 'stopped' | 'error';

export function OverviewPage({
  metrics,
  instances,
  catalog,
  onRefresh,
  onSelectInstance,
  onGoToDeploy,
  onStartReconnecting,
  onConfirm,
  onToast,
}: OverviewPageProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fleetSearch, setFleetSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<FleetStatusFilter>('all');
  const [showBoxArt] = useShowBoxArt();
  const [defaultRuntimeSetting, setDefaultRuntimeSetting] = useState<RuntimeKind>('docker');
  const [dockerStatus, setDockerStatus] = useState<DockerReadinessStatus | null>(null);
  const [dockerLoading, setDockerLoading] = useState(false);
  const [dockerRebootBusy, setDockerRebootBusy] = useState(false);

  const loadDockerStatus = useCallback(async () => {
    if (metrics?.runtimesAvailable?.mock) return;
    setDockerLoading(true);
    try {
      const [status, settings] = await Promise.all([
        api.getDockerStatus(),
        api.getSettings().catch(() => null),
      ]);
      setDockerStatus(status);
      if (settings?.defaultRuntime === 'native' || settings?.defaultRuntime === 'docker') {
        setDefaultRuntimeSetting(settings.defaultRuntime);
      }
    } catch {
      // non-fatal
    } finally {
      setDockerLoading(false);
    }
  }, [metrics?.runtimesAvailable?.mock]);

  useEffect(() => {
    if (metrics?.runtimesAvailable?.mock) return;
    void loadDockerStatus();
  }, [loadDockerStatus, metrics?.runtimesAvailable?.docker, metrics?.runtimesAvailable?.mock]);

  useEffect(() => {
    if (!armedDeleteId) return;
    const timer = setTimeout(() => {
      setArmedDeleteId((prev) => (prev === armedDeleteId ? null : prev));
    }, 4000);
    return () => clearTimeout(timer);
  }, [armedDeleteId]);
  const [updateChecksByInstance, setUpdateChecksByInstance] = useState<
    Record<string, InstanceUpdateCheckResult>
  >({});

  const checkableKey = instances
    .filter(
      (i) =>
        i.gameId === 'minecraft-curseforge' ||
        i.gameId === 'minecraft-modrinth' ||
        i.gameId === 'minecraft'
    )
    .map((i) => `${i.id}:${String(i.config.CF_FILE_ID ?? i.config.MR_VERSION_ID ?? i.config.MC_VERSION ?? '')}`)
    .join('|');

  useEffect(() => {
    let cancelled = false;
    const targets = instances.filter(
      (i) =>
        i.gameId === 'minecraft-curseforge' ||
        i.gameId === 'minecraft-modrinth' ||
        i.gameId === 'minecraft'
    );
    if (targets.length === 0) return;
    void Promise.all(
      targets.map(async (inst) => {
        try {
          const res = await api.checkInstanceUpdate(inst.id);
          if (!cancelled) {
            setUpdateChecksByInstance((prev) => ({ ...prev, [inst.id]: res }));
          }
        } catch {
          // non-fatal
        }
      })
    );
    return () => {
      cancelled = true;
    };
  }, [checkableKey]);

  const templateMap = new Map(catalog.map((t) => [t.id, t]));

  const filteredInstances = useMemo(() => {
    const q = fleetSearch.trim().toLowerCase();
    return instances.filter((inst) => {
      if (statusFilter === 'running' && inst.status !== 'running' && inst.status !== 'starting' && inst.status !== 'installing') {
        return false;
      }
      if (statusFilter === 'stopped' && inst.status !== 'stopped' && inst.status !== 'stopping') {
        return false;
      }
      if (statusFilter === 'error' && inst.status !== 'error') {
        return false;
      }
      if (q) {
        const tplName = templateMap.get(inst.gameId)?.name ?? inst.gameId;
        const hay = `${inst.name} ${inst.slug} ${tplName} ${inst.runtime}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [instances, fleetSearch, statusFilter, catalog]);

  const statusCounts = useMemo(
    () => ({
      all: instances.length,
      running: instances.filter((i) => i.status === 'running' || i.status === 'starting' || i.status === 'installing').length,
      stopped: instances.filter((i) => i.status === 'stopped' || i.status === 'stopping').length,
      error: instances.filter((i) => i.status === 'error').length,
    }),
    [instances]
  );

  const runAction = async (id: string, fn: () => Promise<unknown>) => {
    setError(null);
    setBusyId(id);
    try {
      await fn();
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusyId(null);
    }
  };

  const copyAddress = async (id: string, address: string) => {
    const ok = await copyTextToClipboard(address);
    if (ok) {
      setCopiedId(id);
      onToast?.('success', `Copied join address: ${address}`);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    }
  };

  const handleDeleteClick = async (e: React.MouseEvent, inst: InstanceWithJoin) => {
    e.stopPropagation();
    const canDelete = inst.status === 'stopped' || inst.status === 'error';
    if (!canDelete || busyId === inst.id) return;

    if (armedDeleteId !== inst.id) {
      setArmedDeleteId(inst.id);
      return;
    }

    setArmedDeleteId(null);
    const message = inst.externalDir
      ? `Unlink "${inst.name}" from ServerForge?\n\nYour original server files in ${inst.externalDir} will NOT be deleted.`
      : `Permanently delete "${inst.name}" and its ServerForge-managed server files from disk?`;

    const confirmed = onConfirm
      ? await onConfirm({
          title: inst.externalDir ? 'Unlink Server?' : 'Delete Server Permanently?',
          message,
          confirmLabel: inst.externalDir ? 'Unlink Server' : 'Delete Server',
          tone: 'danger',
        })
      : window.confirm(message);
    if (!confirmed) return;

    await runAction(inst.id, async () => {
      await api.deleteInstance(inst.id);
      onToast?.('info', inst.externalDir ? `Unlinked "${inst.name}".` : `Deleted "${inst.name}".`);
    });
  };

  const ramPct =
    metrics && metrics.memoryTotalGb > 0
      ? Math.min(100, Math.round((metrics.memoryUsedGb / metrics.memoryTotalGb) * 100))
      : 0;
  const diskPct =
    metrics && metrics.diskTotalGb > 0
      ? Math.min(100, Math.round((metrics.diskUsedGb / metrics.diskTotalGb) * 100))
      : 0;

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Server Fleet</h1>
          <p className="page-subtitle">
            {metrics
              ? `${metrics.hostname} • ${metrics.osDistro} • ${metrics.runtimesAvailable.mock ? 'Mock Preview Mode' : [metrics.runtimesAvailable.docker && 'Docker', metrics.runtimesAvailable.native && 'Native'].filter(Boolean).join(' + ')}`
              : 'Loading host telemetry...'}
          </p>
        </div>
        <button id="deploy-new-btn" className="btn btn-primary" onClick={onGoToDeploy}>
          <Plus size={16} />
          Deploy Game Server
        </button>
      </header>

      {error && <div className="alert alert-error">{error}</div>}

      {!metrics?.runtimesAvailable?.mock &&
        (defaultRuntimeSetting === 'docker' || instances.some((i) => i.runtime === 'docker')) && (
        <DockerSetupCard
          mode="overview"
          status={dockerStatus}
          loading={dockerLoading}
          busy={dockerRebootBusy}
          onRefresh={loadDockerStatus}
          onReady={() => {
            onRefresh();
          }}
          onRebootAndResume={async () => {
            setDockerRebootBusy(true);
            try {
              await api.triggerPcReboot(true, 'Activating Docker & WSL2 on server PC');
              onStartReconnecting?.(
                'Restarting server PC to activate Docker & WSL2 — ServerForge will reconnect automatically...'
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'Failed to restart server PC';
              setError(msg);
              onToast?.('error', msg);
              setDockerRebootBusy(false);
            }
          }}
          onToast={onToast}
        />
      )}

      {/* Host Telemetry Strip */}
      <section className="metrics-strip" aria-label="Host machine telemetry">
        <div className="metric-card">
          <div className="metric-label">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              Host CPU
              {metrics?.cpuOvercommitted && (
                <span className="badge badge-starting" style={{ fontSize: 10.5, padding: '1px 6px' }}>
                  Overcommitted
                </span>
              )}
            </span>
            <Cpu size={14} />
          </div>
          <div className="metric-value tabular">{metrics ? `${metrics.cpuLoadPercent}%` : '--'}</div>
          <div className="progress-track">
            <div
              className={`progress-fill ${(metrics?.cpuLoadPercent ?? 0) > 85 ? 'danger' : 'good'}`}
              style={{ width: `${Math.min(100, metrics?.cpuLoadPercent ?? 0)}%` }}
            />
          </div>
          <div className="metric-meta">
            {metrics
              ? `${metrics.cpuCores} logical cores${
                  metrics.dockerCpuCores && metrics.dockerCpuCores < metrics.cpuCores
                    ? ` • Docker: ${metrics.dockerCpuCores} vCPUs`
                    : ''
                }`
              : 'Measuring...'}
          </div>
          {metrics && (
            <div style={{ marginTop: 2 }}>
              <CpuBudgetBar
                compact
                instances={instances}
                effectiveCores={
                  metrics.dockerCpuCores && metrics.dockerCpuCores > 0
                    ? Math.min(metrics.cpuCores, metrics.dockerCpuCores)
                    : metrics.cpuCores
                }
                osReserveCores={metrics.cpuReservedForOsCores ?? 1}
              />
            </div>
          )}
        </div>

        <div className="metric-card">
          <div className="metric-label">
            <span>System RAM</span>
            <MemoryStick size={14} />
          </div>
          <div className="metric-value tabular">
            {metrics ? `${metrics.memoryUsedGb} / ${metrics.memoryTotalGb} GB` : '--'}
          </div>
          <div className="progress-track">
            <div
              className={`progress-fill ${ramPct > 85 ? 'danger' : ramPct > 70 ? 'warn' : 'good'}`}
              style={{ width: `${ramPct}%` }}
            />
          </div>
          <div className="metric-meta">
            {metrics
              ? `${metrics.memoryFreeGb} GB free (${metrics.memoryReservedForOsGb} GB OS reserve)`
              : 'Measuring...'}
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-label">
            <span>Storage</span>
            <HardDrive size={14} />
          </div>
          <div className="metric-value tabular">
            {metrics ? `${metrics.diskFreeGb} GB free` : '--'}
          </div>
          <div className="progress-track">
            <div className={`progress-fill ${diskPct > 85 ? 'warn' : 'good'}`} style={{ width: `${diskPct}%` }} />
          </div>
          <div className="metric-meta">
            {metrics ? `${metrics.diskUsedGb} / ${metrics.diskTotalGb} GB used` : 'Measuring...'}
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-label">
            <span>Active Capacity</span>
            <Server size={14} />
          </div>
          {(() => {
            const smartMax = metrics?.smartMaxConcurrentServers ?? metrics?.maxConcurrentServers ?? 0;
            const hardCap = metrics?.maxConcurrentServers ?? 0;
            const running = metrics?.runningServers ?? 0;
            const capPct = metrics ? Math.min(100, (running / Math.max(1, smartMax)) * 100) : 0;
            const barTone =
              metrics?.capacityBottleneck === 'ram' || metrics?.capacityBottleneck === 'limit'
                ? 'danger'
                : capPct >= 80
                  ? 'warn'
                  : 'good';
            const committedGb = metrics?.committedRamGb ?? 0;
            const budgetGb = metrics?.usableRamBudgetGb ?? 0;
            const capHint = !metrics
              ? null
              : metrics.capacityBottleneck === 'ram'
                ? `${committedGb.toFixed(1)} / ${budgetGb.toFixed(1)} GB RAM allocated • At RAM capacity`
                : metrics.capacityBottleneck === 'limit'
                  ? `Max limit reached (${hardCap}) • ${committedGb.toFixed(1)} GB RAM allocated`
                  : smartMax < hardCap
                    ? `${committedGb.toFixed(1)} / ${budgetGb.toFixed(1)} GB RAM allocated • RAM-limited (cap ${hardCap})`
                    : `${committedGb.toFixed(1)} / ${budgetGb.toFixed(1)} GB RAM allocated`;
            return (
              <>
                <div className="metric-value tabular">
                  {metrics ? `${running} / ${smartMax}` : '--'}
                </div>
                <div className="progress-track">
                  <div className={`progress-fill ${barTone}`} style={{ width: `${capPct}%` }} />
                </div>
                <div className="metric-meta">
                  {capHint ? <div>{capHint}</div> : null}
                  <div>
                    {metrics?.discordConnected
                      ? `Discord Bot: ${metrics.discordBotTag}`
                      : 'Discord Bot: Offline (Web-only)'}
                  </div>
                </div>
              </>
            );
          })()}
        </div>
      </section>

      {/* Fleet Search & Status Filter (shown when 2+ servers exist) */}
      {instances.length >= 2 && (
        <div className="fleet-filter-bar">
          <div className="terminal-toolbar-group">
            {(['all', 'running', 'stopped', 'error'] as FleetStatusFilter[]).map((key) => {
              if (key === 'error' && statusCounts.error === 0 && statusFilter !== 'error') return null;
              const label =
                key === 'all'
                  ? `All (${statusCounts.all})`
                  : key === 'running'
                    ? `Running (${statusCounts.running})`
                    : key === 'stopped'
                      ? `Stopped (${statusCounts.stopped})`
                      : `Error (${statusCounts.error})`;
              return (
                <button
                  key={key}
                  type="button"
                  className={`terminal-filter-btn ${statusFilter === key ? 'active' : ''} ${key === 'error' && statusCounts.error > 0 ? 'has-errors' : ''}`}
                  onClick={() => setStatusFilter(key)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <div className="terminal-search">
            <Search size={13} />
            <input
              type="text"
              aria-label="Search servers"
              placeholder="Search servers or games..."
              value={fleetSearch}
              onChange={(e) => setFleetSearch(e.target.value)}
            />
          </div>
        </div>
      )}

      {/* Instances List */}
      {instances.length === 0 ? (
        <div className="panel empty-state">
          <Server size={32} style={{ color: 'var(--text-muted)' }} />
          <h3>No game servers deployed yet</h3>
          <p style={{ maxWidth: 420, margin: '0 auto 18px', fontSize: 13.5 }}>
            Pick a game from your catalog (Minecraft, Satisfactory, Factorio, Palworld, or Ark: Survival Ascended)
            and launch it with a single click.
          </p>
          <button className="btn btn-primary" onClick={onGoToDeploy}>
            <Plus size={16} />
            Deploy Your First Server
          </button>
        </div>
      ) : filteredInstances.length === 0 ? (
        <div className="panel empty-state">
          <h3>No servers match your filter</h3>
          <p style={{ margin: '0 auto 14px', fontSize: 13.5 }}>
            Try clearing the search query or switching back to All servers.
          </p>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setFleetSearch('');
              setStatusFilter('all');
            }}
          >
            Reset Filters
          </button>
        </div>
      ) : (
        <section className="instance-grid" aria-label="Deployed game servers">
          {filteredInstances.map((inst) => {
            const tpl = templateMap.get(inst.gameId);
            const isBusy = busyId === inst.id;
            const isRunning = inst.status === 'running';
            const isStopped = inst.status === 'stopped' || inst.status === 'error';

            const isArmedDelete = armedDeleteId === inst.id;

            return (
              <article
                key={inst.id}
                className="instance-card instance-card-clickable"
                role="button"
                tabIndex={0}
                aria-label={`Manage ${inst.name}`}
                onClick={() => onSelectInstance(inst.id)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectInstance(inst.id);
                  }
                }}
              >
                <div className="instance-top">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    {showBoxArt && (
                      <GameArtwork
                        name={tpl?.name ?? inst.gameId}
                        accentColor={tpl?.accentColor}
                        boxArtUrl={tpl?.boxArtUrl}
                        steamStoreAppId={tpl?.steamStoreAppId}
                        size="sm"
                      />
                    )}
                    <div style={{ minWidth: 0 }}>
                      <h2 className="instance-title">{inst.name}</h2>
                      <div className="instance-sub">
                        {tpl?.name ?? inst.gameId} • <span className="mono">{inst.runtime}</span>
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
                    <span className={`badge badge-${inst.status}`}>
                      <span className="badge-dot" />
                      {inst.status.toUpperCase()}
                    </span>
                    {inst.flag && (
                      <span
                        className="badge badge-flagged"
                        title={`Flagged by ${inst.flag.flaggedBy}: ${inst.flag.reason}`}
                      >
                        🚩 FLAGGED
                      </span>
                    )}
                    {inst.activeLease && (
                      <span className="badge badge-lease tabular" title={`Booted by ${inst.activeLease.requestedBy}`}>
                        <Clock size={11} />
                        {formatIdleLeaseBadge(inst, tpl)}
                      </span>
                    )}
                    {updateChecksByInstance[inst.id]?.updateAvailable && (
                      <button
                        type="button"
                        className="badge"
                        style={{
                          cursor: 'pointer',
                          background: 'rgba(14, 165, 233, 0.16)',
                          borderColor: 'rgba(14, 165, 233, 0.45)',
                          color: '#38bdf8',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                        }}
                        title={updateChecksByInstance[inst.id].message}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectInstance(inst.id);
                        }}
                      >
                        <ArrowUpCircle size={11} />
                        {updateChecksByInstance[inst.id].kind === 'curseforge' ||
                        updateChecksByInstance[inst.id].kind === 'modrinth'
                          ? 'Pack Update'
                          : 'Update Ready'}
                      </button>
                    )}
                  </div>
                </div>

                {(() => {
                  const isRelayCode =
                    inst.connectionMode === 'invite_code' || inst.connectionMode === 'crossplay';
                  const hasCode = Boolean(inst.liveJoinCode?.trim());
                  const copyValue = isRelayCode
                    ? hasCode
                      ? inst.liveJoinCode!.trim()
                      : inst.joinAddress
                    : inst.joinAddress;
                  const displayValue = isRelayCode
                    ? hasCode
                      ? inst.liveJoinCode!.trim()
                      : inst.connectionMode === 'invite_code'
                        ? 'Invite Code (boot to generate)'
                        : 'Crossplay Code (pending)'
                    : inst.joinAddress;
                  const pillText = isRelayCode
                    ? inst.joinCodeLabel ?? (inst.connectionMode === 'crossplay' ? 'Crossplay' : 'Invite Code')
                    : inst.publicHostSource
                      ? formatHostSourceLabel(inst.publicHostSource)
                      : null;

                  return (
                    <button
                      type="button"
                      className="copy-address"
                      onClick={(e) => {
                        e.stopPropagation();
                        void copyAddress(inst.id, copyValue);
                      }}
                      title={
                        isRelayCode
                          ? hasCode
                            ? `Copy ${pillText}: ${copyValue}`
                            : 'Start server to reveal live join code'
                          : inst.localJoinAddress
                            ? `Copy public join address (LAN: ${inst.localJoinAddress})`
                            : 'Copy server join address'
                      }
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{displayValue}</span>
                        {pillText && (
                          <span
                            style={{
                              fontSize: 10,
                              padding: '1px 5px',
                              borderRadius: 4,
                              background: 'var(--bg-elevated)',
                              color: 'var(--text-muted)',
                              border: '1px solid var(--border-subtle)',
                              flexShrink: 0,
                            }}
                          >
                            {pillText}
                          </span>
                        )}
                      </span>
                      {copiedId === inst.id ? <Check size={13} color="var(--status-online)" /> : <Copy size={13} />}
                    </button>
                  );
                })()}

                {(() => {
                  const usedMb = isRunning ? (inst.stats?.memoryMb ?? 0) : 0;
                  const cacheMb = isRunning ? (inst.stats?.memoryCacheMb ?? 0) : 0;
                  const limitMb = Math.max(1, inst.memoryLimitMb);
                  const ramPct = isRunning && usedMb > 0 ? Math.min(100, Math.round((usedMb / limitMb) * 100)) : 0;
                  const cachePct =
                    isRunning && cacheMb > 0
                      ? Math.min(Math.max(0, 100 - ramPct), Math.round((cacheMb / limitMb) * 100))
                      : 0;
                  const ramColor =
                    ramPct >= 90 ? '#f87171' : ramPct >= 75 ? '#fbbf24' : 'var(--status-online)';
                  const ramTitle =
                    isRunning && usedMb > 0
                      ? `Active RAM: ${(usedMb / 1024).toFixed(2)} GB (${ramPct}%)${
                          cacheMb > 0 ? ` • Linux page cache: ${(cacheMb / 1024).toFixed(2)} GB (excluded)` : ''
                        }${ramPct >= 85 ? ' — consider increasing RAM Limit in Config' : ''}`
                      : 'Live RAM usage vs configured server memory limit';
                  return (
                    <div
                      className="instance-meta-row tabular"
                      style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}
                    >
                      <div>
                        <div className="meta-cell-label">Players</div>
                        <div className="meta-cell-val">
                          {isRunning
                            ? inst.stats?.playerCount !== null && inst.stats?.playerCount !== undefined
                              ? `${inst.stats.playerCount} / ${inst.stats.maxPlayers ?? '?'}`
                              : 'Online'
                            : '—'}
                        </div>
                      </div>
                      <div title={ramTitle}>
                        <div className="meta-cell-label">{isRunning ? 'RAM Usage' : 'RAM Limit'}</div>
                        <div className="meta-cell-val" style={{ color: ramPct >= 90 ? '#fca5a5' : undefined }}>
                          {isRunning && usedMb > 0
                            ? `${(usedMb / 1024).toFixed(1)} / ${(limitMb / 1024).toFixed(0)} GB`
                            : `${(limitMb / 1024).toFixed(1)} GB`}
                        </div>
                        {isRunning && usedMb > 0 && (
                          <div
                            style={{
                              marginTop: 4,
                              height: 4,
                              borderRadius: 999,
                              background: 'rgba(148, 163, 184, 0.2)',
                              overflow: 'hidden',
                              display: 'flex',
                            }}
                          >
                            <div
                              style={{
                                width: `${ramPct}%`,
                                height: '100%',
                                background: ramColor,
                                transition: 'width 0.3s ease',
                              }}
                            />
                            {cachePct > 0 && (
                              <div
                                style={{
                                  width: `${cachePct}%`,
                                  height: '100%',
                                  background: 'rgba(148, 163, 184, 0.35)',
                                  transition: 'width 0.3s ease',
                                }}
                              />
                            )}
                          </div>
                        )}
                      </div>
                      {(() => {
                        const effectiveCores =
                          metrics?.dockerCpuCores && metrics.dockerCpuCores > 0
                            ? Math.min(metrics.cpuCores, metrics.dockerCpuCores)
                            : Math.max(1, metrics?.cpuCores ?? 8);
                        const cpuInfo =
                          isRunning && inst.stats
                            ? computeCpuUsageMetrics({
                                cpuPercent: inst.stats.cpuPercent,
                                cpuLimitCores: inst.cpuLimitCores,
                                effectiveHostCores: effectiveCores,
                                runtime: inst.runtime,
                              })
                            : null;
                        const cpuBarColor =
                          cpuInfo?.tone === 'danger'
                            ? '#f87171'
                            : cpuInfo?.tone === 'warn'
                              ? '#fbbf24'
                              : 'var(--status-online)';
                        const priorityBadge =
                          inst.runtime === 'docker' && inst.cpuPriority && inst.cpuPriority !== 'normal'
                            ? CPU_PRIORITY_LABELS[inst.cpuPriority]
                            : null;
                        return (
                          <div title={cpuInfo ? cpuInfo.subtitle : 'Configured Docker CPU limit'}>
                            <div className="meta-cell-label">
                              {isRunning ? 'CPU Usage' : 'CPU Limit'}
                            </div>
                            <div
                              className="meta-cell-val"
                              style={{
                                color: cpuInfo?.tone === 'danger' ? '#fca5a5' : undefined,
                                display: 'flex',
                                alignItems: 'center',
                                gap: 5,
                                flexWrap: 'wrap',
                              }}
                            >
                              <span>
                                {isRunning && cpuInfo
                                  ? cpuInfo.headline
                                  : inst.runtime === 'docker'
                                    ? formatCpuLimitSummary(inst.cpuLimitCores, inst.cpuPriority)
                                    : 'Native'}
                              </span>
                              {isRunning && priorityBadge && (
                                <span
                                  style={{
                                    fontSize: 10.5,
                                    padding: '0 5px',
                                    borderRadius: 999,
                                    background: 'var(--bg-elevated)',
                                    border: '1px solid var(--border-subtle)',
                                    color: 'var(--text-secondary)',
                                  }}
                                >
                                  {priorityBadge}
                                </span>
                              )}
                            </div>
                            {isRunning && cpuInfo && (
                              <div
                                style={{
                                  marginTop: 4,
                                  height: 4,
                                  borderRadius: 999,
                                  background: 'rgba(148, 163, 184, 0.2)',
                                  overflow: 'hidden',
                                }}
                              >
                                <div
                                  style={{
                                    width: `${cpuInfo.barPercent}%`,
                                    height: '100%',
                                    background: cpuBarColor,
                                    borderRadius: 999,
                                    transition: 'width 0.3s ease',
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })()}
                      <div>
                        <div className="meta-cell-label">Discord</div>
                        <div className="meta-cell-val">{inst.discordEnabled ? 'Enabled' : 'Admin Only'}</div>
                      </div>
                    </div>
                  );
                })()}

                {isRunning && inst.stats?.satisfactory && (
                  <div
                    style={{
                      display: 'flex',
                      gap: 10,
                      flexWrap: 'wrap',
                      fontSize: 11.5,
                      color: 'var(--text-secondary)',
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    {inst.stats.satisfactory.sessionName && (
                      <span>
                        Session: <strong style={{ color: 'var(--text-primary)' }}>{inst.stats.satisfactory.sessionName}</strong>
                      </span>
                    )}
                    {inst.stats.satisfactory.tickRate !== null && (
                      <span className="tabular">
                        Tick: <strong style={{ color: 'var(--text-primary)' }}>{inst.stats.satisfactory.tickRate.toFixed(1)} TPS</strong>
                      </span>
                    )}
                    {inst.stats.satisfactory.gamePhase && (
                      <span>
                        Phase: <strong style={{ color: 'var(--text-primary)' }}>{inst.stats.satisfactory.gamePhase}</strong>
                      </span>
                    )}
                    {inst.stats.satisfactory.isGamePaused && <span className="badge badge-stopping">Paused</span>}
                  </div>
                )}

                {inst.lastError && (
                  <div style={{ fontSize: 12, color: 'hsl(0, 82%, 72%)' }}>Error: {inst.lastError}</div>
                )}

                <div className="btn-row" onClick={(e) => e.stopPropagation()}>
                  {isStopped ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-success btn-sm"
                        disabled={isBusy}
                        onClick={() => runAction(inst.id, () => api.startInstance(inst.id, { temporary: false }))}
                      >
                        <Play size={13} />
                        {isBusy ? 'Starting...' : 'Start'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={isBusy}
                        title="Stays online while players are connected; saves & stops automatically once empty"
                        onClick={() =>
                          runAction(inst.id, () => api.startInstance(inst.id, { temporary: true }))
                        }
                      >
                        <Timer size={13} />
                        Temp Boot
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={isBusy}
                        onClick={() => runAction(inst.id, () => api.stopInstance(inst.id))}
                      >
                        <Square size={13} />
                        {isBusy ? 'Stopping...' : 'Save & Stop'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={isBusy}
                        onClick={() => runAction(inst.id, () => api.restartInstance(inst.id))}
                      >
                        <RotateCw size={13} />
                        Restart
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className={`btn btn-sm ${isArmedDelete ? 'btn-danger' : 'btn-ghost'}`}
                    style={{ marginLeft: 'auto' }}
                    disabled={isBusy || !isStopped}
                    title={
                      !isStopped
                        ? 'Stop server before deleting'
                        : isArmedDelete
                          ? 'Click again to open delete confirmation'
                          : inst.externalDir
                            ? 'Unlink server (click twice to confirm)'
                            : 'Delete server (click twice to confirm)'
                    }
                    onClick={(e) => void handleDeleteClick(e, inst)}
                  >
                    <Trash2 size={13} />
                    {isArmedDelete ? 'Confirm Delete?' : inst.externalDir ? 'Unlink' : 'Delete'}
                  </button>
                </div>
              </article>
            );
          })}
        </section>
      )}
    </div>
  );
}
