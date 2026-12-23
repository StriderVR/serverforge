import fs from 'node:fs';
import path from 'node:path';
import type { ServerInstance } from '@serverforge/shared';
import { extractZipSafely } from '../services/backup-scheduler.js';

export const DEFAULT_TERRARIA_SERVER_VERSION = '1458';
export const TERRARIA_DOWNLOAD_BASE_URL = 'https://terraria.org';
const ALLOWED_TERRARIA_HOSTS = new Set(['terraria.org', 'www.terraria.org']);
const SAFE_TERRARIA_VER_RE = /^[0-9]{3,5}$/;
const TERRARIA_META_FILE = '.serverforge-terraria.json';

function sanitizeLineValue(val: unknown): string {
  return String(val ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function sanitizeWorldName(raw: unknown): string {
  const clean = sanitizeLineValue(raw).replace(/[\\/:*?"<>|]+/g, '_');
  return clean || 'TerrariaWorld';
}

/**
 * Reads existing `serverconfig.txt` (preserving comments and unknown keys) and merges
 * ServerForge Terraria/tModLoader settings atomically.
 */
export function writeTerrariaServerConfigTxt(
  contentDir: string,
  instance: ServerInstance,
  options: { worldPathPrefix?: string } = {}
): string {
  fs.mkdirSync(contentDir, { recursive: true });
  const worldsDir = path.join(contentDir, 'Worlds');
  fs.mkdirSync(worldsDir, { recursive: true });

  const cfgPath = path.join(contentDir, 'serverconfig.txt');
  const cfg = instance.config ?? {};
  const worldName = sanitizeWorldName(cfg.WORLD_NAME ?? instance.name ?? 'TerrariaWorld');
  const worldFile = options.worldPathPrefix
    ? `${options.worldPathPrefix.replace(/\/+$/, '')}/${worldName}.wld`
    : path.join(worldsDir, `${worldName}.wld`);

  const worldSizeRaw = Number(cfg.WORLD_SIZE ?? 2);
  const worldSize = worldSizeRaw === 1 || worldSizeRaw === 3 ? worldSizeRaw : 2;
  const difficultyRaw = Number(cfg.DIFFICULTY ?? 0);
  const difficulty = [0, 1, 2, 3].includes(difficultyRaw) ? difficultyRaw : 0;
  const maxPlayersRaw = Number(cfg.MAX_PLAYERS ?? 8);
  const maxPlayers = Number.isFinite(maxPlayersRaw) ? Math.max(1, Math.min(255, Math.round(maxPlayersRaw))) : 8;

  const updates: Record<string, string> = {
    world: worldFile,
    worldpath: options.worldPathPrefix ? options.worldPathPrefix.replace(/\/+$/, '') : worldsDir,
    autocreate: String(worldSize),
    worldname: worldName,
    difficulty: String(difficulty),
    maxplayers: String(maxPlayers),
    port: String(instance.ports.game ?? 7777),
    password: sanitizeLineValue(cfg.SERVER_PASSWORD ?? ''),
    motd: sanitizeLineValue(cfg.MOTD ?? 'Hosted on demand via ServerForge'),
    upnp: '0',
    secure: '1',
    npcstream: '60',
  };
  const seed = sanitizeLineValue(cfg.WORLD_SEED ?? '');
  if (seed) {
    updates.seed = seed;
  }

  const existingLines = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8').split(/\r?\n/) : [];
  const seenKeys = new Set<string>();
  const outLines: string[] = [];

  for (const line of existingLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      outLines.push(line);
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      outLines.push(line);
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      outLines.push(`${key}=${updates[key]}`);
      seenKeys.add(key);
    } else {
      outLines.push(line);
    }
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!seenKeys.has(key)) {
      outLines.push(`${key}=${value}`);
    }
  }

  const tmpPath = `${cfgPath}.tmp`;
  fs.writeFileSync(tmpPath, `${outLines.join('\n')}\n`, 'utf8');
  fs.renameSync(tmpPath, cfgPath);
  return cfgPath;
}

function findFileRecursive(rootDir: string, targetFilename: string): string | null {
  if (!fs.existsSync(rootDir)) return null;
  const targetLower = targetFilename.toLowerCase();
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.toLowerCase() === targetLower) {
        return full;
      }
    }
  }
  return null;
}

function assertAllowedTerrariaUrl(rawUrl: string, apiBaseUrl?: string): URL {
  const parsed = new URL(rawUrl);
  const customHost = apiBaseUrl ? new URL(apiBaseUrl).hostname : null;
  const hostAllowed =
    ALLOWED_TERRARIA_HOSTS.has(parsed.hostname) || (customHost !== null && parsed.hostname === customHost);
  if (!hostAllowed) {
    throw new Error(`Refusing to download Terraria server from untrusted host "${parsed.hostname}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== customHost) {
    throw new Error(`Refusing non-HTTPS Terraria download URL "${rawUrl}".`);
  }
  return parsed;
}

export interface InstallTerrariaOptions {
  platform?: NodeJS.Platform;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  forceUpdate?: boolean;
  onLog?: (line: string) => void;
}

/**
 * Downloads and extracts the official Vanilla Terraria dedicated server zip into `<serverDir>/bin`
 * while preserving `Worlds/` and `serverconfig.txt`.
 */
export async function installTerrariaVanillaNative(
  instance: ServerInstance,
  serverDir: string,
  options: InstallTerrariaOptions = {}
): Promise<{ exe: string; args: string[]; version: string }> {
  const platform = options.platform ?? process.platform;
  const fetchImpl = options.fetchImpl ?? fetch;
  const onLog = options.onLog ?? (() => {});

  const rawVersion = String(instance.config.TERRARIA_VERSION ?? DEFAULT_TERRARIA_SERVER_VERSION).trim();
  const version = rawVersion || DEFAULT_TERRARIA_SERVER_VERSION;
  if (!SAFE_TERRARIA_VER_RE.test(version)) {
    throw new Error(`Invalid Terraria server version "${version}". Use digits like 1458 (for 1.4.5.8).`);
  }

  const binDir = path.join(serverDir, 'bin');
  const exeName = platform === 'win32' ? 'TerrariaServer.exe' : 'TerrariaServer.bin.x86_64';
  const metaPath = path.join(serverDir, TERRARIA_META_FILE);
  let installedVersion: string | null = null;
  if (fs.existsSync(metaPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { version?: string };
      installedVersion = typeof parsed.version === 'string' ? parsed.version : null;
    } catch {
      installedVersion = null;
    }
  }

  let exePath = findFileRecursive(binDir, exeName);
  if (options.forceUpdate || !exePath || installedVersion !== version) {
    const base = (options.apiBaseUrl ?? TERRARIA_DOWNLOAD_BASE_URL).replace(/\/+$/, '');
    const url = assertAllowedTerrariaUrl(
      `${base}/api/download/pc-dedicated-server/terraria-server-${version}.zip`,
      options.apiBaseUrl
    );
    onLog(`[Terraria] Downloading official dedicated server zip (build ${version})...`);
    const res = await fetchImpl(url.toString(), {
      headers: { 'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) {
      throw new Error(`Failed to download Terraria server build ${version} (HTTP ${res.status}).`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    fs.mkdirSync(serverDir, { recursive: true });
    const tmpZip = path.join(serverDir, `.tmp-terraria-${Date.now()}.zip`);
    fs.writeFileSync(tmpZip, bytes);
    try {
      fs.rmSync(binDir, { recursive: true, force: true });
      fs.mkdirSync(binDir, { recursive: true });
      extractZipSafely(tmpZip, binDir);
    } finally {
      fs.rmSync(tmpZip, { force: true });
    }
    exePath = findFileRecursive(binDir, exeName);
    if (!exePath) {
      throw new Error(`Extracted Terraria archive, but "${exeName}" was not found in ${binDir}.`);
    }
    if (platform !== 'win32') {
      try {
        fs.chmodSync(exePath, 0o755);
      } catch {
        // ignore chmod errors
      }
    }
    fs.writeFileSync(metaPath, `${JSON.stringify({ version, installedAt: new Date().toISOString() }, null, 2)}\n`);
    onLog(`[Terraria] Installed build ${version} cleanly into ${binDir}.`);
  }

  const cfgPath = writeTerrariaServerConfigTxt(serverDir, instance);
  onLog('[Terraria] Synced serverconfig.txt.');
  return { exe: exePath, args: ['-config', cfgPath], version };
}
