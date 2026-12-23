import path from 'node:path';
import zlib from 'node:zlib';
import type { VintageStoryModDbSummary, VintageStoryModInfo } from '@serverforge/shared';

export const VINTAGESTORY_MODDB_BASE_URL = 'https://mods.vintagestory.at';
export const ALLOWED_MODDB_HOSTS = new Set(['mods.vintagestory.at', 'moddbcdn.vintagestory.at', 'cdn.vintagestory.at']);

export function sanitizeVintageStoryModFilename(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes('\0')) {
    throw new Error(`Invalid mod filename "${raw}".`);
  }
  const base = path.basename(trimmed);
  const lower = base.toLowerCase();
  if (!lower.endsWith('.zip') && !lower.endsWith('.cs')) {
    throw new Error(`Unsupported Vintage Story mod file "${base}". Only .zip and .cs mods are supported.`);
  }
  return base;
}

export function assertAllowedModDbUrl(rawUrl: string, baseUrl: string): string {
  const parsed = new URL(rawUrl);
  const baseHost = new URL(baseUrl).hostname;
  const allowed = ALLOWED_MODDB_HOSTS.has(parsed.hostname) || parsed.hostname === baseHost;
  if (!allowed) {
    throw new Error(`Refusing to download Vintage Story mod from untrusted host "${parsed.hostname}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== baseHost) {
    throw new Error(`Refusing non-HTTPS Vintage Story mod download URL "${rawUrl}".`);
  }
  return parsed.toString();
}

/**
 * Resolves a Vintage Story ModDB release download URL.
 * Handles ModDB's root-relative `/download//name.zip` bug by preferring the canonical
 * `${baseUrl}/download?fileid=<fileid>` URL whenever `mainfile` is missing, relative, or has `//`.
 */
export function resolveModDbDownloadUrl(
  release: { mainfile?: string | null; fileid?: number | null },
  baseUrl: string = VINTAGESTORY_MODDB_BASE_URL
): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const rawMain = typeof release.mainfile === 'string' ? release.mainfile.trim() : '';
  const fileId =
    typeof release.fileid === 'number' && Number.isInteger(release.fileid) && release.fileid > 0
      ? release.fileid
      : null;

  if (!rawMain) {
    if (fileId) return assertAllowedModDbUrl(`${normalizedBase}/download?fileid=${fileId}`, normalizedBase);
    throw new Error('ModDB release does not include a download URL or fileid.');
  }

  if (rawMain.startsWith('/')) {
    if (rawMain.includes('//') && fileId) {
      return assertAllowedModDbUrl(`${normalizedBase}/download?fileid=${fileId}`, normalizedBase);
    }
    return assertAllowedModDbUrl(`${normalizedBase}${rawMain}`, normalizedBase);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawMain);
  } catch {
    if (fileId) return assertAllowedModDbUrl(`${normalizedBase}/download?fileid=${fileId}`, normalizedBase);
    throw new Error(`Invalid ModDB download URL "${rawMain}".`);
  }

  if (parsed.pathname.includes('//') && fileId) {
    return assertAllowedModDbUrl(`${normalizedBase}/download?fileid=${fileId}`, normalizedBase);
  }
  return assertAllowedModDbUrl(parsed.toString(), normalizedBase);
}

/**
 * Reads `modinfo.json` from a Vintage Story `.zip` buffer (STORE or DEFLATE) without external deps.
 */
export function readModInfoFromZipBuffer(buf: Buffer): VintageStoryModInfo | null {
  if (buf.length < 22) return null;
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf
      .subarray(pos + 46, pos + 46 + nameLen)
      .toString('utf8')
      .replace(/\\/g, '/');
    pos += 46 + nameLen + extraLen + commentLen;

    const segments = name.split('/').filter(Boolean);
    if (segments.length > 2 || segments[segments.length - 1]?.toLowerCase() !== 'modinfo.json') continue;
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    try {
      const slice = buf.subarray(dataStart, dataEnd);
      const raw = method === 0 ? slice : method === 8 ? zlib.inflateRawSync(slice) : null;
      if (!raw) continue;
      const cleaned = raw
        .toString('utf8')
        .replace(/^\uFEFF/, '')
        .replace(/,\s*([}\]])/g, '$1');
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      const modid = String(parsed.modid ?? parsed.modID ?? parsed.ModId ?? '').trim();
      const modName = String(parsed.name ?? parsed.Name ?? modid).trim();
      if (!modid && !modName) continue;
      const authorsRaw = parsed.authors ?? parsed.Authors;
      const authors = Array.isArray(authorsRaw) ? authorsRaw.map((a) => String(a).trim()).filter(Boolean) : undefined;
      return {
        modid: modid || modName.toLowerCase().replace(/[^a-z0-9_-]/g, ''),
        name: modName || modid,
        version: String(parsed.version ?? parsed.Version ?? '').trim(),
        description:
          typeof (parsed.description ?? parsed.Description) === 'string'
            ? String(parsed.description ?? parsed.Description).trim()
            : undefined,
        authors,
        side: typeof (parsed.side ?? parsed.Side) === 'string' ? String(parsed.side ?? parsed.Side).trim() : undefined,
      };
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeGameVersionTag(tag: string): string {
  return tag.trim().replace(/^v/i, '').toLowerCase();
}

export function isReleaseCompatible(releaseVersions: string[], serverVersion: string | null): boolean {
  if (!serverVersion) return true;
  const target = normalizeGameVersionTag(serverVersion);
  const targetMajorMinor = target.split('.').slice(0, 2).join('.');
  return releaseVersions.some((v) => {
    const norm = normalizeGameVersionTag(v);
    if (norm === target) return true;
    const normMajorMinor = norm.split('.').slice(0, 2).join('.');
    return targetMajorMinor.length > 0 && normMajorMinor === targetMajorMinor;
  });
}

export function mapModSummary(raw: Record<string, unknown>): VintageStoryModDbSummary {
  const modId = Number(raw.modid ?? 0);
  const tags = Array.isArray(raw.tags) ? raw.tags.map((t) => String(t)) : [];
  const modIdStrs = Array.isArray(raw.modidstrs) ? raw.modidstrs.map((s) => String(s)) : [];
  return {
    modId,
    assetId: Number(raw.assetid ?? 0),
    name: String(raw.name ?? `Mod #${modId}`),
    summary: String(raw.summary ?? ''),
    author: String(raw.author ?? 'Unknown'),
    urlAlias: typeof raw.urlalias === 'string' && raw.urlalias ? raw.urlalias : null,
    logoUrl: typeof raw.logo === 'string' && raw.logo ? raw.logo : null,
    side: String(raw.side ?? 'both'),
    type: String(raw.type ?? 'mod'),
    downloads: Number(raw.downloads ?? 0),
    follows: Number(raw.follows ?? 0),
    tags,
    modIdStrs,
    lastReleased: typeof raw.lastreleased === 'string' ? raw.lastreleased : null,
  };
}
