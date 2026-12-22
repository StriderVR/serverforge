import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import archiver from 'archiver';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerInstance } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  announcePalworldRest,
  banPalworldRest,
  getPalworldRestPlayers,
  getPalworldServerInfo,
  kickPalworldRest,
  savePalworldRest,
  shutdownPalworldRest,
} from '../query/palworld-rest.js';
import { writePalworldSettingsIni } from '../runtimes/steamcmd-helper.js';
import { PalworldSavesService } from '../services/palworld-saves-service.js';
import {
  mergePalworldOptionSettings,
  PalworldSettingsService,
  parseOptionSettingsInner,
} from '../services/palworld-settings-service.js';

const tempDirs: string[] = [];
const apps: ServerForgeApp[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createZipBufferFromDir(sourceDir: string): Promise<Buffer> {
  const zipPath = path.join(makeTempDir('sf-pal-zip-'), 'save.zip');
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 6 } });
    out.on('close', () => resolve());
    archive.on('error', reject);
    archive.pipe(out);
    archive.directory(sourceDir, path.basename(sourceDir));
    void archive.finalize();
  });
  return fs.readFileSync(zipPath);
}

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Palworld Deep Integration (M19: #118, #119, #120)', () => {
  it('losslessly parses and serializes PalWorldSettings.ini OptionSettings=(...) preserving unknown keys, quoted commas, and nested parens (#118)', () => {
    const original =
      '; Keep my header comment!\n' +
      '[/Script/Pal.PalGameWorldSettings]\n' +
      'OptionSettings=(Difficulty=None,DayTimeSpeedRate=1.000000,ExpRate=1.000000,ServerDescription="Welcome, friends! (Co-Op)",CrossplayPlatforms=(Steam,Xbox,PS5,Mac),FutureUnknownSetting=42.5,bEnableInvaderEnemy=True,PalEggDefaultHatchingTime=72.000000)\n';

    const inner = original.match(/OptionSettings=\((.*)\)/)![1];
    const tokens = parseOptionSettingsInner(inner);
    expect(tokens.find((t) => t.key === 'ServerDescription')?.rawValue).toBe('"Welcome, friends! (Co-Op)"');
    expect(tokens.find((t) => t.key === 'CrossplayPlatforms')?.rawValue).toBe('(Steam,Xbox,PS5,Mac)');
    expect(tokens.find((t) => t.key === 'FutureUnknownSetting')?.rawValue).toBe('42.5');

    const merged = mergePalworldOptionSettings(original, [
      { key: 'ExpRate', rawValue: '3.500000' },
      { key: 'bEnableInvaderEnemy', rawValue: 'False' },
      { key: 'PalEggDefaultHatchingTime', rawValue: '1.000000' },
    ]);

    expect(merged).toContain('; Keep my header comment!');
    expect(merged).toContain('ServerDescription="Welcome, friends! (Co-Op)"');
    expect(merged).toContain('CrossplayPlatforms=(Steam,Xbox,PS5,Mac)');
    expect(merged).toContain('FutureUnknownSetting=42.5');
    expect(merged).toContain('ExpRate=3.500000');
    expect(merged).toContain('bEnableInvaderEnemy=False');
    expect(merged).toContain('PalEggDefaultHatchingTime=1.000000');

    // Verify boot-time writePalworldSettingsIni ALSO preserves visual & unknown keys losslessly
    const serverDir = makeTempDir('sf-pal-boot-');
    const cfgDir = path.join(serverDir, 'Pal', 'Saved', 'Config', 'LinuxServer');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'PalWorldSettings.ini'), merged, 'utf8');

    const inst: ServerInstance = {
      id: 'pal-1',
      slug: 'pal-1',
      name: 'Pal Friends',
      gameId: 'palworld',
      runtime: 'native',
      status: 'stopped',
      ports: { game: 8211, query: 27015, rcon: 25575, rest: 8212 },
      config: { SERVER_NAME: 'Pal Friends', ADMIN_PASSWORD: 'secret', MAX_PLAYERS: 12 },
      memoryLimitMb: 12288,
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

    const iniPath = writePalworldSettingsIni(serverDir, inst, 'linux');
    const afterBootSync = fs.readFileSync(iniPath, 'utf8');
    expect(afterBootSync).toContain('CrossplayPlatforms=(Steam,Xbox,PS5,Mac)');
    expect(afterBootSync).toContain('FutureUnknownSetting=42.5');
    expect(afterBootSync).toContain('ExpRate=3.500000');
    expect(afterBootSync).toContain('RESTAPIEnabled=True');

    // Verify PalworldSettingsService presets
    const svc = new PalworldSettingsService('linux');
    const casual = svc.write(serverDir, inst, { preset: 'casual' });
    expect(casual.settings.ExpRate).toBe(2.0);
    expect(casual.settings.PalEggDefaultHatchingTime).toBe(1.0);
    expect(casual.settings.bEnableInvaderEnemy).toBe(false);
    expect(casual.settings.DeathPenalty).toBe('None');
    expect(casual.rawContent).toContain('FutureUnknownSetting=42.5');
  });

  it('calls all Palworld loopback REST endpoints (info, players, announce, kick, ban, save, shutdown) (#119)', async () => {
    const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization'), body });

      if (url.endsWith('/v1/api/info')) {
        return new Response(JSON.stringify({ version: '0.4.14.0', servername: 'Pal Co-Op', description: 'Friends' }), {
          status: 200,
        });
      }
      if (url.endsWith('/v1/api/players')) {
        return new Response(
          JSON.stringify({
            players: [
              {
                name: 'Aria',
                accountName: 'AriaSteam',
                playerId: '00000000-0000-0000-0000-000000000002',
                userId: 'steam_76561198000000001',
                ip: '192.168.1.42',
                ping: 24.4,
                level: 47,
                building_count: 118,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const opts = { host: '127.0.0.1', port: 8212, username: 'admin', password: 'pw', fetchImpl: mockFetch };
    const info = await getPalworldServerInfo(opts);
    expect(info.version).toBe('0.4.14.0');

    const players = await getPalworldRestPlayers(opts);
    expect(players).toHaveLength(1);
    expect(players[0]).toMatchObject({
      name: 'Aria',
      userId: 'steam_76561198000000001',
      playerId: '00000000-0000-0000-0000-000000000002',
      level: 47,
      ping: 24.4,
      buildingCount: 118,
    });

    await announcePalworldRest(opts, 'Boss raid in 5 minutes');
    await kickPalworldRest(opts, 'steam_76561198000000001', 'AFK');
    await banPalworldRest(opts, 'steam_76561198000000001', 'Griefing');
    await savePalworldRest(opts);
    await shutdownPalworldRest(opts, 45, 'Restarting');

    const paths = requests.map((r) => new URL(r.url).pathname);
    expect(paths).toEqual([
      '/v1/api/info',
      '/v1/api/players',
      '/v1/api/announce',
      '/v1/api/kick',
      '/v1/api/ban',
      '/v1/api/save',
      '/v1/api/shutdown',
    ]);
    expect(requests[2].body).toEqual({ message: 'Boss raid in 5 minutes' });
    expect(requests[3].body).toEqual({ userid: 'steam_76561198000000001', message: 'AFK' });
    expect(requests[4].body).toEqual({ userid: 'steam_76561198000000001', message: 'Griefing' });
    expect(requests[6].body).toEqual({ waittime: 45, message: 'Restarting' });
  });

  it('scans local Co-Op saves, imports folder & ZIP with pre-import backup, and updates GameUserSettings.ini DedicatedServerName (#120)', async () => {
    const localAppData = makeTempDir('sf-pal-localappdata-');
    const coopSaveDir = path.join(localAppData, 'Pal', 'Saved', 'SaveGames', '76561198012345678', 'MYCOOPWORLDHASH');
    fs.mkdirSync(path.join(coopSaveDir, 'Players'), { recursive: true });
    fs.writeFileSync(path.join(coopSaveDir, 'Level.sav'), 'COOP_LEVEL_DATA', 'utf8');
    fs.writeFileSync(path.join(coopSaveDir, 'LevelMeta.sav'), 'COOP_META', 'utf8');
    fs.writeFileSync(
      path.join(coopSaveDir, 'Players', '00000000000000000000000000000001.sav'),
      'HOST_PLAYER_DATA',
      'utf8'
    );

    const serverDir = makeTempDir('sf-pal-dedicated-');
    // Seed an existing dedicated save and existing GameUserSettings.ini with custom sections
    const existingDedDir = path.join(serverDir, 'Pal', 'Saved', 'SaveGames', '0', 'OLD_WORLD');
    fs.mkdirSync(existingDedDir, { recursive: true });
    fs.writeFileSync(path.join(existingDedDir, 'Level.sav'), 'OLD_LEVEL_DATA', 'utf8');

    const gusDir = path.join(serverDir, 'Pal', 'Saved', 'Config', 'LinuxServer');
    fs.mkdirSync(gusDir, { recursive: true });
    fs.writeFileSync(
      path.join(gusDir, 'GameUserSettings.ini'),
      '; Preserve me\n[CustomSection]\nFoo=Bar\n\n[/Script/Pal.PalGameLocalSettings]\nDedicatedServerName=OLD_WORLD\n',
      'utf8'
    );

    const saveSvc = new PalworldSavesService('linux');
    const scan = saveSvc.scanLocalCoopSaves(serverDir, { localAppDataOverride: localAppData });
    expect(scan.candidates).toHaveLength(1);
    expect(scan.candidates[0].saveHash).toBe('MYCOOPWORLDHASH');
    expect(scan.candidates[0].playerFileCount).toBe(1);
    expect(scan.currentDedicatedServerName).toBe('OLD_WORLD');
    expect(scan.existingDedicatedSavePresent).toBe(true);

    // Import folder -> creates backup of OLD_WORLD, copies new world, updates DedicatedServerName
    const imported = saveSvc.importFromFolder(serverDir, coopSaveDir);
    expect(imported.dedicatedServerName).toBe('MYCOOPWORLDHASH');
    expect(imported.backupDir).toBeTruthy();
    expect(fs.existsSync(path.join(imported.backupDir!, 'OLD_WORLD', 'Level.sav'))).toBe(true);
    expect(
      fs.readFileSync(path.join(serverDir, 'Pal', 'Saved', 'SaveGames', '0', 'MYCOOPWORLDHASH', 'Level.sav'), 'utf8')
    ).toBe('COOP_LEVEL_DATA');
    const updatedGus = fs.readFileSync(path.join(gusDir, 'GameUserSettings.ini'), 'utf8');
    expect(updatedGus).toContain('; Preserve me');
    expect(updatedGus).toContain('[CustomSection]\nFoo=Bar');
    expect(updatedGus).toContain('DedicatedServerName=MYCOOPWORLDHASH');
    expect(imported.guidMigrationNote).toContain('00000000000000000000000000000001.sav');

    // End-to-end API routes test (including .zip import under Host Lockdown)
    const dataDir = makeTempDir('sf-pal-api-');
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v1/api/players')) {
        return new Response(
          JSON.stringify({ players: [{ name: 'Kai', userId: 'steam_1', playerId: 'uid_1', level: 22, ping: 19 }] }),
          { status: 200 }
        );
      }
      if (url.includes('/v1/api/info')) {
        return new Response(JSON.stringify({ version: '0.4.14', servername: 'Pal API', description: '' }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      publicHost: '127.0.0.1',
      fetchImpl: mockFetch,
      palworldLocalAppDataOverride: localAppData,
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    apps.push(sf);

    const setup = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'super-secure-password' },
    });
    const cookie = setup.cookies.find((c) => c.name === 'sf_token')!;
    const authHeaders = { cookie: `sf_token=${cookie.value}` };

    const createRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: { name: 'Palworld Friends', gameId: 'palworld', config: { ADMIN_PASSWORD: 'rest-password' } },
    });
    const palId = createRes.json().id as string;
    await sf.orchestrator.startInstance(palId);

    const liveRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${palId}/palworld/live`,
      headers: authHeaders,
    });
    expect(liveRes.statusCode).toBe(200);
    expect(liveRes.json().online).toBe(true);
    expect(liveRes.json().players[0].name).toBe('Kai');

    const announceRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${palId}/palworld/announce`,
      headers: authHeaders,
      payload: { message: 'Hello Palpagos!' },
    });
    expect(announceRes.statusCode).toBe(200);

    // ZIP import works cleanly via API
    const zipBuf = await createZipBufferFromDir(coopSaveDir);
    const zipImportRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${palId}/palworld/saves/import-zip?filename=coop.zip&dedicatedServerName=ZippedWorld`,
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: zipBuf,
    });
    expect(zipImportRes.statusCode).toBe(200);
    expect(zipImportRes.json().dedicatedServerName).toBe('ZippedWorld');
  });
});
