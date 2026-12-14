import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  inspectMinecraftWorld,
  resolveSafeMinecraftLevelName,
} from '../services/minecraft-properties-service.js';

function writeFileEnsure(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe('Minecraft World & Dimension Regeneration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(): Promise<{ sf: ServerForgeApp; tmpDir: string; authHeaders: { cookie: string } }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-mc-world-regen-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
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

  it('resolveSafeMinecraftLevelName falls back to "world" for unsafe paths and honors valid custom names', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-mc-levelname-'));
    try {
      // Missing server.properties -> 'world'
      expect(resolveSafeMinecraftLevelName(tmpDir)).toBe('world');

      const propsPath = path.join(tmpDir, 'server.properties');
      for (const unsafe of ['', '   ', '../evil', 'world/../../escape', '/abs/path', 'C:\\abs', '.', '..']) {
        fs.writeFileSync(propsPath, `level-name=${unsafe}\n`, 'utf8');
        expect(resolveSafeMinecraftLevelName(tmpDir)).toBe('world');
      }

      fs.writeFileSync(propsPath, 'level-name=my_atm10_world\n', 'utf8');
      expect(resolveSafeMinecraftLevelName(tmpDir)).toBe('my_atm10_world');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('inspectMinecraftWorld & GET /api/instances/:id/minecraft/world detect Vanilla/Modded and Paper/Spigot layouts without double-counting size', async () => {
    const { sf, authHeaders } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'ATM10 World Inspect',
      gameId: 'minecraft-curseforge',
      memoryLimitMb: 8192,
      config: {},
      discordEnabled: false,
      startImmediately: false,
    });
    const contentDir = sf.orchestrator.getServerContentDir(inst);

    writeFileEnsure(
      path.join(contentDir, 'server.properties'),
      'motd=ATM10\nlevel-name=world\nlevel-seed=atm10-seed\n',
    );
    writeFileEnsure(path.join(contentDir, 'world', 'level.dat'), Buffer.alloc(100));
    writeFileEnsure(path.join(contentDir, 'world', 'region', 'r.0.0.mca'), Buffer.alloc(200));
    writeFileEnsure(path.join(contentDir, 'world', 'DIM-1', 'data.mca'), Buffer.alloc(300));
    writeFileEnsure(path.join(contentDir, 'world', 'DIM1', 'data.mca'), Buffer.alloc(400));
    writeFileEnsure(path.join(contentDir, 'world_nether', 'region', 'r.0.0.mca'), Buffer.alloc(500));
    writeFileEnsure(path.join(contentDir, 'world_the_end', 'region', 'r.0.0.mca'), Buffer.alloc(600));

    const inspected = inspectMinecraftWorld(contentDir, inst);
    expect(inspected.worldName).toBe('world');
    expect(inspected.currentSeed).toBe('atm10-seed');
    expect(inspected.exists).toBe(true);
    expect(inspected.isRunning).toBe(false);
    expect(inspected.dimensions.overworld.exists).toBe(true);
    expect(inspected.dimensions.overworld.paths).toContain('world');
    expect(inspected.dimensions.nether.exists).toBe(true);
    expect(inspected.dimensions.nether.paths).toEqual(expect.arrayContaining(['world/DIM-1', 'world_nether']));
    expect(inspected.dimensions.nether.sizeBytes).toBe(800);
    expect(inspected.dimensions.end.exists).toBe(true);
    expect(inspected.dimensions.end.paths).toEqual(expect.arrayContaining(['world/DIM1', 'world_the_end']));
    expect(inspected.dimensions.end.sizeBytes).toBe(1000);
    // Total size must equal 100 + 200 + 300 + 400 + 500 + 600 = 2100 without double-counting DIM-1 / DIM1
    expect(inspected.totalSizeBytes).toBe(2100);

    const res = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${inst.id}/minecraft/world`,
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(inspected);
  });

  it('POST /api/instances/:id/minecraft/world/regenerate with scope="nether" deletes only Nether folders while preserving Overworld, End, mods, config, and server files', async () => {
    const { sf, authHeaders } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Nether Wipe Test',
      gameId: 'minecraft',
      memoryLimitMb: 4096,
      config: {},
      discordEnabled: false,
      startImmediately: false,
    });
    const contentDir = sf.orchestrator.getServerContentDir(inst);

    writeFileEnsure(path.join(contentDir, 'server.properties'), 'level-name=world\nlevel-seed=keep-seed\n');
    writeFileEnsure(path.join(contentDir, 'world', 'level.dat'), 'overworld');
    writeFileEnsure(path.join(contentDir, 'world', 'region', 'r.0.0.mca'), 'region');
    writeFileEnsure(path.join(contentDir, 'world', 'DIM-1', 'region', 'r.0.0.mca'), 'vanilla-nether');
    writeFileEnsure(path.join(contentDir, 'world', 'DIM1', 'region', 'r.0.0.mca'), 'vanilla-end');
    writeFileEnsure(path.join(contentDir, 'world_nether', 'DIM-1', 'r.0.0.mca'), 'paper-nether');
    writeFileEnsure(path.join(contentDir, 'world_the_end', 'DIM1', 'r.0.0.mca'), 'paper-end');
    writeFileEnsure(path.join(contentDir, 'mods', 'mod.jar'), 'jar');
    writeFileEnsure(path.join(contentDir, 'config', 'common.toml'), 'cfg');
    writeFileEnsure(path.join(contentDir, 'whitelist.json'), '[]');
    writeFileEnsure(path.join(contentDir, 'ops.json'), '[]');

    const res = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/minecraft/world/regenerate`,
      headers: authHeaders,
      payload: { scope: 'nether', autoStart: false },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.scope).toBe('nether');
    expect(body.stoppedServer).toBe(false);
    expect(body.startedServer).toBe(false);
    expect(body.removedPaths).toEqual(expect.arrayContaining(['world/DIM-1', 'world_nether']));
    expect(body.worldInfo.dimensions.nether.exists).toBe(false);
    expect(body.worldInfo.dimensions.overworld.exists).toBe(true);
    expect(body.worldInfo.dimensions.end.exists).toBe(true);

    expect(fs.existsSync(path.join(contentDir, 'world', 'DIM-1'))).toBe(false);
    expect(fs.existsSync(path.join(contentDir, 'world_nether'))).toBe(false);

    expect(fs.existsSync(path.join(contentDir, 'world', 'level.dat'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'world', 'region', 'r.0.0.mca'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'world', 'DIM1', 'region', 'r.0.0.mca'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'world_the_end', 'DIM1', 'r.0.0.mca'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'mods', 'mod.jar'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'config', 'common.toml'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'server.properties'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'whitelist.json'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'ops.json'))).toBe(true);
  });

  it('POST /api/instances/:id/minecraft/world/regenerate with scope="end" deletes only The End folders while preserving Overworld and Nether', async () => {
    const { sf, authHeaders } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'End Wipe Test',
      gameId: 'minecraft',
      memoryLimitMb: 4096,
      config: {},
      discordEnabled: false,
      startImmediately: false,
    });
    const contentDir = sf.orchestrator.getServerContentDir(inst);

    writeFileEnsure(path.join(contentDir, 'server.properties'), 'level-name=world\n');
    writeFileEnsure(path.join(contentDir, 'world', 'level.dat'), 'overworld');
    writeFileEnsure(path.join(contentDir, 'world', 'DIM-1', 'region', 'r.0.0.mca'), 'vanilla-nether');
    writeFileEnsure(path.join(contentDir, 'world', 'DIM1', 'region', 'r.0.0.mca'), 'vanilla-end');
    writeFileEnsure(path.join(contentDir, 'world_nether', 'DIM-1', 'r.0.0.mca'), 'paper-nether');
    writeFileEnsure(path.join(contentDir, 'world_the_end', 'DIM1', 'r.0.0.mca'), 'paper-end');
    writeFileEnsure(path.join(contentDir, 'mods', 'mod.jar'), 'jar');

    const res = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/minecraft/world/regenerate`,
      headers: authHeaders,
      payload: { scope: 'end', autoStart: false },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.scope).toBe('end');
    expect(body.removedPaths).toEqual(expect.arrayContaining(['world/DIM1', 'world_the_end']));
    expect(body.worldInfo.dimensions.end.exists).toBe(false);
    expect(body.worldInfo.dimensions.overworld.exists).toBe(true);
    expect(body.worldInfo.dimensions.nether.exists).toBe(true);

    expect(fs.existsSync(path.join(contentDir, 'world', 'DIM1'))).toBe(false);
    expect(fs.existsSync(path.join(contentDir, 'world_the_end'))).toBe(false);

    expect(fs.existsSync(path.join(contentDir, 'world', 'level.dat'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'world', 'DIM-1', 'region', 'r.0.0.mca'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'world_nether', 'DIM-1', 'r.0.0.mca'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'mods', 'mod.jar'))).toBe(true);
  });

  it('POST /api/instances/:id/minecraft/world/regenerate with scope="full" preserves datapacks & mods, updates/clears seed, preserves lease on autoStart, and leaves stopped when autoStart=false', async () => {
    const { sf, authHeaders } = await makeApp();
    const inst = sf.orchestrator.createInstance({
      name: 'Full ATM10 Regen',
      gameId: 'minecraft-curseforge',
      memoryLimitMb: 8192,
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(inst.id, {
      temporary: true,
      idleTimeoutMinutes: 45,
      requestedBy: 'tester',
    });

    const initialLease = sf.db.getActiveLeaseForInstance(inst.id);
    expect(initialLease).toBeTruthy();
    expect(initialLease?.idleTimeoutMinutes).toBe(45);

    const contentDir = sf.orchestrator.getServerContentDir(inst);
    writeFileEnsure(path.join(contentDir, 'server.properties'), 'level-name=world\nlevel-seed=old-seed-123\n');
    writeFileEnsure(path.join(contentDir, 'world', 'datapacks', 'custom.zip'), 'datapack-bytes');
    writeFileEnsure(path.join(contentDir, 'world', 'level.dat'), 'overworld');
    writeFileEnsure(path.join(contentDir, 'world', 'region', 'r.0.0.mca'), 'region');
    writeFileEnsure(path.join(contentDir, 'world', 'DIM-1', 'data.mca'), 'nether');
    writeFileEnsure(path.join(contentDir, 'world', 'DIM1', 'data.mca'), 'end');
    writeFileEnsure(path.join(contentDir, 'world_nether', 'data.mca'), 'paper-nether');
    writeFileEnsure(path.join(contentDir, 'world_the_end', 'data.mca'), 'paper-end');
    writeFileEnsure(path.join(contentDir, 'mods', 'atm.jar'), 'atm-jar');
    writeFileEnsure(path.join(contentDir, 'config', 'atm.toml'), 'atm-config');
    writeFileEnsure(path.join(contentDir, 'whitelist.json'), '["player1"]');
    writeFileEnsure(path.join(contentDir, 'ops.json'), '["admin"]');

    // 1) Full reset clearing existing seed, running with autoStart: true
    const clearRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/minecraft/world/regenerate`,
      headers: authHeaders,
      payload: { scope: 'full', seed: '', autoStart: true },
    });
    expect(clearRes.statusCode).toBe(200);
    const clearBody = clearRes.json();
    expect(clearBody.ok).toBe(true);
    expect(clearBody.scope).toBe('full');
    expect(clearBody.preservedDatapacks).toBe(true);
    expect(clearBody.seedUpdated).toBe(true);
    expect(clearBody.seedValue).toBe('');
    expect(clearBody.stoppedServer).toBe(true);
    expect(clearBody.startedServer).toBe(true);
    expect(clearBody.worldInfo.currentSeed).toBe('');
    expect(clearBody.worldInfo.isRunning).toBe(true);

    expect(fs.existsSync(path.join(contentDir, 'world', 'level.dat'))).toBe(false);
    expect(fs.existsSync(path.join(contentDir, 'world', 'region'))).toBe(false);
    expect(fs.existsSync(path.join(contentDir, 'world_nether'))).toBe(false);
    expect(fs.existsSync(path.join(contentDir, 'world_the_end'))).toBe(false);

    expect(fs.existsSync(path.join(contentDir, 'world', 'datapacks', 'custom.zip'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'mods', 'atm.jar'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'config', 'atm.toml'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'whitelist.json'))).toBe(true);
    expect(fs.existsSync(path.join(contentDir, 'ops.json'))).toBe(true);

    const clearedProps = fs.readFileSync(path.join(contentDir, 'server.properties'), 'utf8');
    expect(clearedProps).not.toContain('old-seed-123');
    expect(clearedProps).toMatch(/^level-seed=$/m);

    expect(sf.db.getInstanceById(inst.id)?.status).toBe('running');
    const preservedLease = sf.db.getActiveLeaseForInstance(inst.id);
    expect(preservedLease).toBeTruthy();
    expect(preservedLease?.idleTimeoutMinutes).toBe(45);

    const auditLogs = sf.db.listAuditLogs(20);
    expect(auditLogs.some((entry) => entry.action === 'instance.minecraft_world_regenerate')).toBe(true);

    // 2) Full reset setting a custom seed with autoStart: false stops the server cleanly
    const customSeedRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/minecraft/world/regenerate`,
      headers: authHeaders,
      payload: { scope: 'full', seed: 'atm10-fresh', autoStart: false },
    });
    expect(customSeedRes.statusCode).toBe(200);
    const customBody = customSeedRes.json();
    expect(customBody.ok).toBe(true);
    expect(customBody.seedUpdated).toBe(true);
    expect(customBody.seedValue).toBe('atm10-fresh');
    expect(customBody.worldInfo.currentSeed).toBe('atm10-fresh');
    expect(customBody.stoppedServer).toBe(true);
    expect(customBody.startedServer).toBe(false);
    expect(customBody.worldInfo.isRunning).toBe(false);
    expect(sf.db.getInstanceById(inst.id)?.status).toBe('stopped');

    const updatedProps = fs.readFileSync(path.join(contentDir, 'server.properties'), 'utf8');
    expect(updatedProps).toContain('level-seed=atm10-fresh');
  });

  it('rejects non-Minecraft instances with HTTP 400 and unknown instance IDs with HTTP 404', async () => {
    const { sf, authHeaders } = await makeApp();
    const factorio = sf.orchestrator.createInstance({
      name: 'Factorio Space Age',
      gameId: 'factorio',
      memoryLimitMb: 4096,
      config: {},
      discordEnabled: false,
      startImmediately: false,
    });

    const getNonMc = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${factorio.id}/minecraft/world`,
      headers: authHeaders,
    });
    expect(getNonMc.statusCode).toBe(400);

    const postNonMc = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${factorio.id}/minecraft/world/regenerate`,
      headers: authHeaders,
      payload: { scope: 'full' },
    });
    expect(postNonMc.statusCode).toBe(400);

    const getMissing = await sf.app.inject({
      method: 'GET',
      url: '/api/instances/does-not-exist/minecraft/world',
      headers: authHeaders,
    });
    expect(getMissing.statusCode).toBe(404);

    const postMissing = await sf.app.inject({
      method: 'POST',
      url: '/api/instances/does-not-exist/minecraft/world/regenerate',
      headers: authHeaders,
      payload: { scope: 'full' },
    });
    expect(postMissing.statusCode).toBe(404);
  });
});
