import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import { GuardrailError } from '../services/orchestrator.js';
import { validateRequestedRamMb } from '../services/ram-advisor.js';

describe('Queued RAM Change ("Apply on Next Restart")', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(dataDir?: string): Promise<{ sf: ServerForgeApp; tmpDir: string }> {
    const tmpDir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sf-pending-ram-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 32, usedGb: 6, freeGb: 26 });
    sf.db.saveSettings({ hostRamReserveGb: 4 });
    cleanups.push(async () => {
      await sf.close();
      if (!dataDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
    return { sf, tmpDir };
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('validates requested RAM against template floor and host safe ceiling', () => {
    const ok = validateRequestedRamMb({
      requestedMb: 12288,
      currentLimitMb: 14336,
      templateMinRamGb: 2,
      hostTotalGb: 32,
      hostRamReserveGb: 4,
    });
    expect(ok.ok).toBe(true);
    expect(ok.minAllowedMb).toBe(2048);
    expect(ok.maxSafeMb).toBe(28 * 1024);

    const belowMin = validateRequestedRamMb({
      requestedMb: 1024,
      currentLimitMb: 4096,
      templateMinRamGb: 2,
      hostTotalGb: 32,
      hostRamReserveGb: 4,
    });
    expect(belowMin.ok).toBe(false);
    expect(belowMin.reason).toBe('below_min');

    const aboveCeiling = validateRequestedRamMb({
      requestedMb: 30 * 1024,
      currentLimitMb: 8192,
      templateMinRamGb: 2,
      hostTotalGb: 32,
      hostRamReserveGb: 4,
    });
    expect(aboveCeiling.ok).toBe(false);
    expect(aboveCeiling.reason).toBe('above_host_safe');

    const nonInteger = validateRequestedRamMb({
      requestedMb: 4096.5,
      currentLimitMb: 4096,
      templateMinRamGb: 2,
      hostTotalGb: 32,
      hostRamReserveGb: 4,
    });
    expect(nonInteger.ok).toBe(false);
    expect(nonInteger.reason).toBe('invalid');
  });

  it('queues pendingMemoryMb on a running server without interrupting it and validates bounds', async () => {
    const { sf } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Live SMP',
      gameId: 'minecraft',
      memoryLimitMb: 14336,
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(inst.id, { temporary: false, requestedBy: 'admin' });

    // Reject below template min (Minecraft minRamGb = 2 -> 2048 MB)
    await expect(sf.orchestrator.queuePendingRam(inst.id, 1024, 'admin')).rejects.toThrow(/minimum required/i);

    // Reject above host safe ceiling (32 GB - 4 GB reserve = 28 GB)
    await expect(sf.orchestrator.queuePendingRam(inst.id, 30 * 1024, 'admin')).rejects.toBeInstanceOf(
      GuardrailError
    );

    // Queue lowering to 12 GB without stopping the running server
    const queued = await sf.orchestrator.queuePendingRam(inst.id, 12288, 'admin');
    expect(queued.status).toBe('running');
    expect(queued.memoryLimitMb).toBe(14336);
    expect(queued.pendingMemoryMb).toBe(12288);

    // Re-queuing the active allocation clears pendingMemoryMb cleanly
    const cleared = await sf.orchestrator.queuePendingRam(inst.id, 14336, 'admin');
    expect(cleared.pendingMemoryMb).toBeNull();
  });

  it('persists pendingMemoryMb across ServerForge app restarts and applies it on next boot/resume', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-pending-ram-dur-'));
    cleanups.push(async () => {
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    let instanceId = '';

    // Boot #1: create, start, queue pending RAM, simulate maintenance reboot snapshot + stop
    const sf1 = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf1.telemetry.setMemoryOverrideForTesting({ totalGb: 32, usedGb: 6, freeGb: 26 });
    sf1.db.saveSettings({ hostRamReserveGb: 4 });
    try {
      const inst = sf1.orchestrator.createInstance({
        name: 'Durable RAM Server',
        gameId: 'minecraft',
        memoryLimitMb: 14336,
        config: {},
        discordEnabled: true,
        startImmediately: false,
      });
      instanceId = inst.id;
      await sf1.orchestrator.startInstance(inst.id, { temporary: false, requestedBy: 'admin' });
      await sf1.orchestrator.queuePendingRam(inst.id, 12288, 'admin');

      sf1.updater.saveResumeState('reboot', { includeRunning: true, postRebootNotify: false });
      await sf1.orchestrator.stopAllRunning('MaintenanceScheduler', 'system', 'Scheduled daily reboot');
    } finally {
      await sf1.close();
    }

    // Boot #2: verify pendingMemoryMb survived shutdown, then resume server and verify application
    const sf2 = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf2.telemetry.setMemoryOverrideForTesting({ totalGb: 32, usedGb: 6, freeGb: 26 });
    try {
      const beforeResume = sf2.orchestrator.getInstance(instanceId);
      expect(beforeResume?.memoryLimitMb).toBe(14336);
      expect(beforeResume?.pendingMemoryMb).toBe(12288);

      const resumed = await sf2.updater.resumeServersOnStartup();
      expect(resumed.resumedIds).toContain(instanceId);

      const afterResume = sf2.orchestrator.getInstance(instanceId);
      expect(afterResume?.status).toBe('running');
      expect(afterResume?.memoryLimitMb).toBe(12288);
      expect(afterResume?.pendingMemoryMb).toBeNull();

      const consoleLines = sf2.orchestrator.logs.getLines(instanceId).map((l) => l.line);
      expect(consoleLines.some((l) => l.includes('Applied queued RAM change: 14336 MB -> 12288 MB'))).toBe(true);
      expect(consoleLines.some((l) => l.includes('Allocating memory limit: 12288 MB'))).toBe(true);

      const activities = sf2.db.listInstanceActivityLogs(instanceId, { category: 'audit' });
      expect(activities.some((a) => a.summary === 'Applied queued RAM change: 14336 MB -> 12288 MB')).toBe(true);
    } finally {
      await sf2.close();
    }
  });

  it('applies and clears pendingMemoryMb on manual restart while preserving active lease', async () => {
    const { sf } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Restart Apply Server',
      gameId: 'minecraft',
      memoryLimitMb: 8192,
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(inst.id, {
      temporary: true,
      idleTimeoutMinutes: 30,
      requestedBy: 'player1',
      source: 'discord',
    });

    await sf.orchestrator.queuePendingRam(inst.id, 12288, 'admin');

    const restarted = await sf.orchestrator.restartInstance(inst.id, 'admin');
    expect(restarted.status).toBe('running');
    expect(restarted.memoryLimitMb).toBe(12288);
    expect(restarted.pendingMemoryMb).toBeNull();

    const lease = sf.db.getActiveLeaseForInstance(inst.id);
    expect(lease).not.toBeNull();
    expect(lease?.idleTimeoutMinutes).toBe(30);

    const consoleLines = sf.orchestrator.logs.getLines(inst.id).map((l) => l.line);
    expect(consoleLines.some((l) => l.includes('Applied queued RAM change: 8192 MB -> 12288 MB'))).toBe(true);
    expect(consoleLines.some((l) => l.includes('Allocating memory limit: 12288 MB'))).toBe(true);
  });

  it('applies pendingMemoryMb on idle sleep wake-up (stop then start)', async () => {
    const { sf } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Idle Wake Server',
      gameId: 'minecraft',
      memoryLimitMb: 6144,
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(inst.id, { temporary: false, requestedBy: 'admin' });
    await sf.orchestrator.queuePendingRam(inst.id, 10240, 'admin');

    // Idle sleep stops the server; pendingMemoryMb remains staged until wake-up
    const stopped = await sf.orchestrator.stopInstance(inst.id, 'LeaseReaper', 'system', 'Idle timeout');
    expect(stopped.status).toBe('stopped');
    expect(stopped.memoryLimitMb).toBe(6144);
    expect(stopped.pendingMemoryMb).toBe(10240);

    // Next wake-up consumes and applies pendingMemoryMb before booting
    const woken = await sf.orchestrator.startInstance(inst.id, { temporary: true, requestedBy: 'friend' });
    expect(woken.status).toBe('running');
    expect(woken.memoryLimitMb).toBe(10240);
    expect(woken.pendingMemoryMb).toBeNull();
  });

  it('cancels queued RAM cleanly and does not alter memory on subsequent restart', async () => {
    const { sf } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Cancel Queue Server',
      gameId: 'minecraft',
      memoryLimitMb: 8192,
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(inst.id, { temporary: false, requestedBy: 'admin' });
    await sf.orchestrator.queuePendingRam(inst.id, 12288, 'admin');

    const cancelled = sf.orchestrator.cancelPendingRam(inst.id, 'admin');
    expect(cancelled.pendingMemoryMb).toBeNull();
    expect(cancelled.memoryLimitMb).toBe(8192);

    // Idempotent second cancel
    const cancelledAgain = sf.orchestrator.cancelPendingRam(inst.id, 'admin');
    expect(cancelledAgain.pendingMemoryMb).toBeNull();

    const restarted = await sf.orchestrator.restartInstance(inst.id, 'admin');
    expect(restarted.memoryLimitMb).toBe(8192);
    expect(restarted.pendingMemoryMb).toBeNull();

    const consoleLines = sf.orchestrator.logs.getLines(inst.id).map((l) => l.line);
    expect(consoleLines.some((l) => l.includes('Applied queued RAM change'))).toBe(false);
  });

  it('clears stale pendingMemoryMb when RAM is applied immediately via increaseInstanceRam', async () => {
    const { sf } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Immediate Override Server',
      gameId: 'minecraft',
      memoryLimitMb: 8192,
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(inst.id, { temporary: false, requestedBy: 'admin' });
    await sf.orchestrator.queuePendingRam(inst.id, 10240, 'admin');

    const result = await sf.orchestrator.increaseInstanceRam(inst.id, 12288, true, 'admin');
    expect(result.restarted).toBe(true);
    expect(result.instance.memoryLimitMb).toBe(12288);
    expect(result.instance.pendingMemoryMb).toBeNull();
  });

  it('PUT and DELETE /api/instances/:id/pending-ram enforce auth, validate bounds, update state, and cancel cleanly', async () => {
    const { sf } = await makeApp();
    const setup = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'super-secure-password' },
    });
    const cookie = setup.cookies.find((c) => c.name === 'sf_token');
    const authHeaders = { cookie: `sf_token=${cookie!.value}` };

    const inst = sf.orchestrator.createInstance({
      name: 'API Pending RAM',
      gameId: 'minecraft',
      memoryLimitMb: 14336,
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(inst.id, { temporary: false, requestedBy: 'admin' });

    // Unauthenticated request rejected
    const unauth = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/pending-ram`,
      payload: { memoryLimitMb: 12288 },
    });
    expect(unauth.statusCode).toBe(401);

    // Invalid schema payload rejected with 400
    const badSchema = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/pending-ram`,
      headers: authHeaders,
      payload: { memoryLimitMb: 128 },
    });
    expect(badSchema.statusCode).toBe(400);

    // Below template floor (Minecraft min 2 GB) rejected with 400
    const belowFloor = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/pending-ram`,
      headers: authHeaders,
      payload: { memoryLimitMb: 1024 },
    });
    expect(belowFloor.statusCode).toBe(400);

    // Above host safe max (32 GB - 4 GB reserve = 28 GB) rejected with 409
    const aboveMax = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/pending-ram`,
      headers: authHeaders,
      payload: { memoryLimitMb: 30 * 1024 },
    });
    expect(aboveMax.statusCode).toBe(409);

    // Unknown instance returns 404
    const notFound = await sf.app.inject({
      method: 'PUT',
      url: '/api/instances/does-not-exist/pending-ram',
      headers: authHeaders,
      payload: { memoryLimitMb: 12288 },
    });
    expect(notFound.statusCode).toBe(404);

    // Valid PUT queues pendingMemoryMb without interrupting the running server
    const queuedRes = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/pending-ram`,
      headers: authHeaders,
      payload: { memoryLimitMb: 12288 },
    });
    expect(queuedRes.statusCode).toBe(200);
    const queuedBody = queuedRes.json();
    expect(queuedBody.ok).toBe(true);
    expect(queuedBody.instance.status).toBe('running');
    expect(queuedBody.instance.memoryLimitMb).toBe(14336);
    expect(queuedBody.instance.pendingMemoryMb).toBe(12288);

    // Updating the queued value via pendingMemoryMb alias works cleanly
    const updatedRes = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/pending-ram`,
      headers: authHeaders,
      payload: { pendingMemoryMb: 10240 },
    });
    expect(updatedRes.statusCode).toBe(200);
    expect(updatedRes.json().instance.pendingMemoryMb).toBe(10240);

    // DELETE cancels the queued change
    const cancelRes = await sf.app.inject({
      method: 'DELETE',
      url: `/api/instances/${inst.id}/pending-ram`,
      headers: authHeaders,
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().ok).toBe(true);
    expect(cancelRes.json().instance.pendingMemoryMb).toBeNull();
    expect(cancelRes.json().instance.memoryLimitMb).toBe(14336);

    // Queue again and apply via POST /api/instances/:id/restart
    await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/pending-ram`,
      headers: authHeaders,
      payload: { memoryLimitMb: 12288 },
    });
    const restartRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/restart`,
      headers: authHeaders,
    });
    expect(restartRes.statusCode).toBe(200);
    expect(restartRes.json().memoryLimitMb).toBe(12288);
    expect(restartRes.json().pendingMemoryMb).toBeNull();
  });
});
