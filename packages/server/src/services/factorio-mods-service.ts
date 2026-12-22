import fs from 'node:fs';
import path from 'node:path';
import {
  type FactorioModEntry,
  type FactorioModsResponse,
  type FactorioPortalModRelease,
  type FactorioPortalModSummary,
  type FactorioPortalSearchResponse,
  type ServerInstance,
} from '@serverforge/shared';
import { isValidZipBuffer } from './factorio-saves-service.js';

const BUILTIN_MOD_ORDER = ['base', 'space-age', 'elevated-rails', 'quality'] as const;
const BUILTIN_MOD_SET = new Set<string>(BUILTIN_MOD_ORDER);
const MOD_ZIP_RE = /^(.+)_(\d+\.\d+(?:\.\d+)*)\.zip$/i;
const PORTAL_BASE = 'https://mods.factorio.com';

interface RawModListFile {
  mods?: Array<{ name?: unknown; enabled?: unknown }>;
}

interface PortalApiRelease {
  version?: string;
  download_url?: string;
  file_name?: string;
  released_at?: string;
  sha1?: string;
  info_json?: {
    factorio_version?: string;
  };
}

interface PortalApiModItem {
  name?: string;
  title?: string;
  owner?: string;
  summary?: string;
  downloads_count?: number;
  category?: string;
  thumbnail?: string;
  latest_release?: PortalApiRelease;
  releases?: PortalApiRelease[];
}

function mapPortalRelease(rel?: PortalApiRelease | null): FactorioPortalModRelease | null {
  if (!rel?.version || !rel?.download_url || !rel?.file_name) return null;
  return {
    version: rel.version,
    factorioVersion: rel.info_json?.factorio_version ?? '2.0',
    fileName: rel.file_name,
    downloadUrl: rel.download_url,
    releasedAt: rel.released_at ?? null,
    sha1: rel.sha1,
  };
}

function mapPortalModSummary(item: PortalApiModItem): FactorioPortalModSummary | null {
  if (!item.name) return null;
  const rel =
    mapPortalRelease(item.latest_release) ??
    (Array.isArray(item.releases) && item.releases.length > 0
      ? mapPortalRelease(item.releases[item.releases.length - 1])
      : null);

  return {
    name: item.name,
    title: item.title || item.name,
    owner: item.owner || 'unknown',
    summary: item.summary || '',
    downloadsCount: typeof item.downloads_count === 'number' ? item.downloads_count : 0,
    category: item.category || 'general',
    thumbnail: item.thumbnail ? `${PORTAL_BASE}${item.thumbnail}` : null,
    latestRelease: rel,
  };
}

export function sanitizeFactorioModZipFilename(raw: string): string {
  const base = path.basename(raw.trim());
  if (!base.toLowerCase().endsWith('.zip') || base.includes('..') || /[\\/]/.test(base)) {
    throw new Error('Invalid Factorio mod archive filename.');
  }
  return base;
}

export class FactorioModsService {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  getModsDir(serverDir: string): string {
    return path.join(serverDir, 'mods');
  }

  readModListMap(serverDir: string): Map<string, boolean> {
    const modListPath = path.join(this.getModsDir(serverDir), 'mod-list.json');
    const map = new Map<string, boolean>();
    if (!fs.existsSync(modListPath)) return map;

    try {
      const parsed = JSON.parse(fs.readFileSync(modListPath, 'utf8')) as RawModListFile;
      if (Array.isArray(parsed.mods)) {
        for (const item of parsed.mods) {
          if (typeof item?.name === 'string' && item.name.trim()) {
            map.set(item.name.trim(), Boolean(item.enabled));
          }
        }
      }
    } catch {
      // Return empty map if corrupt
    }
    return map;
  }

  writeModListMap(serverDir: string, map: Map<string, boolean>): void {
    const modsDir = this.getModsDir(serverDir);
    fs.mkdirSync(modsDir, { recursive: true });
    // Always keep base enabled
    map.set('base', true);

    const mods = [...map.entries()].map(([name, enabled]) => ({ name, enabled }));
    fs.writeFileSync(path.join(modsDir, 'mod-list.json'), `${JSON.stringify({ mods }, null, 2)}\n`, 'utf8');
  }

  listMods(serverDir: string, instance: ServerInstance): FactorioModsResponse {
    const modsDir = this.getModsDir(serverDir);
    const hasSpaceAgeData = fs.existsSync(path.join(serverDir, 'data', 'space-age'));
    const hasPortalCredentials = Boolean(
      String(instance.config.FACTORIO_USERNAME ?? '').trim() && String(instance.config.FACTORIO_TOKEN ?? '').trim()
    );

    const modListMap = this.readModListMap(serverDir);
    const installedZips = new Map<string, { filename: string; version: string; sizeBytes: number }>();

    if (fs.existsSync(modsDir)) {
      for (const entry of fs.readdirSync(modsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.zip')) continue;
        const match = entry.name.match(MOD_ZIP_RE);
        if (!match) continue;
        const modName = match[1];
        const version = match[2];
        const stat = fs.statSync(path.join(modsDir, entry.name));
        installedZips.set(modName, { filename: entry.name, version, sizeBytes: stat.size });
      }
    }

    const editionIsSpaceAge = String(instance.config.FACTORIO_EDITION ?? 'alpha') === 'expansion';
    const mods: FactorioModEntry[] = [];
    const seen = new Set<string>();

    // 1. Built-in base + Space Age DLC modules
    for (const builtinName of BUILTIN_MOD_ORDER) {
      if (builtinName !== 'base' && !hasSpaceAgeData && !modListMap.has(builtinName)) {
        continue;
      }
      seen.add(builtinName);
      const defaultEnabled = builtinName === 'base' ? true : editionIsSpaceAge;
      mods.push({
        name: builtinName,
        enabled: builtinName === 'base' ? true : (modListMap.get(builtinName) ?? defaultEnabled),
        builtin: true,
        installed: builtinName === 'base' || hasSpaceAgeData,
        filename: null,
        version: null,
        sizeBytes: null,
      });
    }

    // 2. Installed community mod .zips
    for (const [modName, zipInfo] of installedZips.entries()) {
      if (seen.has(modName)) continue;
      seen.add(modName);
      mods.push({
        name: modName,
        enabled: modListMap.get(modName) ?? true,
        builtin: false,
        installed: true,
        filename: zipInfo.filename,
        version: zipInfo.version,
        sizeBytes: zipInfo.sizeBytes,
      });
    }

    // 3. Any remaining entries in mod-list.json (e.g. declared but not yet downloaded)
    for (const [modName, enabled] of modListMap.entries()) {
      if (seen.has(modName)) continue;
      seen.add(modName);
      mods.push({
        name: modName,
        enabled,
        builtin: BUILTIN_MOD_SET.has(modName),
        installed: false,
        filename: null,
        version: null,
        sizeBytes: null,
      });
    }

    return {
      modsDir,
      hasPortalCredentials,
      hasSpaceAgeData,
      mods,
    };
  }

  toggleMod(serverDir: string, instance: ServerInstance, modName: string, enabled: boolean): FactorioModsResponse {
    const cleanName = modName.trim();
    if (!cleanName) {
      throw new Error('Mod name is required.');
    }
    if (cleanName === 'base' && !enabled) {
      throw new Error('The core "base" Factorio module cannot be disabled.');
    }

    const map = this.readModListMap(serverDir);
    if (!map.has('base')) {
      map.set('base', true);
    }
    map.set(cleanName, enabled);
    this.writeModListMap(serverDir, map);

    return this.listMods(serverDir, instance);
  }

  deleteMod(serverDir: string, instance: ServerInstance, filename: string): FactorioModsResponse {
    const safeFilename = sanitizeFactorioModZipFilename(filename);
    const modsDir = path.resolve(this.getModsDir(serverDir));
    const targetPath = path.resolve(modsDir, safeFilename);
    if (!targetPath.startsWith(modsDir + path.sep)) {
      throw new Error('Invalid mod filename.');
    }
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Mod archive "${safeFilename}" was not found.`);
    }

    fs.unlinkSync(targetPath);

    const match = safeFilename.match(MOD_ZIP_RE);
    if (match && !BUILTIN_MOD_SET.has(match[1])) {
      const map = this.readModListMap(serverDir);
      map.delete(match[1]);
      this.writeModListMap(serverDir, map);
    }

    return this.listMods(serverDir, instance);
  }

  async searchPortal(query: string, page = 1): Promise<FactorioPortalSearchResponse> {
    const safePage = Math.max(1, Math.trunc(page) || 1);
    const trimmedQuery = query.trim();
    const results: FactorioPortalModSummary[] = [];
    const seen = new Set<string>();

    // If user typed a specific slug/name, check exact match first so niche mods are always found
    if (trimmedQuery && /^[a-zA-Z0-9_-]{2,80}$/.test(trimmedQuery)) {
      try {
        const exactRes = await this.fetchImpl(`${PORTAL_BASE}/api/mods/${encodeURIComponent(trimmedQuery)}`);
        if (exactRes.ok) {
          const exactItem = (await exactRes.json()) as PortalApiModItem;
          const mapped = mapPortalModSummary(exactItem);
          if (mapped && !seen.has(mapped.name)) {
            seen.add(mapped.name);
            results.push(mapped);
          }
        }
      } catch {
        // Ignore exact-match miss
      }
    }

    const params = new URLSearchParams({
      version: '2.0',
      page_size: '25',
      page: String(safePage),
      sort: 'downloads',
      sort_order: 'desc',
    });
    if (trimmedQuery) {
      params.set('namelist', '');
    }

    const url = `${PORTAL_BASE}/api/mods?version=2.0&page_size=${trimmedQuery ? '50' : '20'}&page=${safePage}&sort=downloads&sort_order=desc`;
    const res = await this.fetchImpl(url);
    if (!res.ok) {
      throw new Error(`Factorio Mod Portal returned HTTP ${res.status}.`);
    }

    const payload = (await res.json()) as {
      pagination?: { page?: number; page_count?: number };
      results?: PortalApiModItem[];
    };

    const qLower = trimmedQuery.toLowerCase();
    for (const item of payload.results ?? []) {
      const mapped = mapPortalModSummary(item);
      if (!mapped || seen.has(mapped.name)) continue;
      if (
        qLower &&
        !mapped.name.toLowerCase().includes(qLower) &&
        !mapped.title.toLowerCase().includes(qLower) &&
        !mapped.summary.toLowerCase().includes(qLower)
      ) {
        continue;
      }
      seen.add(mapped.name);
      results.push(mapped);
    }

    return {
      query: trimmedQuery,
      page: payload.pagination?.page ?? safePage,
      pageCount: payload.pagination?.page_count ?? 1,
      results,
    };
  }

  async installFromPortal(
    serverDir: string,
    instance: ServerInstance,
    options: {
      modName: string;
      version?: string;
      username: string;
      token: string;
    }
  ): Promise<{ installed: FactorioModEntry; response: FactorioModsResponse }> {
    const modName = options.modName.trim();
    const username = options.username.trim();
    const token = options.token.trim();

    if (!modName) {
      throw new Error('Mod name is required.');
    }
    if (!username || !token) {
      throw new Error(
        'Factorio.com Username and Auth Token are required to download mods from the Factorio Mod Portal (find yours at https://factorio.com/profile).'
      );
    }

    const detailRes = await this.fetchImpl(`${PORTAL_BASE}/api/mods/${encodeURIComponent(modName)}/full`);
    if (!detailRes.ok) {
      throw new Error(`Mod "${modName}" was not found on the Factorio Mod Portal (HTTP ${detailRes.status}).`);
    }

    const detail = (await detailRes.json()) as PortalApiModItem;
    const releases = (detail.releases ?? [])
      .map((r) => mapPortalRelease(r))
      .filter((r): r is FactorioPortalModRelease => r !== null);

    let chosen: FactorioPortalModRelease | null = null;
    if (options.version) {
      chosen = releases.find((r) => r.version === options.version) ?? null;
    } else {
      const compat20 = releases.filter((r) => r.factorioVersion.startsWith('2.0'));
      chosen = compat20[compat20.length - 1] ?? releases[releases.length - 1] ?? null;
    }

    if (!chosen) {
      throw new Error(`No downloadable release found for mod "${modName}".`);
    }

    const downloadUrl = `${PORTAL_BASE}${chosen.downloadUrl}?username=${encodeURIComponent(username)}&token=${encodeURIComponent(token)}`;
    const dlRes = await this.fetchImpl(downloadUrl);
    if (!dlRes.ok) {
      if (dlRes.status === 401 || dlRes.status === 403) {
        throw new Error(
          'Factorio Mod Portal rejected your Username or Auth Token. Double-check your credentials at https://factorio.com/profile.'
        );
      }
      throw new Error(`Failed to download "${chosen.fileName}" from Factorio Mod Portal (HTTP ${dlRes.status}).`);
    }

    const buf = Buffer.from(await dlRes.arrayBuffer());
    if (!isValidZipBuffer(buf)) {
      throw new Error(
        'Factorio Mod Portal did not return a valid .zip archive (check your Factorio.com Username and Auth Token).'
      );
    }

    const modsDir = this.getModsDir(serverDir);
    fs.mkdirSync(modsDir, { recursive: true });
    const safeFileName = sanitizeFactorioModZipFilename(chosen.fileName);

    // Remove older .zip versions of the same mod so Factorio doesn't complain about duplicates
    for (const entry of fs.readdirSync(modsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.zip')) continue;
      const match = entry.name.match(MOD_ZIP_RE);
      if (match && match[1] === modName && entry.name !== safeFileName) {
        try {
          fs.unlinkSync(path.join(modsDir, entry.name));
        } catch {
          // ignore
        }
      }
    }

    fs.writeFileSync(path.join(modsDir, safeFileName), buf);

    const map = this.readModListMap(serverDir);
    if (!map.has('base')) map.set('base', true);
    map.set(modName, true);
    this.writeModListMap(serverDir, map);

    const response = this.listMods(serverDir, instance);
    const installed = response.mods.find((m) => m.name === modName) ?? {
      name: modName,
      enabled: true,
      builtin: false,
      installed: true,
      filename: safeFileName,
      version: chosen.version,
      sizeBytes: buf.length,
    };

    return { installed, response };
  }
}
