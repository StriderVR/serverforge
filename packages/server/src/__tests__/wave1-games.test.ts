import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { type ServerInstance, ServerInstanceSchema } from '@serverforge/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CatalogService } from '../catalog/catalog-service.js';
import { ConfigEngineService, ConfigValidationError } from '../services/config-engine/index.js';
import { installTerrariaVanillaNative, writeTerrariaServerConfigTxt } from '../runtimes/terraria-helper.js';
import {
  prepareWave1DockerFiles,
  prepareWave1NativeLaunch,
  writeDragonwildsConfig,
} from '../runtimes/wave1-games-helper.js';

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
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

function buildStoreZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(entry.content.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localParts.push(localHeader, nameBuf, entry.content);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt32LE(entry.content.length, 20);
    cdHeader.writeUInt32LE(entry.content.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + entry.content.length;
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

function makeInst(
  gameId: string,
  ports: Record<string, number>,
  config: Record<string, string | number | boolean> = {}
): ServerInstance {
  const now = new Date().toISOString();
  return ServerInstanceSchema.parse({
    id: `w1-${gameId}`,
    slug: `w1-${gameId}`,
    name: `Test ${gameId}`,
    gameId,
    runtime: 'native',
    status: 'stopped',
    ports,
    config,
    memoryLimitMb: 4096,
    containerId: null,
    lastError: null,
    lastStartedAt: null,
    discordEnabled: false,
    autoSleepMinutes: null,
    createdAt: now,
    updatedAt: now,
  });
}

describe('Wave 1 native config writers, launch plans, and Docker file sync', () => {
  it('writes configs and builds native launch plans for all Wave 1 SteamCMD games', () => {
    const logs: string[] = [];

    // 1. The Forest
    const tfDir = makeTempDir('sf-w1-tf-');
    const tfPlan = prepareWave1NativeLaunch(
      'the-forest',
      tfDir,
      makeInst(
        'the-forest',
        { game: 27015, query: 27016, steam: 8766 },
        { SERVER_NAME: 'Pine Camp', DIFFICULTY: 'Hard' }
      ),
      (l) => logs.push(l),
      'win32'
    )!;
    expect(tfPlan.exe).toContain('TheForestDedicatedServer.exe');
    expect(tfPlan.args).toContain('-configfilepath');
    const tfCfg = fs.readFileSync(path.join(tfDir, 'Server.cfg'), 'utf8');
    expect(tfCfg).toContain('serverName Pine Camp');
    expect(tfCfg).toContain('difficulty Hard');

    // 2. Sons Of The Forest
    const sotfDir = makeTempDir('sf-w1-sotf-');
    const sotfPlan = prepareWave1NativeLaunch(
      'sons-of-the-forest',
      sotfDir,
      makeInst(
        'sons-of-the-forest',
        { game: 8766, query: 27016, blob: 9700 },
        { SERVER_NAME: 'Island Camp', OWNER_STEAM_IDS: '76561198012345678, invalid' }
      ),
      (l) => logs.push(l),
      'win32'
    )!;
    expect(sotfPlan.exe).toContain('SonsOfTheForestDS.exe');
    const sotfCfg = JSON.parse(fs.readFileSync(path.join(sotfDir, 'userdata', 'dedicatedserver.cfg'), 'utf8'));
    expect(sotfCfg).toMatchObject({ ServerName: 'Island Camp', GamePort: 8766, QueryPort: 27016, BlobSyncPort: 9700 });
    expect(fs.readFileSync(path.join(sotfDir, 'userdata', 'ownerswhitelist.txt'), 'utf8').trim()).toBe(
      '76561198012345678'
    );

    // 3. Enshrouded
    const ensDir = makeTempDir('sf-w1-ens-');
    const ensPlan = prepareWave1NativeLaunch(
      'enshrouded',
      ensDir,
      makeInst('enshrouded', { game: 15636, query: 15637 }, { SERVER_NAME: 'Embervale', MAX_PLAYERS: 8 }),
      (l) => logs.push(l),
      'win32'
    )!;
    expect(ensPlan.exe).toContain('enshrouded_server.exe');
    const ensCfg = JSON.parse(fs.readFileSync(path.join(ensDir, 'enshrouded_server.json'), 'utf8'));
    expect(ensCfg).toMatchObject({ name: 'Embervale', queryPort: 15637, slotCount: 8 });

    // 4. RuneScape: Dragonwilds (flags missing OwnerId)
    const dwDir = makeTempDir('sf-w1-dw-');
    const missingRes = writeDragonwildsConfig(dwDir, makeInst('runescape-dragonwilds', { game: 7777 }, {}), 'win32');
    expect(missingRes.missingOwnerId).toBe(true);
    const dwPlan = prepareWave1NativeLaunch(
      'runescape-dragonwilds',
      dwDir,
      makeInst('runescape-dragonwilds', { game: 7787 }, { OWNER_ID: 'PLAYER-123', WORLD_NAME: 'Gielinor' }),
      (l) => logs.push(l),
      'linux'
    )!;
    expect(dwPlan.exe).toContain('RSDragonwildsServer-Linux-Shipping');
    expect(dwPlan.args).toContain('-port=7787');
    const dwIni = fs.readFileSync(
      path.join(dwDir, 'RSDragonwilds', 'Saved', 'Config', 'LinuxServer', 'DedicatedServer.ini'),
      'utf8'
    );
    expect(dwIni).toContain('OwnerId=PLAYER-123');
    expect(dwIni).toContain('DefaultWorldName=Gielinor');

    // 5. Core Keeper
    const ckDir = makeTempDir('sf-w1-ck-');
    const ckPlan = prepareWave1NativeLaunch(
      'core-keeper',
      ckDir,
      makeInst('core-keeper', { game: 27015, query: 27016 }, { WORLD_NAME: 'Caverns', MAX_PLAYERS: 6 }),
      (l) => logs.push(l),
      'linux'
    )!;
    expect(ckPlan.exe).toContain('CoreKeeperServer');
    const ckCfg = JSON.parse(fs.readFileSync(path.join(ckDir, 'ServerConfig.json'), 'utf8'));
    expect(ckCfg).toMatchObject({ worldName: 'Caverns', maxNumberPlayers: 6 });

    // 6. tModLoader
    const tmlDir = makeTempDir('sf-w1-tml-');
    const tmlPlan = prepareWave1NativeLaunch(
      'tmodloader',
      tmlDir,
      makeInst('tmodloader', { game: 7779 }, { WORLD_NAME: 'CalamityRun', DIFFICULTY: '1' }),
      (l) => logs.push(l),
      'linux'
    )!;
    expect(tmlPlan.exe).toContain('start-tModLoaderServer.sh');
    expect(fs.readFileSync(path.join(tmlDir, 'serverconfig.txt'), 'utf8')).toContain('port=7779');

    // 7. Eco (loopback-only RCON)
    const ecoDir = makeTempDir('sf-w1-eco-');
    const ecoPlan = prepareWave1NativeLaunch(
      'eco',
      ecoDir,
      makeInst(
        'eco',
        { game: 3000, web: 3001, rcon: 3002 },
        { SERVER_NAME: 'Green Earth', RCON_PASSWORD: 'secret', ECO_USER_TOKEN: 'tok-xyz' }
      ),
      (l) => logs.push(l),
      'linux'
    )!;
    expect(ecoPlan.args).toEqual(['-userToken=tok-xyz']);
    const ecoCfg = JSON.parse(fs.readFileSync(path.join(ecoDir, 'Configs', 'Network.eco'), 'utf8'));
    expect(ecoCfg).toMatchObject({
      Description: 'Green Earth',
      GameServerPort: 3000,
      WebServerPort: 3001,
      RconServerPort: 3002,
      RconIPAddress: '127.0.0.1',
    });
  });

  it('installs Vanilla Terraria zip from loopback server and preserves Worlds/ on update', async () => {
    const serverDir = makeTempDir('sf-w1-terraria-');
    const zipBytes = buildStoreZip([
      { name: '1458/Windows/TerrariaServer.exe', content: Buffer.from('MZ-TERRARIA') },
      { name: '1458/Linux/TerrariaServer.bin.x86_64', content: Buffer.from('#!/bin/sh\n') },
    ]);
    const server = http.createServer((req, res) => {
      if (req.url === '/api/download/pc-dedicated-server/terraria-server-1458.zip') {
        res.writeHead(200, { 'content-type': 'application/zip' }).end(zipBytes);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    closeCallbacks.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    fs.mkdirSync(path.join(serverDir, 'Worlds'), { recursive: true });
    fs.writeFileSync(path.join(serverDir, 'Worlds', 'KeepMe.wld'), 'world-data');

    const installed = await installTerrariaVanillaNative(
      makeInst('terraria', { game: 7777 }, { WORLD_NAME: 'KeepMe', TERRARIA_VERSION: '1458' }),
      serverDir,
      { platform: 'win32', apiBaseUrl: baseUrl }
    );
    expect(installed.exe).toContain('TerrariaServer.exe');
    expect(installed.args).toEqual(['-config', path.join(serverDir, 'serverconfig.txt')]);
    expect(fs.readFileSync(path.join(serverDir, 'Worlds', 'KeepMe.wld'), 'utf8')).toBe('world-data');
    expect(fs.readFileSync(path.join(serverDir, 'serverconfig.txt'), 'utf8')).toContain('worldname=KeepMe');
  });

  it('syncs Docker pre-boot files and validates ConfigEngineService bindSystem locks for Wave 1 templates', () => {
    const customDir = makeTempDir('sf-w1-cat-');
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), customDir);
    const engine = new ConfigEngineService(catalog);

    // Docker file prep
    for (const id of ['core-keeper', 'eco', 'terraria', 'tmodloader']) {
      const instDir = makeTempDir(`sf-w1-dk-${id}-`);
      const handled = prepareWave1DockerFiles(
        id,
        instDir,
        makeInst(id, { game: 7777, web: 3001, rcon: 3002 }),
        () => {}
      );
      expect(handled).toBe(true);
    }

    // Enshrouded bindSystem queryPort lock + round-trip
    const ensDir = makeTempDir('sf-w1-ce-ens-');
    const ensInst = makeInst('enshrouded', { game: 15636, query: 15647 });
    expect(() =>
      engine.writeConfig(ensDir, ensInst, 'enshrouded-server', { values: { queryPort: 9999 }, createIfMissing: true })
    ).toThrowError(ConfigValidationError);
    engine.writeConfig(ensDir, ensInst, 'enshrouded-server', {
      values: { name: 'Ember Keep', slotCount: 12 },
      createIfMissing: true,
    });
    const ensRead = engine.readConfig(ensDir, ensInst, 'enshrouded-server');
    expect(ensRead.values.name).toBe('Ember Keep');
    expect(ensRead.values.queryPort).toBe(15647);

    // Eco bindSystem GameServerPort + readOnly RconIPAddress
    const ecoDir = makeTempDir('sf-w1-ce-eco-');
    const ecoInst = makeInst('eco', { game: 3010, web: 3011, rcon: 3012 });
    expect(() =>
      engine.writeConfig(ecoDir, ecoInst, 'network-eco', { values: { GameServerPort: 4000 }, createIfMissing: true })
    ).toThrowError(ConfigValidationError);
    engine.writeConfig(ecoDir, ecoInst, 'network-eco', {
      values: { Description: 'Forest Valley' },
      createIfMissing: true,
    });
    expect(engine.readConfig(ecoDir, ecoInst, 'network-eco').values.GameServerPort).toBe(3010);

    // Terraria properties serverconfig.txt round-trip
    const terDir = makeTempDir('sf-w1-ce-ter-');
    const terInst = makeInst('terraria', { game: 7788 });
    writeTerrariaServerConfigTxt(terDir, terInst);
    engine.writeConfig(terDir, terInst, 'server-config', {
      values: { motd: 'Welcome Terrarians!' },
      createIfMissing: true,
    });
    const terRead = engine.readConfig(terDir, terInst, 'server-config');
    expect(terRead.values.motd).toBe('Welcome Terrarians!');
    expect(terRead.values.port).toBe(7788);
  });
});
