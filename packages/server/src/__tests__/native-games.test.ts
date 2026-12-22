import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import archiver from 'archiver';
import { afterEach, describe, expect, it } from 'vitest';
import { SECRET_MASK_SENTINEL, type ServerInstance } from '@serverforge/shared';
import { createServerForgeApp } from '../api/server.js';
import { CatalogService } from '../catalog/catalog-service.js';
import { QueryService } from '../query/query-service.js';
import {
  buildFactorioWin64DownloadUrl,
  cleanWslOutput,
  discoverWindowsFactorioAndSteamPaths,
  enableWindowsWslRuntime,
  ensureServerForgeWslDistro,
  ensureWslMirroredNetworkingConfig,
  findLocalFactorioInstallAsync,
  normalizeFactorioSourceInput,
  parseRegQueryValue,
  parseSteamLibraryFoldersVdf,
  probeFactorioReadiness,
  probeWslStatus,
  resolveUbuntuBaseRootfsUrl,
  SERVERFORGE_WSL_DISTRO,
  syncFactorioHeadlessModList,
  toWslPath,
  validateFactorioSource,
  writeFactorioConfigFiles,
  type WslExecFn,
} from '../runtimes/factorio-helper.js';
import { NativeProcessRuntimeAdapter } from '../runtimes/native-runtime.js';
import {
  buildArkAsaNativeLaunchPlan,
  buildPalworldNativeLaunchPlan,
  buildProjectZomboidNativeLaunchPlan,
  buildRustNativeLaunchPlan,
  buildSatisfactoryNativeLaunchPlan,
  buildSteamCmdDownloadUrl,
  buildValheimNativeLaunchPlan,
  buildVRisingNativeLaunchPlan,
  buildWindroseNativeLaunchPlan,
  ensureSteamCmd,
  parseSteamAppManifestProgress,
  readSteamCmdProgressSnapshot,
  writePalworldSettingsIni,
  writeProjectZomboidServerIni,
  writeRustServerCfg,
  writeVRisingSettingsJson,
  writeWindroseServerDescription,
} from '../runtimes/steamcmd-helper.js';
import {
  pickInternalUdpPort,
  resolveWslUdpTargetHost,
  rewritePortBytesInPayload,
  WslUdpBridge,
} from '../runtimes/wsl-udp-bridge.js';

async function createZipBuffer(files: Record<string, string>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const [name, content] of Object.entries(files)) {
      archive.append(content, { name });
    }
    void archive.finalize();
  });
}

async function createTarArchiveBuffer(dirToPack: string, ext: '.tar.gz' | '.tar.xz'): Promise<Buffer> {
  const outTar = path.join(os.tmpdir(), `sf-archive-${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`);
  const flag = ext === '.tar.xz' ? '-cJf' : '-czf';
  await new Promise<void>((resolve, reject) => {
    execFile('tar', [flag, outTar, '-C', path.dirname(dirToPack), path.basename(dirToPack)], (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  const buf = fs.readFileSync(outTar);
  fs.rmSync(outTar, { force: true });
  return buf;
}

function makeInstance(overrides: Partial<ServerInstance> = {}): ServerInstance {
  const now = new Date().toISOString();
  return {
    id: 'inst-native-1',
    slug: 'test-native-server',
    name: 'Test Native Server',
    gameId: 'satisfactory',
    runtime: 'native',
    status: 'stopped',
    ports: { game: 7777 },
    config: {},
    memoryLimitMb: 8192,
    autoStart: false,
    autoRestartOnCrash: true,
    discordEnabled: true,
    containerId: null,
    externalDir: null,
    launchScript: null,
    lastError: null,
    lastCrash: null,
    createdAt: now,
    updatedAt: now,
    lastStartedAt: null,
    ...overrides,
  };
}

describe('Native SteamCMD & Factorio Auto-Provisioning (Issues #38, #39, #40, #41)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('auto-downloads and caches portable Valve SteamCMD when missing (Issues #38, #40, #41)', async () => {
    expect(buildSteamCmdDownloadUrl('win32')).toBe('https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip');
    expect(buildSteamCmdDownloadUrl('linux')).toBe(
      'https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz'
    );

    const toolsDir = makeTempDir('sf-steamcmd-tools-');
    const isWin = process.platform === 'win32';
    const archiveBuf = isWin
      ? await createZipBuffer({ 'steamcmd.exe': 'fake-steamcmd-binary' })
      : await (async () => {
          const stage = makeTempDir('sf-steamcmd-stage-');
          fs.writeFileSync(path.join(stage, 'steamcmd.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
          // Pack files directly at archive root
          const outTar = path.join(os.tmpdir(), `sf-sc-${Date.now()}-${Math.random().toString(16).slice(2)}.tar.gz`);
          await new Promise<void>((resolve, reject) => {
            execFile('tar', ['-czf', outTar, '-C', stage, 'steamcmd.sh'], (err) => (err ? reject(err) : resolve()));
          });
          const buf = fs.readFileSync(outTar);
          fs.rmSync(outTar, { force: true });
          return buf;
        })();

    let fetchCount = 0;
    let requestedUrl = '';
    const mockFetch = (async (url: string | URL) => {
      fetchCount++;
      requestedUrl = String(url);
      return new Response(new Uint8Array(archiveBuf), {
        status: 200,
        headers: { 'content-length': String(archiveBuf.length) },
      });
    }) as unknown as typeof fetch;

    const logs: string[] = [];
    const binPath = await ensureSteamCmd(toolsDir, (l) => logs.push(l), {
      fetchImpl: mockFetch,
      platform: process.platform,
    });

    expect(fs.existsSync(binPath)).toBe(true);
    if (fetchCount > 0) {
      expect(requestedUrl).toContain('steamcdn-a.akamaihd.net/client/installer/steamcmd');
      expect(binPath).toContain(path.join('steamcmd', isWin ? 'steamcmd.exe' : 'steamcmd.sh'));
      expect(logs.some((l) => l.includes('Auto-downloading official portable Valve SteamCMD'))).toBe(true);

      // Second invocation reuses the cached portable binary without fetching again
      const cachedBin = await ensureSteamCmd(toolsDir, (l) => logs.push(l), {
        fetchImpl: mockFetch,
        platform: process.platform,
      });
      expect(cachedBin).toBe(binPath);
      expect(fetchCount).toBe(1);
    }
  }, 30_000);

  it('builds direct Satisfactory Windows Shipping-Cmd launch plan instead of exiting wrapper stub (Issue #38)', () => {
    const serverDir = makeTempDir('sf-sat-');
    const directExe = path.join(serverDir, 'Engine', 'Binaries', 'Win64', 'FactoryServer-Win64-Shipping-Cmd.exe');
    fs.mkdirSync(path.dirname(directExe), { recursive: true });
    fs.writeFileSync(directExe, 'exe');
    fs.writeFileSync(path.join(serverDir, 'FactoryServer.exe'), 'stub');

    const inst = makeInstance({
      gameId: 'satisfactory',
      ports: { game: 7780 },
    });

    const plan = buildSatisfactoryNativeLaunchPlan(serverDir, inst, 'win32');
    expect(plan).not.toBeNull();
    expect(plan!.exe).toBe(directExe);
    expect(plan!.args).toEqual([
      'FactoryGame',
      '-Port=7780',
      '-ReliablePort=8888',
      '-multihome=0.0.0.0',
      '-log',
      '-unattended',
    ]);

    const customInst = makeInstance({
      gameId: 'satisfactory',
      ports: { game: 27777, reliable: 25577 },
    });
    const customPlan = buildSatisfactoryNativeLaunchPlan(serverDir, customInst, 'win32');
    expect(customPlan).not.toBeNull();
    expect(customPlan!.args).toEqual([
      'FactoryGame',
      '-Port=27777',
      '-ReliablePort=25577',
      '-multihome=0.0.0.0',
      '-log',
      '-unattended',
    ]);
  });

  it('writes PalWorldSettings.ini preserving custom gameplay rates and launches PalServer-Win64-Shipping-Cmd.exe (Issue #40)', () => {
    const serverDir = makeTempDir('sf-pal-');
    fs.writeFileSync(
      path.join(serverDir, 'DefaultPalWorldSettings.ini'),
      '; Default config\n[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(Difficulty=None,ExpRate=2.500000,ServerPlayerMaxNum=32,ServerName="Default Palworld Server",ServerDescription="",AdminPassword="",ServerPassword="",PublicPort=8211,RCONEnabled=False,RCONPort=25575,RESTAPIEnabled=False,RESTAPIPort=8212)\n',
      'utf8'
    );
    const directExe = path.join(serverDir, 'Pal', 'Binaries', 'Win64', 'PalServer-Win64-Shipping-Cmd.exe');
    fs.mkdirSync(path.dirname(directExe), { recursive: true });
    fs.writeFileSync(directExe, 'exe');

    const inst = makeInstance({
      gameId: 'palworld',
      name: 'Friends Palworld',
      ports: { game: 8215, query: 27016, rest: 8216, rcon: 25576 },
      config: {
        SERVER_NAME: 'Friends Palworld',
        SERVER_DESCRIPTION: 'Cozy server',
        MAX_PLAYERS: 12,
        SERVER_PASSWORD: 'join-secret',
        ADMIN_PASSWORD: 'admin-secret',
      },
    });

    const iniPath = writePalworldSettingsIni(serverDir, inst, 'win32');
    expect(fs.existsSync(iniPath)).toBe(true);
    const ini = fs.readFileSync(iniPath, 'utf8');
    expect(ini).toContain('ExpRate=2.500000');
    expect(ini).toContain('ServerName="Friends Palworld"');
    expect(ini).toContain('ServerDescription="Cozy server"');
    expect(ini).toContain('ServerPlayerMaxNum=12');
    expect(ini).toContain('ServerPassword="join-secret"');
    expect(ini).toContain('AdminPassword="admin-secret"');
    expect(ini).toContain('PublicPort=8215');
    expect(ini).toContain('RCONEnabled=True');
    expect(ini).toContain('RCONPort=25576');
    expect(ini).toContain('RESTAPIEnabled=True');
    expect(ini).toContain('RESTAPIPort=8216');

    const plan = buildPalworldNativeLaunchPlan(serverDir, inst, 'win32');
    expect(plan).not.toBeNull();
    expect(plan!.exe).toBe(directExe);
    expect(plan!.args).toContain('-port=8215');
    expect(plan!.args).toContain('-queryport=27016');
    expect(plan!.args).toContain('-players=12');
  });

  it('builds clean Ark: ASA native launch arguments and omits blank password/mods flags (Issue #41)', () => {
    const serverDir = makeTempDir('sf-ark-');
    const exePath = path.join(serverDir, 'ShooterGame', 'Binaries', 'Win64', 'ArkAscendedServer.exe');
    fs.mkdirSync(path.dirname(exePath), { recursive: true });
    fs.writeFileSync(exePath, 'exe');

    const blankInst = makeInstance({
      gameId: 'ark-survival-ascended',
      ports: { game: 7777, peer: 7778, rcon: 27020 },
      config: {
        MAP: 'TheIsland_WP',
        SESSION_NAME: 'ServerForge ASA',
        MAX_PLAYERS: 10,
        MOD_IDS: '',
        SERVER_PASSWORD: '',
        RCON_PASSWORD: 'adminpass',
      },
    });

    const planBlank = buildArkAsaNativeLaunchPlan(serverDir, blankInst)!;
    expect(planBlank.exe).toBe(exePath);
    expect(planBlank.args[0]).toBe(
      'TheIsland_WP?listen?SessionName=ServerForge ASA?Port=7777?RCONEnabled=True?RCONPort=27020?ServerAdminPassword=adminpass'
    );
    expect(planBlank.args[0]).not.toContain('ServerPassword=');
    expect(planBlank.args.some((a) => a.startsWith('-mods='))).toBe(false);
    expect(planBlank.args).toContain('-WinLiveMaxPlayers=10');
    expect(planBlank.args).toContain('-server');
    expect(planBlank.args).toContain('-log');

    const moddedInst = makeInstance({
      ...blankInst,
      config: {
        ...blankInst.config,
        MOD_IDS: '928793,935408',
        SERVER_PASSWORD: 'dinopassword',
      },
    });
    const planModded = buildArkAsaNativeLaunchPlan(serverDir, moddedInst)!;
    expect(planModded.args[0]).toContain('?ServerPassword=dinopassword');
    expect(planModded.args).toContain('-mods=928793,935408');
  });

  it('parses Steam libraryfolders.vdf, converts WSL paths, and writes isolated Factorio config & settings (Issue #39)', () => {
    const vdf = `"libraryfolders"
{
  "0"
  {
    "path"		"C:\\\\Program Files (x86)\\\\Steam"
  }
  "1"
  {
    "path"		"D:\\\\SteamLibrary"
  }
}`;
    expect(parseSteamLibraryFoldersVdf(vdf)).toEqual(['C:\\Program Files (x86)\\Steam', 'D:\\SteamLibrary']);
    expect(toWslPath('C:\\ServerForge\\data\\instances\\abc\\server')).toBe(
      '/mnt/c/ServerForge/data/instances/abc/server'
    );
    expect(buildFactorioWin64DownloadUrl('engineer', 'secret-tok')).toBe(
      'https://www.factorio.com/get-download/stable/alpha/win64-manual?username=engineer&token=secret-tok'
    );

    const serverDir = makeTempDir('sf-fac-cfg-');
    const inst = makeInstance({
      gameId: 'factorio',
      name: 'Factory Friends',
      ports: { game: 34197, rcon: 27015 },
      config: {
        SAVE_NAME: 'my-factory',
        MAX_PLAYERS: 12,
        SERVER_PASSWORD: 'iron',
        RCON_PASSWORD: 'rcon-secret',
      },
    });
    const { configIniPath, serverSettingsPath, saveFilePath } = writeFactorioConfigFiles(serverDir, inst);
    expect(fs.readFileSync(configIniPath, 'utf8')).toContain(`write-data=${serverDir}`);
    const settings = JSON.parse(fs.readFileSync(serverSettingsPath, 'utf8')) as Record<string, unknown>;
    expect(settings.max_players).toBe(12);
    expect(settings.game_password).toBe('iron');
    expect(saveFilePath).toBe(path.join(serverDir, 'saves', 'my-factory.zip'));
  });

  it('auto-detects local Steam Factorio on Windows and supports Factorio.com Windows ZIP & WSL2 fallback (Issue #39)', async () => {
    const toolsDir = makeTempDir('sf-fac-tools-');

    // Case 1: Auto-detected local Steam Factorio installation on Windows
    const steamFactorioDir = makeTempDir('sf-fac-steam-');
    const steamExe = path.join(steamFactorioDir, 'bin', 'x64', 'factorio.exe');
    fs.mkdirSync(path.dirname(steamExe), { recursive: true });
    fs.writeFileSync(steamExe, 'fake-exe');

    const serverDirLocal = makeTempDir('sf-fac-srv-local-');
    const adapter = new NativeProcessRuntimeAdapter(toolsDir, new QueryService());
    const inst = makeInstance({
      gameId: 'factorio',
      name: 'Factorio Server',
      ports: { game: 34197, rcon: 27015 },
      config: {
        SAVE_NAME: 'serverforge-factory',
        MAX_PLAYERS: 8,
        SERVER_PASSWORD: '',
        RCON_PASSWORD: 'rcon-password',
      },
    });

    const localLogs: string[] = [];
    const localPlan = await adapter.prepareFactorioServer(inst, serverDirLocal, (l) => localLogs.push(l), undefined, {
      platform: 'win32',
      searchDirs: [steamFactorioDir],
      steamVdfPaths: [],
      wslAvailableOverride: false,
      skipCreateSaveExec: true,
    });
    expect(localPlan.exe).toBe(steamExe);
    expect(localPlan.args).toContain('--start-server-load-latest');
    expect(localPlan.args).toContain('--config');
    expect(localPlan.args).toContain('--server-settings');
    expect(localLogs.some((l) => l.includes('Auto-detected local Factorio installation'))).toBe(true);

    // Case 2: Windows Factorio.com Username + Token auto-downloads Windows 64-bit ZIP
    const zipBuf = await createZipBuffer({
      'Factorio_2.0/bin/x64/factorio.exe': 'fake-win64-exe',
      'Factorio_2.0/data/base/info.json': '{}',
    });
    let winDownloadUrl = '';
    const mockFetchWin = (async (url: string | URL) => {
      winDownloadUrl = String(url);
      return new Response(new Uint8Array(zipBuf), {
        status: 200,
        headers: { 'content-length': String(zipBuf.length) },
      });
    }) as unknown as typeof fetch;

    const serverDirZip = makeTempDir('sf-fac-srv-zip-');
    const zipAdapter = new NativeProcessRuntimeAdapter(
      toolsDir,
      new QueryService(),
      undefined,
      () => ({}),
      mockFetchWin
    );
    const zipPlan = await zipAdapter.prepareFactorioServer(
      makeInstance({
        ...inst,
        config: {
          ...inst.config,
          FACTORIO_USERNAME: 'engineer',
          FACTORIO_TOKEN: 'tok123',
        },
      }),
      serverDirZip,
      () => {},
      undefined,
      {
        platform: 'win32',
        searchDirs: [],
        steamVdfPaths: [],
        wslAvailableOverride: false,
        skipCreateSaveExec: true,
      }
    );
    expect(winDownloadUrl).toContain('win64-manual?username=engineer&token=tok123');
    expect(zipPlan.exe).toBe(path.join(serverDirZip, 'bin', 'x64', 'factorio.exe'));

    // Case 3: Windows WSL2 fallback with already-present Linux headless binary runs via wsl.exe
    const serverDirWsl = makeTempDir('sf-fac-srv-wsl-');
    const wslLinuxBin = path.join(serverDirWsl, 'bin', 'x64', 'factorio');
    fs.mkdirSync(path.dirname(wslLinuxBin), { recursive: true });
    fs.writeFileSync(wslLinuxBin, '#!/bin/sh\n', { mode: 0o755 });

    const wslPlan = await adapter.prepareFactorioServer(inst, serverDirWsl, () => {}, undefined, {
      platform: 'win32',
      searchDirs: [],
      steamVdfPaths: [],
      wslAvailableOverride: true,
      skipCreateSaveExec: true,
    });
    expect(wslPlan.exe).toBe('wsl.exe');
    expect(wslPlan.args[0]).toBe('-e');
    expect(wslPlan.args[1]).toContain('/bin/x64/factorio');
    expect(wslPlan.args).toContain('--start-server-load-latest');

    // Case 4: Windows with no local Factorio, no credentials, and no WSL2 produces clear actionable error
    const serverDirEmpty = makeTempDir('sf-fac-srv-empty-');
    await expect(
      adapter.prepareFactorioServer(inst, serverDirEmpty, () => {}, undefined, {
        platform: 'win32',
        searchDirs: [],
        steamVdfPaths: [],
        wslAvailableOverride: false,
        skipCreateSaveExec: true,
      })
    ).rejects.toThrow(/Install Factorio via Steam|FACTORIO_SOURCE|WSL2/i);
  }, 30_000);

  it('auto-downloads official free Factorio Linux Headless tarball on Linux (Issue #39)', async () => {
    if (process.platform === 'win32') return;
    const toolsDir = makeTempDir('sf-fac-lin-tools-');
    const serverDir = makeTempDir('sf-fac-lin-srv-');
    const stageDir = makeTempDir('sf-fac-lin-stage-');
    const facRoot = path.join(stageDir, 'factorio');
    fs.mkdirSync(path.join(facRoot, 'bin', 'x64'), { recursive: true });
    fs.writeFileSync(path.join(facRoot, 'bin', 'x64', 'factorio'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const tarXzBuf = await createTarArchiveBuffer(facRoot, '.tar.xz');

    let requestedUrl = '';
    const mockFetch = (async (url: string | URL) => {
      requestedUrl = String(url);
      return new Response(new Uint8Array(tarXzBuf), {
        status: 200,
        headers: { 'content-length': String(tarXzBuf.length) },
      });
    }) as unknown as typeof fetch;

    const adapter = new NativeProcessRuntimeAdapter(toolsDir, new QueryService(), undefined, () => ({}), mockFetch);
    const plan = await adapter.prepareFactorioServer(
      makeInstance({
        gameId: 'factorio',
        ports: { game: 34197, rcon: 27015 },
        config: { SAVE_NAME: 'linux-world', RCON_PASSWORD: 'pass' },
      }),
      serverDir,
      () => {},
      undefined,
      { platform: 'linux', skipCreateSaveExec: true }
    );

    expect(requestedUrl).toBe('https://factorio.com/get-download/stable/headless/linux64');
    expect(plan.exe).toBe(path.join(serverDir, 'bin', 'x64', 'factorio'));
    expect(fs.existsSync(plan.exe)).toBe(true);
  }, 30_000);

  it('normalizes legacy factorio.yaml on disk to expose FACTORIO_SOURCE, FACTORIO_USERNAME, FACTORIO_TOKEN, and FACTORIO_EDITION (Issues #39, #181)', () => {
    const builtInDir = makeTempDir('sf-cat-fac-builtin-');
    const customDir = makeTempDir('sf-cat-fac-custom-');
    const fullYaml = fs.readFileSync(path.resolve(process.cwd(), '../../catalog/games/factorio.yaml'), 'utf8');
    const legacyYaml = fullYaml.slice(0, fullYaml.indexOf('  - key: FACTORIO_SOURCE'));
    fs.writeFileSync(path.join(builtInDir, 'factorio.yaml'), legacyYaml, 'utf8');

    const catalog = new CatalogService(builtInDir, customDir);
    const tpl = catalog.getTemplate('factorio')!;
    const keys = tpl.configFields.map((f) => f.key);
    expect(keys).toContain('FACTORIO_SOURCE');
    expect(keys).toContain('FACTORIO_USERNAME');
    expect(keys).toContain('FACTORIO_TOKEN');
    expect(keys).toContain('FACTORIO_EDITION');
    const editionField = tpl.configFields.find((f) => f.key === 'FACTORIO_EDITION')!;
    expect(editionField.type).toBe('select');
    expect(editionField.options).toEqual(['alpha', 'expansion']);
    expect(editionField.default).toBe('alpha');
  });

  it('parses reg.exe output and discovers custom Steam library & GOG Factorio installs via Windows Registry (Issue #181)', async () => {
    const regOutSteam = `
HKEY_CURRENT_USER\\Software\\Valve\\Steam
    SteamPath    REG_SZ    d:/games/steam
`;
    expect(parseRegQueryValue(regOutSteam, 'SteamPath')).toBe('d:\\games\\steam');

    const regOutGog = `
HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\GOG.com\\Games\\1456265645
    path    REG_EXPAND_SZ    F:\\GOG Games\\Factorio
`;
    expect(parseRegQueryValue(regOutGog, 'path')).toBe('F:\\GOG Games\\Factorio');
    expect(parseRegQueryValue('ERROR: The system was unable to find the specified registry key.', 'path')).toBeNull();

    // Custom Steam install discovered from Registry -> libraryfolders.vdf -> external library -> Factorio
    const customSteamRoot = makeTempDir('sf-reg-steam-root-');
    const externalLibraryRoot = makeTempDir('sf-reg-steam-lib-');
    fs.mkdirSync(path.join(customSteamRoot, 'steamapps'), { recursive: true });
    fs.writeFileSync(
      path.join(customSteamRoot, 'steamapps', 'libraryfolders.vdf'),
      `"libraryfolders"\n{\n  "0"\n  {\n    "path"\t\t"${externalLibraryRoot.replace(/\\/g, '\\\\')}"\n  }\n}\n`,
      'utf8'
    );
    const externalFactorioExe = path.join(
      externalLibraryRoot,
      'steamapps',
      'common',
      'Factorio',
      'bin',
      'x64',
      'factorio.exe'
    );
    fs.mkdirSync(path.dirname(externalFactorioExe), { recursive: true });
    fs.writeFileSync(externalFactorioExe, 'fake-steam-exe');

    const mockRegSteam = async (key: string, valueName: string): Promise<string | null> => {
      if (key === 'HKCU\\Software\\Valve\\Steam' && valueName === 'SteamPath') {
        return customSteamRoot;
      }
      return null;
    };

    const discovery = await discoverWindowsFactorioAndSteamPaths({ regQuery: mockRegSteam });
    expect(discovery.steamRoots).toEqual([customSteamRoot]);

    const detectedSteam = await findLocalFactorioInstallAsync('', 'win32', {
      regQuery: mockRegSteam,
      skipDefaultWindowsScan: true,
    });
    expect(detectedSteam).not.toBeNull();
    expect(detectedSteam!.exePath).toBe(externalFactorioExe);
    expect(detectedSteam!.origin).toBe('steam');

    // GOG Galaxy install discovered via Registry
    const gogRoot = makeTempDir('sf-reg-gog-');
    const gogExe = path.join(gogRoot, 'bin', 'x64', 'factorio.exe');
    fs.mkdirSync(path.dirname(gogExe), { recursive: true });
    fs.writeFileSync(gogExe, 'fake-gog-exe');

    const mockRegGog = async (key: string, valueName: string): Promise<string | null> => {
      if (key === 'HKLM\\SOFTWARE\\WOW6432Node\\GOG.com\\Games\\1456265645' && valueName === 'path') {
        return gogRoot;
      }
      return null;
    };

    const detectedGog = await findLocalFactorioInstallAsync('', 'win32', {
      regQuery: mockRegGog,
      skipDefaultWindowsScan: true,
    });
    expect(detectedGog).not.toBeNull();
    expect(detectedGog!.exePath).toBe(gogExe);
    expect(detectedGog!.origin).toBe('gog');
  });

  it('supports Space Age (expansion) Windows ZIP downloads and quoted/direct FACTORIO_SOURCE validation (Issue #181)', async () => {
    expect(buildFactorioWin64DownloadUrl('engineer', 'tok', 'alpha')).toBe(
      'https://www.factorio.com/get-download/stable/alpha/win64-manual?username=engineer&token=tok'
    );
    expect(buildFactorioWin64DownloadUrl('engineer', 'tok', 'expansion')).toBe(
      'https://www.factorio.com/get-download/stable/expansion/win64-manual?username=engineer&token=tok'
    );
    expect(normalizeFactorioSourceInput('  "D:\\Games\\Factorio"  ')).toBe('D:\\Games\\Factorio');

    // Validate folder, nested wrapper folder, quoted direct factorio.exe, archive, URL, and invalid paths
    const directRoot = makeTempDir('sf-fac-src-direct-');
    const directExe = path.join(directRoot, 'bin', 'x64', 'factorio.exe');
    fs.mkdirSync(path.dirname(directExe), { recursive: true });
    fs.writeFileSync(directExe, 'fake-exe');

    const nestedWrapper = makeTempDir('sf-fac-src-nested-');
    const nestedExe = path.join(nestedWrapper, 'Factorio_2.0.28', 'bin', 'x64', 'factorio.exe');
    fs.mkdirSync(path.dirname(nestedExe), { recursive: true });
    fs.writeFileSync(nestedExe, 'fake-exe');

    const emptyFolder = makeTempDir('sf-fac-src-empty-');
    const fakeZip = path.join(emptyFolder, 'Factorio_2.0.zip');
    fs.writeFileSync(fakeZip, 'PK');

    expect(validateFactorioSource(directRoot, 'win32')).toMatchObject({
      valid: true,
      kind: 'directory',
      resolvedPath: directExe,
    });
    expect(validateFactorioSource(nestedWrapper, 'win32')).toMatchObject({
      valid: true,
      kind: 'directory',
      resolvedPath: nestedExe,
    });
    expect(validateFactorioSource(`"${directExe}"`, 'win32')).toMatchObject({
      valid: true,
      kind: 'executable',
      resolvedPath: directExe,
    });
    expect(validateFactorioSource(fakeZip, 'win32')).toMatchObject({
      valid: true,
      kind: 'archive',
      resolvedPath: fakeZip,
    });
    expect(validateFactorioSource('https://example.com/factorio.zip', 'win32')).toMatchObject({
      valid: true,
      kind: 'url',
    });
    expect(validateFactorioSource(emptyFolder, 'win32').valid).toBe(false);
    expect(validateFactorioSource(path.join(emptyFolder, 'missing.zip'), 'win32').valid).toBe(false);

    // prepareFactorioServer accepts a quoted direct factorio.exe path
    const toolsDir = makeTempDir('sf-fac-ed-tools-');
    const serverDirDirect = makeTempDir('sf-fac-ed-direct-');
    const directAdapter = new NativeProcessRuntimeAdapter(toolsDir, new QueryService());
    const directPlan = await directAdapter.prepareFactorioServer(
      makeInstance({
        gameId: 'factorio',
        ports: { game: 34197, rcon: 27015 },
        config: {
          SAVE_NAME: 'factory',
          RCON_PASSWORD: 'rcon',
          FACTORIO_SOURCE: `"${directExe}"`,
        },
      }),
      serverDirDirect,
      () => {},
      undefined,
      {
        platform: 'win32',
        skipRegistry: true,
        skipDefaultWindowsScan: true,
        wslAvailableOverride: false,
        skipCreateSaveExec: true,
      }
    );
    expect(directPlan.exe).toBe(directExe);

    // prepareFactorioServer uses Space Age (expansion) URL when FACTORIO_EDITION === 'expansion'
    const zipBuf = await createZipBuffer({
      'Factorio_2.0/bin/x64/factorio.exe': 'fake-space-age-exe',
    });
    let downloadedUrl = '';
    const mockFetch = (async (url: string | URL) => {
      downloadedUrl = String(url);
      return new Response(new Uint8Array(zipBuf), {
        status: 200,
        headers: { 'content-length': String(zipBuf.length) },
      });
    }) as unknown as typeof fetch;

    const serverDirExp = makeTempDir('sf-fac-ed-exp-');
    const expAdapter = new NativeProcessRuntimeAdapter(toolsDir, new QueryService(), undefined, () => ({}), mockFetch);
    await expAdapter.prepareFactorioServer(
      makeInstance({
        gameId: 'factorio',
        ports: { game: 34197, rcon: 27015 },
        config: {
          SAVE_NAME: 'space-age',
          RCON_PASSWORD: 'rcon',
          FACTORIO_USERNAME: 'astronaut',
          FACTORIO_TOKEN: 'space-tok',
          FACTORIO_EDITION: 'expansion',
        },
      }),
      serverDirExp,
      () => {},
      undefined,
      {
        platform: 'win32',
        skipRegistry: true,
        skipDefaultWindowsScan: true,
        wslAvailableOverride: false,
        skipCreateSaveExec: true,
      }
    );
    expect(downloadedUrl).toBe(
      'https://www.factorio.com/get-download/stable/expansion/win64-manual?username=astronaut&token=space-tok'
    );
  }, 30_000);

  it('probes Factorio readiness accurately across all platforms and setup states (Issue #181)', async () => {
    const emptyDir = makeTempDir('sf-probe-empty-');
    const winNone = await probeFactorioReadiness({
      serverDir: emptyDir,
      platform: 'win32',
      wslAvailableOverride: false,
      dockerAvailable: false,
      findOptions: { skipRegistry: true, skipDefaultWindowsScan: true },
    });
    expect(winNone.ready).toBe(false);
    expect(winNone.source).toBe('none');

    const winWsl = await probeFactorioReadiness({
      serverDir: emptyDir,
      platform: 'win32',
      wslAvailableOverride: true,
      findOptions: { skipRegistry: true, skipDefaultWindowsScan: true },
    });
    expect(winWsl.ready).toBe(true);
    expect(winWsl.source).toBe('wsl');
    expect(winWsl.wslAvailable).toBe(true);

    const winCreds = await probeFactorioReadiness({
      serverDir: emptyDir,
      platform: 'win32',
      username: 'engineer',
      token: 'secret-token',
      edition: 'expansion',
      wslAvailableOverride: false,
      findOptions: { skipRegistry: true, skipDefaultWindowsScan: true },
    });
    expect(winCreds.ready).toBe(true);
    expect(winCreds.source).toBe('credentials');
    expect(winCreds.summary).toContain('Space Age');

    const linuxAuto = await probeFactorioReadiness({
      serverDir: emptyDir,
      platform: 'linux',
      findOptions: { skipRegistry: true, skipDefaultWindowsScan: true },
    });
    expect(linuxAuto.ready).toBe(true);
    expect(linuxAuto.source).toBe('linux_headless');
  });

  it('serves POST /api/games/factorio/readiness with secret mask resolution and host lockdown enforcement (Issue #181)', async () => {
    const tmpDataDir = makeTempDir('sf-fac-api-data-');
    const externalFactorioDir = makeTempDir('sf-fac-api-ext-');
    const extExe = path.join(externalFactorioDir, 'bin', 'x64', 'factorio.exe');
    fs.mkdirSync(path.dirname(extExe), { recursive: true });
    fs.writeFileSync(extExe, 'fake-exe');

    const sf = await createServerForgeApp({
      dataDir: tmpDataDir,
      runtimeMode: 'mock',
      discordToken: '',
      platformOverride: 'win32',
      factorioProbeOptions: {
        wslAvailableOverride: false,
        findOptions: { skipRegistry: true, skipDefaultWindowsScan: true },
      },
    });
    try {
      const setupRes = await sf.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { username: 'admin', password: 'strong-password-123' },
      });
      expect(setupRes.statusCode).toBe(200);
      const { token } = setupRes.json() as { token: string };
      const headers = { authorization: `Bearer ${token}` };

      // 1. Unconfigured Windows host returns ready: false
      const noneRes = await sf.app.inject({
        method: 'POST',
        url: '/api/games/factorio/readiness',
        headers,
        payload: {},
      });
      expect(noneRes.statusCode).toBe(200);
      expect(noneRes.json()).toMatchObject({ ready: false, source: 'none', wslAvailable: false });

      // 2. Valid sourceOverride returns ready: true with resolved executable
      const overrideRes = await sf.app.inject({
        method: 'POST',
        url: '/api/games/factorio/readiness',
        headers,
        payload: { sourceOverride: externalFactorioDir },
      });
      expect(overrideRes.statusCode).toBe(200);
      expect(overrideRes.json()).toMatchObject({
        ready: true,
        source: 'override',
        detectedPath: extExe,
        sourceValidation: { valid: true, kind: 'directory' },
      });

      // 3. Instance with stored secret FACTORIO_TOKEN resolves SECRET_MASK_SENTINEL without leaking token
      const createRes = await sf.app.inject({
        method: 'POST',
        url: '/api/instances',
        headers,
        payload: {
          name: 'Factorio Space Age',
          gameId: 'factorio',
          runtime: 'native',
          startImmediately: false,
          config: {
            SAVE_NAME: 'space-factory',
            MAX_PLAYERS: 8,
            FACTORIO_USERNAME: 'engineer',
            FACTORIO_TOKEN: 'super-secret-factorio-token',
            FACTORIO_EDITION: 'expansion',
          },
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json() as { id: string; config: Record<string, unknown> };
      expect(created.config.FACTORIO_TOKEN).toBe(SECRET_MASK_SENTINEL);

      const instRes = await sf.app.inject({
        method: 'POST',
        url: '/api/games/factorio/readiness',
        headers,
        payload: { instanceId: created.id, token: SECRET_MASK_SENTINEL },
      });
      expect(instRes.statusCode).toBe(200);
      expect(instRes.body).not.toContain('super-secret-factorio-token');
      expect(instRes.json()).toMatchObject({
        ready: true,
        source: 'credentials',
      });
      expect((instRes.json() as { summary: string }).summary).toContain('Space Age');

      // 4. Host lockdown blocks probing arbitrary local paths outside dataDir
      const lockRes = await sf.app.inject({
        method: 'POST',
        url: '/api/security/lockdown',
        headers,
        payload: { currentPassword: 'strong-password-123', lockHostFsBrowsing: true },
      });
      expect(lockRes.statusCode).toBe(200);

      const lockedProbe = await sf.app.inject({
        method: 'POST',
        url: '/api/games/factorio/readiness',
        headers,
        payload: { sourceOverride: externalFactorioDir },
      });
      expect(lockedProbe.statusCode).toBe(200);
      expect(lockedProbe.json()).toMatchObject({
        ready: false,
        source: 'none',
        sourceValidation: { valid: false },
      });
      expect((lockedProbe.json() as { sourceValidation: { message: string } }).sourceValidation.message).toMatch(
        /lockdown/i
      );
    } finally {
      await sf.close();
    }
  });

  it('detects WSL2 states, configures mirrored .wslconfig, auto-imports ServerForge-Linux, and syncs headless mod-list (Issue #181)', async () => {
    expect(cleanWslOutput('\uFEFFD\u0000e\u0000f\u0000a\u0000u\u0000l\u0000t\u0000')).toBe('Default');

    // 1. probeWslStatus detects engine_ready_no_distro when WSL2 is enabled with 0 distros
    // (including Windows 11's normal hint mentioning "wsl --install <Distro>", which must NOT trip WSL_DISABLED_RE)
    const execNoDistro: WslExecFn = async (_cmd, args) => {
      if (args.includes('-e'))
        return { exitCode: 1, stdout: '', stderr: 'Windows Subsystem for Linux has no installed distributions.' };
      if (args.includes('--status')) {
        return {
          exitCode: 0,
          stdout:
            "Default Version: 2\nWindows Subsystem for Linux has no installed distributions.\nDistributions can be installed by running 'wsl --install <Distro>'.",
          stderr: '',
        };
      }
      if (args.includes('--version'))
        return { exitCode: 0, stdout: 'WSL version: 2.4.10.0\nKernel version: 5.15.167.4-1', stderr: '' };
      return { exitCode: 1, stdout: '', stderr: '' };
    };
    const noDistroStatus = await probeWslStatus({ platform: 'win32', execWsl: execNoDistro });
    expect(noDistroStatus.state).toBe('engine_ready_no_distro');

    // Also works on inbox Windows 11 WSL where `wsl --version` exits non-zero but `wsl --status` confirms Default Version: 2
    const execInboxWsl2NoDistro: WslExecFn = async (_cmd, args) => {
      if (args.includes('--status')) {
        return {
          exitCode: 0,
          stdout:
            "Default Version: 2\nWindows Subsystem for Linux has no installed distributions.\nDistributions can be installed by visiting the Microsoft Store or running 'wsl.exe --install <Distro>'.",
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: 'Invalid command line option: --version' };
    };
    expect((await probeWslStatus({ platform: 'win32', execWsl: execInboxWsl2NoDistro })).state).toBe(
      'engine_ready_no_distro'
    );

    // 1b. Default Version: 1 without a WSL2 kernel still requires enabling WSL2
    const execWsl1Only: WslExecFn = async (_cmd, args) => {
      if (args.includes('--status')) {
        return {
          exitCode: 0,
          stdout: 'Default Version: 1\nWindows Subsystem for Linux has no installed distributions.',
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    };
    expect((await probeWslStatus({ platform: 'win32', execWsl: execWsl1Only })).state).toBe('needs_enable');

    // 1c. When default distro fails (e.g. Docker Desktop set docker-desktop-data as default),
    // probeWslStatus checks wsl --list --quiet, skips docker-desktop*, and finds working Ubuntu
    const execDockerDefault: WslExecFn = async (_cmd, args) => {
      if (args[0] === '--list' && args[1] === '--quiet') {
        return { exitCode: 0, stdout: 'docker-desktop-data\ndocker-desktop\nUbuntu\n', stderr: '' };
      }
      if (args[0] === '-d' && args[1] === 'Ubuntu' && args[2] === '-e' && args[3] === 'true') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    };
    const dockerFallbackStatus = await probeWslStatus({ platform: 'win32', execWsl: execDockerDefault });
    expect(dockerFallbackStatus.state).toBe('ready');
    expect(dockerFallbackStatus.distro).toBe('Ubuntu');

    // Readiness treats engine_ready_no_distro as ready: true so Start auto-downloads everything
    const readinessAuto = await probeFactorioReadiness({
      platform: 'win32',
      execWsl: execNoDistro,
      findOptions: { skipRegistry: true, skipDefaultWindowsScan: true },
    });
    expect(readinessAuto.ready).toBe(true);
    expect(readinessAuto.source).toBe('wsl');
    expect(readinessAuto.wslState).toBe('engine_ready_no_distro');

    // 2. probeWslStatus detects needs_enable when Virtual Machine Platform is disabled
    const execDisabled: WslExecFn = async (_cmd, args) => {
      if (args.includes('--status')) {
        return {
          exitCode: 1,
          stdout: 'Please enable the Virtual Machine Platform Windows feature (0x80370102).',
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: 'not enabled' };
    };
    expect((await probeWslStatus({ platform: 'win32', execWsl: execDisabled })).state).toBe('needs_enable');

    // 3. ensureWslMirroredNetworkingConfig preserves existing settings and never overwrites explicit networkingMode
    const cfgDir = makeTempDir('sf-wslcfg-');
    const cfgPath = path.join(cfgDir, '.wslconfig');
    expect(ensureWslMirroredNetworkingConfig(cfgPath).updated).toBe(true);
    expect(fs.readFileSync(cfgPath, 'utf8')).toBe('[wsl2]\nnetworkingMode=mirrored\n');
    expect(ensureWslMirroredNetworkingConfig(cfgPath).updated).toBe(false);

    fs.writeFileSync(cfgPath, '[wsl2]\nmemory=8GB\n', 'utf8');
    expect(ensureWslMirroredNetworkingConfig(cfgPath).updated).toBe(true);
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain('networkingMode=mirrored');
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain('memory=8GB');

    fs.writeFileSync(cfgPath, '[wsl2]\nnetworkingMode=nat\n', 'utf8');
    expect(ensureWslMirroredNetworkingConfig(cfgPath).updated).toBe(false);
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain('networkingMode=nat');

    // 4. resolveUbuntuBaseRootfsUrl picks newest 24.04.x release from SHA256SUMS
    const mockShaFetch = (async () =>
      new Response(
        'aaa  ubuntu-base-24.04.3-base-amd64.tar.gz\nbbb  ubuntu-base-24.04.5-base-amd64.tar.gz\nccc  ubuntu-base-24.04.5-base-arm64.tar.gz\n',
        { status: 200 }
      )) as unknown as typeof fetch;
    expect(await resolveUbuntuBaseRootfsUrl(mockShaFetch)).toContain('ubuntu-base-24.04.5-base-amd64.tar.gz');

    // 5. ensureServerForgeWslDistro silently imports ServerForge-Linux & installs CA certs
    const toolsDir = makeTempDir('sf-wsl-tools-');
    let imported = false;
    const wslCalls: string[][] = [];
    const mockExecImport: WslExecFn = async (_cmd, args) => {
      wslCalls.push(args);
      if (args[0] === '-d' && args[1] === SERVERFORGE_WSL_DISTRO && args[2] === '-e' && args[3] === 'true') {
        return imported ? { exitCode: 0, stdout: '', stderr: '' } : { exitCode: 1, stdout: '', stderr: 'no distro' };
      }
      if (args[0] === '--import' && args[1] === SERVERFORGE_WSL_DISTRO) {
        imported = true;
        return { exitCode: 0, stdout: 'Import in progress, this may take a few minutes.', stderr: '' };
      }
      if (args[0] === '-d' && args[1] === SERVERFORGE_WSL_DISTRO) {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args.includes('--status')) return { exitCode: 0, stdout: 'Default Version: 2', stderr: '' };
      if (args.includes('--version'))
        return { exitCode: 0, stdout: 'WSL version: 2.4.10.0\nKernel version: 5.15.167.4-1', stderr: '' };
      return { exitCode: 1, stdout: '', stderr: 'no distro' };
    };

    const downloadedUrls: string[] = [];
    const logs: string[] = [];
    const distro = await ensureServerForgeWslDistro(toolsDir, (l) => logs.push(l), {
      execWsl: mockExecImport,
      fetchImpl: mockShaFetch,
      wslConfigPath: path.join(cfgDir, 'new.wslconfig'),
      downloadFile: async (url, dest) => {
        downloadedUrls.push(url);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, 'fake-data');
      },
    });
    expect(distro).toBe(SERVERFORGE_WSL_DISTRO);
    expect(downloadedUrls.some((u) => u.includes('ubuntu-base-24.04.5-base-amd64.tar.gz'))).toBe(true);
    expect(downloadedUrls.some((u) => u.includes('cacert.pem'))).toBe(true);
    expect(wslCalls.some((c) => c[0] === '--import' && c[1] === SERVERFORGE_WSL_DISTRO && c.includes('2'))).toBe(true);

    // 6. syncFactorioHeadlessModList toggles Space Age DLC mods while preserving custom user mods
    const facDir = makeTempDir('sf-fac-mods-');
    fs.mkdirSync(path.join(facDir, 'data', 'space-age'), { recursive: true });
    fs.mkdirSync(path.join(facDir, 'mods'), { recursive: true });
    fs.writeFileSync(
      path.join(facDir, 'mods', 'mod-list.json'),
      JSON.stringify({
        mods: [
          { name: 'base', enabled: true },
          { name: 'my-custom-mod', enabled: true },
        ],
      }),
      'utf8'
    );
    syncFactorioHeadlessModList(facDir, 'alpha');
    const alphaMods = (
      JSON.parse(fs.readFileSync(path.join(facDir, 'mods', 'mod-list.json'), 'utf8')) as {
        mods: Array<{ name: string; enabled: boolean }>;
      }
    ).mods;
    expect(alphaMods.find((m) => m.name === 'space-age')?.enabled).toBe(false);
    expect(alphaMods.find((m) => m.name === 'my-custom-mod')?.enabled).toBe(true);

    syncFactorioHeadlessModList(facDir, 'expansion');
    const expMods = (
      JSON.parse(fs.readFileSync(path.join(facDir, 'mods', 'mod-list.json'), 'utf8')) as {
        mods: Array<{ name: string; enabled: boolean }>;
      }
    ).mods;
    expect(expMods.find((m) => m.name === 'space-age')?.enabled).toBe(true);
    expect(expMods.find((m) => m.name === 'quality')?.enabled).toBe(true);
    expect(expMods.find((m) => m.name === 'my-custom-mod')?.enabled).toBe(true);
  });

  it('supports 1-click WSL2 runtime enablement via enableWindowsWslRuntime and POST /api/games/factorio/install-runtime (Issue #181)', async () => {
    const tmpDir = makeTempDir('sf-wsl-enable-');
    const wslCfg = path.join(tmpDir, '.wslconfig');

    // Case 1: Reboot required (exit 3010) — PowerShell runs hidden with zero console window flashes
    const psCalls: string[][] = [];
    const execNeedsReboot: WslExecFn = async (cmd, args) => {
      if (cmd === 'powershell.exe') {
        psCalls.push(args);
        return { exitCode: 3010, stdout: 'Changes will not be effective until the system is rebooted.', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'not enabled' };
    };
    const rebootRes = await enableWindowsWslRuntime({
      platform: 'win32',
      isAdmin: true,
      tmpDir,
      execWsl: execNeedsReboot,
      wslConfigPath: wslCfg,
    });
    expect(rebootRes.ok).toBe(true);
    expect(rebootRes.needsReboot).toBe(true);
    expect(rebootRes.wslState).toBe('needs_reboot');
    expect(rebootRes.method).toBe('direct');
    expect(psCalls[0]).toContain('-WindowStyle');
    expect(psCalls[0]).toContain('Hidden');
    expect(fs.readFileSync(wslCfg, 'utf8')).toContain('networkingMode=mirrored');

    // Case 2: API endpoint enables immediately without reboot when WSL engine becomes active
    let enabled = false;
    const uacPsCalls: string[][] = [];
    const execBecomesReady: WslExecFn = async (cmd, args) => {
      if (cmd === 'powershell.exe') {
        uacPsCalls.push(args);
        enabled = true;
        return { exitCode: 0, stdout: 'Windows Subsystem for Linux installed.', stderr: '' };
      }
      if (enabled && args.includes('--status')) return { exitCode: 0, stdout: 'Default Version: 2', stderr: '' };
      if (enabled && args.includes('--version'))
        return { exitCode: 0, stdout: 'WSL version: 2.4.10.0\nKernel version: 5.15.167.4-1', stderr: '' };
      return { exitCode: 1, stdout: '', stderr: 'not enabled' };
    };

    const apiDataDir = makeTempDir('sf-wsl-api-');
    const sf = await createServerForgeApp({
      dataDir: apiDataDir,
      runtimeMode: 'mock',
      discordToken: '',
      platformOverride: 'win32',
      elevatedAdminOverride: false,
      factorioProbeOptions: {
        execWsl: execBecomesReady,
        findOptions: { skipRegistry: true, skipDefaultWindowsScan: true },
      },
    });
    try {
      const setupRes = await sf.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { username: 'admin', password: 'strong-password-123' },
      });
      const { token } = setupRes.json() as { token: string };
      const headers = { authorization: `Bearer ${token}` };

      const installRes = await sf.app.inject({
        method: 'POST',
        url: '/api/games/factorio/install-runtime',
        headers,
        payload: {},
      });
      expect(installRes.statusCode).toBe(200);
      expect(installRes.json()).toMatchObject({
        ok: true,
        needsReboot: false,
        method: 'uac',
        wslState: 'engine_ready_no_distro',
      });
      expect(uacPsCalls[0]).toContain('-WindowStyle');
      expect(uacPsCalls[0]).toContain('Hidden');
      const encodedIdx = uacPsCalls[0].indexOf('-EncodedCommand');
      expect(encodedIdx).toBeGreaterThan(-1);
      const decodedLauncher = Buffer.from(uacPsCalls[0][encodedIdx + 1], 'base64').toString('utf16le');
      expect(decodedLauncher).toContain('-WindowStyle Hidden');
    } finally {
      await sf.close();
    }

    // Case 3: When DISM returns 3010 (needs reboot), /readiness remembers wslState='needs_reboot'
    // and POST /api/maintenance/reboot with extraInstanceIds queues Factorio to auto-boot after restart
    const rebootReasons: string[] = [];
    const rebootDataDir = makeTempDir('sf-wsl-reboot-api-');
    const sfReboot = await createServerForgeApp({
      dataDir: rebootDataDir,
      runtimeMode: 'mock',
      discordToken: '',
      platformOverride: 'win32',
      elevatedAdminOverride: false,
      osRebootExecutor: async (reason) => {
        rebootReasons.push(reason);
      },
      factorioProbeOptions: {
        execWsl: execNeedsReboot,
        findOptions: { skipRegistry: true, skipDefaultWindowsScan: true },
      },
    });
    sfReboot.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    try {
      const setupRes = await sfReboot.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { username: 'admin', password: 'strong-password-123' },
      });
      const { token } = setupRes.json() as { token: string };
      const headers = { authorization: `Bearer ${token}` };

      const createRes = await sfReboot.app.inject({
        method: 'POST',
        url: '/api/instances',
        headers,
        payload: {
          name: 'Factorio Auto Resume',
          gameId: 'factorio',
          runtime: 'native',
          startImmediately: false,
          config: { SAVE_NAME: 'auto-factory', MAX_PLAYERS: 8 },
        },
      });
      expect(createRes.statusCode).toBe(201);
      const { id: factorioId } = createRes.json() as { id: string };

      const installRes = await sfReboot.app.inject({
        method: 'POST',
        url: '/api/games/factorio/install-runtime',
        headers,
        payload: {},
      });
      expect(installRes.statusCode).toBe(200);
      expect(installRes.json()).toMatchObject({ ok: true, needsReboot: true, wslState: 'needs_reboot' });

      const afterInstallReadiness = await sfReboot.app.inject({
        method: 'POST',
        url: '/api/games/factorio/readiness',
        headers,
        payload: { instanceId: factorioId },
      });
      expect(afterInstallReadiness.statusCode).toBe(200);
      expect(afterInstallReadiness.json()).toMatchObject({
        ready: false,
        wslState: 'needs_reboot',
        canAutoEnableSilently: false,
      });

      const triggerRes = await sfReboot.app.inject({
        method: 'POST',
        url: '/api/maintenance/reboot',
        headers,
        payload: {
          resumeRunningServers: true,
          reason: 'Activating WSL2 for Factorio',
          extraInstanceIds: [factorioId],
        },
      });
      expect(triggerRes.statusCode).toBe(200);
      expect(triggerRes.json()).toMatchObject({ ok: true, rebooting: true, rememberedServers: 1 });
      expect(rebootReasons).toContain('Activating WSL2 for Factorio');

      const resumed = await sfReboot.updater.resumeServersOnStartup();
      expect(resumed.resumedIds).toContain(factorioId);
    } finally {
      await sfReboot.close();
    }
  });

  it('bridges Windows host UDP packets to WSL2 with per-peer isolation, mirrored/NAT detection, and LAN broadcast port rewriting (Issue #181)', async () => {
    // 1. Target host resolution: mirrored mode uses 127.0.0.1, NAT mode uses WSL private IP
    const hostIps = new Set(['192.168.1.96']);
    const mirroredRes = await resolveWslUdpTargetHost('ServerForge-Linux', {
      hostIps,
      execWsl: async () => ({ exitCode: 0, stdout: '192.168.1.96 fe80::1', stderr: '' }),
    });
    expect(mirroredRes).toEqual({ targetHost: '127.0.0.1', mode: 'mirrored' });

    const natRes = await resolveWslUdpTargetHost('ServerForge-Linux', {
      hostIps,
      execWsl: async () => ({ exitCode: 0, stdout: '172.24.160.12', stderr: '' }),
    });
    expect(natRes).toEqual({ targetHost: '172.24.160.12', mode: 'nat' });

    // 2. Internal port selection never collides with publicPort
    const picked = await pickInternalUdpPort(34197);
    expect(picked).toBeGreaterThan(1024);
    expect(picked).not.toBe(34197);

    // 3. LAN broadcast port rewriter replaces LE or BE internalPort with publicPort and returns null on non-matching buffers
    const lePacket = Buffer.from([0x10, 0x00, 0x00, 0x00, 0x00, 0x00]);
    lePacket.writeUInt16LE(44197, 2);
    const rewrittenLe = rewritePortBytesInPayload(lePacket, 44197, 34197);
    expect(rewrittenLe).not.toBeNull();
    expect(rewrittenLe!.readUInt16LE(2)).toBe(34197);
    // Re-running on already-rewritten packet returns null (prevents self-relay loop)
    expect(rewritePortBytesInPayload(rewrittenLe!, 44197, 34197)).toBeNull();

    // 4. Real end-to-end bidirectional UDP relay with 2 concurrent peers
    const backend = dgram.createSocket('udp4');
    const seenBackendPeerPorts = new Set<number>();
    await new Promise<void>((resolve) => {
      backend.on('message', (msg, rinfo) => {
        seenBackendPeerPorts.add(rinfo.port);
        backend.send(Buffer.from(`echo:${msg.toString('utf8')}`), rinfo.port, rinfo.address);
      });
      backend.bind(0, '127.0.0.1', () => resolve());
    });
    const backendPort = backend.address().port;

    const bridge = new WslUdpBridge({
      publicPort: 0,
      internalPort: backendPort,
      targetHost: '127.0.0.1',
      mode: 'mirrored',
      bindHost: '127.0.0.1',
    });

    const clientA = dgram.createSocket('udp4');
    const clientB = dgram.createSocket('udp4');
    try {
      const started = await bridge.start();
      expect(started.publicPort).toBeGreaterThan(0);

      const sendAndRecv = (sock: dgram.Socket, text: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('UDP relay timeout')), 3000);
          sock.once('message', (reply) => {
            clearTimeout(timer);
            resolve(reply.toString('utf8'));
          });
          sock.send(Buffer.from(text), started.publicPort, '127.0.0.1');
        });

      const [replyA, replyB] = await Promise.all([
        sendAndRecv(clientA, 'hello-player-1'),
        sendAndRecv(clientB, 'hello-player-2'),
      ]);
      expect(replyA).toBe('echo:hello-player-1');
      expect(replyB).toBe('echo:hello-player-2');
      // Each multiplayer client gets its own isolated ephemeral peer port on the backend
      expect(seenBackendPeerPorts.size).toBe(2);
    } finally {
      bridge.close();
      clientA.close();
      clientB.close();
      backend.close();
    }
  });

  it('writes Rust server.cfg and builds Source RCON native launch plan (Refs #166)', () => {
    const serverDir = makeTempDir('sf-rust-');
    const exe = path.join(serverDir, 'RustDedicated.exe');
    fs.writeFileSync(exe, 'exe');

    const inst = makeInstance({
      gameId: 'rust',
      name: 'Crew Rust',
      ports: { game: 28015, query: 28017, rcon: 28016 },
      config: {
        SERVER_NAME: 'Crew Rust',
        SERVER_DESCRIPTION: 'Weekend Wipe',
        SERVER_IDENTITY: 'crew_wipe',
        WORLD_SIZE: 4000,
        WORLD_SEED: 4242,
        MAX_PLAYERS: 30,
        RCON_PASSWORD: 'rcon-secret-value',
      },
    });

    const cfgPath = writeRustServerCfg(serverDir, inst);
    expect(cfgPath).toContain(path.join('server', 'crew_wipe', 'cfg', 'server.cfg'));
    const cfgContent = fs.readFileSync(cfgPath, 'utf8');
    expect(cfgContent).toContain('server.hostname "Crew Rust"');
    expect(cfgContent).toContain('server.maxplayers 30');

    const plan = buildRustNativeLaunchPlan(serverDir, inst, 'win32');
    expect(plan).not.toBeNull();
    expect(plan!.exe).toBe(exe);
    expect(plan!.args).toContain('+rcon.ip');
    expect(plan!.args).toContain('127.0.0.1');
    expect(plan!.args).toContain('+rcon.web');
    expect(plan!.args).toContain('0');
    expect(plan!.args).toContain('+server.worldsize');
    expect(plan!.args).toContain('4000');

    const linuxExe = path.join(serverDir, 'RustDedicated');
    fs.writeFileSync(linuxExe, '#!/bin/sh\n');
    const linuxPlan = buildRustNativeLaunchPlan(serverDir, inst, 'linux');
    expect(linuxPlan).not.toBeNull();
    expect(linuxPlan!.exe).toBe(linuxExe);
    expect(linuxPlan!.extraEnv?.SteamAppId).toBe('252490');
    expect(linuxPlan!.extraEnv?.LD_LIBRARY_PATH).toContain(path.join('RustDedicated_Data', 'Plugins', 'x86_64'));
  });

  it('defers first boot, auto-heals broken Windrose ServerDescription.json, and merges ServerDescription_Persistent (Closes #211)', () => {
    const serverDir = makeTempDir('sf-windrose-');
    const shippingExe = path.join(serverDir, 'R5', 'Binaries', 'Win64', 'WindroseServer-Win64-Shipping.exe');
    fs.mkdirSync(path.dirname(shippingExe), { recursive: true });
    fs.writeFileSync(shippingExe, 'exe');
    fs.writeFileSync(path.join(serverDir, 'WindroseServer.exe'), 'stub');

    const inviteInst = makeInstance({
      gameId: 'windrose',
      name: 'Pirate Crew',
      ports: { game: 7777 },
      config: {
        SERVER_NAME: 'Pirate Crew',
        CONNECTION_MODE: 'invite',
        INVITE_CODE: '',
        MAX_PLAYERS: 5,
        SERVER_PASSWORD: 'ahoy',
      },
    });

    // 1. First boot (no ServerDescription.json yet): defer so Windrose generates Version/DeploymentId/PersistentServerId
    const firstBoot = writeWindroseServerDescription(serverDir, inviteInst);
    expect(firstBoot.action).toBe('deferred');
    expect(fs.existsSync(firstBoot.path)).toBe(false);

    // 2. Broken pre-v1.10.3 flat JSON missing Version: auto-heal by deleting so Windrose regenerates cleanly
    fs.writeFileSync(firstBoot.path, JSON.stringify({ ServerName: 'Old Broken', MaxPlayerCount: 5 }), 'utf8');
    const healed = writeWindroseServerDescription(serverDir, inviteInst);
    expect(healed.action).toBe('healed');
    expect(fs.existsSync(healed.path)).toBe(false);

    // 3. Valid Version: 1 + ServerDescription_Persistent: merge settings while preserving server-generated IDs
    fs.writeFileSync(
      firstBoot.path,
      JSON.stringify({
        Version: 1,
        DeploymentId: '0.10.0.9-abc',
        ServerDescription_Persistent: {
          PersistentServerId: 'persist-123',
          WorldIslandId: 'island_abc123',
          InviteCode: 'auto9999',
        },
      }),
      'utf8'
    );

    const synced = writeWindroseServerDescription(serverDir, inviteInst);
    expect(synced.action).toBe('synced');
    const parsed = JSON.parse(fs.readFileSync(synced.path, 'utf8')) as {
      Version: number;
      DeploymentId: string;
      ServerDescription_Persistent: Record<string, unknown>;
    };
    expect(parsed.Version).toBe(1);
    expect(parsed.DeploymentId).toBe('0.10.0.9-abc');
    expect(parsed.ServerDescription_Persistent.PersistentServerId).toBe('persist-123');
    expect(parsed.ServerDescription_Persistent.WorldIslandId).toBe('island_abc123');
    expect(parsed.ServerDescription_Persistent.InviteCode).toBe('auto9999');
    expect(parsed.ServerDescription_Persistent.UseDirectConnection).toBe(false);
    expect(parsed.ServerDescription_Persistent.IsPasswordProtected).toBe(true);
    expect(parsed.ServerDescription_Persistent.MaxPlayerCount).toBe(5);

    const invitePlan = buildWindroseNativeLaunchPlan(serverDir, inviteInst, 'win32');
    expect(invitePlan?.exe).toBe(shippingExe);
    expect(invitePlan?.args).toEqual(['-log']);

    const directInst = makeInstance({
      gameId: 'windrose',
      ports: { game: 7788 },
      config: { CONNECTION_MODE: 'direct', INVITE_CODE: 'MYCREW1' },
    });
    writeWindroseServerDescription(serverDir, directInst);
    const directParsed = JSON.parse(fs.readFileSync(synced.path, 'utf8')) as {
      ServerDescription_Persistent: Record<string, unknown>;
    };
    expect(directParsed.ServerDescription_Persistent.UseDirectConnection).toBe(true);
    expect(directParsed.ServerDescription_Persistent.Port).toBe(7788);
    expect(directParsed.ServerDescription_Persistent.InviteCode).toBe('MYCREW1');

    const directPlan = buildWindroseNativeLaunchPlan(serverDir, directInst, 'win32');
    expect(directPlan?.args).toEqual(['-log', '-Port=7788']);
  });

  it('builds Valheim native launch plan with crossplay, preset, and savedir (Refs #131)', () => {
    const serverDir = makeTempDir('sf-valheim-');
    const exe = path.join(serverDir, 'valheim_server.exe');
    fs.writeFileSync(exe, 'exe');

    const inst = makeInstance({
      gameId: 'valheim',
      ports: { game: 2456 },
      config: {
        SERVER_NAME: 'Valhalla',
        WORLD_NAME: 'Midgard',
        SERVER_PASS: 'odin123',
        PUBLIC_SERVER: true,
        CROSSPLAY: true,
        WORLD_PRESET: 'hard',
        SAVE_INTERVAL: 900,
      },
    });

    const plan = buildValheimNativeLaunchPlan(serverDir, inst, 'win32');
    expect(plan).not.toBeNull();
    expect(plan!.exe).toBe(exe);
    expect(plan!.args).toContain('-crossplay');
    expect(plan!.args).toContain('-preset');
    expect(plan!.args).toContain('hard');
    expect(plan!.args).toContain('-public');
    expect(plan!.args).toContain('1');
    expect(plan!.args).toContain('-savedir');
    expect(plan!.extraEnv?.SteamAppId).toBe('892970');
  });

  it('merges V Rising JSON settings with loopback RCON and builds launch plan (Refs #130)', () => {
    const serverDir = makeTempDir('sf-vrising-');
    const exe = path.join(serverDir, 'VRisingServer.exe');
    fs.writeFileSync(exe, 'exe');

    const inst = makeInstance({
      gameId: 'v-rising',
      name: 'Vardoran Keep',
      ports: { game: 9876, query: 9877, rcon: 25575 },
      config: {
        SERVER_NAME: 'Vardoran Keep',
        SAVE_NAME: 'keep_save',
        GAME_MODE: 'PvP',
        MAX_PLAYERS: 12,
        RCON_PASSWORD: 'vamp-rcon-password',
      },
    });

    const { hostSettingsPath, gameSettingsPath } = writeVRisingSettingsJson(serverDir, inst);
    const hostJson = JSON.parse(fs.readFileSync(hostSettingsPath, 'utf8')) as {
      Name: string;
      Port: number;
      Rcon: { Enabled: boolean; Port: number; Password: string };
    };
    const gameJson = JSON.parse(fs.readFileSync(gameSettingsPath, 'utf8')) as { GameModeType: string };

    expect(hostJson.Name).toBe('Vardoran Keep');
    expect(hostJson.Port).toBe(9876);
    expect(hostJson.Rcon).toEqual({ Enabled: true, Port: 25575, Password: 'vamp-rcon-password' });
    expect(gameJson.GameModeType).toBe('PvP');

    const plan = buildVRisingNativeLaunchPlan(serverDir, inst, 'win32');
    expect(plan).not.toBeNull();
    expect(plan!.exe).toBe(exe);
    expect(plan!.args).toContain('-persistentDataPath');
    expect(plan!.args).toContain('-saveName');
    expect(plan!.args).toContain('keep_save');
  });

  it('writes Project Zomboid server INI and uses dynamic java/* wildcard classpath (Closes #209)', () => {
    const serverDir = makeTempDir('sf-zomboid-');
    const bundledJava = path.join(serverDir, 'jre64', 'bin', 'java.exe');
    const javaDir = path.join(serverDir, 'java');
    fs.mkdirSync(path.dirname(bundledJava), { recursive: true });
    fs.mkdirSync(javaDir, { recursive: true });
    fs.writeFileSync(bundledJava, 'exe');

    const inst = makeInstance({
      gameId: 'project-zomboid',
      memoryLimitMb: 10240,
      ports: { game: 16261, udp: 16262, rcon: 27015 },
      config: {
        SERVER_NAME: 'knox_coop',
        PUBLIC_NAME: 'Knox Co-Op',
        MAX_PLAYERS: 8,
        PAUSE_EMPTY: true,
        ADMIN_PASSWORD: 'admin-secret',
        RCON_PASSWORD: 'rcon-secret',
        WORKSHOP_ITEMS: '2169435993;2392709985',
        MOD_IDS: 'ModA;ModB',
      },
    });

    const iniPath = writeProjectZomboidServerIni(serverDir, inst);
    expect(iniPath).toContain(path.join('Zomboid', 'Server', 'knox_coop.ini'));
    const iniText = fs.readFileSync(iniPath, 'utf8');
    expect(iniText).toContain('PublicName=Knox Co-Op');
    expect(iniText).toContain('DefaultPort=16261');
    expect(iniText).toContain('UDPPort=16262');
    expect(iniText).toContain('RCONPort=27015');
    expect(iniText).toContain('WorkshopItems=2169435993;2392709985');
    expect(iniText).toContain('Mods=\\ModA;\\ModB');

    const plan = buildProjectZomboidNativeLaunchPlan(serverDir, inst, 'win32');
    expect(plan).not.toBeNull();
    expect(plan!.exe).toBe(bundledJava);
    const cpIdx = plan!.args.indexOf('-cp');
    expect(cpIdx).toBeGreaterThan(-1);
    expect(plan!.args[cpIdx + 1]).toBe(`${path.join(javaDir, '*')};${javaDir}`);
    expect(plan!.args).toContain(
      `-Djava.library.path=${path.join(serverDir, 'natives')};${path.join(serverDir, 'natives', 'win64')};${serverDir}`
    );
    expect(plan!.args).toContain('-Xmx10240m');
    expect(plan!.args).toContain('zombie.network.GameServer');
    expect(plan!.args).toContain('-servername');
    expect(plan!.args).toContain('knox_coop');
    expect(plan!.args).toContain('-port');
    expect(plan!.args).toContain('16261');
    expect(plan!.args).toContain('-udpport');
    expect(plan!.args).toContain('16262');
  });

  it('reads live SteamCMD download progress from appmanifest ACF and falls back to disk bytes', () => {
    const serverDir = makeTempDir('sf-steam-prog-');
    const steamappsDir = path.join(serverDir, 'steamapps');
    fs.mkdirSync(steamappsDir, { recursive: true });

    // Without ACF, falls back to disk byte count
    fs.writeFileSync(path.join(serverDir, 'chunk.bin'), Buffer.alloc(4096));
    const diskSnap = readSteamCmdProgressSnapshot(serverDir, 380870);
    expect(diskSnap.source).toBe('disk');
    expect(diskSnap.diskBytes).toBe(4096);
    expect(diskSnap.percent).toBeNull();

    // With ACF manifest containing BytesDownloaded/BytesToDownload, computes exact %
    const acf = `"AppState"\n{\n\t"appid"\t\t"380870"\n\t"BytesToDownload"\t\t"1000000000"\n\t"BytesDownloaded"\t\t"420000000"\n}\n`;
    expect(parseSteamAppManifestProgress(acf)).toEqual({
      bytesDownloaded: 420_000_000,
      bytesToDownload: 1_000_000_000,
      percent: 42,
    });
    fs.writeFileSync(path.join(steamappsDir, 'appmanifest_380870.acf'), acf, 'utf8');
    const acfSnap = readSteamCmdProgressSnapshot(serverDir, 380870);
    expect(acfSnap.source).toBe('acf');
    expect(acfSnap.percent).toBe(42);
    expect(acfSnap.bytesDownloaded).toBe(420_000_000);
  });
});
