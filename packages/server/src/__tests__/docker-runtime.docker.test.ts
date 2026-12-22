import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GameTemplateSchema, type GameTemplate, type ServerInstance } from '@serverforge/shared';
import { QueryService } from '../query/query-service.js';
import { DockerRuntimeAdapter } from '../runtimes/docker-runtime.js';

const RUN_DOCKER = process.env.RUN_DOCKER_TESTS === '1';

function makeAlpineTemplate(): GameTemplate {
  return GameTemplateSchema.parse({
    id: 'alpine-e2e-test',
    name: 'Alpine Integration Test',
    shortName: 'AlpineTest',
    category: 'sandbox',
    description: 'Lightweight alpine container for real Docker daemon integration tests',
    icon: 'box',
    defaultRuntime: 'docker',
    resources: { minRamGb: 0.5, recommendedRamGb: 1, minDiskGb: 1 },
    ports: [{ key: 'game', label: 'Game', defaultPort: 29999, protocol: 'tcp', primary: true }],
    runtimes: {
      preferred: 'docker',
      docker: {
        image: 'alpine:3.20',
        volumes: [{ hostSubdir: 'data', containerPath: '/data' }],
        envTemplate: {
          SF_MARKER: '{{SF_MARKER}}',
        },
        command: [
          'sh',
          '-c',
          'trap "echo DOCKER_SHUTTING_DOWN; exit 0" TERM INT; echo "DOCKER_READY $SF_MARKER"; echo "$SF_MARKER" > /data/marker.txt; while true; do sleep 1; done',
        ],
      },
    },
    query: { protocol: 'none' },
    lifecycle: {
      bootGraceSeconds: 15,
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

function makeInstance(slug: string): ServerInstance {
  const now = new Date().toISOString();
  return {
    id: `inst-${slug}`,
    slug,
    name: `Docker Test ${slug}`,
    gameId: 'alpine-e2e-test',
    runtime: 'docker',
    status: 'stopped',
    ports: {},
    config: { SF_MARKER: `hello-${slug}` },
    memoryLimitMb: 256,
    autoStart: false,
    autoRestartOnCrash: false,
    discordEnabled: false,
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
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 15_000, intervalMs = 150): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe.skipIf(!RUN_DOCKER)('DockerRuntimeAdapter Real Daemon Integration (alpine:3.20)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('starts real alpine container, mounts volume, streams logs, reports stats, and stops cleanly', async () => {
    const adapter = new DockerRuntimeAdapter(new QueryService());
    const available = await adapter.isAvailable();
    expect(available).toBe(true);

    const slug = `sf-it-${Date.now()}`;
    const instance = {
      ...makeInstance(slug),
      cpuLimitCores: 1.5,
      cpuPriority: 'high' as const,
    };
    const template = makeAlpineTemplate();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-docker-real-'));

    cleanups.push(async () => {
      await adapter.remove(instance).catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const logs: string[] = [];
    let exitCode: number | null | undefined;

    const { externalId } = await adapter.start(
      instance,
      template,
      tmpDir,
      (line) => logs.push(line),
      (code) => {
        exitCode = code;
      }
    );
    instance.containerId = externalId;

    await waitFor(() => logs.some((l) => l.includes(`DOCKER_READY hello-${slug}`)), 20_000);
    expect(await adapter.isRunning(instance)).toBe(true);

    const dockerClient = (
      adapter as unknown as {
        docker: {
          getContainer: (id: string) => {
            inspect: () => Promise<{ HostConfig?: { CpuQuota?: number; CpuPeriod?: number; CpuShares?: number } }>;
          };
        };
      }
    ).docker;
    const initialInspect = await dockerClient.getContainer(externalId).inspect();
    expect(initialInspect.HostConfig?.CpuQuota).toBe(150_000);
    expect(initialInspect.HostConfig?.CpuShares).toBe(2048);

    const liveUpdate = await adapter.updateCpuResources(
      { ...instance, cpuLimitCores: null, cpuPriority: 'low' },
      (line) => logs.push(line)
    );
    expect(liveUpdate.appliedLive).toBe(true);
    const updatedInspect = await dockerClient.getContainer(externalId).inspect();
    expect(updatedInspect.HostConfig?.CpuQuota ?? 0).toBeLessThanOrEqual(0);
    expect(updatedInspect.HostConfig?.CpuShares).toBe(512);

    // Host volume file written by container
    const markerFile = path.join(tmpDir, 'data', 'marker.txt');
    await waitFor(() => fs.existsSync(markerFile), 5_000);
    expect(fs.readFileSync(markerFile, 'utf8').trim()).toBe(`hello-${slug}`);

    // Real container stats
    const stats = await adapter.getStats(instance, template);
    expect(stats).not.toBeNull();
    expect(stats!.memoryMb).toBeGreaterThanOrEqual(0);
    expect(stats!.uptimeSeconds).toBeGreaterThanOrEqual(0);

    // Graceful stop
    await adapter.stop(instance, template, (line) => logs.push(line));
    await waitFor(() => exitCode !== undefined, 10_000);
    expect(await adapter.isRunning(instance)).toBe(false);
    expect(exitCode).toBe(0);

    await adapter.remove(instance);
  });
});
