import fs from 'node:fs';
import path from 'node:path';
import type {
  ServerInstance,
  VintageStoryInstalledMod,
  VintageStoryInstalledModsResponse,
  VintageStoryModDbDetail,
  VintageStoryModDbRelease,
  VintageStoryModDbSummary,
  VintageStoryModInfo,
} from '@serverforge/shared';
import { readVintageStoryMetadata, resolveVintageStoryReleaseSpec } from '../runtimes/vintage-story-helper.js';
import {
  assertAllowedModDbUrl,
  isReleaseCompatible,
  mapModSummary,
  readModInfoFromZipBuffer,
  resolveModDbDownloadUrl,
  sanitizeVintageStoryModFilename,
  VINTAGESTORY_MODDB_BASE_URL,
} from './vintage-story-mod-utils.js';

export {
  readModInfoFromZipBuffer,
  resolveModDbDownloadUrl,
  sanitizeVintageStoryModFilename,
  VINTAGESTORY_MODDB_BASE_URL,
};

const MAX_MOD_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const GAME_VERSIONS_TTL_MS = 10 * 60 * 1000;

export class VintageStoryModsService {
  private readonly baseUrl: string;
  private cachedVersions: { fetchedAt: number; versions: string[] } | null = null;

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    baseUrl: string = VINTAGESTORY_MODDB_BASE_URL
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  async listGameVersions(): Promise<string[]> {
    if (this.cachedVersions && Date.now() - this.cachedVersions.fetchedAt < GAME_VERSIONS_TTL_MS) {
      return this.cachedVersions.versions;
    }
    const res = await this.fetchImpl(`${this.baseUrl}/api/gameversions`, {
      headers: { 'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      throw new Error(`Vintage Story ModDB gameversions API returned HTTP ${res.status}.`);
    }
    const json = (await res.json()) as { gameversions?: Array<{ name?: string }> };
    const versions = (json.gameversions ?? [])
      .map((entry) => String(entry.name ?? '').trim())
      .filter((v) => /^[0-9]+\.[0-9]+/.test(v))
      .reverse();
    this.cachedVersions = { fetchedAt: Date.now(), versions };
    return versions;
  }

  async searchModDb(params: {
    query?: string;
    gameVersion?: string;
    orderBy?: string;
    limit?: number;
  }): Promise<VintageStoryModDbSummary[]> {
    const qs = new URLSearchParams();
    if (params.query?.trim()) qs.set('text', params.query.trim());
    if (params.gameVersion?.trim()) qs.set('gameversion', params.gameVersion.trim());
    const allowedOrder = new Set(['downloads', 'trendingpoints', 'lastreleased', 'follows', 'asset.created']);
    const orderBy = params.orderBy && allowedOrder.has(params.orderBy) ? params.orderBy : 'downloads';
    qs.set('orderby', orderBy);
    qs.set('orderdirection', 'desc');

    const res = await this.fetchImpl(`${this.baseUrl}/api/mods?${qs.toString()}`, {
      headers: { 'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)' },
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      throw new Error(`Vintage Story ModDB search failed (HTTP ${res.status}).`);
    }
    const json = (await res.json()) as { mods?: Array<Record<string, unknown>> };
    const limit = Math.max(1, Math.min(60, Number(params.limit ?? 24) || 24));
    return (json.mods ?? []).slice(0, limit).map(mapModSummary);
  }

  async getModDetail(modId: string | number): Promise<VintageStoryModDbDetail> {
    const cleanId = String(modId).trim();
    if (!cleanId || cleanId.includes('/') || cleanId.includes('\\') || cleanId.includes('..')) {
      throw new Error(`Invalid ModDB mod identifier "${modId}".`);
    }
    const res = await this.fetchImpl(`${this.baseUrl}/api/mod/${encodeURIComponent(cleanId)}`, {
      headers: { 'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)' },
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      throw new Error(`Vintage Story ModDB lookup failed for "${cleanId}" (HTTP ${res.status}).`);
    }
    const json = (await res.json()) as { statuscode?: string; mod?: Record<string, unknown> };
    if (!json.mod || (json.statuscode && json.statuscode !== '200')) {
      throw new Error(`Vintage Story mod "${cleanId}" was not found on ModDB.`);
    }
    const rawMod = json.mod;
    const summary = mapModSummary(rawMod);
    const rawReleases = Array.isArray(rawMod.releases) ? (rawMod.releases as Array<Record<string, unknown>>) : [];
    const releases: VintageStoryModDbRelease[] = [];
    for (const rel of rawReleases) {
      const fileId = typeof rel.fileid === 'number' ? rel.fileid : Number(rel.fileid) || null;
      let downloadUrl = '';
      try {
        downloadUrl = resolveModDbDownloadUrl(
          { mainfile: typeof rel.mainfile === 'string' ? rel.mainfile : null, fileid: fileId },
          this.baseUrl
        );
      } catch {
        continue;
      }
      const tags = Array.isArray(rel.tags) ? rel.tags.map((t) => String(t)) : [];
      releases.push({
        releaseId: Number(rel.releaseid ?? 0),
        modVersion: String(rel.modversion ?? ''),
        filename: String(rel.filename ?? `${summary.urlAlias ?? summary.modId}.zip`),
        fileId,
        downloadUrl,
        gameVersions: tags,
        downloads: Number(rel.downloads ?? 0),
        created: String(rel.created ?? ''),
        changelog: typeof rel.changelog === 'string' ? rel.changelog : null,
      });
    }
    return {
      ...summary,
      homepageUrl: typeof rawMod.homepageurl === 'string' && rawMod.homepageurl ? rawMod.homepageurl : null,
      sourceCodeUrl: typeof rawMod.sourcecodeurl === 'string' && rawMod.sourcecodeurl ? rawMod.sourcecodeurl : null,
      releases,
    };
  }

  listInstalledMods(contentDir: string, instance: ServerInstance): VintageStoryInstalledModsResponse {
    const modsDir = path.join(contentDir, 'Mods');
    fs.mkdirSync(modsDir, { recursive: true });

    const spec = resolveVintageStoryReleaseSpec(instance.config);
    const meta = readVintageStoryMetadata(contentDir);
    const serverVersion = meta?.installedVersion ?? spec.requestedVersion;
    const mods: VintageStoryInstalledMod[] = [];

    for (const entry of fs.readdirSync(modsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const lower = entry.name.toLowerCase();
      let enabled = true;
      let ext: '.zip' | '.cs' | null = null;
      if (lower.endsWith('.zip')) {
        ext = '.zip';
      } else if (lower.endsWith('.zip.disabled')) {
        ext = '.zip';
        enabled = false;
      } else if (lower.endsWith('.cs')) {
        ext = '.cs';
      } else if (lower.endsWith('.cs.disabled')) {
        ext = '.cs';
        enabled = false;
      }
      if (!ext) continue;

      const fullPath = path.join(modsDir, entry.name);
      const stat = fs.statSync(fullPath);
      let modInfo: VintageStoryModInfo | null = null;
      if (ext === '.zip') {
        try {
          modInfo = readModInfoFromZipBuffer(fs.readFileSync(fullPath));
        } catch {
          modInfo = null;
        }
      }
      mods.push({
        filename: entry.name,
        enabled,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        ext,
        modInfo,
      });
    }

    mods.sort((a, b) => a.filename.localeCompare(b.filename));
    return { modsDir: 'Mods', serverVersion, channel: spec.channel, mods };
  }

  async installModFromModDb(
    contentDir: string,
    instance: ServerInstance,
    input: { modId: string | number; releaseId?: number; gameVersion?: string }
  ): Promise<{
    installed: VintageStoryInstalledMod;
    replacedFiles: string[];
    release: VintageStoryModDbRelease;
    compatible: boolean;
  }> {
    const detail = await this.getModDetail(input.modId);
    if (detail.releases.length === 0) {
      throw new Error(`No downloadable releases found for "${detail.name}".`);
    }

    const meta = readVintageStoryMetadata(contentDir);
    const targetVersion =
      input.gameVersion?.trim() ||
      meta?.installedVersion ||
      resolveVintageStoryReleaseSpec(instance.config).requestedVersion;

    let release: VintageStoryModDbRelease | undefined;
    let compatible = true;
    if (input.releaseId) {
      release = detail.releases.find((r) => r.releaseId === input.releaseId);
      if (!release) throw new Error(`Release #${input.releaseId} was not found for "${detail.name}".`);
      compatible = isReleaseCompatible(release.gameVersions, targetVersion);
    } else if (targetVersion) {
      release = detail.releases.find((r) => isReleaseCompatible(r.gameVersions, targetVersion));
      if (!release) {
        release = detail.releases[0];
        compatible = false;
      }
    } else {
      release = detail.releases[0];
    }

    const validatedUrl = assertAllowedModDbUrl(release.downloadUrl, this.baseUrl);
    const res = await this.fetchImpl(validatedUrl, {
      headers: { 'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      throw new Error(`Failed to download "${release.filename}" from ModDB (HTTP ${res.status}).`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_MOD_DOWNLOAD_BYTES) {
      throw new Error(`Mod archive "${release.filename}" exceeds the 150 MB safety limit.`);
    }

    const cleanName = sanitizeVintageStoryModFilename(release.filename);
    const modsDir = path.join(contentDir, 'Mods');
    fs.mkdirSync(modsDir, { recursive: true });

    const newModInfo = cleanName.toLowerCase().endsWith('.zip') ? readModInfoFromZipBuffer(bytes) : null;
    const matchIds = new Set<string>(
      [...(detail.modIdStrs ?? []), ...(newModInfo ? [newModInfo.modid] : [])].map((s) => s.toLowerCase())
    );

    const replacedFiles: string[] = [];
    if (matchIds.size > 0) {
      const existing = this.listInstalledMods(contentDir, instance).mods;
      for (const item of existing) {
        if (item.filename === cleanName) continue;
        const itemId = item.modInfo?.modid.toLowerCase();
        if (itemId && matchIds.has(itemId)) {
          fs.rmSync(path.join(modsDir, item.filename), { force: true });
          replacedFiles.push(item.filename);
        }
      }
    }

    const targetPath = path.join(modsDir, cleanName);
    const tmpPath = `${targetPath}.tmp`;
    fs.writeFileSync(tmpPath, bytes);
    fs.renameSync(tmpPath, targetPath);

    const stat = fs.statSync(targetPath);
    const ext: '.zip' | '.cs' = cleanName.toLowerCase().endsWith('.cs') ? '.cs' : '.zip';
    return {
      installed: {
        filename: cleanName,
        enabled: true,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        ext,
        modInfo: newModInfo,
      },
      replacedFiles,
      release,
      compatible,
    };
  }

  private resolveConfinedModPath(contentDir: string, filename: string): string {
    const trimmed = filename.trim();
    if (
      !trimmed ||
      trimmed.includes('/') ||
      trimmed.includes('\\') ||
      trimmed.includes('..') ||
      trimmed.includes('\0')
    ) {
      throw new Error(`Invalid mod filename "${filename}".`);
    }
    const lower = trimmed.toLowerCase();
    const valid =
      lower.endsWith('.zip') ||
      lower.endsWith('.zip.disabled') ||
      lower.endsWith('.cs') ||
      lower.endsWith('.cs.disabled');
    if (!valid) {
      throw new Error(`Unsupported Vintage Story mod file "${trimmed}".`);
    }
    const modsDir = path.resolve(contentDir, 'Mods');
    const resolved = path.resolve(modsDir, trimmed);
    if (!resolved.startsWith(modsDir + path.sep)) {
      throw new Error('Mod path escapes Mods/ directory.');
    }
    return resolved;
  }

  toggleInstalledMod(contentDir: string, filename: string): { filename: string; enabled: boolean } {
    const currentPath = this.resolveConfinedModPath(contentDir, filename);
    if (!fs.existsSync(currentPath)) {
      throw new Error(`Mod file "${filename}" was not found in Mods/.`);
    }
    const isDisabled = filename.toLowerCase().endsWith('.disabled');
    const nextFilename = isDisabled ? filename.slice(0, -'.disabled'.length) : `${filename}.disabled`;
    const nextPath = this.resolveConfinedModPath(contentDir, nextFilename);
    fs.renameSync(currentPath, nextPath);
    return { filename: nextFilename, enabled: isDisabled };
  }

  deleteInstalledMod(contentDir: string, filename: string): void {
    const currentPath = this.resolveConfinedModPath(contentDir, filename);
    if (!fs.existsSync(currentPath)) {
      throw new Error(`Mod file "${filename}" was not found in Mods/.`);
    }
    fs.rmSync(currentPath, { force: true });
  }
}
