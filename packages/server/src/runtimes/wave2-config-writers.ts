import fs from 'node:fs';
import path from 'node:path';
import type { ServerInstance } from '@serverforge/shared';

function cleanLine(val: unknown): string {
  return String(val ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

export function escapeXml(val: unknown): string {
  return cleanLine(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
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

export function writeAtomic(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
  fs.renameSync(tmpPath, filePath);
}

export function writeJsonAtomic(filePath: string, data: Record<string, unknown>): void {
  writeAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function upsertIniSections(filePath: string, sections: Record<string, Record<string, string>>): string {
  const existingLines = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').split(/\r?\n/) : [];
  const pending = new Map<string, Map<string, string>>();
  for (const [sec, kv] of Object.entries(sections)) {
    pending.set(sec, new Map(Object.entries(kv)));
  }

  const out: string[] = [];
  let currentSection: string | null = null;

  const flushSection = (sec: string | null) => {
    if (!sec) return;
    const rem = pending.get(sec);
    if (!rem || rem.size === 0) return;
    for (const [k, v] of rem.entries()) {
      out.push(`${k}=${v}`);
    }
    rem.clear();
  };

  for (const rawLine of existingLines) {
    const trimmed = rawLine.trim();
    const secMatch = trimmed.match(/^\[(.+)\]$/);
    if (secMatch) {
      flushSection(currentSection);
      currentSection = secMatch[1];
      out.push(rawLine);
      continue;
    }
    if (currentSection && pending.has(currentSection)) {
      const eqIdx = rawLine.indexOf('=');
      if (eqIdx > 0 && !trimmed.startsWith(';') && !trimmed.startsWith('#')) {
        const key = rawLine.slice(0, eqIdx).trim();
        const secMap = pending.get(currentSection)!;
        if (secMap.has(key)) {
          out.push(`${key}=${secMap.get(key)!}`);
          secMap.delete(key);
          continue;
        }
      }
    }
    out.push(rawLine);
  }
  flushSection(currentSection);

  for (const [sec, kv] of pending.entries()) {
    if (kv.size === 0) continue;
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
    out.push(`[${sec}]`);
    for (const [k, v] of kv.entries()) {
      out.push(`${k}=${v}`);
    }
  }

  const content = `${out.join('\n').replace(/\n+$/, '')}\n`;
  writeAtomic(filePath, content);
  return filePath;
}

export function writeAstroColonyConfig(serverDir: string, instance: ServerInstance): string {
  const cfgPath = path.join(serverDir, 'AstroColony', 'Saved', 'Config', 'WindowsServer', 'ServerSettings.ini');
  const cfg = instance.config ?? {};
  const maxPlayers = Math.max(1, Math.min(32, Math.round(Number(cfg.MAX_PLAYERS ?? 8) || 8)));
  const seed = Math.round(Number(cfg.SEED ?? 1000) || 1000);

  return upsertIniSections(cfgPath, {
    '/Script/AstroColony.EHServerSettings': {
      ServerName: cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Astro Colony'),
      MaxPlayers: String(maxPlayers),
      Port: String(instance.ports.game ?? 7777),
      QueryPort: String(instance.ports.query ?? 27015),
      Password: cleanLine(cfg.SERVER_PASSWORD ?? ''),
      AdminPassword: cleanLine(cfg.ADMIN_PASSWORD ?? ''),
      Seed: String(seed),
    },
  });
}

export function writeDstClusterFiles(
  baseDir: string,
  instance: ServerInstance,
  onLog?: (line: string) => void
): { clusterIniPath: string; masterIniPath: string; cavesIniPath: string; tokenPath: string } {
  const clusterDir = path.join(baseDir, 'DoNotStarveTogether', 'Cluster_1');
  const clusterIniPath = path.join(clusterDir, 'cluster.ini');
  const masterIniPath = path.join(clusterDir, 'Master', 'server.ini');
  const cavesIniPath = path.join(clusterDir, 'Caves', 'server.ini');
  const tokenPath = path.join(clusterDir, 'cluster_token.txt');

  const cfg = instance.config ?? {};
  const maxPlayers = Math.max(1, Math.min(64, Math.round(Number(cfg.MAX_PLAYERS ?? 6) || 6)));
  const pvp = Boolean(cfg.PVP ?? false);
  const gamePort = instance.ports.game ?? 10999;
  const cavesPort = instance.ports.caves ?? 10998;

  upsertIniSections(clusterIniPath, {
    GAMEPLAY: {
      game_mode: cleanLine(cfg.GAME_MODE ?? 'survival') || 'survival',
      max_players: String(maxPlayers),
      pvp: pvp ? 'true' : 'false',
      pause_when_empty: 'true',
    },
    NETWORK: {
      cluster_name: cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge DST'),
      cluster_description: cleanLine(cfg.SERVER_DESCRIPTION ?? 'Hosted with ServerForge'),
      cluster_intention: cleanLine(cfg.CLUSTER_INTENTION ?? 'cooperative') || 'cooperative',
      cluster_password: cleanLine(cfg.SERVER_PASSWORD ?? ''),
      lan_only_cluster: 'false',
      offline_cluster: 'false',
    },
    SHARD: {
      shard_enabled: 'true',
      bind_ip: '127.0.0.1',
      master_ip: '127.0.0.1',
      master_port: '10888',
      cluster_key: 'serverforge-cluster',
    },
  });

  upsertIniSections(masterIniPath, {
    NETWORK: { server_port: String(gamePort) },
    SHARD: { is_master: 'true', name: 'Master' },
  });
  upsertIniSections(cavesIniPath, {
    NETWORK: { server_port: String(cavesPort) },
    SHARD: { is_master: 'false', name: 'Caves' },
  });

  const clusterToken = cleanLine(cfg.CLUSTER_TOKEN ?? '');
  if (clusterToken) {
    writeAtomic(tokenPath, `${clusterToken}\n`, 0o600);
  } else {
    onLog?.(
      "[Don't Starve Together] Warning: CLUSTER_TOKEN is blank — generate a free Klei token at accounts.klei.com and save it in Server Configuration."
    );
  }

  return { clusterIniPath, masterIniPath, cavesIniPath, tokenPath };
}

export function writeBarotraumaServerSettingsXml(serverDir: string, instance: ServerInstance): string {
  const cfgPath = path.join(serverDir, 'serversettings.xml');
  const cfg = instance.config ?? {};
  const maxPlayers = Math.max(1, Math.min(16, Math.round(Number(cfg.MAX_PLAYERS ?? 8) || 8)));
  const difficulty = Math.max(0, Math.min(100, Math.round(Number(cfg.DIFFICULTY ?? 35) || 35)));
  const isPublic = Boolean(cfg.PUBLIC_SERVER ?? false);
  const karmaEnabled = cfg.KARMA_ENABLED === undefined ? true : Boolean(cfg.KARMA_ENABLED);

  const attrs = [
    `name="${escapeXml(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Submarine')}"`,
    `servermessage="${escapeXml(cfg.SERVER_MESSAGE ?? 'Welcome aboard!')}"`,
    `port="${instance.ports.game ?? 27015}"`,
    `queryport="${instance.ports.query ?? 27016}"`,
    `maxplayers="${maxPlayers}"`,
    `public="${isPublic ? 'true' : 'false'}"`,
    `password="${escapeXml(cfg.SERVER_PASSWORD ?? '')}"`,
    `gamemode="${escapeXml(cfg.GAME_MODE ?? 'Campaign')}"`,
    `difficulty="${difficulty}"`,
    `karmaenabled="${karmaEnabled ? 'true' : 'false'}"`,
    `traitors="${escapeXml(cfg.TRAITORS_ENABLED ?? 'No')}"`,
  ];

  const xml = `<?xml version="1.0" encoding="utf-8"?>\n<serversettings\n  ${attrs.join('\n  ')} />\n`;
  writeAtomic(cfgPath, xml);
  return cfgPath;
}

export function writeIcarusConfig(serverDir: string, instance: ServerInstance): string {
  const cfgPath = path.join(serverDir, 'Icarus', 'Saved', 'Config', 'WindowsServer', 'ServerSettings.ini');
  const cfg = instance.config ?? {};
  const maxPlayers = Math.max(1, Math.min(8, Math.round(Number(cfg.MAX_PLAYERS ?? 8) || 8)));
  const allowLaunch = cfg.ALLOW_NON_ADMINS_LAUNCH === undefined ? true : Boolean(cfg.ALLOW_NON_ADMINS_LAUNCH);
  const shutdownNotJoined = Math.max(0, Math.round(Number(cfg.SHUTDOWN_IF_NOT_JOINED_FOR ?? 0) || 0));
  const shutdownEmpty = Math.max(0, Math.round(Number(cfg.SHUTDOWN_IF_EMPTY_FOR ?? 0) || 0));

  return upsertIniSections(cfgPath, {
    '/Script/Icarus.DedicatedServerSettings': {
      SessionName: cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Icarus'),
      JoinPassword: cleanLine(cfg.JOIN_PASSWORD ?? ''),
      AdminPassword: cleanLine(cfg.ADMIN_PASSWORD ?? ''),
      MaxPlayers: String(maxPlayers),
      LoadProspect: cleanLine(cfg.LOAD_PROSPECT ?? ''),
      CreateProspect: cleanLine(cfg.CREATE_PROSPECT ?? ''),
      AllowNonAdminsToLaunchProspects: allowLaunch ? 'True' : 'False',
      ShutdownIfNotJoinedFor: String(shutdownNotJoined),
      ShutdownIfEmptyFor: String(shutdownEmpty),
    },
  });
}

export function writeArkEvolvedConfig(serverDir: string, instance: ServerInstance): string {
  const cfgPath = path.join(serverDir, 'ShooterGame', 'Saved', 'Config', 'WindowsServer', 'GameUserSettings.ini');
  const cfg = instance.config ?? {};

  return upsertIniSections(cfgPath, {
    ServerSettings: {
      RCONEnabled: 'True',
      RCONPort: String(instance.ports.rcon ?? 27020),
      ServerAdminPassword: cleanLine(cfg.RCON_PASSWORD ?? ''),
      ServerPassword: cleanLine(cfg.SERVER_PASSWORD ?? ''),
      DifficultyOffset: String(Number(cfg.DIFFICULTY_OFFSET ?? 1) || 1),
      XPMultiplier: String(Number(cfg.XP_MULTIPLIER ?? 1) || 1),
      TamingSpeedMultiplier: String(Number(cfg.TAMING_MULTIPLIER ?? 2) || 2),
      HarvestAmountMultiplier: String(Number(cfg.HARVEST_MULTIPLIER ?? 2) || 2),
    },
    SessionSettings: {
      SessionName: cleanLine(cfg.SESSION_NAME ?? instance.name ?? 'ServerForge ARK SE'),
    },
  });
}

export function writeSpaceEngineersConfigXml(serverDir: string, instance: ServerInstance): string {
  const instanceDir = path.join(serverDir, 'Instance');
  const cfgPath = path.join(instanceDir, 'SpaceEngineers-Dedicated.cfg');
  const cfg = instance.config ?? {};
  const maxPlayers = Math.max(1, Math.min(32, Math.round(Number(cfg.MAX_PLAYERS ?? 8) || 8)));
  const autoSave = Math.max(0, Math.min(120, Math.round(Number(cfg.AUTO_SAVE_MINUTES ?? 5) || 5)));
  const pauseEmpty = cfg.PAUSE_WHEN_EMPTY === undefined ? true : Boolean(cfg.PAUSE_WHEN_EMPTY);
  const experimental = Boolean(cfg.EXPERIMENTAL_MODE ?? false);

  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<MyConfigDedicated xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    '  <SessionSettings>',
    `    <GameMode>${escapeXml(cfg.GAME_MODE ?? 'Survival')}</GameMode>`,
    `    <MaxPlayers>${maxPlayers}</MaxPlayers>`,
    `    <AutoSaveInMinutes>${autoSave}</AutoSaveInMinutes>`,
    `    <ExperimentalMode>${experimental ? 'true' : 'false'}</ExperimentalMode>`,
    '  </SessionSettings>',
    `  <ServerName>${escapeXml(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Space Engineers')}</ServerName>`,
    `  <WorldName>${escapeXml(cfg.WORLD_NAME ?? 'Star System')}</WorldName>`,
    '  <IP>0.0.0.0</IP>',
    `  <ServerPort>${instance.ports.game ?? 27016}</ServerPort>`,
    `  <PauseGameWhenEmpty>${pauseEmpty ? 'true' : 'false'}</PauseGameWhenEmpty>`,
    '</MyConfigDedicated>',
    '',
  ].join('\n');

  writeAtomic(cfgPath, xml);
  return cfgPath;
}

export function writeColonySurvivalConfig(serverDir: string, instance: ServerInstance): string {
  const cfgPath = path.join(serverDir, 'gamedata', 'savegames', 'server.json');
  const existing = readJsonObj(cfgPath);
  const cfg = instance.config ?? {};
  const maxPlayers = Math.max(1, Math.min(64, Math.round(Number(cfg.MAX_PLAYERS ?? 10) || 10)));

  const merged: Record<string, unknown> = {
    ...existing,
    ServerName: cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Colony'),
    WorldName: cleanLine(cfg.WORLD_NAME ?? 'ColonyWorld') || 'ColonyWorld',
    MaxPlayerCount: maxPlayers,
    ServerPort: instance.ports.game ?? 27016,
    MonstersEnabled: cfg.MONSTERS_ENABLED === undefined ? true : Boolean(cfg.MONSTERS_ENABLED),
    MonstersDoubled: Boolean(cfg.MONSTERS_DOUBLED ?? false),
    InitialSeed: Math.round(Number(cfg.INITIAL_SEED ?? 12345) || 12345),
    Password: cleanLine(cfg.SERVER_PASSWORD ?? ''),
  };
  writeJsonAtomic(cfgPath, merged);
  return cfgPath;
}

export function writeAstroneerConfigs(
  serverDir: string,
  instance: ServerInstance
): { settingsPath: string; enginePath: string } {
  const cfgDir = path.join(serverDir, 'Astro', 'Saved', 'Config', 'WindowsServer');
  const settingsPath = path.join(cfgDir, 'AstroServerSettings.ini');
  const enginePath = path.join(cfgDir, 'Engine.ini');
  const cfg = instance.config ?? {};
  const gamePort = instance.ports.game ?? 8777;
  const maxPlayers = Math.max(1, Math.min(8, Math.round(Number(cfg.MAX_PLAYERS ?? 8) || 8)));
  const autoSaveInterval = Math.max(60, Math.min(7200, Math.round(Number(cfg.AUTO_SAVE_INTERVAL ?? 900) || 900)));
  const allowEncryption = !Boolean(cfg.DISABLE_ENCRYPTION ?? false);

  upsertIniSections(settingsPath, {
    '/Script/Astro.AstroServerSettings': {
      PublicIP: cleanLine(cfg.PUBLIC_IP ?? ''),
      Port: String(gamePort),
      ServerName: cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Astroneer'),
      MaximumPlayerCount: String(maxPlayers),
      AutoSaveGameInterval: String(autoSaveInterval),
      OwnerName: cleanLine(cfg.OWNER_NAME ?? ''),
      OwnerGuid: cleanLine(cfg.OWNER_GUID ?? ''),
      ServerPassword: cleanLine(cfg.SERVER_PASSWORD ?? ''),
    },
  });

  upsertIniSections(enginePath, {
    URL: { Port: String(gamePort) },
    '/Script/OnlineSubsystemUtils.IpNetDriver': { NetServerMaxTickRate: '30' },
    SystemSettings: { 'net.AllowEncryption': allowEncryption ? 'True' : 'False' },
  });

  return { settingsPath, enginePath };
}

export function writeStarboundConfig(
  serverDir: string,
  instance: ServerInstance,
  options?: { directStorageDir?: string }
): string {
  const storageDir = options?.directStorageDir ?? path.join(serverDir, 'storage');
  const cfgPath = path.join(storageDir, 'starbound_server.config');
  const existing = readJsonObj(cfgPath);
  const cfg = instance.config ?? {};
  const maxPlayers = Math.max(1, Math.min(64, Math.round(Number(cfg.MAX_PLAYERS ?? 8) || 8)));

  const merged: Record<string, unknown> = {
    ...existing,
    serverName: cleanLine(cfg.SERVER_NAME ?? instance.name ?? 'ServerForge Starbound'),
    gameServerBind: '*',
    gameServerPort: instance.ports.game ?? 21025,
    maxPlayers,
    allowAnonymousConnections:
      cfg.ALLOW_ANONYMOUS_CONNECTIONS === undefined ? true : Boolean(cfg.ALLOW_ANONYMOUS_CONNECTIONS),
    allowAdminCommands: cfg.ALLOW_ADMIN_COMMANDS === undefined ? true : Boolean(cfg.ALLOW_ADMIN_COMMANDS),
    allowAssetsMismatch: Boolean(cfg.ALLOW_ASSETS_MISMATCH ?? false),
    rconServerBind: '127.0.0.1',
    runRconServer: false,
  };
  writeJsonAtomic(cfgPath, merged);
  return cfgPath;
}
