import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostMetrics, ServerInstance } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';

describe('Docker CPU Resource Controls End-to-End', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(): Promise<{ sf: ServerForgeApp; authHeaders: { authorization: string } }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cpu-ctrl-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    sf.telemetry.setCpuOverrideForTesting({ hostCores: 8, dockerCores: 6 });

    cleanups.push(async () => {
      sf.telemetry.setCpuOverrideForTesting(null);
      sf.telemetry.setMemoryOverrideForTesting(null);
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'owner', password: 'super-secret-password' },
    });
    expect(setupRes.statusCode).toBe(200);
    const { token } = setupRes.json() as { token: string };
    return {
      sf,
      authHeaders: { authorization: `Bearer ${token}` },
    };
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('inherits system default CPU cap and priority for Docker servers unless explicitly overridden', async () => {
    const { authHeaders, sf } = await makeApp();

    const saveSettingsRes = await sf.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: authHeaders,
      payload: {
        defaultCpuLimitCores: 2,
        defaultCpuPriority: 'high',
        hostCpuReserveCores: 2,
        enforceCpuReserveGuardrail: false,
      },
    });
    expect(saveSettingsRes.statusCode).toBe(200);

    // Inherit defaults when omitted
    const inheritedRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'Inherited Docker',
        gameId: 'ark-survival-ascended',
        runtime: 'docker',
        startImmediately: false,
      },
    });
    expect(inheritedRes.statusCode).toBe(201);
    const inherited = inheritedRes.json() as ServerInstance;
    expect(inherited.cpuLimitCores).toBe(2);
    expect(inherited.cpuPriority).toBe('high');

    // Explicit override takes precedence (including explicit null for Unlimited)
    const overrideRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'Explicit Docker',
        gameId: 'palworld',
        runtime: 'docker',
        cpuLimitCores: null,
        cpuPriority: 'low',
        startImmediately: false,
      },
    });
    expect(overrideRes.statusCode).toBe(201);
    const overridden = overrideRes.json() as ServerInstance;
    expect(overridden.cpuLimitCores).toBeNull();
    expect(overridden.cpuPriority).toBe('low');
  });

  it('updates Docker CPU cap & priority via PATCH /api/instances/:id/cpu (stopped, live, clear, native reject, host cap)', async () => {
    const { authHeaders, sf } = await makeApp();
    sf.telemetry.setCpuOverrideForTesting({ hostCores: 4, dockerCores: 4 });

    // Create stopped Docker server
    const dockerRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'Palworld Docker',
        gameId: 'palworld',
        runtime: 'docker',
        cpuLimitCores: 1,
        cpuPriority: 'normal',
        startImmediately: false,
      },
    });
    expect(dockerRes.statusCode).toBe(201);
    const dockerInst = dockerRes.json() as ServerInstance;

    // 1. Update stopped Docker server -> appliedLive: false, persisted
    const stoppedPatch = await sf.app.inject({
      method: 'PATCH',
      url: `/api/instances/${dockerInst.id}/cpu`,
      headers: authHeaders,
      payload: { cpuLimitCores: 2, cpuPriority: 'high' },
    });
    expect(stoppedPatch.statusCode).toBe(200);
    const stoppedJson = stoppedPatch.json() as {
      ok: boolean;
      appliedLive: boolean;
      warning: string | null;
      instance: ServerInstance;
    };
    expect(stoppedJson.ok).toBe(true);
    expect(stoppedJson.appliedLive).toBe(false);
    expect(stoppedJson.instance.cpuLimitCores).toBe(2);
    expect(stoppedJson.instance.cpuPriority).toBe('high');

    const getStopped = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${dockerInst.id}`,
      headers: authHeaders,
    });
    expect(getStopped.statusCode).toBe(200);
    expect(getStopped.json().cpuLimitCores).toBe(2);
    expect(getStopped.json().cpuPriority).toBe('high');

    // 2. Start container, then adjust live without restarting
    const startRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${dockerInst.id}/start`,
      headers: authHeaders,
      payload: {},
    });
    expect(startRes.statusCode).toBe(200);

    const livePatch = await sf.app.inject({
      method: 'PATCH',
      url: `/api/instances/${dockerInst.id}/cpu`,
      headers: authHeaders,
      payload: { cpuLimitCores: 1.5, cpuPriority: 'low' },
    });
    expect(livePatch.statusCode).toBe(200);
    const liveJson = livePatch.json() as { appliedLive: boolean; instance: ServerInstance };
    expect(liveJson.appliedLive).toBe(true);
    expect(liveJson.instance.status).toBe('running');
    expect(liveJson.instance.cpuLimitCores).toBe(1.5);
    expect(liveJson.instance.cpuPriority).toBe('low');

    // 3. Clear cap back to null (Unlimited) while running
    const clearPatch = await sf.app.inject({
      method: 'PATCH',
      url: `/api/instances/${dockerInst.id}/cpu`,
      headers: authHeaders,
      payload: { cpuLimitCores: null, cpuPriority: 'normal' },
    });
    expect(clearPatch.statusCode).toBe(200);
    expect(clearPatch.json().appliedLive).toBe(true);
    expect(clearPatch.json().instance.cpuLimitCores).toBeNull();
    expect(clearPatch.json().instance.cpuPriority).toBe('normal');

    // 4. Reject cap exceeding effective host cores (4 cores) with 409
    const exceedHostPatch = await sf.app.inject({
      method: 'PATCH',
      url: `/api/instances/${dockerInst.id}/cpu`,
      headers: authHeaders,
      payload: { cpuLimitCores: 6 },
    });
    expect(exceedHostPatch.statusCode).toBe(409);

    // 5. Reject Native runtime instance with 400
    const nativeRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'Minecraft Native',
        gameId: 'minecraft',
        runtime: 'native',
        startImmediately: false,
      },
    });
    expect(nativeRes.statusCode).toBe(201);
    const nativeInst = nativeRes.json() as ServerInstance;

    const nativePatch = await sf.app.inject({
      method: 'PATCH',
      url: `/api/instances/${nativeInst.id}/cpu`,
      headers: authHeaders,
      payload: { cpuLimitCores: 2 },
    });
    expect(nativePatch.statusCode).toBe(400);
  });

  it('tracks /api/metrics CPU capacity and switches cleanly between warn-only and hard host OS reserve guardrail', async () => {
    const { authHeaders, sf } = await makeApp();
    // 8 host cores, Docker capped at 6 cores, reserve 2 -> usable budget 4 cores
    sf.telemetry.setCpuOverrideForTesting({ hostCores: 8, dockerCores: 6 });
    sf.db.saveSettings({
      hostCpuReserveCores: 2,
      enforceCpuReserveGuardrail: false,
      maxConcurrentServers: 6,
    });

    const srvARes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'Docker Alpha',
        gameId: 'ark-survival-ascended',
        runtime: 'docker',
        cpuLimitCores: 3,
        startImmediately: true,
      },
    });
    expect(srvARes.statusCode).toBe(201);
    const srvA = srvARes.json() as ServerInstance;

    // Second server tries to push total committed cores to 3 + 2.5 = 5.5 > 4 usable budget
    const srvBRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'Docker Beta',
        gameId: 'palworld',
        runtime: 'docker',
        cpuLimitCores: 2,
        startImmediately: true,
      },
    });
    expect(srvBRes.statusCode).toBe(201);
    const srvB = srvBRes.json() as ServerInstance;

    // Warn-only mode: live increase to 2.5 succeeds with warning and flags cpuOvercommitted in /api/metrics
    const warnIncrease = await sf.app.inject({
      method: 'PATCH',
      url: `/api/instances/${srvB.id}/cpu`,
      headers: authHeaders,
      payload: { cpuLimitCores: 2.5 },
    });
    expect(warnIncrease.statusCode).toBe(200);
    const warnJson = warnIncrease.json() as { appliedLive: boolean; warning: string | null };
    expect(warnJson.appliedLive).toBe(true);
    expect(warnJson.warning).toBeTruthy();

    const metricsRes = await sf.app.inject({
      method: 'GET',
      url: '/api/host/metrics',
      headers: authHeaders,
    });
    expect(metricsRes.statusCode).toBe(200);
    const metrics = metricsRes.json() as HostMetrics;
    expect(metrics.dockerCpuCores).toBe(6);
    expect(metrics.cpuReservedForOsCores).toBe(2);
    expect(metrics.usableCpuBudgetCores).toBe(4);
    expect(metrics.committedCpuCores).toBe(5.5);
    expect(metrics.cpuOvercommitted).toBe(true);

    // Switch guardrail to hard-block mode
    sf.db.saveSettings({ enforceCpuReserveGuardrail: true });

    // Live increase on running srvA (from 3 to 3.5 so 3.5 + 2.5 = 6 > 4 usable budget) is blocked
    const blockedLiveIncrease = await sf.app.inject({
      method: 'PATCH',
      url: `/api/instances/${srvA.id}/cpu`,
      headers: authHeaders,
      payload: { cpuLimitCores: 3.5 },
    });
    expect(blockedLiveIncrease.statusCode).toBe(409);

    // Starting a third stopped Docker server needing 2 cores while 5.5 already committed is also blocked (409)
    const srvCRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'Docker Gamma',
        gameId: 'valheim',
        runtime: 'docker',
        cpuLimitCores: 2,
        startImmediately: false,
      },
    });
    expect(srvCRes.statusCode).toBe(201);
    const srvC = srvCRes.json() as ServerInstance;

    const blockedStart = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${srvC.id}/start`,
      headers: authHeaders,
      payload: {},
    });
    expect(blockedStart.statusCode).toBe(409);
  });

  it('includes Docker CPU allocation and live usage summaries in Discord status, panel, and server cards', async () => {
    const { sf } = await makeApp();
    sf.db.saveSettings({ publicHost: 'play.example.com' });

    const dockerSrv = sf.orchestrator.createInstance({
      name: 'Valheim Squad',
      gameId: 'valheim',
      runtime: 'docker',
      cpuLimitCores: 2.5,
      cpuPriority: 'high',
      discordEnabled: true,
      config: {},
      startImmediately: false,
    });

    const nativeSrv = sf.orchestrator.createInstance({
      name: 'Local Craft',
      gameId: 'minecraft',
      runtime: 'native',
      discordEnabled: true,
      config: {},
      startImmediately: false,
    });

    // Stopped status & status panel show configured Docker CPU Cap & priority
    const stoppedStatus = await sf.discord.handler.handleStatus(dockerSrv.slug);
    expect(stoppedStatus.ok).toBe(true);
    const stoppedCpuField = stoppedStatus.fields?.find((f) => f.name === 'CPU Cap');
    expect(stoppedCpuField?.value).toContain('2.5 cores');
    expect(stoppedCpuField?.value).toContain('High');

    const panel = sf.discord.handler.buildStatusPanelPayload();
    const dockerPanelField = panel.fields.find((f) => f.name.includes('Valheim Squad'));
    expect(dockerPanelField?.value).toContain('CPU:');
    expect(dockerPanelField?.value).toContain('2.5');

    // Start Docker server and verify /status and interactive server card show live CPU usage + cap/priority
    await sf.orchestrator.startInstance(dockerSrv.id);
    const runningStatus = await sf.discord.handler.handleStatus(dockerSrv.slug);
    expect(runningStatus.ok).toBe(true);
    const runningCpuField = runningStatus.fields?.find((f) => f.name === 'CPU');
    expect(runningCpuField?.value).toContain('2.5');
    expect(runningCpuField?.value).toContain('High');

    const adminActor = {
      userId: 'u-admin',
      username: 'Owner',
      roleIds: [],
      isGuildAdmin: true,
      channelId: 'ch-1',
    };
    const dockerCard = sf.discord.handler.buildServerCardPayload(adminActor, dockerSrv.id);
    expect(dockerCard.ok).toBe(true);
    const cardCpuField = dockerCard.fields.find((f) => f.name === 'CPU');
    expect(cardCpuField?.value).toContain('2.5');
    expect(cardCpuField?.value).toContain('High');

    const nativeStatus = await sf.discord.handler.handleStatus(nativeSrv.slug);
    expect(nativeStatus.ok).toBe(true);
    expect(nativeStatus.fields?.some((f) => f.name === 'CPU Cap')).toBe(false);
  });
});
