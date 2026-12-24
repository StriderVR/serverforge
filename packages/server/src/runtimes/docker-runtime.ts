import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Docker from 'dockerode';
import {
  computeDockerMinecraftHeapMb,
  CPU_PRIORITY_SHARES,
  DOCKER_CPU_PERIOD_US,
  formatCpuLimitSummary,
  isMinecraftGameId,
  type CpuPriority,
  type GameTemplate,
  type InstanceRuntimeStats,
  type ServerInstance,
} from '@serverforge/shared';
import { buildTemplateVariables, renderTemplateString } from '../catalog/catalog-service.js';
import type { QueryService } from '../query/query-service.js';
import {
  applyCustomModpackZip,
  CUSTOM_PACK_METADATA_FILE,
  deleteStagedModpack,
  getStagedModpacksDir,
  readStagedModpackFilename,
  resolveStagedModpackPath,
  STAGED_SOURCE_PREFIX,
} from '../services/custom-modpack-service.js';
import type { RuntimeAdapter, RuntimeStartResult } from './runtime-adapter.js';
import { resolveRimWorldTogetherRelease, syncRimWorldTogetherConfigs } from './rimworld-together-helper.js';
import { validateValheimPassword, writeVRisingSettingsJson } from './steamcmd-helper.js';
import { resolveVintageStoryReleaseSpec, syncVintageStoryServerConfig } from './vintage-story-helper.js';
import { prepareWave1DockerFiles } from './wave1-games-helper.js';
import { prepareWave2DockerFiles } from './wave2-games-helper.js';

export { computeDockerMinecraftHeapMb };

export interface DockerMemoryStats {
  usage?: number;
  stats?: {
    inactive_file?: number;
    total_inactive_file?: number;
    cache?: number;
  };
}

/**
 * Splits container memory usage into active working-set bytes and reclaimable Linux
 * page cache bytes matching Docker CLI's `calculateMemUsageUnixNoCache`:
 * prefers `total_inactive_file` (cgroup v1), then `inactive_file` (cgroup v2),
 * then `cache` (legacy cgroup v1 fallback) when finite, non-negative, and `< usage`.
 */
export function calculateDockerMemoryBreakdown(memoryStats?: DockerMemoryStats): {
  activeBytes: number;
  cacheBytes: number;
} {
  const usage = memoryStats?.usage ?? 0;
  if (!Number.isFinite(usage) || usage <= 0) {
    return { activeBytes: 0, cacheBytes: 0 };
  }
  const stats = memoryStats?.stats;
  if (!stats) {
    return { activeBytes: usage, cacheBytes: 0 };
  }

  for (const candidate of [stats.total_inactive_file, stats.inactive_file, stats.cache]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0 && candidate < usage) {
      return {
        activeBytes: Math.max(0, usage - candidate),
        cacheBytes: candidate,
      };
    }
  }

  return { activeBytes: usage, cacheBytes: 0 };
}

export function calculateDockerMemoryUsageBytes(memoryStats?: DockerMemoryStats): number {
  return calculateDockerMemoryBreakdown(memoryStats).activeBytes;
}

export function buildDockerCpuHostConfig(
  cpuLimitCores: number | null | undefined,
  cpuPriority: CpuPriority | undefined
): { CpuPeriod?: number; CpuQuota?: number; CpuShares: number } {
  const priority: CpuPriority = cpuPriority ?? 'normal';
  const config: { CpuPeriod?: number; CpuQuota?: number; CpuShares: number } = {
    CpuShares: CPU_PRIORITY_SHARES[priority],
  };
  if (typeof cpuLimitCores === 'number' && Number.isFinite(cpuLimitCores) && cpuLimitCores > 0) {
    config.CpuPeriod = DOCKER_CPU_PERIOD_US;
    config.CpuQuota = Math.max(1000, Math.round(cpuLimitCores * DOCKER_CPU_PERIOD_US));
  }
  return config;
}

export function buildDockerPortBindings(
  instance: Pick<ServerInstance, 'ports'> & Partial<Pick<ServerInstance, 'gameId' | 'config'>>,
  template: Pick<GameTemplate, 'ports'> & Partial<Pick<GameTemplate, 'id'>>
): {
  exposedPorts: Record<string, Record<string, never>>;
  portBindings: Record<string, Array<{ HostIp?: string; HostPort: string }>>;
} {
  const exposedPorts: Record<string, Record<string, never>> = {};
  const portBindings: Record<string, Array<{ HostIp?: string; HostPort: string }>> = {};

  const gameId = template.id ?? instance.gameId ?? '';
  const isWindroseInvite =
    gameId === 'windrose' &&
    String(instance.config?.CONNECTION_MODE ?? 'invite')
      .trim()
      .toLowerCase() !== 'direct';

  for (const portSpec of template.ports) {
    if (isWindroseInvite && !portSpec.internalOnly) {
      continue;
    }
    const allocatedPort = instance.ports[portSpec.key] ?? portSpec.defaultPort;
    const protocols = portSpec.protocol === 'both' ? ['tcp', 'udp'] : [portSpec.protocol];
    for (const proto of protocols) {
      const containerKey = `${allocatedPort}/${proto}`;
      exposedPorts[containerKey] = {};
      portBindings[containerKey] = [
        portSpec.internalOnly
          ? { HostIp: '127.0.0.1', HostPort: String(allocatedPort) }
          : { HostPort: String(allocatedPort) },
      ];
    }
  }

  return { exposedPorts, portBindings };
}

/**
 * Prepares host-mounted config files before Docker container creation for games whose container
 * images rely on persistent JSON/INI config files or strict startup password validation.
 */
export function prepareDockerContainerFiles(
  instance: ServerInstance,
  template: GameTemplate,
  instanceDir: string,
  onLog: (line: string) => void
): void {
  if (template.id === 'valheim') {
    const serverName = String(instance.config.SERVER_NAME ?? instance.name).trim() || 'ServerForge Valheim';
    const password = String(instance.config.SERVER_PASS ?? '');
    validateValheimPassword(serverName, password);
    return;
  }

  if (template.id === 'v-rising') {
    writeVRisingSettingsJson(instanceDir, instance, {
      persistentDataDir: path.join(instanceDir, 'saves'),
    });
    onLog('[V Rising] Synced ServerHostSettings.json & ServerGameSettings.json for Docker.');
    return;
  }

  if (template.id === 'rimworld-together') {
    syncRimWorldTogetherConfigs(path.join(instanceDir, 'data'), instance);
    onLog('[RimWorld Together] Synced Configs/ServerConfig.json & Configs/PasswordConfig.json for Docker.');
    return;
  }

  if (template.id === 'vintage-story') {
    syncVintageStoryServerConfig(path.join(instanceDir, 'data'), instance, { isDocker: true });
    onLog('[Vintage Story] Synced serverconfig.json for Docker.');
    return;
  }

  if (prepareWave1DockerFiles(template.id, instanceDir, instance, onLog)) {
    return;
  }
  if (prepareWave2DockerFiles(template.id, instanceDir, instance, onLog)) {
    return;
  }

  if (template.id === 'factorio') {
    const cfgDir = path.join(instanceDir, 'factorio', 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    const settingsPath = path.join(cfgDir, 'server-settings.json');
    let existing: Record<string, unknown> = {};
    if (fs.existsSync(settingsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existing = parsed as Record<string, unknown>;
        }
      } catch {
        // overwrite malformed JSON cleanly
      }
    }
    const merged: Record<string, unknown> = {
      name: instance.name || 'ServerForge Factorio',
      description: 'Hosted on demand via ServerForge',
      tags: ['serverforge'],
      visibility: { public: false, lan: true },
      require_user_verification: true,
      auto_pause: true,
      autosave_interval: 10,
      autosave_slots: 5,
      ...existing,
      max_players: Number(instance.config.MAX_PLAYERS ?? 10),
      game_password: String(instance.config.SERVER_PASSWORD ?? ''),
    };
    fs.writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    const rconPass = String(instance.config.RCON_PASSWORD ?? '').trim();
    if (rconPass) {
      fs.writeFileSync(path.join(cfgDir, 'rconpw'), `${rconPass}\n`, 'utf8');
    }
    onLog('[Factorio] Synced server-settings.json & rconpw for Docker.');
  }
}

export class DockerRuntimeAdapter implements RuntimeAdapter {
  public readonly kind = 'docker' as const;
  private readonly docker: Docker;
  private readonly activeLogStreams = new Map<string, NodeJS.ReadableStream>();
  private dockerCpuCache: { ncpu: number | null; fetchedAt: number } | null = null;
  private beforeStartHook?: (
    instance: ServerInstance,
    template: GameTemplate,
    onLog: (line: string) => void
  ) => Promise<void>;

  constructor(
    private readonly queryService: QueryService,
    private readonly getGlobalVars: () => Record<string, string> = () => ({}),
    dockerOptions?: Docker.DockerOptions,
    private readonly dataDir?: string
  ) {
    this.docker = new Docker(
      dockerOptions ??
        (process.platform === 'win32'
          ? { socketPath: '//./pipe/docker_engine' }
          : { socketPath: '/var/run/docker.sock' })
    );
  }

  setBeforeStartHook(
    hook: (instance: ServerInstance, template: GameTemplate, onLog: (line: string) => void) => Promise<void>
  ): void {
    this.beforeStartHook = hook;
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch {
      return false;
    }
  }

  async getDockerVersion(): Promise<string | null> {
    try {
      const info = (await Promise.race([
        this.docker.version(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500)),
      ])) as { Version?: string } | undefined;
      return typeof info?.Version === 'string' && info.Version.trim() ? info.Version.trim() : null;
    } catch {
      return null;
    }
  }

  getCachedDockerCpuCount(): number | null {
    return this.dockerCpuCache?.ncpu ?? null;
  }

  async getDockerCpuCount(): Promise<number | null> {
    const now = Date.now();
    if (this.dockerCpuCache && now - this.dockerCpuCache.fetchedAt < 30_000) {
      return this.dockerCpuCache.ncpu;
    }
    try {
      const info = (await Promise.race([
        this.docker.info(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 2500)),
      ])) as { NCPU?: number } | undefined;
      const ncpu =
        typeof info?.NCPU === 'number' && Number.isFinite(info.NCPU) && info.NCPU >= 1 ? Math.floor(info.NCPU) : null;
      this.dockerCpuCache = { ncpu, fetchedAt: now };
      return ncpu;
    } catch {
      return null;
    }
  }

  private containerName(instance: ServerInstance): string {
    return `serverforge-${instance.slug}`;
  }

  private async pullImageIfNeeded(
    image: string,
    onLog: (line: string) => void,
    onStatus?: (status: 'installing' | 'starting') => void,
    forcePull = false
  ): Promise<void> {
    if (!forcePull) {
      try {
        await this.docker.getImage(image).inspect();
        onLog(`[Docker] Image ${image} is ready locally.`);
        return;
      } catch {
        // Not present locally — fall through to pull
      }
    }
    onStatus?.('installing');
    onLog(
      forcePull
        ? `[Docker] Pulling latest image ${image}...`
        : `[Docker] Pulling image ${image} (first-time setup may take a few minutes)...`
    );

    await new Promise<void>((resolve, reject) => {
      this.docker.pull(image, (err: Error | null, stream: NodeJS.ReadableStream) => {
        if (err) return reject(err);
        let lastStatus = '';
        this.docker.modem.followProgress(
          stream,
          (finishErr: Error | null) => {
            if (finishErr) reject(finishErr);
            else {
              onLog(`[Docker] Finished pulling ${image}.`);
              onStatus?.('starting');
              resolve();
            }
          },
          (event: { status?: string; id?: string }) => {
            if (event.status && event.status !== lastStatus) {
              lastStatus = event.status;
              onLog(`[Docker] ${event.status}${event.id ? ` (${event.id})` : ''}`);
            }
          }
        );
      });
    });
  }

  async pullImageForUpdate(
    instance: ServerInstance,
    template: GameTemplate,
    onLog: (line: string) => void
  ): Promise<string> {
    const image = this.resolveImage(instance, template);
    await this.pullImageIfNeeded(image, onLog, undefined, true);
    return image;
  }

  private async prepareDockerCustomModpack(
    instance: ServerInstance,
    template: GameTemplate,
    instanceDir: string,
    onLog: (line: string) => void,
    onStatus?: (status: 'installing' | 'starting') => void
  ): Promise<void> {
    if (template.id !== 'minecraft-custom') return;
    const packSource = String(instance.config.CUSTOM_PACK_SOURCE ?? '').trim();
    if (!packSource) return;

    const serverDir = path.join(instanceDir, 'data');
    const metaPath = path.join(serverDir, CUSTOM_PACK_METADATA_FILE);
    if (fs.existsSync(metaPath)) return;

    onStatus?.('installing');
    const stagingRoot = getStagedModpacksDir(this.dataDir ?? path.dirname(path.dirname(instanceDir)));
    const stagedPath = resolveStagedModpackPath(packSource, stagingRoot);

    if (stagedPath) {
      if (!fs.existsSync(stagedPath)) {
        throw new Error(
          'Staged custom modpack upload was not found (it may have expired or already been installed). Re-upload your .zip in Manage -> Mods / Plugins / Datapacks.'
        );
      }
      const uploadId = packSource.slice(STAGED_SOURCE_PREFIX.length).trim();
      const origFilename = readStagedModpackFilename(uploadId, stagingRoot) ?? 'custom-modpack.zip';
      await applyCustomModpackZip({
        zipPath: stagedPath,
        serverDir,
        filename: origFilename,
        mode: 'replace',
        source: packSource,
        onLog,
      });
      try {
        deleteStagedModpack(uploadId, stagingRoot);
      } catch {
        // non-fatal
      }
      return;
    }

    if (/^https?:\/\//i.test(packSource)) {
      fs.mkdirSync(serverDir, { recursive: true });
      const tmpZip = path.join(serverDir, '.serverforge-custom-download.zip');
      try {
        onLog('[Custom Modpack] Downloading custom modpack ZIP...');
        const res = await fetch(packSource, { redirect: 'follow' });
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status} downloading custom modpack ZIP`);
        }
        const reader = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>);
        await pipeline(reader, fs.createWriteStream(tmpZip));
        let urlFilename = 'custom-modpack.zip';
        try {
          const parsedUrl = new URL(packSource);
          const base = path.posix.basename(parsedUrl.pathname);
          if (base && base.toLowerCase().endsWith('.zip')) urlFilename = base;
        } catch {
          // keep default filename
        }
        await applyCustomModpackZip({
          zipPath: tmpZip,
          serverDir,
          filename: urlFilename,
          mode: 'replace',
          source: packSource,
          onLog,
        });
      } finally {
        fs.rmSync(tmpZip, { force: true });
      }
      return;
    }

    if (fs.existsSync(packSource)) {
      const st = fs.statSync(packSource);
      if (!st.isFile() || !packSource.toLowerCase().endsWith('.zip')) {
        throw new Error(
          'CUSTOM_PACK_SOURCE must point to a .zip archive. To host an existing unpacked folder on disk, use Smart Server Import.'
        );
      }
      await applyCustomModpackZip({
        zipPath: packSource,
        serverDir,
        filename: path.basename(packSource),
        mode: 'replace',
        source: packSource,
        onLog,
      });
      return;
    }

    throw new Error(`Custom modpack source not found: ${packSource}`);
  }

  resolveImage(instance: ServerInstance, template: GameTemplate): string {
    const dockerSpec = template.runtimes.docker;
    if (!dockerSpec) {
      throw new Error(`Game template "${template.name}" does not define a Docker runtime.`);
    }
    if (template.id === 'rimworld-together') {
      return resolveRimWorldTogetherRelease(instance.config).dockerImage;
    }
    if (template.id === 'vintage-story') {
      return resolveVintageStoryReleaseSpec(instance.config).dockerImage;
    }
    const vars = buildTemplateVariables({
      config: { ...this.getGlobalVars(), ...instance.config },
      ports: instance.ports,
      memoryLimitMb: instance.memoryLimitMb,
    });
    return renderTemplateString(dockerSpec.image, vars) || dockerSpec.image;
  }

  buildContainerEnv(instance: ServerInstance, template: GameTemplate, instanceDir?: string): string[] {
    const dockerSpec = template.runtimes.docker;
    if (!dockerSpec) return [];
    const vars = buildTemplateVariables({
      config: { ...this.getGlobalVars(), ...instance.config },
      ports: instance.ports,
      memoryLimitMb: instance.memoryLimitMb,
    });
    const envMap = new Map<string, string>();
    for (const [k, v] of Object.entries(dockerSpec.envTemplate)) {
      const rendered = renderTemplateString(v, vars);
      if (rendered !== '') {
        envMap.set(k, rendered);
      }
    }

    if (template.id === 'valheim') {
      envMap.set('SERVER_PUBLIC', Boolean(instance.config.PUBLIC_SERVER) ? '1' : '0');
      const valheimArgs: string[] = [];
      if (Boolean(instance.config.CROSSPLAY)) {
        valheimArgs.push('-crossplay');
      }
      const preset = String(instance.config.WORLD_PRESET ?? 'normal')
        .trim()
        .toLowerCase();
      if (preset && preset !== 'normal') {
        valheimArgs.push('-preset', preset);
      }
      const saveInterval = Number(instance.config.SAVE_INTERVAL);
      if (Number.isFinite(saveInterval) && saveInterval > 0) {
        valheimArgs.push('-saveinterval', String(Math.min(7200, Math.max(300, Math.floor(saveInterval)))));
      }
      if (valheimArgs.length > 0) {
        envMap.set('SERVER_ARGS', valheimArgs.join(' '));
      }
    } else if (template.id === 'satisfactory') {
      const reliablePort = instance.ports.reliable ?? 8888;
      if (!envMap.has('SERVERMESSAGINGPORT')) {
        envMap.set('SERVERMESSAGINGPORT', String(reliablePort));
      }
    } else if (template.id === 'rust') {
      envMap.set('RUST_RCON_WEB', '0');
      if (!envMap.has('RUST_SERVER_STARTUP_ARGUMENTS')) {
        envMap.set('RUST_SERVER_STARTUP_ARGUMENTS', '-batchmode -load -nographics +app.port -1');
      }
    } else if (template.id === 'palworld') {
      const gamePort = instance.ports.game ?? 8211;
      if (!envMap.has('PUBLIC_PORT')) {
        envMap.set('PUBLIC_PORT', String(gamePort));
      }
    } else if (template.id === 'project-zomboid') {
      envMap.set('UPNP', 'false');
    } else if (template.id === 'factorio') {
      if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() > 0) {
        if (!envMap.has('PUID')) envMap.set('PUID', String(process.getuid()));
        if (!envMap.has('PGID') && typeof process.getgid === 'function') envMap.set('PGID', String(process.getgid()));
      }
    } else if (template.id === 'minecraft-custom') {
      const currentType = String(envMap.get('TYPE') ?? '')
        .trim()
        .toUpperCase();
      if (currentType === 'AUTO_DETECT') {
        const dataPath = instanceDir ? path.join(instanceDir, 'data') : '';
        if (dataPath && fs.existsSync(path.join(dataPath, 'libraries', 'net', 'neoforged'))) {
          envMap.set('TYPE', 'NEOFORGE');
        } else if (dataPath && fs.existsSync(path.join(dataPath, 'libraries', 'net', 'minecraftforge'))) {
          envMap.set('TYPE', 'FORGE');
        } else if (dataPath && fs.existsSync(dataPath)) {
          const jars = fs
            .readdirSync(dataPath, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar'))
            .map((e) => e.name);
          const fabricJar = jars.find((j) => /^fabric-server/i.test(j));
          const customJar = jars.find((j) => !/installer\.jar$/i.test(j));
          if (fabricJar) {
            envMap.set('TYPE', 'FABRIC');
          } else if (customJar) {
            envMap.set('TYPE', 'CUSTOM');
            envMap.set('CUSTOM_SERVER', `/data/${customJar}`);
          } else {
            envMap.set('TYPE', 'FORGE');
          }
        } else {
          envMap.set('TYPE', 'FORGE');
        }
      }
    }

    if (isMinecraftGameId(template.id)) {
      const { initHeapMb, maxHeapMb } = computeDockerMinecraftHeapMb(instance.memoryLimitMb, template.id);
      envMap.delete('MEMORY');
      envMap.set('INIT_MEMORY', `${initHeapMb}M`);
      envMap.set('MAX_MEMORY', `${maxHeapMb}M`);
    }

    return Array.from(envMap.entries()).map(([k, v]) => `${k}=${v}`);
  }

  async start(
    instance: ServerInstance,
    template: GameTemplate,
    instanceDir: string,
    onLog: (line: string) => void,
    onExit: (code: number | null) => void,
    onStatus?: (status: 'installing' | 'starting') => void
  ): Promise<RuntimeStartResult> {
    const dockerSpec = template.runtimes.docker;
    if (!dockerSpec) {
      throw new Error(`Game template "${template.name}" does not define a Docker runtime.`);
    }

    const binds: string[] = [];
    for (const vol of dockerSpec.volumes) {
      const hostPath = path.join(instanceDir, vol.hostSubdir);
      fs.mkdirSync(hostPath, { recursive: true });
      binds.push(`${hostPath}:${vol.containerPath}`);
    }

    prepareDockerContainerFiles(instance, template, instanceDir, onLog);
    await this.prepareDockerCustomModpack(instance, template, instanceDir, onLog, onStatus);

    const image = this.resolveImage(instance, template);
    await this.pullImageIfNeeded(image, onLog, onStatus);

    const env = this.buildContainerEnv(instance, template, instanceDir);

    const { exposedPorts, portBindings } = buildDockerPortBindings(instance, template);

    if (this.beforeStartHook) {
      await this.beforeStartHook(instance, template, onLog);
    }
    onStatus?.('starting');

    // Remove previous stopped container with the same name so config/ports stay fresh
    const name = this.containerName(instance);
    try {
      const existing = this.docker.getContainer(name);
      const info = await existing.inspect();
      if (info.State.Running) {
        await existing.stop({ t: 15 });
      }
      await existing.remove({ force: true });
    } catch {
      // Container doesn't exist yet
    }

    const cpuHostConfig = buildDockerCpuHostConfig(instance.cpuLimitCores, instance.cpuPriority);
    const priority = instance.cpuPriority ?? 'normal';
    const mcHeapSummary = isMinecraftGameId(template.id)
      ? (() => {
          const { initHeapMb, maxHeapMb, overheadMb } = computeDockerMinecraftHeapMb(
            instance.memoryLimitMb,
            template.id
          );
          return ` — JVM heap: ${initHeapMb}M–${maxHeapMb}M, ${overheadMb}M off-heap headroom`;
        })()
      : '';
    onLog(
      `[Docker] Creating container ${name} (${image}) — CPU: ${formatCpuLimitSummary(instance.cpuLimitCores, priority)} (${CPU_PRIORITY_SHARES[priority]} shares)${mcHeapSummary}...`
    );
    const container = await this.docker.createContainer({
      name,
      Image: image,
      Env: env,
      Cmd: dockerSpec.command,
      ExposedPorts: exposedPorts,
      Tty: false,
      OpenStdin: true,
      Labels: {
        'serverforge.managed': 'true',
        'serverforge.instanceId': instance.id,
        'serverforge.gameId': instance.gameId,
      },
      HostConfig: {
        Binds: binds,
        PortBindings: portBindings,
        Memory: instance.memoryLimitMb * 1024 * 1024,
        ...cpuHostConfig,
        RestartPolicy: { Name: 'no' },
      },
    });

    await container.start();
    onLog(`[Docker] Container ${container.id.slice(0, 12)} started.`);

    this.attachLogs(instance.id, container, onLog);

    // Watch for container exit
    container
      .wait()
      .then((res: { StatusCode?: number }) => {
        this.detachLogs(instance.id);
        onExit(res.StatusCode ?? 0);
      })
      .catch(() => {
        this.detachLogs(instance.id);
        onExit(null);
      });

    return { externalId: container.id };
  }

  async updateCpuResources(
    instance: ServerInstance,
    onLog?: (line: string) => void
  ): Promise<{ appliedLive: boolean; warnings?: string[] }> {
    const id = instance.containerId || this.containerName(instance);
    let container: Docker.Container;
    let info: Docker.ContainerInspectInfo;
    try {
      container = this.docker.getContainer(id);
      info = await container.inspect();
    } catch {
      return { appliedLive: false };
    }

    if (!info.State?.Running) {
      return { appliedLive: false };
    }

    const priority: CpuPriority = instance.cpuPriority ?? 'normal';
    const payload: Record<string, number> = {
      CpuShares: CPU_PRIORITY_SHARES[priority],
    };

    const existingNanoCpus = info.HostConfig?.NanoCpus ?? 0;
    const existingCpuQuota = info.HostConfig?.CpuQuota ?? 0;

    if (
      typeof instance.cpuLimitCores === 'number' &&
      Number.isFinite(instance.cpuLimitCores) &&
      instance.cpuLimitCores > 0
    ) {
      if (existingNanoCpus > 0) {
        throw new Error(
          'This running container was created with a legacy NanoCpus limit. Restart the server once to enable live CPU quota resizing.'
        );
      }
      payload.CpuPeriod = DOCKER_CPU_PERIOD_US;
      payload.CpuQuota = Math.max(1000, Math.round(instance.cpuLimitCores * DOCKER_CPU_PERIOD_US));
    } else {
      if (existingNanoCpus > 0) {
        throw new Error(
          'This running container was created with a legacy NanoCpus limit. Restart the server once to remove the CPU cap.'
        );
      }
      if (existingCpuQuota > 0) {
        payload.CpuPeriod = DOCKER_CPU_PERIOD_US;
        payload.CpuQuota = -1;
      }
    }

    const res = (await container.update(payload)) as { Warnings?: string[] } | undefined;
    onLog?.(
      `[Docker] Applied live CPU update: ${formatCpuLimitSummary(instance.cpuLimitCores, priority)} (${CPU_PRIORITY_SHARES[priority]} shares)`
    );
    const warnings = Array.isArray(res?.Warnings) && res.Warnings.length > 0 ? res.Warnings : undefined;
    return { appliedLive: true, warnings };
  }

  private attachLogs(instanceId: string, container: Docker.Container, onLog: (line: string) => void): void {
    this.detachLogs(instanceId);
    container.logs({ follow: true, stdout: true, stderr: true, tail: 50 }, (err, stream) => {
      if (err || !stream) return;
      this.activeLogStreams.set(instanceId, stream);
      let leftover = '';
      stream.on('data', (chunk: Buffer) => {
        // Strip full ANSI escape sequences first (before control bytes), then Docker 8-byte header bytes
        const text = chunk
          .toString('utf8')
          .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
          .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
          .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
        const combined = leftover + text;
        const lines = combined.split(/\r?\n/);
        leftover = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) onLog(line);
        }
      });
    });
  }

  private detachLogs(instanceId: string): void {
    const stream = this.activeLogStreams.get(instanceId);
    if (stream && 'destroy' in stream && typeof stream.destroy === 'function') {
      stream.destroy();
    }
    this.activeLogStreams.delete(instanceId);
  }

  private async writeContainerStdin(container: Docker.Container, command: string): Promise<boolean> {
    const sanitized = command.replace(/[\r\n\x00-\x1f\x7f]/g, '').trim();
    if (!sanitized) return false;
    try {
      const stream = (await container.attach({
        stream: true,
        stdin: true,
        stdout: false,
        stderr: false,
        hijack: true,
      })) as unknown as NodeJS.ReadWriteStream & { destroy?: () => void };
      await new Promise<void>((resolve) => {
        const done = () => {
          try {
            stream.end();
          } catch {
            // ignore
          }
          try {
            stream.destroy?.();
          } catch {
            // ignore
          }
          resolve();
        };
        stream.once('error', done);
        stream.write(`${sanitized}\n`, 'utf8', () => {
          setTimeout(done, 50);
        });
      });
      return true;
    } catch {
      return false;
    }
  }

  async stop(instance: ServerInstance, template: GameTemplate, onLog: (line: string) => void): Promise<void> {
    const id = instance.containerId || this.containerName(instance);
    onLog(`[Docker] Initiating graceful save & shutdown for ${instance.name}...`);
    await this.queryService.performGracefulSave(instance, template);

    try {
      const container = this.docker.getContainer(id);
      const info = await container.inspect();
      if (info.State.Running) {
        if (template.lifecycle.saveMethod === 'stdin' && template.lifecycle.stopCommand) {
          await this.writeContainerStdin(container, template.lifecycle.stopCommand);
        }
        await container.stop({ t: template.lifecycle.gracefulStopTimeoutSeconds });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes('304') && !message.includes('404')) {
        throw err;
      }
    } finally {
      this.detachLogs(instance.id);
    }
    onLog(`[Docker] Container stopped cleanly.`);
  }

  async sendCommand(instance: ServerInstance, template: GameTemplate, command: string): Promise<string | null> {
    const rconReply = await this.queryService.sendRcon(instance, template, command);
    if (rconReply !== null) return rconReply;

    if (template.lifecycle.saveMethod === 'stdin') {
      const id = instance.containerId || this.containerName(instance);
      try {
        const container = this.docker.getContainer(id);
        const info = await container.inspect();
        if (info.State.Running) {
          const sent = await this.writeContainerStdin(container, command);
          if (sent) return 'Command written to container stdin.';
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  async getStats(instance: ServerInstance, template: GameTemplate): Promise<InstanceRuntimeStats | null> {
    const id = instance.containerId || this.containerName(instance);
    try {
      const container = this.docker.getContainer(id);
      const info = await container.inspect();
      if (!info.State.Running) return null;

      const rawStats = (await container.stats({ stream: false })) as {
        cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
        precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
        memory_stats?: DockerMemoryStats;
      };

      const cpuDelta =
        (rawStats.cpu_stats?.cpu_usage?.total_usage ?? 0) - (rawStats.precpu_stats?.cpu_usage?.total_usage ?? 0);
      const sysDelta = (rawStats.cpu_stats?.system_cpu_usage ?? 0) - (rawStats.precpu_stats?.system_cpu_usage ?? 0);
      const cpus = rawStats.cpu_stats?.online_cpus ?? 1;
      const cpuPercent = sysDelta > 0 ? Math.max(0, Number(((cpuDelta / sysDelta) * cpus * 100).toFixed(1))) : 0;
      const { activeBytes, cacheBytes } = calculateDockerMemoryBreakdown(rawStats.memory_stats);
      const memoryMb = Math.round(activeBytes / (1024 * 1024));
      const memoryCacheMb = Math.round(cacheBytes / (1024 * 1024));

      const startedAt = info.State.StartedAt ? new Date(info.State.StartedAt).getTime() : Date.now();
      const uptimeSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));

      const query = await this.queryService.queryPlayers(instance, template);
      return {
        cpuPercent,
        memoryMb,
        ...(memoryCacheMb > 0 ? { memoryCacheMb } : {}),
        playerCount: query.playerCount,
        maxPlayers: query.maxPlayers,
        players: query.players,
        uptimeSeconds,
        ...(query.satisfactory ? { satisfactory: query.satisfactory } : {}),
      };
    } catch {
      return null;
    }
  }

  async isRunning(instance: ServerInstance): Promise<boolean> {
    const id = instance.containerId || this.containerName(instance);
    try {
      const info = await this.docker.getContainer(id).inspect();
      return Boolean(info.State.Running);
    } catch {
      return false;
    }
  }

  async remove(instance: ServerInstance): Promise<void> {
    this.detachLogs(instance.id);
    const id = instance.containerId || this.containerName(instance);
    try {
      const container = this.docker.getContainer(id);
      await container.remove({ force: true });
    } catch {
      // Container already removed or never created
    }
  }
}
