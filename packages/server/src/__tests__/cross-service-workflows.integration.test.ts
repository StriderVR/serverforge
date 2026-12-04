import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';

describe('Cross-Service Orchestration Workflows', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(): Promise<{ sf: ServerForgeApp; tmpDir: string; rebootCalls: string[] }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-xservice-'));
    const rebootCalls: string[] = [];
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
      osRebootExecutor: async (reason) => {
        rebootCalls.push(reason);
      },
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { sf, tmpDir, rebootCalls };
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('lease lifecycle: start -> 10-min warning -> extend clears warning -> final expiry saves & stops', async () => {
    const { sf } = await makeApp();
    sf.db.saveSettings({
      warningBeforeStopMinutes: 10,
      defaultLeaseMinutes: 60,
      maxLeaseMinutes: 240,
      defaultIdleTimeoutMinutes: 0,
    });

    const mc = sf.orchestrator.createInstance({
      name: 'Lease Chain MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    const started = await sf.orchestrator.startInstance(mc.id, {
      temporary: true,
      durationMinutes: 60,
      idleTimeoutMinutes: 0,
      requestedBy: 'discord-user-1',
      source: 'discord',
    });

    const warnings: Array<{ reason: string; minutesRemaining: number }> = [];
    const expirations: Array<{ reason: string }> = [];
    sf.orchestrator.on('lease:warning', (w) => warnings.push({ reason: w.reason, minutesRemaining: w.minutesRemaining }));
    sf.orchestrator.on('lease:expired', (e) => expirations.push({ reason: e.reason }));

    const t0 = new Date(started.activeLease!.startedAt).getTime();

    // 52 min elapsed -> 8 min remaining (<= 10 min warning window)
    await sf.leaseReaper.runSweep(t0 + 52 * 60_000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].reason).toBe('ttl');

    // Extend lease by +60 min -> clears warning and pushes expiry to 120 min
    const extended = sf.orchestrator.extendLease(mc.id, 60, 'discord-user-1');
    expect(extended.warningSentAt).toBeNull();

    // At 65 min (past original 60 min expiry), server MUST still be running
    await sf.leaseReaper.runSweep(t0 + 65 * 60_000);
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('running');
    expect(expirations).toHaveLength(0);

    // At 121 min (past extended 120 min expiry), reaper saves & stops cleanly
    await sf.leaseReaper.runSweep(t0 + 121 * 60_000);
    expect(expirations).toHaveLength(1);
    expect(expirations[0].reason).toBe('ttl');
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('stopped');
  });

  it('backup-while-running & restore workflow: creates pre-restore safety snapshot, rolls back world bytes, and restarts server', async () => {
    const { sf } = await makeApp();

    const mc = sf.orchestrator.createInstance({
      name: 'Restore Workflow MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(mc.id);

    const instanceDir = sf.orchestrator.getInstanceDir(mc.id);
    const worldDir = path.join(instanceDir, 'data', 'world');
    fs.mkdirSync(worldDir, { recursive: true });
    const worldFile = path.join(worldDir, 'level.txt');
    fs.writeFileSync(worldFile, 'ORIGINAL_WORLD_STATE_V1', 'utf8');

    // 1. Take manual backup while server is running
    const backup = await sf.orchestrator.createBackup(mc.id, 'Clean checkpoint');
    expect(backup.sizeBytes).toBeGreaterThan(0);

    // 2. Corrupt/mutate world file while running
    fs.writeFileSync(worldFile, 'CORRUPTED_WORLD_STATE_V2', 'utf8');
    expect(fs.readFileSync(worldFile, 'utf8')).toBe('CORRUPTED_WORLD_STATE_V2');

    // 3. Restore backup while server is running (stops server, creates safety backup, extracts original files)
    const restoreRes = await sf.orchestrator.restoreBackup(mc.id, backup.id, 'admin');
    expect(restoreRes.safetyBackup.id).not.toBe(backup.id);

    // 4. Verify world bytes rolled back, safety snapshot recorded, and server boots cleanly afterward
    expect(fs.readFileSync(worldFile, 'utf8')).toBe('ORIGINAL_WORLD_STATE_V1');
    const allBackups = sf.db.listBackups(mc.id);
    expect(allBackups.length).toBeGreaterThanOrEqual(2);
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('stopped');

    await sf.orchestrator.startInstance(mc.id);
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('running');
  });

  it('maintenance reboot workflow: defers when players are online, then gracefully saves & stops all running servers when empty', async () => {
    const { sf, rebootCalls } = await makeApp();

    const mc = sf.orchestrator.createInstance({
      name: 'Maint MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(mc.id);

    // Simulate active player online
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, ['PlayerOne']);

    // Configure maintenance window with player deferral enabled
    sf.db.saveSettings({
      dailyRebootEnabled: true,
      dailyRebootTime: '06:00',
      dailyRebootDelayIfPlayersOnline: true,
      dailyRebootMaxGraceMinutes: 30,
      dailyRebootResumePolicy: 'resume_running',
    });

    // At 06:00:05 with players online -> defers rather than stopping immediately
    const rebootDate = new Date(2026, 10, 26, 6, 0, 5);
    expect(await sf.maintenance.runTick(rebootDate)).toBe('deferred');
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('running');

    // Player logs off -> next tick stops running servers cleanly and triggers reboot
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, []);
    const afterLeave = new Date(2026, 10, 26, 6, 15, 5);
    expect(await sf.maintenance.runTick(afterLeave)).toBe('rebooted');

    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('stopped');
    expect(rebootCalls.length).toBe(1);
  });
});
