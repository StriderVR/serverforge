import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import archiver from 'archiver';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  checkRimWorldTogetherUpdate,
  hashRimWorldTogetherPassword,
  installRimWorldTogetherNative,
  resolveRimWorldTogetherRelease,
  syncRimWorldTogetherConfigs,
} from '../runtimes/rimworld-together-helper.js';
import {
  parseRimWorldAboutXml,
  RimWorldWorkshopService,
  writeRimWorldModConfig,
} from '../services/rimworld-workshop-service.js';

function makeTempDir(prefix = 'sf-rwt-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function createZipBuffer(entries: Array<{ name: string; content: string }>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const archive = archiver('zip', { zlib: { level: 1 } });
    archive.on('data', (c: Buffer) => chunks.push(c));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const e of entries) {
      archive.append(e.content, { name: e.name });
    }
    void archive.finalize();
  });
}

function buildZipSlipBuffer(): Buffer {
  // Minimal valid STORE ZIP containing a single "../evil.txt" entry
  const nameBuf = Buffer.from('../evil.txt', 'utf8');
  const dataBuf = Buffer.from('bad', 'utf8');
  const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(dataBuf.length, 18);
  local.writeUInt32LE(dataBuf.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);
  dataBuf.copy(local, 30 + nameBuf.length);

  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0, 10);
  cd.writeUInt32LE(dataBuf.length, 20);
  cd.writeUInt32LE(dataBuf.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, cd, eocd]);
}

describe('RimWorld Together helper, Workshop service & HTTP API integration', () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];
  const apps: ServerForgeApp[] = [];

  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
    while (servers.length) {
      await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    }
    while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('resolves 1.7, 1.6, and custom release tags and rejects unsafe tags', () => {
    expect(resolveRimWorldTogetherRelease({ RIMWORLD_VERSION: '1.7' })).toMatchObject({
      channel: '1.7',
      githubTag: 'latest',
      dockerTag: 'latest',
      dockerImage: 'ghcr.io/rimworld-together/rimworld-together:latest',
    });
    expect(resolveRimWorldTogetherRelease({ RIMWORLD_VERSION: '1.6' })).toMatchObject({
      channel: '1.6',
      githubTag: '26.10.15.1',
      dockerTag: '26.10.15.1',
      dockerImage: 'ghcr.io/rimworld-together/rimworld-together:26.10.15.1',
    });
    expect(resolveRimWorldTogetherRelease({ SERVER_RELEASE_TAG: '26.11.21.1_(1)' })).toMatchObject({
      channel: 'custom',
      githubTag: '26.11.21.1_(1)',
      dockerTag: '26.11.21.1_-1-',
      dockerImage: 'ghcr.io/rimworld-together/rimworld-together:26.11.21.1_-1-',
    });
    expect(() => resolveRimWorldTogetherRelease({ SERVER_RELEASE_TAG: '../bad' })).toThrow(
      /Invalid RimWorld Together/i
    );
    expect(() => resolveRimWorldTogetherRelease({ SERVER_RELEASE_TAG: 'tag;rm -rf /' })).toThrow(
      /Invalid RimWorld Together/i
    );
  });

  it('hashes passwords matching RTServer SHA-256 uppercase format and syncs configs cleanly', () => {
    expect(hashRimWorldTogetherPassword('')).toBe('');
    expect(hashRimWorldTogetherPassword('testpass123')).toBe(
      '7E6E0C3079A08C5CC6036789B57E951F65F82383913BA1A49AE992544F1B4B6E'
    );

    const dir = makeTempDir();
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'Configs'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'Configs', 'ServerConfig.json'),
      JSON.stringify({ CustomExtraFlag: 'keep', Verbosity: 2 }, null, 2),
      'utf8'
    );

    syncRimWorldTogetherConfigs(dir, {
      name: 'My Colony',
      ports: { game: 25570 },
      config: { SERVER_NAME: 'My Colony', SERVER_PASSWORD: 'testpass123', MAX_PLAYERS: 12 },
    });

    const serverCfg = JSON.parse(fs.readFileSync(path.join(dir, 'Configs', 'ServerConfig.json'), 'utf8'));
    const pwCfg = JSON.parse(fs.readFileSync(path.join(dir, 'Configs', 'PasswordConfig.json'), 'utf8'));
    expect(serverCfg).toMatchObject({
      CustomExtraFlag: 'keep',
      Verbosity: 2,
      Name: 'My Colony',
      IP: '0.0.0.0',
      Port: 25570,
      MaxPlayers: 12,
      UseUPnP: false,
      EnableServerBrowser: false,
    });
    expect(pwCfg.Password).toBe('7E6E0C3079A08C5CC6036789B57E951F65F82383913BA1A49AE992544F1B4B6E');
  });

  it('parses About.xml and writes ModConfig.json with Settings: null while preserving ModOrder and existing Settings', () => {
    const parsed = parseRimWorldAboutXml(`
      <ModMetaData>
        <name>RimHUD</name>
        <packageId>Jaxe.RimHUD</packageId>
        <supportedVersions><li>1.6</li><li>1.7</li></supportedVersions>
      </ModMetaData>
    `);
    expect(parsed).toEqual({ packageId: 'jaxe.rimhud', name: 'RimHUD', supportedVersions: ['1.6', '1.7'] });

    const dir = makeTempDir();
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'Configs'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'Configs', 'ModConfig.json'),
      JSON.stringify({
        AllowAllMods: false,
        EnforceSettings: true,
        ModOrder: { Hash: 'H1', DataString: 'order-xml' },
        ModConfigs: [
          {
            Type: 0,
            ModName: 'RimHUD',
            ModID: 'jaxe.rimhud',
            Settings: { Hash: 'S1', FileName: 'RimHUD.xml', DataString: '<cfg/>' },
          },
        ],
      }),
      'utf8'
    );

    const outPath = writeRimWorldModConfig(dir, {
      allowAllMods: false,
      enforceSettings: true,
      mods: [
        { packageId: 'ludeon.rimworld', name: 'Core', policy: 'required' },
        { packageId: 'Jaxe.RimHUD', name: 'RimHUD', policy: 'optional' },
      ],
    });
    const written = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    expect(written.ModOrder).toEqual({ Hash: 'H1', DataString: 'order-xml' });
    expect(written.ModConfigs).toEqual([
      { Type: 0, ModName: 'Core', ModID: 'ludeon.rimworld', Settings: null },
      {
        Type: 1,
        ModName: 'RimHUD',
        ModID: 'jaxe.rimhud',
        Settings: { Hash: 'S1', FileName: 'RimHUD.xml', DataString: '<cfg/>' },
      },
    ]);
  });

  it('downloads native binary over loopback HTTP, supports idempotency/forceUpdate, rejects zip-slip, and checks GitHub releases', async () => {
    const validZip = await createZipBuffer([{ name: 'RTServer', content: '#!/bin/sh\necho ok\n' }]);
    const badZip = buildZipSlipBuffer();
    let downloadHits = 0;

    const srv = http.createServer((req, res) => {
      if (req.url?.includes('/releases/download/bad-zip/')) {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.end(badZip);
        return;
      }
      if (req.url?.includes('/releases/')) {
        downloadHits += 1;
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.end(validZip);
        return;
      }
      if (req.url?.includes('/repos/RimWorld-Together/Rimworld-Together/releases')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            { tag_name: '26.11.21.1_(1)', name: 'Release 26.11.21.1 (1)', published_at: '2026-11-22T14:41:20Z' },
            { tag_name: '26.10.15.1', name: 'Release 26.10.15.1', published_at: '2026-10-16T19:11:26Z' },
          ])
        );
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    const dir = makeTempDir();
    tempDirs.push(dir);
    const first = await installRimWorldTogetherNative({ config: { RIMWORLD_VERSION: '1.7' } }, dir, {
      platform: 'linux',
      arch: 'x64',
      downloadBaseUrl: baseUrl,
    });
    expect(first.skipped).toBe(false);
    expect(fs.existsSync(path.join(dir, 'RTServer'))).toBe(true);
    expect(downloadHits).toBe(1);

    const second = await installRimWorldTogetherNative({ config: { RIMWORLD_VERSION: '1.7' } }, dir, {
      platform: 'linux',
      arch: 'x64',
      downloadBaseUrl: baseUrl,
    });
    expect(second.skipped).toBe(true);
    expect(downloadHits).toBe(1);

    const forced = await installRimWorldTogetherNative({ config: { RIMWORLD_VERSION: '1.7' } }, dir, {
      platform: 'linux',
      arch: 'x64',
      downloadBaseUrl: baseUrl,
      forceUpdate: true,
    });
    expect(forced.skipped).toBe(false);
    expect(downloadHits).toBe(2);

    const badDir = makeTempDir();
    tempDirs.push(badDir);
    await expect(
      installRimWorldTogetherNative({ config: { SERVER_RELEASE_TAG: 'bad-zip' } }, badDir, {
        platform: 'linux',
        arch: 'x64',
        downloadBaseUrl: baseUrl,
      })
    ).rejects.toThrow(/unsafe archive path/i);

    const check17 = await checkRimWorldTogetherUpdate({ config: { RIMWORLD_VERSION: '1.7' } }, dir, {
      apiBaseUrl: baseUrl,
    });
    expect(check17.kind).toBe('github_release');
    expect(check17.latestVersionId).toBe('26.11.21.1_(1)');
    expect(check17.availableVersions.map((v) => v.id)).toEqual(['26.11.21.1_(1)']);

    const check16 = await checkRimWorldTogetherUpdate({ config: { RIMWORLD_VERSION: '1.6' } }, dir, {
      apiBaseUrl: baseUrl,
    });
    expect(check16.latestVersionId).toBe('26.10.15.1');
    expect(check16.branch).toBe('1.6');
  });

  it('exercises RimWorld Workshop routes, SteamCMD About.xml fetch, Schema Settings, and updates via real Fastify HTTP', async () => {
    const dataDir = makeTempDir('sf-rwt-app-');
    tempDirs.push(dataDir);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const bodyStr = String(init?.body ?? '');
      if (url.includes('GetCollectionDetails')) {
        if (!bodyStr.includes('999999')) {
          return new Response(
            JSON.stringify({ response: { collectiondetails: [{ publishedfileid: '1508850027', result: 9 }] } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            response: {
              collectiondetails: [
                {
                  publishedfileid: '999999',
                  result: 1,
                  children: [
                    { publishedfileid: '1508850027', sortorder: 0 },
                    { publishedfileid: '111111', sortorder: 1 },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('GetPublishedFileDetails')) {
        return new Response(
          JSON.stringify({
            response: {
              publishedfiledetails: [
                { publishedfileid: '999999', result: 1, title: 'Colony Pack', consumer_app_id: 294100 },
                {
                  publishedfileid: '1508850027',
                  result: 1,
                  title: 'RimHUD',
                  consumer_app_id: 294100,
                  file_size: 420000,
                },
                { publishedfileid: '111111', result: 1, title: 'Wrong Game Mod', consumer_app_id: 108600 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      fetchImpl: mockFetch,
      rimworldSteamCmdRunner: async (_bin, args, onLog) => {
        const dirIdx = args.indexOf('+force_install_dir');
        const targetDir = dirIdx >= 0 ? args[dirIdx + 1] : '';
        const aboutDir = path.join(targetDir, 'steamapps', 'workshop', 'content', '294100', '1508850027', 'About');
        fs.mkdirSync(aboutDir, { recursive: true });
        fs.writeFileSync(
          path.join(aboutDir, 'About.xml'),
          '<ModMetaData><name>RimHUD</name><packageId>Jaxe.RimHUD</packageId><supportedVersions><li>1.7</li></supportedVersions></ModMetaData>',
          'utf8'
        );
        onLog('Success. Downloaded item 1508850027');
        return { exitCode: 0 };
      },
    });
    apps.push(sf);

    // 401 unauthenticated
    const unauth = await sf.app.inject({
      method: 'POST',
      url: '/api/rimworld/workshop/resolve',
      payload: { input: '999999' },
    });
    expect(unauth.statusCode).toBe(401);

    // Register & login
    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'Password123!' },
    });
    expect(setupRes.statusCode).toBe(200);
    const token = (setupRes.json() as { token: string }).token;
    const headers = { authorization: `Bearer ${token}` };

    // Deploy RimWorld Together instance
    const createRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers,
      payload: {
        name: 'Rim Colony',
        gameId: 'rimworld-together',
        config: { RIMWORLD_VERSION: '1.6', SERVER_NAME: 'Rim Colony' },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const inst = createRes.json() as { id: string };

    // 400 validation on empty workshop input
    const badResolve = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/rimworld/mods/resolve`,
      headers,
      payload: { input: '' },
    });
    expect(badResolve.statusCode).toBe(400);

    // Resolve Steam Workshop collection (filters non-294100 item)
    const resolveRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/rimworld/mods/resolve`,
      headers,
      payload: { input: 'https://steamcommunity.com/sharedfiles/filedetails/?id=999999' },
    });
    expect(resolveRes.statusCode).toBe(200);
    const resolvedBody = resolveRes.json();
    expect(resolvedBody.kind).toBe('collection');
    expect(resolvedBody.skippedNonRimWorldCount).toBe(1);
    expect(resolvedBody.items).toHaveLength(1);
    expect(resolvedBody.items[0].source).toBe('missing');

    // Fetch missing packageId via SteamCMD runner
    const fetchRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/rimworld/mods/fetch-missing`,
      headers,
      payload: { workshopIds: ['1508850027'] },
    });
    expect(fetchRes.statusCode).toBe(200);
    expect(fetchRes.json().resolved['1508850027']).toEqual({
      packageId: 'jaxe.rimhud',
      name: 'RimHUD',
      supportedVersions: ['1.7'],
    });

    // Save enforced mod list -> writes Configs/ModConfig.json & persists STEAM_WORKSHOP_URL
    const currentMods = (
      await sf.app.inject({ method: 'GET', url: `/api/instances/${inst.id}/rimworld/mods`, headers })
    ).json();
    expect(currentMods.mods.map((m: { packageId: string }) => m.packageId)).toEqual([
      'brrainz.harmony',
      'ludeon.rimworld',
      'nova.rimworldtogether',
    ]);

    const saveRes = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${inst.id}/rimworld/mods`,
      headers,
      payload: {
        allowAllMods: false,
        enforceSettings: false,
        steamWorkshopUrl: 'https://steamcommunity.com/sharedfiles/filedetails/?id=999999',
        mods: [
          ...currentMods.mods,
          {
            workshopId: '1508850027',
            packageId: 'jaxe.rimhud',
            name: 'RimHUD',
            policy: 'optional',
            source: 'about.xml',
          },
        ],
      },
    });
    expect(saveRes.statusCode).toBe(200);
    expect(saveRes.json().mods).toHaveLength(4);

    // Update check & apply in mock mode (1.6 channel)
    const checkRes = await sf.app.inject({ method: 'GET', url: `/api/instances/${inst.id}/update-check`, headers });
    expect(checkRes.statusCode).toBe(200);
    expect(checkRes.json()).toMatchObject({ supported: true, kind: 'github_release', latestVersionId: '26.10.15.1' });

    const updateRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${inst.id}/update`,
      headers,
      payload: { createBackup: false, targetVersionId: '26.10.15.1' },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json()).toMatchObject({ ok: true, kind: 'github_release', newVersionId: '26.10.15.1' });

    // Standalone RimWorldWorkshopService unit check
    const svc = new RimWorldWorkshopService({ fetchImpl: mockFetch });
    const standalone = await svc.resolveWorkshopInput('1508850027');
    expect(standalone.kind).toBe('item');
    expect(standalone.items[0].workshopId).toBe('1508850027');
  });
});
