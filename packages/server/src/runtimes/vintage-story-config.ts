import fs from 'node:fs';
import path from 'node:path';
import type { ServerInstance } from '@serverforge/shared';

export const VINTAGESTORY_METADATA_FILE = '.serverforge-vintagestory.json';
export const SAFE_VS_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-(?:rc|pre)\.[0-9]+)?$/;

export type VintageStoryChannel = 'stable' | 'unstable';

export interface VintageStoryMetadata {
  installedVersion: string;
  installedAt: string;
  channel: VintageStoryChannel;
  assetName: string;
}

export function readVintageStoryMetadata(contentDir: string): VintageStoryMetadata | null {
  const metaPath = path.join(contentDir, VINTAGESTORY_METADATA_FILE);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<VintageStoryMetadata>;
    if (typeof parsed.installedVersion === 'string' && SAFE_VS_VERSION_RE.test(parsed.installedVersion.trim())) {
      return {
        installedVersion: parsed.installedVersion.trim(),
        installedAt: typeof parsed.installedAt === 'string' ? parsed.installedAt : '',
        channel: parsed.channel === 'unstable' ? 'unstable' : 'stable',
        assetName: typeof parsed.assetName === 'string' ? parsed.assetName : '',
      };
    }
  } catch {
    // Ignore corrupted metadata
  }
  return null;
}

export function writeVintageStoryMetadata(contentDir: string, meta: VintageStoryMetadata): void {
  fs.mkdirSync(contentDir, { recursive: true });
  const metaPath = path.join(contentDir, VINTAGESTORY_METADATA_FILE);
  const tmpPath = `${metaPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, metaPath);
}

function readJsonObjectOrEmpty(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Overwrite malformed JSON cleanly
  }
  return {};
}

function writeJsonAtomic(filePath: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Syncs `serverconfig.json` inside `<contentDir>` while preserving unknown keys,
 * `Roles`, `ModIdBlackList`, and `WorldConfig.WorldConfiguration`.
 * Ensures `WelcomeMessage` is never `null` (which crashes Vintage Story clients).
 */
export function syncVintageStoryServerConfig(
  contentDir: string,
  instance: ServerInstance,
  options: { isDocker?: boolean } = {}
): string {
  fs.mkdirSync(path.join(contentDir, 'Mods'), { recursive: true });
  fs.mkdirSync(path.join(contentDir, 'Saves'), { recursive: true });

  const cfgPath = path.join(contentDir, 'serverconfig.json');
  const existing = readJsonObjectOrEmpty(cfgPath);
  const cfg = instance.config ?? {};

  const serverName = String(
    cfg.SERVER_NAME ?? existing.ServerName ?? instance.name ?? 'ServerForge Vintage Story'
  ).trim();
  const serverDesc = String(cfg.SERVER_DESCRIPTION ?? existing.ServerDescription ?? 'Hosted on demand via ServerForge');
  const rawWelcome = cfg.WELCOME_MESSAGE ?? existing.WelcomeMessage ?? 'Welcome {0}! Survive and build together.';
  const welcomeMessage = rawWelcome == null ? '' : String(rawWelcome);

  const maxClientsRaw = Number(cfg.MAX_PLAYERS ?? existing.MaxClients ?? 16);
  const maxClients = Number.isFinite(maxClientsRaw) ? Math.max(1, Math.min(100, Math.round(maxClientsRaw))) : 16;

  const rawPassword = cfg.SERVER_PASSWORD !== undefined ? String(cfg.SERVER_PASSWORD) : existing.Password;
  const password = typeof rawPassword === 'string' && rawPassword.length > 0 ? rawPassword : null;

  const whitelistRaw = Number(cfg.WHITELIST_MODE ?? existing.WhitelistMode ?? 0);
  const whitelistMode = whitelistRaw === 1 || whitelistRaw === 2 ? whitelistRaw : 0;

  const advertiseServer =
    cfg.ADVERTISE_SERVER !== undefined ? Boolean(cfg.ADVERTISE_SERVER) : Boolean(existing.AdvertiseServer ?? false);

  const existingModPaths = Array.isArray(existing.ModPaths)
    ? existing.ModPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];
  const modPaths = existingModPaths.includes('Mods') ? existingModPaths : ['Mods', ...existingModPaths];

  const existingWorld =
    existing.WorldConfig && typeof existing.WorldConfig === 'object' && !Array.isArray(existing.WorldConfig)
      ? (existing.WorldConfig as Record<string, unknown>)
      : {};

  const rawSeed = cfg.WORLD_SEED !== undefined ? String(cfg.WORLD_SEED).trim() : existingWorld.Seed;
  const seed = typeof rawSeed === 'string' && rawSeed.length > 0 ? rawSeed : null;
  const defaultSaveLoc = options.isDocker
    ? '/gamedata/Saves/default.vcdbs'
    : path.join(contentDir, 'Saves', 'default.vcdbs');

  const merged: Record<string, unknown> = {
    ...existing,
    ServerName: serverName || 'ServerForge Vintage Story',
    ServerDescription: serverDesc,
    WelcomeMessage: welcomeMessage,
    Port: instance.ports.game ?? 42420,
    MaxClients: maxClients,
    Password: password,
    WhitelistMode: whitelistMode,
    AdvertiseServer: advertiseServer,
    Upnp: typeof existing.Upnp === 'boolean' ? existing.Upnp : false,
    VerifyPlayerAuth: typeof existing.VerifyPlayerAuth === 'boolean' ? existing.VerifyPlayerAuth : true,
    DefaultRoleCode: typeof existing.DefaultRoleCode === 'string' ? existing.DefaultRoleCode : 'suplayer',
    AllowPvP: typeof existing.AllowPvP === 'boolean' ? existing.AllowPvP : true,
    AllowFireSpread: typeof existing.AllowFireSpread === 'boolean' ? existing.AllowFireSpread : true,
    AllowFallingBlocks: typeof existing.AllowFallingBlocks === 'boolean' ? existing.AllowFallingBlocks : true,
    PassTimeWhenEmpty: typeof existing.PassTimeWhenEmpty === 'boolean' ? existing.PassTimeWhenEmpty : false,
    AllowCreativeMode: typeof existing.AllowCreativeMode === 'boolean' ? existing.AllowCreativeMode : true,
    MaxChunkRadius: typeof existing.MaxChunkRadius === 'number' ? existing.MaxChunkRadius : 12,
    ModPaths: modPaths,
    WorldConfig: {
      ...existingWorld,
      WorldName: String(cfg.WORLD_NAME ?? existingWorld.WorldName ?? 'Vintage World').trim() || 'Vintage World',
      Seed: seed,
      PlayStyle: String(cfg.PLAY_STYLE ?? existingWorld.PlayStyle ?? 'surviveandbuild'),
      WorldType: typeof existingWorld.WorldType === 'string' ? existingWorld.WorldType : 'standard',
      SaveFileLocation:
        typeof existingWorld.SaveFileLocation === 'string' && existingWorld.SaveFileLocation.trim()
          ? existingWorld.SaveFileLocation
          : defaultSaveLoc,
    },
  };

  writeJsonAtomic(cfgPath, merged);
  return cfgPath;
}
