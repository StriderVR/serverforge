import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerInstance } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import { buildArkAsaLaunchArgs, buildArkAsaNativeLaunchPlan } from '../runtimes/steamcmd-helper.js';
import { ArkSettingsService, normalizeArkModIds } from '../services/ark-settings-service.js';
import { ARK_ASA_GAME_ID, CurseForgeService } from '../services/curseforge-service.js';

const tempDirs: string[] = [];
const apps: ServerForgeApp[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const VALID_TEST_CF_KEY = '$2a$10$12345678901234567890123456789012345678901234567890123';

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ARK: Survival Ascended Deep Integration (M21: #124, #125, #126)', () => {
  it('edits GameUserSettings.ini & Game.ini while preserving comments and third-party mod sections verbatim (#124)', () => {
    const dataDir = makeTempDir('sf-ark-data-');
    const serverDir = makeTempDir('sf-ark-srv-');
    const cfgDir = path.join(serverDir, 'ShooterGame', 'Saved', 'Config', 'WindowsServer');
    fs.mkdirSync(cfgDir, { recursive: true });

    const originalGus =
      '; Main ServerForge ARK INI\n' +
      '[ServerSettings]\n' +
      '; Keep this rate comment\n' +
      'HarvestAmountMultiplier=1.0\n' +
      'ServerPVE=False\n' +
      '\n' +
      '[SuperStructures]\n' +
      'PullResourceRadius=5000\n' +
      'EnableNanny=True\n' +
      '\n' +
      '[AwesomeSpyGlass]\n' +
      'AllowGPS=True\n';

    const originalGame =
      '; Breeding overrides\n' +
      '[/Script/ShooterGame.ShooterGameMode]\n' +
      'EggHatchSpeedMultiplier=1.0\n' +
      '\n' +
      '[AutomatedArk]\n' +
      'EnablePulling=True\n';

    fs.writeFileSync(path.join(cfgDir, 'GameUserSettings.ini'), originalGus, 'utf8');
    fs.writeFileSync(path.join(cfgDir, 'Game.ini'), originalGame, 'utf8');

    const inst: ServerInstance = {
      id: 'ark-1',
      slug: 'ark-island',
      name: 'Island Main',
      gameId: 'ark-survival-ascended',
      runtime: 'native',
      status: 'stopped',
      ports: { game: 7777, peer: 7778, rcon: 27020 },
      config: { MAP: 'TheIsland_WP', SESSION_NAME: 'Island Main', MAX_PLAYERS: 10 },
      memoryLimitMb: 16384,
      autoStart: false,
      autoRestartOnCrash: true,
      discordEnabled: true,
      containerId: null,
      externalDir: null,
      launchScript: null,
      lastError: null,
      lastCrash: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastStartedAt: null,
    };

    const svc = new ArkSettingsService('win32');
    const readInitial = svc.read(serverDir, inst, dataDir);
    expect(readInitial.preservedCustomSections).toEqual(['SuperStructures', 'AwesomeSpyGlass', 'AutomatedArk']);

    // Apply Friend Group 3x preset
    const { response: afterPreset } = svc.write(serverDir, inst, dataDir, { preset: 'friend_group_3x' }, (nextInst) =>
      buildArkAsaLaunchArgs(nextInst, { dataDir, createClusterDir: false })
    );
    expect(afterPreset.settings.HarvestAmountMultiplier).toBe(3.0);
    expect(afterPreset.settings.TamingSpeedMultiplier).toBe(3.0);
    expect(afterPreset.settings.EggHatchSpeedMultiplier).toBe(6.0);
    expect(afterPreset.settings.ServerPVE).toBe(true);
    expect(afterPreset.settings.AllowFlyerCarryPvE).toBe(true);

    const gusText = fs.readFileSync(path.join(cfgDir, 'GameUserSettings.ini'), 'utf8');
    expect(gusText).toContain('; Main ServerForge ARK INI');
    expect(gusText).toContain('; Keep this rate comment');
    expect(gusText).toContain('[SuperStructures]\nPullResourceRadius=5000\nEnableNanny=True');
    expect(gusText).toContain('[AwesomeSpyGlass]\nAllowGPS=True');
    expect(gusText).toContain('HarvestAmountMultiplier=3.0');
    expect(gusText).toContain('ServerPVE=True');

    const gameText = fs.readFileSync(path.join(cfgDir, 'Game.ini'), 'utf8');
    expect(gameText).toContain('; Breeding overrides');
    expect(gameText).toContain('[AutomatedArk]\nEnablePulling=True');
    expect(gameText).toContain('EggHatchSpeedMultiplier=6.0');
    expect(gameText).toContain('BabyMatureSpeedMultiplier=6.0');
  });

  it('formats ordered/reordered/empty -mods=, -automanagedmods, custom map, and shared -clusterid/-ClusterDirOverride launch args (#125, #126)', () => {
    const dataDir = makeTempDir('sf-ark-cluster-');
    const serverDir = makeTempDir('sf-ark-exe-');
    const exePath = path.join(serverDir, 'ShooterGame', 'Binaries', 'Win64', 'ArkAscendedServer.exe');
    fs.mkdirSync(path.dirname(exePath), { recursive: true });
    fs.writeFileSync(exePath, 'FAKE_EXE');

    expect(normalizeArkModIds('928793, 932975, 928793, bad, 900062')).toEqual(['928793', '932975', '900062']);

    const baseInst: ServerInstance = {
      id: 'ark-2',
      slug: 'ark-rag',
      name: 'Ragnarok Cluster',
      gameId: 'ark-survival-ascended',
      runtime: 'native',
      status: 'stopped',
      ports: { game: 7787, peer: 7788, rcon: 27030 },
      config: {
        MAP: 'Ragnarok_WP',
        SESSION_NAME: 'Ragnarok Cluster',
        MAX_PLAYERS: 12,
        MOD_IDS: '',
        AUTO_MANAGED_MODS: false,
        CLUSTER_ID: '',
      },
      memoryLimitMb: 16384,
      autoStart: false,
      autoRestartOnCrash: true,
      discordEnabled: true,
      containerId: null,
      externalDir: null,
      launchScript: null,
      lastError: null,
      lastCrash: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastStartedAt: null,
    };

    // Empty mods & no cluster -> omits -mods=, -automanagedmods, -clusterid=, -ClusterDirOverride=
    const vanillaPlan = buildArkAsaNativeLaunchPlan(serverDir, baseInst, { dataDir })!;
    expect(vanillaPlan.args[0]).toContain('Ragnarok_WP?listen?');
    expect(vanillaPlan.args.some((a) => a.startsWith('-mods='))).toBe(false);
    expect(vanillaPlan.args).not.toContain('-automanagedmods');
    expect(vanillaPlan.args.some((a) => a.startsWith('-clusterid='))).toBe(false);

    // Ordered mods + -automanagedmods + custom map + shared Cluster ID creates cluster dir
    const clusteredInst: ServerInstance = {
      ...baseInst,
      config: {
        ...baseInst.config,
        MAP: 'Svartalfheim_WP',
        MOD_IDS: '932975,928793,900062',
        AUTO_MANAGED_MODS: true,
        CLUSTER_ID: 'friends-cluster',
      },
    };
    const clusteredPlan = buildArkAsaNativeLaunchPlan(serverDir, clusteredInst, { dataDir })!;
    expect(clusteredPlan.args[0]).toMatch(/^Svartalfheim_WP\?listen\?/);
    expect(clusteredPlan.args).toContain('-mods=932975,928793,900062');
    expect(clusteredPlan.args).toContain('-automanagedmods');
    expect(clusteredPlan.args).toContain('-clusterid=friends-cluster');
    const expectedClusterDir = path.resolve(dataDir, 'ark-clusters', 'friends-cluster');
    expect(clusteredPlan.args).toContain(`-ClusterDirOverride=${expectedClusterDir}`);
    expect(fs.existsSync(expectedClusterDir)).toBe(true);
  });

  it('searches CurseForge ARK: ASA mods (gameId=83374), persists reordered mods, and links two local ARK servers in a cluster via API (#124-#126)', async () => {
    const dataDir = makeTempDir('sf-ark-api-');
    const fetchedUrls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.includes('/v1/mods/search') && url.includes(`gameId=${ARK_ASA_GAME_ID}`)) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 928793,
                name: 'Super Spyglass Plus',
                slug: 'super-spyglass-plus',
                summary: 'See dino stats and taming progress.',
                downloadCount: 4_500_000,
                logo: { thumbnailUrl: 'https://cdn.example/spyglass.png' },
                links: { websiteUrl: 'https://www.curseforge.com/ark-survival-ascended/mods/super-spyglass-plus' },
                authors: [{ name: 'SpyAuthor' }],
              },
              {
                id: 932975,
                name: 'Pelayori Cryo Storage',
                slug: 'pelayori-cryo-storage',
                summary: 'Better cryopods for ASA.',
                downloadCount: 3_100_000,
                logo: null,
                links: { websiteUrl: 'https://www.curseforge.com/ark-survival-ascended/mods/pelayori-cryo-storage' },
                authors: [{ name: 'Pelayori' }],
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/v1/mods') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 928793,
                name: 'Super Spyglass Plus',
                slug: 'super-spyglass-plus',
                summary: 'Stats',
                downloadCount: 4_500_000,
              },
              {
                id: 932975,
                name: 'Pelayori Cryo Storage',
                slug: 'pelayori-cryo-storage',
                summary: 'Cryo',
                downloadCount: 3_100_000,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };

    // Direct CurseForgeService check
    const cf = new CurseForgeService(mockFetch, 0);
    const directResults = await cf.searchArkMods('spyglass', VALID_TEST_CF_KEY);
    expect(directResults).toHaveLength(2);
    expect(directResults[0].id).toBe(928793);

    // Full API integration check
    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      publicHost: '127.0.0.1',
      fetchImpl: mockFetch,
      curseforgeApiKey: VALID_TEST_CF_KEY,
    });
    apps.push(sf);

    const setup = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'super-secure-password' },
    });
    const cookie = setup.cookies.find((c) => c.name === 'sf_token')!;
    const authHeaders = { cookie: `sf_token=${cookie.value}` };

    // Create two local ARK servers and link them to the same cluster
    const ark1Res = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: { name: 'ASA Island', gameId: 'ark-survival-ascended', config: { MAP: 'TheIsland_WP' } },
    });
    const ark2Res = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: { name: 'ASA Scorched', gameId: 'ark-survival-ascended', config: { MAP: 'ScorchedEarth_WP' } },
    });
    const ark1Id = ark1Res.json().id as string;
    const ark2Id = ark2Res.json().id as string;

    // Link both to cluster "co-op-cluster" and switch ark2 map to Ragnarok_WP
    const link1 = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${ark1Id}/ark/settings`,
      headers: authHeaders,
      payload: { preset: 'fast_weekend_5x', clusterId: 'co-op-cluster' },
    });
    expect(link1.statusCode).toBe(200);
    expect(link1.json().settings.HarvestAmountMultiplier).toBe(5);
    expect(link1.json().clusterId).toBe('co-op-cluster');

    const link2 = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${ark2Id}/ark/settings`,
      headers: authHeaders,
      payload: { map: 'Ragnarok_WP', clusterId: 'co-op-cluster' },
    });
    expect(link2.statusCode).toBe(200);
    expect(link2.json().map).toBe('Ragnarok_WP');

    const clustersRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${ark1Id}/ark/clusters`,
      headers: authHeaders,
    });
    expect(clustersRes.statusCode).toBe(200);
    expect(clustersRes.json().clusters).toHaveLength(1);
    expect(clustersRes.json().clusters[0].clusterId).toBe('co-op-cluster');
    expect(clustersRes.json().clusters[0].instances).toHaveLength(2);

    // Search CurseForge ARK mods via API
    const searchRes = await sf.app.inject({
      method: 'GET',
      url: '/api/ark/mods/search?q=spyglass',
      headers: authHeaders,
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().results[0].name).toBe('Super Spyglass Plus');
    expect(fetchedUrls.some((u) => u.includes(`gameId=${ARK_ASA_GAME_ID}`))).toBe(true);

    // Add mods -> auto-enables -automanagedmods when going from empty to non-empty
    const putMods1 = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${ark1Id}/ark/mods`,
      headers: authHeaders,
      payload: { modIds: ['928793', '932975'] },
    });
    expect(putMods1.statusCode).toBe(200);
    expect(putMods1.json().autoManagedMods).toBe(true);
    expect(putMods1.json().launchArgsPreview).toBe('-mods=928793,932975 -automanagedmods');
    expect(putMods1.json().mods[0].name).toBe('Super Spyglass Plus');

    // Reorder mods and opt out of -automanagedmods
    const putMods2 = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${ark1Id}/ark/mods`,
      headers: authHeaders,
      payload: { modIds: ['932975', '928793'], autoManagedMods: false },
    });
    expect(putMods2.statusCode).toBe(200);
    expect(putMods2.json().modIds).toEqual(['932975', '928793']);
    expect(putMods2.json().launchArgsPreview).toBe('-mods=932975,928793');
  });
});
