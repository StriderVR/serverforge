import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { ServerInstance } from '@serverforge/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkVintageStoryUpdate,
  installVintageStoryNative,
  readVintageStoryMetadata,
  resolveVintageStoryReleaseSpec,
  syncVintageStoryServerConfig,
  writeVintageStoryMetadata,
} from '../runtimes/vintage-story-helper.js';
import {
  readModInfoFromZipBuffer,
  resolveModDbDownloadUrl,
  sanitizeVintageStoryModFilename,
} from '../services/vintage-story-mods-service.js';

const tempDirs: string[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    const fn = closeCallbacks.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildTestZip(entries: Array<{ name: string; content: Buffer; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? zlib.deflateRawSync(entry.content) : entry.content;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localParts.push(localHeader, nameBuf, payload);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt32LE(payload.length, 20);
    cdHeader.writeUInt32LE(entry.content.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeFakeInstance(overrides: Partial<ServerInstance> = {}): ServerInstance {
  return {
    id: 'vs-1',
    name: 'Test Vintage World',
    gameId: 'vintage-story',
    runtime: 'native',
    status: 'stopped',
    ports: { game: 42420 },
    config: {
      VS_CHANNEL: 'stable',
      VS_VERSION: '',
      SERVER_NAME: 'Test Vintage World',
      SERVER_DESCRIPTION: 'Co-op survival',
      WELCOME_MESSAGE: '',
      MAX_PLAYERS: 12,
      SERVER_PASSWORD: '',
      WHITELIST_MODE: '1',
      ADVERTISE_SERVER: false,
      WORLD_NAME: 'Homestead',
      WORLD_SEED: '12345',
      PLAY_STYLE: 'surviveandbuild',
    },
    memoryLimitMb: 4096,
    discordEnabled: false,
    autoSleepMinutes: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as ServerInstance;
}

async function startLoopbackServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  closeCallbacks.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('Vintage Story helper & ModDB unit tests', () => {
  it('resolves stable, unstable, and pinned Docker image tags and rejects traversal', () => {
    expect(resolveVintageStoryReleaseSpec({ VS_CHANNEL: 'stable', VS_VERSION: '' })).toMatchObject({
      channel: 'stable',
      requestedVersion: null,
      dockerImage: 'devidian/vintagestory:latest',
    });
    expect(resolveVintageStoryReleaseSpec({ VS_CHANNEL: 'unstable', VS_VERSION: '' })).toMatchObject({
      channel: 'unstable',
      requestedVersion: null,
      dockerImage: 'devidian/vintagestory:unstable',
    });
    expect(resolveVintageStoryReleaseSpec({ VS_CHANNEL: 'stable', VS_VERSION: '1.22.7' })).toMatchObject({
      channel: 'stable',
      requestedVersion: '1.22.7',
      dockerImage: 'devidian/vintagestory:1.22.7',
    });
    expect(() => resolveVintageStoryReleaseSpec({ VS_VERSION: '../1.22.7' })).toThrow(/Invalid Vintage Story version/i);
  });

  it('syncs serverconfig.json preserving unknown keys and never writing null WelcomeMessage', () => {
    const dir = makeTempDir('sf-vs-cfg-');
    fs.writeFileSync(
      path.join(dir, 'serverconfig.json'),
      JSON.stringify({
        Roles: [{ Code: 'suplayer', PrivilegeLevel: 0 }],
        CustomKey: 'keep-me',
        ModPaths: ['CustomMods'],
        WorldConfig: { WorldConfiguration: { deathPunishment: 'keep' } },
      }),
      'utf8'
    );

    const cfgPath = syncVintageStoryServerConfig(dir, makeFakeInstance({ ports: { game: 42430 } }), { isDocker: true });
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, any>;

    expect(saved.ServerName).toBe('Test Vintage World');
    expect(saved.WelcomeMessage).toBe('');
    expect(saved.Password).toBeNull();
    expect(saved.Port).toBe(42430);
    expect(saved.MaxClients).toBe(12);
    expect(saved.WhitelistMode).toBe(1);
    expect(saved.AdvertiseServer).toBe(false);
    expect(saved.ModPaths).toEqual(['Mods', 'CustomMods']);
    expect(saved.Roles).toEqual([{ Code: 'suplayer', PrivilegeLevel: 0 }]);
    expect(saved.CustomKey).toBe('keep-me');
    expect(saved.WorldConfig).toMatchObject({
      WorldName: 'Homestead',
      Seed: '12345',
      PlayStyle: 'surviveandbuild',
      SaveFileLocation: '/gamedata/Saves/default.vcdbs',
      WorldConfiguration: { deathPunishment: 'keep' },
    });
  });

  it('resolves ModDB download URLs including root-relative // bug and rejects untrusted hosts', () => {
    expect(resolveModDbDownloadUrl({ mainfile: '/download//carryon_1.7.4.zip', fileid: 98765 })).toBe(
      'https://mods.vintagestory.at/download?fileid=98765'
    );

    expect(
      resolveModDbDownloadUrl({ mainfile: 'https://moddbcdn.vintagestory.at/files/carryon.zip', fileid: 98765 })
    ).toBe('https://moddbcdn.vintagestory.at/files/carryon.zip');

    expect(() => resolveModDbDownloadUrl({ mainfile: 'https://evil.example.com/payload.zip', fileid: null })).toThrow(
      /untrusted host/i
    );

    expect(() => sanitizeVintageStoryModFilename('../bad.zip')).toThrow(/Invalid mod filename/i);
    expect(() => sanitizeVintageStoryModFilename('script.exe')).toThrow(/Unsupported Vintage Story mod file/i);
  });

  it('parses modinfo.json from STORE and DEFLATE zip buffers and ignores corrupt bytes', () => {
    const modJson = Buffer.from(
      JSON.stringify({
        modid: 'carryon',
        name: 'Carry On',
        version: '1.7.4',
        side: 'Universal',
        authors: ['copygirl'],
      }),
      'utf8'
    );
    const storeZip = buildTestZip([{ name: 'modinfo.json', content: modJson, deflate: false }]);
    const deflateZip = buildTestZip([{ name: 'carryon/modinfo.json', content: modJson, deflate: true }]);

    expect(readModInfoFromZipBuffer(storeZip)).toMatchObject({
      modid: 'carryon',
      name: 'Carry On',
      version: '1.7.4',
      side: 'Universal',
    });
    expect(readModInfoFromZipBuffer(deflateZip)).toMatchObject({
      modid: 'carryon',
      name: 'Carry On',
      version: '1.7.4',
    });
    expect(readModInfoFromZipBuffer(Buffer.from('not-a-zip'))).toBeNull();
  });

  it('installs Native Windows zip from loopback CDN, preserves saves/mods on update, and checks .NET', async () => {
    const serverDir = makeTempDir('sf-vs-native-');
    const serverZip = buildTestZip([{ name: 'VintagestoryServer.exe', content: Buffer.from('MZ-FAKE') }]);
    const baseUrl = await startLoopbackServer((req, res) => {
      if (req.url === '/stable.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            '1.22.7': {
              windowsserver: { urls: { cdn: `${baseUrl}/files/vs_server_win-x64_1.22.7.zip` } },
            },
            '1.22.6': {
              windowsserver: { urls: { cdn: `${baseUrl}/files/vs_server_win-x64_1.22.6.zip` } },
            },
          })
        );
        return;
      }
      if (req.url?.startsWith('/files/')) {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.end(serverZip);
        return;
      }
      res.writeHead(404).end();
    });

    await expect(
      installVintageStoryNative(makeFakeInstance(), serverDir, {
        platform: 'win32',
        apiBaseUrl: baseUrl,
        execFileSyncImpl: (() => {
          throw new Error('ENOENT');
        }) as never,
      })
    ).rejects.toThrow(/\.NET Runtime/i);

    fs.mkdirSync(path.join(serverDir, 'Saves'), { recursive: true });
    fs.mkdirSync(path.join(serverDir, 'Mods'), { recursive: true });
    fs.writeFileSync(path.join(serverDir, 'Saves', 'default.vcdbs'), 'world-bytes');
    fs.writeFileSync(path.join(serverDir, 'Mods', 'custom.cs'), '// mod');

    const installed = await installVintageStoryNative(makeFakeInstance(), serverDir, {
      platform: 'win32',
      apiBaseUrl: baseUrl,
      checkDotNet: false,
    });
    expect(installed.installedVersion).toBe('1.22.7');
    expect(fs.existsSync(installed.exePath)).toBe(true);
    expect(installed.args).toEqual(['--dataPath', serverDir]);
    expect(fs.readFileSync(path.join(serverDir, 'Saves', 'default.vcdbs'), 'utf8')).toBe('world-bytes');
    expect(fs.readFileSync(path.join(serverDir, 'Mods', 'custom.cs'), 'utf8')).toBe('// mod');
    expect(readVintageStoryMetadata(serverDir)?.installedVersion).toBe('1.22.7');

    writeVintageStoryMetadata(serverDir, {
      installedVersion: '1.22.6',
      installedAt: new Date().toISOString(),
      channel: 'stable',
      assetName: 'vs_server_win-x64_1.22.6.zip',
    });
    const check = await checkVintageStoryUpdate(makeFakeInstance(), serverDir, { apiBaseUrl: baseUrl });
    expect(check).toMatchObject({
      supported: true,
      kind: 'vintagestory_cdn',
      updateAvailable: true,
      currentVersionId: '1.22.6',
      latestVersionId: '1.22.7',
    });
  });
});
