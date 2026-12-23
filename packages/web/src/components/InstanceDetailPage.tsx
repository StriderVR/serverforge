import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowDownCircle,
  ArrowLeft,
  ArrowUpCircle,
  Bug,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Cpu,
  Download,
  Filter,
  Loader2,
  MemoryStick,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Save,
  Send,
  Square,
  Timer,
  Trash2,
  Users,
} from 'lucide-react';
import {
  computeCpuUsageMetrics,
  computeDockerMinecraftHeapMb,
  CPU_PRIORITY_LABELS,
  CPU_PRIORITY_SHARES,
  formatCpuCoresValue,
  formatCpuLimitSummary,
  isMinecraftGameId,
  type BackupPolicy,
  type CpuPriority,
  type DockerReadinessStatus,
  type FactorioReadinessResult,
  type GameTemplate,
  type HostMetrics,
  type InstanceUpdateCheckResult,
  type RamRecommendation,
  type RuntimeKind,
} from '@serverforge/shared';
import { api, formatHostSourceLabel, formatIdleLeaseBadge, type InstanceDetail, type InstanceWithJoin } from '../api';
import { copyTextToClipboard } from '../utils/clipboard';
import type { ConfirmDialogOptions } from './ConfirmModal';
import { CpuBudgetBar } from './CpuBudgetBar';
import { DockerSetupCard } from './DockerSetupCard';
import { FactorioSetupCard, type FactorioConfigValues } from './FactorioSetupCard';
import { ArkModsTab } from './instance/ArkModsTab';
import { ArkSettingsTab } from './instance/ArkSettingsTab';
import { FactorioModsTab } from './instance/FactorioModsTab';
import { FactorioSavesTab } from './instance/FactorioSavesTab';
import { FactorioSettingsTab } from './instance/FactorioSettingsTab';
import { FilesTab } from './instance/FilesTab';
import { HowToConnectTab } from './instance/HowToConnectTab';
import { MinecraftPropertiesTab } from './instance/MinecraftPropertiesTab';
import { MinecraftVersionTab } from './instance/MinecraftVersionTab';
import { ModsPluginsTab } from './instance/ModsPluginsTab';
import { NetworkTab } from './instance/NetworkTab';
import { PalworldLiveTab } from './instance/PalworldLiveTab';
import { PalworldSaveImportTab } from './instance/PalworldSaveImportTab';
import { PalworldSettingsTab } from './instance/PalworldSettingsTab';
import {
  AdvisorRamActions,
  formatRamGb,
  PendingRamBadge,
  PendingRamBanner,
  RunningRamActions,
} from './instance/PendingRamControls';
import { ProjectZomboidModsTab } from './instance/ProjectZomboidModsTab';
import { RimWorldModsTab } from './instance/RimWorldModsTab';
import { SatisfactorySavesTab } from './instance/SatisfactorySavesTab';
import { SatisfactorySettingsTab } from './instance/SatisfactorySettingsTab';
import { SchemaSettingsTab } from './instance/SchemaSettingsTab';
import { VintageStoryModsTab } from './instance/VintageStoryModsTab';
import type { PushToastFn } from './ToastStack';

export type InstanceTabId =
  | 'console'
  | 'connect'
  | 'network'
  | 'config'
  | 'files'
  | 'properties'
  | 'mods'
  | 'version'
  | 'factorio-settings'
  | 'factorio-saves'
  | 'factorio-mods'
  | 'satisfactory-settings'
  | 'satisfactory-saves'
  | 'palworld-settings'
  | 'palworld-live'
  | 'palworld-saves'
  | 'ark-settings'
  | 'ark-mods'
  | 'rimworld-mods'
  | 'vintagestory-mods'
  | 'zomboid-mods'
  | 'schema-settings'
  | 'backups';

interface InstanceDetailPageProps {
  instanceId: string;
  instanceSummary?: InstanceWithJoin | null;
  allInstances?: InstanceWithJoin[];
  catalog: GameTemplate[];
  metrics: HostMetrics | null;
  liveLogs: Array<{ timestamp: string; line: string }>;
  activeTab?: InstanceTabId;
  onTabChange?: (tab: InstanceTabId) => void;
  autoBoot?: boolean;
  onAutoBootConsumed?: () => void;
  onBack: () => void;
  onDeleted: () => void;
  onGlobalRefresh: () => void;
  onReportBug?: (ctx: { instanceId: string; title: string; description: string }) => void;
  onConfirm?: (opts: ConfirmDialogOptions) => Promise<boolean>;
  onToast?: PushToastFn;
  onStartReconnecting?: (label: string, expectedVersion?: string) => void;
}

const PROGRESS_LINE_RE = /\[(?:Download|Java|SteamCMD)\][^\n]*?(\d{1,3})(?:\.\d+)?%/;
const STEAMCMD_RAW_PROGRESS_RE = /\[SteamCMD\][^\n]*?\bprogress:\s*(\d{1,3})(?:\.\d+)?/i;
const PHASE_AFTER_DOWNLOAD_RE = /Extracting|Launching|Starting|Prepared|installed successfully|is up to date/i;
const CONSOLE_ERROR_RE =
  /(\[error\]|\/error\]|fatal|exception|unrecognized vm option|could not create the java virtual machine|crash|failed to |err_|segfault|outofmemoryerror|exited unexpectedly)/i;
const CONSOLE_WARN_RE = /(\[warn(?:ing)?\]|\/warn\]|warning:|deprecated|retrying|watchdog)/i;

function classifyConsoleLine(line: string): 'error' | 'warn' | 'normal' {
  if (CONSOLE_ERROR_RE.test(line)) return 'error';
  if (CONSOLE_WARN_RE.test(line)) return 'warn';
  return 'normal';
}

function extractActiveDownloadPercent(logs: Array<{ timestamp: string; line: string }>): number | null {
  for (let i = logs.length - 1; i >= 0; i--) {
    const line = logs[i].line;
    const match = line.match(PROGRESS_LINE_RE) ?? line.match(STEAMCMD_RAW_PROGRESS_RE);
    if (match) {
      const pct = Math.round(Number(match[1]));
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        return pct;
      }
    }
    // If extraction or launch has already started after a download, switch back to indeterminate bar
    if (PHASE_AFTER_DOWNLOAD_RE.test(line)) {
      return null;
    }
  }
  return null;
}

const DEFAULT_BACKUP_POLICY: BackupPolicy = {
  enabled: false,
  scheduleMode: 'daily',
  intervalHours: 6,
  dailyTime: '03:00',
  onlyWhenRunning: true,
  maxCount: 10,
  maxTotalGb: 0,
  lastAutoBackupAt: null,
};

export function InstanceDetailPage({
  instanceId,
  instanceSummary,
  allInstances = [],
  catalog,
  metrics,
  liveLogs,
  activeTab,
  onTabChange,
  autoBoot = false,
  onAutoBootConsumed,
  onBack,
  onDeleted,
  onGlobalRefresh,
  onReportBug,
  onConfirm,
  onToast,
  onStartReconnecting,
}: InstanceDetailPageProps) {
  const [detail, setDetail] = useState<InstanceDetail | null>(null);
  const [internalTab, setInternalTab] = useState<InstanceTabId>(activeTab ?? 'console');
  const tab = activeTab ?? internalTab;
  const setTab = (next: InstanceTabId) => {
    setInternalTab(next);
    onTabChange?.(next);
  };
  const [command, setCommand] = useState('');
  const [backupNote, setBackupNote] = useState('');
  const [editConfig, setEditConfig] = useState<Record<string, string | number | boolean>>({});
  const [editPorts, setEditPorts] = useState<Record<string, number>>({});
  const [editMemoryGb, setEditMemoryGb] = useState(4);
  const [editRuntime, setEditRuntime] = useState<RuntimeKind>('native');
  const [editCpuLimitCores, setEditCpuLimitCores] = useState<number | null>(null);
  const [editCpuPriority, setEditCpuPriority] = useState<CpuPriority>('normal');
  const [showLiveCpuTuner, setShowLiveCpuTuner] = useState(false);
  const [savingCpuLive, setSavingCpuLive] = useState(false);
  const [cpuLiveWarning, setCpuLiveWarning] = useState<string | null>(null);
  const [editAutoStart, setEditAutoStart] = useState(false);
  const [editAutoRestartOnCrash, setEditAutoRestartOnCrash] = useState(true);
  const [editDiscord, setEditDiscord] = useState(true);
  const [editLaunchScript, setEditLaunchScript] = useState('');
  const [editBackupPolicy, setEditBackupPolicy] = useState<BackupPolicy>(DEFAULT_BACKUP_POLICY);
  const [busy, setBusy] = useState(false);
  const [dockerStatus, setDockerStatus] = useState<DockerReadinessStatus | null>(null);
  const [dockerLoading, setDockerLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedLan, setCopiedLan] = useState(false);
  const [copiedConsole, setCopiedConsole] = useState(false);
  const [copiedDebugReport, setCopiedDebugReport] = useState(false);
  const [copiedErrorText, setCopiedErrorText] = useState(false);
  const [consoleSearch, setConsoleSearch] = useState('');
  const [consoleErrorsOnly, setConsoleErrorsOnly] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [showCrashTail, setShowCrashTail] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [updateCheck, setUpdateCheck] = useState<InstanceUpdateCheckResult | null>(null);
  const [showUpdatePanel, setShowUpdatePanel] = useState(false);
  const [updateBackup, setUpdateBackup] = useState(true);
  const [updateRestart, setUpdateRestart] = useState(true);
  const [updateWarnPlayers, setUpdateWarnPlayers] = useState(true);
  const [updateTargetVersion, setUpdateTargetVersion] = useState('');
  const [updatingServer, setUpdatingServer] = useState(false);
  const [ramAdvisor, setRamAdvisor] = useState<RamRecommendation | null>(null);
  const [increasingRam, setIncreasingRam] = useState(false);
  const [savingPendingRam, setSavingPendingRam] = useState(false);
  const [factorioReadiness, setFactorioReadiness] = useState<FactorioReadinessResult | null>(null);
  const [factorioLoading, setFactorioLoading] = useState(false);
  const [factorioError, setFactorioError] = useState<string | null>(null);
  const [factorioDraft, setFactorioDraft] = useState<FactorioConfigValues>({
    FACTORIO_SOURCE: '',
    FACTORIO_USERNAME: '',
    FACTORIO_TOKEN: '',
    FACTORIO_EDITION: 'alpha',
  });
  const [factorioDirty, setFactorioDirty] = useState(false);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const autoBootTriggeredRef = useRef(false);
  const factorioProbeSeqRef = useRef(0);

  const loadDetail = async (syncForm = true) => {
    try {
      const data = await api.getInstance(instanceId);
      setDetail(data);
      if (syncForm) {
        setEditConfig(data.config);
        setFactorioDraft({
          FACTORIO_SOURCE: String(data.config.FACTORIO_SOURCE ?? ''),
          FACTORIO_USERNAME: String(data.config.FACTORIO_USERNAME ?? ''),
          FACTORIO_TOKEN: String(data.config.FACTORIO_TOKEN ?? ''),
          FACTORIO_EDITION: String(data.config.FACTORIO_EDITION ?? 'alpha') === 'expansion' ? 'expansion' : 'alpha',
        });
        setFactorioDirty(false);
        const mergedPorts: Record<string, number> = {};
        const tpl = catalog.find((t) => t.id === data.gameId);
        for (const p of tpl?.ports ?? []) {
          mergedPorts[p.key] = data.ports[p.key] ?? p.defaultPort;
        }
        for (const [k, v] of Object.entries(data.ports)) {
          mergedPorts[k] = v;
        }
        setEditPorts(mergedPorts);
        setEditMemoryGb(Math.round((data.pendingMemoryMb ?? data.memoryLimitMb) / 1024));
        setEditRuntime(data.runtime);
        setEditCpuLimitCores(data.cpuLimitCores ?? null);
        setEditCpuPriority(data.cpuPriority ?? 'normal');
        setCpuLiveWarning(null);
        setEditAutoStart(data.autoStart);
        setEditAutoRestartOnCrash(data.autoRestartOnCrash !== false);
        setEditDiscord(data.discordEnabled);
        setEditLaunchScript(data.launchScript ?? '');
        setEditBackupPolicy(data.backupPolicy ?? DEFAULT_BACKUP_POLICY);
      }
    } catch (err) {
      if (syncForm) {
        setMessage({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to load server' });
      }
    }
  };

  useEffect(() => {
    autoBootTriggeredRef.current = false;
    setShowUpdatePanel(false);
    setShowLiveCpuTuner(false);
    setCpuLiveWarning(null);
    setUpdateCheck(null);
    setFactorioReadiness(null);
    setFactorioError(null);
    setFactorioDirty(false);
    void api
      .checkInstanceUpdate(instanceId)
      .then((res) => {
        setUpdateCheck(res);
        if (res.latestVersionId) setUpdateTargetVersion(res.latestVersionId);
      })
      .catch(() => {});
    setShowCrashTail(false);
    void loadDetail(true);
  }, [instanceId]);

  // Keep status, lastError, lastCrash, activeLease, CPU policy, and stats live as WebSocket broadcasts instance updates
  useEffect(() => {
    if (!instanceSummary) return;
    setDetail((prev) =>
      prev && prev.id === instanceSummary.id
        ? {
            ...prev,
            status: instanceSummary.status,
            lastError: instanceSummary.lastError,
            lastCrash: instanceSummary.lastCrash ?? null,
            activeLease: instanceSummary.activeLease,
            stats: instanceSummary.stats,
            cpuLimitCores: instanceSummary.cpuLimitCores,
            cpuPriority: instanceSummary.cpuPriority,
            joinAddress: instanceSummary.joinAddress,
            localJoinAddress: instanceSummary.localJoinAddress,
            publicHostSource: instanceSummary.publicHostSource,
            connectionMode: instanceSummary.connectionMode,
            liveJoinCode: instanceSummary.liveJoinCode,
            joinCodeLabel: instanceSummary.joinCodeLabel,
          }
        : prev
    );
  }, [
    instanceSummary?.id,
    instanceSummary?.status,
    instanceSummary?.lastError,
    instanceSummary?.lastCrash?.crashedAt,
    instanceSummary?.lastCrash?.attemptCount,
    instanceSummary?.lastCrash?.halted,
    instanceSummary?.lastCrash?.nextRestartAt,
    instanceSummary?.activeLease?.expiresAt,
    instanceSummary?.activeLease?.emptySince,
    instanceSummary?.activeLease?.idleTimeoutMinutes,
    instanceSummary?.stats?.memoryMb,
    instanceSummary?.stats?.cpuPercent,
    instanceSummary?.stats?.playerCount,
    instanceSummary?.stats?.uptimeSeconds,
    instanceSummary?.stats?.players?.join(','),
    instanceSummary?.cpuLimitCores,
    instanceSummary?.cpuPriority,
    instanceSummary?.joinAddress,
    instanceSummary?.localJoinAddress,
    instanceSummary?.publicHostSource,
    instanceSummary?.connectionMode,
    instanceSummary?.liveJoinCode,
    instanceSummary?.joinCodeLabel,
  ]);

  useEffect(() => {
    if (!instanceSummary || instanceSummary.id !== instanceId) return;
    setEditCpuLimitCores(instanceSummary.cpuLimitCores ?? null);
    setEditCpuPriority(instanceSummary.cpuPriority ?? 'normal');
  }, [instanceSummary?.id, instanceSummary?.cpuLimitCores, instanceSummary?.cpuPriority, instanceId]);

  useEffect(() => {
    setRamAdvisor(null);
  }, [instanceId]);

  useEffect(() => {
    let cancelled = false;
    void api
      .getRamAdvisor(instanceId)
      .then((rec) => {
        if (!cancelled) setRamAdvisor(rec);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [instanceId, detail?.status, detail?.memoryLimitMb, detail?.stats?.memoryMb, detail?.stats?.playerCount]);

  const isStatusTransition =
    detail?.status === 'installing' || detail?.status === 'starting' || detail?.status === 'stopping';
  const isActiveTransition = busy || isStatusTransition;

  // Poll server details & persisted logs during active installs/starts/stops as a fallback if WS stalls
  useEffect(() => {
    if (!isActiveTransition) return;
    const timer = setInterval(() => {
      void loadDetail(false);
    }, 2500);
    return () => clearInterval(timer);
  }, [isActiveTransition, instanceId]);

  const combinedLogs = useMemo(() => {
    if (!detail) return liveLogs;
    if (liveLogs.length === 0) return detail.logs;
    const seenCounts = new Map<string, number>();
    for (const entry of detail.logs) {
      const key = `${entry.timestamp}\0${entry.line}`;
      seenCounts.set(key, (seenCounts.get(key) ?? 0) + 1);
    }
    const merged = [...detail.logs];
    for (const entry of liveLogs) {
      const key = `${entry.timestamp}\0${entry.line}`;
      const remaining = seenCounts.get(key) ?? 0;
      if (remaining > 0) {
        seenCounts.set(key, remaining - 1);
      } else {
        merged.push(entry);
      }
    }
    return merged;
  }, [detail?.logs, liveLogs]);

  const errorWarnCount = useMemo(
    () => combinedLogs.filter((entry) => classifyConsoleLine(entry.line) !== 'normal').length,
    [combinedLogs]
  );

  const visibleLogs = useMemo(() => {
    const q = consoleSearch.trim().toLowerCase();
    return combinedLogs.filter((entry) => {
      if (consoleErrorsOnly && classifyConsoleLine(entry.line) === 'normal') return false;
      if (q && !entry.line.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [combinedLogs, consoleErrorsOnly, consoleSearch]);

  const activeDownloadPercent = useMemo(
    () => (isActiveTransition ? extractActiveDownloadPercent(combinedLogs) : null),
    [isActiveTransition, combinedLogs]
  );

  const [transitionElapsedSec, setTransitionElapsedSec] = useState(0);
  useEffect(() => {
    if (!isActiveTransition) {
      setTransitionElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    setTransitionElapsedSec(0);
    const timer = setInterval(() => {
      setTransitionElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [isActiveTransition, detail?.status]);

  const latestLogLine = combinedLogs.length > 0 ? combinedLogs[combinedLogs.length - 1].line : null;

  useEffect(() => {
    if (tab === 'console' && autoScroll) {
      logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [visibleLogs.length, tab, autoScroll]);

  const handleCopyDebugReport = async () => {
    if (!detail) return;
    try {
      const report = await api.getInstanceDebugReport(detail.id);
      const ok = await copyTextToClipboard(report.markdown);
      if (ok) {
        setCopiedDebugReport(true);
        setTimeout(() => setCopiedDebugReport(false), 2000);
      }
    } catch (err) {
      setMessage({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to generate debug report' });
    }
  };

  const handleCopyConsole = async () => {
    const source = visibleLogs.length > 0 ? visibleLogs : combinedLogs;
    const text = source.map((e) => `[${e.timestamp}] ${e.line}`).join('\n');
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedConsole(true);
      setTimeout(() => setCopiedConsole(false), 2000);
    }
  };

  const handleCopyErrorText = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedErrorText(true);
      setTimeout(() => setCopiedErrorText(false), 1800);
    }
  };

  const runAction = async (fn: () => Promise<unknown>, successMsg?: string): Promise<boolean> => {
    setMessage(null);
    setBusy(true);
    try {
      await fn();
      if (successMsg) setMessage({ kind: 'success', text: successMsg });
      await loadDetail(true);
      onGlobalRefresh();
      return true;
    } catch (err) {
      setMessage({ kind: 'error', text: err instanceof Error ? err.message : 'Operation failed' });
      await loadDetail(true);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleIncreaseRam = async (targetMb: number) => {
    if (!detail || increasingRam || busy) return;
    const runningNow = detail.status === 'running' || detail.status === 'starting';
    const isLowering = targetMb < detail.memoryLimitMb;
    const targetGb = Math.round((targetMb / 1024) * 10) / 10;
    const onlinePlayers = detail.stats?.playerCount ?? 0;

    if (runningNow && onlinePlayers > 0 && onConfirm) {
      const ok = await onConfirm({
        title: `${isLowering ? 'Lower' : 'Increase'} RAM to ${targetGb} GB & Restart?`,
        message: `${onlinePlayers} player${onlinePlayers === 1 ? ' is' : 's are'} currently online on ${detail.name}. ServerForge will save the world, stop the server, ${isLowering ? 'lower' : 'raise'} the RAM cap to ${targetGb} GB, and restart it automatically.`,
        confirmLabel: `${isLowering ? 'Lower' : 'Increase'} to ${targetGb} GB & Restart`,
        tone: 'primary',
      });
      if (!ok) return;
    }

    setMessage(null);
    setIncreasingRam(true);
    try {
      const result = await api.increaseInstanceRam(detail.id, targetMb, runningNow);
      const successText = result.restarted
        ? `RAM limit ${isLowering ? 'lowered' : 'increased'} to ${targetGb} GB and server restarted.`
        : `RAM limit updated to ${targetGb} GB.`;
      setMessage({ kind: 'success', text: successText });
      onToast?.('success', successText);
      await loadDetail(true);
      onGlobalRefresh();
      void api
        .getRamAdvisor(detail.id)
        .then((rec) => setRamAdvisor(rec))
        .catch(() => {});
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Failed to update RAM limit';
      setMessage({ kind: 'error', text: errText });
      onToast?.('error', errText);
    } finally {
      setIncreasingRam(false);
    }
  };

  const handleQueuePendingRam = async (targetMb: number) => {
    if (!detail || savingPendingRam || increasingRam || busy) return;
    setMessage(null);
    setSavingPendingRam(true);
    try {
      const result = await api.queuePendingRam(detail.id, targetMb);
      const queuedMb = result.instance.pendingMemoryMb;
      const successText = queuedMb
        ? `Queued RAM change (${formatRamGb(queuedMb)}) for next restart without interrupting players.`
        : 'Pending RAM change cleared.';
      setMessage({ kind: 'success', text: successText });
      onToast?.('success', successText);
      await loadDetail(true);
      onGlobalRefresh();
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Failed to queue pending RAM change';
      setMessage({ kind: 'error', text: errText });
      onToast?.('error', errText);
    } finally {
      setSavingPendingRam(false);
    }
  };

  const handleCancelPendingRam = async () => {
    if (!detail || savingPendingRam || increasingRam || busy) return;
    setMessage(null);
    setSavingPendingRam(true);
    try {
      await api.cancelPendingRam(detail.id);
      const successText = 'Cancelled queued RAM change.';
      setMessage({ kind: 'success', text: successText });
      onToast?.('success', successText);
      await loadDetail(true);
      onGlobalRefresh();
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Failed to cancel pending RAM change';
      setMessage({ kind: 'error', text: errText });
      onToast?.('error', errText);
    } finally {
      setSavingPendingRam(false);
    }
  };

  const handleApplyCpu = async (
    limitOverride: number | null = editCpuLimitCores,
    priorityOverride: CpuPriority = editCpuPriority
  ) => {
    if (!detail || savingCpuLive || busy) return;
    setMessage(null);
    setCpuLiveWarning(null);
    setSavingCpuLive(true);
    try {
      const result = await api.updateInstanceCpu(detail.id, {
        cpuLimitCores: limitOverride,
        cpuPriority: priorityOverride,
      });
      await loadDetail(true);
      setEditCpuLimitCores(result.instance.cpuLimitCores ?? null);
      setEditCpuPriority(result.instance.cpuPriority ?? 'normal');
      if (result.warning) {
        setCpuLiveWarning(result.warning);
      }
      const successText = result.appliedLive
        ? `CPU policy applied live (${formatCpuLimitSummary(result.instance.cpuLimitCores, result.instance.cpuPriority)}) without restarting.`
        : `CPU policy saved (${formatCpuLimitSummary(result.instance.cpuLimitCores, result.instance.cpuPriority)}).`;
      setMessage({ kind: 'success', text: successText });
      onToast?.('success', successText);
      onGlobalRefresh();
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Failed to update Docker CPU settings';
      setMessage({ kind: 'error', text: errText });
      onToast?.('error', errText);
    } finally {
      setSavingCpuLive(false);
    }
  };

  const renderDockerCpuAllocationPanel = (mode: 'live' | 'config') => {
    if (!detail) return null;
    const effectiveCores = Math.max(1, metrics?.dockerCpuCores ?? metrics?.cpuCores ?? 4);
    const osReserveCores = Math.min(effectiveCores, metrics?.cpuReservedForOsCores ?? 1);
    const usableBudget = Math.max(
      0.5,
      metrics?.usableCpuBudgetCores ?? Number((effectiveCores - osReserveCores).toFixed(2))
    );
    const isRunningNow = detail.status === 'running' || detail.status === 'starting';
    const budgetInstances = allInstances.length > 0 ? allInstances : [detail];
    const currentLimit = detail.cpuLimitCores ?? null;
    const currentPriority = detail.cpuPriority ?? 'normal';
    const isCpuDirty = editCpuLimitCores !== currentLimit || editCpuPriority !== currentPriority;
    const exceedsHost = typeof editCpuLimitCores === 'number' && editCpuLimitCores > effectiveCores + 0.001;
    const belowMin = typeof editCpuLimitCores === 'number' && editCpuLimitCores < 0.25;

    const halfHost = Math.max(0.5, Math.round((effectiveCores / 2) * 4) / 4);
    const rawPresets: Array<{ label: string; value: number | null }> = [
      { label: 'Unlimited', value: null },
      ...(1 <= effectiveCores ? [{ label: '1 vCPU', value: 1 }] : []),
      ...(2 <= effectiveCores ? [{ label: '2 vCPU', value: 2 }] : []),
      ...(halfHost >= 0.5 && halfHost <= effectiveCores && halfHost !== 1 && halfHost !== 2
        ? [{ label: `Half host (${formatCpuCoresValue(halfHost)})`, value: halfHost }]
        : []),
      ...(usableBudget < effectiveCores && usableBudget !== 1 && usableBudget !== 2 && usableBudget !== halfHost
        ? [{ label: `Max safe (${formatCpuCoresValue(usableBudget)})`, value: usableBudget }]
        : []),
    ];

    const otherActiveDocker = budgetInstances.filter(
      (inst) =>
        inst.id !== detail.id && inst.runtime === 'docker' && (inst.status === 'running' || inst.status === 'starting')
    );

    const priorityOptions: Array<{ value: CpuPriority; label: string; desc: string }> = [
      {
        value: 'low',
        label: 'Low',
        desc: 'Yields spare CPU cycles to higher-priority containers',
      },
      {
        value: 'normal',
        label: 'Normal',
        desc: 'Standard balanced Linux CFS scheduler weight',
      },
      {
        value: 'high',
        label: 'High',
        desc: 'Favored when multiple containers contend for busy cores',
      },
    ];

    const activeSharesList =
      otherActiveDocker.length >= 1
        ? [
            {
              id: detail.id,
              name: `${detail.name} (this)`,
              shares: CPU_PRIORITY_SHARES[editCpuPriority],
              color: 'var(--accent)',
            },
            ...otherActiveDocker.map((inst, idx) => ({
              id: inst.id,
              name: inst.name,
              shares: CPU_PRIORITY_SHARES[inst.cpuPriority ?? 'normal'],
              color: ['hsl(152, 66%, 45%)', 'hsl(268, 72%, 62%)', 'hsl(34, 92%, 54%)'][idx % 3],
            })),
          ]
        : [];
    const totalShares = activeSharesList.reduce((sum, item) => sum + item.shares, 0);

    return (
      <div className="cpu-tuner-panel" style={mode === 'live' ? { marginBottom: 18 } : undefined}>
        <div className="cpu-tuner-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Cpu size={15} color="var(--accent)" />
              <strong style={{ fontSize: 13.5 }}>Docker CPU Allocation &amp; Priority</strong>
              <span
                style={{
                  fontSize: 11,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  fontWeight: 600,
                }}
              >
                {isRunningNow ? 'Applies live · no restart' : 'Saved to container config'}
              </span>
            </div>
            <div className="muted" style={{ fontSize: 12, marginTop: 3 }}>
              Hard cap enforces CFS bandwidth quota (
              <span className="mono">{formatCpuLimitSummary(editCpuLimitCores, editCpuPriority)}</span>); priority sets
              contention weight out of {effectiveCores} usable host vCPUs.
            </div>
          </div>

          {mode === 'live' && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowLiveCpuTuner(false)}>
              Close
            </button>
          )}
        </div>

        <div>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 6 }}>
            Quick Presets
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {rawPresets.map((preset) => {
              const selected = editCpuLimitCores === preset.value;
              return (
                <button
                  key={preset.label}
                  type="button"
                  disabled={savingCpuLive || busy}
                  className={`btn btn-sm ${selected ? 'btn-primary' : 'btn-ghost'}`}
                  style={
                    selected ? undefined : { border: '1px solid var(--border-subtle)', background: 'var(--bg-surface)' }
                  }
                  onClick={() => setEditCpuLimitCores(preset.value)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <label
              htmlFor={`cpu-limit-input-${mode}`}
              style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}
            >
              Hard CPU Core Cap
            </label>
            <span className="mono" style={{ fontSize: 12, color: 'var(--text-primary)' }}>
              {editCpuLimitCores !== null
                ? `${formatCpuCoresValue(editCpuLimitCores)} max`
                : `Unlimited (up to ${effectiveCores} vCPUs)`}
            </span>
          </div>
          <div className="cpu-slider-row">
            <input
              type="range"
              min={0.25}
              max={effectiveCores}
              step={0.25}
              disabled={savingCpuLive || busy}
              value={editCpuLimitCores ?? effectiveCores}
              onChange={(e) => setEditCpuLimitCores(Number(e.target.value))}
              style={{ accentColor: 'var(--accent)', width: '100%' }}
            />
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                id={`cpu-limit-input-${mode}`}
                type="number"
                className="input tabular"
                min={0.25}
                max={128}
                step={0.25}
                disabled={savingCpuLive || busy}
                placeholder="Unlimited"
                value={editCpuLimitCores ?? ''}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  if (!raw) {
                    setEditCpuLimitCores(null);
                  } else {
                    const parsed = Number(raw);
                    setEditCpuLimitCores(Number.isFinite(parsed) ? parsed : null);
                  }
                }}
              />
            </div>
          </div>
          {(exceedsHost || belowMin) && (
            <div className="alert alert-error" style={{ marginTop: 8, padding: '8px 10px', fontSize: 12 }}>
              {exceedsHost
                ? `CPU cap cannot exceed the ${effectiveCores} Docker host CPU cores available.`
                : 'Minimum Docker CPU cap is 0.25 vCPU (or leave blank for Unlimited).'}
            </div>
          )}
        </div>

        <div>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 6 }}>
            Scheduler Priority (Docker CPU Shares)
          </div>
          <div className="cpu-priority-grid">
            {priorityOptions.map((opt) => {
              const selected = editCpuPriority === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={savingCpuLive || busy}
                  className={`cpu-priority-card ${selected ? 'selected' : ''}`}
                  onClick={() => setEditCpuPriority(opt.value)}
                >
                  <div className="cpu-priority-card-top">
                    <span>{opt.label}</span>
                    <span className="cpu-priority-shares">{CPU_PRIORITY_SHARES[opt.value]} shares</span>
                  </div>
                  <div className="cpu-priority-desc">{opt.desc}</div>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 6 }}>
            Host CPU Allocation Preview
          </div>
          <CpuBudgetBar
            instances={budgetInstances}
            effectiveCores={effectiveCores}
            osReserveCores={osReserveCores}
            excludeInstanceId={detail.id}
            proposedInstance={{ id: detail.id, name: detail.name }}
            proposedCores={editCpuLimitCores}
          />
        </div>

        {activeSharesList.length >= 2 && totalShares > 0 && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-surface)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>
              Active Multi-Server Contention Split ({activeSharesList.length} running Docker servers)
            </div>
            <div className="cpu-budget-bar compact">
              {activeSharesList.map((slice) => {
                const pct = (slice.shares / totalShares) * 100;
                return (
                  <div
                    key={slice.id}
                    className="cpu-budget-seg"
                    style={{ width: `${pct.toFixed(1)}%`, background: slice.color }}
                    title={`${slice.name}: ${Math.round(pct)}% (${slice.shares} shares)`}
                  />
                );
              })}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {activeSharesList.map((s) => `${s.name}: ${Math.round((s.shares / totalShares) * 100)}%`).join(' · ')}
            </div>
          </div>
        )}

        {cpuLiveWarning && (
          <div className="alert alert-info" style={{ padding: '8px 10px', fontSize: 12 }}>
            {cpuLiveWarning}
          </div>
        )}

        <div className="btn-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          {detail.runtime === 'docker' ? (
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!isCpuDirty || savingCpuLive || busy || exceedsHost || belowMin}
                onClick={() => void handleApplyCpu()}
              >
                {savingCpuLive ? (
                  <>
                    <Loader2 size={13} className="spin" /> Applying...
                  </>
                ) : isRunningNow ? (
                  'Apply Live (No Restart)'
                ) : (
                  'Apply CPU Settings'
                )}
              </button>
              {isCpuDirty && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={savingCpuLive || busy}
                  onClick={() => {
                    setEditCpuLimitCores(currentLimit);
                    setEditCpuPriority(currentPriority);
                    setCpuLiveWarning(null);
                  }}
                >
                  Revert
                </button>
              )}
            </div>
          ) : (
            <span className="muted" style={{ fontSize: 12 }}>
              Click <strong>Save Changes</strong> below to switch runtime to Docker and apply this CPU allocation.
            </span>
          )}
          {editCpuLimitCores !== null && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={savingCpuLive || busy}
              onClick={() => setEditCpuLimitCores(null)}
            >
              Clear Cap (Unlimited)
            </button>
          )}
        </div>
      </div>
    );
  };

  useEffect(() => {
    if (!autoBoot || autoBootTriggeredRef.current || !detail) return;
    if (detail.status === 'stopped') {
      autoBootTriggeredRef.current = true;
      onAutoBootConsumed?.();
      void runAction(() => api.startInstance(detail.id, { temporary: false }), 'Server started.');
    }
  }, [autoBoot, detail?.id, detail?.status]);

  const isFactorioNativeStopped = Boolean(
    detail &&
      detail.gameId === 'factorio' &&
      detail.runtime === 'native' &&
      (detail.status === 'stopped' || detail.status === 'error')
  );

  const runFactorioProbe = useCallback(
    async (override?: Partial<FactorioConfigValues>) => {
      if (!detail) return;
      const seq = ++factorioProbeSeqRef.current;
      const merged: FactorioConfigValues = {
        ...factorioDraft,
        ...override,
      };
      setFactorioLoading(true);
      setFactorioError(null);
      try {
        const res = await api.checkFactorioReadiness({
          instanceId: detail.id,
          sourceOverride: merged.FACTORIO_SOURCE,
          username: merged.FACTORIO_USERNAME,
          token: merged.FACTORIO_TOKEN,
          edition: merged.FACTORIO_EDITION,
        });
        if (seq === factorioProbeSeqRef.current) {
          setFactorioReadiness(res);
        }
      } catch (err) {
        if (seq === factorioProbeSeqRef.current) {
          setFactorioError(err instanceof Error ? err.message : 'Factorio readiness check failed');
        }
      } finally {
        if (seq === factorioProbeSeqRef.current) {
          setFactorioLoading(false);
        }
      }
    },
    [detail?.id, factorioDraft]
  );

  useEffect(() => {
    if (!isFactorioNativeStopped) {
      return;
    }
    const timer = setTimeout(() => {
      void runFactorioProbe();
    }, 250);
    return () => clearTimeout(timer);
  }, [isFactorioNativeStopped, runFactorioProbe]);

  const loadDockerStatus = useCallback(async () => {
    if (metrics?.runtimesAvailable?.mock) return;
    setDockerLoading(true);
    try {
      const status = await api.getDockerStatus();
      setDockerStatus(status);
    } catch {
      // non-fatal
    } finally {
      setDockerLoading(false);
    }
  }, [metrics?.runtimesAvailable?.mock]);

  const needsDockerSetupCheck = Boolean(detail && detail.runtime === 'docker' && !metrics?.runtimesAvailable?.mock);

  useEffect(() => {
    if (!needsDockerSetupCheck) return;
    void loadDockerStatus();
  }, [needsDockerSetupCheck, loadDockerStatus]);

  if (!detail) {
    return (
      <div className="panel panel-body">
        <button className="btn btn-ghost btn-sm" onClick={onBack}>
          <ArrowLeft size={14} /> Back to Fleet
        </button>
        <p style={{ marginTop: 14, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 8 }}>
          <Loader2 size={15} className="spin" /> Loading instance details...
        </p>
      </div>
    );
  }

  const template = catalog.find((t) => t.id === detail.gameId);
  const isRunning = detail.status === 'running';
  const isStopped = detail.status === 'stopped' || detail.status === 'error';

  const hasFactorioBinaryError = Boolean(
    detail.lastError &&
      /factorio server binary was not found|invalid factorio_source|windows linux runtime \(wsl2\)/i.test(
        detail.lastError
      )
  );
  const showFactorioSetupCard =
    isFactorioNativeStopped &&
    (factorioDirty ||
      hasFactorioBinaryError ||
      (factorioReadiness !== null && !factorioReadiness.ready) ||
      Boolean(factorioError));

  const shouldSuppressFactorioErrorAlert = (text: string | null | undefined): boolean =>
    Boolean(
      showFactorioSetupCard &&
        factorioReadiness &&
        !factorioReadiness.ready &&
        !factorioReadiness.sourceValidation &&
        text &&
        /factorio server binary was not found/i.test(text)
    );

  const handleFactorioSaveAndStart = async (values: FactorioConfigValues) => {
    const nextConfig = {
      ...detail.config,
      ...values,
    };
    const ok = await runAction(async () => {
      if (factorioDirty) {
        await api.updateInstanceConfig(detail.id, { config: nextConfig });
        setFactorioDirty(false);
      }
      await api.startInstance(detail.id, { temporary: false });
    }, 'Factorio server started.');
    if (ok) {
      setFactorioDirty(false);
    }
  };

  const activityTitle =
    detail.status === 'stopping'
      ? 'Saving world & stopping server...'
      : detail.status === 'starting'
        ? 'Starting game server process...'
        : detail.status === 'installing'
          ? 'Installing server & downloading files...'
          : 'Preparing server setup...';

  const handleSendCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!command.trim()) return;
    const cmd = command.trim();
    setCommand('');
    await runAction(() => api.sendCommand(detail.id, cmd));
  };

  const handleDelete = async () => {
    const prompt = detail.externalDir
      ? `Unlink "${detail.name}" from ServerForge? Your original server files in ${detail.externalDir} will NOT be deleted.`
      : `Permanently delete "${detail.name}" and its ServerForge-managed server files?`;
    const confirmed = onConfirm
      ? await onConfirm({
          title: detail.externalDir ? 'Unlink Server?' : 'Delete Server?',
          message: prompt,
          confirmLabel: detail.externalDir ? 'Unlink Server' : 'Delete Permanently',
          tone: 'danger',
        })
      : window.confirm(prompt);
    if (!confirmed) return;
    setBusy(true);
    try {
      await api.deleteInstance(detail.id);
      onGlobalRefresh();
      onDeleted();
    } catch (err) {
      setMessage({ kind: 'error', text: err instanceof Error ? err.message : 'Delete failed' });
      setBusy(false);
    }
  };

  return (
    <div>
      <div style={{ marginBottom: 14 }}>
        <button className="btn btn-ghost btn-sm" onClick={onBack}>
          <ArrowLeft size={14} /> Back to Fleet
        </button>
      </div>

      <header className="page-header">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h1>{detail.name}</h1>
            <span className={`badge badge-${detail.status}`}>
              {isStatusTransition ? <Loader2 size={11} className="spin" /> : <span className="badge-dot" />}
              {detail.status.toUpperCase()}
            </span>
            {detail.activeLease && (
              <span className="badge badge-lease tabular">
                <Clock size={11} />
                {formatIdleLeaseBadge(detail, template)} (by {detail.activeLease.requestedBy})
              </span>
            )}
          </div>
          <p className="page-subtitle">
            {template?.name ?? detail.gameId} • Runtime: <span className="mono">{detail.runtime}</span> • Slug:{' '}
            <span className="mono">{detail.slug}</span>
            {detail.externalDir && (
              <>
                {' '}
                • Linked Folder: <span className="mono">{detail.externalDir}</span>
              </>
            )}
          </p>
        </div>

        <div className="btn-row">
          {isStopped ? (
            <>
              <button
                className="btn btn-success"
                disabled={busy}
                onClick={() => runAction(() => api.startInstance(detail.id, { temporary: false }), 'Server started.')}
              >
                {busy ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
                {busy ? 'Starting...' : 'Start'}
              </button>
              <button
                className="btn"
                disabled={busy}
                title="Stays online while players are connected; saves & stops automatically once empty"
                onClick={() =>
                  runAction(
                    () => api.startInstance(detail.id, { temporary: true }),
                    'Temp Boot started (auto-stops after empty grace).'
                  )
                }
              >
                <Timer size={14} /> Temp Boot
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                title="Safely removes stale locks, JVM crash dumps, leftover installers, partial downloads, and old crash reports without touching worlds, configs, or mods"
                onClick={async () => {
                  try {
                    const res = await api.runCleanup(detail.id);
                    if (res.removedCount === 0) {
                      onToast?.('info', 'No leftover crash or temp files found.');
                    } else {
                      const mb = (res.reclaimedBytes / (1024 * 1024)).toFixed(2);
                      onToast?.('success', `Removed ${res.removedCount} crash/temp file(s) and reclaimed ${mb} MB.`);
                    }
                  } catch (err) {
                    onToast?.('error', err instanceof Error ? err.message : 'Unable to clean temp files.');
                  }
                }}
              >
                Clean Up Temp Files
              </button>
            </>
          ) : (
            <>
              <button
                className="btn btn-danger"
                disabled={busy || isStatusTransition}
                onClick={() => runAction(() => api.stopInstance(detail.id), 'World saved & server stopped.')}
              >
                {isActiveTransition ? <Loader2 size={14} className="spin" /> : <Square size={14} />}
                {detail.status === 'installing'
                  ? 'Installing...'
                  : detail.status === 'starting'
                    ? 'Starting...'
                    : detail.status === 'stopping'
                      ? 'Stopping...'
                      : 'Save & Stop'}
              </button>
              <button
                className="btn"
                disabled={busy || isStatusTransition}
                onClick={() => runAction(() => api.restartInstance(detail.id), 'Server restarted.')}
              >
                <RotateCw size={14} /> Restart
              </button>
            </>
          )}
          {updateCheck?.supported && (
            <button
              type="button"
              className={`btn ${updateCheck.updateAvailable ? 'btn-primary' : ''}`}
              disabled={busy || updatingServer || isStatusTransition}
              onClick={() => setShowUpdatePanel((v) => !v)}
            >
              <ArrowUpCircle size={14} />
              {updatingServer ? 'Updating...' : updateCheck.updateAvailable ? 'Update Available' : 'Update Server'}
            </button>
          )}
        </div>
      </header>

      {detail.flag && (
        <div
          className="alert alert-warn"
          style={{
            marginBottom: 16,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ minWidth: 0, flex: '1 1 260px' }}>
            <div style={{ fontWeight: 600 }}>🚩 Flagged for Admin Review by {detail.flag.flaggedBy}</div>
            <div style={{ fontSize: 12.5, opacity: 0.9, marginTop: 2, overflowWrap: 'anywhere' }}>
              {detail.flag.reason}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-success"
            disabled={busy}
            onClick={() => runAction(() => api.unflagInstance(detail.id), 'Server flag cleared.')}
          >
            Unflag Server
          </button>
        </div>
      )}

      {updateCheck?.updateAvailable && !showUpdatePanel && (
        <div
          className="alert alert-info"
          style={{
            marginBottom: 16,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ArrowUpCircle size={16} />
            <div>
              <strong>
                {updateCheck.kind === 'curseforge' || updateCheck.kind === 'modrinth'
                  ? 'Modpack Update Available'
                  : 'Server Update Available'}
              </strong>
              <div style={{ fontSize: 12.5, opacity: 0.92 }}>{updateCheck.message}</div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy || updatingServer || isStatusTransition}
            onClick={() => setShowUpdatePanel(true)}
          >
            <ArrowUpCircle size={13} /> Review &amp; Update
          </button>
        </div>
      )}

      {showUpdatePanel && updateCheck?.supported && (
        <section className="panel" style={{ marginBottom: 18 }}>
          <div className="panel-header">
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <ArrowUpCircle size={16} />
              {updateCheck.kind === 'steamcmd'
                ? 'Update Game Server via SteamCMD'
                : updateCheck.kind === 'curseforge'
                  ? 'Upgrade CurseForge Modpack'
                  : updateCheck.kind === 'minecraft_loader'
                    ? 'Update Minecraft Loader / Version'
                    : updateCheck.kind === 'github_release'
                      ? 'Update Server from GitHub Releases'
                      : updateCheck.kind === 'vintagestory_cdn'
                        ? 'Update Vintage Story from Official CDN'
                        : 'Upgrade Modrinth Modpack'}
            </h2>
            <button type="button" className="btn btn-sm" onClick={() => setShowUpdatePanel(false)}>
              Close
            </button>
          </div>
          <div className="panel-body">
            <p style={{ marginTop: 0, fontSize: 13, color: 'var(--text-secondary)' }}>{updateCheck.message}</p>

            {updateCheck.availableVersions.length > 0 && (
              <div className="field" style={{ marginBottom: 12, maxWidth: 440 }}>
                <label htmlFor="update-target-version">Target Version</label>
                <select
                  id="update-target-version"
                  className="select"
                  value={updateTargetVersion}
                  onChange={(e) => setUpdateTargetVersion(e.target.value)}
                >
                  {updateCheck.availableVersions.map((ver) => (
                    <option key={ver.id} value={ver.id}>
                      {ver.label} {ver.gameVersions[0] ? `(${ver.gameVersions[0]})` : ''}
                      {ver.id === updateCheck.currentVersionId ? ' — Current' : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
              <label className="checkbox-row">
                <input type="checkbox" checked={updateBackup} onChange={(e) => setUpdateBackup(e.target.checked)} />
                <span>Create automatic pre-update safety backup before modifying server files (Recommended)</span>
              </label>
              {!isStopped && (
                <>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={updateRestart}
                      onChange={(e) => setUpdateRestart(e.target.checked)}
                    />
                    <span>Restart server automatically after update completes</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={updateWarnPlayers}
                      onChange={(e) => setUpdateWarnPlayers(e.target.checked)}
                    />
                    <span>
                      Warn players in-game &amp; Discord before resetting (uses Scheduled Reboot warning intervals)
                    </span>
                  </label>
                </>
              )}
            </div>

            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={updatingServer}
                onClick={async () => {
                  setUpdatingServer(true);
                  setTab('console');
                  setMessage(null);
                  try {
                    const res = await api.updateInstance(detail.id, {
                      createBackup: updateBackup,
                      targetVersionId: updateTargetVersion || undefined,
                      restartIfRunning: updateRestart,
                      warnPlayers: !isStopped && updateWarnPlayers,
                    });
                    setShowUpdatePanel(false);
                    setMessage({ kind: 'success', text: res.summary });
                    onToast?.(res.scheduled ? 'info' : 'success', res.summary);
                    await loadDetail(true);
                    onGlobalRefresh();
                    if (!res.scheduled) {
                      const refreshedCheck = await api.checkInstanceUpdate(detail.id).catch(() => null);
                      if (refreshedCheck) setUpdateCheck(refreshedCheck);
                    }
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : 'Update failed';
                    setMessage({ kind: 'error', text: msg });
                    onToast?.('error', msg);
                  } finally {
                    setUpdatingServer(false);
                  }
                }}
              >
                <ArrowUpCircle size={14} />{' '}
                {updatingServer
                  ? 'Updating...'
                  : !isStopped && updateWarnPlayers
                    ? 'Warn Players & Update'
                    : 'Run Update Now'}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Connection + Lease Banner */}
      <div
        className="panel panel-body"
        style={{
          marginBottom: 18,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 14,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {detail.connectionMode === 'invite_code' || detail.connectionMode === 'crossplay' ? (
            <button
              type="button"
              className="copy-address"
              disabled={!detail.liveJoinCode}
              title={
                detail.liveJoinCode
                  ? `Copy ${detail.joinCodeLabel ?? 'Join Code'}`
                  : 'Start the server to reveal the live join code'
              }
              onClick={async () => {
                if (!detail.liveJoinCode) return;
                const ok = await copyTextToClipboard(detail.liveJoinCode);
                if (ok) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1800);
                }
              }}
            >
              <span>
                {detail.joinCodeLabel ??
                  (detail.connectionMode === 'crossplay' ? 'Crossplay Join Code' : 'Invite Code')}
                : {detail.liveJoinCode ?? (isRunning ? 'Waiting for code…' : 'Start server to reveal')}
              </span>
              {detail.liveJoinCode && (copied ? <Check size={13} color="var(--status-online)" /> : <Copy size={13} />)}
            </button>
          ) : null}
          {detail.connectionMode !== 'invite_code' && (
            <button
              type="button"
              className="copy-address"
              onClick={async () => {
                const ok = await copyTextToClipboard(detail.joinAddress);
                if (ok) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1800);
                }
              }}
            >
              <span>
                {detail.connectionMode === 'crossplay'
                  ? 'PC Direct'
                  : `Join (${formatHostSourceLabel(detail.publicHostSource)})`}
                : {detail.joinAddress}
              </span>
              {copied ? <Check size={13} color="var(--status-online)" /> : <Copy size={13} />}
            </button>
          )}
          {detail.localJoinAddress && (
            <button
              type="button"
              className="copy-address"
              style={{ fontSize: 12, opacity: 0.85 }}
              title="Copy local LAN address for computers on the same home network"
              onClick={async () => {
                const ok = await copyTextToClipboard(detail.localJoinAddress!);
                if (ok) {
                  setCopiedLan(true);
                  setTimeout(() => setCopiedLan(false), 1800);
                }
              }}
            >
              <span>LAN: {detail.localJoinAddress}</span>
              {copiedLan ? <Check size={12} color="var(--status-online)" /> : <Copy size={12} />}
            </button>
          )}
          <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
            Ports:{' '}
            <span className="mono">
              {Object.entries(detail.ports)
                .map(([k, p]) => `${k}:${p}`)
                .join('  ')}
            </span>
          </span>
          {isRunning && detail.stats?.satisfactory && (
            <span
              style={{
                fontSize: 12.5,
                color: 'var(--text-secondary)',
                display: 'inline-flex',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              {detail.stats.satisfactory.sessionName && (
                <span>
                  Session:{' '}
                  <strong style={{ color: 'var(--text-primary)' }}>{detail.stats.satisfactory.sessionName}</strong>
                </span>
              )}
              {detail.stats.playerCount !== null && (
                <span className="tabular">
                  Players:{' '}
                  <strong style={{ color: 'var(--text-primary)' }}>
                    {detail.stats.playerCount} / {detail.stats.maxPlayers ?? '?'}
                  </strong>
                </span>
              )}
              {detail.stats.satisfactory.tickRate !== null && (
                <span className="tabular">
                  Tick:{' '}
                  <strong style={{ color: 'var(--text-primary)' }}>
                    {detail.stats.satisfactory.tickRate.toFixed(1)} TPS
                  </strong>
                </span>
              )}
              {detail.stats.satisfactory.gamePhase && (
                <span>
                  Phase: <strong style={{ color: 'var(--text-primary)' }}>{detail.stats.satisfactory.gamePhase}</strong>
                </span>
              )}
            </span>
          )}
        </div>

        {detail.activeLease && (
          <div className="btn-row">
            <button
              className="btn btn-sm"
              disabled={busy}
              onClick={() =>
                runAction(() => api.extendLease(detail.id, 30), 'Extended empty-server idle grace by +30 minutes.')
              }
            >
              <Clock size={13} /> +30m Idle Grace
            </button>
            <button
              className="btn btn-sm"
              disabled={busy}
              onClick={() =>
                runAction(() => api.promoteLease(detail.id), 'Removed idle auto-shutdown (now permanent).')
              }
            >
              Make Permanent
            </button>
          </div>
        )}
      </div>

      {isRunning &&
        (() => {
          const stats = detail.stats;
          const usedMb = stats?.memoryMb ?? 0;
          const cacheMb = stats?.memoryCacheMb ?? 0;
          const limitMb = Math.max(1, detail.memoryLimitMb);
          const ramPct = usedMb > 0 ? Math.min(100, Math.round((usedMb / limitMb) * 100)) : 0;
          const cachePct = cacheMb > 0 ? Math.min(Math.max(0, 100 - ramPct), Math.round((cacheMb / limitMb) * 100)) : 0;
          const ramColor = ramPct >= 90 ? '#f87171' : ramPct >= 75 ? '#fbbf24' : 'var(--status-online)';
          const isMc = isMinecraftGameId(detail.gameId);
          const mcHeap =
            detail.runtime === 'docker' && isMc
              ? computeDockerMinecraftHeapMb(detail.memoryLimitMb, detail.gameId)
              : null;
          const ramBarTitle =
            usedMb > 0
              ? `Active RAM: ${(usedMb / 1024).toFixed(2)} GB (${ramPct}%)${
                  cacheMb > 0 ? ` • Linux page cache: ${(cacheMb / 1024).toFixed(2)} GB (excluded from usage)` : ''
                }`
              : 'Measuring live container RAM usage';
          const uptimeSec = stats?.uptimeSeconds ?? 0;
          const uptimeLabel =
            uptimeSec >= 3600
              ? `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m`
              : uptimeSec >= 60
                ? `${Math.floor(uptimeSec / 60)}m`
                : `${uptimeSec}s`;

          return (
            <div
              className="panel panel-body tabular"
              style={{
                marginBottom: 18,
                padding: '12px 16px',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
                gap: 14,
                alignItems: 'center',
              }}
            >
              <div>
                <div
                  className="meta-cell-label"
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <MemoryStick size={12} /> Server RAM
                    <PendingRamBadge currentMemoryMb={detail.memoryLimitMb} pendingMemoryMb={detail.pendingMemoryMb} />
                  </span>
                  {usedMb > 0 && (
                    <span style={{ fontWeight: 600, color: ramPct >= 75 ? ramColor : 'var(--text-secondary)' }}>
                      {ramPct}%
                    </span>
                  )}
                </div>
                <div className="meta-cell-val" style={{ marginTop: 2 }}>
                  {usedMb > 0
                    ? `${(usedMb / 1024).toFixed(2)} / ${(limitMb / 1024).toFixed(0)} GB`
                    : `Measuring... (cap ${(limitMb / 1024).toFixed(0)} GB)`}
                </div>
                <div
                  title={ramBarTitle}
                  style={{
                    marginTop: 6,
                    height: 5,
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
                {detail.runtime === 'docker' && cacheMb > 0 && (
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 5 }}>
                    Page cache: {(cacheMb / 1024).toFixed(2)} GB (excluded)
                  </div>
                )}
                {mcHeap && (
                  <div
                    style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}
                    title={`INIT_MEMORY=${mcHeap.initHeapMb}M • MAX_MEMORY=${mcHeap.maxHeapMb}M (${mcHeap.overheadMb}M container off-heap headroom; applied on container start/restart)`}
                  >
                    JVM Heap: {(mcHeap.initHeapMb / 1024).toFixed(mcHeap.initHeapMb % 1024 === 0 ? 0 : 1)}–
                    {(mcHeap.maxHeapMb / 1024).toFixed(1)} GB (
                    {(mcHeap.overheadMb / 1024).toFixed(2).replace(/\.00$/, '')} GB off-heap headroom)
                  </div>
                )}
                {ramAdvisor && (
                  <div
                    style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 5 }}
                    title={ramAdvisor.reasons.join(' • ')}
                  >
                    Est. needed:{' '}
                    <strong style={{ color: ramAdvisor.needsIncrease ? '#fbbf24' : 'var(--text-secondary)' }}>
                      {Math.round(
                        ((ramAdvisor.canLower && ramAdvisor.suggestedLowerLimitMb
                          ? ramAdvisor.suggestedLowerLimitMb
                          : ramAdvisor.recommendedLimitMb) /
                          1024) *
                          10
                      ) / 10}{' '}
                      GB
                    </strong>
                    {ramAdvisor.reasons[0] ? ` · ${ramAdvisor.reasons[0]}` : ''}
                  </div>
                )}
                {ramAdvisor &&
                (ramAdvisor.needsIncrease || (ramAdvisor.canLower && ramAdvisor.suggestedLowerLimitMb)) ? (
                  <AdvisorRamActions
                    ramAdvisor={ramAdvisor}
                    pendingMemoryMb={detail.pendingMemoryMb}
                    busy={busy}
                    savingPending={savingPendingRam}
                    applyingNow={increasingRam}
                    onQueueForNextRestart={(targetMb) => void handleQueuePendingRam(targetMb)}
                    onApplyAndRestartNow={(targetMb) => void handleIncreaseRam(targetMb)}
                  />
                ) : (
                  (isMc ? ramPct >= 95 : ramPct >= 85) && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{
                        marginTop: 7,
                        padding: '2px 8px',
                        fontSize: 11.5,
                        borderColor: ramColor,
                        color: ramColor,
                      }}
                      onClick={() => setTab('config')}
                    >
                      Near RAM cap — Increase in Config
                    </button>
                  )
                )}
                {ramAdvisor?.signals.javaGcWarning && (
                  <div style={{ fontSize: 11, color: '#fbbf24', marginTop: 4 }}>
                    Note: Java heaps above 16 GB can cause occasional GC pause spikes.
                  </div>
                )}
              </div>

              {(() => {
                const effectiveHostCores = Math.max(1, metrics?.dockerCpuCores ?? metrics?.cpuCores ?? 4);
                const cpuMetrics = stats
                  ? computeCpuUsageMetrics({
                      cpuPercent: stats.cpuPercent,
                      cpuLimitCores: detail.cpuLimitCores,
                      effectiveHostCores,
                      runtime: detail.runtime,
                    })
                  : null;
                const cpuColor =
                  cpuMetrics?.tone === 'danger'
                    ? '#f87171'
                    : cpuMetrics?.tone === 'warn'
                      ? '#fbbf24'
                      : 'var(--status-online)';
                const priority = detail.cpuPriority ?? 'normal';
                return (
                  <div>
                    <div
                      className="meta-cell-label"
                      style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Cpu size={12} /> Server CPU
                      </span>
                      {detail.runtime === 'docker' && (
                        <span
                          style={{
                            fontSize: 10.5,
                            padding: '1px 6px',
                            borderRadius: 999,
                            background:
                              priority === 'high'
                                ? 'var(--accent-soft)'
                                : priority === 'low'
                                  ? 'rgba(251, 191, 36, 0.14)'
                                  : 'rgba(148, 163, 184, 0.14)',
                            color:
                              priority === 'high'
                                ? 'var(--accent)'
                                : priority === 'low'
                                  ? '#fbbf24'
                                  : 'var(--text-secondary)',
                            fontWeight: 600,
                          }}
                        >
                          {CPU_PRIORITY_LABELS[priority]} Priority
                        </span>
                      )}
                    </div>
                    <div className="meta-cell-val" style={{ marginTop: 2 }}>
                      {cpuMetrics
                        ? cpuMetrics.headline
                        : detail.runtime === 'docker'
                          ? `Measuring... (${formatCpuLimitSummary(detail.cpuLimitCores)})`
                          : '—'}
                    </div>
                    {cpuMetrics && (
                      <div
                        style={{
                          marginTop: 6,
                          height: 5,
                          borderRadius: 999,
                          background: 'rgba(148, 163, 184, 0.2)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${cpuMetrics.barPercent}%`,
                            height: '100%',
                            background: cpuColor,
                            borderRadius: 999,
                            transition: 'width 0.3s ease',
                          }}
                        />
                      </div>
                    )}
                    <div
                      style={{
                        fontSize: 11.5,
                        color: cpuMetrics?.throttled ? '#f87171' : 'var(--text-muted)',
                        marginTop: 4,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span>
                        {cpuMetrics
                          ? cpuMetrics.subtitle
                          : detail.runtime === 'docker'
                            ? formatCpuLimitSummary(detail.cpuLimitCores, priority)
                            : 'Live process-tree usage'}
                      </span>
                      {detail.runtime === 'docker' && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: '2px 7px', fontSize: 11 }}
                          onClick={() => setShowLiveCpuTuner((prev) => !prev)}
                        >
                          {showLiveCpuTuner ? 'Hide Tuner' : 'Tune CPU Live'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}

              <div>
                <div className="meta-cell-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Users size={12} /> Players Online
                </div>
                <div className="meta-cell-val" style={{ marginTop: 2 }}>
                  {stats && stats.playerCount !== null && stats.playerCount !== undefined
                    ? `${stats.playerCount} / ${stats.maxPlayers ?? '?'}`
                    : 'Online'}
                </div>
                {stats?.players && stats.players.length > 0 && (
                  <div
                    style={{
                      fontSize: 11.5,
                      color: 'var(--text-muted)',
                      marginTop: 3,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={stats.players.join(', ')}
                  >
                    {stats.players.slice(0, 4).join(', ')}
                    {stats.players.length > 4 ? ` +${stats.players.length - 4}` : ''}
                  </div>
                )}
              </div>

              <div>
                <div className="meta-cell-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Clock size={12} /> Uptime
                </div>
                <div className="meta-cell-val" style={{ marginTop: 2 }}>
                  {stats ? uptimeLabel : '—'}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>Updates every 10s</div>
              </div>
            </div>
          );
        })()}

      {isRunning && showLiveCpuTuner && detail.runtime === 'docker' && renderDockerCpuAllocationPanel('live')}

      <PendingRamBanner
        currentMemoryMb={detail.memoryLimitMb}
        pendingMemoryMb={detail.pendingMemoryMb}
        isRunning={isRunning}
        busy={busy}
        savingPending={savingPendingRam}
        applyingNow={increasingRam}
        onCancel={() => void handleCancelPendingRam()}
        onApplyNow={(targetMb) => void handleIncreaseRam(targetMb)}
      />

      {!isRunning &&
        ramAdvisor?.needsIncrease &&
        (ramAdvisor.severity === 'critical' ||
          ramAdvisor.severity === 'high' ||
          (ramAdvisor.signals.modCount ?? 0) > 0) && (
          <div
            className={`alert ${ramAdvisor.severity === 'critical' ? 'alert-error' : 'alert-info'}`}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
              marginBottom: 16,
            }}
          >
            <div>
              <strong>Smart RAM Advisor: {ramAdvisor.headline}</strong>
              {ramAdvisor.reasons.length > 0 && (
                <div style={{ fontSize: 12.5, opacity: 0.9, marginTop: 2 }}>{ramAdvisor.reasons.join(' • ')}</div>
              )}
              {ramAdvisor.signals.javaGcWarning && (
                <div style={{ fontSize: 11.5, opacity: 0.85, marginTop: 2 }}>
                  Note: Java heaps above 16 GB can introduce occasional GC pause spikes.
                </div>
              )}
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || increasingRam}
              onClick={() => void handleIncreaseRam(ramAdvisor.recommendedLimitMb)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
            >
              {increasingRam ? (
                <>
                  <Loader2 size={13} className="spin" /> Updating...
                </>
              ) : (
                <>
                  <ArrowUpCircle size={13} /> Set RAM to {Math.round((ramAdvisor.recommendedLimitMb / 1024) * 10) / 10}{' '}
                  GB
                </>
              )}
            </button>
          </div>
        )}

      {!isRunning && !ramAdvisor?.needsIncrease && ramAdvisor?.canLower && ramAdvisor.suggestedLowerLimitMb && (
        <div
          className="alert alert-info"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            marginBottom: 16,
          }}
        >
          <div>
            <strong>Smart RAM Advisor: {ramAdvisor.headline}</strong>
            {ramAdvisor.reasons.length > 0 && (
              <div style={{ fontSize: 12.5, opacity: 0.9, marginTop: 2 }}>{ramAdvisor.reasons.join(' • ')}</div>
            )}
          </div>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || increasingRam}
            onClick={() => void handleIncreaseRam(ramAdvisor.suggestedLowerLimitMb!)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
          >
            {increasingRam ? (
              <>
                <Loader2 size={13} className="spin" /> Updating...
              </>
            ) : (
              <>
                <ArrowDownCircle size={13} /> Lower RAM to{' '}
                {Math.round((ramAdvisor.suggestedLowerLimitMb / 1024) * 10) / 10} GB
              </>
            )}
          </button>
        </div>
      )}

      {detail.runtime === 'docker' &&
        !metrics?.runtimesAvailable?.mock &&
        dockerStatus &&
        (!dockerStatus.ready || dockerStatus.wslMirroredConflict) && (
          <DockerSetupCard
            mode="instance"
            status={dockerStatus}
            loading={dockerLoading}
            busy={busy}
            onRefresh={loadDockerStatus}
            onReady={() => {
              onGlobalRefresh();
              return loadDetail(false);
            }}
            onStartNow={() => runAction(() => api.startInstance(detail.id, { temporary: false }), 'Server started.')}
            onRebootAndResume={async () => {
              setBusy(true);
              try {
                await api.triggerPcReboot(true, `Activating Docker & WSL2 for ${detail.name}`, [detail.id]);
                onStartReconnecting?.(
                  `Restarting server PC to activate Docker & WSL2 — ${detail.name} will auto-launch once back online...`
                );
              } catch (err) {
                const msg = err instanceof Error ? err.message : 'Failed to restart server PC';
                setMessage({ kind: 'error', text: msg });
                onToast?.('error', msg);
                setBusy(false);
              }
            }}
            onSwitchToNative={
              template?.runtimes.native
                ? () =>
                    runAction(
                      () => api.updateInstanceConfig(detail.id, { runtime: 'native' }),
                      'Switched server to Local Native runtime.'
                    )
                : undefined
            }
            onToast={onToast}
          />
        )}

      {isActiveTransition && (
        <div className="activity-banner" role="status" aria-live="polite">
          <div className="activity-banner-head">
            <span className="activity-banner-title">
              <Loader2 size={15} className="spin" />
              {activityTitle}
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
              {activeDownloadPercent !== null && (
                <span className="mono tabular" style={{ fontSize: 12.5, fontWeight: 600, color: 'hsl(38, 95%, 72%)' }}>
                  {activeDownloadPercent}%
                </span>
              )}
              <span className="mono tabular" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {Math.floor(transitionElapsedSec / 60)}m {String(transitionElapsedSec % 60).padStart(2, '0')}s
              </span>
            </span>
          </div>
          <div className="progress-track">
            {activeDownloadPercent !== null ? (
              <div className="progress-fill warn" style={{ width: `${activeDownloadPercent}%` }} />
            ) : (
              <div className="progress-fill warn indeterminate" />
            )}
          </div>
          <div className="activity-banner-line" title={latestLogLine ?? undefined}>
            {latestLogLine ??
              'Resolving pack download, verifying Java runtime, and preparing server files — live logs will appear below...'}
          </div>
        </div>
      )}

      {/* Crash Watchdog Banner (Issue #11) */}
      {detail.lastCrash && (
        <div className={`crash-banner ${isRunning ? 'recovered' : ''}`} role="alert">
          <div className="alert-with-actions">
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 13.5 }}>
                <AlertTriangle size={15} />
                {detail.lastCrash.halted
                  ? `Crash-Loop Watchdog Halted (Attempt ${detail.lastCrash.attemptCount}/${detail.lastCrash.maxAttempts})`
                  : isRunning
                    ? `Recovered from Unexpected Crash (Attempt ${detail.lastCrash.attemptCount}/${detail.lastCrash.maxAttempts})`
                    : `Unexpected Crash Detected — Auto-Restart Scheduled (Attempt ${detail.lastCrash.attemptCount}/${detail.lastCrash.maxAttempts})`}
              </div>
              <div style={{ fontSize: 12.5, marginTop: 4, color: 'var(--text-primary)' }}>
                {detail.lastCrash.reason}
              </div>
              <div style={{ fontSize: 11.5, marginTop: 4, color: 'var(--text-secondary)' }}>
                Exit code: <span className="mono">{detail.lastCrash.exitCode ?? 'unknown'}</span> •{' '}
                {new Date(detail.lastCrash.crashedAt).toLocaleString()}
                {detail.lastCrash.nextRestartAt && !detail.lastCrash.halted && !isRunning && (
                  <> • Next restart at {new Date(detail.lastCrash.nextRestartAt).toLocaleTimeString()}</>
                )}
              </div>
            </div>
            <div className="btn-row">
              {detail.lastCrash.logTail.length > 0 && (
                <button type="button" className="btn btn-sm" onClick={() => setShowCrashTail((v) => !v)}>
                  {showCrashTail ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  {showCrashTail ? 'Hide Crash Tail' : `Crash Tail (${detail.lastCrash.logTail.length} lines)`}
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleCopyErrorText(detail.lastCrash!.reason)}
              >
                {copiedErrorText ? <Check size={13} color="var(--status-online)" /> : <Copy size={13} />}
                Copy Error
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handleCopyDebugReport()}>
                {copiedDebugReport ? <Check size={13} color="var(--status-online)" /> : <Bug size={13} />}
                {copiedDebugReport ? 'Copied!' : 'Copy Debug Report'}
              </button>
              {onReportBug && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    const analysis = detail.lastCrash?.analysis;
                    const analysisLines = analysis
                      ? [
                          `Minecraft Crash Analysis (${analysis.category}): ${analysis.headline}`,
                          analysis.suspectedMods.length > 0
                            ? `Suspected mods/plugins: ${analysis.suspectedMods
                                .map((m) => m.jarFile || m.modName || m.modId)
                                .filter(Boolean)
                                .join(', ')}`
                            : null,
                          analysis.missingDependencies.length > 0
                            ? `Missing dependencies: ${analysis.missingDependencies.map((d) => d.modId).join(', ')}`
                            : null,
                          `Recommended fix: ${analysis.recommendedFix}`,
                        ]
                          .filter(Boolean)
                          .join('\n')
                      : null;
                    onReportBug({
                      instanceId: detail.id,
                      title: analysis
                        ? `${detail.name}: ${analysis.headline}`
                        : `${detail.name} (${detail.gameId}) crashed unexpectedly`,
                      description: analysisLines
                        ? `Crash reason: ${detail.lastCrash!.reason}\n\n${analysisLines}`
                        : `Crash reason: ${detail.lastCrash!.reason}`,
                    });
                  }}
                >
                  <Bug size={13} /> Report Issue
                </button>
              )}
            </div>
          </div>
          {detail.lastCrash.analysis && (
            <div className="crash-analysis-box">
              <div className="crash-analysis-head">
                <span className="badge badge-error" style={{ textTransform: 'uppercase', fontSize: 10.5 }}>
                  {detail.lastCrash.analysis.category.replace(/_/g, ' ')}
                </span>
                <strong>{detail.lastCrash.analysis.headline}</strong>
                {detail.lastCrash.analysis.crashReportFile && (
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)', marginLeft: 'auto' }}>
                    {detail.lastCrash.analysis.crashReportFile}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{detail.lastCrash.analysis.summary}</div>
              {detail.lastCrash.analysis.suspectedMods.length > 0 && (
                <div className="crash-analysis-chips">
                  <span className="crash-analysis-label">Suspected:</span>
                  {detail.lastCrash.analysis.suspectedMods.map((mod, idx) => (
                    <span key={idx} className="crash-culprit-chip mono">
                      {mod.jarFile || mod.modName || mod.modId}
                    </span>
                  ))}
                </div>
              )}
              {detail.lastCrash.analysis.missingDependencies.length > 0 && (
                <div className="crash-analysis-chips">
                  <span className="crash-analysis-label">Missing Dependencies:</span>
                  {detail.lastCrash.analysis.missingDependencies.map((dep, idx) => (
                    <span key={idx} className="crash-culprit-chip mono">
                      {dep.modId}
                      {dep.versionRange ? ` (${dep.versionRange})` : ''}
                    </span>
                  ))}
                </div>
              )}
              {detail.lastCrash.analysis.requiredJavaMajor && (
                <div style={{ fontSize: 12, color: 'hsl(38, 95%, 76%)' }}>
                  Required Java runtime:{' '}
                  <strong className="mono">Java {detail.lastCrash.analysis.requiredJavaMajor}</strong>
                </div>
              )}
              <div className="crash-analysis-fix">
                <strong>Recommended fix:</strong> {detail.lastCrash.analysis.recommendedFix}
              </div>
            </div>
          )}
          {showCrashTail && detail.lastCrash.logTail.length > 0 && (
            <pre className="crash-tail-pre">{detail.lastCrash.logTail.join('\n')}</pre>
          )}
        </div>
      )}

      {message && !(message.kind === 'error' && shouldSuppressFactorioErrorAlert(message.text)) && (
        <div className={`alert ${message.kind === 'error' ? 'alert-error alert-with-actions' : 'alert-success'}`}>
          <span>{message.text}</span>
          {message.kind === 'error' && (
            <div className="btn-row">
              <button type="button" className="btn btn-sm" onClick={() => void handleCopyErrorText(message.text)}>
                {copiedErrorText ? <Check size={12} color="var(--status-online)" /> : <Copy size={12} />}
                Copy Error
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handleCopyDebugReport()}>
                {copiedDebugReport ? <Check size={12} color="var(--status-online)" /> : <Bug size={12} />}
                Copy Debug Report
              </button>
              {onReportBug && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() =>
                    onReportBug({
                      instanceId: detail.id,
                      title: `Error on ${detail.name} (${detail.gameId})`,
                      description: message.text,
                    })
                  }
                >
                  <Bug size={12} /> Report Issue
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {detail.lastError &&
        !shouldSuppressFactorioErrorAlert(detail.lastError) &&
        (!message || message.text !== detail.lastError) &&
        (!detail.lastCrash || detail.lastCrash.reason !== detail.lastError) && (
          <div className="alert alert-error alert-with-actions">
            <span>
              <strong>Last Error:</strong> {detail.lastError}
            </span>
            <div className="btn-row">
              <button type="button" className="btn btn-sm" onClick={() => void handleCopyErrorText(detail.lastError!)}>
                {copiedErrorText ? <Check size={12} color="var(--status-online)" /> : <Copy size={12} />}
                Copy Error
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handleCopyDebugReport()}>
                {copiedDebugReport ? <Check size={12} color="var(--status-online)" /> : <Bug size={12} />}
                Copy Debug Report
              </button>
              {onReportBug && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() =>
                    onReportBug({
                      instanceId: detail.id,
                      title: `Error on ${detail.name} (${detail.gameId})`,
                      description: detail.lastError!,
                    })
                  }
                >
                  <Bug size={12} /> Report Issue
                </button>
              )}
            </div>
          </div>
        )}

      {showFactorioSetupCard && (
        <FactorioSetupCard
          mode="instance"
          values={factorioDraft}
          readiness={factorioReadiness}
          loading={factorioLoading}
          dirty={factorioDirty}
          busy={busy}
          error={factorioError}
          onChangeValues={(patch) => {
            setFactorioDraft((prev) => ({ ...prev, ...patch }));
            setFactorioDirty(true);
          }}
          onRescan={runFactorioProbe}
          onSaveAndStart={handleFactorioSaveAndStart}
          onStartNow={() =>
            runAction(() => api.startInstance(detail.id, { temporary: false }), 'Factorio server started.')
          }
          onRebootAndResume={async () => {
            setBusy(true);
            try {
              await api.triggerPcReboot(true, `Activating Windows Linux runtime (WSL2) for ${detail.name}`, [
                detail.id,
              ]);
              onStartReconnecting?.(
                `Restarting server PC to activate WSL2 — ${detail.name} will auto-download and launch once back online...`
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'Failed to restart server PC';
              setMessage({ kind: 'error', text: msg });
              onToast?.('error', msg);
              setBusy(false);
            }
          }}
        />
      )}

      <div className="tabs">
        <button className={`tab-btn ${tab === 'console' ? 'active' : ''}`} onClick={() => setTab('console')}>
          Live Console
        </button>
        <button className={`tab-btn ${tab === 'connect' ? 'active' : ''}`} onClick={() => setTab('connect')}>
          How to Connect
        </button>
        <button className={`tab-btn ${tab === 'network' ? 'active' : ''}`} onClick={() => setTab('network')}>
          Network &amp; Firewall
        </button>
        <button className={`tab-btn ${tab === 'config' ? 'active' : ''}`} onClick={() => setTab('config')}>
          Configuration
        </button>
        <button className={`tab-btn ${tab === 'files' ? 'active' : ''}`} onClick={() => setTab('files')}>
          Files
        </button>
        {(detail.gameId === 'minecraft' ||
          detail.gameId === 'minecraft-curseforge' ||
          detail.gameId === 'minecraft-modrinth' ||
          detail.gameId === 'minecraft-custom') && (
          <>
            <button className={`tab-btn ${tab === 'properties' ? 'active' : ''}`} onClick={() => setTab('properties')}>
              Server Properties
            </button>
            <button className={`tab-btn ${tab === 'mods' ? 'active' : ''}`} onClick={() => setTab('mods')}>
              Mods / Plugins / Datapacks
            </button>
            <button className={`tab-btn ${tab === 'version' ? 'active' : ''}`} onClick={() => setTab('version')}>
              {'Version & Updates'}
            </button>
          </>
        )}
        {detail.gameId === 'factorio' && (
          <>
            <button
              className={`tab-btn ${tab === 'factorio-settings' ? 'active' : ''}`}
              onClick={() => setTab('factorio-settings')}
            >
              Server Settings
            </button>
            <button
              className={`tab-btn ${tab === 'factorio-saves' ? 'active' : ''}`}
              onClick={() => setTab('factorio-saves')}
            >
              Saves &amp; Maps
            </button>
            <button
              className={`tab-btn ${tab === 'factorio-mods' ? 'active' : ''}`}
              onClick={() => setTab('factorio-mods')}
            >
              Mods &amp; DLC
            </button>
          </>
        )}
        {detail.gameId === 'satisfactory' && (
          <>
            <button
              className={`tab-btn ${tab === 'satisfactory-settings' ? 'active' : ''}`}
              onClick={() => setTab('satisfactory-settings')}
            >
              Satisfactory Settings &amp; API
            </button>
            <button
              className={`tab-btn ${tab === 'satisfactory-saves' ? 'active' : ''}`}
              onClick={() => setTab('satisfactory-saves')}
            >
              Saves (.sav)
            </button>
          </>
        )}
        {detail.gameId === 'palworld' && (
          <>
            <button
              className={`tab-btn ${tab === 'palworld-settings' ? 'active' : ''}`}
              onClick={() => setTab('palworld-settings')}
            >
              PalWorld Settings
            </button>
            <button
              className={`tab-btn ${tab === 'palworld-live' ? 'active' : ''}`}
              onClick={() => setTab('palworld-live')}
            >
              Players &amp; Live
            </button>
            <button
              className={`tab-btn ${tab === 'palworld-saves' ? 'active' : ''}`}
              onClick={() => setTab('palworld-saves')}
            >
              Save Import
            </button>
          </>
        )}
        {detail.gameId === 'ark-survival-ascended' && (
          <>
            <button
              className={`tab-btn ${tab === 'ark-settings' ? 'active' : ''}`}
              onClick={() => setTab('ark-settings')}
            >
              Rates, Map &amp; Cluster
            </button>
            <button className={`tab-btn ${tab === 'ark-mods' ? 'active' : ''}`} onClick={() => setTab('ark-mods')}>
              CurseForge Mods
            </button>
          </>
        )}
        {detail.gameId === 'rimworld-together' && (
          <button
            className={`tab-btn ${tab === 'rimworld-mods' ? 'active' : ''}`}
            onClick={() => setTab('rimworld-mods')}
          >
            Workshop Mods
          </button>
        )}
        {detail.gameId === 'vintage-story' && (
          <button
            className={`tab-btn ${tab === 'vintagestory-mods' ? 'active' : ''}`}
            onClick={() => setTab('vintagestory-mods')}
          >
            Mods &amp; ModDB
          </button>
        )}
        {detail.gameId === 'project-zomboid' && (
          <button
            className={`tab-btn ${tab === 'zomboid-mods' ? 'active' : ''}`}
            onClick={() => setTab('zomboid-mods')}
          >
            Steam Workshop Mods
          </button>
        )}
        {template?.configFiles && template.configFiles.length > 0 && (
          <button
            className={`tab-btn ${tab === 'schema-settings' ? 'active' : ''}`}
            onClick={() => setTab('schema-settings')}
          >
            Game Settings
          </button>
        )}
        <button className={`tab-btn ${tab === 'backups' ? 'active' : ''}`} onClick={() => setTab('backups')}>
          World Backups ({detail.backups.length})
        </button>
      </div>

      {tab === 'console' && (
        <div className="terminal-box">
          {/* Console Toolbar (Issue #24) */}
          <div className="console-toolbar">
            <div className="console-toolbar-group">
              <input
                type="search"
                className="console-search"
                placeholder="Filter console logs..."
                aria-label="Filter console logs"
                value={consoleSearch}
                onChange={(e) => setConsoleSearch(e.target.value)}
              />
              <button
                type="button"
                className={`btn btn-sm ${consoleErrorsOnly ? 'btn-danger' : ''}`}
                onClick={() => setConsoleErrorsOnly((v) => !v)}
                title="Show only error and warning lines"
              >
                <Filter size={12} />
                Errors &amp; Warnings ({errorWarnCount})
              </button>
              <button
                type="button"
                className={`btn btn-sm ${!autoScroll ? 'btn-primary' : ''}`}
                onClick={() => setAutoScroll((v) => !v)}
                title={autoScroll ? 'Pause auto-scroll while reading or selecting text' : 'Resume auto-scroll'}
              >
                {autoScroll ? <Pause size={12} /> : <Play size={12} />}
                {autoScroll ? 'Auto-scroll' : 'Paused'}
              </button>
            </div>
            <div className="console-toolbar-group">
              <button
                type="button"
                className="btn btn-sm"
                disabled={combinedLogs.length === 0}
                onClick={() => void handleCopyConsole()}
              >
                {copiedConsole ? <Check size={12} color="var(--status-online)" /> : <Copy size={12} />}
                {copiedConsole ? 'Copied!' : 'Copy Console'}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handleCopyDebugReport()}>
                {copiedDebugReport ? <Check size={12} color="var(--status-online)" /> : <Bug size={12} />}
                {copiedDebugReport ? 'Copied Report!' : 'Copy Debug Report'}
              </button>
              <a
                className="btn btn-sm"
                href={api.getInstanceLogDownloadUrl(detail.id)}
                download={`${detail.slug}-console.log`}
                style={{ textDecoration: 'none' }}
              >
                <Download size={12} /> Download .log
              </a>
            </div>
          </div>

          <div className="terminal-output" aria-live="polite">
            {combinedLogs.length === 0 ? (
              <div style={{ color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 8 }}>
                {isActiveTransition ? (
                  <>
                    <Loader2 size={14} className="spin" />
                    <span>
                      Initializing server setup — live installation and boot logs will stream here momentarily...
                    </span>
                  </>
                ) : (
                  <span>No console output yet. Start the server to stream real-time logs.</span>
                )}
              </div>
            ) : visibleLogs.length === 0 ? (
              <div style={{ color: 'var(--text-muted)' }}>
                No console lines match the current filter ({combinedLogs.length} total line(s)).
              </div>
            ) : (
              visibleLogs.map((entry, idx) => {
                const severity = classifyConsoleLine(entry.line);
                const severityClass =
                  severity === 'error' ? ' terminal-line-error' : severity === 'warn' ? ' terminal-line-warn' : '';
                return (
                  <div key={`${entry.timestamp}-${idx}`} className={`terminal-line${severityClass}`}>
                    <span className="terminal-ts tabular">{entry.timestamp.slice(11, 19)}</span>
                    <span>{entry.line}</span>
                  </div>
                );
              })
            )}
            <div ref={logEndRef} />
          </div>
          <form className="terminal-input-bar" onSubmit={handleSendCommand}>
            <input
              id="console-command-input"
              placeholder={
                isRunning
                  ? 'Send RCON / console command (e.g., list, save-all, mock:join Alex)...'
                  : 'Start the server to send console commands'
              }
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              disabled={!isRunning || busy}
            />
            <button type="submit" className="btn btn-ghost" disabled={!isRunning || busy || !command.trim()}>
              <Send size={14} /> Send
            </button>
          </form>
        </div>
      )}

      {tab === 'config' && (
        <div className="panel panel-body">
          {!isStopped && (
            <div className="alert alert-info">
              {detail.runtime === 'docker'
                ? 'Ports and startup options require stopping the server. RAM changes below can be queued for the next restart, and Docker CPU cap & priority can be adjusted live.'
                : 'Ports and startup options require stopping the server. RAM changes below can be queued for the next restart without interrupting players.'}
            </div>
          )}

          <div className="form-grid">
            <div className="field">
              <label htmlFor="edit-runtime">Execution Runtime</label>
              <select
                id="edit-runtime"
                className="select"
                disabled={!isStopped}
                value={editRuntime}
                onChange={(e) => setEditRuntime(e.target.value as RuntimeKind)}
              >
                {template?.runtimes.docker && <option value="docker">Docker Container</option>}
                {template?.runtimes.native && (
                  <option value="native">Local Native Process (runs directly on this PC)</option>
                )}
              </select>
            </div>

            <div className="field">
              <label htmlFor="edit-ram" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                RAM Cap (GB)
                <PendingRamBadge currentMemoryMb={detail.memoryLimitMb} pendingMemoryMb={detail.pendingMemoryMb} />
              </label>
              <input
                id="edit-ram"
                type="number"
                className="input tabular"
                min={1}
                max={128}
                disabled={!isStopped && !isRunning}
                value={editMemoryGb}
                onChange={(e) => setEditMemoryGb(Number(e.target.value))}
              />
              {isRunning && (
                <RunningRamActions
                  currentMemoryMb={detail.memoryLimitMb}
                  pendingMemoryMb={detail.pendingMemoryMb}
                  draftMemoryGb={editMemoryGb}
                  busy={busy}
                  savingPending={savingPendingRam}
                  applyingNow={increasingRam}
                  onQueueForNextRestart={(targetMb) => void handleQueuePendingRam(targetMb)}
                  onApplyAndRestartNow={(targetMb) => void handleIncreaseRam(targetMb)}
                />
              )}
              {editRuntime === 'docker' &&
                isMinecraftGameId(detail.gameId) &&
                (() => {
                  const effectiveGb =
                    Number.isFinite(editMemoryGb) && editMemoryGb > 0
                      ? editMemoryGb
                      : Math.max(1, Math.round(detail.memoryLimitMb / 1024));
                  const heap = computeDockerMinecraftHeapMb(Math.round(effectiveGb * 1024), detail.gameId);
                  return (
                    <span className="field-hint">
                      Docker JVM: INIT_MEMORY={heap.initHeapMb}M · MAX_MEMORY={heap.maxHeapMb}M ({heap.overheadMb}M
                      off-heap headroom)
                    </span>
                  );
                })()}
            </div>

            {editRuntime === 'native' && (
              <div className="field">
                <label htmlFor="edit-launch-script">Custom Startup Script (optional)</label>
                <input
                  id="edit-launch-script"
                  className="input mono"
                  disabled={!isStopped}
                  placeholder="e.g., startserver.bat or run.bat"
                  value={editLaunchScript}
                  onChange={(e) => setEditLaunchScript(e.target.value)}
                />
              </div>
            )}

            <div className="field" style={{ justifyContent: 'center' }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  disabled={!isStopped}
                  checked={editDiscord}
                  onChange={(e) => setEditDiscord(e.target.checked)}
                />
                <span>Allow temporary Discord boot via /server start</span>
              </label>
              <label className="checkbox-row" style={{ paddingTop: 2 }}>
                <input
                  type="checkbox"
                  disabled={!isStopped}
                  checked={editAutoStart}
                  onChange={(e) => setEditAutoStart(e.target.checked)}
                />
                <span>Auto-start when server PC boots</span>
              </label>
              <label className="checkbox-row" style={{ paddingTop: 2 }}>
                <input
                  type="checkbox"
                  disabled={!isStopped}
                  checked={editAutoRestartOnCrash}
                  onChange={(e) => setEditAutoRestartOnCrash(e.target.checked)}
                />
                <span>Auto-restart on unexpected crash (backoff + 3x/15m loop protection)</span>
              </label>
            </div>

            <div style={{ gridColumn: '1 / -1' }}>
              {editRuntime === 'docker' ? (
                renderDockerCpuAllocationPanel('config')
              ) : (
                <div
                  style={{
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-sm)',
                    padding: '10px 12px',
                    fontSize: 12.5,
                    color: 'var(--text-secondary)',
                  }}
                >
                  CPU core caps and priority weights apply to Docker containers. Switch Execution Runtime to Docker
                  (when available) to control per-server CPU allocation.
                </div>
              )}
            </div>

            {detail.gameId === 'project-zomboid' && (
              <div
                style={{
                  gridColumn: '1 / -1',
                  padding: '12px 14px',
                  borderRadius: 8,
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 10,
                }}
              >
                <div>
                  <strong style={{ fontSize: 13 }}>Steam Workshop Collections &amp; Mods</strong>
                  <p className="muted" style={{ margin: '3px 0 0', fontSize: 12 }}>
                    Import Steam Workshop Collections, reorder mods, toggle Build 42{' '}
                    <code className="mono">\ModID</code> formatting, and manage custom{' '}
                    <code className="mono">Map=</code> folders in the dedicated tab.
                  </p>
                </div>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setTab('zomboid-mods')}>
                  Open Steam Workshop Mods →
                </button>
              </div>
            )}

            {(template?.configFields ?? [])
              .filter(
                (field) =>
                  detail.gameId !== 'project-zomboid' || (field.key !== 'WORKSHOP_ITEMS' && field.key !== 'MOD_IDS')
              )
              .map((field) => (
                <div key={field.key} className="field">
                  <label htmlFor={`edit-${field.key}`}>{field.label}</label>
                  {field.type === 'select' && field.options ? (
                    <select
                      id={`edit-${field.key}`}
                      className="select"
                      disabled={!isStopped}
                      value={String(editConfig[field.key] ?? field.default ?? '')}
                      onChange={(e) => setEditConfig((p) => ({ ...p, [field.key]: e.target.value }))}
                    >
                      {field.options.map((opt) => (
                        <option key={opt} value={opt}>
                          {field.key === 'FACTORIO_EDITION'
                            ? opt === 'expansion'
                              ? 'Space Age DLC (expansion)'
                              : 'Base Game (alpha)'
                            : opt}
                        </option>
                      ))}
                    </select>
                  ) : field.type === 'boolean' ? (
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        disabled={!isStopped}
                        checked={Boolean(editConfig[field.key])}
                        onChange={(e) => setEditConfig((p) => ({ ...p, [field.key]: e.target.checked }))}
                      />
                      <span>Enabled</span>
                    </label>
                  ) : (
                    <input
                      id={`edit-${field.key}`}
                      type={field.type === 'number' ? 'number' : 'text'}
                      className="input"
                      disabled={!isStopped}
                      value={String(editConfig[field.key] ?? '')}
                      onChange={(e) =>
                        setEditConfig((p) => ({
                          ...p,
                          [field.key]: field.type === 'number' ? Number(e.target.value) : e.target.value,
                        }))
                      }
                    />
                  )}
                </div>
              ))}

            {(template?.ports ?? []).map((portSpec) => (
              <div className="field" key={`edit-port-${portSpec.key}`}>
                <label htmlFor={`edit-port-${portSpec.key}`}>
                  {portSpec.label} ({portSpec.protocol.toUpperCase()})
                </label>
                <input
                  id={`edit-port-${portSpec.key}`}
                  type="number"
                  min={1024}
                  max={65535}
                  step={1}
                  className="input tabular"
                  disabled={!isStopped}
                  value={editPorts[portSpec.key] ?? portSpec.defaultPort}
                  onChange={(e) =>
                    setEditPorts((prev) => ({
                      ...prev,
                      [portSpec.key]: Number(e.target.value),
                    }))
                  }
                />
                <span className="field-hint">
                  Default {portSpec.defaultPort}/{portSpec.protocol}
                </span>
              </div>
            ))}
          </div>

          <div
            className="btn-row"
            style={{
              marginTop: 22,
              paddingTop: 16,
              borderTop: '1px solid var(--border-subtle)',
              justifyContent: 'space-between',
            }}
          >
            <button
              className="btn btn-primary"
              disabled={!isStopped || busy}
              onClick={() =>
                runAction(
                  () =>
                    api.updateInstanceConfig(detail.id, {
                      runtime: editRuntime,
                      memoryLimitMb: editMemoryGb * 1024,
                      ports: editPorts,
                      autoStart: editAutoStart,
                      autoRestartOnCrash: editAutoRestartOnCrash,
                      discordEnabled: editDiscord,
                      launchScript: editLaunchScript.trim() || null,
                      config: editConfig,
                      ...(editRuntime === 'docker'
                        ? { cpuLimitCores: editCpuLimitCores, cpuPriority: editCpuPriority }
                        : {}),
                    }),
                  'Configuration saved.'
                )
              }
            >
              <Save size={14} /> Save Changes
            </button>

            <button className="btn btn-danger" disabled={busy} onClick={handleDelete}>
              <Trash2 size={14} /> {detail.externalDir ? 'Unlink Server (Keep Files)' : 'Delete Server'}
            </button>
          </div>
        </div>
      )}

      {tab === 'backups' && (
        <div className="panel panel-body">
          <div style={{ display: 'flex', gap: 10, marginBottom: 18, flexWrap: 'wrap' }}>
            <input
              className="input"
              style={{ maxWidth: 340 }}
              placeholder="Optional snapshot note (e.g., Before boss fight)"
              value={backupNote}
              onChange={(e) => setBackupNote(e.target.value)}
            />
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                const note = backupNote;
                setBackupNote('');
                void runAction(() => api.createBackup(detail.id, note), 'World backup archive created.');
              }}
            >
              <Archive size={14} /> Create Snapshot (.zip)
            </button>
          </div>

          {detail.backups.length === 0 ? (
            <p style={{ color: 'var(--text-secondary)', margin: 0 }}>
              No backups created yet. Backups are saved under <code className="mono">data/backups/{detail.id}</code>.
            </p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Archive</th>
                    <th>Note</th>
                    <th>Size</th>
                    <th>Created</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.backups.map((b) => (
                    <tr key={b.id}>
                      <td className="mono">{b.filename}</td>
                      <td>{b.note || '—'}</td>
                      <td className="tabular">
                        {b.sizeBytes >= 1024 * 1024
                          ? `${(b.sizeBytes / (1024 * 1024)).toFixed(2)} MB`
                          : `${(b.sizeBytes / 1024).toFixed(1)} KB`}
                      </td>
                      <td className="tabular">{new Date(b.createdAt).toLocaleString()}</td>
                      <td>
                        <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
                          <a
                            className="btn btn-sm"
                            href={api.getBackupDownloadUrl(detail.id, b.id)}
                            download={b.filename}
                            style={{ textDecoration: 'none' }}
                            title="Download backup ZIP to your PC"
                          >
                            <Download size={12} /> Download
                          </a>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy}
                            title="Restore this snapshot (auto-creates a safety backup first)"
                            onClick={async () => {
                              const confirmMsg = `Restore "${detail.name}" from backup "${b.filename}"?\n\n${
                                !isStopped ? 'The running server will be saved & stopped first. ' : ''
                              }ServerForge will automatically create a pre-restore safety snapshot before replacing world files.`;
                              const confirmed = onConfirm
                                ? await onConfirm({
                                    title: 'Restore World Backup?',
                                    message: confirmMsg,
                                    confirmLabel: 'Restore Snapshot',
                                    tone: 'primary',
                                  })
                                : window.confirm(confirmMsg);
                              if (!confirmed) return;
                              const ok = await runAction(
                                () => api.restoreBackup(detail.id, b.id),
                                `Restored "${b.filename}" (safety snapshot created before restore).`
                              );
                              if (ok) onToast?.('success', `Restored backup "${b.filename}".`);
                            }}
                          >
                            <RotateCcw size={12} /> Restore
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={busy}
                            title="Delete backup from disk"
                            onClick={async () => {
                              const confirmed = onConfirm
                                ? await onConfirm({
                                    title: 'Delete Backup Archive?',
                                    message: `Permanently delete backup "${b.filename}" from disk?`,
                                    confirmLabel: 'Delete Backup',
                                    tone: 'danger',
                                  })
                                : window.confirm(`Permanently delete backup "${b.filename}"?`);
                              if (!confirmed) return;
                              const ok = await runAction(
                                () => api.deleteBackup(detail.id, b.id),
                                `Deleted backup "${b.filename}".`
                              );
                              if (ok) onToast?.('info', `Deleted backup "${b.filename}".`);
                            }}
                          >
                            <Trash2 size={12} /> Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Scheduled Backups & Retention Policy (Issue #10) */}
          <div className="backup-policy-card">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 12,
                flexWrap: 'wrap',
                gap: 10,
              }}
            >
              <div>
                <h3 style={{ margin: 0, fontSize: 15 }}>Scheduled Auto-Backups &amp; Retention</h3>
                <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  Automatically snapshot this server on a schedule and prune older archives to keep disk usage bounded.
                  {editBackupPolicy.lastAutoBackupAt && (
                    <> Last auto-backup: {new Date(editBackupPolicy.lastAutoBackupAt).toLocaleString()}</>
                  )}
                </p>
              </div>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={editBackupPolicy.enabled}
                  onChange={(e) => setEditBackupPolicy((p) => ({ ...p, enabled: e.target.checked }))}
                />
                <strong>Enable Scheduled Backups</strong>
              </label>
            </div>

            <div className="form-grid">
              <div className="field">
                <label htmlFor="bp-mode">Schedule Cadence</label>
                <select
                  id="bp-mode"
                  className="select"
                  value={editBackupPolicy.scheduleMode}
                  onChange={(e) =>
                    setEditBackupPolicy((p) => ({ ...p, scheduleMode: e.target.value as 'daily' | 'interval' }))
                  }
                >
                  <option value="daily">Daily at specific time</option>
                  <option value="interval">Every N hours</option>
                </select>
              </div>

              {editBackupPolicy.scheduleMode === 'daily' ? (
                <div className="field">
                  <label htmlFor="bp-time">Daily Backup Time (24h HH:MM)</label>
                  <input
                    id="bp-time"
                    type="time"
                    className="input mono"
                    value={editBackupPolicy.dailyTime}
                    onChange={(e) => setEditBackupPolicy((p) => ({ ...p, dailyTime: e.target.value }))}
                  />
                </div>
              ) : (
                <div className="field">
                  <label htmlFor="bp-hours">Interval (Hours)</label>
                  <input
                    id="bp-hours"
                    type="number"
                    className="input tabular"
                    min={1}
                    max={168}
                    value={editBackupPolicy.intervalHours}
                    onChange={(e) => setEditBackupPolicy((p) => ({ ...p, intervalHours: Number(e.target.value) || 1 }))}
                  />
                </div>
              )}

              <div className="field">
                <label htmlFor="bp-max-count">Retention: Keep Last N Backups</label>
                <input
                  id="bp-max-count"
                  type="number"
                  className="input tabular"
                  min={1}
                  max={200}
                  value={editBackupPolicy.maxCount}
                  onChange={(e) => setEditBackupPolicy((p) => ({ ...p, maxCount: Number(e.target.value) || 1 }))}
                />
              </div>

              <div className="field">
                <label htmlFor="bp-max-gb">Retention: Max Total Size (GB, 0 = unlimited)</label>
                <input
                  id="bp-max-gb"
                  type="number"
                  className="input tabular"
                  min={0}
                  max={500}
                  step={0.5}
                  value={editBackupPolicy.maxTotalGb}
                  onChange={(e) => setEditBackupPolicy((p) => ({ ...p, maxTotalGb: Number(e.target.value) || 0 }))}
                />
              </div>

              <div className="field" style={{ justifyContent: 'center' }}>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={editBackupPolicy.onlyWhenRunning}
                    onChange={(e) => setEditBackupPolicy((p) => ({ ...p, onlyWhenRunning: e.target.checked }))}
                  />
                  <span>Only run scheduled backups while server is online</span>
                </label>
              </div>
            </div>

            <div style={{ marginTop: 14 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() =>
                  runAction(
                    () => api.updateBackupPolicy(detail.id, editBackupPolicy),
                    'Backup schedule & retention policy saved.'
                  )
                }
              >
                <Save size={14} /> Save Backup Policy
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === 'files' && <FilesTab instanceId={detail.id} onConfirm={onConfirm} onToast={onToast} />}

      {tab === 'properties' && (
        <MinecraftPropertiesTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          instanceStatus={detail.status}
          onSaved={() => {
            void loadDetail(false);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'connect' && (
        <HowToConnectTab
          detail={detail}
          template={template}
          onGoToNetwork={() => setTab('network')}
          onToast={onToast}
        />
      )}

      {tab === 'network' && (
        <NetworkTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onStartServer={() =>
            void runAction(() => api.startInstance(detail.id, { temporary: false }), 'Server started.')
          }
          onGoToConfig={() => setTab('config')}
          onToast={onToast}
        />
      )}

      {tab === 'mods' && (
        <ModsPluginsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running' || detail.status === 'starting' || detail.status === 'installing'}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {tab === 'version' && (
        <MinecraftVersionTab
          instance={detail}
          onSwitched={async () => {
            await loadDetail(true);
            onGlobalRefresh();
          }}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {tab === 'factorio-settings' && detail.gameId === 'factorio' && (
        <FactorioSettingsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onSaved={() => {
            void loadDetail(false);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'factorio-saves' && detail.gameId === 'factorio' && (
        <FactorioSavesTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onChanged={() => {
            void loadDetail(false);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'factorio-mods' && detail.gameId === 'factorio' && (
        <FactorioModsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onChanged={() => {
            void loadDetail(false);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'satisfactory-settings' && detail.gameId === 'satisfactory' && (
        <SatisfactorySettingsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onChanged={() => {
            void loadDetail(true);
            onGlobalRefresh();
          }}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {tab === 'satisfactory-saves' && detail.gameId === 'satisfactory' && (
        <SatisfactorySavesTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onChanged={() => {
            void loadDetail(false);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'palworld-settings' && detail.gameId === 'palworld' && (
        <PalworldSettingsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onSaved={() => {
            void loadDetail(false);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'palworld-live' && detail.gameId === 'palworld' && (
        <PalworldLiveTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onChanged={() => {
            void loadDetail(false);
            onGlobalRefresh();
          }}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {tab === 'palworld-saves' && detail.gameId === 'palworld' && (
        <PalworldSaveImportTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onImported={() => {
            void loadDetail(false);
            onGlobalRefresh();
          }}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {tab === 'ark-settings' && detail.gameId === 'ark-survival-ascended' && (
        <ArkSettingsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onSaved={() => {
            void loadDetail(true);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'ark-mods' && detail.gameId === 'ark-survival-ascended' && (
        <ArkModsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onChanged={() => {
            void loadDetail(true);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'rimworld-mods' && detail.gameId === 'rimworld-together' && (
        <RimWorldModsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onChanged={() => {
            void loadDetail(true);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'vintagestory-mods' && detail.gameId === 'vintage-story' && (
        <VintageStoryModsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onChanged={() => {
            void loadDetail(true);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'zomboid-mods' && detail.gameId === 'project-zomboid' && (
        <ProjectZomboidModsTab
          instanceId={detail.id}
          isRunning={detail.status === 'running'}
          onChanged={() => {
            void loadDetail(true);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}

      {tab === 'schema-settings' && template?.configFiles && template.configFiles.length > 0 && (
        <SchemaSettingsTab
          key={detail.id}
          instanceId={detail.id}
          configFiles={template.configFiles}
          isRunning={detail.status === 'running'}
          onSaved={() => {
            void loadDetail(false);
            onGlobalRefresh();
          }}
          onToast={onToast}
        />
      )}
    </div>
  );
}
