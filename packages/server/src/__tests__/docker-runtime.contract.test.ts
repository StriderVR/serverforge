import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CPU_PRIORITY_SHARES,
  DOCKER_CPU_PERIOD_US,
  GameTemplateSchema,
  type GameTemplate,
  type ServerInstance,
} from '@serverforge/shared';
import { QueryService } from '../query/query-service.js';
import {
  buildDockerCpuHostConfig,
  buildDockerPortBindings,
  calculateDockerMemoryBreakdown,
  calculateDockerMemoryUsageBytes,
  computeDockerMinecraftHeapMb,
  DockerRuntimeAdapter,
  prepareDockerContainerFiles,
} from '../runtimes/docker-runtime.js';

function makeDockerTemplate(): GameTemplate {
  return GameTemplateSchema.parse({
    id: 'test-docker-game',
    name: 'Test Docker Game',
    shortName: 'TestDocker',
    category: 'sandbox',
    description: 'Contract test template for DockerRuntimeAdapter',
    icon: 'box',
    defaultRuntime: 'docker',
    resources: { minRamGb: 1, recommendedRamGb: 2, minDiskGb: 1 },
    ports: [
      { key: 'game', label: 'Game Port', defaultPort: 25565, protocol: 'both', primary: true },
      { key: 'rcon', label: 'RCON', defaultPort: 25575, protocol: 'tcp', internalOnly: true },
    ],
    runtimes: {
      preferred: 'docker',
      docker: {
        image: 'alpine:{{ALPINE_TAG}}',
        volumes: [{ hostSubdir: 'world', containerPath: '/data' }],
        envTemplate: {
          SERVER_NAME: '{{SERVER_NAME}}',
          MEMORY_MB: '{{MEMORY_MB}}',
          GLOBAL_KEY: '{{GLOBAL_SECRET}}',
          EMPTY_VAR: '{{UNSET_VAR}}',
        },
        command: ['sh', '-c', 'echo ready'],
      },
    },
    query: { protocol: 'none' },
    lifecycle: {
      bootGraceSeconds: 30,
      gracefulStopTimeoutSeconds: 10,
      saveMethod: 'none',
    },
    maintenance: {
      broadcastCommand: 'unsupported',
      playerCount: 'unsupported',
    },
    configFields: [],
  });
}

function makeInstance(overrides: Partial<ServerInstance> = {}): ServerInstance {
  const now = new Date().toISOString();
  return {
    id: 'inst-docker-1',
    slug: 'alpha-srv',
    name: 'Alpha Server',
    gameId: 'test-docker-game',
    runtime: 'docker',
    status: 'stopped',
    ports: { game: 25566, rcon: 25576 },
    config: { ALPINE_TAG: '3.20', SERVER_NAME: 'Alpha World' },
    memoryLimitMb: 2048,
    autoStart: false,
    autoRestartOnCrash: true,
    discordEnabled: true,
    containerId: null,
    externalDir: null,
    launchScript: null,
    lastError: null,
    lastCrash: null,
    backupPolicy: {
      enabled: false,
      scheduleMode: 'daily',
      intervalHours: 6,
      dailyTime: '03:00',
      onlyWhenRunning: true,
      maxCount: 10,
      maxTotalGb: 0,
      lastAutoBackupAt: null,
    },
    createdAt: now,
    updatedAt: now,
    lastStartedAt: null,
    ...overrides,
  };
}

interface FakeDockerState {
  imagePresent: boolean;
  existingContainerRunning: boolean;
  existingContainerPresent: boolean;
  createdPayload: Record<string, unknown> | null;
  dockerNcpu?: number;
  updatedPayloads?: Array<Record<string, unknown>>;
  inspectHostConfig?: Record<string, unknown>;
  memoryStats?: {
    usage?: number;
    stats?: {
      inactive_file?: number;
      total_inactive_file?: number;
      cache?: number;
    };
  };
  pulledImages: string[];
  startedIds: string[];
  stoppedIds: string[];
  removedIds: string[];
  running: boolean;
  waitResolver: ((statusCode: number) => void) | null;
  logChunks: Buffer[];
  attachedStdinWrites?: string[];
}

function encodeDockerMultiplexFrame(streamType: 1 | 2, text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function startFakeDockerDaemon(state: FakeDockerState): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname.replace(/^\/v\d+\.\d+/, '');
    const method = req.method ?? 'GET';

    const readBody = async (): Promise<string> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString('utf8');
    };

    if (method === 'GET' && pathname === '/_ping') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('OK');
      return;
    }

    if (method === 'GET' && pathname === '/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ NCPU: state.dockerNcpu ?? 6 }));
      return;
    }

    if (method === 'GET' && pathname.startsWith('/images/') && pathname.endsWith('/json')) {
      if (state.imagePresent) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Id: 'sha256:fakeimage' }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'No such image' }));
      }
      return;
    }

    if (method === 'POST' && pathname === '/images/create') {
      const fromImage = url.searchParams.get('fromImage') ?? '';
      const tag = url.searchParams.get('tag');
      state.pulledImages.push(tag ? `${fromImage}:${tag}` : fromImage);
      state.imagePresent = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(JSON.stringify({ status: 'Pulling from library/alpine', id: '3.20' }) + '\n');
      res.write(JSON.stringify({ status: 'Status: Downloaded newer image' }) + '\n');
      res.end();
      return;
    }

    if (method === 'POST' && pathname === '/containers/create') {
      void readBody().then((raw) => {
        state.createdPayload = JSON.parse(raw) as Record<string, unknown>;
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Id: 'abcdef1234567890fedcba', Warnings: [] }));
      });
      return;
    }

    const inspectMatch = pathname.match(/^\/containers\/([^/]+)\/json$/);
    if (method === 'GET' && inspectMatch) {
      const target = decodeURIComponent(inspectMatch[1]);
      if (target.startsWith('serverforge-') && !state.existingContainerPresent && !state.createdPayload) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'No such container' }));
        return;
      }
      const isRunning = state.createdPayload ? state.running : state.existingContainerRunning;
      const createdHostConfig = (state.createdPayload?.HostConfig as Record<string, unknown> | undefined) ?? {};
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          Id: 'abcdef1234567890fedcba',
          State: {
            Running: isRunning,
            StartedAt: new Date(Date.now() - 45_000).toISOString(),
          },
          HostConfig: state.inspectHostConfig ?? createdHostConfig,
        })
      );
      return;
    }

    const updateMatch = pathname.match(/^\/containers\/([^/]+)\/update$/);
    if (method === 'POST' && updateMatch) {
      void readBody().then((raw) => {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        state.updatedPayloads?.push(parsed);
        state.inspectHostConfig = { ...(state.inspectHostConfig ?? {}), ...parsed };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Warnings: [] }));
      });
      return;
    }

    const startMatch = pathname.match(/^\/containers\/([^/]+)\/start$/);
    if (method === 'POST' && startMatch) {
      state.startedIds.push(decodeURIComponent(startMatch[1]));
      state.running = true;
      res.writeHead(204);
      res.end();
      return;
    }

    const stopMatch = pathname.match(/^\/containers\/([^/]+)\/stop$/);
    if (method === 'POST' && stopMatch) {
      state.stoppedIds.push(decodeURIComponent(stopMatch[1]));
      state.running = false;
      state.existingContainerRunning = false;
      res.writeHead(204);
      res.end();
      return;
    }

    const removeMatch = pathname.match(/^\/containers\/([^/]+)$/);
    if (method === 'DELETE' && removeMatch) {
      state.removedIds.push(decodeURIComponent(removeMatch[1]));
      state.existingContainerPresent = false;
      state.running = false;
      res.writeHead(204);
      res.end();
      return;
    }

    const logsMatch = pathname.match(/^\/containers\/([^/]+)\/logs$/);
    if (method === 'GET' && logsMatch) {
      res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' });
      for (const chunk of state.logChunks) {
        res.write(chunk);
      }
      res.end();
      return;
    }

    const waitMatch = pathname.match(/^\/containers\/([^/]+)\/wait$/);
    if (method === 'POST' && waitMatch) {
      state.waitResolver = (statusCode: number) => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ StatusCode: statusCode }));
        }
      };
      return;
    }

    const statsMatch = pathname.match(/^\/containers\/([^/]+)\/stats$/);
    if (method === 'GET' && statsMatch) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          cpu_stats: {
            cpu_usage: { total_usage: 500_000_000 },
            system_cpu_usage: 2_000_000_000,
            online_cpus: 4,
          },
          precpu_stats: {
            cpu_usage: { total_usage: 400_000_000 },
            system_cpu_usage: 1_000_000_000,
          },
          memory_stats: state.memoryStats ?? {
            usage: 512 * 1024 * 1024,
          },
        })
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: `Unhandled fake docker route: ${method} ${pathname}` }));
  });

  const openSockets = new Set<import('node:stream').Duplex>();
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname.replace(/^\/v\d+\.\d+/, '');
    if (/^\/containers\/[^/]+\/attach$/.test(pathname)) {
      openSockets.add(socket);
      socket.once('close', () => openSockets.delete(socket));
      socket.write(
        'HTTP/1.1 101 UPGRADED\r\n' +
          'Content-Type: application/vnd.docker.raw-stream\r\n' +
          'Connection: Upgrade\r\n' +
          'Upgrade: tcp\r\n\r\n'
      );
      socket.on('data', (chunk: Buffer) => {
        state.attachedStdinWrites?.push(chunk.toString('utf8'));
      });
      socket.on('end', () => socket.destroy());
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        state.waitResolver?.(0);
        for (const s of openSockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

describe('DockerRuntimeAdapter Contract Suite (Fake Docker Engine HTTP)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('buildDockerPortBindings isolates internalOnly ports to 127.0.0.1 and expands protocol=both', () => {
    const template = makeDockerTemplate();
    const instance = makeInstance();
    const { exposedPorts, portBindings } = buildDockerPortBindings(instance, template);

    expect(Object.keys(exposedPorts).sort()).toEqual(['25566/tcp', '25566/udp', '25576/tcp']);
    expect(portBindings['25566/tcp']).toEqual([{ HostPort: '25566' }]);
    expect(portBindings['25566/udp']).toEqual([{ HostPort: '25566' }]);
    expect(portBindings['25576/tcp']).toEqual([{ HostIp: '127.0.0.1', HostPort: '25576' }]);
  });

  it('pulls missing image, replaces stale container, mounts volumes, streams logs, computes stats, stops & removes', async () => {
    const state: FakeDockerState = {
      imagePresent: false,
      existingContainerPresent: true,
      existingContainerRunning: true,
      createdPayload: null,
      pulledImages: [],
      startedIds: [],
      stoppedIds: [],
      removedIds: [],
      running: false,
      waitResolver: null,
      logChunks: [
        encodeDockerMultiplexFrame(1, 'Booting fake server...\n'),
        encodeDockerMultiplexFrame(2, 'Warning: test stderr line\n'),
      ],
    };

    const daemon = await startFakeDockerDaemon(state);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-docker-contract-'));
    cleanups.push(async () => {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const queryService = new QueryService();
    const saveSpy = vi.spyOn(queryService, 'performGracefulSave').mockResolvedValue(true);
    vi.spyOn(queryService, 'queryPlayers').mockResolvedValue({
      playerCount: 3,
      maxPlayers: 20,
      players: ['Alice', 'Bob', 'Charlie'],
    });

    const adapter = new DockerRuntimeAdapter(queryService, () => ({ GLOBAL_SECRET: 'vault-value' }), {
      host: '127.0.0.1',
      port: daemon.port,
    });

    expect(await adapter.isAvailable()).toBe(true);

    const template = makeDockerTemplate();
    const instance = makeInstance();
    const logs: string[] = [];
    let exitCode: number | null | undefined;

    const startRes = await adapter.start(
      instance,
      template,
      tmpDir,
      (line) => logs.push(line),
      (code) => {
        exitCode = code;
      }
    );

    expect(startRes.externalId).toBe('abcdef1234567890fedcba');
    expect(state.pulledImages).toEqual(['alpine:3.20']);
    // Stale pre-existing container was stopped and removed before creating the fresh one
    expect(state.stoppedIds).toContain('serverforge-alpha-srv');
    expect(state.removedIds).toContain('serverforge-alpha-srv');
    expect(state.startedIds).toEqual(['abcdef1234567890fedcba']);

    // Verify container creation payload (env rendering, memory limit, volume bind, labels)
    expect(state.createdPayload).not.toBeNull();
    expect(state.createdPayload?.Image).toBe('alpine:3.20');
    expect(state.createdPayload?.Env).toEqual(
      expect.arrayContaining(['SERVER_NAME=Alpha World', 'MEMORY_MB=2048', 'GLOBAL_KEY=vault-value'])
    );
    expect(state.createdPayload?.Env).not.toEqual(expect.arrayContaining([expect.stringMatching(/^EMPTY_VAR=/)]));
    const hostConfig = state.createdPayload?.HostConfig as {
      Binds: string[];
      Memory: number;
      PortBindings: Record<string, unknown>;
    };
    expect(hostConfig.Memory).toBe(2048 * 1024 * 1024);
    expect(hostConfig.Binds).toEqual([`${path.join(tmpDir, 'world')}:/data`]);
    expect(fs.existsSync(path.join(tmpDir, 'world'))).toBe(true);

    // Wait briefly for log stream chunks to flush
    await new Promise((r) => setTimeout(r, 80));
    expect(logs.some((l) => l.includes('Booting fake server...'))).toBe(true);
    expect(logs.some((l) => l.includes('Warning: test stderr line'))).toBe(true);

    // Stats calculation (delta 100M / 1000M * 4 cpus * 100 = 40.0%, 512 MB)
    const runningInst = { ...instance, containerId: startRes.externalId };
    expect(await adapter.isRunning(runningInst)).toBe(true);
    const stats = await adapter.getStats(runningInst, template);
    expect(stats).not.toBeNull();
    expect(stats?.cpuPercent).toBe(40);
    expect(stats?.memoryMb).toBe(512);
    expect(stats?.playerCount).toBe(3);
    expect(stats?.players).toEqual(['Alice', 'Bob', 'Charlie']);

    // Trigger container exit and verify onExit callback fires
    state.waitResolver?.(137);
    await new Promise((r) => setTimeout(r, 50));
    expect(exitCode).toBe(137);

    // Stop calls graceful save and container.stop
    await adapter.stop(runningInst, template, (line) => logs.push(line));
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(state.stoppedIds).toContain('abcdef1234567890fedcba');
    expect(await adapter.isRunning(runningInst)).toBe(false);

    // Remove deletes the container
    await adapter.remove(runningInst);
    expect(state.removedIds).toContain('abcdef1234567890fedcba');
  });

  it('returns false from isAvailable() when Docker Engine endpoint is unreachable', async () => {
    const adapter = new DockerRuntimeAdapter(new QueryService(), () => ({}), {
      host: '127.0.0.1',
      port: 1,
    });
    expect(await adapter.isAvailable()).toBe(false);
  });

  it('builds Docker CPU HostConfig and applies live container updates cleanly', async () => {
    expect(buildDockerCpuHostConfig(null, 'normal')).toEqual({
      CpuShares: CPU_PRIORITY_SHARES.normal,
    });
    expect(buildDockerCpuHostConfig(2.5, 'high')).toEqual({
      CpuPeriod: DOCKER_CPU_PERIOD_US,
      CpuQuota: 250_000,
      CpuShares: CPU_PRIORITY_SHARES.high,
    });

    const state: FakeDockerState = {
      imagePresent: true,
      existingContainerPresent: false,
      existingContainerRunning: false,
      createdPayload: null,
      dockerNcpu: 6,
      updatedPayloads: [],
      pulledImages: [],
      startedIds: [],
      stoppedIds: [],
      removedIds: [],
      running: false,
      waitResolver: null,
      logChunks: [],
    };
    const daemon = await startFakeDockerDaemon(state);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-docker-cpu-'));
    cleanups.push(async () => {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const adapter = new DockerRuntimeAdapter(new QueryService(), () => ({}), {
      host: '127.0.0.1',
      port: daemon.port,
    });
    const template = makeDockerTemplate();

    expect(await adapter.getDockerCpuCount()).toBe(6);

    const inst = makeInstance({ cpuLimitCores: 1.5, cpuPriority: 'high', containerId: null });
    const logs: string[] = [];
    const { externalId } = await adapter.start(
      inst,
      template,
      tmpDir,
      (line) => logs.push(line),
      () => {}
    );
    const runningInst: ServerInstance = { ...inst, containerId: externalId, status: 'running' };

    const createdHostConfig = state.createdPayload?.HostConfig as Record<string, unknown>;
    expect(createdHostConfig.CpuPeriod).toBe(DOCKER_CPU_PERIOD_US);
    expect(createdHostConfig.CpuQuota).toBe(150_000);
    expect(createdHostConfig.CpuShares).toBe(CPU_PRIORITY_SHARES.high);

    const capUpdate = await adapter.updateCpuResources(
      { ...runningInst, cpuLimitCores: 2.5, cpuPriority: 'normal' },
      (line) => logs.push(line)
    );
    expect(capUpdate.appliedLive).toBe(true);
    expect(state.updatedPayloads?.[0]).toEqual({
      CpuPeriod: DOCKER_CPU_PERIOD_US,
      CpuQuota: 250_000,
      CpuShares: CPU_PRIORITY_SHARES.normal,
    });

    const clearCap = await adapter.updateCpuResources(
      { ...runningInst, cpuLimitCores: null, cpuPriority: 'low' },
      (line) => logs.push(line)
    );
    expect(clearCap.appliedLive).toBe(true);
    expect(state.updatedPayloads?.[1]).toEqual({
      CpuPeriod: DOCKER_CPU_PERIOD_US,
      CpuQuota: -1,
      CpuShares: CPU_PRIORITY_SHARES.low,
    });

    // Stopped/missing container skips live docker call cleanly
    state.running = false;
    const stoppedUpdate = await adapter.updateCpuResources(
      { ...runningInst, status: 'stopped', cpuLimitCores: 2 },
      (line) => logs.push(line)
    );
    expect(stoppedUpdate.appliedLive).toBe(false);

    // Legacy NanoCpus container must fail clearly with restart guidance
    state.running = true;
    state.inspectHostConfig = { NanoCpus: 2_000_000_000 };
    await expect(
      adapter.updateCpuResources({ ...runningInst, cpuLimitCores: 3 }, (line) => logs.push(line))
    ).rejects.toThrow(/NanoCpus|restart/i);
  });

  it('calculateDockerMemoryBreakdown and calculateDockerMemoryUsageBytes subtract Linux page cache on cgroup v2 and v1', () => {
    const MB = 1024 * 1024;
    // cgroup v2 (Docker Desktop / modern Linux): subtract inactive_file
    expect(
      calculateDockerMemoryBreakdown({
        usage: 14 * 1024 * MB,
        stats: { inactive_file: 10 * 1024 * MB },
      })
    ).toEqual({
      activeBytes: 4 * 1024 * MB,
      cacheBytes: 10 * 1024 * MB,
    });
    expect(
      calculateDockerMemoryUsageBytes({
        usage: 14 * 1024 * MB,
        stats: { inactive_file: 10 * 1024 * MB },
      })
    ).toBe(4 * 1024 * MB);

    // cgroup v1: prefer total_inactive_file
    expect(
      calculateDockerMemoryBreakdown({
        usage: 8 * 1024 * MB,
        stats: { total_inactive_file: 3 * 1024 * MB, cache: 5 * 1024 * MB },
      })
    ).toEqual({
      activeBytes: 5 * 1024 * MB,
      cacheBytes: 3 * 1024 * MB,
    });

    // legacy cgroup v1 fallback: subtract cache when total_inactive_file is absent
    expect(
      calculateDockerMemoryBreakdown({
        usage: 6 * 1024 * MB,
        stats: { cache: 2 * 1024 * MB },
      })
    ).toEqual({
      activeBytes: 4 * 1024 * MB,
      cacheBytes: 2 * 1024 * MB,
    });

    // missing stats, zero usage, and underflow protection
    expect(calculateDockerMemoryBreakdown({ usage: 512 * MB })).toEqual({
      activeBytes: 512 * MB,
      cacheBytes: 0,
    });
    expect(calculateDockerMemoryBreakdown({ usage: 100 * MB, stats: { inactive_file: 200 * MB } })).toEqual({
      activeBytes: 100 * MB,
      cacheBytes: 0,
    });
    expect(calculateDockerMemoryBreakdown(undefined)).toEqual({
      activeBytes: 0,
      cacheBytes: 0,
    });
  });

  it('getStats excludes cgroup v2 inactive_file page cache and exposes memoryCacheMb', async () => {
    const MB = 1024 * 1024;
    const state: FakeDockerState = {
      imagePresent: true,
      existingContainerPresent: true,
      existingContainerRunning: true,
      createdPayload: null,
      memoryStats: {
        usage: 14_000 * MB,
        stats: {
          inactive_file: 9_800 * MB,
        },
      },
      pulledImages: [],
      startedIds: [],
      stoppedIds: [],
      removedIds: [],
      running: true,
      waitResolver: null,
      logChunks: [],
    };

    const daemon = await startFakeDockerDaemon(state);
    cleanups.push(daemon.close);

    const queryService = new QueryService();
    vi.spyOn(queryService, 'queryPlayers').mockResolvedValue({
      playerCount: 5,
      maxPlayers: 10,
      players: ['Alex', 'Steve'],
    });

    const adapter = new DockerRuntimeAdapter(queryService, () => ({}), {
      host: '127.0.0.1',
      port: daemon.port,
    });

    const stats = await adapter.getStats(
      makeInstance({ containerId: 'abcdef1234567890fedcba', memoryLimitMb: 14 * 1024 }),
      makeDockerTemplate()
    );
    expect(stats).not.toBeNull();
    expect(stats?.memoryMb).toBe(4200);
    expect(stats?.memoryCacheMb).toBe(9800);
  });

  it('computeDockerMinecraftHeapMb and buildContainerEnv use INIT_MEMORY/MAX_MEMORY for Minecraft and leave non-Minecraft untouched', () => {
    expect(computeDockerMinecraftHeapMb(14 * 1024, 'minecraft-curseforge')).toEqual({
      initHeapMb: 2048,
      maxHeapMb: 12544,
      overheadMb: 1792,
    });

    const adapter = new DockerRuntimeAdapter(new QueryService());
    const mcTemplate = GameTemplateSchema.parse({
      ...makeDockerTemplate(),
      id: 'minecraft-curseforge',
      runtimes: {
        preferred: 'docker',
        docker: {
          image: 'itzg/minecraft-server:java21',
          volumes: [{ hostSubdir: 'data', containerPath: '/data' }],
          envTemplate: {
            EULA: 'TRUE',
            MEMORY: '{{MEMORY_MB}}M',
            USE_AIKAR_FLAGS: 'true',
          },
        },
      },
    });
    const mcInstance = makeInstance({
      gameId: 'minecraft-curseforge',
      memoryLimitMb: 14 * 1024,
    });

    const mcEnv = adapter.buildContainerEnv(mcInstance, mcTemplate);
    expect(mcEnv).toContain('INIT_MEMORY=2048M');
    expect(mcEnv).toContain('MAX_MEMORY=12544M');
    expect(mcEnv).not.toEqual(expect.arrayContaining([expect.stringMatching(/^MEMORY=/)]));

    const nonMcTemplate = GameTemplateSchema.parse({
      ...makeDockerTemplate(),
      id: 'palworld',
      runtimes: {
        preferred: 'docker',
        docker: {
          image: 'thijsvanloef/palworld-server-docker:latest',
          volumes: [{ hostSubdir: 'palworld', containerPath: '/palworld' }],
          envTemplate: {
            MEMORY: '{{MEMORY_MB}}M',
          },
        },
      },
    });
    const nonMcEnv = adapter.buildContainerEnv(
      makeInstance({ gameId: 'palworld', memoryLimitMb: 8192 }),
      nonMcTemplate
    );
    expect(nonMcEnv).toContain('MEMORY=8192M');
    expect(nonMcEnv).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(INIT|MAX)_MEMORY=/)]));
  });

  it('resolves RimWorld Together GHCR tags, syncs ServerConfig/PasswordConfig, and sends sanitized commands over Docker stdin', async () => {
    const state: FakeDockerState = {
      imagePresent: true,
      existingContainerPresent: false,
      existingContainerRunning: false,
      createdPayload: null,
      pulledImages: [],
      startedIds: [],
      stoppedIds: [],
      removedIds: [],
      running: true,
      waitResolver: null,
      logChunks: [],
      attachedStdinWrites: [],
    };
    const daemon = await startFakeDockerDaemon(state);
    try {
      const adapter = new DockerRuntimeAdapter(new QueryService(), () => ({}), {
        host: '127.0.0.1',
        port: daemon.port,
      });
      const rwTemplate = GameTemplateSchema.parse({
        ...makeDockerTemplate(),
        id: 'rimworld-together',
        name: 'RimWorld Together',
        ports: [{ key: 'game', label: 'Game Port', defaultPort: 25555, protocol: 'tcp', primary: true }],
        runtimes: {
          preferred: 'docker',
          docker: {
            image: 'ghcr.io/rimworld-together/rimworld-together:latest',
            volumes: [{ hostSubdir: 'data', containerPath: '/Data' }],
            envTemplate: {},
          },
        },
        lifecycle: {
          bootGraceSeconds: 60,
          gracefulStopTimeoutSeconds: 15,
          saveMethod: 'stdin',
          saveCommand: 'backup',
          stopCommand: 'quit',
        },
        maintenance: { broadcastCommand: 'broadcast {message}', playerCount: 'unsupported' },
      });

      expect(
        adapter.resolveImage(
          makeInstance({ gameId: 'rimworld-together', config: { RIMWORLD_VERSION: '1.7' } }),
          rwTemplate
        )
      ).toBe('ghcr.io/rimworld-together/rimworld-together:latest');
      expect(
        adapter.resolveImage(
          makeInstance({ gameId: 'rimworld-together', config: { RIMWORLD_VERSION: '1.6' } }),
          rwTemplate
        )
      ).toBe('ghcr.io/rimworld-together/rimworld-together:26.10.15.1');
      expect(
        adapter.resolveImage(
          makeInstance({ gameId: 'rimworld-together', config: { SERVER_RELEASE_TAG: '26.11.21.1_(1)' } }),
          rwTemplate
        )
      ).toBe('ghcr.io/rimworld-together/rimworld-together:26.11.21.1_-1-');

      const instanceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-rwt-docker-'));
      try {
        const inst = makeInstance({
          gameId: 'rimworld-together',
          containerId: 'abcdef1234567890fedcba',
          ports: { game: 25566 },
          config: { SERVER_NAME: 'Docker Rim', SERVER_PASSWORD: 'testpass123' },
        });
        const logs: string[] = [];
        prepareDockerContainerFiles(inst, rwTemplate, instanceDir, (l) => logs.push(l));

        const serverCfg = JSON.parse(
          fs.readFileSync(path.join(instanceDir, 'data', 'Configs', 'ServerConfig.json'), 'utf8')
        );
        const pwCfg = JSON.parse(
          fs.readFileSync(path.join(instanceDir, 'data', 'Configs', 'PasswordConfig.json'), 'utf8')
        );
        expect(serverCfg.Port).toBe(25566);
        expect(serverCfg.UseUPnP).toBe(false);
        expect(serverCfg.EnableServerBrowser).toBe(false);
        expect(pwCfg.Password).toBe('7E6E0C3079A08C5CC6036789B57E951F65F82383913BA1A49AE992544F1B4B6E');

        state.createdPayload = { Image: 'ghcr.io/rimworld-together/rimworld-together:latest' };
        const reply = await adapter.sendCommand(inst, rwTemplate, 'broadcast hello\r\nresetserver');
        expect(reply).toBe('Command written to container stdin.');
        await adapter.stop(inst, rwTemplate, (l) => logs.push(l));

        const combined = (state.attachedStdinWrites ?? []).join('');
        expect(combined).toContain('broadcast helloresetserver\n');
        expect(combined).toContain('quit\n');
        expect(state.stoppedIds).toContain('abcdef1234567890fedcba');
      } finally {
        fs.rmSync(instanceDir, { recursive: true, force: true });
      }
    } finally {
      await daemon.close();
    }
  });

  it('resolves Vintage Story Docker image tags and syncs serverconfig.json before container boot', async () => {
    const state: FakeDockerState = {
      imagePresent: true,
      existingContainerPresent: false,
      existingContainerRunning: false,
      createdPayload: null,
      pulledImages: [],
      startedIds: [],
      stoppedIds: [],
      removedIds: [],
      running: true,
      waitResolver: null,
      logChunks: [],
      attachedStdinWrites: [],
    };
    const daemon = await startFakeDockerDaemon(state);
    try {
      const adapter = new DockerRuntimeAdapter(new QueryService(), () => ({}), {
        host: '127.0.0.1',
        port: daemon.port,
      });
      const vsTemplate = GameTemplateSchema.parse({
        ...makeDockerTemplate(),
        id: 'vintage-story',
        name: 'Vintage Story',
        ports: [{ key: 'game', label: 'Game Port', defaultPort: 42420, protocol: 'both', primary: true }],
        runtimes: {
          preferred: 'docker',
          docker: {
            image: 'devidian/vintagestory:latest',
            stopSignal: 'SIGINT',
            volumes: [{ hostSubdir: 'data', containerPath: '/gamedata' }],
            envTemplate: { VS_DATA_PATH: '/gamedata' },
          },
        },
        lifecycle: {
          bootGraceSeconds: 90,
          gracefulStopTimeoutSeconds: 45,
          saveMethod: 'stdin',
          saveCommand: '/autosavenow',
          stopCommand: '/stop',
        },
        maintenance: { broadcastCommand: '/announce {message}', playerCount: 'query' },
      });

      expect(
        adapter.resolveImage(makeInstance({ gameId: 'vintage-story', config: { VS_CHANNEL: 'stable' } }), vsTemplate)
      ).toBe('devidian/vintagestory:latest');
      expect(
        adapter.resolveImage(makeInstance({ gameId: 'vintage-story', config: { VS_CHANNEL: 'unstable' } }), vsTemplate)
      ).toBe('devidian/vintagestory:unstable');
      expect(
        adapter.resolveImage(makeInstance({ gameId: 'vintage-story', config: { VS_VERSION: '1.22.7' } }), vsTemplate)
      ).toBe('devidian/vintagestory:1.22.7');

      const instanceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-vs-docker-'));
      try {
        const inst = makeInstance({
          gameId: 'vintage-story',
          containerId: 'fedcba0987654321abcdef',
          ports: { game: 42430 },
          config: { SERVER_NAME: 'Docker Vintage', WELCOME_MESSAGE: '', WHITELIST_MODE: '1' },
        });
        const logs: string[] = [];
        prepareDockerContainerFiles(inst, vsTemplate, instanceDir, (l) => logs.push(l));

        const cfg = JSON.parse(fs.readFileSync(path.join(instanceDir, 'data', 'serverconfig.json'), 'utf8'));
        expect(cfg.ServerName).toBe('Docker Vintage');
        expect(cfg.WelcomeMessage).toBe('');
        expect(cfg.Port).toBe(42430);
        expect(cfg.WhitelistMode).toBe(1);
        expect(cfg.ModPaths).toContain('Mods');

        state.createdPayload = { Image: 'devidian/vintagestory:latest' };
        const reply = await adapter.sendCommand(inst, vsTemplate, '/announce Server restarting');
        expect(reply).toBe('Command written to container stdin.');
        await adapter.stop(inst, vsTemplate, (l) => logs.push(l));
        const combined = (state.attachedStdinWrites ?? []).join('');
        expect(combined).toContain('/announce Server restarting\n');
        expect(combined).toContain('/stop\n');
      } finally {
        fs.rmSync(instanceDir, { recursive: true, force: true });
      }
    } finally {
      await daemon.close();
    }
  });
});
