import fs from 'node:fs';
import path from 'node:path';
import type {
  MinecraftPropertiesResponse,
  MinecraftWorldDimensionInfo,
  MinecraftWorldInfoResponse,
  MinecraftWorldRegenScope,
  ServerInstance,
} from '@serverforge/shared';
import { resolveSandboxedPath } from './file-service.js';
import { parsePropertiesFile } from './import-service.js';

export const MANAGED_MINECRAFT_PROPERTY_KEYS = [
  'server-port',
  'rcon.port',
  'rcon.password',
  'enable-rcon',
] as const;

const MANAGED_KEY_SET = new Set<string>(MANAGED_MINECRAFT_PROPERTY_KEYS);

export function isMinecraftInstance(instance: Pick<ServerInstance, 'gameId' | 'config'>): boolean {
  return (
    instance.gameId === 'minecraft' ||
    instance.gameId === 'minecraft-curseforge' ||
    instance.gameId === 'minecraft-modrinth' ||
    instance.gameId === 'minecraft-custom' ||
    'SERVER_TYPE' in instance.config ||
    'CF_SLUG' in instance.config ||
    'MR_PROJECT_ID' in instance.config ||
    'CUSTOM_PACK_SOURCE' in instance.config
  );
}

/**
 * Updates `server.properties` text in-place, preserving comments, blank lines,
 * key ordering, and unknown/mod-added keys.
 */
export function updatePropertiesContentPreservingComments(
  existingContent: string,
  updates: Record<string, string>,
  options?: { allowManagedOverride?: boolean }
): string {
  const allowManaged = Boolean(options?.allowManagedOverride);
  const filteredUpdates: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(updates)) {
    const key = rawKey.trim();
    if (!key || key.includes('\n') || key.includes('\r') || key.includes('=')) continue;
    if (!allowManaged && MANAGED_KEY_SET.has(key)) continue;
    const cleanVal = String(rawVal ?? '').replace(/[\r\n]+/g, ' ');
    filteredUpdates[key] = cleanVal;
  }

  const hasContent = existingContent.length > 0;
  const lines = hasContent ? existingContent.split(/\r?\n/) : ['#Minecraft server properties'];
  const seen = new Set<string>();

  const out = lines.map((line) => {
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) return line;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) return line;
    const key = line.slice(0, eqIdx).trim();
    if (key in filteredUpdates) {
      seen.add(key);
      return `${key}=${filteredUpdates[key]}`;
    }
    return line;
  });

  // Trim trailing blank lines before appending newly added keys
  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }

  for (const [key, value] of Object.entries(filteredUpdates)) {
    if (!seen.has(key)) {
      out.push(`${key}=${value}`);
    }
  }

  return `${out.join('\n')}\n`;
}

export function buildDefaultMinecraftProperties(instance: ServerInstance): Record<string, string> {
  return {
    motd: String(instance.config.MOTD ?? `${instance.name} — ServerForge`),
    gamemode: String(instance.config.GAMEMODE ?? 'survival'),
    difficulty: String(instance.config.DIFFICULTY ?? 'normal'),
    hardcore: 'false',
    pvp: 'true',
    'force-gamemode': 'false',
    'allow-flight': 'true',
    'allow-nether': 'true',
    'enable-command-block': 'false',
    'spawn-monsters': 'true',
    'spawn-animals': 'true',
    'spawn-npcs': 'true',
    'level-name': 'world',
    'level-seed': '',
    'max-players': String(instance.config.MAX_PLAYERS ?? 10),
    'spawn-protection': '16',
    'online-mode': String(instance.config.ONLINE_MODE ?? true),
    'white-list': 'false',
    'enforce-whitelist': 'false',
    'view-distance': String(instance.config.VIEW_DISTANCE ?? 10),
    'simulation-distance': '10',
    'max-tick-time': '60000',
    'entity-broadcast-range-percentage': '100',
    'server-port': String(instance.ports.game ?? 25565),
    'enable-rcon': 'true',
    'rcon.port': String(instance.ports.rcon ?? 25575),
    'rcon.password': String(instance.config.RCON_PASSWORD ?? ''),
  };
}

export class MinecraftPropertiesService {
  read(serverDir: string, instance: ServerInstance): MinecraftPropertiesResponse {
    const propsPath = path.join(serverDir, 'server.properties');
    const exists = fs.existsSync(propsPath);
    const rawContent = exists ? fs.readFileSync(propsPath, 'utf8') : '';
    const properties = exists ? parsePropertiesFile(rawContent) : {};

    return {
      exists,
      path: 'server.properties',
      properties,
      rawContent,
      managedKeys: [...MANAGED_MINECRAFT_PROPERTY_KEYS],
      restartRequired: instance.status === 'running',
    };
  }

  write(
    serverDir: string,
    instance: ServerInstance,
    input: {
      properties?: Record<string, string>;
      rawContent?: string;
      createIfMissing?: boolean;
      allowManagedOverride?: boolean;
    }
  ): MinecraftPropertiesResponse {
    fs.mkdirSync(serverDir, { recursive: true });
    const propsPath = path.join(serverDir, 'server.properties');
    const exists = fs.existsSync(propsPath);

    if (!exists && !input.createIfMissing && input.rawContent === undefined) {
      throw new Error(
        'server.properties does not exist yet. Start the server once or click "Create Default server.properties".'
      );
    }

    let nextContent: string;
    if (typeof input.rawContent === 'string') {
      // If raw edit is submitted without allowManagedOverride, preserve ServerForge-managed keys safely
      if (!input.allowManagedOverride) {
        const existingManaged = exists
          ? parsePropertiesFile(fs.readFileSync(propsPath, 'utf8'))
          : buildDefaultMinecraftProperties(instance);
        const lockedValues: Record<string, string> = {};
        for (const key of MANAGED_MINECRAFT_PROPERTY_KEYS) {
          if (existingManaged[key] !== undefined) {
            lockedValues[key] = existingManaged[key];
          }
        }
        nextContent = updatePropertiesContentPreservingComments(input.rawContent, lockedValues, {
          allowManagedOverride: true,
        });
      } else {
        nextContent = input.rawContent.endsWith('\n') ? input.rawContent : `${input.rawContent}\n`;
      }
    } else {
      const baseContent = exists
        ? fs.readFileSync(propsPath, 'utf8')
        : updatePropertiesContentPreservingComments('', buildDefaultMinecraftProperties(instance), {
            allowManagedOverride: true,
          });
      nextContent = updatePropertiesContentPreservingComments(baseContent, input.properties ?? {}, {
        allowManagedOverride: Boolean(input.allowManagedOverride),
      });
    }

    fs.writeFileSync(propsPath, nextContent, 'utf8');
    return this.read(serverDir, instance);
  }
}

/**
 * Safely resolves `level-name` from `<serverDir>/server.properties`,
 * strictly sandboxed inside `serverDir` (fallback: `'world'`).
 */
export function resolveSafeMinecraftLevelName(serverDir: string): string {
  const propsPath = path.join(serverDir, 'server.properties');
  let rawLevelName = '';
  if (fs.existsSync(propsPath)) {
    try {
      const props = parsePropertiesFile(fs.readFileSync(propsPath, 'utf8'));
      rawLevelName = String(props['level-name'] ?? '').trim();
    } catch {
      rawLevelName = '';
    }
  }

  if (!rawLevelName) return 'world';
  if (rawLevelName.includes('\0') || rawLevelName.includes(':') || path.isAbsolute(rawLevelName)) {
    return 'world';
  }

  const normalized = rawLevelName.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized === '.' || normalized === '..') {
    return 'world';
  }
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..')) {
    return 'world';
  }

  try {
    const resolved = resolveSandboxedPath(serverDir, normalized);
    if (!resolved.relPosix || resolved.relPosix === '.' || resolved.relPosix.includes('..')) {
      return 'world';
    }
    return resolved.relPosix;
  } catch {
    return 'world';
  }
}

/**
 * Computes recursive directory size without following symlinks and safely
 * ignoring vanished or unreadable entries.
 */
export function getSafeDirSizeBytes(dirPath: string): number {
  let total = 0;
  try {
    const rootStat = fs.lstatSync(dirPath);
    if (rootStat.isSymbolicLink()) return 0;
    if (rootStat.isFile()) return rootStat.size;
    if (!rootStat.isDirectory()) return 0;

    const stack: string[] = [dirPath];
    while (stack.length > 0) {
      const current = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        try {
          const st = fs.lstatSync(full);
          if (st.isSymbolicLink()) continue;
          if (st.isFile()) {
            total += st.size;
          } else if (st.isDirectory()) {
            stack.push(full);
          }
        } catch {
          // ignore ENOENT / EACCES
        }
      }
    }
  } catch {
    return 0;
  }
  return total;
}

export function inspectMinecraftWorld(serverDir: string, instance: ServerInstance): MinecraftWorldInfoResponse {
  const worldName = resolveSafeMinecraftLevelName(serverDir);
  const propsPath = path.join(serverDir, 'server.properties');
  let currentSeed = '';
  if (fs.existsSync(propsPath)) {
    try {
      const props = parsePropertiesFile(fs.readFileSync(propsPath, 'utf8'));
      currentSeed = props['level-seed'] ?? '';
    } catch {
      currentSeed = '';
    }
  }

  const inspectRelDir = (relPath: string): { path: string; sizeBytes: number } | null => {
    try {
      const { absPath, relPosix } = resolveSandboxedPath(serverDir, relPath);
      if (!relPosix || relPosix === '.' || !fs.existsSync(absPath)) return null;
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      return { path: relPosix, sizeBytes: getSafeDirSizeBytes(absPath) };
    } catch {
      return null;
    }
  };

  const inspectDimension = (candidates: string[]): MinecraftWorldDimensionInfo => {
    const paths: string[] = [];
    let sizeBytes = 0;
    for (const rel of candidates) {
      const hit = inspectRelDir(rel);
      if (hit) {
        paths.push(hit.path);
        sizeBytes += hit.sizeBytes;
      }
    }
    return {
      exists: paths.length > 0,
      paths,
      sizeBytes,
    };
  };

  const overworld = inspectDimension([worldName]);
  const nether = inspectDimension([`${worldName}/DIM-1`, `${worldName}_nether`]);
  const end = inspectDimension([`${worldName}/DIM1`, `${worldName}_the_end`]);

  // Sum overworld root plus separate Paper/Bukkit nether & end dirs to avoid double-counting DIM-1 / DIM1
  const paperNetherHit = inspectRelDir(`${worldName}_nether`);
  const paperEndHit = inspectRelDir(`${worldName}_the_end`);
  const totalSizeBytes =
    overworld.sizeBytes + (paperNetherHit?.sizeBytes ?? 0) + (paperEndHit?.sizeBytes ?? 0);

  return {
    worldName,
    currentSeed,
    exists: overworld.exists || nether.exists || end.exists,
    totalSizeBytes,
    dimensions: {
      overworld,
      nether,
      end,
    },
    isRunning: instance.status === 'running',
  };
}

/**
 * Removes target Minecraft world or dimension directories while preserving mods, plugins,
 * configs, server.properties, playerlists, and (on full reset) `<worldName>/datapacks/`.
 */
export function wipeMinecraftWorldFiles(
  serverDir: string,
  scope: MinecraftWorldRegenScope
): { worldName: string; removedPaths: string[]; preservedDatapacks: boolean } {
  const worldName = resolveSafeMinecraftLevelName(serverDir);
  const removedPaths: string[] = [];
  let preservedDatapacks = false;
  const rootResolved = path.resolve(serverDir);

  const safeRemoveRel = (relPath: string): string | null => {
    try {
      const { absPath, relPosix } = resolveSandboxedPath(serverDir, relPath);
      if (!relPosix || relPosix === '.' || absPath === rootResolved) return null;
      if (!fs.existsSync(absPath)) return null;
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink()) return null;
      fs.rmSync(absPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      return relPosix;
    } catch {
      return null;
    }
  };

  if (scope === 'full') {
    let handledPrimary = false;
    try {
      const { absPath: worldAbs, relPosix: worldRel } = resolveSandboxedPath(serverDir, worldName);
      if (worldRel && worldRel !== '.' && worldAbs !== rootResolved && fs.existsSync(worldAbs)) {
        const worldStat = fs.lstatSync(worldAbs);
        if (!worldStat.isSymbolicLink() && worldStat.isDirectory()) {
          const datapacksAbs = path.join(worldAbs, 'datapacks');
          let hasDatapacks = false;
          if (fs.existsSync(datapacksAbs)) {
            const dpStat = fs.lstatSync(datapacksAbs);
            if (!dpStat.isSymbolicLink() && dpStat.isDirectory()) {
              hasDatapacks = fs.readdirSync(datapacksAbs).length > 0;
            }
          }

          if (hasDatapacks) {
            preservedDatapacks = true;
            let removedAnyChild = false;
            for (const entry of fs.readdirSync(worldAbs)) {
              if (entry === 'datapacks') continue;
              const childAbs = path.join(worldAbs, entry);
              fs.rmSync(childAbs, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
              removedAnyChild = true;
            }
            if (removedAnyChild) {
              removedPaths.push(`${worldRel} (datapacks preserved)`);
            }
            handledPrimary = true;
          }
        }
      }
    } catch {
      // fall through to full directory removal
    }

    if (!handledPrimary) {
      const removed = safeRemoveRel(worldName);
      if (removed) removedPaths.push(removed);
    }

    for (const extraRel of [`${worldName}_nether`, `${worldName}_the_end`]) {
      const removed = safeRemoveRel(extraRel);
      if (removed) removedPaths.push(removed);
    }

    return { worldName, removedPaths, preservedDatapacks };
  }

  if (scope === 'nether') {
    for (const rel of [`${worldName}/DIM-1`, `${worldName}_nether`]) {
      const removed = safeRemoveRel(rel);
      if (removed) removedPaths.push(removed);
    }
    return { worldName, removedPaths, preservedDatapacks: false };
  }

  for (const rel of [`${worldName}/DIM1`, `${worldName}_the_end`]) {
    const removed = safeRemoveRel(rel);
    if (removed) removedPaths.push(removed);
  }
  return { worldName, removedPaths, preservedDatapacks: false };
}

