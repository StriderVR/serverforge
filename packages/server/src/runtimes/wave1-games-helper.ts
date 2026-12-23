import fs from 'node:fs';
import path from 'node:path';
import type { ServerInstance } from '@serverforge/shared';
import type { SteamNativeLaunchPlan } from './steamcmd-helper.js';
import { writeTerrariaServerConfigTxt } from './terraria-helper.js';

function cleanLine(val: unknown): string {
  return String(val ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function readJsonObj(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // overwrite malformed JSON cleanly
  }
  return {};
}

function writeAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function writeJsonAtomic(filePath: string, data: Record<string, unknown>): void {
  writeAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function writeTheForestServerCfg(serverDir: string, instance: ServerInstance): string {
  const cfgPath = path.join(serverDir, 'Server.cfg');
  fs.mkdirSync(path.join(serverDir, 'Saves'), { recursive: true });
  const cfg = instance.config ?? {};
  const maxPlayers = Math.max(1, Math.min(32, Math.round(Number(cfg.MAX_PLAYERS ?? 8) || 8)));
  const saveSlot = Math.max(1, Math.min(5, Math.round(Number(cfg.SAVE_SLOT ?? 1) || 1)));
  const difficulty = cleanLine(cfg.DIFFICULTY ?? 'Normal') || 'Normal';
  const boolFlag = (val: unknown, fallback: boolean) => ((val === undefined ? fallback : Boolean(val)) ? 'on' : 'off');

  const lines = [
    'serverIP 0.0.0.0',
    `serverSteamPort ${instance.ports.steam ?? 8766}`,
    `serverGamePort ${instance.ports.game ?? 27015}`,
    `serverQueryPort ${instance.ports.query ?? 27016}`,
    `serverName ${cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge The Forest')}`,
    `serverPlayers ${maxPlayers}`,
    'enableVAC on',
    `serverPassword ${cleanLine(cfg.SERVER_PASSWORD ?? '')}`,
    `serverPasswordAdmin ${cleanLine(cfg.ADMIN_PASSWORD ?? '')}`,
    `difficulty ${difficulty}`,
    'initType Continue',
    `slot ${saveSlot}`,
    'showLogs on',
    'veganMode off',
    'vegetarianMode off',
    'resetHolesMode off',
    `treeRegrowMode ${boolFlag(cfg.TREE_REGROW, false)}`,
    `allowBuildingDestruction ${boolFlag(cfg.ALLOW_BUILDING_DESTRUCTION, true)}`,
  ];
  writeAtomic(cfgPath, `${lines.join('\n')}\n`);
  return cfgPath;
}

export function writeSonsOfTheForestConfig(serverDir: string, instance: ServerInstance): string {
  const userDataDir = path.join(serverDir, 'userdata');
  fs.mkdirSync(path.join(userDataDir, 'Saves'), { recursive: true });
  const cfgPath = path.join(userDataDir, 'dedicatedserver.cfg');
  const existing = readJsonObj(cfgPath);
  const cfg = instance.config ?? {};

  const merged: Record<string, unknown> = {
    ...existing,
    IpAddress: '0.0.0.0',
    GamePort: instance.ports.game ?? 8766,
    QueryPort: instance.ports.query ?? 27016,
    BlobSyncPort: instance.ports.blob ?? 9700,
    ServerName: cleanLine(cfg.SERVER_NAME ?? existing.ServerName ?? instance.name ?? 'ServerForge Sons Of The Forest'),
    MaxPlayers: Math.max(1, Math.min(8, Math.round(Number(cfg.MAX_PLAYERS ?? existing.MaxPlayers ?? 8) || 8))),
    Password: cleanLine(cfg.SERVER_PASSWORD ?? existing.Password ?? ''),
    LanOnly: Boolean(cfg.LAN_ONLY ?? existing.LanOnly ?? false),
    SaveSlot: Math.max(1, Math.min(5, Math.round(Number(cfg.SAVE_SLOT ?? existing.SaveSlot ?? 1) || 1))),
    SaveMode: cleanLine(cfg.SAVE_MODE ?? existing.SaveMode ?? 'Continue') || 'Continue',
    GameMode: cleanLine(cfg.GAME_MODE ?? existing.GameMode ?? 'Normal') || 'Normal',
  };
  writeJsonAtomic(cfgPath, merged);

  const ownerIds = cleanLine(cfg.OWNER_STEAM_IDS ?? '');
  if (ownerIds) {
    const ids = ownerIds
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter((s) => /^\d{17}$/.test(s));
    if (ids.length > 0) {
      writeAtomic(path.join(userDataDir, 'ownerswhitelist.txt'), `${ids.join('\n')}\n`);
    }
  }
  return cfgPath;
}

export function writeEnshroudedConfig(serverDir: string, instance: ServerInstance): string {
  const cfgPath = path.join(serverDir, 'enshrouded_server.json');
  const existing = readJsonObj(cfgPath);
  const cfg = instance.config ?? {};

  const existingGroups = Array.isArray(existing.userGroups) ? existing.userGroups : null;
  const adminPw = cleanLine(cfg.ADMIN_PASSWORD ?? '');
  const joinPw = cleanLine(cfg.SERVER_PASSWORD ?? '');
  const defaultGroups = [
    {
      name: 'Admin',
      password: adminPw || joinPw,
      canKickBan: true,
      canAccessInventories: true,
      canEditBase: true,
      canExtendBase: true,
      reservedSlots: 1,
    },
    {
      name: 'Friend',
      password: joinPw,
      canKickBan: false,
      canAccessInventories: true,
      canEditBase: true,
      canExtendBase: true,
      reservedSlots: 0,
    },
  ];

  const merged: Record<string, unknown> = {
    ...existing,
    name: cleanLine(cfg.SERVER_NAME ?? existing.name ?? instance.name ?? 'ServerForge Enshrouded'),
    saveDirectory: './savegame',
    logDirectory: './logs',
    ip: '0.0.0.0',
    queryPort: instance.ports.query ?? 15637,
    slotCount: Math.max(1, Math.min(16, Math.round(Number(cfg.MAX_PLAYERS ?? existing.slotCount ?? 16) || 16))),
    enableVoiceChat: Boolean(cfg.ENABLE_VOICE_CHAT ?? existing.enableVoiceChat ?? false),
    enableTextChat: Boolean(cfg.ENABLE_TEXT_CHAT ?? existing.enableTextChat ?? true),
    gameSettingsPreset: cleanLine(cfg.GAME_PRESET ?? existing.gameSettingsPreset ?? 'Default') || 'Default',
    userGroups: existingGroups ?? defaultGroups,
  };
  writeJsonAtomic(cfgPath, merged);
  return cfgPath;
}

export function writeDragonwildsConfig(
  serverDir: string,
  instance: ServerInstance,
  platform: NodeJS.Platform = process.platform
): { path: string; missingOwnerId: boolean } {
  const platSubdir = platform === 'win32' ? 'WindowsServer' : 'LinuxServer';
  const cfgPath = path.join(serverDir, 'RSDragonwilds', 'Saved', 'Config', platSubdir, 'DedicatedServer.ini');
  const cfg = instance.config ?? {};

  const ownerId = cleanLine(cfg.OWNER_ID ?? '');
  const serverName = cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Dragonwilds');
  const worldName = cleanLine(cfg.WORLD_NAME ?? 'Ashenfall') || 'Ashenfall';
  const maxPlayers = Math.max(1, Math.min(6, Math.round(Number(cfg.MAX_PLAYERS ?? 6) || 6)));
  const adminPassword = cleanLine(cfg.ADMIN_PASSWORD ?? '');
  const worldPassword = cleanLine(cfg.WORLD_PASSWORD ?? '');

  const lines = [
    '[DedicatedServer]',
    `OwnerId=${ownerId}`,
    `ServerName=${serverName}`,
    `DefaultWorldName=${worldName}`,
    `MaxPlayers=${maxPlayers}`,
    `AdminPassword=${adminPassword}`,
    `WorldPassword=${worldPassword}`,
  ];
  writeAtomic(cfgPath, `${lines.join('\n')}\n`);
  return { path: cfgPath, missingOwnerId: ownerId.length === 0 };
}

export function writeCoreKeeperConfig(contentDir: string, instance: ServerInstance): string {
  const cfgPath = path.join(contentDir, 'ServerConfig.json');
  const existing = readJsonObj(cfgPath);
  const cfg = instance.config ?? {};

  const merged: Record<string, unknown> = {
    ...existing,
    gameId: cleanLine(cfg.GAME_ID ?? existing.gameId ?? ''),
    world: Math.max(0, Math.round(Number(cfg.WORLD_INDEX ?? existing.world ?? 0) || 0)),
    worldName: cleanLine(cfg.WORLD_NAME ?? existing.worldName ?? instance.name ?? 'Core Keeper World'),
    worldSeed: cleanLine(cfg.WORLD_SEED ?? existing.worldSeed ?? ''),
    worldMode: Math.max(0, Math.min(4, Math.round(Number(cfg.WORLD_MODE ?? existing.worldMode ?? 0) || 0))),
    maxNumberPlayers: Math.max(
      1,
      Math.min(100, Math.round(Number(cfg.MAX_PLAYERS ?? existing.maxNumberPlayers ?? 8) || 8))
    ),
    seasonOverride: Math.round(Number(cfg.SEASON ?? existing.seasonOverride ?? -1)),
    password: cleanLine(cfg.PASSWORD ?? existing.password ?? ''),
  };
  writeJsonAtomic(cfgPath, merged);
  return cfgPath;
}

export function writeEcoNetworkConfig(contentDir: string, instance: ServerInstance): string {
  const cfgPath = path.join(contentDir, 'Configs', 'Network.eco');
  const existing = readJsonObj(cfgPath);
  const cfg = instance.config ?? {};

  const merged: Record<string, unknown> = {
    ...existing,
    Description: cleanLine(cfg.SERVER_NAME ?? existing.Description ?? instance.name ?? 'ServerForge Eco'),
    PublicServer: Boolean(cfg.PUBLIC_SERVER ?? existing.PublicServer ?? false),
    Password: cleanLine(cfg.SERVER_PASSWORD ?? existing.Password ?? ''),
    GameServerPort: instance.ports.game ?? 3000,
    WebServerPort: instance.ports.web ?? 3001,
    RconServerPort: instance.ports.rcon ?? 3002,
    RconIPAddress: '127.0.0.1',
    RconPassword: cleanLine(cfg.RCON_PASSWORD ?? existing.RconPassword ?? ''),
  };
  writeJsonAtomic(cfgPath, merged);
  return cfgPath;
}

/**
 * Syncs config files and builds the native launch plan for Wave 1 SteamCMD game templates.
 * Returns `null` if `templateId` is not a Wave 1 SteamCMD template.
 */
export function prepareWave1NativeLaunch(
  templateId: string,
  serverDir: string,
  instance: ServerInstance,
  onLog: (line: string) => void,
  platform: NodeJS.Platform = process.platform
): SteamNativeLaunchPlan | null {
  const isWin = platform === 'win32';

  if (templateId === 'the-forest') {
    const cfgPath = writeTheForestServerCfg(serverDir, instance);
    onLog('[The Forest] Synced Server.cfg.');
    return {
      exe: path.join(serverDir, 'TheForestDedicatedServer.exe'),
      args: ['-batchmode', '-nographics', '-configfilepath', cfgPath, '-savefolderpath', path.join(serverDir, 'Saves')],
    };
  }

  if (templateId === 'sons-of-the-forest') {
    writeSonsOfTheForestConfig(serverDir, instance);
    onLog('[Sons Of The Forest] Synced userdata/dedicatedserver.cfg.');
    return {
      exe: path.join(serverDir, 'SonsOfTheForestDS.exe'),
      args: ['-userdatapath', path.join(serverDir, 'userdata')],
    };
  }

  if (templateId === 'enshrouded') {
    writeEnshroudedConfig(serverDir, instance);
    onLog('[Enshrouded] Synced enshrouded_server.json.');
    return { exe: path.join(serverDir, 'enshrouded_server.exe'), args: [] };
  }

  if (templateId === 'runescape-dragonwilds') {
    const { missingOwnerId } = writeDragonwildsConfig(serverDir, instance, platform);
    onLog('[RuneScape: Dragonwilds] Synced DedicatedServer.ini.');
    if (missingOwnerId) {
      onLog(
        '[RuneScape: Dragonwilds] WARNING: OwnerId is blank. Set your in-game Player ID in Game Settings -> DedicatedServer.ini before players can join.'
      );
    }
    const relExe = isWin
      ? path.join('RSDragonwilds', 'Binaries', 'Win64', 'RSDragonwildsServer-Win64-Shipping.exe')
      : path.join('RSDragonwilds', 'Binaries', 'Linux', 'RSDragonwildsServer-Linux-Shipping');
    return {
      exe: path.join(serverDir, relExe),
      args: [`-port=${instance.ports.game ?? 7777}`, '-log'],
    };
  }

  if (templateId === 'core-keeper') {
    writeCoreKeeperConfig(serverDir, instance);
    onLog('[Core Keeper] Synced ServerConfig.json.');
    return {
      exe: path.join(serverDir, isWin ? 'CoreKeeperServer.exe' : 'CoreKeeperServer'),
      args: ['-batchmode', '-logfile', 'CoreKeeperServerLog.txt', '-datapath', serverDir],
    };
  }

  if (templateId === 'tmodloader') {
    const cfgPath = writeTerrariaServerConfigTxt(serverDir, instance);
    onLog('[tModLoader] Synced serverconfig.txt.');
    return {
      exe: path.join(serverDir, isWin ? 'start-tModLoaderServer.bat' : 'start-tModLoaderServer.sh'),
      args: ['-config', cfgPath, '-nosteam'],
    };
  }

  if (templateId === 'eco') {
    writeEcoNetworkConfig(serverDir, instance);
    onLog('[Eco] Synced Configs/Network.eco (RCON bound to 127.0.0.1).');
    const token = cleanLine(instance.config.ECO_USER_TOKEN ?? '');
    return {
      exe: path.join(serverDir, isWin ? 'EcoServer.exe' : 'EcoServer'),
      args: token ? [`-userToken=${token}`] : [],
    };
  }

  return null;
}

/**
 * Syncs host-mounted config files before booting Docker containers for Wave 1 games.
 * Returns `true` if handled.
 */
export function prepareWave1DockerFiles(
  templateId: string,
  instanceDir: string,
  instance: ServerInstance,
  onLog: (line: string) => void
): boolean {
  const dataDir = path.join(instanceDir, 'data');

  if (templateId === 'core-keeper') {
    writeCoreKeeperConfig(dataDir, instance);
    onLog('[Core Keeper] Synced ServerConfig.json for Docker.');
    return true;
  }
  if (templateId === 'eco') {
    writeEcoNetworkConfig(dataDir, instance);
    onLog('[Eco] Synced Configs/Network.eco for Docker (RCON bound to 127.0.0.1).');
    return true;
  }
  if (templateId === 'terraria') {
    writeTerrariaServerConfigTxt(dataDir, instance, { worldPathPrefix: '/world' });
    onLog('[Terraria] Synced serverconfig.txt for Docker.');
    return true;
  }
  if (templateId === 'tmodloader') {
    writeTerrariaServerConfigTxt(dataDir, instance, {
      worldPathPrefix: '/root/.local/share/Terraria/tModLoader/Worlds',
    });
    onLog('[tModLoader] Synced serverconfig.txt for Docker.');
    return true;
  }

  return false;
}
