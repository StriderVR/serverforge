import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  countInstalledMods,
  estimateServerRam,
  estimateWorldSizeMb,
  type RamEstimatorInput,
} from '../services/ram-advisor.js';

function baseInput(overrides: Partial<RamEstimatorInput> = {}): RamEstimatorInput {
  return {
    gameId: 'minecraft',
    isMinecraft: true,
    currentLimitMb: 4096,
    minRamGb: 2,
    recommendedRamGb: 4,
    currentMemoryMb: 2048,
    peakMemoryMb: 2200,
    activePlayers: 1,
    peakPlayers: 1,
    modCount: 0,
    worldSizeMb: 250,
    overloadWarningsRecent: 0,
    oomDetected: false,
    hostTotalGb: 64,
    hostRamReserveGb: 4,
    ...overrides,
  };
}

describe('Smart RAM Advisor (pure estimator & disk scanners)', () => {
  it('marks a healthy vanilla Minecraft server as ok with no increase needed', () => {
    const rec = estimateServerRam(baseInput());
    expect(rec.needsIncrease).toBe(false);
    expect(rec.severity).toBe('ok');
    expect(rec.recommendedLimitMb).toBe(4096);
    expect(rec.signals.javaGcWarning).toBe(false);
  });

  it('scales recommendations for heavy modpacks, player counts, and large worlds', () => {
    // 320 mods (11 GB base) + 5 players (3 extra * 0.75 = 2.25 GB) + 4 GB world (+1 GB) = 14.25 -> rounds up to 16 GB
    const rec = estimateServerRam(
      baseInput({
        gameId: 'minecraft-curseforge',
        currentLimitMb: 8192,
        recommendedRamGb: 8,
        modCount: 320,
        activePlayers: 5,
        peakPlayers: 5,
        worldSizeMb: 4096,
        currentMemoryMb: 6200,
        peakMemoryMb: 6800,
      })
    );
    expect(rec.needsIncrease).toBe(true);
    expect(rec.severity).toBe('advisory');
    expect(rec.recommendedLimitMb).toBe(16 * 1024);
    expect(rec.reasons.some((r) => r.includes('320 installed mods'))).toBe(true);
    expect(rec.signals.javaGcWarning).toBe(false);
  });

  it('flags critical +4 GB increase when OutOfMemoryError is detected', () => {
    const rec = estimateServerRam(
      baseInput({
        gameId: 'minecraft-curseforge',
        currentLimitMb: 8192,
        recommendedRamGb: 8,
        oomDetected: true,
      })
    );
    expect(rec.needsIncrease).toBe(true);
    expect(rec.severity).toBe('critical');
    expect(rec.recommendedLimitMb).toBe(12 * 1024);
    expect(rec.reasons[0]).toMatch(/OutOfMemoryError/i);
  });

  it('flags high severity when repeated overload warnings occur at >=80% RAM', () => {
    const rec = estimateServerRam(
      baseInput({
        gameId: 'minecraft-curseforge',
        currentLimitMb: 8192,
        recommendedRamGb: 8,
        currentMemoryMb: 7100,
        peakMemoryMb: 7300, // 89%
        overloadWarningsRecent: 4,
      })
    );
    expect(rec.needsIncrease).toBe(true);
    expect(rec.severity).toBe('high');
    expect(rec.recommendedLimitMb).toBe(10 * 1024);
    expect(rec.reasons[0]).toMatch(/Can't keep up!/);
  });

  it('clamps recommendations to hostTotalGb - hostRamReserveGb', () => {
    const rec = estimateServerRam(
      baseInput({
        gameId: 'minecraft-curseforge',
        currentLimitMb: 8192,
        recommendedRamGb: 8,
        modCount: 460,
        activePlayers: 6,
        peakPlayers: 6,
        hostTotalGb: 16,
        hostRamReserveGb: 4,
      })
    );
    expect(rec.needsIncrease).toBe(true);
    expect(rec.recommendedLimitMb).toBe(12 * 1024);
    expect(rec.signals.hostMaxSafeMb).toBe(12 * 1024);
    expect(rec.reasons.some((r) => r.includes('reserve'))).toBe(true);
  });

  it('sets javaGcWarning when Minecraft recommendation exceeds 16 GB', () => {
    const rec = estimateServerRam(
      baseInput({
        gameId: 'minecraft-curseforge',
        currentLimitMb: 12288,
        recommendedRamGb: 8,
        modCount: 480,
        activePlayers: 8,
        peakPlayers: 8,
        worldSizeMb: 10_000,
      })
    );
    expect(rec.recommendedLimitMb).toBeGreaterThan(16 * 1024);
    expect(rec.signals.javaGcWarning).toBe(true);
  });

  it('recommends +2 GB with high severity for non-Minecraft servers hitting >=90% peak RAM', () => {
    const rec = estimateServerRam(
      baseInput({
        gameId: 'palworld',
        isMinecraft: false,
        currentLimitMb: 16384,
        minRamGb: 8,
        recommendedRamGb: 16,
        currentMemoryMb: 15100,
        peakMemoryMb: 15200, // 93%
        modCount: null,
        worldSizeMb: null,
      })
    );
    expect(rec.needsIncrease).toBe(true);
    expect(rec.severity).toBe('high');
    expect(rec.recommendedLimitMb).toBe(18 * 1024);
    expect(rec.signals.javaGcWarning).toBe(false);
  });

  it('does not force a RAM increase for a healthy Minecraft server at >=90% peak RAM with no lag or OOM', () => {
    const rec = estimateServerRam(
      baseInput({
        gameId: 'minecraft-curseforge',
        currentLimitMb: 14 * 1024,
        recommendedRamGb: 8,
        currentMemoryMb: 13_200,
        peakMemoryMb: 13_500, // 94%
        modCount: 150,
        activePlayers: 5,
        peakPlayers: 5,
        worldSizeMb: 1500,
        overloadWarningsRecent: 0,
        oomDetected: false,
      })
    );
    expect(rec.needsIncrease).toBe(false);
    expect(rec.severity).toBe('ok');
    expect(rec.recommendedLimitMb).toBe(14 * 1024);
    expect(rec.canLower).toBe(false);
    expect(rec.suggestedLowerLimitMb).toBeNull();
    expect(rec.reasons[0]).toMatch(/Java naturally expands toward -Xmx/i);
  });

  it('suggests lowering RAM when an over-allocated Minecraft server has large headroom above peak and baseline', () => {
    const rec = estimateServerRam(
      baseInput({
        gameId: 'minecraft-curseforge',
        currentLimitMb: 14 * 1024,
        minRamGb: 2,
        recommendedRamGb: 4,
        currentMemoryMb: 3800,
        peakMemoryMb: 4608, // 4.5 GB (32% of 14 GB) -> 4.5 * 1.45 = 6.53 -> rounds to 8 GB
        modCount: 0,
        activePlayers: 5,
        peakPlayers: 5,
        worldSizeMb: 400,
      })
    );
    expect(rec.needsIncrease).toBe(false);
    expect(rec.severity).toBe('ok');
    expect(rec.recommendedLimitMb).toBe(14 * 1024);
    expect(rec.canLower).toBe(true);
    expect(rec.suggestedLowerLimitMb).toBe(8 * 1024);
    expect(rec.headline).toMatch(/8 GB should be plenty/i);
  });

  it('does not suggest lowering RAM when Minecraft is already near its workload floor', () => {
    const rec = estimateServerRam(
      baseInput({
        gameId: 'minecraft',
        currentLimitMb: 4 * 1024,
        minRamGb: 2,
        recommendedRamGb: 4,
        currentMemoryMb: 2048,
        peakMemoryMb: 2200,
      })
    );
    expect(rec.canLower).toBe(false);
    expect(rec.suggestedLowerLimitMb).toBeNull();
  });

  it('suggests lowering over-allocated non-Minecraft servers only when low peak usage was observed', () => {
    const runningOverAllocated = estimateServerRam(
      baseInput({
        gameId: 'palworld',
        isMinecraft: false,
        currentLimitMb: 24 * 1024,
        minRamGb: 8,
        recommendedRamGb: 16,
        currentMemoryMb: 7800,
        peakMemoryMb: 8192, // 8 GB (33% of 24 GB)
        modCount: null,
        worldSizeMb: null,
      })
    );
    expect(runningOverAllocated.canLower).toBe(true);
    expect(runningOverAllocated.suggestedLowerLimitMb).toBe(16 * 1024);

    const stoppedUnobserved = estimateServerRam(
      baseInput({
        gameId: 'palworld',
        isMinecraft: false,
        currentLimitMb: 24 * 1024,
        minRamGb: 8,
        recommendedRamGb: 16,
        currentMemoryMb: 0,
        peakMemoryMb: 0,
        modCount: null,
        worldSizeMb: null,
      })
    );
    expect(stoppedUnobserved.canLower).toBe(false);
    expect(stoppedUnobserved.suggestedLowerLimitMb).toBeNull();
  });

  it('counts .jar mods and sums world size on disk', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-ram-scan-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'mods'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'mods', 'a.jar'), 'x');
      fs.writeFileSync(path.join(tmpDir, 'mods', 'b.JAR'), 'x');
      fs.writeFileSync(path.join(tmpDir, 'mods', 'readme.txt'), 'ignore');

      fs.mkdirSync(path.join(tmpDir, 'world', 'region'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'world', 'region', 'r.0.0.mca'), Buffer.alloc(2 * 1024 * 1024));

      expect(countInstalledMods(tmpDir)).toBe(2);
      expect(estimateWorldSizeMb(tmpDir, 'world')).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Smart RAM Advisor API endpoints', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(): Promise<{ sf: ServerForgeApp; tmpDir: string; authHeaders: { cookie: string } }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-ram-api-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 32, usedGb: 6, freeGb: 26 });
    sf.db.saveSettings({ hostRamReserveGb: 4 });
    const setup = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'super-secure-password' },
    });
    const cookie = setup.cookies.find((c) => c.name === 'sf_token');
    const authHeaders = { cookie: `sf_token=${cookie!.value}` };
    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { sf, tmpDir, authHeaders };
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('GET /api/instances/:id/ram-advisor scans mods/ and recommends higher RAM for heavy modpacks', async () => {
    const { sf, authHeaders } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'ATM10 Pack',
      gameId: 'minecraft-curseforge',
      memoryLimitMb: 8192,
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    const modsDir = path.join(sf.orchestrator.getServerContentDir(inst), 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    for (let i = 0; i < 320; i++) {
      fs.writeFileSync(path.join(modsDir, `mod-${i}.jar`), '');
    }

    const res = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${inst.id}/ram-advisor`,
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.signals.modCount).toBe(320);
    expect(body.needsIncrease).toBe(true);
    expect(body.recommendedLimitMb).toBeGreaterThanOrEqual(12 * 1024);
  });

  it('POST /api/instances/:id/increase-ram updates RAM, restarts running server with lease preserved, and rejects above host safe max', async () => {
    const { sf, authHeaders } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Modded MC',
      gameId: 'minecraft',
      memoryLimitMb: 4096,
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(inst.id, {
      temporary: true,
      idleTimeoutMinutes: 45,
      requestedBy: 'tester',
    });

    const beforeLease = sf.db.getActiveLeaseForInstance(inst.id);
    expect(beforeLease).toBeTruthy();

    // 1) Increase to 12 GB and restart
    const okRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/increase-ram`,
      headers: authHeaders,
      payload: { memoryLimitMb: 12288, restartIfRunning: true },
    });
    expect(okRes.statusCode).toBe(200);
    const okBody = okRes.json();
    expect(okBody.restarted).toBe(true);
    expect(okBody.instance.memoryLimitMb).toBe(12288);
    expect(okBody.instance.status).toBe('running');

    // Lease is preserved across the RAM-increase restart
    const afterLease = sf.db.getActiveLeaseForInstance(inst.id);
    expect(afterLease).toBeTruthy();
    expect(afterLease?.idleTimeoutMinutes).toBe(45);

    // 2) Reject above host safe max (32 GB total - 4 GB reserve = 28 GB max)
    const tooHighRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/increase-ram`,
      headers: authHeaders,
      payload: { memoryLimitMb: 32 * 1024, restartIfRunning: true },
    });
    expect(tooHighRes.statusCode).toBe(409);
  });
});
