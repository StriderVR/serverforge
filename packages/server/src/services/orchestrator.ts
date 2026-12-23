import crypto from 'node:crypto';
import dgram from 'node:dgram';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import archiver from 'archiver';
import type {
  BackupPolicy,
  BackupRecord,
  ConnectionModeKind,
  CpuPriority,
  CrashSummary,
  CreateInstanceInput,
  CustomModpackApplyMode,
  CustomModpackApplyResult,
  CustomModpackInstalledInfo,
  GameTemplate,
  HostMetrics,
  ImportServerInput,
  InstanceRuntimeStats,
  InstanceUpdateCheckResult,
  InstanceUpdateResult,
  MinecraftCrashAnalysis,
  MinecraftWorldRegenScope,
  PlayerActivityEvent,
  PublicHostSource,
  RamRecommendation,
  RegenerateMinecraftWorldResponse,
  RuntimeKind,
  ServerFlagInfo,
  ServerInstance,
  ServerLease,
  StartInstanceInput,
  SwitchMinecraftLoaderInput,
  SwitchMinecraftLoaderResult,
  UpdateInstanceConfigInput,
  UpdateInstanceCpuInput,
} from '@serverforge/shared';
import { BackupPolicySchema, formatCpuCoresValue, formatCpuLimitSummary } from '@serverforge/shared';
import type { CatalogService } from '../catalog/catalog-service.js';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import {
  javaTagToMajor,
  parseRequiredJavaFromCrashLogs,
  recommendJavaMajorForMcVersion,
} from '../runtimes/java-helper.js';
import { ConsoleLogBuffer } from '../runtimes/runtime-adapter.js';
import type { RuntimeManager } from '../runtimes/runtime-manager.js';
import {
  checkRimWorldTogetherUpdate,
  resolveRimWorldTogetherRelease,
  writeRimWorldTogetherMetadata,
} from '../runtimes/rimworld-together-helper.js';
import { readWindroseServerDescription, validateValheimPassword } from '../runtimes/steamcmd-helper.js';
import {
  checkVintageStoryUpdate,
  installVintageStoryNative,
  resolveVintageStoryReleaseSpec,
  syncVintageStoryServerConfig,
  writeVintageStoryMetadata,
} from '../runtimes/vintage-story-helper.js';
import { extractZipSafely } from './backup-scheduler.js';
import {
  cleanInstanceGarbage,
  scanInstanceGarbage,
  type CleanupRunResult,
  type CleanupScanResult,
} from './crash-cleanup-service.js';
import { parseCurseForgeUrl, type CurseForgeService } from './curseforge-service.js';
import {
  applyCustomModpackZip,
  deleteStagedModpack,
  getStagedModpacksDir,
  readInstalledCustomModpackInfo,
  readStagedModpackFilename,
  resolveStagedModpackPath,
  STAGED_SOURCE_PREFIX,
} from './custom-modpack-service.js';
import type { DiagnosticsService } from './diagnostics-service.js';
import { getActiveExternalPortSpecs, getInstanceConnectionMode, type FirewallService } from './firewall-service.js';
import { enableRconInServerProperties } from './import-service.js';
import { analyzeMinecraftCrashDir, redactCrashAnalysis } from './minecraft-crash-analyzer.js';
import {
  cleanStaleLoaderArtifacts,
  MinecraftLoaderService,
  parseMinecraftLoaderKind,
} from './minecraft-loader-service.js';
import {
  inspectMinecraftWorld,
  isMinecraftInstance,
  MinecraftPropertiesService,
  wipeMinecraftWorldFiles,
} from './minecraft-properties-service.js';
import type { ModrinthService } from './modrinth-service.js';
import type { NetworkAddressService } from './network-service.js';
import { cancelPendingRamChange, consumePendingRamForBoot, queuePendingRamChange } from './pending-ram-service.js';
import { estimateServerRam, isMinecraftGameId, scanMinecraftDiskSignals } from './ram-advisor.js';
import type { TelemetryService } from './telemetry-service.js';
import type { UpnpService } from './upnp-service.js';

const CRASH_NOISE_PATTERNS = [
  /^\[Native\] Process exited/i,
  /^\[Mock\] Process terminated/i,
  /^\[Watchdog\]/i,
  /^Restarting automatically in\b/i,
  /press\s+Ctrl\s*\+\s*C/i,
  /^Press any key to continue/i,
];

const CRASH_HIGH_SIGNAL_PATTERN =
  /UnsupportedClassVersionError|LinkageError|OutOfMemoryError|Unrecognized VM option|Could not create the Java Virtual Machine|NoClassDefFoundError|ClassNotFoundException|BindException|Address already in use|Failed to bind to port|\bFATAL\b|Exception:|Error:/i;

const PLAYER_LOG_DEDUP_MS = 45_000;

/**
 * Strips ANSI escape sequences (CSI/OSC), orphaned SGR fragments (e.g. `[33m` / `[0m` / `[m`),
 * and Minecraft section-sign formatting codes (`§e`, `§#rrggbb`) so console regex hooks match cleanly.
 */
export function stripConsoleFormatting(line: string): string {
  return line
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\[(?:\d{1,3}(?:;\d{1,3})*)?m/g, '')
    .replace(/§#[0-9a-fA-F]{6}|§[0-9a-fk-orxA-FK-ORX]/g, '')
    .replace(/\r/g, '');
}

/**
 * Selects the most informative crash line from the console tail, skipping generic
 * wrapper exit/restart-prompt chatter and prioritizing real JVM/server errors.
 */
export function extractCrashDetailLine(logTail: string[]): string | undefined {
  const candidates = [...logTail]
    .reverse()
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !CRASH_NOISE_PATTERNS.some((pattern) => pattern.test(line)));

  return candidates.find((line) => CRASH_HIGH_SIGNAL_PATTERN.test(line)) ?? candidates[0];
}

export class GuardrailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuardrailError';
  }
}

export interface WatchdogOptions {
  windowMs?: number;
  maxRestarts?: number;
  baseBackoffMs?: number;
}

export interface InstanceAuditEvent {
  action: 'create' | 'start' | 'stop' | 'backup' | 'say' | 'whitelist' | 'promote_permanent';
  instance: ServerInstance;
  actor: string;
  source: 'web' | 'discord' | 'system';
  summary: string;
}

export interface OrchestratorEvents {
  'console:line': (payload: { instanceId: string; line: string; timestamp: string }) => void;
  'instance:update': (instance: ServerInstance) => void;
  'instance:deleted': (instanceId: string) => void;
  'instance:crash': (payload: { instance: ServerInstance; crash: CrashSummary; channelId: string | null }) => void;
  'instance:audit': (payload: InstanceAuditEvent) => void;
  'player:activity': (payload: PlayerActivityEvent) => void;
  'lease:warning': (payload: {
    lease: ServerLease;
    instance: ServerInstance;
    reason: 'ttl' | 'idle';
    minutesRemaining: number;
  }) => void;
  'lease:expired': (payload: { lease: ServerLease; instance: ServerInstance; reason: 'ttl' | 'idle' }) => void;
}

interface CrashTrackerState {
  timestamps: number[];
  timer?: NodeJS.Timeout;
}

export class ServerOrchestrator extends EventEmitter {
  public readonly logs: ConsoleLogBuffer;
  private readonly statsCache = new Map<string, InstanceRuntimeStats>();
  private readonly intentionalStops = new Set<string>();
  private readonly crashStates = new Map<string, CrashTrackerState>();
  private readonly knownPlayers = new Map<string, Set<string>>();
  private readonly knownPlayerCounts = new Map<string, number | null>();
  private readonly recentLogPlayerEvents = new Map<string, Map<string, { type: 'join' | 'leave'; at: number }>>();
  private readonly peakMemoryMbByInstance = new Map<string, number>();
  private readonly peakPlayersByInstance = new Map<string, number>();
  private readonly overloadTimestampsByInstance = new Map<string, number[]>();
  private readonly oomDetectedByInstance = new Set<string>();
  private readonly liveJoinCodes = new Map<string, string>();
  private readonly windroseFirstBootReloaded = new Set<string>();
  private watchdogWindowMs = 15 * 60_000;
  private watchdogMaxRestarts = 3;
  private watchdogBaseBackoffMs = 10_000;
  private firewall?: FirewallService;
  private upnp?: UpnpService;

  constructor(
    private readonly config: AppConfig,
    private readonly db: AppDatabase,
    private readonly catalog: CatalogService,
    private readonly runtimeManager: RuntimeManager,
    private readonly telemetry: TelemetryService,
    private readonly network?: NetworkAddressService,
    private readonly diagnostics?: DiagnosticsService,
    watchdogOptions?: WatchdogOptions,
    private readonly curseforge?: CurseForgeService,
    private readonly modrinth?: ModrinthService,
    private readonly minecraftLoader: MinecraftLoaderService = new MinecraftLoaderService()
  ) {
    super();
    this.logs = new ConsoleLogBuffer(600, {
      persistDir: path.join(config.logsDir, 'instances'),
    });
    if (watchdogOptions?.windowMs !== undefined) this.watchdogWindowMs = watchdogOptions.windowMs;
    if (watchdogOptions?.maxRestarts !== undefined) this.watchdogMaxRestarts = watchdogOptions.maxRestarts;
    if (watchdogOptions?.baseBackoffMs !== undefined) this.watchdogBaseBackoffMs = watchdogOptions.baseBackoffMs;
    this.runtimeManager.native?.setWindroseFirstBootSyncHook?.(async (instanceId, needsReload) => {
      if (!needsReload || this.windroseFirstBootReloaded.has(instanceId)) return;
      this.windroseFirstBootReloaded.add(instanceId);
      this.appendLog(
        instanceId,
        '[Windrose] Restarting once to apply first-boot settings (Direct IP / password / custom invite code)...'
      );
      await this.restartInstance(instanceId, 'ServerForge');
    });
  }

  attachFirewallService(firewall: FirewallService): void {
    this.firewall = firewall;
    this.runtimeManager.native.setBeforeSpawnHook(async (instance, template, exePath, onLog) => {
      await firewall.ensurePreLaunchRules(instance, template, exePath, onLog);
    });
    this.runtimeManager.docker.setBeforeStartHook(async (instance, template, onLog) => {
      await firewall.ensurePreLaunchRules(instance, template, null, onLog);
    });
  }

  attachUpnpService(upnp: UpnpService): void {
    this.upnp = upnp;
  }

  /** Allows tests to tune crash watchdog backoff & window timings deterministically. */
  configureWatchdog(options: WatchdogOptions): void {
    if (options.windowMs !== undefined) this.watchdogWindowMs = options.windowMs;
    if (options.maxRestarts !== undefined) this.watchdogMaxRestarts = options.maxRestarts;
    if (options.baseBackoffMs !== undefined) this.watchdogBaseBackoffMs = options.baseBackoffMs;
  }

  private cancelPendingCrashRestart(instanceId: string): void {
    const state = this.crashStates.get(instanceId);
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  }

  dispose(): void {
    for (const [id] of this.crashStates) {
      this.cancelPendingCrashRestart(id);
    }
    this.crashStates.clear();
    this.liveJoinCodes.clear();
    this.windroseFirstBootReloaded.clear();
  }

  private slugify(name: string): string {
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'server';

    let candidate = base;
    let suffix = 2;
    while (this.db.getInstanceBySlugOrId(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    return candidate;
  }

  private generateSecret(length = 16): string {
    return crypto.randomBytes(length).toString('base64url').slice(0, length);
  }

  private isTcpPortInUse(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const probe = net.createServer();
      probe.unref();
      probe.once('error', (err: NodeJS.ErrnoException) => {
        resolve(err.code === 'EADDRINUSE' || err.code === 'EACCES');
      });
      probe.once('listening', () => {
        probe.close(() => resolve(false));
      });
      try {
        probe.listen(port, '0.0.0.0');
      } catch {
        resolve(false);
      }
    });
  }

  private isUdpPortInUse(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      sock.unref?.();
      sock.once('error', (err: NodeJS.ErrnoException) => {
        try {
          sock.close();
        } catch {
          // ignore
        }
        resolve(err.code === 'EADDRINUSE' || err.code === 'EACCES');
      });
      sock.once('listening', () => {
        sock.close(() => resolve(false));
      });
      try {
        sock.bind(port, '0.0.0.0');
      } catch {
        try {
          sock.close();
        } catch {
          // ignore
        }
        resolve(false);
      }
    });
  }

  /**
   * Automatically allocates non-overlapping host ports across all configured instances
   * (preserving contiguous `relativeToPrimaryOffset` blocks for games like Ark & Valheim)
   * and returns clear port-offset notices whenever a default port was already claimed.
   */
  allocatePortsWithNotices(
    template: GameTemplate,
    requestedPorts?: Record<string, number>
  ): { ports: Record<string, number>; notices: string[] } {
    const portOwners = new Map<number, string>();
    for (const inst of this.db.listInstances()) {
      for (const p of Object.values(inst.ports)) {
        if (!portOwners.has(p)) {
          portOwners.set(p, inst.name);
        }
      }
    }

    const allocated: Record<string, number> = {};
    const notices: string[] = [];

    const primarySpec = template.ports.find((p) => p.primary);
    const linkedSpecs = template.ports.filter((p) => typeof p.relativeToPrimaryOffset === 'number');
    if (primarySpec && linkedSpecs.length > 0) {
      const maxOffset = Math.max(0, ...linkedSpecs.map((s) => s.relativeToPrimaryOffset!));
      const baseDesired = requestedPorts?.[primarySpec.key] ?? primarySpec.defaultPort;
      let basePort = baseDesired;
      const findBlockConflict = (candidateBase: number): number | null => {
        if (portOwners.has(candidateBase)) return candidateBase;
        for (const spec of linkedSpecs) {
          const target = candidateBase + spec.relativeToPrimaryOffset!;
          if (portOwners.has(target)) return target;
        }
        return null;
      };

      while (findBlockConflict(basePort) !== null && basePort + maxOffset < 65500) {
        basePort += 1;
      }
      if (findBlockConflict(basePort) !== null) {
        throw new Error(`Unable to allocate contiguous free ports starting at "${primarySpec.label}"`);
      }

      if (basePort !== baseDesired) {
        const conflictPort = findBlockConflict(baseDesired) ?? baseDesired;
        const owner = portOwners.get(baseDesired) ?? portOwners.get(conflictPort);
        const hint = primarySpec.alternatePortHint ? ` (alternate hint: ${primarySpec.alternatePortHint})` : '';
        notices.push(
          `${primarySpec.label} auto-offset from ${baseDesired} to ${basePort}/${primarySpec.protocol.toUpperCase()} because ${owner ? `"${owner}"` : 'another server'} already claims port ${conflictPort}${hint}.`
        );
      }

      portOwners.set(basePort, template.name);
      allocated[primarySpec.key] = basePort;

      for (const spec of linkedSpecs) {
        const port = basePort + spec.relativeToPrimaryOffset!;
        const specDesired = requestedPorts?.[spec.key] ?? spec.defaultPort;
        if (port !== specDesired) {
          const owner = portOwners.get(specDesired);
          const hint = spec.alternatePortHint ? ` (alternate hint: ${spec.alternatePortHint})` : '';
          notices.push(
            `${spec.label} auto-offset from ${specDesired} to ${port}/${spec.protocol.toUpperCase()} to stay consecutive with ${primarySpec.label}${owner ? ` ("${owner}" used ${specDesired})` : ''}${hint}.`
          );
        }
        portOwners.set(port, template.name);
        allocated[spec.key] = port;
      }
    }

    for (const portSpec of template.ports) {
      if (allocated[portSpec.key] !== undefined) continue;
      const desired = requestedPorts?.[portSpec.key] ?? portSpec.defaultPort;
      let port = desired;
      while (portOwners.has(port) && port < 65500) {
        port += 1;
      }
      if (portOwners.has(port)) {
        throw new Error(`Unable to allocate a free port for "${portSpec.label}"`);
      }
      if (port !== desired) {
        const owner = portOwners.get(desired);
        const hint = portSpec.alternatePortHint ? ` (alternate hint: ${portSpec.alternatePortHint})` : '';
        notices.push(
          `${portSpec.label} auto-offset from ${desired} to ${port}/${portSpec.protocol.toUpperCase()} because ${owner ? `"${owner}"` : 'another server'} already uses port ${desired}${hint}.`
        );
      }
      portOwners.set(port, template.name);
      allocated[portSpec.key] = port;
    }
    return { ports: allocated, notices };
  }

  /**
   * Automatically allocates non-overlapping host ports across all configured instances.
   */
  allocatePorts(template: GameTemplate, requestedPorts?: Record<string, number>): Record<string, number> {
    return this.allocatePortsWithNotices(template, requestedPorts).ports;
  }

  private buildInitialConfig(
    template: GameTemplate,
    provided: Record<string, string | number | boolean>
  ): Record<string, string | number | boolean> {
    const merged: Record<string, string | number | boolean> = {};
    for (const field of template.configFields) {
      const userVal = provided[field.key];
      if (userVal !== undefined && userVal !== '') {
        merged[field.key] = userVal;
      } else if (field.autoGenerate) {
        merged[field.key] = this.generateSecret(16);
      } else if (field.default !== undefined) {
        merged[field.key] = field.default;
      } else if (field.type === 'boolean') {
        merged[field.key] = false;
      } else {
        merged[field.key] = '';
      }
    }
    if (template.id === 'project-zomboid') {
      for (const extraKey of ['MOD_FORMAT', 'MAP_FOLDERS', 'ZOMBOID_MOD_MANIFEST'] as const) {
        if (provided[extraKey] !== undefined) {
          merged[extraKey] = provided[extraKey];
        }
      }
    }
    return merged;
  }

  getRunningCount(): number {
    return this.db
      .listInstances()
      .filter((i) => i.status === 'running' || i.status === 'starting' || i.status === 'installing').length;
  }

  enrichInstance(instance: ServerInstance): ServerInstance {
    return {
      ...instance,
      activeLease: this.db.getActiveLeaseForInstance(instance.id),
      stats: instance.status === 'running' ? (this.statsCache.get(instance.id) ?? null) : null,
    };
  }

  listInstances(): ServerInstance[] {
    return this.db.listInstances().map((inst) => this.enrichInstance(inst));
  }

  getInstance(idOrSlug: string): ServerInstance | null {
    const inst = this.db.getInstanceBySlugOrId(idOrSlug);
    return inst ? this.enrichInstance(inst) : null;
  }

  getTemplate(gameId: string): GameTemplate | null {
    return this.catalog.getTemplate(gameId);
  }

  getJoinAddressInfo(instance: ServerInstance): {
    joinAddress: string;
    localJoinAddress: string | null;
    publicHost: string;
    publicHostSource: PublicHostSource;
    connectionMode: ConnectionModeKind;
    liveJoinCode: string | null;
    joinCodeLabel: string | null;
  } {
    const template = this.catalog.getTemplate(instance.gameId);
    const primarySpec = template?.ports.find((p) => p.primary) ?? template?.ports[0];
    const port = primarySpec ? instance.ports[primarySpec.key] : Object.values(instance.ports)[0];

    const resolved = this.network
      ? this.network.resolveEffectiveHost()
      : { host: this.db.getSettings(this.config.publicHost).publicHost, source: 'fallback' as PublicHostSource };

    const lanIp = this.network?.getLanIp() ?? null;
    const localJoinAddress = lanIp && lanIp.toLowerCase() !== resolved.host.toLowerCase() ? `${lanIp}:${port}` : null;

    const connectionMode = getInstanceConnectionMode(instance, template);
    let liveJoinCode: string | null = null;
    let joinCodeLabel: string | null = null;

    if (connectionMode === 'invite_code') {
      joinCodeLabel = 'Invite Code';
      liveJoinCode =
        this.liveJoinCodes.get(instance.id) ??
        readWindroseServerDescription(this.getServerContentDir(instance))?.inviteCode ??
        (String(instance.config.INVITE_CODE ?? '').trim() || null);
    } else if (connectionMode === 'crossplay') {
      joinCodeLabel = 'Crossplay Join Code';
      liveJoinCode = this.liveJoinCodes.get(instance.id) ?? null;
    }

    return {
      joinAddress: `${resolved.host}:${port}`,
      localJoinAddress,
      publicHost: resolved.host,
      publicHostSource: resolved.source,
      connectionMode,
      liveJoinCode,
      joinCodeLabel,
    };
  }

  getJoinAddress(instance: ServerInstance): string {
    return this.getJoinAddressInfo(instance).joinAddress;
  }

  createInstance(input: CreateInstanceInput, actor = 'admin', source: 'web' | 'discord' = 'web'): ServerInstance {
    const template = this.catalog.getTemplate(input.gameId);
    if (!template) {
      throw new Error(`Unknown game template: "${input.gameId}"`);
    }

    const settings = this.db.getSettings(this.config.publicHost);
    const defaultRuntime: RuntimeKind =
      this.config.runtimeMode === 'native'
        ? template.runtimes.native
          ? 'native'
          : template.runtimes.preferred
        : this.config.runtimeMode === 'docker'
          ? template.runtimes.docker
            ? 'docker'
            : template.runtimes.preferred
          : settings.defaultRuntime === 'docker' && template.runtimes.docker
            ? 'docker'
            : settings.defaultRuntime === 'native' && template.runtimes.native
              ? 'native'
              : template.runtimes.docker
                ? 'docker'
                : template.runtimes.native
                  ? 'native'
                  : template.runtimes.preferred;
    const runtime: RuntimeKind = input.runtime ?? defaultRuntime;
    if (runtime === 'docker' && !template.runtimes.docker) {
      throw new Error(`Template "${template.name}" does not support Docker runtime.`);
    }
    if (runtime === 'native' && !template.runtimes.native) {
      throw new Error(`Template "${template.name}" does not support Native runtime.`);
    }

    const { ports, notices: portOffsetNotices } = this.allocatePortsWithNotices(template, input.ports);
    const config = this.buildInitialConfig(template, input.config ?? {});
    if (template.id === 'valheim') {
      validateValheimPassword(String(config.SERVER_NAME ?? input.name), String(config.SERVER_PASS ?? ''));
    }
    const memoryLimitMb = input.memoryLimitMb ?? Math.round(template.resources.recommendedRamGb * 1024);
    const cpuLimitCores =
      runtime === 'docker'
        ? input.cpuLimitCores !== undefined
          ? input.cpuLimitCores
          : (settings.defaultCpuLimitCores ?? null)
        : null;
    const cpuPriority: CpuPriority =
      runtime === 'docker' ? (input.cpuPriority ?? settings.defaultCpuPriority ?? 'normal') : 'normal';
    if (runtime === 'docker' && cpuLimitCores != null) {
      const maxCores = this.telemetry.getKnownMaxCpuCores();
      if (cpuLimitCores > maxCores + 0.001) {
        throw new GuardrailError(
          `Requested CPU cap (${formatCpuCoresValue(cpuLimitCores)} cores) exceeds the ${maxCores} logical cores available on this host.`
        );
      }
    }
    const now = new Date().toISOString();

    const instance: ServerInstance = {
      id: crypto.randomUUID(),
      slug: this.slugify(input.name),
      name: input.name.trim(),
      gameId: template.id,
      runtime,
      status: 'stopped',
      ports,
      config,
      memoryLimitMb,
      cpuLimitCores,
      cpuPriority,
      autoStart: input.autoStart ?? false,
      autoRestartOnCrash: input.autoRestartOnCrash ?? true,
      discordEnabled: input.discordEnabled ?? true,
      containerId: null,
      externalDir: null,
      launchScript: null,
      lastError: null,
      lastCrash: null,
      backupPolicy: BackupPolicySchema.parse({}),
      createdAt: now,
      updatedAt: now,
      lastStartedAt: null,
    };

    const instanceDir = this.getInstanceDir(instance.id);
    fs.mkdirSync(instanceDir, { recursive: true });

    this.db.createInstance(instance);
    const offsetDetail = portOffsetNotices.length > 0 ? ` — ${portOffsetNotices.join(' ')}` : '';
    this.db.addAuditLog({
      actor,
      source,
      action: 'instance.create',
      instanceId: instance.id,
      details: `Deployed ${template.name} (${instance.name}) using ${runtime} runtime${offsetDetail}`,
    });

    const enriched = this.enrichInstance(instance);
    this.emit('instance:update', enriched);
    this.emit('instance:audit', {
      action: 'create',
      instance: enriched,
      actor,
      source,
      summary: `Created **${enriched.name}** (${template.name})`,
    });
    return enriched;
  }

  importInstance(input: ImportServerInput, actor = 'admin'): ServerInstance {
    const template = this.catalog.getTemplate(input.gameId);
    if (!template) {
      throw new Error(`Unknown game template: "${input.gameId}"`);
    }

    const resolvedSource = path.resolve(input.folderPath.trim().replace(/^["']|["']$/g, ''));
    if (!fs.existsSync(resolvedSource) || !fs.statSync(resolvedSource).isDirectory()) {
      throw new Error(`Import folder not found: ${resolvedSource}`);
    }

    const id = crypto.randomUUID();
    const mode = input.mode ?? 'link';
    const runtime: RuntimeKind = input.runtime ?? 'native';
    const ports = this.allocatePorts(template, input.ports);
    const config = this.buildInitialConfig(template, input.config ?? {});
    const memoryLimitMb = input.memoryLimitMb ?? Math.round(template.resources.recommendedRamGb * 1024);
    const cpuLimitCores = runtime === 'docker' ? (input.cpuLimitCores ?? null) : null;
    const cpuPriority: CpuPriority = runtime === 'docker' ? (input.cpuPriority ?? 'normal') : 'normal';
    const now = new Date().toISOString();

    let targetServerDir = resolvedSource;
    let externalDir: string | null = resolvedSource;

    if (mode === 'copy') {
      const managedServerDir = path.join(this.getInstanceDir(id), 'server');
      fs.mkdirSync(managedServerDir, { recursive: true });
      fs.cpSync(resolvedSource, managedServerDir, { recursive: true, force: true });
      targetServerDir = managedServerDir;
      externalDir = null;
    } else {
      fs.mkdirSync(this.getInstanceDir(id), { recursive: true });
    }

    // Safely enable RCON inside server.properties for Minecraft servers if requested
    const isMinecraft =
      template.id === 'minecraft' ||
      template.id === 'minecraft-curseforge' ||
      template.id === 'minecraft-modrinth' ||
      template.id === 'minecraft-custom';
    if (isMinecraft && input.enableRcon !== false) {
      const rconPort = ports.rcon ?? 25575;
      const rconPassword = String(config.RCON_PASSWORD || this.generateSecret(16));
      config.RCON_PASSWORD = rconPassword;
      enableRconInServerProperties(targetServerDir, rconPort, rconPassword);
    }

    const instance: ServerInstance = {
      id,
      slug: this.slugify(input.name),
      name: input.name.trim(),
      gameId: template.id,
      runtime,
      status: 'stopped',
      ports,
      config,
      memoryLimitMb,
      cpuLimitCores,
      cpuPriority,
      autoStart: input.autoStart ?? false,
      autoRestartOnCrash: input.autoRestartOnCrash ?? true,
      discordEnabled: input.discordEnabled ?? true,
      containerId: null,
      externalDir,
      launchScript: input.launchScript?.trim() || null,
      lastError: null,
      lastCrash: null,
      backupPolicy: BackupPolicySchema.parse({}),
      createdAt: now,
      updatedAt: now,
      lastStartedAt: null,
    };

    this.db.createInstance(instance);
    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.import',
      instanceId: instance.id,
      details: `Imported ${instance.name} (${mode === 'link' ? `linked to ${resolvedSource}` : 'copied to managed storage'})`,
    });

    const enriched = this.enrichInstance(instance);
    this.emit('instance:update', enriched);
    return enriched;
  }

  updateInstanceConfig(id: string, patch: UpdateInstanceConfigInput, actor = 'admin'): ServerInstance {
    const existing = this.db.getInstanceById(id);
    if (!existing) throw new Error('Server instance not found.');
    if (existing.status === 'running' || existing.status === 'starting') {
      throw new Error('Stop the server before modifying its configuration.');
    }

    const template = this.catalog.getTemplate(existing.gameId);

    let nextRuntime = existing.runtime;
    if (patch.runtime && patch.runtime !== existing.runtime) {
      if (template) {
        if (patch.runtime === 'docker' && !template.runtimes.docker) {
          throw new Error(`Template "${template.name}" does not support Docker runtime.`);
        }
        if (patch.runtime === 'native' && !template.runtimes.native) {
          throw new Error(`Template "${template.name}" does not support Native runtime.`);
        }
      }
      nextRuntime = patch.runtime;
    }

    const nextConfig = patch.config ? { ...existing.config, ...patch.config } : existing.config;
    if (existing.gameId === 'valheim') {
      validateValheimPassword(
        String(nextConfig.SERVER_NAME ?? patch.name ?? existing.name),
        String(nextConfig.SERVER_PASS ?? '')
      );
    }

    const nextPolicy = patch.backupPolicy
      ? BackupPolicySchema.parse({ ...(existing.backupPolicy ?? {}), ...patch.backupPolicy })
      : existing.backupPolicy;

    const nextPorts = patch.ports ? { ...existing.ports, ...patch.ports } : { ...existing.ports };
    if (patch.ports && template) {
      const primarySpec = template.ports.find((p) => p.primary);
      const linkedSpecs = template.ports.filter((p) => typeof p.relativeToPrimaryOffset === 'number');
      if (primarySpec && linkedSpecs.length > 0 && nextPorts[primarySpec.key] !== undefined) {
        const primaryPort = nextPorts[primarySpec.key];
        for (const spec of linkedSpecs) {
          const expected = primaryPort + spec.relativeToPrimaryOffset!;
          if (
            patch.ports[spec.key] !== undefined &&
            patch.ports[spec.key] !== existing.ports[spec.key] &&
            patch.ports[spec.key] !== expected
          ) {
            throw new Error(
              `${template.name} requires "${spec.label}" (${spec.key}) to be ${expected} (primary ${primaryPort} + ${spec.relativeToPrimaryOffset}).`
            );
          }
          nextPorts[spec.key] = expected;
        }
      }
    }

    const portsChanged =
      Object.keys(nextPorts).some((k) => existing.ports[k] !== nextPorts[k]) ||
      Object.keys(existing.ports).some((k) => existing.ports[k] !== nextPorts[k]);

    if (portsChanged) {
      // Prevent duplicate ports within the same server or colliding with another server (#226)
      const seenOwnPorts = new Set<number>();
      for (const [key, port] of Object.entries(nextPorts)) {
        if (seenOwnPorts.has(port)) {
          throw new Error(`Port ${port} is assigned more than once on this server (${key}). Choose distinct ports.`);
        }
        seenOwnPorts.add(port);
      }
      for (const other of this.db.listInstances()) {
        if (other.id === existing.id) continue;
        for (const [otherKey, otherPort] of Object.entries(other.ports)) {
          for (const [key, port] of Object.entries(nextPorts)) {
            if (port === otherPort) {
              throw new Error(
                `Port ${port} (${key}) is already assigned to "${other.name}" (${otherKey}). Choose a different port.`
              );
            }
          }
        }
      }
    }

    const prevMode = getInstanceConnectionMode(existing, template);
    const nextMode = getInstanceConnectionMode({ ...existing, config: nextConfig, ports: nextPorts }, template);
    const connectionModeChanged = prevMode !== nextMode;

    const nextCpuLimitCores =
      nextRuntime === 'docker'
        ? patch.cpuLimitCores !== undefined
          ? patch.cpuLimitCores
          : (existing.cpuLimitCores ?? null)
        : null;
    const nextCpuPriority: CpuPriority =
      nextRuntime === 'docker' ? (patch.cpuPriority ?? existing.cpuPriority ?? 'normal') : 'normal';
    if (nextRuntime === 'docker' && nextCpuLimitCores != null) {
      const maxCores = this.telemetry.getKnownMaxCpuCores();
      if (nextCpuLimitCores > maxCores + 0.001) {
        throw new GuardrailError(
          `Requested CPU cap (${formatCpuCoresValue(nextCpuLimitCores)} cores) exceeds the ${maxCores} logical cores available on this host.`
        );
      }
    }

    const updated = this.db.updateInstance(id, {
      name: patch.name?.trim() || existing.name,
      runtime: nextRuntime,
      memoryLimitMb: patch.memoryLimitMb ?? existing.memoryLimitMb,
      ...(patch.memoryLimitMb !== undefined ? { pendingMemoryMb: null } : {}),
      cpuLimitCores: nextCpuLimitCores,
      cpuPriority: nextCpuPriority,
      ports: nextPorts,
      autoStart: patch.autoStart ?? existing.autoStart,
      autoRestartOnCrash: patch.autoRestartOnCrash ?? existing.autoRestartOnCrash,
      discordEnabled: patch.discordEnabled ?? existing.discordEnabled,
      upnpMode: patch.upnpMode ?? existing.upnpMode,
      launchScript: patch.launchScript !== undefined ? patch.launchScript : existing.launchScript,
      config: nextConfig,
      backupPolicy: nextPolicy,
      lastError: nextRuntime !== existing.runtime ? null : existing.lastError,
      status: nextRuntime !== existing.runtime && existing.status === 'error' ? 'stopped' : existing.status,
    });
    if (!updated) throw new Error('Failed to update instance.');

    if (portsChanged || connectionModeChanged) {
      this.liveJoinCodes.delete(existing.id);
    }
    if ((portsChanged || connectionModeChanged) && this.firewall) {
      void this.firewall.removeInstanceRules(existing, { allowUac: false }).catch(() => {});
    }
    if ((portsChanged || connectionModeChanged) && this.upnp) {
      void this.upnp.unmapInstancePorts(existing.id).catch(() => {});
    }

    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.config',
      instanceId: id,
      details:
        nextRuntime !== existing.runtime
          ? `Switched ${updated.name} runtime from ${existing.runtime} to ${nextRuntime}`
          : `Updated configuration for ${updated.name}`,
    });

    const enriched = this.enrichInstance(updated);
    this.emit('instance:update', enriched);
    return enriched;
  }

  /**
   * Updates an instance's backup schedule & retention policy without requiring a server stop.
   */
  updateBackupPolicy(id: string, patch: Partial<BackupPolicy>, actor = 'admin'): ServerInstance {
    const existing = this.db.getInstanceById(id);
    if (!existing) throw new Error('Server instance not found.');
    const merged = BackupPolicySchema.parse({
      ...(existing.backupPolicy ?? {}),
      ...patch,
    });
    const updated = this.db.updateInstance(id, { backupPolicy: merged });
    if (!updated) throw new Error('Failed to update backup policy.');

    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.backup_policy',
      instanceId: id,
      details: merged.enabled
        ? `Enabled auto-backups (${merged.scheduleMode === 'daily' ? `daily @ ${merged.dailyTime}` : `every ${merged.intervalHours}h`}, keep ${merged.maxCount}${merged.maxTotalGb > 0 ? ` / ${merged.maxTotalGb} GB` : ''})`
        : `Updated backup retention policy (auto-backups disabled, keep ${merged.maxCount})`,
    });

    const enriched = this.enrichInstance(updated);
    this.emit('instance:update', enriched);
    return enriched;
  }

  /**
   * Flags a server instance for Admin review (#232).
   * Once flagged, it cannot be flagged again until an Admin unflags it.
   */
  flagInstance(
    id: string,
    input: { reason: string; flaggedBy: string; flaggedById: string },
    source: 'web' | 'discord' = 'discord'
  ): ServerInstance {
    const existing = this.db.getInstanceById(id);
    if (!existing) throw new Error('Server instance not found.');
    if (existing.flag) {
      throw new GuardrailError(
        `"${existing.name}" is already flagged (reported by ${existing.flag.flaggedBy}) and awaiting Admin review.`
      );
    }
    const cleanReason = input.reason.trim().slice(0, 500);
    if (!cleanReason) {
      throw new Error('A reason is required to flag a server.');
    }
    const flag: ServerFlagInfo = {
      reason: cleanReason,
      flaggedBy: input.flaggedBy.trim() || 'Discord User',
      flaggedById: input.flaggedById.trim() || 'unknown',
      flaggedAt: new Date().toISOString(),
    };
    const updated = this.db.updateInstance(id, { flag });
    if (!updated) throw new Error('Failed to flag server instance.');

    this.db.addAuditLog({
      actor: flag.flaggedBy,
      source,
      action: 'instance.flag',
      instanceId: id,
      details: `Flagged "${updated.name}": ${cleanReason}`,
    });

    const enriched = this.enrichInstance(updated);
    this.emit('instance:update', enriched);
    return enriched;
  }

  /**
   * Clears an active flag on a server instance (Admin-only resolution, #232).
   */
  unflagInstance(id: string, actor = 'admin', source: 'web' | 'discord' = 'web'): ServerInstance {
    const existing = this.db.getInstanceById(id);
    if (!existing) throw new Error('Server instance not found.');
    const updated = this.db.updateInstance(id, { flag: null });
    if (!updated) throw new Error('Failed to unflag server instance.');

    this.db.addAuditLog({
      actor,
      source,
      action: 'instance.unflag',
      instanceId: id,
      details: `Unflagged "${updated.name}"`,
    });

    const enriched = this.enrichInstance(updated);
    this.emit('instance:update', enriched);
    return enriched;
  }

  /**
   * Scans an instance's directory for safe-to-delete crash dumps, stale locks, partial downloads,
   * leftover installers, and old crash reports/logs (#237).
   */
  scanCrashGarbage(id: string): CleanupScanResult {
    const existing = this.db.getInstanceById(id);
    if (!existing) throw new Error('Server instance not found.');
    return scanInstanceGarbage(this.getInstanceDir(id), { autoBootMode: false });
  }

  /**
   * Cleans safe crash & temp garbage for a stopped/errored server instance (#237).
   */
  cleanCrashGarbage(id: string, actor = 'admin'): CleanupRunResult {
    const existing = this.db.getInstanceById(id);
    if (!existing) throw new Error('Server instance not found.');
    if (existing.status === 'running' || existing.status === 'starting' || existing.status === 'installing') {
      throw new Error('Stop the server before cleaning crash and temp files.');
    }
    const result = cleanInstanceGarbage(this.getInstanceDir(id), { autoBootMode: false });
    if (result.removedCount > 0) {
      const mb = (result.reclaimedBytes / (1024 * 1024)).toFixed(2);
      this.db.addAuditLog({
        actor,
        source: 'web',
        action: 'instance.cleanup',
        instanceId: id,
        details: `Cleaned ${result.removedCount} crash/temp file(s) on "${existing.name}" (${mb} MB reclaimed)`,
      });
    }
    return result;
  }

  getInstanceDir(instanceId: string): string {
    return path.join(this.config.instancesDir, instanceId);
  }

  private collectCrashSecrets(instance: ServerInstance): string[] {
    const secrets: string[] = [];
    const sensitiveKeyRe = /(password|passwd|secret|token|api[_-]?key|auth|cookie|credential|private[_-]?key)/i;
    for (const [k, v] of Object.entries(instance.config)) {
      if (sensitiveKeyRe.test(k) && typeof v === 'string' && v.trim().length >= 6) {
        secrets.push(v.trim());
      }
    }
    if (this.config.jwtSecret) secrets.push(this.config.jwtSecret);
    if (this.config.discordToken) secrets.push(this.config.discordToken);
    if (this.config.curseforgeApiKey) secrets.push(this.config.curseforgeApiKey);
    try {
      const settings = this.db.getSettings(this.config.publicHost);
      if (settings.curseforgeApiKey) secrets.push(settings.curseforgeApiKey);
      if (settings.duckdnsToken) secrets.push(settings.duckdnsToken);
      if (settings.discordBotToken) secrets.push(settings.discordBotToken);
      if (settings.githubIssueToken) secrets.push(settings.githubIssueToken);
    } catch {
      // ignore if DB unavailable
    }
    return secrets;
  }

  /**
   * Runs bounded on-demand crash analysis for a Minecraft instance (newest crash-reports/*.txt,
   * bounded <= 64 KB tail of logs/latest.log, and console tail), falling back to persisted lastCrash.analysis.
   */
  analyzeMinecraftCrash(instanceId: string): MinecraftCrashAnalysis | null {
    const inst = this.db.getInstanceById(instanceId);
    if (!inst || !isMinecraftInstance(inst)) return null;
    const serverDir = this.getServerContentDir(inst);
    const consoleTail = this.logs
      .getLines(instanceId)
      .slice(-80)
      .map((entry) => entry.line);
    const extraSecrets = this.collectCrashSecrets(inst);
    const diskAnalysis = analyzeMinecraftCrashDir(serverDir, { consoleTail, extraSecrets });
    if (diskAnalysis) return diskAnalysis;
    if (inst.lastCrash?.analysis) {
      return redactCrashAnalysis(inst.lastCrash.analysis, extraSecrets);
    }
    return null;
  }

  async getHostFreeDiskGb(): Promise<number> {
    try {
      const metrics = await this.telemetry.getHostMetrics(this.getRunningCount());
      return metrics.diskFreeGb;
    } catch {
      return 0;
    }
  }

  async getHostMetrics(): Promise<HostMetrics | null> {
    try {
      return await this.telemetry.getHostMetrics(this.getRunningCount());
    } catch {
      return null;
    }
  }

  private clearPlayerTracking(instanceId: string): void {
    this.knownPlayers.delete(instanceId);
    this.knownPlayerCounts.delete(instanceId);
    this.recentLogPlayerEvents.delete(instanceId);
  }

  private recordRecentLogPlayerEvent(instanceId: string, player: string, type: 'join' | 'leave'): void {
    const now = Date.now();
    let map = this.recentLogPlayerEvents.get(instanceId);
    if (!map) {
      map = new Map();
      this.recentLogPlayerEvents.set(instanceId, map);
    }
    map.set(player.toLowerCase(), { type, at: now });
    // Prune stale entries
    for (const [key, entry] of map.entries()) {
      if (now - entry.at > PLAYER_LOG_DEDUP_MS) {
        map.delete(key);
      }
    }
  }

  private hasRecentLogPlayerEvent(instanceId: string, player: string, type: 'join' | 'leave'): boolean {
    const map = this.recentLogPlayerEvents.get(instanceId);
    if (!map) return false;
    const entry = map.get(player.toLowerCase());
    if (!entry) return false;
    if (Date.now() - entry.at > PLAYER_LOG_DEDUP_MS) {
      map.delete(player.toLowerCase());
      return false;
    }
    return entry.type === type;
  }

  /**
   * Inspects a live server console line against the template's optional `playerEvents`
   * join/leave regexes for near-instant player activity detection (#193).
   */
  public ingestConsolePlayerEvent(instanceId: string, line: string): void {
    const inst = this.db.getInstanceById(instanceId);
    if (!inst || inst.status !== 'running') return;
    const template = this.catalog.getTemplate(inst.gameId);
    const playerEvents = template?.playerEvents;
    if (!playerEvents || (!playerEvents.joinRegex && !playerEvents.leaveRegex)) return;

    const trimmed = stripConsoleFormatting(line).trim();
    if (!trimmed) return;

    let joinedPlayer: string | null = null;
    let leftPlayer: string | null = null;

    if (playerEvents.joinRegex) {
      try {
        const m = trimmed.match(new RegExp(playerEvents.joinRegex));
        if (m?.[1]) joinedPlayer = m[1].trim();
      } catch {
        // Ignore malformed custom regex
      }
    }
    if (!joinedPlayer && playerEvents.leaveRegex) {
      try {
        const m = trimmed.match(new RegExp(playerEvents.leaveRegex));
        if (m?.[1]) leftPlayer = m[1].trim();
      } catch {
        // Ignore malformed custom regex
      }
    }

    if (!joinedPlayer && !leftPlayer) return;

    const currentSet = new Set(this.knownPlayers.get(instanceId) ?? this.statsCache.get(instanceId)?.players ?? []);
    const cachedStats = this.statsCache.get(instanceId);
    const maxPlayers = cachedStats?.maxPlayers ?? (Number(inst.config.MAX_PLAYERS) || null);

    if (joinedPlayer) {
      if (currentSet.has(joinedPlayer)) return;
      currentSet.add(joinedPlayer);
      this.knownPlayers.set(instanceId, currentSet);
      this.knownPlayerCounts.set(instanceId, currentSet.size);
      this.recordRecentLogPlayerEvent(instanceId, joinedPlayer, 'join');
      this.statsCache.set(instanceId, {
        cpuPercent: cachedStats?.cpuPercent ?? 0,
        memoryMb: cachedStats?.memoryMb ?? 0,
        uptimeSeconds: cachedStats?.uptimeSeconds ?? 0,
        maxPlayers,
        playerCount: currentSet.size,
        players: [...currentSet],
        ...(cachedStats?.satisfactory ? { satisfactory: cachedStats.satisfactory } : {}),
      });
      this.emit('player:activity', {
        instanceId,
        instanceName: inst.name,
        joined: [joinedPlayer],
        left: [],
        countDelta: 1,
        playerCount: currentSet.size,
        maxPlayers,
        source: 'log',
      });
      this.emit('instance:update', this.enrichInstance(inst));
      return;
    }

    if (leftPlayer) {
      const existed = currentSet.delete(leftPlayer);
      this.knownPlayers.set(instanceId, currentSet);
      this.knownPlayerCounts.set(instanceId, currentSet.size);
      this.recordRecentLogPlayerEvent(instanceId, leftPlayer, 'leave');
      const nextCount = existed
        ? currentSet.size
        : cachedStats?.playerCount != null
          ? Math.max(0, cachedStats.playerCount - 1)
          : currentSet.size;
      this.statsCache.set(instanceId, {
        cpuPercent: cachedStats?.cpuPercent ?? 0,
        memoryMb: cachedStats?.memoryMb ?? 0,
        uptimeSeconds: cachedStats?.uptimeSeconds ?? 0,
        maxPlayers,
        playerCount: nextCount,
        players: [...currentSet],
        ...(cachedStats?.satisfactory ? { satisfactory: cachedStats.satisfactory } : {}),
      });
      this.emit('player:activity', {
        instanceId,
        instanceName: inst.name,
        joined: [],
        left: [leftPlayer],
        countDelta: -1,
        playerCount: nextCount,
        maxPlayers,
        source: 'log',
      });
      this.emit('instance:update', this.enrichInstance(inst));
    }
  }

  private recordRamPressureFromLog(instanceId: string, rawLine: string): void {
    const clean = stripConsoleFormatting(rawLine);
    if (/OutOfMemoryError|Java heap space/i.test(clean)) {
      this.oomDetectedByInstance.add(instanceId);
    }
    if (/Can't keep up!\s*Is the server overloaded\?/i.test(clean)) {
      const now = Date.now();
      const windowStart = now - 10 * 60_000;
      const list = (this.overloadTimestampsByInstance.get(instanceId) ?? []).filter((t) => t >= windowStart);
      list.push(now);
      this.overloadTimestampsByInstance.set(instanceId, list.slice(-50));
    }
  }

  private ingestConsoleJoinCode(instanceId: string, rawLine: string): void {
    const inst = this.db.getInstanceById(instanceId);
    if (!inst || (inst.gameId !== 'valheim' && inst.gameId !== 'windrose')) return;
    const clean = stripConsoleFormatting(rawLine).trim();
    if (!clean) return;

    let detected: string | null = null;
    if (inst.gameId === 'valheim') {
      const match = clean.match(
        /(?:Session\s+["'][^"']+["']\s+with\s+join\s+code|join\s+code(?:\s+is)?\s*[:=]?)\s*([A-Za-z0-9]{5,16})\b/i
      );
      if (match?.[1]) detected = match[1].trim();
    } else if (inst.gameId === 'windrose') {
      const match =
        clean.match(/\[Windrose\]\s*Detected Invite Code:\s*([A-Za-z0-9_-]{4,32})/i) ??
        clean.match(/\bInvite\s*Code\s*[:=]\s*["']?([A-Za-z0-9_-]{4,32})["']?/i);
      if (match?.[1]) detected = match[1].trim();
    }

    if (detected && this.liveJoinCodes.get(instanceId) !== detected) {
      this.liveJoinCodes.set(instanceId, detected);
      this.emit('instance:update', this.enrichInstance(inst));
    }
  }

  private appendLog(instanceId: string, line: string): void {
    const entry = this.logs.append(instanceId, line);
    this.emit('console:line', { instanceId, line: entry.line, timestamp: entry.timestamp });
    this.recordRamPressureFromLog(instanceId, entry.line);
    this.ingestConsolePlayerEvent(instanceId, entry.line);
    this.ingestConsoleJoinCode(instanceId, entry.line);
  }

  private handleUnexpectedExit(instanceId: string, exitCode: number | null): void {
    if (this.intentionalStops.has(instanceId)) return;

    const cur = this.db.getInstanceById(instanceId);
    if (!cur || cur.status === 'stopping' || cur.status === 'stopped') return;

    this.clearPlayerTracking(instanceId);

    // Exit code 0 without intentional stop = clean in-game shutdown (e.g., admin ran /stop)
    if (exitCode === 0) {
      this.cancelPendingCrashRestart(instanceId);
      this.liveJoinCodes.delete(instanceId);
      if (this.upnp) {
        void this.upnp.unmapInstancePorts(instanceId).catch(() => {});
      }
      this.db.deactivateLeasesForInstance(instanceId);
      this.statsCache.delete(instanceId);
      const stopped = this.db.updateInstance(instanceId, {
        status: 'stopped',
        lastError: null,
      });
      if (stopped) {
        this.emit('instance:update', this.enrichInstance(stopped));
      }
      return;
    }

    const nowMs = Date.now();
    const crashedAt = new Date(nowMs).toISOString();
    const logTail = this.logs
      .getLines(instanceId)
      .slice(-50)
      .map((entry) => entry.line);
    const detailLine = extractCrashDetailLine(logTail);

    const exitLabel = exitCode !== null ? `code ${exitCode}` : 'unexpected signal';
    const baseReason = detailLine
      ? `Server crashed unexpectedly (${exitLabel}): ${detailLine.slice(0, 220)}`
      : `Server crashed unexpectedly (${exitLabel})`;

    // For Minecraft instances, inspect newest crash-reports/*.txt + bounded logs/latest.log + console tail
    let crashAnalysis: MinecraftCrashAnalysis | null = null;
    if (isMinecraftInstance(cur)) {
      try {
        crashAnalysis = analyzeMinecraftCrashDir(this.getServerContentDir(cur), {
          consoleTail: logTail,
          extraSecrets: this.collectCrashSecrets(cur),
        });
      } catch {
        crashAnalysis = null;
      }
    }

    // Detect JVM class-file version mismatch (e.g. class file version 69.0 requiring Java 25)
    // and automatically upgrade JAVA_IMAGE_TAG before recovery restart so it doesn't crash-loop.
    let updatedConfig: Record<string, string | number | boolean> | undefined;
    const neededJava = parseRequiredJavaFromCrashLogs(logTail) ?? crashAnalysis?.requiredJavaMajor ?? null;
    if (
      neededJava !== null &&
      (cur.gameId === 'minecraft-curseforge' || cur.gameId === 'minecraft-custom' || 'JAVA_IMAGE_TAG' in cur.config)
    ) {
      const currentMajor = javaTagToMajor(String(cur.config.JAVA_IMAGE_TAG ?? 'java21'));
      if (neededJava > currentMajor) {
        const nextTag = `java${neededJava}`;
        updatedConfig = { ...cur.config, JAVA_IMAGE_TAG: nextTag };
        this.appendLog(
          instanceId,
          `[Watchdog] Detected Java runtime version mismatch (requires Java ${neededJava}, was Java ${currentMajor}). Automatically switched JAVA_IMAGE_TAG to "${nextTag}" before recovery restart.`
        );
      }
    }

    // Capture any active lease so auto-recovery can restore it cleanly
    const activeLease = this.db.getActiveLeaseForInstance(instanceId);
    const leaseChannelId = activeLease?.channelId ?? null;
    const leaseSnapshot = activeLease
      ? {
          remainingMinutes: Math.max(15, Math.ceil((new Date(activeLease.expiresAt).getTime() - nowMs) / 60_000)),
          idleTimeoutMinutes: activeLease.idleTimeoutMinutes,
          requestedBy: activeLease.requestedBy,
          requestedById: activeLease.requestedById ?? undefined,
          source: activeLease.source,
          channelId: activeLease.channelId ?? undefined,
        }
      : null;

    this.statsCache.delete(instanceId);

    // Update rolling crash-loop window
    let tracker = this.crashStates.get(instanceId);
    if (!tracker) {
      tracker = { timestamps: [] };
      this.crashStates.set(instanceId, tracker);
    }
    this.cancelPendingCrashRestart(instanceId);
    tracker.timestamps = tracker.timestamps.filter((ts) => nowMs - ts <= this.watchdogWindowMs);
    tracker.timestamps.push(nowMs);
    const attemptCount = tracker.timestamps.length;

    const autoRestartEnabled = cur.autoRestartOnCrash !== false;
    const withinBudget = autoRestartEnabled && attemptCount <= this.watchdogMaxRestarts;

    if (withinBudget) {
      const delayMs = this.watchdogBaseBackoffMs * Math.pow(2, attemptCount - 1);
      const nextRestartAt = new Date(nowMs + delayMs).toISOString();
      const crash: CrashSummary = {
        crashedAt,
        exitCode,
        attemptCount,
        maxAttempts: this.watchdogMaxRestarts,
        nextRestartAt,
        halted: false,
        reason: baseReason,
        logTail,
        ...(crashAnalysis ? { analysis: crashAnalysis } : {}),
      };

      const updated = this.db.updateInstance(instanceId, {
        status: 'error',
        lastError: baseReason,
        lastCrash: crash,
        ...(updatedConfig ? { config: updatedConfig } : {}),
      });

      this.appendLog(
        instanceId,
        `[Watchdog] ${baseReason}. Scheduling automatic restart in ${Math.max(1, Math.round(delayMs / 1000))}s (attempt ${attemptCount}/${this.watchdogMaxRestarts})...`
      );
      this.diagnostics?.record({
        level: 'error',
        source: 'runtime',
        instanceId,
        message: `${cur.name}: ${baseReason} (auto-restart ${attemptCount}/${this.watchdogMaxRestarts})`,
        details: logTail.slice(-10).join('\n'),
      });
      this.db.addAuditLog({
        actor: 'Watchdog',
        source: 'system',
        action: 'instance.crash',
        instanceId,
        details: `${baseReason} — scheduling auto-restart ${attemptCount}/${this.watchdogMaxRestarts}`,
      });

      if (updated) {
        const enriched = this.enrichInstance(updated);
        this.emit('instance:update', enriched);
        this.emit('instance:crash', { instance: enriched, crash, channelId: leaseChannelId });
      }

      tracker.timer = setTimeout(() => {
        if (tracker) tracker.timer = undefined;
        void this.executeWatchdogRestart(instanceId, leaseSnapshot, attemptCount);
      }, delayMs);
      tracker.timer.unref?.();
    } else {
      this.db.deactivateLeasesForInstance(instanceId);
      this.liveJoinCodes.delete(instanceId);
      if (this.upnp) {
        void this.upnp.unmapInstancePorts(instanceId).catch(() => {});
      }
      const haltReason = !autoRestartEnabled
        ? `${baseReason} (auto-restart disabled)`
        : `${baseReason} — Crash-loop circuit breaker triggered (${attemptCount} crashes within ${Math.max(1, Math.round(this.watchdogWindowMs / 60_000))}m); auto-restart halted.`;

      const crash: CrashSummary = {
        crashedAt,
        exitCode,
        attemptCount,
        maxAttempts: this.watchdogMaxRestarts,
        nextRestartAt: null,
        halted: true,
        reason: haltReason,
        logTail,
        ...(crashAnalysis ? { analysis: crashAnalysis } : {}),
      };

      const updated = this.db.updateInstance(instanceId, {
        status: 'error',
        lastError: haltReason,
        lastCrash: crash,
        ...(updatedConfig ? { config: updatedConfig } : {}),
      });

      this.appendLog(instanceId, `[Watchdog] ${haltReason}`);
      this.diagnostics?.record({
        level: 'error',
        source: 'runtime',
        instanceId,
        message: `${cur.name}: ${haltReason}`,
        details: logTail.slice(-10).join('\n'),
      });
      this.db.addAuditLog({
        actor: 'Watchdog',
        source: 'system',
        action: 'instance.crash_halted',
        instanceId,
        details: haltReason,
      });

      if (updated) {
        const enriched = this.enrichInstance(updated);
        this.emit('instance:update', enriched);
        this.emit('instance:crash', { instance: enriched, crash, channelId: leaseChannelId });
      }
    }
  }

  private async executeWatchdogRestart(
    instanceId: string,
    leaseSnapshot: {
      remainingMinutes: number;
      idleTimeoutMinutes: number;
      requestedBy: string;
      requestedById?: string;
      source: 'web' | 'discord';
      channelId?: string;
    } | null,
    attemptCount: number
  ): Promise<void> {
    const cur = this.db.getInstanceById(instanceId);
    if (!cur || cur.status !== 'error' || this.intentionalStops.has(instanceId)) {
      return;
    }

    this.appendLog(
      instanceId,
      `[Watchdog] Executing automatic crash recovery restart (attempt ${attemptCount}/${this.watchdogMaxRestarts})...`
    );

    try {
      await this.startInstance(
        instanceId,
        {
          temporary: Boolean(leaseSnapshot),
          durationMinutes: leaseSnapshot?.remainingMinutes,
          idleTimeoutMinutes: leaseSnapshot?.idleTimeoutMinutes,
          requestedBy: leaseSnapshot?.requestedBy ?? 'Watchdog',
          requestedById: leaseSnapshot?.requestedById,
          source: leaseSnapshot?.source ?? 'web',
          channelId: leaseSnapshot?.channelId,
        },
        { isWatchdogRestart: true }
      );
      this.appendLog(instanceId, `[Watchdog] Automatic crash recovery succeeded (attempt ${attemptCount}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendLog(instanceId, `[Watchdog] Automatic restart attempt ${attemptCount} failed: ${msg}`);
      this.diagnostics?.record({
        level: 'error',
        source: 'runtime',
        instanceId,
        message: `${cur.name}: Watchdog auto-restart failed — ${msg}`,
      });
    }
  }

  async startInstance(
    idOrSlug: string,
    input: StartInstanceInput = { temporary: false, source: 'web' },
    internalOpts: { isWatchdogRestart?: boolean } = {}
  ): Promise<ServerInstance> {
    const instance = this.db.getInstanceBySlugOrId(idOrSlug);
    if (!instance) {
      throw new Error(`Server instance "${idOrSlug}" not found.`);
    }
    if (instance.status === 'running' || instance.status === 'starting' || instance.status === 'installing') {
      throw new GuardrailError(`"${instance.name}" is already ${instance.status}.`);
    }

    const template = this.catalog.getTemplate(instance.gameId);
    if (!template) {
      throw new Error(`Game template "${instance.gameId}" is missing.`);
    }

    const settings = this.db.getSettings(this.config.publicHost);

    // Guardrail 1: Concurrency cap
    const runningCount = this.getRunningCount();
    if (runningCount >= settings.maxConcurrentServers) {
      throw new GuardrailError(
        `Concurrent server limit reached (${runningCount}/${settings.maxConcurrentServers} running). Stop another server first.`
      );
    }

    // Guardrail 2: Host RAM availability & committed RAM budget (#227)
    const mem = await this.telemetry.getMemorySnapshot();
    const effectiveMemoryLimitMb = instance.pendingMemoryMb ?? instance.memoryLimitMb;
    const configuredRamGb = Number((effectiveMemoryLimitMb / 1024).toFixed(2));
    const requiredRamGb = Math.max(template.resources.minRamGb, configuredRamGb);
    const usableRamGb = Number((mem.freeGb - settings.hostRamReserveGb).toFixed(2));
    if (usableRamGb + 0.01 < requiredRamGb) {
      throw new GuardrailError(
        `Insufficient free RAM to start "${instance.name}" (${template.name}). Configured for ${requiredRamGb} GB RAM, but only ${Math.max(0, usableRamGb)} GB is available after keeping ${settings.hostRamReserveGb} GB reserved for the OS. Stop another server or lower this server's RAM limit in Configuration.`
      );
    }

    const activeOthers = this.db
      .listInstances()
      .filter(
        (other) =>
          other.id !== instance.id &&
          (other.status === 'running' || other.status === 'starting' || other.status === 'installing')
      );
    const committedRamGb = Number(
      activeOthers.reduce((sum, other) => sum + Math.max(0.5, other.memoryLimitMb / 1024), 0).toFixed(2)
    );
    const usableBudgetGb = Number(Math.max(0, mem.totalGb - settings.hostRamReserveGb).toFixed(2));
    if (mem.totalGb > 0 && committedRamGb + requiredRamGb > usableBudgetGb + 0.01) {
      throw new GuardrailError(
        `Insufficient host RAM budget to start "${instance.name}" (${requiredRamGb} GB). Active servers already allocate ${committedRamGb} GB of your ${usableBudgetGb} GB usable host RAM (${mem.totalGb} GB total minus ${settings.hostRamReserveGb} GB OS reserve). Stop another server or lower RAM limits to avoid OOM disconnects.`
      );
    }

    // Guardrail 2b: Docker CPU core cap & optional OS reserve guardrail
    if (instance.runtime === 'docker') {
      const cpuCheck = await this.evaluateDockerCpuGuardrail({
        cpuLimitCores: instance.cpuLimitCores ?? null,
        excludeInstanceId: instance.id,
        instanceName: instance.name,
        enforceReserve: true,
      });
      if (cpuCheck.warning) {
        this.appendLog(instance.id, `[Guardrail] ${cpuCheck.warning}`);
      }
    }

    // Guardrail 3: Active port conflict check (#226)
    for (const other of activeOthers) {
      for (const [portKey, port] of Object.entries(instance.ports)) {
        for (const [otherKey, otherPort] of Object.entries(other.ports)) {
          if (port === otherPort) {
            throw new GuardrailError(
              `Port conflict: port ${port} (${portKey}) is already in use by active server "${other.name}" (${otherKey}). Change "${instance.name}"'s port in Configuration or stop "${other.name}" first.`
            );
          }
        }
      }
    }

    // Probe active external + internal TCP/UDP host ports for non-mock runtimes (#226)
    if (this.config.runtimeMode !== 'mock') {
      const activeExternal = getActiveExternalPortSpecs(instance, template, { includeOptional: true });
      const internalPorts = template.ports
        .filter((p) => p.internalOnly)
        .map((p) => ({
          key: p.key,
          label: p.label,
          port: instance.ports[p.key] ?? p.defaultPort,
          protocol: p.protocol,
        }));
      const portsToProbe = [...activeExternal, ...internalPorts];

      for (const portSpec of portsToProbe) {
        const hostPort = instance.ports[portSpec.key] ?? portSpec.port;
        if (!hostPort) continue;
        const needTcp = portSpec.protocol === 'tcp' || portSpec.protocol === 'both';
        const needUdp = portSpec.protocol === 'udp' || portSpec.protocol === 'both';

        if (needTcp && (await this.isTcpPortInUse(hostPort))) {
          throw new GuardrailError(
            `Port ${hostPort} (${portSpec.label}) is already in use by another process on this host (TCP). Change "${instance.name}"'s port in Configuration or close the application using port ${hostPort}.`
          );
        }
        if (needUdp && (await this.isUdpPortInUse(hostPort))) {
          throw new GuardrailError(
            `Port ${hostPort} (${portSpec.label}) is already in use by another process on this host (UDP). Change "${instance.name}"'s port in Configuration or close the application using port ${hostPort}.`
          );
        }
      }
    }

    this.cancelPendingCrashRestart(instance.id);
    this.intentionalStops.delete(instance.id);
    if (!internalOpts.isWatchdogRestart) {
      this.crashStates.delete(instance.id);
    }

    const adapter = await this.runtimeManager.resolveAdapter(instance.runtime, (line) =>
      this.appendLog(instance.id, line)
    );
    consumePendingRamForBoot(
      { db: this.db, appendLog: (id, line) => this.appendLog(id, line) },
      instance,
      internalOpts.isWatchdogRestart ? 'Watchdog' : input.requestedBy || 'admin',
      internalOpts.isWatchdogRestart ? 'system' : (input.source ?? 'web')
    );
    const startingInst = this.db.updateInstance(instance.id, {
      status: 'starting',
      lastError: null,
      ...(internalOpts.isWatchdogRestart ? {} : { lastCrash: null }),
    })!;
    this.appendLog(
      instance.id,
      `[ServerForge] Preparing to start "${instance.name}" (${template.name} • ${instance.runtime})...`
    );
    this.emit('instance:update', this.enrichInstance(startingInst));

    // Auto-clean stale lock files (e.g. world/session.lock) and partial downloads before boot (#237)
    try {
      const bootClean = cleanInstanceGarbage(this.getInstanceDir(instance.id), { autoBootMode: true });
      if (bootClean.removedCount > 0) {
        this.appendLog(
          instance.id,
          `[ServerForge] Auto-cleaned ${bootClean.removedCount} stale lock/temp file(s) before boot (${bootClean.removedFiles.join(', ')}).`
        );
      }
    } catch {
      // non-fatal
    }

    try {
      const startRes = await adapter.start(
        startingInst,
        template,
        this.getInstanceDir(instance.id),
        (line) => this.appendLog(instance.id, line),
        (exitCode) => {
          this.handleUnexpectedExit(instance.id, exitCode);
        },
        (nextStatus) => {
          const cur = this.db.getInstanceById(instance.id);
          if (!cur || cur.status === nextStatus) return;
          const updated = this.db.updateInstance(instance.id, { status: nextStatus });
          if (updated) {
            this.emit('instance:update', this.enrichInstance(updated));
          }
        }
      );

      const nowIso = new Date().toISOString();
      const recoveredCrash =
        internalOpts.isWatchdogRestart && startingInst.lastCrash
          ? { ...startingInst.lastCrash, nextRestartAt: null }
          : null;
      const runningInst = this.db.updateInstance(instance.id, {
        status: 'running',
        containerId: startRes.externalId,
        lastStartedAt: nowIso,
        lastError: null,
        lastCrash: recoveredCrash,
      })!;

      // Freshly booted servers start with 0 players; seed tracking baseline so joins before the
      // first 30s query poll are reported instead of suppressed as a restart boot-snapshot (#193).
      this.knownPlayers.set(instance.id, new Set());
      this.knownPlayerCounts.set(instance.id, 0);
      this.recentLogPlayerEvents.delete(instance.id);
      this.peakMemoryMbByInstance.set(instance.id, 0);
      this.peakPlayersByInstance.set(instance.id, 0);
      this.overloadTimestampsByInstance.delete(instance.id);
      this.oomDetectedByInstance.delete(instance.id);

      if (this.upnp && this.upnp.isEnabledForInstance(runningInst)) {
        try {
          const attempts = await this.upnp.mapInstancePorts(runningInst, template);
          for (const a of attempts) {
            this.appendLog(instance.id, `[UPnP] ${a.ok ? 'OK' : 'Warning'}: ${a.message}`);
          }
        } catch (err) {
          this.appendLog(instance.id, `[UPnP] Warning: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (input.temporary) {
        const durationMin = Math.min(input.durationMinutes ?? settings.defaultLeaseMinutes, settings.maxLeaseMinutes);
        const idleMin = input.idleTimeoutMinutes ?? settings.defaultIdleTimeoutMinutes;
        const nowMs = Date.now();
        const lease: ServerLease = {
          id: crypto.randomUUID(),
          instanceId: instance.id,
          requestedBy: input.requestedBy || 'admin',
          requestedById: input.requestedById ?? null,
          source: input.source ?? 'web',
          // Never bind lease alerts back to a player channel (#191)
          channelId: null,
          startedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + durationMin * 60_000).toISOString(),
          maxExpiresAt: new Date(nowMs + settings.maxLeaseMinutes * 60_000).toISOString(),
          idleTimeoutMinutes: idleMin,
          emptySince: null,
          warningSentAt: null,
          active: true,
        };
        this.db.createLease(lease);
      }

      const idleDesc =
        (input.idleTimeoutMinutes ?? settings.defaultIdleTimeoutMinutes) > 0
          ? `auto-stops ${input.idleTimeoutMinutes ?? settings.defaultIdleTimeoutMinutes}m after empty`
          : 'stops at nightly reboot';

      this.db.addAuditLog({
        actor: internalOpts.isWatchdogRestart ? 'Watchdog' : input.requestedBy || 'admin',
        source: internalOpts.isWatchdogRestart ? 'system' : (input.source ?? 'web'),
        action: internalOpts.isWatchdogRestart
          ? 'instance.auto_restart'
          : input.temporary
            ? 'instance.start_temporary'
            : 'instance.start',
        instanceId: instance.id,
        details: internalOpts.isWatchdogRestart
          ? `Auto-restarted ${instance.name} after unexpected crash`
          : input.temporary
            ? `Temp-booted ${instance.name} (${idleDesc})`
            : `Started ${instance.name}`,
      });

      const enriched = this.enrichInstance(runningInst);
      this.emit('instance:update', enriched);
      setTimeout(() => {
        void this.refreshInstanceStats(instance.id).catch(() => {});
      }, 2_000).unref?.();
      if (!internalOpts.isWatchdogRestart) {
        this.emit('instance:audit', {
          action: 'start',
          instance: enriched,
          actor: input.requestedBy || 'admin',
          source: input.source ?? 'web',
          summary: input.temporary ? `Temp-booted **${enriched.name}** (${idleDesc})` : `Started **${enriched.name}**`,
        });
      }
      return enriched;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendLog(instance.id, `[Error] Failed to start: ${msg}`);
      this.diagnostics?.record({
        level: 'error',
        source: 'orchestrator',
        instanceId: instance.id,
        message: `${instance.name}: Failed to start — ${msg}`,
      });
      const errored = this.db.updateInstance(instance.id, {
        status: 'error',
        lastError: msg,
      })!;
      this.emit('instance:update', this.enrichInstance(errored));
      throw err;
    }
  }

  async stopInstance(
    idOrSlug: string,
    actor = 'admin',
    source: 'web' | 'discord' | 'system' = 'web',
    reason?: string
  ): Promise<ServerInstance> {
    const instance = this.db.getInstanceBySlugOrId(idOrSlug);
    if (!instance) {
      throw new Error(`Server instance "${idOrSlug}" not found.`);
    }

    this.cancelPendingCrashRestart(instance.id);
    this.crashStates.delete(instance.id);

    if (instance.status === 'stopped') {
      return this.enrichInstance(instance);
    }

    this.intentionalStops.add(instance.id);
    const template = this.catalog.getTemplate(instance.gameId);
    const stopping = this.db.updateInstance(instance.id, { status: 'stopping' })!;
    this.emit('instance:update', this.enrichInstance(stopping));

    try {
      const adapter = await this.runtimeManager.resolveAdapter(instance.runtime);
      if (template) {
        await adapter.stop(stopping, template, (line) => this.appendLog(instance.id, line));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendLog(instance.id, `[Warning] Stop encountered error: ${msg}`);
      this.diagnostics?.record({
        level: 'warn',
        source: 'orchestrator',
        instanceId: instance.id,
        message: `${instance.name}: Stop encountered warning — ${msg}`,
      });
    } finally {
      this.intentionalStops.delete(instance.id);
    }

    this.db.deactivateLeasesForInstance(instance.id);
    this.statsCache.delete(instance.id);
    this.clearPlayerTracking(instance.id);
    this.liveJoinCodes.delete(instance.id);

    if (this.upnp) {
      try {
        const res = await this.upnp.unmapInstancePorts(instance.id);
        if (res.removed > 0) {
          this.appendLog(instance.id, `[UPnP] Removed ${res.removed} router port mapping(s).`);
        }
      } catch {
        // Non-blocking UPnP cleanup
      }
    }

    const stopped = this.db.updateInstance(instance.id, {
      status: 'stopped',
      lastError: null,
      lastCrash: null,
    })!;

    this.db.addAuditLog({
      actor,
      source,
      action: 'instance.stop',
      instanceId: instance.id,
      details: reason ? `Stopped ${instance.name}: ${reason}` : `Stopped ${instance.name}`,
    });

    const enriched = this.enrichInstance(stopped);
    this.emit('instance:update', enriched);
    if (actor !== 'LeaseReaper') {
      this.emit('instance:audit', {
        action: 'stop',
        instance: enriched,
        actor,
        source,
        summary: reason ? `Stopped **${enriched.name}** (${reason})` : `Stopped **${enriched.name}**`,
      });
    }
    return enriched;
  }

  async restartInstance(idOrSlug: string, actor = 'admin'): Promise<ServerInstance> {
    const existing = this.db.getInstanceBySlugOrId(idOrSlug);
    if (!existing) throw new Error('Server instance not found.');
    const activeLease = this.db.getActiveLeaseForInstance(existing.id);
    await this.stopInstance(existing.id, actor, 'web', 'Restart requested');
    return this.startInstance(existing.id, {
      temporary: Boolean(activeLease),
      durationMinutes: activeLease
        ? Math.max(15, Math.ceil((new Date(activeLease.expiresAt).getTime() - Date.now()) / 60_000))
        : undefined,
      idleTimeoutMinutes: activeLease?.idleTimeoutMinutes,
      requestedBy: activeLease?.requestedBy ?? actor,
      requestedById: activeLease?.requestedById ?? undefined,
      source: activeLease?.source ?? 'web',
    });
  }

  async sendCommand(idOrSlug: string, command: string, actor = 'admin'): Promise<string | null> {
    const instance = this.db.getInstanceBySlugOrId(idOrSlug);
    if (!instance) throw new Error('Server instance not found.');
    if (instance.status !== 'running') {
      throw new Error('Server must be running to send commands.');
    }
    const template = this.catalog.getTemplate(instance.gameId);
    if (!template) throw new Error('Game template not found.');

    const adapter = await this.runtimeManager.resolveAdapter(instance.runtime);
    const reply = await adapter.sendCommand(instance, template, command);
    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.command',
      instanceId: instance.id,
      details: command,
    });
    return reply;
  }

  /**
   * Extends the empty-server idle grace timer on an active temporary boot (#184).
   */
  extendLease(
    instanceIdOrSlug: string,
    extraMinutes: number,
    actor = 'admin',
    source: 'web' | 'discord' = 'web'
  ): ServerLease {
    const instance = this.db.getInstanceBySlugOrId(instanceIdOrSlug);
    if (!instance) throw new Error('Server instance not found.');
    const lease = this.db.getActiveLeaseForInstance(instance.id);
    if (!lease) throw new Error(`"${instance.name}" does not have an active temporary session.`);

    const safeAdd = Math.max(5, Math.min(240, Math.round(extraMinutes || 30)));
    const nextIdleMinutes = Math.min(1440, lease.idleTimeoutMinutes + safeAdd);
    const addedMinutes = nextIdleMinutes - lease.idleTimeoutMinutes;
    if (addedMinutes <= 0) {
      throw new GuardrailError('Idle grace window has already reached the 24-hour maximum.');
    }

    const nextExpiry = new Date(
      Math.max(Date.now(), new Date(lease.expiresAt).getTime()) + addedMinutes * 60_000
    ).toISOString();

    const updated = this.db.updateLease(lease.id, {
      expiresAt: nextExpiry,
      idleTimeoutMinutes: nextIdleMinutes,
      warningSentAt: null,
    })!;

    this.db.addAuditLog({
      actor,
      source,
      action: 'lease.extend',
      instanceId: instance.id,
      details: `Extended idle auto-shutdown grace for ${instance.name} by +${addedMinutes}m (now ${nextIdleMinutes}m empty)`,
    });

    this.emit('instance:update', this.enrichInstance(instance));
    return updated;
  }

  promoteToPermanent(instanceId: string, actor = 'admin', source: 'web' | 'discord' = 'web'): ServerInstance {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) throw new Error('Server instance not found.');
    this.db.deactivateLeasesForInstance(instance.id);
    this.db.addAuditLog({
      actor,
      source,
      action: 'lease.promote_permanent',
      instanceId: instance.id,
      details: `Removed idle auto-shutdown for ${instance.name} (promoted to permanent)`,
    });
    const enriched = this.enrichInstance(instance);
    this.emit('instance:update', enriched);
    this.emit('instance:audit', {
      action: 'promote_permanent',
      instance: enriched,
      actor,
      source,
      summary: `Promoted **${enriched.name}** to permanent (removed idle auto-stop)`,
    });
    return enriched;
  }

  async refreshInstanceStats(instanceId: string): Promise<InstanceRuntimeStats | null> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance || instance.status !== 'running') {
      this.statsCache.delete(instanceId);
      this.clearPlayerTracking(instanceId);
      return null;
    }
    const template = this.catalog.getTemplate(instance.gameId);
    if (!template) return null;

    try {
      const adapter = await this.runtimeManager.resolveAdapter(instance.runtime);
      const stats = await adapter.getStats(instance, template);
      if (stats) {
        const prevCached = this.statsCache.get(instanceId);
        const previousSet = this.knownPlayers.get(instanceId);
        const previousCount = this.knownPlayerCounts.get(instanceId);
        const hasLogPlayerEvents = Boolean(template.playerEvents?.joinRegex || template.playerEvents?.leaveRegex);

        // Preserve log-tracked player counts/names for servers without a live query protocol
        // (e.g. Windrose UE5 -log) or count-only protocols (e.g. Steam A2S_INFO on Valheim/V Rising).
        if (stats.playerCount === null && hasLogPlayerEvents && previousSet !== undefined) {
          stats.players = [...previousSet];
          stats.playerCount = previousSet.size;
        } else if (
          stats.playerCount !== null &&
          stats.playerCount > 0 &&
          (stats.players ?? []).length === 0 &&
          hasLogPlayerEvents &&
          previousSet &&
          previousSet.size > 0
        ) {
          stats.players = [...previousSet].slice(0, stats.playerCount);
        }

        this.statsCache.set(instanceId, stats);

        // Track session peaks for the Smart RAM Advisor (v1.9.4)
        if (stats.memoryMb > (this.peakMemoryMbByInstance.get(instanceId) ?? 0)) {
          this.peakMemoryMbByInstance.set(instanceId, stats.memoryMb);
        }
        if (stats.playerCount !== null && stats.playerCount > (this.peakPlayersByInstance.get(instanceId) ?? 0)) {
          this.peakPlayersByInstance.set(instanceId, stats.playerCount);
        }

        // Unified player activity tracking with boot-snapshot suppression & log-hook dedup (#193)
        const currentNames = Array.from(new Set((stats.players ?? []).map((p) => p.trim()).filter(Boolean)));
        const currentSet = new Set(currentNames);
        const isFirstSnapshot = previousSet === undefined && previousCount === undefined;

        this.knownPlayers.set(instanceId, currentSet);
        if (stats.playerCount !== null) {
          this.knownPlayerCounts.set(instanceId, stats.playerCount);
        }

        if (!isFirstSnapshot) {
          const prevSetSafe = previousSet ?? new Set<string>();
          const hasNamedTracking = currentSet.size > 0 || prevSetSafe.size > 0;
          if (hasNamedTracking) {
            const joined = [...currentSet].filter(
              (p) => !prevSetSafe.has(p) && !this.hasRecentLogPlayerEvent(instanceId, p, 'join')
            );
            const left = [...prevSetSafe].filter(
              (p) => !currentSet.has(p) && !this.hasRecentLogPlayerEvent(instanceId, p, 'leave')
            );
            if (joined.length > 0 || left.length > 0) {
              this.emit('player:activity', {
                instanceId,
                instanceName: instance.name,
                joined,
                left,
                countDelta: joined.length - left.length,
                playerCount: stats.playerCount,
                maxPlayers: stats.maxPlayers,
                source: 'query',
              });
            }
          } else if (
            stats.playerCount !== null &&
            previousCount !== null &&
            previousCount !== undefined &&
            stats.playerCount !== previousCount
          ) {
            // Count-only fallback (e.g. Satisfactory HTTPS API without player usernames)
            this.emit('player:activity', {
              instanceId,
              instanceName: instance.name,
              joined: [],
              left: [],
              countDelta: stats.playerCount - previousCount,
              playerCount: stats.playerCount,
              maxPlayers: stats.maxPlayers,
              source: 'query',
            });
          }
        }

        // Notify listeners (Web UI & Discord Splash Screen) if live players, RAM, or CPU changed
        const memChanged =
          !prevCached ||
          (prevCached.memoryMb === 0 && stats.memoryMb > 0) ||
          Math.abs((prevCached.memoryMb ?? 0) - (stats.memoryMb ?? 0)) >= 16 ||
          Math.abs((prevCached.memoryCacheMb ?? 0) - (stats.memoryCacheMb ?? 0)) >= 64;
        const cpuChanged = !prevCached || Math.abs((prevCached.cpuPercent ?? 0) - (stats.cpuPercent ?? 0)) >= 0.5;
        if (
          !prevCached ||
          prevCached.playerCount !== stats.playerCount ||
          (prevCached.players?.join(',') ?? '') !== currentNames.join(',') ||
          memChanged ||
          cpuChanged
        ) {
          this.emit('instance:update', this.enrichInstance(instance));
        }
      }
      return stats;
    } catch {
      return null;
    }
  }

  /**
   * Estimates recommended RAM allocation for an instance based on installed mods,
   * world size, active/peak players, live RAM/overload/OOM signals, and host RAM headroom.
   */
  async getRamRecommendation(instanceId: string): Promise<RamRecommendation> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) {
      throw new Error(`Server instance "${instanceId}" not found.`);
    }
    const template = this.catalog.getTemplate(instance.gameId);
    const settings = this.db.getSettings(this.config.publicHost);
    const mem = await this.telemetry.getMemorySnapshot();

    const stats = this.statsCache.get(instanceId) ?? null;
    const currentMemoryMb = stats?.memoryMb ?? 0;
    const peakMemoryMb = Math.max(currentMemoryMb, this.peakMemoryMbByInstance.get(instanceId) ?? 0);
    const activePlayers = stats?.playerCount ?? 0;
    const peakPlayers = Math.max(activePlayers, this.peakPlayersByInstance.get(instanceId) ?? 0);

    const now = Date.now();
    const windowStart = now - 10 * 60_000;
    const recentOverloads = (this.overloadTimestampsByInstance.get(instanceId) ?? []).filter((t) => t >= windowStart);
    this.overloadTimestampsByInstance.set(instanceId, recentOverloads);

    const oomFromCrash = Boolean(
      instance.lastCrash &&
        (instance.lastCrash.analysis?.category === 'out_of_memory' ||
          /OutOfMemoryError|Java heap space/i.test(instance.lastCrash.reason))
    );
    const oomDetected = this.oomDetectedByInstance.has(instanceId) || oomFromCrash;

    const serverDir = this.getServerContentDir(instance);
    const diskSignals = scanMinecraftDiskSignals(instance.id, serverDir, template);

    return estimateServerRam({
      gameId: instance.gameId,
      isMinecraft: isMinecraftGameId(instance.gameId),
      currentLimitMb: instance.memoryLimitMb,
      minRamGb: template?.resources.minRamGb ?? 2,
      recommendedRamGb: template?.resources.recommendedRamGb ?? 4,
      currentMemoryMb,
      peakMemoryMb,
      activePlayers,
      peakPlayers,
      modCount: diskSignals.modCount,
      worldSizeMb: diskSignals.worldSizeMb,
      overloadWarningsRecent: recentOverloads.length,
      oomDetected,
      hostTotalGb: mem.totalGb,
      hostRamReserveGb: settings.hostRamReserveGb,
    });
  }

  /**
   * 1-click RAM bump: validates against host RAM limits, updates `memoryLimitMb`,
   * and (if running and `restartIfRunning` is true) gracefully saves and restarts the server.
   */
  async increaseInstanceRam(
    instanceId: string,
    memoryLimitMb: number,
    restartIfRunning = true,
    actor = 'admin'
  ): Promise<{ instance: ServerInstance; restarted: boolean }> {
    const existing = this.db.getInstanceById(instanceId);
    if (!existing) {
      throw new Error(`Server instance "${instanceId}" not found.`);
    }
    const settings = this.db.getSettings(this.config.publicHost);
    const mem = await this.telemetry.getMemorySnapshot();
    const hostSafeMaxMb = Math.max(
      existing.memoryLimitMb,
      Math.floor(Math.max(1, mem.totalGb - settings.hostRamReserveGb)) * 1024
    );
    if (memoryLimitMb > hostSafeMaxMb) {
      throw new GuardrailError(
        `Requested ${(memoryLimitMb / 1024).toFixed(0)} GB exceeds safe host RAM limit (${(hostSafeMaxMb / 1024).toFixed(0)} GB after ${settings.hostRamReserveGb} GB OS reserve).`
      );
    }

    const prevGb = (existing.memoryLimitMb / 1024).toFixed(1);
    const nextGb = (memoryLimitMb / 1024).toFixed(1);
    const wasRunning = existing.status === 'running' || existing.status === 'starting';
    const activeLease = this.db.getActiveLeaseForInstance(instanceId);

    if (wasRunning && restartIfRunning) {
      await this.stopInstance(instanceId, actor, 'web', `Applying new RAM limit (${nextGb} GB)`);
    }

    const updated =
      wasRunning && !restartIfRunning
        ? this.db.updateInstance(instanceId, { memoryLimitMb, pendingMemoryMb: null })!
        : this.updateInstanceConfig(instanceId, { memoryLimitMb }, actor);

    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.increase_ram',
      instanceId,
      details: `Updated RAM limit for ${existing.name}: ${prevGb} GB -> ${nextGb} GB${wasRunning && restartIfRunning ? ' (restarting server)' : ''}`,
    });

    if (wasRunning && restartIfRunning) {
      const restartedInst = await this.startInstance(
        instanceId,
        activeLease
          ? {
              temporary: true,
              idleTimeoutMinutes: activeLease.idleTimeoutMinutes,
              requestedBy: activeLease.requestedBy,
              requestedById: activeLease.requestedById ?? undefined,
              source: activeLease.source,
            }
          : { temporary: false, requestedBy: actor, source: 'web' }
      );
      return { instance: restartedInst, restarted: true };
    }

    this.emit('instance:update', this.enrichInstance(updated));
    return { instance: updated, restarted: false };
  }

  /**
   * Queues a RAM change (`pendingMemoryMb`) to apply automatically on the next restart/start.
   */
  async queuePendingRam(instanceId: string, memoryLimitMb: number, actor = 'admin'): Promise<ServerInstance> {
    const updated = await queuePendingRamChange(
      {
        db: this.db,
        catalog: this.catalog,
        telemetry: this.telemetry,
        publicHost: this.config.publicHost,
        createGuardrailError: (message) => new GuardrailError(message),
      },
      instanceId,
      memoryLimitMb,
      actor
    );
    const enriched = this.enrichInstance(updated);
    this.emit('instance:update', enriched);
    return enriched;
  }

  /**
   * Cancels any queued RAM change (`pendingMemoryMb`) for an instance.
   */
  cancelPendingRam(instanceId: string, actor = 'admin'): ServerInstance {
    const updated = cancelPendingRamChange(this.db, instanceId, actor);
    const enriched = this.enrichInstance(updated);
    this.emit('instance:update', enriched);
    return enriched;
  }

  private async evaluateDockerCpuGuardrail(params: {
    cpuLimitCores: number | null;
    excludeInstanceId?: string;
    instanceName: string;
    enforceReserve: boolean;
  }): Promise<{
    warning: string | null;
    cpuSnap: { hostCores: number; dockerCores: number | null; effectiveCores: number };
    usableBudget: number;
  }> {
    const cpuSnap = await this.telemetry.getCpuSnapshot();
    const settings = this.db.getSettings(this.config.publicHost);
    const usableBudget = Number(Math.max(0.5, cpuSnap.effectiveCores - settings.hostCpuReserveCores).toFixed(2));
    let warning: string | null = null;

    if (params.cpuLimitCores != null) {
      if (params.cpuLimitCores > cpuSnap.effectiveCores + 0.001) {
        throw new GuardrailError(
          `Requested CPU cap (${formatCpuCoresValue(params.cpuLimitCores)} cores) exceeds the ${cpuSnap.effectiveCores} logical cores available to Docker${cpuSnap.dockerCores && cpuSnap.dockerCores < cpuSnap.hostCores ? ` (WSL2/Docker cap on ${cpuSnap.hostCores}-core host)` : ''}.`
        );
      }

      const otherCommitted = this.db
        .listInstances()
        .filter(
          (other) =>
            other.id !== params.excludeInstanceId &&
            other.runtime === 'docker' &&
            (other.status === 'running' || other.status === 'starting' || other.status === 'installing') &&
            typeof other.cpuLimitCores === 'number' &&
            other.cpuLimitCores > 0
        )
        .reduce((sum, other) => sum + (other.cpuLimitCores ?? 0), 0);

      const projectedCommitted = Number((otherCommitted + params.cpuLimitCores).toFixed(2));
      if (params.cpuLimitCores > usableBudget + 0.001) {
        warning = `CPU cap for "${params.instanceName}" (${formatCpuCoresValue(params.cpuLimitCores)} cores) exceeds your ${usableBudget} core usable server budget (${cpuSnap.effectiveCores} available minus ${settings.hostCpuReserveCores} OS reserve).`;
      } else if (projectedCommitted > usableBudget + 0.001) {
        warning = `Starting or capping "${params.instanceName}" (${formatCpuCoresValue(params.cpuLimitCores)} cores) brings committed Docker CPU caps to ${projectedCommitted} cores across your ${usableBudget} core usable budget (${cpuSnap.effectiveCores} available minus ${settings.hostCpuReserveCores} OS reserve).`;
      }

      if (warning && params.enforceReserve && settings.enforceCpuReserveGuardrail) {
        throw new GuardrailError(warning);
      }
    }

    return { warning, cpuSnap, usableBudget };
  }

  async updateInstanceCpuResources(
    idOrSlug: string,
    input: UpdateInstanceCpuInput,
    actor = 'admin'
  ): Promise<{ instance: ServerInstance; appliedLive: boolean; warning: string | null }> {
    const existing = this.db.getInstanceBySlugOrId(idOrSlug);
    if (!existing) {
      throw new Error(`Server instance "${idOrSlug}" not found.`);
    }
    if (existing.runtime !== 'docker') {
      throw new Error(
        `CPU core caps and priority presets require the Docker runtime. "${existing.name}" is currently using Local Native.`
      );
    }
    if (existing.status === 'installing' || existing.status === 'stopping') {
      throw new GuardrailError(`Wait for "${existing.name}" to finish ${existing.status} before changing CPU limits.`);
    }

    const nextCpuLimitCores =
      input.cpuLimitCores !== undefined ? input.cpuLimitCores : (existing.cpuLimitCores ?? null);
    const nextCpuPriority: CpuPriority = input.cpuPriority ?? existing.cpuPriority ?? 'normal';

    const isActive = existing.status === 'running' || existing.status === 'starting';
    const isIncreasingCap =
      nextCpuLimitCores != null && (existing.cpuLimitCores == null || nextCpuLimitCores > existing.cpuLimitCores);
    const { warning } = await this.evaluateDockerCpuGuardrail({
      cpuLimitCores: nextCpuLimitCores,
      excludeInstanceId: existing.id,
      instanceName: existing.name,
      enforceReserve: isActive && isIncreasingCap,
    });

    let appliedLive = false;
    if (isActive) {
      const adapter = await this.runtimeManager.resolveAdapter(existing.runtime);
      if (adapter.updateCpuResources) {
        const res = await adapter.updateCpuResources(
          {
            ...existing,
            cpuLimitCores: nextCpuLimitCores,
            cpuPriority: nextCpuPriority,
          },
          (line) => this.appendLog(existing.id, line)
        );
        appliedLive = res.appliedLive;
      }
    }

    const updated = this.db.updateInstance(existing.id, {
      cpuLimitCores: nextCpuLimitCores,
      cpuPriority: nextCpuPriority,
    });
    if (!updated) {
      throw new Error('Failed to update instance CPU configuration.');
    }

    const prevSummary = formatCpuLimitSummary(existing.cpuLimitCores, existing.cpuPriority);
    const nextSummary = formatCpuLimitSummary(updated.cpuLimitCores, updated.cpuPriority);
    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.cpu',
      instanceId: updated.id,
      details: `Updated CPU for ${updated.name}: ${prevSummary} -> ${nextSummary} (${appliedLive ? 'applied live' : 'saved for next start'})`,
    });

    const enriched = this.enrichInstance(updated);
    this.emit('instance:update', enriched);
    return { instance: enriched, appliedLive, warning };
  }

  private getBackupFilePath(instanceId: string, filename: string): string {
    const backupDir = path.resolve(this.config.backupsDir, instanceId);
    const safeName = path.basename(filename);
    const resolved = path.resolve(backupDir, safeName);
    if (!resolved.startsWith(backupDir + path.sep)) {
      throw new Error('Invalid backup filename.');
    }
    return resolved;
  }

  async createBackup(
    instanceId: string,
    note?: string,
    actor = 'admin',
    options: { source?: 'web' | 'system'; applyRetention?: boolean } = {}
  ): Promise<BackupRecord> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) throw new Error('Server instance not found.');

    const template = this.catalog.getTemplate(instance.gameId);
    if (instance.status === 'running' && template?.lifecycle.saveMethod === 'stdin' && template.lifecycle.saveCommand) {
      try {
        const adapter = await this.runtimeManager.resolveAdapter(instance.runtime);
        await adapter.sendCommand(instance, template, template.lifecycle.saveCommand);
        if (this.runtimeManager.mode !== 'mock') {
          await new Promise((r) => setTimeout(r, 800));
        }
      } catch {
        // Proceed with snapshot even if stdin save command could not be delivered
      }
    }

    const sourceDir = instance.externalDir ? path.resolve(instance.externalDir) : this.getInstanceDir(instance.id);
    const backupDir = path.join(this.config.backupsDir, instance.id);
    fs.mkdirSync(backupDir, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let filename = `${instance.slug}-${stamp}.zip`;
    let outPath = path.join(backupDir, filename);
    if (fs.existsSync(outPath)) {
      filename = `${instance.slug}-${stamp}-${crypto.randomBytes(3).toString('hex')}.zip`;
      outPath = path.join(backupDir, filename);
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const output = fs.createWriteStream(outPath);
        const archive = archiver('zip', { zlib: { level: 6 } });
        output.on('close', () => resolve());
        output.on('error', (err) => reject(err));
        archive.on('error', (err) => reject(err));
        archive.pipe(output);
        if (fs.existsSync(sourceDir)) {
          archive.directory(sourceDir, false);
        }
        void archive.finalize();
      });
    } catch (err) {
      this.diagnostics?.record({
        level: 'error',
        source: 'backup',
        instanceId: instance.id,
        message: `${instance.name}: Backup creation failed — ${err instanceof Error ? err.message : String(err)}`,
      });
      throw err;
    }

    const stat = fs.statSync(outPath);
    const record: BackupRecord = {
      id: crypto.randomUUID(),
      instanceId: instance.id,
      filename,
      sizeBytes: stat.size,
      createdAt: new Date().toISOString(),
      note: note?.trim() || null,
    };

    this.db.createBackupRecord(record);
    this.db.addAuditLog({
      actor,
      source: options.source ?? 'web',
      action: 'instance.backup',
      instanceId: instance.id,
      details: `Created backup ${filename} (${Math.round(stat.size / 1024)} KB)`,
    });
    this.appendLog(instance.id, `[Backup] Created snapshot ${filename} (${Math.round(stat.size / 1024)} KB).`);

    if (options.applyRetention) {
      this.pruneBackups(instance.id, actor, options.source ?? 'system');
    }

    return record;
  }

  getBackupDownload(instanceId: string, backupId: string): { record: BackupRecord; filePath: string } {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) throw new Error('Server instance not found.');
    const record = this.db.getBackupById(backupId);
    if (!record || record.instanceId !== instance.id) {
      throw new Error('Backup not found for this server.');
    }
    const filePath = this.getBackupFilePath(instance.id, record.filename);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Backup archive file "${record.filename}" is missing on disk.`);
    }
    return { record, filePath };
  }

  deleteBackup(instanceId: string, backupId: string, actor = 'admin', source: 'web' | 'system' = 'web'): BackupRecord {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) throw new Error('Server instance not found.');
    const record = this.db.getBackupById(backupId);
    if (!record || record.instanceId !== instance.id) {
      throw new Error('Backup not found for this server.');
    }

    const filePath = this.getBackupFilePath(instance.id, record.filename);
    if (fs.existsSync(filePath)) {
      try {
        fs.rmSync(filePath, { force: true, maxRetries: 3, retryDelay: 150 });
      } catch (err) {
        console.warn(`[Orchestrator] Warning removing backup file ${filePath}:`, err);
      }
    }

    this.db.deleteBackupRecord(record.id);
    this.db.addAuditLog({
      actor,
      source,
      action: 'instance.backup_delete',
      instanceId: instance.id,
      details: `Deleted backup ${record.filename}`,
    });
    return record;
  }

  /**
   * Prunes oldest backups exceeding maxCount or maxTotalGb in the instance's backupPolicy.
   * Always retains at least the newest backup.
   */
  pruneBackups(
    instanceId: string,
    actor = 'Scheduler',
    source: 'web' | 'system' = 'system',
    overrideLimits?: { maxCount?: number; maxTotalBytes?: number }
  ): BackupRecord[] {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) return [];

    const policy = BackupPolicySchema.parse(instance.backupPolicy ?? {});
    const maxCount = Math.max(1, overrideLimits?.maxCount ?? policy.maxCount);
    const maxTotalBytes =
      overrideLimits?.maxTotalBytes !== undefined
        ? overrideLimits.maxTotalBytes
        : policy.maxTotalGb > 0
          ? Math.floor(policy.maxTotalGb * 1024 * 1024 * 1024)
          : 0;

    // listBackups returns newest-first
    const backups = this.db.listBackups(instance.id);
    const deleted: BackupRecord[] = [];
    let keptBytes = 0;

    for (let i = 0; i < backups.length; i++) {
      const b = backups[i];
      const alwaysKeepNewest = i === 0;
      const exceedsCount = i >= maxCount;
      const exceedsSize = maxTotalBytes > 0 && keptBytes + b.sizeBytes > maxTotalBytes;

      if (!alwaysKeepNewest && (exceedsCount || exceedsSize)) {
        try {
          this.deleteBackup(instance.id, b.id, actor, source);
          deleted.push(b);
        } catch {
          // ignore if already removed
        }
      } else {
        keptBytes += b.sizeBytes;
      }
    }

    if (deleted.length > 0) {
      this.appendLog(instance.id, `[Backup] Retention policy pruned ${deleted.length} older backup(s).`);
    }
    return deleted;
  }

  async restoreBackup(
    instanceId: string,
    backupId: string,
    actor = 'admin'
  ): Promise<{ restoredBackup: BackupRecord; safetyBackup: BackupRecord; extractedFiles: number }> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) throw new Error('Server instance not found.');
    const { record: targetBackup, filePath } = this.getBackupDownload(instance.id, backupId);

    // Gracefully stop the server first so files aren't locked or half-written
    if (instance.status !== 'stopped' && instance.status !== 'error') {
      this.appendLog(instance.id, `[Backup] Stopping server before restoring ${targetBackup.filename}...`);
      await this.stopInstance(instance.id, actor, 'web', `Pre-restore stop for ${targetBackup.filename}`);
    }

    // Create automatic pre-restore safety snapshot before touching existing world data
    const safetyBackup = await this.createBackup(
      instance.id,
      `Auto safety backup before restoring ${targetBackup.filename}`,
      actor,
      { source: 'system', applyRetention: false }
    );

    const targetDir = instance.externalDir ? path.resolve(instance.externalDir) : this.getInstanceDir(instance.id);
    const stagingDir = path.join(this.config.backupsDir, `.restore-stage-${instance.id}-${Date.now()}`);

    try {
      fs.mkdirSync(stagingDir, { recursive: true });
      const extractedFiles = extractZipSafely(filePath, stagingDir);

      fs.mkdirSync(targetDir, { recursive: true });
      // Clear current files in targetDir cleanly before copying restored files
      for (const entry of fs.readdirSync(targetDir)) {
        fs.rmSync(path.join(targetDir, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
      for (const entry of fs.readdirSync(stagingDir)) {
        fs.cpSync(path.join(stagingDir, entry), path.join(targetDir, entry), { recursive: true, force: true });
      }

      this.db.addAuditLog({
        actor,
        source: 'web',
        action: 'instance.backup_restore',
        instanceId: instance.id,
        details: `Restored backup ${targetBackup.filename} (${extractedFiles} file(s); safety snapshot: ${safetyBackup.filename})`,
      });
      this.appendLog(
        instance.id,
        `[Backup] Restored ${targetBackup.filename} (${extractedFiles} file(s)). Safety snapshot saved as ${safetyBackup.filename}.`
      );
      return { restoredBackup: targetBackup, safetyBackup, extractedFiles };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.diagnostics?.record({
        level: 'error',
        source: 'backup',
        instanceId: instance.id,
        message: `${instance.name}: Restore failed for ${targetBackup.filename} — ${msg}`,
      });
      throw err;
    } finally {
      try {
        if (fs.existsSync(stagingDir)) {
          fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
        }
      } catch {
        // ignore temp cleanup warning
      }
    }
  }

  async deleteInstance(instanceId: string, actor = 'admin'): Promise<void> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) throw new Error('Server instance not found.');

    this.cancelPendingCrashRestart(instance.id);
    this.crashStates.delete(instance.id);

    if (instance.status !== 'stopped') {
      await this.stopInstance(instance.id, actor, 'web', 'Instance deleted');
    }

    try {
      const adapter = await this.runtimeManager.resolveAdapter(instance.runtime);
      await adapter.remove(instance);
    } catch {
      // Ignore runtime cleanup error if daemon unavailable
    }

    if (this.firewall) {
      try {
        await this.firewall.removeInstanceRules(instance, { allowUac: false });
      } catch {
        // Non-blocking best-effort firewall cleanup
      }
    }
    if (this.upnp) {
      try {
        await this.upnp.unmapInstancePorts(instance.id);
      } catch {
        // Non-blocking best-effort UPnP cleanup
      }
    }

    // Only delete ServerForge-managed directory; NEVER touch a user's linked externalDir!
    const managedDir = this.getInstanceDir(instance.id);
    if (fs.existsSync(managedDir)) {
      try {
        fs.rmSync(managedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      } catch (err) {
        console.warn(`[Orchestrator] Managed folder cleanup warning for ${instance.name}:`, err);
      }
    }

    this.logs.clear(instance.id);
    this.statsCache.delete(instance.id);
    this.clearPlayerTracking(instance.id);
    this.liveJoinCodes.delete(instance.id);
    this.windroseFirstBootReloaded.delete(instance.id);
    this.db.deleteInstance(instance.id);
    this.db.addAuditLog({
      actor,
      source: 'web',
      action: instance.externalDir ? 'instance.unlink' : 'instance.delete',
      instanceId: instance.id,
      details: instance.externalDir
        ? `Unlinked ${instance.name} (preserved original files at ${instance.externalDir})`
        : `Deleted instance ${instance.name}`,
    });
    this.emit('instance:deleted', instance.id);
  }

  listRunningInstances(): ServerInstance[] {
    return this.listInstances().filter(
      (i) => i.status === 'running' || i.status === 'starting' || i.status === 'installing'
    );
  }

  async stopAllRunning(
    actor = 'System',
    source: 'web' | 'discord' | 'system' = 'system',
    reason = 'Shutdown requested'
  ): Promise<string[]> {
    const running = this.listRunningInstances();
    const stoppedIds: string[] = [];
    for (const inst of running) {
      try {
        await this.stopInstance(inst.id, actor, source, reason);
        stoppedIds.push(inst.id);
      } catch (err) {
        console.error(`[Orchestrator] Failed to stop ${inst.name}:`, err);
      }
    }
    return stoppedIds;
  }

  async startAutoStartInstances(skipIds = new Set<string>()): Promise<string[]> {
    const startedIds: string[] = [];
    const candidates = this.listInstances().filter((i) => i.autoStart && i.status === 'stopped' && !skipIds.has(i.id));
    for (const inst of candidates) {
      try {
        await this.startInstance(inst.id, {
          temporary: false,
          requestedBy: 'AutoStart',
          source: 'web',
        });
        startedIds.push(inst.id);
      } catch (err) {
        console.error(`[Orchestrator] Auto-start skipped for ${inst.name}:`, err);
      }
    }
    return startedIds;
  }

  /**
   * Resolves the canonical root folder containing a server instance's actual game files
   * (supports external linked folders, managed native `server/`, and Docker `data/`).
   */
  getServerContentDir(instance: ServerInstance): string {
    if (instance.externalDir) {
      return path.resolve(instance.externalDir);
    }
    const base = this.getInstanceDir(instance.id);
    const subdir = instance.runtime === 'native' ? 'server' : 'data';
    const target = path.join(base, subdir);
    fs.mkdirSync(target, { recursive: true });
    return target;
  }

  async checkInstanceUpdate(instanceId: string): Promise<InstanceUpdateCheckResult> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) throw new Error('Server instance not found.');
    const template = this.catalog.getTemplate(instance.gameId);
    if (!template) throw new Error('Unknown game template.');

    // 1. SteamCMD dedicated servers (Ark, Palworld, Satisfactory)
    if (template.runtimes.native?.installer === 'steamcmd' && template.runtimes.native.steamAppId) {
      const branch =
        template.id === 'satisfactory' && Boolean(instance.config.EXPERIMENTAL)
          ? 'experimental'
          : (template.runtimes.native.steamBeta ?? 'public');
      return {
        supported: true,
        kind: 'steamcmd',
        message: `Ready to run SteamCMD +app_update ${template.runtimes.native.steamAppId} validate (${branch} branch).`,
        updateAvailable: false,
        currentVersionId: null,
        latestVersionId: null,
        latestVersionLabel: null,
        availableVersions: [],
        appId: template.runtimes.native.steamAppId,
        branch,
      };
    }

    // 2. CurseForge modpacks
    if (instance.gameId === 'minecraft-curseforge') {
      const settings = this.db.getSettings(this.config.publicHost);
      const apiKey = settings.curseforgeApiKey || this.config.curseforgeApiKey || '';
      let slug = String(instance.config.CF_SLUG ?? '')
        .trim()
        .toLowerCase();
      const pageUrl = String(instance.config.CF_PAGE_URL ?? '').trim();
      let currentFileId = String(instance.config.CF_FILE_ID ?? '').trim() || null;
      let currentServerPackFileId: string | null = null;

      // Fall back to on-disk metadata saved during native install when CF_FILE_ID wasn't explicitly set
      try {
        const metaPath = path.join(this.getServerContentDir(instance), '.serverforge-modpack.json');
        if (fs.existsSync(metaPath)) {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
            slug?: string;
            fileId?: number | string;
            serverPackFileId?: number | string;
          };
          if (!slug && meta.slug) slug = String(meta.slug).trim().toLowerCase();
          if (!currentFileId && meta.fileId) currentFileId = String(meta.fileId);
          if (meta.serverPackFileId) currentServerPackFileId = String(meta.serverPackFileId);
        }
      } catch {
        // non-fatal
      }

      if (!slug && pageUrl) {
        slug = parseCurseForgeUrl(pageUrl).slug ?? '';
      }
      if (!slug || !this.curseforge || !apiKey) {
        return {
          supported: Boolean(slug),
          kind: 'curseforge',
          message: !slug
            ? 'No CurseForge modpack slug or URL is configured on this server.'
            : 'Configure a CurseForge API key in Settings to check for modpack updates.',
          updateAvailable: false,
          currentVersionId: currentFileId,
          latestVersionId: null,
          latestVersionLabel: null,
          availableVersions: [],
        };
      }

      const match = await this.curseforge.findModpackBySlug(slug, apiKey);
      if (!match) {
        return {
          supported: true,
          kind: 'curseforge',
          message: `Could not locate CurseForge modpack "${slug}".`,
          updateAvailable: false,
          currentVersionId: currentFileId,
          latestVersionId: null,
          latestVersionLabel: null,
          availableVersions: [],
        };
      }

      const files = await this.curseforge.getModpackFiles(match.id, apiKey, 20);
      const installableFiles =
        instance.runtime === 'native' ? files.filter((f) => Boolean(f.serverPackFileId) || f.isServerPack) : files;
      const orderedFiles = installableFiles.length > 0 ? installableFiles : files;
      const latest = orderedFiles[0] ?? null;
      const latestId = latest ? String(latest.id) : null;
      const latestServerPackId = latest?.serverPackFileId ? String(latest.serverPackFileId) : null;
      const matchesLatest = Boolean(
        latestId &&
          ((currentFileId && (currentFileId === latestId || currentFileId === latestServerPackId)) ||
            (currentServerPackFileId &&
              (currentServerPackFileId === latestId || currentServerPackFileId === latestServerPackId)))
      );
      const updateAvailable = Boolean(latestId && !matchesLatest);

      return {
        supported: true,
        kind: 'curseforge',
        message: updateAvailable
          ? `New pack version available for ${match.name}: ${latest?.displayName}`
          : `${match.name} is on the latest tracked version (${latest?.displayName ?? currentFileId}).`,
        updateAvailable,
        currentVersionId: currentFileId,
        latestVersionId: latestId,
        latestVersionLabel: latest?.displayName ?? null,
        availableVersions: orderedFiles.slice(0, 15).map((f) => ({
          id: String(f.id),
          label: f.displayName,
          date: f.fileDate,
          gameVersions: f.gameVersions,
          recommendedJavaTag: f.recommendedJavaTag,
        })),
      };
    }

    // 3. Modrinth modpacks
    if (instance.gameId === 'minecraft-modrinth') {
      const slug = String(instance.config.MR_PROJECT_ID ?? '').trim();
      const currentVersionId = String(instance.config.MR_VERSION_ID ?? '').trim() || null;
      if (!slug || !this.modrinth) {
        return {
          supported: false,
          kind: 'unsupported',
          message: 'No Modrinth modpack slug or project ID configured.',
          updateAvailable: false,
          currentVersionId,
          latestVersionId: null,
          latestVersionLabel: null,
          availableVersions: [],
        };
      }

      const versions = await this.modrinth.getProjectVersions(slug);
      const latest = versions[0] ?? null;
      const updateAvailable = Boolean(latest && (!currentVersionId || latest.id !== currentVersionId));
      return {
        supported: true,
        kind: 'modrinth',
        message: updateAvailable
          ? `New Modrinth version available: ${latest?.name} (${latest?.versionNumber})`
          : 'Modrinth modpack is up to date.',
        updateAvailable,
        currentVersionId,
        latestVersionId: latest?.id ?? null,
        latestVersionLabel: latest ? `${latest.name} (${latest.versionNumber})` : null,
        availableVersions: versions.slice(0, 15).map((v) => ({
          id: v.id,
          label: `${v.name} (${v.versionNumber})`,
          date: v.datePublished,
          gameVersions: v.gameVersions,
          recommendedJavaTag: v.recommendedJavaTag,
        })),
      };
    }

    // 4. Standard Minecraft Java server (Vanilla / Paper / Fabric / Forge / NeoForge)
    if (instance.gameId === 'minecraft') {
      const currentLoader = parseMinecraftLoaderKind(String(instance.config.SERVER_TYPE ?? 'PAPER')) ?? 'PAPER';
      const currentMc = String(instance.config.MC_VERSION ?? 'LATEST').trim() || 'LATEST';
      try {
        const info = await this.minecraftLoader.getLoaderVersions(
          currentLoader,
          currentMc.toUpperCase() === 'LATEST' ? undefined : currentMc
        );
        const latestMc = info.mcVersions[0] ?? null;
        const latestBuild = info.loaderVersions[0] ?? null;
        const currentBuild = String(instance.config.LOADER_VERSION ?? '').trim() || null;
        const mcUpdateAvailable = Boolean(latestMc && currentMc.toUpperCase() !== 'LATEST' && latestMc !== currentMc);
        const buildUpdateAvailable = Boolean(latestBuild && currentBuild && latestBuild !== currentBuild);
        const updateAvailable = mcUpdateAvailable || buildUpdateAvailable;

        return {
          supported: true,
          kind: 'minecraft_loader',
          message: updateAvailable
            ? `New ${currentLoader} release available: Minecraft ${latestMc ?? currentMc}${latestBuild ? ` (build ${latestBuild})` : ''}.`
            : `${currentLoader} (${currentMc}${currentBuild ? ` • build ${currentBuild}` : ''}) is ready — switch loader or Minecraft version anytime in the Version & Updates tab.`,
          updateAvailable,
          currentVersionId: currentMc,
          latestVersionId: latestMc,
          latestVersionLabel: latestMc
            ? `${currentLoader} ${latestMc}${latestBuild ? ` (build ${latestBuild})` : ''}`
            : null,
          availableVersions: info.mcVersions.slice(0, 15).map((ver) => ({
            id: ver,
            label: `${currentLoader} ${ver}`,
            date: '',
            gameVersions: [ver],
            recommendedJavaTag: `java${recommendJavaMajorForMcVersion(ver)}`,
          })),
        };
      } catch (err) {
        return {
          supported: true,
          kind: 'minecraft_loader',
          message: err instanceof Error ? err.message : 'Unable to reach Minecraft loader version API.',
          updateAvailable: false,
          currentVersionId: currentMc,
          latestVersionId: null,
          latestVersionLabel: null,
          availableVersions: [],
        };
      }
    }

    // 5. RimWorld Together (GitHub Releases)
    if (instance.gameId === 'rimworld-together') {
      return checkRimWorldTogetherUpdate(instance, this.getServerContentDir(instance));
    }

    // 6. Vintage Story (Official CDN Releases)
    if (instance.gameId === 'vintage-story') {
      return checkVintageStoryUpdate(instance, this.getServerContentDir(instance));
    }

    return {
      supported: false,
      kind: 'unsupported',
      message: `Automated updates are supported for SteamCMD games, Minecraft Java loaders, CurseForge modpacks, Modrinth modpacks, RimWorld Together, and Vintage Story.`,
      updateAvailable: false,
      currentVersionId: null,
      latestVersionId: null,
      latestVersionLabel: null,
      availableVersions: [],
    };
  }

  /**
   * Safely switches a Minecraft server's loader (Vanilla / Paper / Fabric / Forge / NeoForge)
   * and/or Minecraft version with automatic pre-switch backup, exact JRE upgrade/downgrade,
   * and targeted cleanup of stale loader artifacts (preserving worlds, configs, mods, plugins).
   */
  async switchMinecraftLoader(
    instanceId: string,
    input: SwitchMinecraftLoaderInput,
    actor = 'admin'
  ): Promise<SwitchMinecraftLoaderResult> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) {
      throw new Error('Server instance not found.');
    }
    if (!isMinecraftInstance(instance)) {
      throw new Error('Loader switching is only available for Minecraft instances.');
    }

    const loader = parseMinecraftLoaderKind(input.loader);
    if (!loader) {
      throw new Error('Unsupported Minecraft loader. Expected one of: VANILLA, PAPER, FABRIC, FORGE, NEOFORGE.');
    }

    const rawMcVersion = (input.mcVersion ?? '').trim();
    if (!rawMcVersion) {
      throw new Error('mcVersion is required.');
    }

    const prevLoader = String(instance.config.SERVER_TYPE ?? 'PAPER')
      .trim()
      .toUpperCase();
    const prevMc = String(instance.config.MC_VERSION ?? 'LATEST').trim();

    // 1. Stop gracefully if currently running or starting
    if (instance.status === 'running' || instance.status === 'starting') {
      this.appendLog(
        instance.id,
        `[Loader] Stopping ${instance.name} gracefully before switching to ${loader} ${rawMcVersion}...`
      );
      await this.stopInstance(instance.id, actor, 'web', 'Pre-loader-switch stop');
    }

    // 2. Resolve download metadata & required Java major (validates upstream availability before modifying files)
    const resolved = await this.minecraftLoader.resolveLoaderDownload(
      loader,
      rawMcVersion,
      input.loaderVersion?.trim() || undefined
    );
    const requiredJavaMajor = resolved.requiredJavaMajor;
    const javaTag = `java${requiredJavaMajor}`;

    // 3. Create automatic pre-switch safety backup unless explicitly opted out
    let backupFilename: string | null = null;
    if (input.createBackup !== false) {
      this.appendLog(
        instance.id,
        `[Loader] Creating pre-switch safety backup (${prevLoader} ${prevMc} -> ${loader} ${resolved.mcVersion})...`
      );
      const backup = await this.createBackup(
        instance.id,
        `Pre-switch backup (${prevLoader} ${prevMc} -> ${loader} ${resolved.mcVersion})`,
        actor,
        { source: 'system', applyRetention: false }
      );
      backupFilename = backup.filename;
      this.appendLog(instance.id, `[Loader] Safety backup created: ${backup.filename}`);
    }

    const serverDir = this.getServerContentDir(instance);
    const onLog = (line: string) => this.appendLog(instance.id, line);
    let removedArtifacts: string[] = [];

    const switching = this.db.updateInstance(instance.id, { status: 'installing', lastError: null })!;
    this.emit('instance:update', this.enrichInstance(switching));

    try {
      // 4. Clean stale loader artifacts (native or existing serverDir) while preserving worlds, configs, mods, plugins
      if (instance.runtime === 'native') {
        removedArtifacts = cleanStaleLoaderArtifacts(serverDir);
        if (removedArtifacts.length > 0) {
          onLog(`[Loader] Cleaned stale loader files: ${removedArtifacts.join(', ')}`);
        }

        // Download the resolved server JAR or modloader installer JAR
        onLog(
          `[Loader] Downloading ${resolved.loader} ${resolved.mcVersion}${resolved.loaderVersion ? ` (${resolved.loaderVersion})` : ''} -> ${resolved.filename}...`
        );
        await this.minecraftLoader.downloadResolvedLoader(resolved, serverDir);

        // Execute Forge / NeoForge installer JAR on real native hosts (skip dummy JAR exec in mock mode)
        if (resolved.installerKind === 'modloader_installer' && this.runtimeManager.mode !== 'mock') {
          await this.runtimeManager.native.runMinecraftLoaderInstaller(
            resolved.filename,
            serverDir,
            requiredJavaMajor,
            onLog
          );
        }
      }

      // 5. Persist updated loader, MC version, optional loader build, and exact JAVA_IMAGE_TAG (upgrade OR downgrade)
      const nextConfig: Record<string, string | number | boolean> = {
        ...switching.config,
        SERVER_TYPE: resolved.loader,
        MC_VERSION: resolved.mcVersion,
        JAVA_IMAGE_TAG: javaTag,
      };
      if (resolved.loaderVersion) {
        nextConfig.LOADER_VERSION = resolved.loaderVersion;
      } else {
        delete nextConfig.LOADER_VERSION;
      }

      const updated = this.db.updateInstance(instance.id, {
        status: 'stopped',
        lastError: null,
        config: nextConfig,
      })!;
      const enriched = this.enrichInstance(updated);
      this.emit('instance:update', enriched);

      const summary = `Switched ${instance.name} to ${resolved.loader} ${resolved.mcVersion}${resolved.loaderVersion ? ` (${resolved.loaderVersion})` : ''} with Java ${requiredJavaMajor}${backupFilename ? ` (backup: ${backupFilename})` : ''}.`;
      onLog(`[Loader] ${summary}`);
      this.db.addAuditLog({
        actor,
        source: 'web',
        action: 'instance.minecraft_loader_switch',
        instanceId: instance.id,
        details: `${prevLoader} ${prevMc} -> ${resolved.loader} ${resolved.mcVersion}${resolved.loaderVersion ? ` (${resolved.loaderVersion})` : ''} [Java ${requiredJavaMajor}]${backupFilename ? ` (backup: ${backupFilename})` : ''}`,
      });

      return {
        ok: true,
        instance: enriched,
        loader: resolved.loader,
        mcVersion: resolved.mcVersion,
        loaderVersion: resolved.loaderVersion,
        requiredJavaMajor,
        backupFilename,
        removedArtifacts,
        summary,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errored = this.db.updateInstance(instance.id, {
        status: 'error',
        lastError: `Loader switch failed: ${msg}`,
      })!;
      this.emit('instance:update', this.enrichInstance(errored));
      onLog(`[Loader] Switch failed: ${msg}`);
      throw err;
    }
  }

  async regenerateMinecraftWorld(
    instanceId: string,
    input: {
      scope?: MinecraftWorldRegenScope;
      seed?: string;
      autoStart?: boolean;
    },
    actor = 'admin'
  ): Promise<RegenerateMinecraftWorldResponse> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) throw new Error('Server instance not found.');
    if (!isMinecraftInstance(instance)) {
      throw new Error('World regeneration is only available for Minecraft instances.');
    }

    if (instance.status === 'starting' || instance.status === 'stopping' || instance.status === 'installing') {
      throw new Error(
        `Cannot regenerate world while server is currently ${instance.status}. Wait until the current operation completes.`
      );
    }

    const scope: MinecraftWorldRegenScope = input.scope ?? 'full';
    const autoStart = input.autoStart !== false;
    const scopeLabel = scope === 'nether' ? 'The Nether' : scope === 'end' ? 'The End' : 'full world';

    const wasRunning = instance.status === 'running';
    const activeLease = this.db.getActiveLeaseForInstance(instance.id);
    let stoppedServer = false;

    if (wasRunning) {
      this.appendLog(instance.id, `[World] Stopping ${instance.name} gracefully before regenerating ${scopeLabel}...`);
      await this.stopInstance(instance.id, actor, 'web', `Pre-world-regeneration stop (${scope})`);
      stoppedServer = true;
    }

    const serverDir = this.getServerContentDir(instance);
    const wiped = wipeMinecraftWorldFiles(serverDir, scope);

    const propsService = new MinecraftPropertiesService();
    const existingProps = propsService.read(serverDir, instance);
    let seedUpdated = false;
    let seedValue = existingProps.properties['level-seed'] ?? '';

    if (scope === 'full' && input.seed !== undefined) {
      const cleanSeed = input.seed.replace(/[\r\n]+/g, ' ').trim();
      if (existingProps.exists || cleanSeed.length > 0) {
        const updatedProps = propsService.write(serverDir, instance, {
          properties: { 'level-seed': cleanSeed },
          createIfMissing: cleanSeed.length > 0,
        });
        seedUpdated = true;
        seedValue = updatedProps.properties['level-seed'] ?? cleanSeed;
      }
    }

    const removedSummary =
      wiped.removedPaths.length > 0
        ? `Removed ${wiped.removedPaths.join(', ')}`
        : 'No existing world files needed removal';

    this.appendLog(
      instance.id,
      `[World] Regenerated ${scopeLabel} for "${wiped.worldName}". ${removedSummary}.${wiped.preservedDatapacks ? ' Datapacks preserved.' : ''}${seedUpdated ? ` Seed set to ${seedValue ? `"${seedValue}"` : 'random'}.` : ''}`
    );

    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.minecraft_world_regenerate',
      instanceId: instance.id,
      details: `Regenerated ${scope} world "${wiped.worldName}" (${wiped.removedPaths.join(', ') || 'no existing files'})${seedUpdated ? `; seed=${seedValue || '<random>'}` : ''}${wiped.preservedDatapacks ? '; datapacks preserved' : ''}`,
    });

    let startedServer = false;
    let startErrorMessage = '';
    if (autoStart) {
      this.appendLog(instance.id, `[World] Starting ${instance.name} to generate the new ${scopeLabel}...`);
      try {
        await this.startInstance(instance.id, {
          temporary: Boolean(activeLease),
          durationMinutes: activeLease
            ? Math.max(15, Math.ceil((new Date(activeLease.expiresAt).getTime() - Date.now()) / 60_000))
            : undefined,
          idleTimeoutMinutes: activeLease?.idleTimeoutMinutes,
          requestedBy: activeLease?.requestedBy ?? actor,
          requestedById: activeLease?.requestedById ?? undefined,
          source: activeLease?.source ?? 'web',
        });
        startedServer = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        startErrorMessage = msg;
        this.appendLog(instance.id, `[World] World wiped, but auto-start failed: ${msg}`);
      }
    }

    const latest = this.db.getInstanceById(instance.id) ?? instance;
    const worldInfo = inspectMinecraftWorld(serverDir, latest);

    let message =
      scope === 'nether'
        ? `Nether dimension cleared for "${wiped.worldName}".`
        : scope === 'end'
          ? `The End dimension cleared for "${wiped.worldName}".`
          : `World "${wiped.worldName}" cleared for regeneration${wiped.preservedDatapacks ? ' (datapacks preserved)' : ''}.`;

    if (seedUpdated) {
      message += seedValue ? ` Seed set to "${seedValue}".` : ' Seed cleared for a random world.';
    }
    if (startedServer) {
      message += ' Server is booting to generate the new world.';
    } else if (autoStart && startErrorMessage) {
      message += ` Auto-start failed: ${startErrorMessage}`;
    } else {
      message += ' Start the server to generate the new world.';
    }

    return {
      ok: true,
      scope,
      worldName: wiped.worldName,
      removedPaths: wiped.removedPaths,
      preservedDatapacks: wiped.preservedDatapacks,
      seedUpdated,
      seedValue,
      stoppedServer,
      startedServer,
      message,
      worldInfo,
    };
  }

  async updateInstance(
    instanceId: string,
    options: {
      createBackup?: boolean;
      targetVersionId?: string;
      restartIfRunning?: boolean;
    } = {},
    actor = 'admin'
  ): Promise<InstanceUpdateResult> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) throw new Error('Server instance not found.');
    const template = this.catalog.getTemplate(instance.gameId);
    if (!template) throw new Error('Unknown game template.');

    const isSteamCmd = Boolean(
      template.runtimes.native?.installer === 'steamcmd' && template.runtimes.native.steamAppId
    );
    const isCurseForge = instance.gameId === 'minecraft-curseforge';
    const isModrinth = instance.gameId === 'minecraft-modrinth';
    const isStandardMinecraft = instance.gameId === 'minecraft';
    const isRimWorldTogether = instance.gameId === 'rimworld-together';
    const isVintageStory = instance.gameId === 'vintage-story';

    if (!isSteamCmd && !isCurseForge && !isModrinth && !isStandardMinecraft && !isRimWorldTogether && !isVintageStory) {
      throw new Error(`One-click update is not supported for "${template.name}".`);
    }

    if (isStandardMinecraft) {
      const activeLease = this.db.getActiveLeaseForInstance(instance.id);
      const wasRunning = instance.status === 'running' || instance.status === 'starting';
      const shouldRestart = options.restartIfRunning !== false && wasRunning;
      const currentLoader = parseMinecraftLoaderKind(String(instance.config.SERVER_TYPE ?? 'PAPER')) ?? 'PAPER';
      const targetMc =
        options.targetVersionId?.trim() || String(instance.config.MC_VERSION ?? 'LATEST').trim() || 'LATEST';
      const result = await this.switchMinecraftLoader(
        instance.id,
        {
          loader: currentLoader,
          mcVersion: targetMc,
          createBackup: options.createBackup !== false,
        },
        actor
      );
      let restarted = false;
      if (shouldRestart) {
        const remainingMin = activeLease
          ? Math.max(15, Math.round((new Date(activeLease.expiresAt).getTime() - Date.now()) / 60_000))
          : undefined;
        await this.startInstance(instance.id, {
          temporary: Boolean(activeLease),
          durationMinutes: remainingMin,
          idleTimeoutMinutes: activeLease?.idleTimeoutMinutes,
          requestedBy: activeLease?.requestedBy ?? actor,
          requestedById: activeLease?.requestedById ?? undefined,
          source: activeLease?.source === 'discord' ? 'discord' : 'web',
          channelId: activeLease?.channelId ?? undefined,
        });
        restarted = true;
      }
      return {
        ok: true,
        kind: 'minecraft_loader',
        summary: result.summary,
        backupCreated: result.backupFilename,
        restarted,
        newVersionId: result.mcVersion,
      };
    }

    const activeLease = this.db.getActiveLeaseForInstance(instance.id);
    const wasRunning = instance.status === 'running' || instance.status === 'starting';
    const shouldRestart = options.restartIfRunning !== false && wasRunning;
    let backupFilename: string | null = null;

    if (wasRunning) {
      this.appendLog(instance.id, `[Update] Stopping ${instance.name} gracefully before updating...`);
      await this.stopInstance(instance.id, actor, 'web', 'Pre-update stop');
    }

    if (options.createBackup !== false) {
      this.appendLog(instance.id, `[Update] Creating automatic pre-update safety backup...`);
      const backup = await this.createBackup(instance.id, 'Automatic pre-update safety backup', actor, {
        source: 'system',
        applyRetention: false,
      });
      backupFilename = backup.filename;
      this.appendLog(instance.id, `[Update] Safety backup saved: ${backup.filename}`);
    }

    const installing = this.db.updateInstance(instance.id, { status: 'installing', lastError: null })!;
    this.emit('instance:update', this.enrichInstance(installing));

    const serverDir = this.getServerContentDir(installing);
    const onLog = (line: string) => this.appendLog(instance.id, line);

    try {
      let kind: 'steamcmd' | 'curseforge' | 'modrinth' | 'github_release' | 'vintagestory_cdn';
      let summary = '';
      let newVersionId: string | null = null;

      if (isVintageStory) {
        kind = 'vintagestory_cdn';
        const requestedVersion = options.targetVersionId?.trim() || undefined;
        const nextConfig: Record<string, string | number | boolean> = { ...installing.config };
        if (requestedVersion) {
          nextConfig.VS_VERSION = requestedVersion.toLowerCase() === 'latest' ? '' : requestedVersion;
        }
        const release = resolveVintageStoryReleaseSpec(nextConfig);
        const targetInstance = this.db.updateInstance(instance.id, { config: nextConfig }) ?? {
          ...installing,
          config: nextConfig,
        };

        if (this.runtimeManager.mode === 'mock') {
          const installedVersion = release.requestedVersion ?? '1.22.7';
          onLog(`[Vintage Story] (Mock) Updated server to v${installedVersion} (${release.channel}).`);
          writeVintageStoryMetadata(serverDir, {
            installedVersion,
            installedAt: new Date().toISOString(),
            channel: release.channel,
            assetName: 'mock',
          });
          newVersionId = installedVersion;
          summary = `Updated Vintage Story to v${installedVersion} (mock mode).`;
        } else if (targetInstance.runtime === 'docker') {
          const pulledImage = await this.runtimeManager.docker.pullImageForUpdate(targetInstance, template, onLog);
          const installedVersion = release.requestedVersion ?? release.dockerTag;
          if (/^[0-9]+\.[0-9]+\.[0-9]+/.test(installedVersion)) {
            writeVintageStoryMetadata(serverDir, {
              installedVersion,
              installedAt: new Date().toISOString(),
              channel: release.channel,
              assetName: pulledImage,
            });
          }
          newVersionId = installedVersion;
          summary = `Pulled Vintage Story Docker image ${pulledImage} (saves, configs & mods preserved).`;
        } else {
          const res = await installVintageStoryNative(targetInstance, serverDir, {
            forceUpdate: true,
            overrideVersion: requestedVersion,
            onLog,
          });
          syncVintageStoryServerConfig(serverDir, targetInstance, { isDocker: false });
          newVersionId = res.installedVersion;
          summary = `Updated Vintage Story native server to v${res.installedVersion} (saves, configs & mods preserved).`;
        }
      } else if (isRimWorldTogether) {
        kind = 'github_release';
        const requestedTag = options.targetVersionId?.trim() || undefined;
        const nextConfig: Record<string, string | number | boolean> = { ...installing.config };
        if (requestedTag) {
          if (requestedTag.toLowerCase() === 'latest') {
            nextConfig.SERVER_RELEASE_TAG = '';
          } else {
            nextConfig.SERVER_RELEASE_TAG = requestedTag;
          }
        }
        const release = resolveRimWorldTogetherRelease(nextConfig);
        const targetInstance = this.db.updateInstance(instance.id, { config: nextConfig }) ?? {
          ...installing,
          config: nextConfig,
        };

        if (this.runtimeManager.mode === 'mock') {
          const installedTag = requestedTag || release.githubTag;
          onLog(`[RimWorld Together] (Mock) Updated server to ${installedTag}.`);
          writeRimWorldTogetherMetadata(serverDir, {
            installedTag,
            installedAt: new Date().toISOString(),
            assetName: 'mock',
            rimworldVersion: release.rimworldVersion,
          });
          newVersionId = installedTag;
          summary = `Updated RimWorld Together to ${installedTag} (mock mode).`;
        } else if (targetInstance.runtime === 'docker') {
          const pulledImage = await this.runtimeManager.docker.pullImageForUpdate(targetInstance, template, onLog);
          const installedTag = requestedTag || release.githubTag;
          writeRimWorldTogetherMetadata(serverDir, {
            installedTag,
            installedAt: new Date().toISOString(),
            assetName: pulledImage,
            rimworldVersion: release.rimworldVersion,
          });
          newVersionId = installedTag;
          summary = `Pulled RimWorld Together Docker image ${pulledImage} (configs & world preserved).`;
        } else {
          const res = await this.runtimeManager.native.updateRimWorldTogetherNative(
            targetInstance,
            serverDir,
            requestedTag,
            onLog
          );
          newVersionId = res.installedTag;
          summary = `Updated RimWorld Together native server to ${res.installedTag} (configs & world preserved).`;
        }
      } else if (isSteamCmd) {
        kind = 'steamcmd';
        if (this.runtimeManager.mode === 'mock') {
          onLog(`[SteamCMD] (Mock) Validating AppID ${template.runtimes.native!.steamAppId} in ${serverDir}...`);
          onLog(`[SteamCMD] (Mock) AppID ${template.runtimes.native!.steamAppId} is up to date.`);
        } else {
          await this.runtimeManager.native.updateSteamCmdServer(template, installing, serverDir, onLog);
        }
        summary = `SteamCMD validated & updated ${template.name} (AppID ${template.runtimes.native!.steamAppId}).`;
      } else if (isCurseForge) {
        kind = 'curseforge';
        const result = await this.runtimeManager.native.upgradeCurseForgeModpack(
          installing,
          serverDir,
          options.targetVersionId,
          onLog
        );
        newVersionId = result.newFileId;
        const nextConfig = {
          ...installing.config,
          CF_FILE_ID: result.newFileId,
          JAVA_IMAGE_TAG: result.recommendedJavaTag,
        };
        this.db.updateInstance(instance.id, { config: nextConfig });
        summary = `Upgraded CurseForge modpack to file #${result.newFileId} (Java ${result.recommendedJavaTag}; worlds & configs preserved).`;
      } else {
        kind = 'modrinth';
        const result = await this.runtimeManager.native.upgradeModrinthModpack(
          installing,
          serverDir,
          options.targetVersionId,
          onLog
        );
        newVersionId = result.newVersionId;
        const nextConfig = {
          ...installing.config,
          ...(result.newVersionId ? { MR_VERSION_ID: result.newVersionId } : {}),
          JAVA_IMAGE_TAG: result.recommendedJavaTag,
        };
        this.db.updateInstance(instance.id, { config: nextConfig });
        summary = `Upgraded Modrinth modpack${result.newVersionId ? ` to version ${result.newVersionId}` : ''} (worlds & configs preserved).`;
      }

      const stopped = this.db.updateInstance(instance.id, { status: 'stopped', lastError: null })!;
      this.emit('instance:update', this.enrichInstance(stopped));

      this.db.addAuditLog({
        actor,
        source: 'web',
        action: 'instance.update',
        instanceId: instance.id,
        details: `${summary}${backupFilename ? ` (safety backup: ${backupFilename})` : ''}`,
      });
      this.appendLog(instance.id, `[Update] ${summary}`);

      let restarted = false;
      if (shouldRestart) {
        this.appendLog(instance.id, `[Update] Restarting ${instance.name}...`);
        const remainingMin = activeLease
          ? Math.max(15, Math.round((new Date(activeLease.expiresAt).getTime() - Date.now()) / 60_000))
          : undefined;
        await this.startInstance(instance.id, {
          temporary: Boolean(activeLease),
          durationMinutes: remainingMin,
          idleTimeoutMinutes: activeLease?.idleTimeoutMinutes,
          requestedBy: activeLease?.requestedBy ?? actor,
          requestedById: activeLease?.requestedById ?? undefined,
          source: activeLease?.source === 'discord' ? 'discord' : 'web',
          channelId: activeLease?.channelId ?? undefined,
        });
        restarted = true;
      }

      return {
        ok: true,
        kind,
        summary,
        backupCreated: backupFilename,
        restarted,
        newVersionId,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errored = this.db.updateInstance(instance.id, { status: 'error', lastError: `Update failed: ${msg}` })!;
      this.emit('instance:update', this.enrichInstance(errored));
      this.appendLog(instance.id, `[Update] Failed: ${msg}`);
      throw err;
    }
  }

  getInstanceCustomModpackInfo(instanceId: string): CustomModpackInstalledInfo | null {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) {
      throw new Error('Server instance not found.');
    }
    const serverDir = this.getServerContentDir(instance);
    return readInstalledCustomModpackInfo(serverDir);
  }

  /**
   * Immediately extracts a `staged://<uploadId>` custom modpack archive into the instance's
   * server content directory right after deployment so it never expires in staging and works
   * for both Native ("Deploy Ready / Boot Later") and Docker runtimes.
   */
  async materializeStagedCustomModpack(instanceId: string, actor = 'admin'): Promise<CustomModpackApplyResult | null> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) return null;
    const rawSource = String(instance.config.CUSTOM_PACK_SOURCE ?? '').trim();
    if (!rawSource.toLowerCase().startsWith(STAGED_SOURCE_PREFIX)) {
      return null;
    }

    const stagingRoot = getStagedModpacksDir(this.config.dataDir);
    const stagedPath = resolveStagedModpackPath(rawSource, stagingRoot);
    if (!stagedPath || !fs.existsSync(stagedPath)) {
      throw new Error('Staged custom modpack upload was not found or expired. Please re-upload the .zip file.');
    }

    const uploadId = rawSource.slice(STAGED_SOURCE_PREFIX.length).trim();
    const filename = readStagedModpackFilename(uploadId, stagingRoot) ?? 'custom-modpack.zip';
    const serverDir = this.getServerContentDir(instance);
    const result = await applyCustomModpackZip({
      zipPath: stagedPath,
      serverDir,
      filename,
      mode: 'replace',
      source: rawSource,
      onLog: (line) => this.appendLog(instance.id, line),
    });

    try {
      deleteStagedModpack(uploadId, stagingRoot);
    } catch {
      // non-fatal
    }

    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.custom_modpack_apply',
      instanceId: instance.id,
      details: `Extracted custom modpack "${filename}" (${result.layout}, ${result.modCount} mod JAR(s))`,
    });

    return result;
  }

  /**
   * Safely installs or updates a custom/unpublished modpack `.zip` onto a stopped Minecraft instance,
   * preserving existing worlds (including custom `level-name`), `server.properties`, `whitelist.json`,
   * `ops.json`, `banned-*.json`, `eula.txt`, and `user_jvm_args.txt`.
   */
  async applyCustomModpackToInstance(
    instanceId: string,
    zipPath: string,
    filename: string,
    mode: CustomModpackApplyMode = 'replace',
    actor = 'admin'
  ): Promise<CustomModpackApplyResult> {
    const instance = this.db.getInstanceById(instanceId);
    if (!instance) {
      throw new Error('Server instance not found.');
    }
    if (!isMinecraftInstance(instance)) {
      throw new Error('Custom modpack ZIP installation is only available for Minecraft instances.');
    }
    if (instance.status === 'running' || instance.status === 'starting' || instance.status === 'installing') {
      throw new GuardrailError('Stop the server before installing or updating a custom modpack ZIP.');
    }

    const serverDir = this.getServerContentDir(instance);
    const result = await applyCustomModpackZip({
      zipPath,
      serverDir,
      filename,
      mode,
      source: `upload://${filename}`,
      onLog: (line) => this.appendLog(instance.id, line),
    });

    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'instance.custom_modpack_apply',
      instanceId: instance.id,
      details: `Applied custom modpack "${filename}" (${result.layout}, ${mode} mode, ${result.modCount} mod JAR(s))`,
    });

    return result;
  }

  /**
   * Reconciles database statuses on startup (e.g., if Windows PC rebooted while servers were running).
   */
  async reconcileOnStartup(): Promise<void> {
    for (const inst of this.db.listInstances()) {
      if (inst.status === 'running' || inst.status === 'starting' || inst.status === 'stopping') {
        let alive = false;
        try {
          const adapter = await this.runtimeManager.resolveAdapter(inst.runtime);
          alive = await adapter.isRunning(inst);
        } catch {
          alive = false;
        }
        if (!alive) {
          this.db.deactivateLeasesForInstance(inst.id);
          this.db.updateInstance(inst.id, { status: 'stopped' });
        }
      }
    }

    if (this.upnp) {
      const runningIds = new Set(
        this.db
          .listInstances()
          .filter((i) => i.status === 'running')
          .map((i) => i.id)
      );
      try {
        await this.upnp.reconcileStaleMappings(runningIds);
      } catch {
        // Non-blocking startup reconciliation
      }
    }
  }
}
