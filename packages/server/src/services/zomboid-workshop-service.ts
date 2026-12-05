import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ServerInstance,
  ZomboidFetchMissingResponse,
  ZomboidModFormat,
  ZomboidModResolutionSource,
  ZomboidModsResponse,
  ZomboidResolveWorkshopResponse,
  ZomboidSubModEntry,
  ZomboidWorkshopModEntry,
} from '@serverforge/shared';
import { ensureSteamCmd } from '../runtimes/steamcmd-helper.js';

export const ZOMBOID_WORKSHOP_APP_ID = 108600;
const STEAM_GET_COLLECTION_URL =
  'https://api.steampowered.com/ISteamRemoteStorage/GetCollectionDetails/v1/';
const STEAM_GET_PUBLISHED_FILE_URL =
  'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/';
const DEFAULT_VANILLA_MAP = 'Muldraugh, KY';

export type ZomboidSteamCmdRunner = (
  steamCmdBin: string,
  args: string[],
  onLog: (line: string) => void
) => Promise<{ exitCode: number }>;

export interface ZomboidWorkshopServiceOptions {
  fetchImpl?: typeof fetch;
  runSteamCmdImpl?: ZomboidSteamCmdRunner;
  ensureSteamCmdImpl?: typeof ensureSteamCmd;
}

interface SteamPublishedFileDetail {
  publishedfileid: string;
  result?: number;
  title?: string;
  description?: string;
  preview_url?: string;
  file_size?: number | string;
  time_updated?: number;
  consumer_app_id?: number;
}

interface SteamCollectionChild {
  publishedfileid: string;
  sortorder?: number;
  filetype?: number;
}

interface SavedModManifestItem {
  workshopId: string;
  title?: string | null;
  source?: ZomboidModResolutionSource;
  subMods?: Array<{ id: string; enabled: boolean; name?: string | null; mapFolders?: string[] }>;
  mapFolders?: string[];
}

/**
 * Extracts a numeric Steam Workshop PublishedFileId from a URL or bare ID string.
 * Supports:
 * - `https://steamcommunity.com/sharedfiles/filedetails/?id=1234567890`
 * - `https://steamcommunity.com/workshop/filedetails/?id=1234567890`
 * - `steam://url/CommunityFilePage/1234567890`
 * - `1234567890`
 */
export function parseSteamWorkshopInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d{5,15}$/.test(trimmed)) {
    return trimmed;
  }

  const queryMatch = trimmed.match(/[?&]id=(\d{5,15})(?:[&#\s]|$)/i);
  if (queryMatch?.[1]) {
    return queryMatch[1];
  }

  const steamProtoMatch = trimmed.match(/CommunityFilePage\/(\d{5,15})/i);
  if (steamProtoMatch?.[1]) {
    return steamProtoMatch[1];
  }

  return null;
}

/** Strips leading backslashes and whitespace from a single Project Zomboid Mod ID. */
export function normalizeZomboidModId(raw: string): string {
  return raw
    .replace(/[\r\n]/g, '')
    .trim()
    .replace(/^\\+/, '')
    .trim();
}

/** Parses a semicolon-separated `Mods=` or `WorkshopItems=` list into unique cleaned tokens. */
export function splitSemicolonList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(';')) {
    const cleaned = part.replace(/[\r\n]/g, '').trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/** Formats internal Mod IDs for `Mods=` in `<slug>.ini` (Build 42 `\` prefix vs Build 41 bare). */
export function formatZomboidModIds(ids: string[], format: ZomboidModFormat = 'b42'): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const clean = normalizeZomboidModId(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(format === 'b42' ? `\\${clean}` : clean);
  }
  return out.join(';');
}

/** Formats custom map folders for `Map=`, always appending `Muldraugh, KY` last. */
export function formatZomboidMapFolders(customMaps: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of customMaps) {
    const clean = raw.replace(/[\r\n]/g, '').trim();
    if (!clean || clean.toLowerCase() === DEFAULT_VANILLA_MAP.toLowerCase() || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  out.push(DEFAULT_VANILLA_MAP);
  return out.join(';');
}

function stripSteamBbCode(text: string): string {
  return text
    .replace(/\[\/?(?:b|i|u|s|h1|h2|h3|code|quote|spoiler|list|table|tr|th|td|hr|noparse|\*)(?:=[^\]]*)?\]/gi, '')
    .replace(/\[url(?:=[^\]]*)?\](.*?)\[\/url\]/gi, '$1')
    .replace(/\[img\].*?\[\/img\]/gi, '');
}

/**
 * Parses `Mod ID:` and `Map Folder:` annotations commonly embedded in Project Zomboid
 * Steam Workshop item descriptions.
 */
export function parseZomboidDescriptionMetadata(description: string): {
  modIds: string[];
  mapFolders: string[];
} {
  const cleaned = stripSteamBbCode(description || '');
  const modIdSet = new Set<string>();
  const mapFolderSet = new Set<string>();

  const modRegex = /(?:^|\n)\s*Mod\s*ID\s*[:=]\s*([^\r\n]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = modRegex.exec(cleaned)) !== null) {
    const line = match[1].trim();
    for (const token of line.split(/[;,]/)) {
      const candidate = normalizeZomboidModId(token.replace(/\s+\(.*\)$/, ''));
      if (candidate && candidate.length <= 120 && !/^none$/i.test(candidate)) {
        modIdSet.add(candidate);
      }
    }
  }

  const mapRegex = /(?:^|\n)\s*Map\s*Folder\s*[:=]\s*([^\r\n]+)/gi;
  while ((match = mapRegex.exec(cleaned)) !== null) {
    const line = match[1].trim();
    for (const token of line.split(';')) {
      const candidate = token.trim();
      if (
        candidate &&
        candidate.length <= 120 &&
        !/^none$/i.test(candidate) &&
        candidate.toLowerCase() !== DEFAULT_VANILLA_MAP.toLowerCase()
      ) {
        mapFolderSet.add(candidate);
      }
    }
  }

  return {
    modIds: Array.from(modIdSet),
    mapFolders: Array.from(mapFolderSet),
  };
}

export interface OnDiskWorkshopScanResult {
  subMods: ZomboidSubModEntry[];
  mapFolders: string[];
}

function collectFilesNamed(rootDir: string, targetName: string, maxDepth: number): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || !fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) {
        found.push(fullPath);
      } else if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      }
    }
  };
  walk(rootDir, 0);
  return found;
}

function parseModInfoFile(filePath: string): { id: string | null; name: string | null } {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { id: null, name: null };
  }
  let id: string | null = null;
  let name: string | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    const val = line.slice(eqIdx + 1).trim();
    if (key === 'id' && val) id = normalizeZomboidModId(val);
    if (key === 'name' && val) name = val;
  }
  return { id, name };
}

function detectMapFoldersInModRoot(modRootDir: string): string[] {
  const mapFolders = new Set<string>();
  const mapInfoFiles = collectFilesNamed(modRootDir, 'map.info', 5);
  for (const mapInfoPath of mapInfoFiles) {
    const normalized = mapInfoPath.replace(/\\/g, '/');
    const match = normalized.match(/\/media\/maps\/([^/]+)\/map\.info$/i);
    if (match?.[1] && match[1].toLowerCase() !== DEFAULT_VANILLA_MAP.toLowerCase()) {
      mapFolders.add(match[1]);
    }
  }
  return Array.from(mapFolders);
}

/**
 * Scans downloaded Project Zomboid Workshop content on disk
 * (`<serverDir>/steamapps/workshop/content/108600/<workshopId>/mods/.../mod.info`)
 * supporting both Build 42 (`42/mod.info`, `common/mod.info`) and Build 41 (`mod.info`).
 */
export function scanWorkshopModInfoOnDisk(
  serverDir: string,
  workshopIds?: string[]
): Map<string, OnDiskWorkshopScanResult> {
  const result = new Map<string, OnDiskWorkshopScanResult>();
  const contentRoot = path.join(serverDir, 'steamapps', 'workshop', 'content', String(ZOMBOID_WORKSHOP_APP_ID));
  if (!fs.existsSync(contentRoot)) {
    return result;
  }

  let candidateIds: string[];
  if (workshopIds && workshopIds.length > 0) {
    candidateIds = Array.from(new Set(workshopIds.filter((id) => /^\d+$/.test(id))));
  } else {
    try {
      candidateIds = fs
        .readdirSync(contentRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
        .map((d) => d.name);
    } catch {
      return result;
    }
  }

  for (const workshopId of candidateIds) {
    const modsDir = path.join(contentRoot, workshopId, 'mods');
    if (!fs.existsSync(modsDir)) continue;

    let modDirs: fs.Dirent[];
    try {
      modDirs = fs.readdirSync(modsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }

    const subModMap = new Map<string, ZomboidSubModEntry>();
    const allMaps = new Set<string>();

    for (const modDir of modDirs) {
      const modRoot = path.join(modsDir, modDir.name);
      const mapFolders = detectMapFoldersInModRoot(modRoot);
      for (const mf of mapFolders) allMaps.add(mf);

      // Prefer Build 42 mod.info paths before common/ or root mod.info
      const modInfoFiles = collectFilesNamed(modRoot, 'mod.info', 3).sort((a, b) => {
        const aIs42 = /[\\/]42(?:\.\d+)?[\\/]mod\.info$/i.test(a) ? 0 : 1;
        const bIs42 = /[\\/]42(?:\.\d+)?[\\/]mod\.info$/i.test(b) ? 0 : 1;
        return aIs42 - bIs42;
      });

      for (const infoFile of modInfoFiles) {
        const parsed = parseModInfoFile(infoFile);
        if (!parsed.id) continue;
        const existing = subModMap.get(parsed.id);
        if (!existing) {
          subModMap.set(parsed.id, {
            id: parsed.id,
            enabled: true,
            name: parsed.name ?? modDir.name,
            mapFolders,
          });
        } else {
          if (!existing.name && parsed.name) existing.name = parsed.name;
          if (mapFolders.length > 0) {
            existing.mapFolders = Array.from(new Set([...existing.mapFolders, ...mapFolders]));
          }
        }
      }
    }

    if (subModMap.size > 0 || allMaps.size > 0) {
      result.set(workshopId, {
        subMods: Array.from(subModMap.values()),
        mapFolders: Array.from(allMaps),
      });
    }
  }

  return result;
}

function defaultSteamCmdRunner(
  steamCmdBin: string,
  args: string[],
  onLog: (line: string) => void
): Promise<{ exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(steamCmdBin, args, {
      cwd: path.dirname(steamCmdBin),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pipe = (stream: NodeJS.ReadableStream | null) => {
      if (!stream) return;
      let buf = '';
      stream.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n|\r/);
        buf = lines.pop() ?? '';
        for (const l of lines) {
          if (l.trim()) onLog(l.trim());
        }
      });
      stream.on('end', () => {
        if (buf.trim()) onLog(buf.trim());
      });
    };
    pipe(child.stdout);
    pipe(child.stderr);
    child.on('error', reject);
    child.on('close', (code) => resolve({ exitCode: code ?? 1 }));
  });
}

export class ZomboidWorkshopService {
  private readonly fetchImpl: typeof fetch;
  private readonly runSteamCmdImpl: ZomboidSteamCmdRunner;
  private readonly ensureSteamCmdImpl: typeof ensureSteamCmd;

  constructor(options: ZomboidWorkshopServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.runSteamCmdImpl = options.runSteamCmdImpl ?? defaultSteamCmdRunner;
    this.ensureSteamCmdImpl = options.ensureSteamCmdImpl ?? ensureSteamCmd;
  }

  private async fetchCollectionDetails(collectionId: string): Promise<{
    exists: boolean;
    childIds: string[];
  }> {
    const params = new URLSearchParams();
    params.set('collectioncount', '1');
    params.set('publishedfileids[0]', collectionId);

    const res = await this.fetchImpl(STEAM_GET_COLLECTION_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    if (!res.ok) {
      throw new Error(`Steam Workshop Collection API returned HTTP ${res.status}.`);
    }
    const data = (await res.json()) as {
      response?: {
        collectiondetails?: Array<{
          publishedfileid?: string;
          result?: number;
          children?: SteamCollectionChild[];
        }>;
      };
    };

    const details = data.response?.collectiondetails?.[0];
    if (!details || details.result !== 1 || !Array.isArray(details.children) || details.children.length === 0) {
      return { exists: false, childIds: [] };
    }

    const sorted = [...details.children].sort((a, b) => (a.sortorder ?? 0) - (b.sortorder ?? 0));
    const childIds = sorted
      .map((c) => String(c.publishedfileid ?? '').trim())
      .filter((id) => /^\d+$/.test(id));
    return { exists: childIds.length > 0, childIds };
  }

  async fetchPublishedFileDetails(ids: string[]): Promise<Map<string, SteamPublishedFileDetail>> {
    const map = new Map<string, SteamPublishedFileDetail>();
    const unique = Array.from(new Set(ids.filter((id) => /^\d+$/.test(id))));
    const chunkSize = 100;

    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const params = new URLSearchParams();
      params.set('itemcount', String(chunk.length));
      chunk.forEach((id, idx) => params.set(`publishedfileids[${idx}]`, id));

      const res = await this.fetchImpl(STEAM_GET_PUBLISHED_FILE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
      if (!res.ok) {
        throw new Error(`Steam Workshop Item API returned HTTP ${res.status}.`);
      }
      const data = (await res.json()) as {
        response?: {
          publishedfiledetails?: SteamPublishedFileDetail[];
        };
      };
      for (const item of data.response?.publishedfiledetails ?? []) {
        if (item.publishedfileid) {
          map.set(String(item.publishedfileid), item);
        }
      }
    }

    return map;
  }

  private buildEntryFromDetails(
    workshopId: string,
    detail: SteamPublishedFileDetail | undefined,
    diskScan: OnDiskWorkshopScanResult | undefined
  ): ZomboidWorkshopModEntry {
    const descParsed = detail?.description
      ? parseZomboidDescriptionMetadata(detail.description)
      : { modIds: [], mapFolders: [] };

    let source: ZomboidModResolutionSource = 'missing';
    let subMods: ZomboidSubModEntry[] = [];
    let mapFolders: string[] = [];

    if (diskScan && diskScan.subMods.length > 0) {
      source = 'mod.info';
      subMods = diskScan.subMods;
      mapFolders = Array.from(new Set([...diskScan.mapFolders, ...descParsed.mapFolders]));
    } else if (descParsed.modIds.length > 0) {
      source = 'description';
      subMods = descParsed.modIds.map((id) => ({
        id,
        enabled: true,
        name: null,
        mapFolders: [],
      }));
      mapFolders = descParsed.mapFolders;
    } else if (diskScan && diskScan.mapFolders.length > 0) {
      mapFolders = diskScan.mapFolders;
    }

    const fileSizeNum =
      detail?.file_size !== undefined && detail?.file_size !== null
        ? Number.parseInt(String(detail.file_size), 10)
        : NaN;

    return {
      workshopId,
      title: detail?.title?.trim() || null,
      previewUrl: detail?.preview_url?.trim() || null,
      workshopUrl: `https://steamcommunity.com/sharedfiles/filedetails/?id=${workshopId}`,
      fileSizeBytes: Number.isFinite(fileSizeNum) && fileSizeNum >= 0 ? fileSizeNum : null,
      updatedAt:
        typeof detail?.time_updated === 'number' && detail.time_updated > 0
          ? new Date(detail.time_updated * 1000).toISOString()
          : null,
      source,
      subMods,
      mapFolders,
    };
  }

  /**
   * Resolves a pasted Steam Workshop Collection URL/ID or individual mod URL/ID into
   * structured Project Zomboid mod entries (zero Steam API key required).
   */
  async resolveWorkshopInput(
    rawInput: string,
    serverDir?: string
  ): Promise<ZomboidResolveWorkshopResponse> {
    const parsedId = parseSteamWorkshopInput(rawInput);
    if (!parsedId) {
      throw new Error(
        'Could not find a valid Steam Workshop ID. Paste a Steam Collection URL, Mod URL (?id=...), or numeric Workshop ID.'
      );
    }

    const collection = await this.fetchCollectionDetails(parsedId);
    const kind: 'collection' | 'item' = collection.exists ? 'collection' : 'item';
    const targetIds = kind === 'collection' ? collection.childIds : [parsedId];
    const lookupIds = kind === 'collection' ? [parsedId, ...targetIds] : targetIds;

    const detailsMap = await this.fetchPublishedFileDetails(lookupIds);
    const collectionTitle = kind === 'collection' ? (detailsMap.get(parsedId)?.title?.trim() || null) : null;
    const diskMap = serverDir ? scanWorkshopModInfoOnDisk(serverDir, targetIds) : new Map<string, OnDiskWorkshopScanResult>();

    const items: ZomboidWorkshopModEntry[] = [];
    let skippedNonZomboidCount = 0;

    for (const id of targetIds) {
      const detail = detailsMap.get(id);
      if (!detail || (detail.result !== undefined && detail.result !== 1)) {
        if (kind === 'item') {
          throw new Error(
            `Steam Workshop item #${id} was not found or is private. Make sure the mod or collection visibility is set to Public or Unlisted.`
          );
        }
        continue;
      }
      if (
        typeof detail.consumer_app_id === 'number' &&
        detail.consumer_app_id > 0 &&
        detail.consumer_app_id !== ZOMBOID_WORKSHOP_APP_ID
      ) {
        skippedNonZomboidCount += 1;
        continue;
      }
      items.push(this.buildEntryFromDetails(id, detail, diskMap.get(id)));
    }

    if (items.length === 0) {
      if (skippedNonZomboidCount > 0) {
        throw new Error(
          `The Steam Workshop ${kind} #${parsedId} does not belong to Project Zomboid (AppID ${ZOMBOID_WORKSHOP_APP_ID}).`
        );
      }
      throw new Error(
        `No accessible Project Zomboid mods were found for Workshop ID #${parsedId}. Confirm the collection is Public or Unlisted.`
      );
    }

    return {
      kind,
      sourceId: parsedId,
      collectionTitle,
      items,
      skippedNonZomboidCount,
    };
  }

  /**
   * Builds the current Project Zomboid mod state for an instance by merging:
   * 1. Saved `WORKSHOP_ITEMS`, `MOD_IDS`, `MAP_FOLDERS`, `MOD_FORMAT`, and optional `ZOMBOID_MOD_MANIFEST`
   * 2. Authoritative on-disk `mod.info` files (if already downloaded)
   * 3. Live Steam Workshop titles/descriptions (with graceful offline fallback)
   */
  async getInstanceMods(
    instance: ServerInstance,
    serverDir: string
  ): Promise<ZomboidModsResponse> {
    const modFormat: ZomboidModFormat =
      String(instance.config.MOD_FORMAT ?? 'b42').toLowerCase() === 'b41' ? 'b41' : 'b42';
    const workshopIds = splitSemicolonList(String(instance.config.WORKSHOP_ITEMS ?? '')).filter((id) =>
      /^\d+$/.test(id)
    );
    const configuredModIds = splitSemicolonList(String(instance.config.MOD_IDS ?? '')).map(normalizeZomboidModId).filter(Boolean);
    const configuredModSet = new Set(configuredModIds);
    const mapFolders = splitSemicolonList(String(instance.config.MAP_FOLDERS ?? '')).filter(
      (m) => m.toLowerCase() !== DEFAULT_VANILLA_MAP.toLowerCase()
    );

    let savedManifest = new Map<string, SavedModManifestItem>();
    try {
      const rawManifest = String(instance.config.ZOMBOID_MOD_MANIFEST ?? '').trim();
      if (rawManifest) {
        const parsed = JSON.parse(rawManifest) as SavedModManifestItem[];
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (entry && typeof entry.workshopId === 'string' && /^\d+$/.test(entry.workshopId)) {
              savedManifest.set(entry.workshopId, entry);
            }
          }
        }
      }
    } catch {
      savedManifest = new Map();
    }

    const diskMap = scanWorkshopModInfoOnDisk(serverDir, workshopIds);
    let detailsMap = new Map<string, SteamPublishedFileDetail>();
    if (workshopIds.length > 0) {
      try {
        detailsMap = await this.fetchPublishedFileDetails(workshopIds);
      } catch {
        // Offline / unreachable Steam API — degrade gracefully to saved manifest + disk scan
      }
    }

    const assignedModIds = new Set<string>();
    const mods: ZomboidWorkshopModEntry[] = workshopIds.map((wid) => {
      const disk = diskMap.get(wid);
      const detail = detailsMap.get(wid);
      const manifest = savedManifest.get(wid);
      const base = this.buildEntryFromDetails(wid, detail, disk);

      // Preserve saved title if offline
      if (!base.title && manifest?.title) {
        base.title = manifest.title;
      }

      if (disk && disk.subMods.length > 0) {
        // Authoritative on-disk mod.info, respecting enabled/disabled toggles from configured MOD_IDS or manifest
        base.source = 'mod.info';
        base.subMods = disk.subMods.map((sub) => {
          const manifestSub = manifest?.subMods?.find((ms) => normalizeZomboidModId(ms.id) === sub.id);
          const enabled =
            configuredModIds.length > 0
              ? configuredModSet.has(sub.id)
              : manifestSub
                ? manifestSub.enabled
                : true;
          if (enabled) assignedModIds.add(sub.id);
          return { ...sub, enabled };
        });
      } else if (manifest?.subMods && manifest.subMods.length > 0) {
        base.source = manifest.source ?? 'manual';
        base.subMods = manifest.subMods.map((sub) => {
          const cleanId = normalizeZomboidModId(sub.id);
          const enabled = configuredModIds.length > 0 ? configuredModSet.has(cleanId) : sub.enabled;
          if (enabled) assignedModIds.add(cleanId);
          return {
            id: cleanId,
            enabled,
            name: sub.name ?? null,
            mapFolders: sub.mapFolders ?? [],
          };
        });
      } else if (base.subMods.length > 0) {
        base.subMods = base.subMods.map((sub) => {
          const enabled = configuredModIds.length > 0 ? configuredModSet.has(sub.id) : true;
          if (enabled) assignedModIds.add(sub.id);
          return { ...sub, enabled };
        });
      }

      if (manifest?.mapFolders?.length) {
        base.mapFolders = Array.from(new Set([...base.mapFolders, ...manifest.mapFolders]));
      }

      return base;
    });

    // If the user manually placed MOD_IDS in Configuration tab that aren't tied to any resolved entry yet,
    // attach them to the first missing entry (or first entry) so they are visible and preserved.
    const orphanModIds = configuredModIds.filter((id) => !assignedModIds.has(id));
    if (orphanModIds.length > 0 && mods.length > 0) {
      const target = mods.find((m) => m.subMods.length === 0) ?? mods[0];
      for (const orphanId of orphanModIds) {
        if (!target.subMods.some((s) => s.id === orphanId)) {
          target.subMods.push({ id: orphanId, enabled: true, name: null, mapFolders: [] });
        }
      }
      if (target.source === 'missing') {
        target.source = 'manual';
      }
    }

    const activeModIds = mods.flatMap((m) => m.subMods.filter((s) => s.enabled).map((s) => s.id));
    const finalModIds = activeModIds.length > 0 ? activeModIds : orphanModIds;
    const slug = String(instance.config.SERVER_NAME ?? 'serverforge')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '_') || 'serverforge';

    return {
      mods,
      modFormat,
      mapFolders,
      workshopItemsLine: mods.map((m) => m.workshopId).join(';'),
      modsLine: formatZomboidModIds(finalModIds, modFormat),
      mapLine: formatZomboidMapFolders(mapFolders),
      iniPath: path.join(serverDir, 'Zomboid', 'Server', `${slug}.ini`),
      missingModIdCount: mods.filter((m) => m.subMods.length === 0).length,
    };
  }

  /**
   * Downloads specific Project Zomboid Workshop items via SteamCMD and immediately
   * extracts authoritative Mod IDs & Map Folders from their on-disk `mod.info` files.
   */
  async fetchMissingWorkshopItems(
    serverDir: string,
    toolsDir: string,
    workshopIds: string[]
  ): Promise<ZomboidFetchMissingResponse> {
    const validIds = Array.from(new Set(workshopIds.filter((id) => /^\d+$/.test(id))));
    if (validIds.length === 0) {
      throw new Error('Provide at least one numeric Steam Workshop ID to fetch.');
    }

    const logs: string[] = [];
    const onLog = (line: string) => {
      if (logs.length < 200) logs.push(line);
    };

    fs.mkdirSync(serverDir, { recursive: true });
    const steamCmdBin = await this.ensureSteamCmdImpl(toolsDir, onLog);

    const args = ['+force_install_dir', serverDir, '+login', 'anonymous'];
    for (const id of validIds) {
      args.push('+workshop_download_item', String(ZOMBOID_WORKSHOP_APP_ID), id);
    }
    args.push('+quit');

    const { exitCode } = await this.runSteamCmdImpl(steamCmdBin, args, onLog);
    if (exitCode !== 0 && exitCode !== 7) {
      onLog(`[SteamCMD] Exited with code ${exitCode}; scanning any downloaded Workshop items on disk.`);
    }

    const scanned = scanWorkshopModInfoOnDisk(serverDir, validIds);
    const resolved: Record<string, { subMods: ZomboidSubModEntry[]; mapFolders: string[] }> = {};
    const unresolvedIds: string[] = [];

    for (const id of validIds) {
      const hit = scanned.get(id);
      if (hit && hit.subMods.length > 0) {
        resolved[id] = hit;
      } else {
        unresolvedIds.push(id);
      }
    }

    return {
      fetchedIds: validIds,
      resolved,
      unresolvedIds,
      logs,
    };
  }
}
