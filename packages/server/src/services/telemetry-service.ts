import os from 'node:os';
import si from 'systeminformation';
import type { HostMetrics, ServerInstance } from '@serverforge/shared';
import type { AppDatabase } from '../db/database.js';
import type { RuntimeManager } from '../runtimes/runtime-manager.js';

export interface MemorySnapshot {
  totalGb: number;
  usedGb: number;
  freeGb: number;
}

export interface CpuSnapshot {
  hostCores: number;
  dockerCores: number | null;
  effectiveCores: number;
}

export interface CpuCapacityResult {
  effectiveCpuCores: number;
  usableCpuBudgetCores: number;
  committedCpuCores: number;
  cpuOvercommitted: boolean;
}

export interface SmartCapacityResult {
  committedRamGb: number;
  usableRamBudgetGb: number;
  smartMaxConcurrentServers: number;
  capacityBottleneck: 'ok' | 'ram' | 'limit';
}

const ACTIVE_INSTANCE_STATUSES = new Set(['running', 'starting', 'installing']);

export function computeCpuCapacityMetrics(params: {
  instances: Pick<ServerInstance, 'status' | 'runtime' | 'cpuLimitCores'>[];
  hostCpuCores: number;
  dockerCpuCores: number | null;
  osCpuReserveCores: number;
}): CpuCapacityResult {
  const safeHostCores = Math.max(1, Math.floor(params.hostCpuCores) || 1);
  const effectiveCpuCores =
    params.dockerCpuCores && params.dockerCpuCores > 0
      ? Math.min(safeHostCores, Math.floor(params.dockerCpuCores))
      : safeHostCores;
  const usableCpuBudgetCores = Number(
    Math.max(0.5, effectiveCpuCores - Math.max(0, params.osCpuReserveCores)).toFixed(2)
  );
  const committedCpuCores = Number(
    params.instances
      .filter(
        (inst) =>
          ACTIVE_INSTANCE_STATUSES.has(inst.status) &&
          inst.runtime === 'docker' &&
          typeof inst.cpuLimitCores === 'number' &&
          Number.isFinite(inst.cpuLimitCores) &&
          inst.cpuLimitCores > 0
      )
      .reduce((sum, inst) => sum + (inst.cpuLimitCores ?? 0), 0)
      .toFixed(2)
  );
  const cpuOvercommitted = committedCpuCores > usableCpuBudgetCores + 0.001;
  return {
    effectiveCpuCores,
    usableCpuBudgetCores,
    committedCpuCores,
    cpuOvercommitted,
  };
}

/**
 * Computes RAM-aware effective concurrent server capacity (#231).
 * Packs stopped servers (smallest configured RAM first) into remaining usable host RAM,
 * bounded by `maxConcurrentServers` as the safety ceiling.
 */
export function computeSmartActiveCapacity(params: {
  instances: Pick<ServerInstance, 'status' | 'memoryLimitMb'>[];
  runningServers: number;
  maxConcurrentServers: number;
  memoryTotalGb: number;
  memoryFreeGb: number;
  osReserveGb: number;
}): SmartCapacityResult {
  const { instances, maxConcurrentServers, memoryTotalGb, memoryFreeGb, osReserveGb } = params;
  const activeInstances = instances.filter((i) => ACTIVE_INSTANCE_STATUSES.has(i.status));
  const runningCount = Math.max(params.runningServers, activeInstances.length);

  const committedRamGb = Number(
    activeInstances.reduce((sum, inst) => sum + Math.max(0.5, inst.memoryLimitMb / 1024), 0).toFixed(2)
  );
  const usableRamBudgetGb = Number(Math.max(0, memoryTotalGb - osReserveGb).toFixed(2));
  const liveHeadroomGb = Math.max(0, memoryFreeGb - osReserveGb);
  const budgetHeadroomGb = Math.max(0, usableRamBudgetGb - committedRamGb);
  let remainingRamGb = Math.min(liveHeadroomGb, budgetHeadroomGb);

  const remainingSlotCap = Math.max(0, maxConcurrentServers - runningCount);
  let additionalFit = 0;

  if (remainingSlotCap > 0 && remainingRamGb > 0) {
    const stoppedRamList = instances
      .filter((i) => !ACTIVE_INSTANCE_STATUSES.has(i.status))
      .map((i) => Math.max(0.5, i.memoryLimitMb / 1024))
      .sort((a, b) => a - b);

    for (const reqGb of stoppedRamList) {
      if (additionalFit >= remainingSlotCap) break;
      if (remainingRamGb + 0.01 >= reqGb) {
        remainingRamGb = Math.max(0, remainingRamGb - reqGb);
        additionalFit += 1;
      } else {
        break;
      }
    }

    // If user hasn't created enough stopped servers to fill the remaining ceiling, estimate
    // additional capacity using the fleet's average RAM footprint (or 4 GB default).
    if (additionalFit < remainingSlotCap && remainingRamGb > 0) {
      const fleetAvgGb =
        instances.length > 0
          ? instances.reduce((s, i) => s + Math.max(0.5, i.memoryLimitMb / 1024), 0) / instances.length
          : 4;
      const unitGb = Math.max(2, Math.min(12, fleetAvgGb));
      const extraSlots = Math.floor((remainingRamGb + 0.01) / unitGb);
      additionalFit = Math.min(remainingSlotCap, additionalFit + extraSlots);
    }
  }

  const smartMaxConcurrentServers = Math.min(
    Math.max(1, maxConcurrentServers),
    Math.max(runningCount, runningCount + additionalFit)
  );

  let capacityBottleneck: 'ok' | 'ram' | 'limit' = 'ok';
  if (runningCount >= maxConcurrentServers) {
    capacityBottleneck = 'limit';
  } else if (additionalFit === 0) {
    capacityBottleneck = 'ram';
  }

  return {
    committedRamGb,
    usableRamBudgetGb,
    smartMaxConcurrentServers,
    capacityBottleneck,
  };
}

export class TelemetryService {
  private cachedDistro: string | null = null;
  private memoryOverride: MemorySnapshot | null = null;
  private cpuOverride: { hostCores: number; dockerCores?: number | null } | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly runtimeManager: RuntimeManager,
    private readonly getDiscordStatus: () => { connected: boolean; botTag: string | null },
    private readonly defaultPublicHost: string
  ) {}

  /** Used in automated tests to deterministically test low-RAM guardrail enforcement. */
  setMemoryOverrideForTesting(snapshot: MemorySnapshot | null): void {
    this.memoryOverride = snapshot;
  }

  /** Used in automated tests to deterministically test CPU guardrail and WSL2 cap behavior. */
  setCpuOverrideForTesting(snapshot: { hostCores: number; dockerCores?: number | null } | null): void {
    this.cpuOverride = snapshot;
  }

  getKnownMaxCpuCores(): number {
    if (this.cpuOverride) {
      const hostCores = Math.max(1, Math.floor(this.cpuOverride.hostCores));
      const dockerCores = this.cpuOverride.dockerCores ?? null;
      return dockerCores && dockerCores > 0 ? Math.min(hostCores, Math.floor(dockerCores)) : hostCores;
    }
    const hostCores = Math.max(1, os.cpus().length);
    const cachedDocker = this.runtimeManager.docker.getCachedDockerCpuCount();
    return cachedDocker && cachedDocker > 0 ? Math.min(hostCores, cachedDocker) : hostCores;
  }

  async getCpuSnapshot(): Promise<CpuSnapshot> {
    if (this.cpuOverride) {
      const hostCores = Math.max(1, Math.floor(this.cpuOverride.hostCores));
      const dockerCores =
        typeof this.cpuOverride.dockerCores === 'number' && this.cpuOverride.dockerCores > 0
          ? Math.floor(this.cpuOverride.dockerCores)
          : null;
      const effectiveCores = dockerCores ? Math.min(hostCores, dockerCores) : hostCores;
      return { hostCores, dockerCores, effectiveCores };
    }
    const hostCores = Math.max(1, os.cpus().length);
    const dockerCores =
      this.runtimeManager.mode !== 'mock' && this.runtimeManager.mode !== 'native'
        ? await this.runtimeManager.docker.getDockerCpuCount()
        : null;
    const effectiveCores = dockerCores && dockerCores > 0 ? Math.min(hostCores, dockerCores) : hostCores;
    return { hostCores, dockerCores, effectiveCores };
  }

  async getMemorySnapshot(): Promise<MemorySnapshot> {
    if (this.memoryOverride) {
      return this.memoryOverride;
    }
    const mem = await si.mem();
    const totalGb = Number((mem.total / 1024 ** 3).toFixed(2));
    const freeGb = Number((mem.available / 1024 ** 3).toFixed(2));
    const usedGb = Number(Math.max(0, totalGb - freeGb).toFixed(2));
    return { totalGb, usedGb, freeGb };
  }

  async getHostMetrics(runningServersCount: number): Promise<HostMetrics> {
    const settings = this.db.getSettings(this.defaultPublicHost);
    const [load, mem, fsSizes, runtimes, cpuSnap] = await Promise.all([
      si.currentLoad().catch(() => ({ currentLoad: 0 })),
      this.getMemorySnapshot(),
      si.fsSize().catch(() => []),
      this.runtimeManager.getAvailability(),
      this.getCpuSnapshot(),
    ]);

    if (!this.cachedDistro) {
      try {
        const osInfo = await si.osInfo();
        this.cachedDistro = `${osInfo.distro} ${osInfo.release}`.trim();
      } catch {
        this.cachedDistro = `${os.type()} ${os.release()}`;
      }
    }

    const primaryDisk = fsSizes[0];
    const diskTotalGb = primaryDisk ? Number((primaryDisk.size / 1024 ** 3).toFixed(1)) : 0;
    const diskUsedGb = primaryDisk ? Number((primaryDisk.used / 1024 ** 3).toFixed(1)) : 0;
    const diskFreeGb = primaryDisk
      ? Number(Math.max(0, (primaryDisk.size - primaryDisk.used) / 1024 ** 3).toFixed(1))
      : 0;

    const discord = this.getDiscordStatus();
    const instances = this.db.listInstances();
    const smart = computeSmartActiveCapacity({
      instances,
      runningServers: runningServersCount,
      maxConcurrentServers: settings.maxConcurrentServers,
      memoryTotalGb: mem.totalGb,
      memoryFreeGb: mem.freeGb,
      osReserveGb: settings.hostRamReserveGb,
    });
    const cpuCap = computeCpuCapacityMetrics({
      instances,
      hostCpuCores: cpuSnap.hostCores,
      dockerCpuCores: cpuSnap.dockerCores,
      osCpuReserveCores: settings.hostCpuReserveCores,
    });

    return {
      hostname: os.hostname(),
      platform: process.platform,
      osDistro: this.cachedDistro,
      cpuLoadPercent: Number((load.currentLoad || 0).toFixed(1)),
      cpuCores: cpuSnap.hostCores,
      dockerCpuCores: cpuSnap.dockerCores,
      cpuReservedForOsCores: settings.hostCpuReserveCores,
      committedCpuCores: cpuCap.committedCpuCores,
      usableCpuBudgetCores: cpuCap.usableCpuBudgetCores,
      cpuOvercommitted: cpuCap.cpuOvercommitted,
      memoryTotalGb: mem.totalGb,
      memoryUsedGb: mem.usedGb,
      memoryFreeGb: mem.freeGb,
      memoryReservedForOsGb: settings.hostRamReserveGb,
      diskTotalGb,
      diskUsedGb,
      diskFreeGb,
      uptimeSeconds: Math.floor(os.uptime()),
      runningServers: runningServersCount,
      maxConcurrentServers: settings.maxConcurrentServers,
      committedRamGb: smart.committedRamGb,
      usableRamBudgetGb: smart.usableRamBudgetGb,
      smartMaxConcurrentServers: smart.smartMaxConcurrentServers,
      capacityBottleneck: smart.capacityBottleneck,
      runtimesAvailable: runtimes,
      discordConnected: discord.connected,
      discordBotTag: discord.botTag,
    };
  }
}
