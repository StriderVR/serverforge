import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import { GuardrailError } from '../services/orchestrator.js';

describe('ServerOrchestrator & LeaseReaper', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(): Promise<ServerForgeApp> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-orch-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    // Guarantee generous mock RAM by default
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 10, freeGb: 54 });
    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return sf;
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('auto-offsets ports when deploying multiple instances of the same game', async () => {
    const sf = await makeApp();
    const mc1 = sf.orchestrator.createInstance({
      name: 'MC Vanilla',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    const mc2 = sf.orchestrator.createInstance({
      name: 'MC Modded',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    expect(mc1.ports.game).toBe(25565);
    expect(mc1.ports.rcon).toBe(25575);
    expect(mc2.ports.game).toBe(25566);
    expect(mc2.ports.rcon).toBe(25576);
    expect(mc1.config.RCON_PASSWORD).toBeTruthy();
    expect(mc1.config.RCON_PASSWORD).not.toBe(mc2.config.RCON_PASSWORD);
  });

  it('surfaces clear port-offset notices when Satisfactory and Ark share default port 7777 (#48)', async () => {
    const sf = await makeApp();
    const sat = sf.orchestrator.createInstance({
      name: 'Factory Main',
      gameId: 'satisfactory',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    const ark = sf.orchestrator.createInstance({
      name: 'Ark Island',
      gameId: 'ark-survival-ascended',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    expect(sat.ports.game).toBe(7777);
    expect(ark.ports.game).not.toBe(7777);

    const arkGuide = sf.connectivity.buildNetworkGuide(ark);
    expect(arkGuide.portOffsetNotices?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(arkGuide.portOffsetNotices!.some((n) => n.includes('Factory Main') && n.includes('7777'))).toBe(true);
    expect(arkGuide.routerNotes.some((n) => n.includes('Factory Main') && n.includes('7777'))).toBe(true);

    const satGuide = sf.connectivity.buildNetworkGuide(sat);
    expect(satGuide.ports.find((p) => p.key === 'game')?.alternatePortHint).toBe(15777);
    expect(satGuide.ports.find((p) => p.key === 'reliable')?.alternatePortHint).toBe(18888);
    expect(satGuide.routerNotes.some((n) => n.includes('15777'))).toBe(true);
  });

  it('enforces maxConcurrentServers and hostRamReserveGb guardrails', async () => {
    const sf = await makeApp();
    sf.db.saveSettings({ maxConcurrentServers: 1, hostRamReserveGb: 4 });

    const mc = sf.orchestrator.createInstance({
      name: 'MC One',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    const fac = sf.orchestrator.createInstance({
      name: 'Factorio One',
      gameId: 'factorio',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    const asa = sf.orchestrator.createInstance({
      name: 'Ark ASA',
      gameId: 'ark-survival-ascended',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(mc.id);

    // Concurrency cap (1/1) blocks Factorio
    await expect(sf.orchestrator.startInstance(fac.id)).rejects.toThrow(GuardrailError);

    // Increase concurrency cap, then simulate low free RAM (only 10 GB free - 4 GB OS reserve = 6 GB usable < 12 GB ASA min)
    sf.db.saveSettings({ maxConcurrentServers: 3, hostRamReserveGb: 4 });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 32, usedGb: 22, freeGb: 10 });

    await expect(sf.orchestrator.startInstance(asa.id)).rejects.toThrow(/Insufficient free RAM/);
  });

  it('triggers 10-min warning and graceful idle auto-shutdown when server stays empty', async () => {
    const sf = await makeApp();
    sf.db.saveSettings({ warningBeforeStopMinutes: 10, defaultIdleTimeoutMinutes: 30 });

    const mc = sf.orchestrator.createInstance({
      name: 'Idle Test MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    const started = await sf.orchestrator.startInstance(mc.id, {
      temporary: true,
      durationMinutes: 180,
      idleTimeoutMinutes: 30,
      requestedBy: 'friend1',
      source: 'discord',
    });

    const warnings: Array<{ reason: string; minutesRemaining: number }> = [];
    const expirations: Array<{ reason: string }> = [];
    sf.orchestrator.on('lease:warning', (w) =>
      warnings.push({ reason: w.reason, minutesRemaining: w.minutesRemaining })
    );
    sf.orchestrator.on('lease:expired', (e) => expirations.push({ reason: e.reason }));

    const t0 = new Date(started.activeLease!.startedAt).getTime();

    // 1. Inside boot grace (60s < 180s): should NOT start idle timer yet
    await sf.leaseReaper.runSweep(t0 + 60_000);
    expect(sf.db.getActiveLeaseForInstance(mc.id)?.emptySince).toBeNull();

    // 2. Past boot grace (200s): 0 players -> marks emptySince
    const emptyStartMs = t0 + 200_000;
    await sf.leaseReaper.runSweep(emptyStartMs);
    expect(sf.db.getActiveLeaseForInstance(mc.id)?.emptySince).toBe(new Date(emptyStartMs).toISOString());

    // 3. Player joins -> resets emptySince!
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, ['Alex']);
    await sf.leaseReaper.runSweep(emptyStartMs + 10 * 60_000);
    expect(sf.db.getActiveLeaseForInstance(mc.id)?.emptySince).toBeNull();

    // 4. Player leaves -> emptySince restarts
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, []);
    const secondEmptyMs = emptyStartMs + 15 * 60_000;
    await sf.leaseReaper.runSweep(secondEmptyMs);
    expect(sf.db.getActiveLeaseForInstance(mc.id)?.emptySince).toBe(new Date(secondEmptyMs).toISOString());

    // 5. 22 minutes empty (8 minutes left <= 10 min warning window) -> emits warning
    await sf.leaseReaper.runSweep(secondEmptyMs + 22 * 60_000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].reason).toBe('idle');
    expect(warnings[0].minutesRemaining).toBe(8);

    // 6. 31 minutes empty -> graceful save & auto-stop!
    await sf.leaseReaper.runSweep(secondEmptyMs + 31 * 60_000);
    expect(expirations).toHaveLength(1);
    expect(expirations[0].reason).toBe('idle');
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('stopped');
    expect(sf.orchestrator.logs.getLines(mc.id).some((l) => l.line.includes('save-all'))).toBe(true);
  });

  it('creates a valid zip backup archive of the instance directory', async () => {
    const sf = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Backup MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(inst.id);
    const backup = await sf.orchestrator.createBackup(inst.id, 'Before Ender Dragon');

    expect(backup.sizeBytes).toBeGreaterThan(0);
    expect(backup.note).toBe('Before Ender Dragon');
    expect(sf.db.listBackups(inst.id)).toHaveLength(1);
  });

  it('never hard-kicks temp-booted servers while players are online, keeps null-count servers running, and extends idle grace (#184)', async () => {
    const sf = await makeApp();
    sf.db.saveSettings({ warningBeforeStopMinutes: 10, defaultIdleTimeoutMinutes: 30 });

    const mc = sf.orchestrator.createInstance({
      name: 'All Night MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    const started = await sf.orchestrator.startInstance(mc.id, {
      temporary: true,
      idleTimeoutMinutes: 30,
      requestedBy: 'Alex',
      source: 'discord',
    });
    const t0 = new Date(started.activeLease!.startedAt).getTime();

    // 1. Player stays online for 12 hours (well past any legacy 3h/8h TTL!) -> NEVER kicked or warned
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, ['Alex']);
    const warnings: unknown[] = [];
    sf.orchestrator.on('lease:warning', (w) => warnings.push(w));
    await sf.leaseReaper.runSweep(t0 + 12 * 60 * 60_000);
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('running');
    expect(warnings).toHaveLength(0);
    expect(sf.db.getActiveLeaseForInstance(mc.id)?.emptySince).toBeNull();

    // 2. Player count unknown (null) -> NEVER false-triggers idle shutdown
    sf.runtimeManager.mock.setSimulatedPlayerCount(mc.id, null);
    await sf.leaseReaper.runSweep(t0 + 14 * 60 * 60_000);
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('running');
    expect(sf.db.getActiveLeaseForInstance(mc.id)?.emptySince).toBeNull();

    // 3. Player count becomes 0 -> starts idle countdown; extending adds +30m idle grace (total 60m)
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, []);
    const emptyStart = t0 + 15 * 60 * 60_000;
    await sf.leaseReaper.runSweep(emptyStart);
    expect(sf.db.getActiveLeaseForInstance(mc.id)?.emptySince).toBe(new Date(emptyStart).toISOString());

    const extendedLease = sf.orchestrator.extendLease(mc.id, 30, 'Alex', 'discord');
    expect(extendedLease.idleTimeoutMinutes).toBe(60);

    // At +40m empty, server is still running because idle timeout is now 60m
    await sf.leaseReaper.runSweep(emptyStart + 40 * 60_000);
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('running');

    // At +61m empty, server auto-stops cleanly
    await sf.leaseReaper.runSweep(emptyStart + 61 * 60_000);
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('stopped');
  });

  it('detects player join/leave via console log hooks with 45s query dedup and count-delta fallback (#193)', async () => {
    const sf = await makeApp();
    const mc = sf.orchestrator.createInstance({
      name: 'Hook MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    const sat = sf.orchestrator.createInstance({
      name: 'CountOnly Factory',
      gameId: 'satisfactory',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(mc.id);
    await sf.orchestrator.startInstance(sat.id);

    const events: Array<{
      instanceId: string;
      joined: string[];
      left: string[];
      countDelta: number;
      source: string;
      playerCount: number | null;
    }> = [];
    sf.orchestrator.on('player:activity', (ev) => {
      events.push({
        instanceId: ev.instanceId,
        joined: ev.joined,
        left: ev.left,
        countDelta: ev.countDelta,
        source: ev.source,
        playerCount: ev.playerCount,
      });
    });

    // 1. Prime initial query baseline (0 players -> no false join spam on boot)
    await sf.orchestrator.refreshInstanceStats(mc.id);
    await sf.orchestrator.refreshInstanceStats(sat.id);
    expect(events).toHaveLength(0);

    // 2. Real-time console stdout join hook fires immediately
    sf.runtimeManager.mock.emitConsoleLine(mc.id, '[14:22:01] [Server thread/INFO]: StriderVR joined the game');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      instanceId: mc.id,
      joined: ['StriderVR'],
      left: [],
      source: 'log',
    });

    // 3. Subsequent query poll reporting the same player within 45s is deduplicated!
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, ['StriderVR']);
    await sf.orchestrator.refreshInstanceStats(mc.id);
    expect(events).toHaveLength(1);

    // 4. Console leave hook fires immediately, and subsequent query poll with [] is deduplicated
    sf.runtimeManager.mock.emitConsoleLine(mc.id, '[14:30:10] [Server thread/INFO]: StriderVR left the game');
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      instanceId: mc.id,
      joined: [],
      left: ['StriderVR'],
      source: 'log',
    });
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, []);
    await sf.orchestrator.refreshInstanceStats(mc.id);
    expect(events).toHaveLength(2);

    // 5. Count-only fallback (e.g. Satisfactory HTTPS API returning playerCount with players: [])
    sf.runtimeManager.mock.setSimulatedPlayerCount(sat.id, 2);
    await sf.orchestrator.refreshInstanceStats(sat.id);
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({
      instanceId: sat.id,
      joined: [],
      left: [],
      countDelta: 2,
      playerCount: 2,
      source: 'query',
    });

    sf.runtimeManager.mock.setSimulatedPlayerCount(sat.id, 1);
    await sf.orchestrator.refreshInstanceStats(sat.id);
    expect(events).toHaveLength(4);
    expect(events[3]).toMatchObject({
      instanceId: sat.id,
      joined: [],
      left: [],
      countDelta: -1,
      playerCount: 1,
      source: 'query',
    });
  });

  it('strips ANSI/color codes on Minecraft console joins, supports renames & dot usernames, and reports joins before the first 30s poll (v1.9.1)', async () => {
    const sf = await makeApp();
    // Admin Channel player activity feed defaults ON (only fires if Admin Channel is configured)
    expect(sf.db.getSettings().discordAdminFeedPlayerActivity).toBe(true);

    const mc = sf.orchestrator.createInstance({
      name: 'Modded ATM10',
      gameId: 'minecraft-curseforge',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    const mcQuery = sf.orchestrator.createInstance({
      name: 'Query Join MC',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(mc.id);
    await sf.orchestrator.startInstance(mcQuery.id);

    const events: Array<{ instanceId: string; joined: string[]; left: string[]; source: string }> = [];
    sf.orchestrator.on('player:activity', (ev) => {
      events.push({ instanceId: ev.instanceId, joined: ev.joined, left: ev.left, source: ev.source });
    });

    // 1. ANSI CSI color codes (Paper/Docker) — fires immediately even BEFORE first query poll & populates statsCache!
    sf.runtimeManager.mock.emitConsoleLine(
      mc.id,
      '[21:45:12] [Server thread/INFO]: \u001b[33mStriderVR joined the game\u001b[0m'
    );
    expect(events[0]).toEqual({ instanceId: mc.id, joined: ['StriderVR'], left: [], source: 'log' });
    expect(sf.orchestrator.getInstance(mc.id)?.stats?.players).toContain('StriderVR');

    // 2. Orphaned SGR codes + Minecraft § formatting + "(formerly known as ...)" rename
    sf.runtimeManager.mock.emitConsoleLine(
      mc.id,
      '[21:46:01 INFO]: [33m§eJordan (formerly known as OldJordan) joined the game[m'
    );
    expect(events[1]).toEqual({ instanceId: mc.id, joined: ['Jordan'], left: [], source: 'log' });

    // 3. Forge/NeoForge logger format + Bedrock dot-prefixed username
    sf.runtimeManager.mock.emitConsoleLine(
      mc.id,
      '[04Dec2026 21:47:00.123] [Server thread/INFO] [net.minecraft.server.dedicated.DedicatedServer/]: .BedrockBob joined the game'
    );
    expect(events[2]).toEqual({ instanceId: mc.id, joined: ['.BedrockBob'], left: [], source: 'log' });

    // 4. Leave with trailing ANSI reset
    sf.runtimeManager.mock.emitConsoleLine(mc.id, '[21:49:10] [Server thread/INFO]: StriderVR left the game\u001b[m');
    expect(events[3]).toEqual({ instanceId: mc.id, joined: [], left: ['StriderVR'], source: 'log' });

    // 5. Freshly started server detects query-only join on the VERY FIRST poll (not swallowed as boot snapshot!)
    sf.runtimeManager.mock.setSimulatedPlayers(mcQuery.id, ['QuickJoiner']);
    await sf.orchestrator.refreshInstanceStats(mcQuery.id);
    expect(events[4]).toEqual({ instanceId: mcQuery.id, joined: ['QuickJoiner'], left: [], source: 'query' });
  });
});
