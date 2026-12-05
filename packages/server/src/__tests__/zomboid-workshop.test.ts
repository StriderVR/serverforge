import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  ZomboidWorkshopService,
  formatZomboidMapFolders,
  formatZomboidModIds,
  parseSteamWorkshopInput,
  parseZomboidDescriptionMetadata,
  scanWorkshopModInfoOnDisk,
} from '../services/zomboid-workshop-service.js';

const tempDirs: string[] = [];
const apps: ServerForgeApp[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Project Zomboid Steam Workshop Mod & Collection Support', () => {
  it('parses Steam Workshop URLs, client links, and bare numeric IDs cleanly', () => {
    expect(parseSteamWorkshopInput('https://steamcommunity.com/sharedfiles/filedetails/?id=3412098765')).toBe(
      '3412098765'
    );
    expect(
      parseSteamWorkshopInput('https://steamcommunity.com/workshop/filedetails/?id=2196102849&searchtext=raven')
    ).toBe('2196102849');
    expect(parseSteamWorkshopInput('steam://url/CommunityFilePage/2875848298')).toBe('2875848298');
    expect(parseSteamWorkshopInput('  2169435993  ')).toBe('2169435993');
    expect(parseSteamWorkshopInput('not-a-workshop-link')).toBeNull();
    expect(parseSteamWorkshopInput('123')).toBeNull();
  });

  it('extracts Mod IDs and Map Folders from BBCode-formatted Steam Workshop descriptions', () => {
    const desc = [
      '[h1]Raven Creek[/h1]',
      'Workshop ID: 2196102849',
      '[b]Mod ID:[/b] RavenCreek',
      '[code]Mod ID: RavenCreek_HardcoreLoot[/code]',
      'Map Folder: RavenCreek;Muldraugh, KY',
    ].join('\n');

    const parsed = parseZomboidDescriptionMetadata(desc);
    expect(parsed.modIds).toEqual(['RavenCreek', 'RavenCreek_HardcoreLoot']);
    expect(parsed.mapFolders).toEqual(['RavenCreek']);
  });

  it('scans Build 42 (42/mod.info, common/mod.info) and Build 41 mod.info plus map.info folders on disk', () => {
    const serverDir = makeTempDir('sf-pz-disk-');
    const b42ModDir = path.join(
      serverDir,
      'steamapps',
      'workshop',
      'content',
      '108600',
      '2875848298',
      'mods',
      'CommonSense'
    );
    fs.mkdirSync(path.join(b42ModDir, '42'), { recursive: true });
    fs.mkdirSync(path.join(b42ModDir, 'common'), { recursive: true });
    fs.writeFileSync(path.join(b42ModDir, 'common', 'mod.info'), 'id=BB_CommonSense\nname=Common Sense Common\n');
    fs.writeFileSync(path.join(b42ModDir, '42', 'mod.info'), 'id=BB_CommonSense\nname=Common Sense B42\n');

    const mapModDir = path.join(
      serverDir,
      'steamapps',
      'workshop',
      'content',
      '108600',
      '2196102849',
      'mods',
      'RavenCreek'
    );
    fs.mkdirSync(path.join(mapModDir, '42', 'media', 'maps', 'RavenCreek'), { recursive: true });
    fs.writeFileSync(path.join(mapModDir, 'mod.info'), 'id=RavenCreek\nname=Raven Creek\n');
    fs.writeFileSync(path.join(mapModDir, '42', 'media', 'maps', 'RavenCreek', 'map.info'), 'title=Raven Creek\n');

    const scanned = scanWorkshopModInfoOnDisk(serverDir, ['2875848298', '2196102849']);
    expect(scanned.get('2875848298')?.subMods).toEqual([
      { id: 'BB_CommonSense', enabled: true, name: 'Common Sense B42', mapFolders: [] },
    ]);
    expect(scanned.get('2196102849')?.subMods).toEqual([
      { id: 'RavenCreek', enabled: true, name: 'Raven Creek', mapFolders: ['RavenCreek'] },
    ]);
    expect(scanned.get('2196102849')?.mapFolders).toEqual(['RavenCreek']);
  });

  it('formats Build 42 backslash-prefixed Mods=, Build 41 bare Mods=, and Map= ordering cleanly', () => {
    expect(formatZomboidModIds(['modoptions', '\\BB_CommonSense', 'modoptions'], 'b42')).toBe(
      '\\modoptions;\\BB_CommonSense'
    );
    expect(formatZomboidModIds(['\\modoptions', 'BB_CommonSense'], 'b41')).toBe('modoptions;BB_CommonSense');
    expect(formatZomboidMapFolders(['RavenCreek', 'Muldraugh, KY', 'BedfordFalls', 'RavenCreek'])).toBe(
      'RavenCreek;BedfordFalls;Muldraugh, KY'
    );
    expect(formatZomboidMapFolders([])).toBe('Muldraugh, KY');
  });

  it('resolves Steam Collections, fetches missing mod.info via SteamCMD, and writes Build 42/41 INI via API', async () => {
    const dataDir = makeTempDir('sf-pz-api-');

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('GetCollectionDetails')) {
        return new Response(
          JSON.stringify({
            response: {
              result: 1,
              collectiondetails: [
                {
                  publishedfileid: '3412098765',
                  result: 1,
                  children: [
                    { publishedfileid: '2169435993', sortorder: 0, filetype: 0 },
                    { publishedfileid: '2196102849', sortorder: 1, filetype: 0 },
                    { publishedfileid: '3391048821', sortorder: 2, filetype: 0 },
                    { publishedfileid: '9999999999', sortorder: 3, filetype: 0 },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('GetPublishedFileDetails')) {
        return new Response(
          JSON.stringify({
            response: {
              result: 1,
              publishedfiledetails: [
                {
                  publishedfileid: '3412098765',
                  result: 1,
                  title: 'Knox Friends Build 42 Pack',
                  consumer_app_id: 108600,
                },
                {
                  publishedfileid: '2169435993',
                  result: 1,
                  title: 'Mod Options',
                  description: 'Workshop ID: 2169435993\nMod ID: modoptions',
                  consumer_app_id: 108600,
                  file_size: 250_000,
                  time_updated: 1730000000,
                },
                {
                  publishedfileid: '2196102849',
                  result: 1,
                  title: 'Raven Creek',
                  description: '[b]Mod ID:[/b] RavenCreek\nMod ID: RavenCreek_Hardcore\nMap Folder: RavenCreek',
                  consumer_app_id: 108600,
                  file_size: 42_000_000,
                  time_updated: 1730000000,
                },
                {
                  publishedfileid: '3391048821',
                  result: 1,
                  title: 'Survivor Radio B42',
                  description: 'No Mod ID listed in description!',
                  consumer_app_id: 108600,
                  file_size: 1_500_000,
                },
                {
                  publishedfileid: '9999999999',
                  result: 1,
                  title: 'Wrong Game Mod',
                  description: 'Mod ID: WrongGame',
                  consumer_app_id: 255710,
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('{}', { status: 404 });
    };

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      fetchImpl: mockFetch,
      zomboidSteamCmdRunner: async (_bin, args, onLog) => {
        // Simulate SteamCMD downloading Workshop item 3391048821 into force_install_dir
        const dirIdx = args.indexOf('+force_install_dir');
        const installDir = dirIdx >= 0 ? args[dirIdx + 1] : '';
        const modDir = path.join(
          installDir,
          'steamapps',
          'workshop',
          'content',
          '108600',
          '3391048821',
          'mods',
          'SurvivorRadio',
          '42'
        );
        fs.mkdirSync(modDir, { recursive: true });
        fs.writeFileSync(path.join(modDir, 'mod.info'), 'id=SurvivorRadioB42\nname=Survivor Radio B42\n');
        onLog('Success. Downloaded item 3391048821');
        return { exitCode: 0 };
      },
    });
    apps.push(sf);

    // Pre-create fake SteamCMD binary so ensureSteamCmd returns immediately without network download
    const steamCmdDir = path.join(sf.config.toolsDir, 'steamcmd');
    fs.mkdirSync(steamCmdDir, { recursive: true });
    const fakeSteamCmd = path.join(steamCmdDir, process.platform === 'win32' ? 'steamcmd.exe' : 'steamcmd.sh');
    fs.writeFileSync(fakeSteamCmd, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // Setup admin session
    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'StrongPassword123!' },
    });
    expect(setupRes.statusCode).toBe(200);
    const cookie = setupRes.cookies.find((c) => c.name === 'sf_token');
    expect(cookie).toBeDefined();
    const headers = { cookie: `sf_token=${cookie!.value}` };

    // 0. Standalone pre-deploy resolve (used by One-Click Deploy before any instance exists)
    const preDeployRes = await sf.app.inject({
      method: 'POST',
      url: '/api/zomboid/workshop/resolve',
      headers,
      payload: { input: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3412098765' },
    });
    expect(preDeployRes.statusCode).toBe(200);
    expect(preDeployRes.json().collectionTitle).toBe('Knox Friends Build 42 Pack');
    expect(preDeployRes.json().items).toHaveLength(3);

    // Create Project Zomboid instance with pre-populated Workshop deploy metadata
    const createRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers,
      payload: {
        gameId: 'project-zomboid',
        name: 'Knox Survival',
        runtime: 'native',
        memoryLimitMb: 8192,
        config: {
          SERVER_NAME: 'knox_survival',
          PUBLIC_NAME: 'Knox Survival',
          MOD_FORMAT: 'b42',
          MAP_FOLDERS: 'RavenCreek',
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const inst = createRes.json();
    expect(inst.config.MOD_FORMAT).toBe('b42');
    expect(inst.config.MAP_FOLDERS).toBe('RavenCreek');

    // 1. Resolve Steam Workshop Collection URL (zero API key)
    const resolveRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/zomboid/mods/resolve`,
      headers,
      payload: { input: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3412098765' },
    });
    expect(resolveRes.statusCode).toBe(200);
    const resolved = resolveRes.json();
    expect(resolved.kind).toBe('collection');
    expect(resolved.collectionTitle).toBe('Knox Friends Build 42 Pack');
    expect(resolved.skippedNonZomboidCount).toBe(1);
    expect(resolved.items).toHaveLength(3);
    expect(resolved.items[0].subMods.map((s: { id: string }) => s.id)).toEqual(['modoptions']);
    expect(resolved.items[1].mapFolders).toEqual(['RavenCreek']);
    expect(resolved.items[2].source).toBe('missing');

    // 2. Fetch missing item via SteamCMD and verify mod.info extraction
    const fetchRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/zomboid/mods/fetch-missing`,
      headers,
      payload: { workshopIds: ['3391048821'] },
    });
    expect(fetchRes.statusCode).toBe(200);
    const fetched = fetchRes.json();
    expect(fetched.unresolvedIds).toEqual([]);
    expect(fetched.resolved['3391048821'].subMods).toEqual([
      { id: 'SurvivorRadioB42', enabled: true, name: 'Survivor Radio B42', mapFolders: [] },
    ]);

    // 3. Save with RavenCreek_Hardcore toggled OFF, Build 42 format, and custom Map=
    const modsToSave = resolved.items.map((item: any) => {
      if (item.workshopId === '2196102849') {
        return {
          ...item,
          subMods: item.subMods.map((s: any) =>
            s.id === 'RavenCreek_Hardcore' ? { ...s, enabled: false } : s
          ),
        };
      }
      if (item.workshopId === '3391048821') {
        return {
          ...item,
          source: 'mod.info',
          subMods: fetched.resolved['3391048821'].subMods,
        };
      }
      return item;
    });

    const putRes = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/zomboid/mods`,
      headers,
      payload: {
        mods: modsToSave,
        modFormat: 'b42',
        mapFolders: ['RavenCreek'],
      },
    });
    expect(putRes.statusCode).toBe(200);
    const saved = putRes.json();
    expect(saved.workshopItemsLine).toBe('2169435993;2196102849;3391048821');
    expect(saved.modsLine).toBe('\\modoptions;\\RavenCreek;\\SurvivorRadioB42');
    expect(saved.mapLine).toBe('RavenCreek;Muldraugh, KY');
    expect(saved.missingModIdCount).toBe(0);

    // Verify the on-disk Zomboid/Server/knox_survival.ini file
    const iniText = fs.readFileSync(saved.iniPath, 'utf8');
    expect(iniText).toContain('WorkshopItems=2169435993;2196102849;3391048821');
    expect(iniText).toContain('Mods=\\modoptions;\\RavenCreek;\\SurvivorRadioB42');
    expect(iniText).toContain('Map=RavenCreek;Muldraugh, KY');

    // 4. Reload via GET and confirm disabled sub-mod toggle persisted
    const getRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${inst.id}/zomboid/mods`,
      headers,
    });
    expect(getRes.statusCode).toBe(200);
    const reloaded = getRes.json();
    const ravenEntry = reloaded.mods.find((m: any) => m.workshopId === '2196102849');
    expect(ravenEntry.subMods).toEqual([
      expect.objectContaining({ id: 'RavenCreek', enabled: true }),
      expect.objectContaining({ id: 'RavenCreek_Hardcore', enabled: false }),
    ]);

    // 5. Switch to Legacy Build 41 format and confirm backslashes are omitted
    const b41Res = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/zomboid/mods`,
      headers,
      payload: {
        mods: reloaded.mods,
        modFormat: 'b41',
        mapFolders: [],
      },
    });
    expect(b41Res.statusCode).toBe(200);
    const b41Saved = b41Res.json();
    expect(b41Saved.modsLine).toBe('modoptions;RavenCreek;SurvivorRadioB42');
    expect(b41Saved.mapLine).toBe('Muldraugh, KY');
    const b41IniText = fs.readFileSync(b41Saved.iniPath, 'utf8');
    expect(b41IniText).toContain('Mods=modoptions;RavenCreek;SurvivorRadioB42');
    expect(b41IniText).toContain('Map=Muldraugh, KY');

    // Also test ZomboidWorkshopService standalone error handling on bad input
    const svc = new ZomboidWorkshopService({ fetchImpl: mockFetch });
    await expect(svc.resolveWorkshopInput('invalid')).rejects.toThrow(/valid Steam Workshop ID/i);
  });
});
