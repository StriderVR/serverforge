import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ServerInstance } from '@serverforge/shared';
import {
  normalizeArkModIds,
  resolveArkClusterDir,
  sanitizeArkClusterId,
} from '../services/ark-settings-service.js';
import { mergePalworldOptionSettings } from '../services/palworld-settings-service.js';

export interface EnsureSteamCmdOptions {
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  extraSearchPaths?: string[];
}

export interface SteamNativeLaunchPlan {
  exe: string;
  args: string[];
  extraEnv?: NodeJS.ProcessEnv;
}

/**
 * Builds SteamCMD `+app_update` arguments, adding `-beta <branch>` for non-public
 * branches (e.g., Satisfactory `experimental`) and omitting `-beta` for `public`.
 */
export function buildSteamCmdAppUpdateArgs(
  appId: number,
  installDir: string,
  beta?: string | null
): string[] {
  const resolvedDir = path.resolve(installDir);
  const args = ['+force_install_dir', resolvedDir, '+login', 'anonymous', '+app_update', String(appId)];
  const cleanBeta = (beta ?? '').trim();
  if (cleanBeta && cleanBeta.toLowerCase() !== 'public') {
    args.push('-beta', cleanBeta);
  }
  args.push('validate', '+quit');
  return args;
}

/**
 * Resolves the effective Steam branch (`public` vs `experimental`) for a Satisfactory instance.
 */
export function resolveSatisfactoryBranch(instance: ServerInstance): 'public' | 'experimental' {
  const raw = String(instance.config.STEAM_BRANCH ?? '').trim().toLowerCase();
  if (raw === 'experimental') return 'experimental';
  if (raw === 'public') return 'public';
  return Boolean(instance.config.EXPERIMENTAL) ? 'experimental' : 'public';
}

/**
 * Returns Valve's official SteamCMD archive download URL for the given platform.
 */
export function buildSteamCmdDownloadUrl(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip';
  }
  if (platform === 'darwin') {
    return 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd_osx.tar.gz';
  }
  return 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz';
}

/**
 * Searches ServerForge's managed tools directory and standard OS installation paths
 * for an existing SteamCMD binary. Returns the executable path or null if not installed.
 */
export function findExistingSteamCmd(
  toolsDir: string,
  platform: NodeJS.Platform = process.platform,
  extraSearchPaths: string[] = []
): string | null {
  const isWin = platform === 'win32';
  const localTool = path.join(toolsDir, 'steamcmd', isWin ? 'steamcmd.exe' : 'steamcmd.sh');
  const candidates: string[] = [localTool, ...extraSearchPaths];

  if (isWin) {
    candidates.push(
      'C:\\steamcmd\\steamcmd.exe',
      'C:\\Program Files (x86)\\SteamCMD\\steamcmd.exe',
      'C:\\Program Files\\SteamCMD\\steamcmd.exe'
    );
  } else {
    candidates.push('/usr/games/steamcmd', '/usr/bin/steamcmd', '/usr/local/bin/steamcmd');
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function extractSteamCmdArchive(
  archivePath: string,
  destDir: string,
  platform: NodeJS.Platform
): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  const runExtractor = (cmd: string, args: string[]) =>
    new Promise<void>((resolve, reject) => {
      const proc = spawn(cmd, args, { windowsHide: true });
      let errOut = '';
      proc.stderr?.on('data', (d: Buffer) => {
        errOut += d.toString('utf8');
      });
      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else {
          reject(
            new Error(
              `SteamCMD archive extraction failed (${cmd} code ${code})${errOut ? `: ${errOut.slice(0, 200)}` : ''}`
            )
          );
        }
      });
    });

  if (platform === 'win32') {
    try {
      await runExtractor('tar', ['-xf', archivePath, '-C', destDir]);
      return;
    } catch {
      await runExtractor('powershell.exe', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ]);
      return;
    }
  }

  if (archivePath.endsWith('.zip')) {
    await runExtractor('unzip', ['-o', archivePath, '-d', destDir]);
  } else {
    await runExtractor('tar', ['-xzf', archivePath, '-C', destDir]);
  }
}

/**
 * Ensures Valve SteamCMD is installed locally. If missing, automatically downloads
 * and extracts the official portable SteamCMD package into `toolsDir/steamcmd`.
 */
export async function ensureSteamCmd(
  toolsDir: string,
  onLog: (line: string) => void,
  options: EnsureSteamCmdOptions = {}
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const fetchImpl = options.fetchImpl ?? fetch;

  const existing = findExistingSteamCmd(toolsDir, platform, options.extraSearchPaths);
  if (existing) {
    onLog(`[SteamCMD] Using SteamCMD at ${existing}.`);
    return existing;
  }

  const targetDir = path.join(toolsDir, 'steamcmd');
  fs.mkdirSync(targetDir, { recursive: true });

  const url = buildSteamCmdDownloadUrl(platform);
  const ext = platform === 'win32' ? '.zip' : '.tar.gz';
  const archivePath = path.join(targetDir, `steamcmd-installer${ext}`);

  onLog('[SteamCMD] SteamCMD was not found on this machine. Auto-downloading official portable Valve SteamCMD...');

  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)' },
    redirect: 'follow',
    signal: AbortSignal.timeout(180_000),
  });

  if (!res.ok) {
    throw new Error(
      `Failed to auto-download SteamCMD from Valve (HTTP ${res.status}). You can install SteamCMD manually into ${targetDir} from https://developer.valvesoftware.com/wiki/SteamCMD.`
    );
  }

  if (res.body) {
    const totalBytes = Number(res.headers.get('content-length') || 0);
    let downloaded = 0;
    let lastLoggedPct = 0;

    if (totalBytes > 0) {
      onLog(`[SteamCMD] Downloading SteamCMD... 0% (0.0 / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB)`);
    } else {
      onLog('[SteamCMD] Downloading SteamCMD...');
    }

    const reader = res.body.getReader();
    const nodeStream = new Readable({
      async read() {
        try {
          const { done, value } = await reader.read();
          if (done) {
            this.push(null);
            return;
          }
          downloaded += value.byteLength;
          if (totalBytes > 0) {
            const pct = Math.min(100, Math.floor((downloaded / totalBytes) * 100));
            if (pct >= lastLoggedPct + 25 || pct === 100) {
              lastLoggedPct = pct;
              onLog(
                `[SteamCMD] Downloading SteamCMD... ${pct}% (${(downloaded / (1024 * 1024)).toFixed(1)} / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB)`
              );
            }
          }
          this.push(Buffer.from(value));
        } catch (err) {
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      },
    });
    await pipeline(nodeStream, fs.createWriteStream(archivePath));
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(archivePath, buf);
  }

  onLog('[SteamCMD] Extracting portable SteamCMD...');
  await extractSteamCmdArchive(archivePath, targetDir, platform);
  fs.rmSync(archivePath, { force: true });

  const binPath = path.join(targetDir, platform === 'win32' ? 'steamcmd.exe' : 'steamcmd.sh');
  if (!fs.existsSync(binPath)) {
    throw new Error(`SteamCMD archive extracted, but ${path.basename(binPath)} was not found in ${targetDir}.`);
  }

  if (platform !== 'win32') {
    try {
      fs.chmodSync(binPath, 0o755);
    } catch {
      // ignore chmod errors
    }
  }

  onLog(`[SteamCMD] Portable SteamCMD installed at ${binPath}.`);
  return binPath;
}

/**
 * Escapes quotes inside PalWorldSettings.ini quoted string values.
 */
function escapePalIniString(val: string): string {
  return val.replace(/["\r\n]/g, '').trim();
}

/**
 * Initializes or merges `PalWorldSettings.ini` from `DefaultPalWorldSettings.ini` so
 * Server Name, Description, Max Players, Passwords, RCON, and the Palworld REST API
 * are properly configured for Native Windows & Linux servers.
 */
export function writePalworldSettingsIni(
  serverDir: string,
  instance: ServerInstance,
  platform: NodeJS.Platform = process.platform
): string {
  const platformSubdir = platform === 'win32' ? 'WindowsServer' : 'LinuxServer';
  const configDir = path.join(serverDir, 'Pal', 'Saved', 'Config', platformSubdir);
  fs.mkdirSync(configDir, { recursive: true });
  const iniPath = path.join(configDir, 'PalWorldSettings.ini');

  let content = '';
  if (fs.existsSync(iniPath)) {
    content = fs.readFileSync(iniPath, 'utf8').trim();
  }

  if (!content || !content.includes('OptionSettings=')) {
    const defaultPath = path.join(serverDir, 'DefaultPalWorldSettings.ini');
    if (fs.existsSync(defaultPath)) {
      const rawDefault = fs.readFileSync(defaultPath, 'utf8');
      const headerIdx = rawDefault.indexOf('[/Script/Pal.PalGameWorldSettings]');
      content = (headerIdx >= 0 ? rawDefault.slice(headerIdx) : rawDefault).trim();
    } else {
      content =
        '[/Script/Pal.PalGameWorldSettings]\n' +
        'OptionSettings=(ServerName="ServerForge Palworld",ServerDescription="",AdminPassword="",ServerPassword="",PublicPort=8211,ServerPlayerMaxNum=8,RCONEnabled=True,RCONPort=25575,RESTAPIEnabled=True,RESTAPIPort=8212)';
    }
  }

  const updates: Array<{ key: string; rawValue: string }> = [
    { key: 'ServerName', rawValue: `"${escapePalIniString(String(instance.config.SERVER_NAME ?? instance.name))}"` },
    {
      key: 'ServerDescription',
      rawValue: `"${escapePalIniString(String(instance.config.SERVER_DESCRIPTION ?? 'Hosted on demand via ServerForge'))}"`,
    },
    { key: 'ServerPlayerMaxNum', rawValue: String(Number(instance.config.MAX_PLAYERS ?? 8)) },
    { key: 'ServerPassword', rawValue: `"${escapePalIniString(String(instance.config.SERVER_PASSWORD ?? ''))}"` },
    { key: 'AdminPassword', rawValue: `"${escapePalIniString(String(instance.config.ADMIN_PASSWORD ?? ''))}"` },
    { key: 'PublicPort', rawValue: String(instance.ports.game ?? 8211) },
    { key: 'RCONEnabled', rawValue: 'True' },
    { key: 'RCONPort', rawValue: String(instance.ports.rcon ?? 25575) },
    { key: 'RESTAPIEnabled', rawValue: 'True' },
    { key: 'RESTAPIPort', rawValue: String(instance.ports.rest ?? 8212) },
  ];

  content = mergePalworldOptionSettings(content, updates);

  fs.writeFileSync(iniPath, `${content.trim()}\n`, 'utf8');
  return iniPath;
}

/**
 * Builds the direct native launch plan for Satisfactory Dedicated Server.
 * On Windows, prefers `Engine/Binaries/Win64/FactoryServer-Win64-Shipping-Cmd.exe`
 * directly instead of the `FactoryServer.exe` bootstrap wrapper (which detaches and exits).
 */
export function buildSatisfactoryNativeLaunchPlan(
  serverDir: string,
  instance: ServerInstance,
  platform: NodeJS.Platform = process.platform
): SteamNativeLaunchPlan | null {
  const portGame = instance.ports.game ?? 7777;
  const portReliable = instance.ports.reliable ?? 8888;

  if (platform === 'win32') {
    const directExe = path.join(serverDir, 'Engine', 'Binaries', 'Win64', 'FactoryServer-Win64-Shipping-Cmd.exe');
    if (fs.existsSync(directExe)) {
      return {
        exe: directExe,
        args: ['FactoryGame', `-Port=${portGame}`, `-ReliablePort=${portReliable}`, '-multihome=0.0.0.0', '-log', '-unattended'],
      };
    }
    const wrapperExe = path.join(serverDir, 'FactoryServer.exe');
    if (fs.existsSync(wrapperExe)) {
      return {
        exe: wrapperExe,
        args: [`-Port=${portGame}`, `-ReliablePort=${portReliable}`, '-multihome=0.0.0.0', '-log', '-unattended'],
      };
    }
    return null;
  }

  const shPath = path.join(serverDir, 'FactoryServer.sh');
  if (fs.existsSync(shPath)) {
    try {
      fs.chmodSync(shPath, 0o755);
    } catch {
      // ignore chmod errors
    }
    return {
      exe: shPath,
      args: [`-Port=${portGame}`, `-ReliablePort=${portReliable}`, '-multihome=0.0.0.0', '-unattended'],
    };
  }
  return null;
}

/**
 * Builds the direct native launch plan for Palworld Dedicated Server.
 * On Windows, prefers `Pal/Binaries/Win64/PalServer-Win64-Shipping-Cmd.exe` directly
 * instead of the `PalServer.exe` bootstrap wrapper so stdout logs and stop signals stay attached.
 */
export function buildPalworldNativeLaunchPlan(
  serverDir: string,
  instance: ServerInstance,
  platform: NodeJS.Platform = process.platform
): SteamNativeLaunchPlan | null {
  const portGame = instance.ports.game ?? 8211;
  const portQuery = instance.ports.query ?? 27015;
  const maxPlayers = Number(instance.config.MAX_PLAYERS ?? 8);
  const args = [
    `-port=${portGame}`,
    `-queryport=${portQuery}`,
    `-players=${maxPlayers}`,
    '-useperfthreads',
    '-NoAsyncLoadingThread',
    '-UseMultithreadForDS',
  ];

  if (platform === 'win32') {
    const candidates = [
      path.join(serverDir, 'Pal', 'Binaries', 'Win64', 'PalServer-Win64-Shipping-Cmd.exe'),
      path.join(serverDir, 'Pal', 'Binaries', 'Win64', 'PalServer-Win64-Shipping-Test-Cmd.exe'),
      path.join(serverDir, 'PalServer.exe'),
    ];
    const found = candidates.find((p) => fs.existsSync(p));
    if (found) {
      return { exe: found, args };
    }
    return null;
  }

  const shPath = path.join(serverDir, 'PalServer.sh');
  if (fs.existsSync(shPath)) {
    try {
      fs.chmodSync(shPath, 0o755);
    } catch {
      // ignore chmod errors
    }
    return { exe: shPath, args };
  }
  return null;
}

export interface ArkLaunchArgsOptions {
  dataDir?: string;
  createClusterDir?: boolean;
}

/**
 * Builds the launch argument list for Ark: Survival Ascended (`ArkAscendedServer.exe`),
 * handling map URL, ordered deduplicated CurseForge `-mods=`, optional `-automanagedmods`,
 * and optional local multi-server cluster linking (`-clusterid=` & `-ClusterDirOverride=`).
 */
export function buildArkAsaLaunchArgs(
  instance: ServerInstance,
  options: ArkLaunchArgsOptions = {}
): string[] {
  const map = String(instance.config.MAP ?? 'TheIsland_WP').trim() || 'TheIsland_WP';
  const sessionName =
    String(instance.config.SESSION_NAME ?? instance.name)
      .replace(/[?"]/g, '')
      .trim() || 'ServerForge ASA';
  const portGame = instance.ports.game ?? 7777;
  const portRcon = instance.ports.rcon ?? 27020;
  const rconPass = String(instance.config.RCON_PASSWORD ?? '').trim();
  const serverPass = String(instance.config.SERVER_PASSWORD ?? '').trim();
  const maxPlayers = Number(instance.config.MAX_PLAYERS ?? 10);
  const normalizedMods = normalizeArkModIds(String(instance.config.MOD_IDS ?? ''));
  const autoManagedMods = Boolean(instance.config.AUTO_MANAGED_MODS);
  const rawClusterId = String(instance.config.CLUSTER_ID ?? '').trim();

  const urlParts = [
    map,
    'listen',
    `SessionName=${sessionName}`,
    `Port=${portGame}`,
    'RCONEnabled=True',
    `RCONPort=${portRcon}`,
  ];
  if (rconPass) {
    urlParts.push(`ServerAdminPassword=${rconPass}`);
  }
  if (serverPass) {
    urlParts.push(`ServerPassword=${serverPass}`);
  }

  const args = [
    urlParts.join('?'),
    `-WinLiveMaxPlayers=${maxPlayers}`,
    '-NoBattlEye',
    '-server',
    '-log',
  ];

  if (normalizedMods.length > 0) {
    args.push(`-mods=${normalizedMods.join(',')}`);
  }
  if (autoManagedMods) {
    args.push('-automanagedmods');
  }

  if (rawClusterId) {
    const clusterId = sanitizeArkClusterId(rawClusterId);
    args.push(`-clusterid=${clusterId}`);
    if (options.dataDir) {
      const clusterDir = resolveArkClusterDir(options.dataDir, clusterId);
      if (options.createClusterDir !== false) {
        fs.mkdirSync(clusterDir, { recursive: true });
      }
      args.push(`-ClusterDirOverride=${clusterDir}`);
    }
  }

  return args;
}

/**
 * Builds clean native launch arguments for Ark: Survival Ascended (`ArkAscendedServer.exe`),
 * keeping the Unreal Engine map URL as a single argument and omitting empty password/mod flags.
 */
export function buildArkAsaNativeLaunchPlan(
  serverDir: string,
  instance: ServerInstance,
  options: ArkLaunchArgsOptions = {}
): SteamNativeLaunchPlan | null {
  const exePath = path.join(serverDir, 'ShooterGame', 'Binaries', 'Win64', 'ArkAscendedServer.exe');
  if (!fs.existsSync(exePath)) return null;

  const args = buildArkAsaLaunchArgs(instance, {
    dataDir: options.dataDir,
    createClusterDir: options.createClusterDir ?? true,
  });

  return { exe: exePath, args };
}

function sanitizeSlugId(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function stripLineBreaks(val: string): string {
  return val.replace(/[\r\n]+/g, ' ').trim();
}

function escapeDoubleQuotes(val: string): string {
  return stripLineBreaks(val).replace(/"/g, "'");
}

/**
 * Updates or creates Rust's `server/<identity>/cfg/server.cfg` while preserving
 * any custom convars the operator previously added.
 */
export function writeRustServerCfg(serverDir: string, instance: ServerInstance): string {
  const identity = sanitizeSlugId(String(instance.config.SERVER_IDENTITY ?? 'serverforge'), 'serverforge');
  const cfgDir = path.join(serverDir, 'server', identity, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgPath = path.join(cfgDir, 'server.cfg');

  const managedKeys = new Map<string, string>([
    ['server.hostname', `"${escapeDoubleQuotes(String(instance.config.SERVER_NAME ?? instance.name))}"`],
    [
      'server.description',
      `"${escapeDoubleQuotes(String(instance.config.SERVER_DESCRIPTION ?? 'Hosted on demand via ServerForge'))}"`,
    ],
    ['server.maxplayers', String(Math.max(2, Number(instance.config.MAX_PLAYERS ?? 20)))],
  ]);

  const existingLines = fs.existsSync(cfgPath)
    ? fs.readFileSync(cfgPath, 'utf8').split(/\r?\n/)
    : [];
  const seen = new Set<string>();
  const outLines: string[] = [];

  for (const line of existingLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const key = trimmed.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (managedKeys.has(key)) {
      if (!seen.has(key)) {
        outLines.push(`${key} ${managedKeys.get(key)}`);
        seen.add(key);
      }
    } else {
      outLines.push(line);
    }
  }

  for (const [key, val] of managedKeys) {
    if (!seen.has(key)) {
      outLines.push(`${key} ${val}`);
    }
  }

  fs.writeFileSync(cfgPath, `${outLines.join('\n')}\n`, 'utf8');
  return cfgPath;
}

/**
 * Builds the direct native launch plan for Rust Dedicated Server (`RustDedicated.exe` / `RustDedicated`),
 * forcing Source RCON (`+rcon.web 0`) on loopback `127.0.0.1` so ServerForge's built-in RCON client
 * handles safe saves, shutdowns, and broadcasts.
 */
export function buildRustNativeLaunchPlan(
  serverDir: string,
  instance: ServerInstance,
  platform: NodeJS.Platform = process.platform
): SteamNativeLaunchPlan | null {
  const exePath = path.join(serverDir, platform === 'win32' ? 'RustDedicated.exe' : 'RustDedicated');
  if (!fs.existsSync(exePath)) return null;

  if (platform !== 'win32') {
    try {
      fs.chmodSync(exePath, 0o755);
    } catch {
      // ignore chmod errors
    }
  }

  const portGame = instance.ports.game ?? 28015;
  const portQuery = instance.ports.query ?? 28017;
  const portRcon = instance.ports.rcon ?? 28016;
  const identity = sanitizeSlugId(String(instance.config.SERVER_IDENTITY ?? 'serverforge'), 'serverforge');
  const hostname = escapeDoubleQuotes(String(instance.config.SERVER_NAME ?? instance.name));
  const description = escapeDoubleQuotes(
    String(instance.config.SERVER_DESCRIPTION ?? 'Hosted on demand via ServerForge')
  );
  const worldSize = Math.min(6000, Math.max(1000, Number(instance.config.WORLD_SIZE ?? 3500)));
  const worldSeed = Math.max(1, Math.floor(Number(instance.config.WORLD_SEED ?? 1337)));
  const maxPlayers = Math.min(200, Math.max(2, Math.floor(Number(instance.config.MAX_PLAYERS ?? 20))));
  const rconPass = stripLineBreaks(String(instance.config.RCON_PASSWORD ?? ''));

  const args = [
    '-batchmode',
    '-nographics',
    '+server.ip',
    '0.0.0.0',
    '+server.port',
    String(portGame),
    '+server.queryport',
    String(portQuery),
    '+rcon.ip',
    '127.0.0.1',
    '+rcon.port',
    String(portRcon),
    '+rcon.web',
    '0',
    '+rcon.password',
    rconPass,
    '+server.identity',
    identity,
    '+server.hostname',
    hostname,
    '+server.description',
    description,
    '+server.worldsize',
    String(worldSize),
    '+server.seed',
    String(worldSeed),
    '+server.maxplayers',
    String(maxPlayers),
    '+app.port',
    '-1',
  ];

  const extraEnv: NodeJS.ProcessEnv = { SteamAppId: '252490' };
  if (platform !== 'win32') {
    const pluginDir = path.join(serverDir, 'RustDedicated_Data', 'Plugins');
    const pluginArchDir = path.join(pluginDir, 'x86_64');
    const libParts = [serverDir, pluginDir, pluginArchDir];
    if (process.env.LD_LIBRARY_PATH) {
      libParts.push(process.env.LD_LIBRARY_PATH);
    }
    extraEnv.LD_LIBRARY_PATH = libParts.join(':');
  }

  return { exe: exePath, args, extraEnv };
}

export interface WindroseDescriptionSyncResult {
  path: string;
  action: 'synced' | 'healed' | 'deferred';
}

/**
 * Syncs ServerForge configuration into Windrose's `R5/ServerDescription.json`.
 *
 * Windrose requires `"Version": 1` plus server-generated `"DeploymentId"`,
 * `"PersistentServerId"`, and `"WorldIslandId"` inside `"ServerDescription_Persistent"`.
 * - On first boot (no file yet), defers so Windrose generates a valid JSON cleanly.
 * - If a broken pre-v1.10.3 file exists (missing `Version` or `ServerDescription_Persistent`),
 *   removes it so Windrose regenerates a valid file instead of crashing (#211).
 * - Otherwise merges ServerForge fields inside `ServerDescription_Persistent` while
 *   preserving all server-generated identifiers.
 */
export function writeWindroseServerDescription(
  serverDir: string,
  instance: ServerInstance
): WindroseDescriptionSyncResult {
  const r5Dir = path.join(serverDir, 'R5');
  fs.mkdirSync(r5Dir, { recursive: true });
  const descPath = path.join(r5Dir, 'ServerDescription.json');

  if (!fs.existsSync(descPath)) {
    return { path: descPath, action: 'deferred' };
  }

  let existing: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(descPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    existing = null;
  }

  const persistentRaw = existing?.ServerDescription_Persistent;
  const hasValidSchema =
    existing !== null &&
    typeof existing.Version === 'number' &&
    Boolean(persistentRaw && typeof persistentRaw === 'object' && !Array.isArray(persistentRaw));

  if (!hasValidSchema) {
    try {
      fs.rmSync(descPath, { force: true });
    } catch {
      // ignore removal errors
    }
    return { path: descPath, action: 'healed' };
  }

  const persistent = persistentRaw as Record<string, unknown>;
  const connectionMode = String(instance.config.CONNECTION_MODE ?? 'invite').trim().toLowerCase();
  const useDirect = connectionMode === 'direct';
  const password = stripLineBreaks(String(instance.config.SERVER_PASSWORD ?? ''));
  const inviteCode = stripLineBreaks(String(instance.config.INVITE_CODE ?? ''));
  const userRegion = stripLineBreaks(String(instance.config.USER_REGION ?? ''));
  const maxPlayers = Math.min(8, Math.max(1, Math.floor(Number(instance.config.MAX_PLAYERS ?? 5))));

  const mergedPersistent: Record<string, unknown> = {
    ...persistent,
    ServerName: stripLineBreaks(String(instance.config.SERVER_NAME ?? instance.name)),
    MaxPlayerCount: maxPlayers,
    IsPasswordProtected: Boolean(password),
    Password: password,
    UseDirectConnection: useDirect,
    ...(useDirect ? { Port: instance.ports.game ?? 7777 } : {}),
    ...(inviteCode ? { InviteCode: inviteCode } : {}),
    ...(userRegion ? { UserSelectedRegion: userRegion } : {}),
  };

  const merged: Record<string, unknown> = {
    ...existing,
    ServerDescription_Persistent: mergedPersistent,
  };

  fs.writeFileSync(descPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return { path: descPath, action: 'synced' };
}

/**
 * Builds the direct native launch plan for Windrose Dedicated Server on Windows,
 * preferring the Unreal Engine shipping binary (`R5/Binaries/Win64/WindroseServer-Win64-Shipping.exe`)
 * over the root bootstrap stub so stdout logs and stop signals stay attached.
 */
export function buildWindroseNativeLaunchPlan(
  serverDir: string,
  instance: ServerInstance,
  platform: NodeJS.Platform = process.platform
): SteamNativeLaunchPlan | null {
  if (platform !== 'win32') return null;

  const candidates = [
    path.join(serverDir, 'R5', 'Binaries', 'Win64', 'WindroseServer-Win64-Shipping.exe'),
    path.join(serverDir, 'WindroseServer.exe'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) return null;

  const connectionMode = String(instance.config.CONNECTION_MODE ?? 'invite').trim().toLowerCase();
  const args = ['-log'];
  if (connectionMode === 'direct') {
    args.push(`-Port=${instance.ports.game ?? 7777}`);
  }

  return { exe: found, args };
}

export interface WindroseDescriptionSnapshot {
  inviteCode: string | null;
  useDirectConnection: boolean | null;
}

/**
 * Safely reads `R5/ServerDescription.json` to inspect Windrose's auto-generated or synced
 * `InviteCode` and `UseDirectConnection` state without throwing on missing or partial files.
 */
export function readWindroseServerDescription(serverDir: string): WindroseDescriptionSnapshot | null {
  const descPath = path.join(serverDir, 'R5', 'ServerDescription.json');
  if (!fs.existsSync(descPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(descPath, 'utf8')) as {
      ServerDescription_Persistent?: Record<string, unknown>;
    } | null;
    const persistent = parsed?.ServerDescription_Persistent;
    if (!persistent || typeof persistent !== 'object' || Array.isArray(persistent)) {
      return null;
    }
    const rawCode = typeof persistent.InviteCode === 'string' ? persistent.InviteCode.trim() : '';
    const useDirect =
      typeof persistent.UseDirectConnection === 'boolean' ? persistent.UseDirectConnection : null;
    return {
      inviteCode: rawCode || null,
      useDirectConnection: useDirect,
    };
  } catch {
    return null;
  }
}

/**
 * Validates Valheim's hard server password rules before launch:
 * - Password must be at least 5 characters
 * - Password cannot appear as a substring of the Server Name
 */
export function validateValheimPassword(serverName: string, password: string): void {
  const cleanPass = password.trim();
  if (cleanPass.length < 5) {
    throw new Error('Valheim requires a Join Password of at least 5 characters (check SERVER_PASS in Configuration).');
  }
  if (serverName.toLowerCase().includes(cleanPass.toLowerCase())) {
    throw new Error(
      'Valheim prohibits the Join Password from appearing inside the Server Name. Change either SERVER_NAME or SERVER_PASS in Configuration.'
    );
  }
}

/**
 * Builds the direct native launch plan for Valheim Dedicated Server (`valheim_server.exe` / `valheim_server.x86_64`),
 * wiring `-savedir`, `-public`, optional `-crossplay`, `-preset`, and `-saveinterval`.
 */
export function buildValheimNativeLaunchPlan(
  serverDir: string,
  instance: ServerInstance,
  platform: NodeJS.Platform = process.platform
): SteamNativeLaunchPlan | null {
  const exePath = path.join(serverDir, platform === 'win32' ? 'valheim_server.exe' : 'valheim_server.x86_64');
  if (!fs.existsSync(exePath)) return null;

  if (platform !== 'win32') {
    try {
      fs.chmodSync(exePath, 0o755);
    } catch {
      // ignore chmod errors
    }
  }

  const savesDir = path.join(serverDir, 'saves');
  fs.mkdirSync(savesDir, { recursive: true });

  const serverName = stripLineBreaks(String(instance.config.SERVER_NAME ?? instance.name)) || 'ServerForge Valheim';
  const worldName = stripLineBreaks(String(instance.config.WORLD_NAME ?? 'Midgard')) || 'Midgard';
  const password = stripLineBreaks(String(instance.config.SERVER_PASS ?? ''));
  validateValheimPassword(serverName, password);
  const portGame = instance.ports.game ?? 2456;
  const isPublic = Boolean(instance.config.PUBLIC_SERVER) ? '1' : '0';
  const crossplay = Boolean(instance.config.CROSSPLAY);
  const preset = stripLineBreaks(String(instance.config.WORLD_PRESET ?? 'normal')).toLowerCase();
  const saveInterval = Math.min(7200, Math.max(300, Math.floor(Number(instance.config.SAVE_INTERVAL ?? 1800))));

  const args = [
    '-nographics',
    '-batchmode',
    '-name',
    serverName,
    '-port',
    String(portGame),
    '-world',
    worldName,
    '-password',
    password,
    '-savedir',
    savesDir,
    '-public',
    isPublic,
    '-saveinterval',
    String(saveInterval),
  ];

  if (crossplay) {
    args.push('-crossplay');
  }
  if (preset && preset !== 'normal') {
    args.push('-preset', preset);
  }

  const extraEnv: NodeJS.ProcessEnv = { SteamAppId: '892970' };
  if (platform !== 'win32') {
    const linux64Dir = path.join(serverDir, 'linux64');
    extraEnv.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH
      ? `${linux64Dir}:${process.env.LD_LIBRARY_PATH}`
      : linux64Dir;
  }

  return { exe: exePath, args, extraEnv };
}

/**
 * Merges V Rising host and game JSON settings (`ServerHostSettings.json` & `ServerGameSettings.json`)
 * under `saves/Settings/` while seeding from SteamCMD's StreamingAssets defaults when first created.
 */
export function writeVRisingSettingsJson(
  serverDir: string,
  instance: ServerInstance,
  options: { persistentDataDir?: string } = {}
): { hostSettingsPath: string; gameSettingsPath: string } {
  const persistentRoot = options.persistentDataDir ?? path.join(serverDir, 'saves');
  const settingsDir = path.join(persistentRoot, 'Settings');
  fs.mkdirSync(settingsDir, { recursive: true });
  const defaultSettingsDir = path.join(serverDir, 'VRisingServer_Data', 'StreamingAssets', 'Settings');

  const loadJson = (filePath: string, fallbackPath?: string): Record<string, unknown> => {
    const source = fs.existsSync(filePath)
      ? filePath
      : fallbackPath && fs.existsSync(fallbackPath)
        ? fallbackPath
        : null;
    if (!source) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(source, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  };

  const hostSettingsPath = path.join(settingsDir, 'ServerHostSettings.json');
  const existingHost = loadJson(
    hostSettingsPath,
    path.join(defaultSettingsDir, 'ServerHostSettings.json')
  );
  const existingRcon =
    existingHost.Rcon && typeof existingHost.Rcon === 'object' && !Array.isArray(existingHost.Rcon)
      ? (existingHost.Rcon as Record<string, unknown>)
      : {};

  const saveName = sanitizeSlugId(String(instance.config.SAVE_NAME ?? 'vardoran'), 'vardoran');
  const mergedHost: Record<string, unknown> = {
    ...existingHost,
    Name: stripLineBreaks(String(instance.config.SERVER_NAME ?? instance.name)),
    Description: stripLineBreaks(
      String(instance.config.SERVER_DESCRIPTION ?? 'Hosted on demand via ServerForge')
    ),
    Port: instance.ports.game ?? 9876,
    QueryPort: instance.ports.query ?? 9877,
    MaxConnectedUsers: Math.min(60, Math.max(2, Math.floor(Number(instance.config.MAX_PLAYERS ?? 10)))),
    Password: stripLineBreaks(String(instance.config.SERVER_PASSWORD ?? '')),
    SaveName: saveName,
    ListOnSteam: Boolean(instance.config.LIST_ON_STEAM),
    ListOnEOS: Boolean(instance.config.LIST_ON_EOS),
    Rcon: {
      ...existingRcon,
      Enabled: true,
      Port: instance.ports.rcon ?? 25575,
      Password: stripLineBreaks(String(instance.config.RCON_PASSWORD ?? '')),
    },
  };
  fs.writeFileSync(hostSettingsPath, `${JSON.stringify(mergedHost, null, 2)}\n`, 'utf8');

  const gameSettingsPath = path.join(settingsDir, 'ServerGameSettings.json');
  const existingGame = loadJson(
    gameSettingsPath,
    path.join(defaultSettingsDir, 'ServerGameSettings.json')
  );
  const rawMode = String(instance.config.GAME_MODE ?? 'PvE').trim();
  const gameMode = rawMode.toLowerCase() === 'pvp' ? 'PvP' : 'PvE';
  const mergedGame: Record<string, unknown> = {
    ...existingGame,
    GameModeType: gameMode,
  };
  fs.writeFileSync(gameSettingsPath, `${JSON.stringify(mergedGame, null, 2)}\n`, 'utf8');

  return { hostSettingsPath, gameSettingsPath };
}

/**
 * Builds the direct native launch plan for V Rising Dedicated Server (`VRisingServer.exe`).
 */
export function buildVRisingNativeLaunchPlan(
  serverDir: string,
  instance: ServerInstance,
  platform: NodeJS.Platform = process.platform
): SteamNativeLaunchPlan | null {
  if (platform !== 'win32') return null;

  const exePath = path.join(serverDir, 'VRisingServer.exe');
  if (!fs.existsSync(exePath)) return null;

  const savesDir = path.join(serverDir, 'saves');
  fs.mkdirSync(savesDir, { recursive: true });
  const serverName = stripLineBreaks(String(instance.config.SERVER_NAME ?? instance.name)) || 'ServerForge V Rising';
  const saveName = sanitizeSlugId(String(instance.config.SAVE_NAME ?? 'vardoran'), 'vardoran');
  const logFile = path.join(savesDir, 'logs', 'VRisingServer.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });

  return {
    exe: exePath,
    args: [
      '-persistentDataPath',
      savesDir,
      '-serverName',
      serverName,
      '-saveName',
      saveName,
      '-logFile',
      logFile,
    ],
  };
}

/**
 * Writes or updates Project Zomboid's `Zomboid/Server/<slug>.ini`, configuring ports,
 * loopback RCON, join password, and optional Steam Workshop / Mod IDs while preserving
 * all other INI keys.
 */
export function writeProjectZomboidServerIni(serverDir: string, instance: ServerInstance): string {
  const slug = sanitizeSlugId(String(instance.config.SERVER_NAME ?? 'serverforge'), 'serverforge');
  const iniDir = path.join(serverDir, 'Zomboid', 'Server');
  fs.mkdirSync(iniDir, { recursive: true });
  const iniPath = path.join(iniDir, `${slug}.ini`);

  const modFormat = String(instance.config.MOD_FORMAT ?? 'b42').toLowerCase() === 'b41' ? 'b41' : 'b42';
  const rawModIds = stripLineBreaks(String(instance.config.MOD_IDS ?? ''));
  const formattedMods = rawModIds
    .split(';')
    .map((token) => token.trim().replace(/^\\+/, '').trim())
    .filter(Boolean)
    .map((id) => (modFormat === 'b42' ? `\\${id}` : id))
    .join(';');

  const managed = new Map<string, string>([
    ['PublicName', stripLineBreaks(String(instance.config.PUBLIC_NAME ?? instance.name))],
    ['DefaultPort', String(instance.ports.game ?? 16261)],
    ['UDPPort', String(instance.ports.udp ?? 16262)],
    ['RCONPort', String(instance.ports.rcon ?? 27015)],
    ['RCONPassword', stripLineBreaks(String(instance.config.RCON_PASSWORD ?? ''))],
    ['Password', stripLineBreaks(String(instance.config.SERVER_PASSWORD ?? ''))],
    ['MaxPlayers', String(Math.min(64, Math.max(2, Math.floor(Number(instance.config.MAX_PLAYERS ?? 16)))))],
    ['PauseEmpty', Boolean(instance.config.PAUSE_EMPTY ?? true) ? 'true' : 'false'],
    ['Public', Boolean(instance.config.PUBLIC_SERVER) ? 'true' : 'false'],
    ['Open', 'true'],
    ['UPnP', 'false'],
    ['WorkshopItems', stripLineBreaks(String(instance.config.WORKSHOP_ITEMS ?? ''))],
    ['Mods', formattedMods],
  ]);

  if (Object.prototype.hasOwnProperty.call(instance.config, 'MAP_FOLDERS')) {
    const customMaps = stripLineBreaks(String(instance.config.MAP_FOLDERS ?? ''))
      .split(';')
      .map((m) => m.trim())
      .filter((m) => Boolean(m) && m.toLowerCase() !== 'muldraugh, ky');
    const uniqueMaps = Array.from(new Set(customMaps));
    uniqueMaps.push('Muldraugh, KY');
    managed.set('Map', uniqueMaps.join(';'));
  }

  const existingLines = fs.existsSync(iniPath)
    ? fs.readFileSync(iniPath, 'utf8').split(/\r?\n/)
    : [];
  const seen = new Set<string>();
  const outLines: string[] = [];

  for (const line of existingLines) {
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0 && !line.trimStart().startsWith('#')) {
      const key = line.slice(0, eqIdx).trim();
      if (managed.has(key)) {
        if (!seen.has(key)) {
          outLines.push(`${key}=${managed.get(key)}`);
          seen.add(key);
        }
        continue;
      }
    }
    outLines.push(line);
  }

  for (const [key, val] of managed) {
    if (!seen.has(key)) {
      outLines.push(`${key}=${val}`);
    }
  }

  fs.writeFileSync(iniPath, `${outLines.join('\n').trim()}\n`, 'utf8');
  return iniPath;
}

/**
 * Builds the native launch plan for Project Zomboid Dedicated Server.
 * Uses `-cachedir` scoped inside the instance directory so saves and INI files
 * stay isolated per ServerForge instance, and scales JVM heap from `memoryLimitMb`.
 */
export function buildProjectZomboidNativeLaunchPlan(
  serverDir: string,
  instance: ServerInstance,
  platform: NodeJS.Platform = process.platform
): SteamNativeLaunchPlan | null {
  const slug = sanitizeSlugId(String(instance.config.SERVER_NAME ?? 'serverforge'), 'serverforge');
  const adminPass = stripLineBreaks(String(instance.config.ADMIN_PASSWORD ?? ''));
  const cacheDir = path.join(serverDir, 'Zomboid');
  fs.mkdirSync(cacheDir, { recursive: true });
  const maxHeapMb = Math.max(2048, Math.floor(instance.memoryLimitMb));

  const gamePort = instance.ports.game ?? 16261;
  const udpPort = instance.ports.udp ?? 16262;
  const serverArgs = [
    `-cachedir=${cacheDir}`,
    '-servername',
    slug,
    '-port',
    String(gamePort),
    '-udpport',
    String(udpPort),
    ...(adminPass ? ['-adminpassword', adminPass] : []),
  ];

  if (platform === 'win32') {
    const bundledJava = path.join(serverDir, 'jre64', 'bin', 'java.exe');
    const javaDir = path.join(serverDir, 'java');
    if (fs.existsSync(bundledJava) && fs.existsSync(javaDir)) {
      // Use Java's wildcard classpath (`java/*;java`) so every JAR shipped by the
      // current Project Zomboid build (including `projectzomboid.jar` on Build 42+)
      // is loaded automatically without brittle hardcoded filenames (#209).
      const classpath = [path.join(javaDir, '*'), javaDir].join(';');
      const libraryPath = [
        path.join(serverDir, 'natives'),
        path.join(serverDir, 'natives', 'win64'),
        serverDir,
      ].join(';');
      return {
        exe: bundledJava,
        args: [
          '-Djava.awt.headless=true',
          '-Dzomboid.steam=1',
          '-Dzomboid.znetlog=1',
          `-Djava.library.path=${libraryPath}`,
          `-Xms${Math.min(2048, maxHeapMb)}m`,
          `-Xmx${maxHeapMb}m`,
          '-cp',
          classpath,
          'zombie.network.GameServer',
          ...serverArgs,
        ],
      };
    }

    const batPath = path.join(serverDir, 'StartServer64.bat');
    if (fs.existsSync(batPath)) {
      return {
        exe: 'cmd.exe',
        args: ['/d', '/c', batPath, ...serverArgs],
      };
    }
    return null;
  }

  const shPath = path.join(serverDir, 'start-server.sh');
  if (fs.existsSync(shPath)) {
    try {
      fs.chmodSync(shPath, 0o755);
    } catch {
      // ignore chmod errors
    }
    return {
      exe: shPath,
      args: serverArgs,
      extraEnv: {
        PZ_JVM_XMX: `${maxHeapMb}m`,
      },
    };
  }
  return null;
}

export interface SteamCmdProgressSnapshot {
  bytesDownloaded: number;
  bytesToDownload: number;
  percent: number | null;
  diskBytes: number;
  source: 'acf' | 'disk';
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${Math.floor(bytes)} B`;
}

/**
 * Parses `BytesDownloaded` / `BytesToDownload` (or staged bytes) from a Valve
 * `steamapps/appmanifest_<appId>.acf` file while SteamCMD is downloading.
 */
export function parseSteamAppManifestProgress(acfContent: string): {
  bytesDownloaded: number;
  bytesToDownload: number;
  percent: number | null;
} | null {
  const readNum = (key: string): number => {
    const match = acfContent.match(new RegExp(`"${key}"\\s+"(\\d+)"`, 'i'));
    return match ? Number(match[1]) : 0;
  };
  const bytesToDownload = readNum('BytesToDownload');
  const bytesDownloaded = readNum('BytesDownloaded');
  if (bytesToDownload > 0) {
    const pct = Math.min(100, Math.max(0, Math.round((bytesDownloaded / bytesToDownload) * 100)));
    return { bytesDownloaded, bytesToDownload, percent: pct };
  }
  const bytesToStage = readNum('BytesToStage');
  const bytesStaged = readNum('BytesStaged');
  if (bytesToStage > 0) {
    const pct = Math.min(100, Math.max(0, Math.round((bytesStaged / bytesToStage) * 100)));
    return { bytesDownloaded: bytesStaged, bytesToDownload: bytesToStage, percent: pct };
  }
  return null;
}

function measureDirBytesShallow(dir: string, maxDepth = 4): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  const walk = (current: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // ignore transient files removed mid-download
        }
      }
    }
  };
  walk(dir, 0);
  return total;
}

/**
 * Samples live SteamCMD download progress by checking `appmanifest_<appId>.acf`
 * first and falling back to measuring bytes written on disk inside `installDir`.
 */
export function readSteamCmdProgressSnapshot(
  installDir: string,
  appId: number
): SteamCmdProgressSnapshot {
  const acfPath = path.join(installDir, 'steamapps', `appmanifest_${appId}.acf`);
  if (fs.existsSync(acfPath)) {
    try {
      const parsed = parseSteamAppManifestProgress(fs.readFileSync(acfPath, 'utf8'));
      if (parsed && parsed.bytesToDownload > 0) {
        return {
          bytesDownloaded: parsed.bytesDownloaded,
          bytesToDownload: parsed.bytesToDownload,
          percent: parsed.percent,
          diskBytes: parsed.bytesDownloaded,
          source: 'acf',
        };
      }
    } catch {
      // ignore mid-write read errors
    }
  }

  const diskBytes = measureDirBytesShallow(installDir, 4);
  return {
    bytesDownloaded: diskBytes,
    bytesToDownload: 0,
    percent: null,
    diskBytes,
    source: 'disk',
  };
}
