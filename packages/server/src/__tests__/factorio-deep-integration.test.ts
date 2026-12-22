import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp } from '../api/server.js';
import { buildFactorioCreateMapCommand, sanitizeFactorioSaveFilename } from '../services/factorio-saves-service.js';
import {
  buildFactorioMapGenSettingsJson,
  buildFactorioMapSettingsJson,
  stripJsonComments,
} from '../services/factorio-settings-service.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalZipBuffer(): Buffer {
  // Minimal valid ZIP End-of-Central-Directory header (PK\x05\x06 + 18 zero bytes)
  const buf = Buffer.alloc(22, 0);
  buf[0] = 0x50;
  buf[1] = 0x4b;
  buf[2] = 0x05;
  buf[3] = 0x06;
  return buf;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('Factorio Deep Integration (v1.6.0: #121, #122, #123)', () => {
  it('strips JSON comments and builds valid Factorio map-gen & map-settings presets (#122)', () => {
    const rawWithComments = `{
      // Factorio server name
      "name": "Factory // Keep Slash Inside String",
      /* block comment */
      "max_players": 16
    }`;
    const parsed = JSON.parse(stripJsonComments(rawWithComments)) as Record<string, unknown>;
    expect(parsed.name).toBe('Factory // Keep Slash Inside String');
    expect(parsed.max_players).toBe(16);

    const railGen = buildFactorioMapGenSettingsJson('rail-world', 123456);
    expect(railGen.seed).toBe(123456);
    expect((railGen.autoplace_controls as Record<string, unknown>)['iron-ore']).toEqual({
      frequency: 0.333333,
      size: 3,
    });

    const railSettings = buildFactorioMapSettingsJson('rail-world');
    expect(railSettings).toEqual({ enemy_expansion: { enabled: false } });

    const marathonSettings = buildFactorioMapSettingsJson('death-world-marathon');
    expect((marathonSettings?.difficulty_settings as Record<string, unknown>)?.technology_price_multiplier).toBe(4);
  });

  it('builds accurate Factorio --create CLI args for native Linux and Windows WSL2 (#123)', () => {
    expect(sanitizeFactorioSaveFilename('My Cool Factory!.zip')).toBe('My_Cool_Factory_.zip');
    expect(() => sanitizeFactorioSaveFilename('...')).toThrow();

    const wslCmd = buildFactorioCreateMapCommand({
      factorioExePath: 'C:\\ServerForge\\factorio\\bin\\x64\\factorio',
      configIniPath: 'C:\\ServerForge\\factorio\\config.ini',
      saveFilePath: 'C:\\ServerForge\\factorio\\saves\\new-world.zip',
      mapGenSettingsPath: 'C:\\ServerForge\\factorio\\.serverforge-mapgen\\map-gen-settings.json',
      mapSettingsPath: 'C:\\ServerForge\\factorio\\.serverforge-mapgen\\map-settings.json',
      runViaWsl: true,
      wslDistro: 'ServerForge-Linux',
    });

    expect(wslCmd.cmd).toBe('wsl.exe');
    expect(wslCmd.args).toEqual([
      '-d',
      'ServerForge-Linux',
      '-e',
      '/mnt/c/ServerForge/factorio/bin/x64/factorio',
      '--config',
      '/mnt/c/ServerForge/factorio/config.ini',
      '--create',
      '/mnt/c/ServerForge/factorio/saves/new-world.zip',
      '--map-gen-settings',
      '/mnt/c/ServerForge/factorio/.serverforge-mapgen/map-gen-settings.json',
      '--map-settings',
      '/mnt/c/ServerForge/factorio/.serverforge-mapgen/map-settings.json',
    ]);
  });

  it('supports end-to-end Factorio Settings, Saves/Map Generator, and Mods/Mod Portal APIs', async () => {
    const dataDir = makeTempDir('sf-factorio-v16-');
    const capturedCreateCalls: Array<{ cmd: string; args: string[] }> = [];
    const mockZip = makeMinimalZipBuffer();

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/mods/BottleneckLite/full')) {
        return new Response(
          JSON.stringify({
            name: 'BottleneckLite',
            title: 'Bottleneck Lite',
            owner: 'raiguard',
            summary: 'UPS-friendly bottleneck indicators.',
            downloads_count: 500000,
            releases: [
              {
                version: '1.3.2',
                download_url: '/download/BottleneckLite/abc123',
                file_name: 'BottleneckLite_1.3.2.zip',
                info_json: { factorio_version: '2.0' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/mods/BottleneckLite')) {
        return new Response(
          JSON.stringify({
            name: 'BottleneckLite',
            title: 'Bottleneck Lite',
            owner: 'raiguard',
            summary: 'UPS-friendly bottleneck indicators.',
            downloads_count: 500000,
            latest_release: {
              version: '1.3.2',
              download_url: '/download/BottleneckLite/abc123',
              file_name: 'BottleneckLite_1.3.2.zip',
              info_json: { factorio_version: '2.0' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/mods?')) {
        return new Response(
          JSON.stringify({
            pagination: { page: 1, page_count: 1 },
            results: [
              {
                name: 'RateCalculator',
                title: 'Rate Calculator',
                owner: 'raiguard',
                summary: 'Calculate production and consumption rates.',
                downloads_count: 420000,
                latest_release: {
                  version: '3.3.1',
                  download_url: '/download/RateCalculator/def456',
                  file_name: 'RateCalculator_3.3.1.zip',
                  info_json: { factorio_version: '2.0' },
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/download/BottleneckLite/abc123')) {
        expect(url).toContain('username=engineer');
        expect(url).toContain('token=secret-portal-token');
        return new Response(new Uint8Array(mockZip), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const serverForge = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'linux',
      fetchImpl: mockFetch,
      factorioSpawnCreateMap: async (cmd, args) => {
        capturedCreateCalls.push({ cmd, args });
        const createIdx = args.indexOf('--create');
        if (createIdx !== -1 && args[createIdx + 1]) {
          fs.writeFileSync(args[createIdx + 1], mockZip);
        }
        return { exitCode: 0, output: 'Map created cleanly.' };
      },
    });

    try {
      // 1. Setup admin & auth cookie
      const setupRes = await serverForge.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { username: 'admin', password: 'super-secret-password' },
      });
      expect(setupRes.statusCode).toBe(200);
      const cookie = setupRes.headers['set-cookie'] as string;

      // 2. Create Factorio instance
      const createRes = await serverForge.app.inject({
        method: 'POST',
        url: '/api/instances',
        headers: { cookie },
        payload: {
          gameId: 'factorio',
          name: 'Factorio v1.6 Test',
          runtime: 'native',
          memoryGb: 4,
          config: {
            SAVE_NAME: 'main-factory',
            MAX_PLAYERS: 10,
            SERVER_PASSWORD: '',
            RCON_PASSWORD: 'rcon-test-password',
            FACTORIO_EDITION: 'expansion',
            FACTORIO_USERNAME: 'engineer',
            FACTORIO_TOKEN: 'secret-portal-token',
          },
        },
      });
      expect(createRes.statusCode).toBe(201);
      const instance = createRes.json() as { id: string };
      const instRecord = serverForge.orchestrator.getInstance(instance.id)!;
      const serverDir = serverForge.orchestrator.getServerContentDir(instRecord);

      // Prepare fake Linux binary + Space Age data folder so map generator & DLC detection work
      const fakeBin = path.join(serverDir, 'bin', 'x64', 'factorio');
      fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
      fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
      fs.mkdirSync(path.join(serverDir, 'data', 'space-age'), { recursive: true });

      // Write an initial server-settings.json with an unknown custom field + real token
      fs.writeFileSync(
        path.join(serverDir, 'server-settings.json'),
        JSON.stringify(
          {
            name: 'Initial Factory',
            token: 'secret-portal-token',
            custom_preserve_me: { hello: 'world' },
          },
          null,
          2
        )
      );

      // --- #122: Settings read & write ---
      const getSettingsRes = await serverForge.app.inject({
        method: 'GET',
        url: `/api/instances/${instance.id}/factorio/settings`,
        headers: { cookie },
      });
      expect(getSettingsRes.statusCode).toBe(200);
      const settingsPayload = getSettingsRes.json() as {
        settings: { name: string };
        extraFields: Record<string, unknown>;
        rawContent: string;
        mapGenPresets: Array<{ id: string }>;
      };
      expect(settingsPayload.settings.name).toBe('Initial Factory');
      expect(settingsPayload.extraFields.token).toBe('********');
      expect(settingsPayload.rawContent).not.toContain('secret-portal-token');
      expect(settingsPayload.mapGenPresets.some((p) => p.id === 'rail-world')).toBe(true);

      const putSettingsRes = await serverForge.app.inject({
        method: 'PUT',
        url: `/api/instances/${instance.id}/factorio/settings`,
        headers: { cookie },
        payload: {
          settings: {
            name: 'Updated Megabase',
            max_players: 24,
            admins: ['StriderVR', 'Alice'],
            afk_autokick_interval: 30,
            autosave_interval: 15,
          },
        },
      });
      expect(putSettingsRes.statusCode).toBe(200);
      const savedOnDisk = JSON.parse(fs.readFileSync(path.join(serverDir, 'server-settings.json'), 'utf8')) as Record<
        string,
        unknown
      >;
      expect(savedOnDisk.name).toBe('Updated Megabase');
      expect(savedOnDisk.max_players).toBe(24);
      expect(savedOnDisk.admins).toEqual(['StriderVR', 'Alice']);
      expect(savedOnDisk.custom_preserve_me).toEqual({ hello: 'world' });
      expect(savedOnDisk.token).toBe('secret-portal-token');

      // --- #123: Save upload, validation, select, download, and map generator ---
      const badUploadRes = await serverForge.app.inject({
        method: 'POST',
        url: `/api/instances/${instance.id}/factorio/saves/upload?filename=bad.zip`,
        headers: { cookie, 'content-type': 'application/octet-stream' },
        payload: Buffer.from('not a zip file'),
      });
      expect(badUploadRes.statusCode).toBe(400);

      const uploadRes = await serverForge.app.inject({
        method: 'POST',
        url: `/api/instances/${instance.id}/factorio/saves/upload?filename=uploaded-base.zip&setAsActive=true`,
        headers: { cookie, 'content-type': 'application/octet-stream' },
        payload: mockZip,
      });
      expect(uploadRes.statusCode).toBe(200);
      expect(uploadRes.json().saves.activeSave).toBe('uploaded-base.zip');

      const createMapRes = await serverForge.app.inject({
        method: 'POST',
        url: `/api/instances/${instance.id}/factorio/saves/create`,
        headers: { cookie },
        payload: {
          saveName: 'rail-megabase',
          preset: 'rail-world',
          seed: 424242,
          setAsActive: true,
        },
      });
      expect(createMapRes.statusCode).toBe(200);
      expect(capturedCreateCalls.length).toBe(1);
      expect(capturedCreateCalls[0].args).toContain('--map-gen-settings');
      expect(capturedCreateCalls[0].args).toContain('--map-settings');
      expect(createMapRes.json().saves.activeSave).toBe('rail-megabase.zip');

      const selectRes = await serverForge.app.inject({
        method: 'POST',
        url: `/api/instances/${instance.id}/factorio/saves/uploaded-base.zip/select`,
        headers: { cookie },
      });
      expect(selectRes.statusCode).toBe(200);
      expect(selectRes.json().activeSave).toBe('uploaded-base.zip');

      const dlRes = await serverForge.app.inject({
        method: 'GET',
        url: `/api/instances/${instance.id}/factorio/saves/uploaded-base.zip/download`,
        headers: { cookie },
      });
      expect(dlRes.statusCode).toBe(200);
      expect(dlRes.rawPayload.subarray(0, 4)).toEqual(mockZip.subarray(0, 4));

      // --- #121: Mods list, toggle, portal search & authenticated install ---
      const modsListRes = await serverForge.app.inject({
        method: 'GET',
        url: `/api/instances/${instance.id}/factorio/mods`,
        headers: { cookie },
      });
      expect(modsListRes.statusCode).toBe(200);
      expect(modsListRes.json().hasSpaceAgeData).toBe(true);
      expect(modsListRes.json().hasPortalCredentials).toBe(true);

      const disableBaseRes = await serverForge.app.inject({
        method: 'PUT',
        url: `/api/instances/${instance.id}/factorio/mods/toggle`,
        headers: { cookie },
        payload: { name: 'base', enabled: false },
      });
      expect(disableBaseRes.statusCode).toBe(400);

      const toggleSpaceAgeRes = await serverForge.app.inject({
        method: 'PUT',
        url: `/api/instances/${instance.id}/factorio/mods/toggle`,
        headers: { cookie },
        payload: { name: 'space-age', enabled: false },
      });
      expect(toggleSpaceAgeRes.statusCode).toBe(200);
      const toggledMod = (toggleSpaceAgeRes.json().mods as Array<{ name: string; enabled: boolean }>).find(
        (m) => m.name === 'space-age'
      );
      expect(toggledMod?.enabled).toBe(false);

      const searchRes = await serverForge.app.inject({
        method: 'GET',
        url: '/api/factorio/mods/search?q=BottleneckLite',
        headers: { cookie },
      });
      expect(searchRes.statusCode).toBe(200);
      expect(searchRes.json().results[0].name).toBe('BottleneckLite');

      const installRes = await serverForge.app.inject({
        method: 'POST',
        url: `/api/instances/${instance.id}/factorio/mods/install`,
        headers: { cookie },
        payload: { modName: 'BottleneckLite' },
      });
      expect(installRes.statusCode).toBe(200);
      expect(installRes.json().installed.filename).toBe('BottleneckLite_1.3.2.zip');
      expect(fs.existsSync(path.join(serverDir, 'mods', 'BottleneckLite_1.3.2.zip'))).toBe(true);

      const deleteModRes = await serverForge.app.inject({
        method: 'DELETE',
        url: `/api/instances/${instance.id}/factorio/mods/BottleneckLite_1.3.2.zip`,
        headers: { cookie },
      });
      expect(deleteModRes.statusCode).toBe(200);
      expect(fs.existsSync(path.join(serverDir, 'mods', 'BottleneckLite_1.3.2.zip'))).toBe(false);
    } finally {
      await serverForge.close();
    }
  });
});
