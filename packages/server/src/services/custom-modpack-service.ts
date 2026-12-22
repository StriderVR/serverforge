import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type {
  CustomModpackApplyMode,
  CustomModpackApplyResult,
  CustomModpackInstalledInfo,
  CustomModpackLayout,
  MinecraftLoaderKind,
  StagedModpackUploadResult,
} from '@serverforge/shared';
import { extractZipSafely } from './backup-scheduler.js';
import { parsePropertiesFile } from './import-service.js';
import { inferMcVersionFromNeoForgeVersion } from './minecraft-loader-service.js';

export const DEFAULT_MAX_MODPACK_UPLOAD_MB = 2048;
export const CUSTOM_PACK_METADATA_FILE = '.serverforge-custom-pack.json';
export const STAGED_SOURCE_PREFIX = 'staged://';
const STAGED_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const BLOCKED_ARCHIVE_EXECUTABLE_EXTS = new Set(['.exe', '.dll', '.msi', '.vbs', '.ps1', '.scr', '.com']);

const RUN_SCRIPT_NAMES = new Set([
  'run.bat',
  'run.sh',
  'start.bat',
  'start.sh',
  'startserver.bat',
  'startserver.sh',
  'serverstart.bat',
  'serverstart.sh',
  'launch.bat',
  'launch.sh',
]);

const IGNORE_WRAPPER_ENTRIES = new Set(['__macosx', '.ds_store', 'thumbs.db', 'desktop.ini']);

const ALWAYS_SKIP_ARCHIVE_ENTRIES = new Set([
  'logs',
  'crash-reports',
  'backups',
  '.serverforge-modrinth.json',
  '.serverforge-modpack.json',
  '.serverforge-pack-installed',
  CUSTOM_PACK_METADATA_FILE,
]);

const PRESERVED_IF_EXISTING_ROOT_ENTRIES = new Set([
  'world',
  'world_nether',
  'world_the_end',
  'server.properties',
  'whitelist.json',
  'ops.json',
  'banned-players.json',
  'banned-ips.json',
  'eula.txt',
  'user_jvm_args.txt',
]);

const CUSTOM_PACK_REPLACE_DIRS = new Set([
  'mods',
  'config',
  'defaultconfigs',
  'kubejs',
  'scripts',
  'libraries',
  'packmenu',
]);

export class CustomModpackValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CustomModpackValidationError';
  }
}

export class CustomModpackSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CustomModpackSecurityError';
  }
}

export class CustomModpackTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CustomModpackTooLargeError';
  }
}

export interface ModpackZipInspection {
  layout: CustomModpackLayout;
  modCount: number;
  hasConfig: boolean;
  hasKubejs: boolean;
  hasDatapacks: boolean;
  hasRunScript: boolean;
  hasInstallerJar: boolean;
  detectedLoaderHint: MinecraftLoaderKind | null;
  detectedMcVersionHint: string | null;
  topLevelEntries: string[];
  totalEntries: number;
}

interface RawZipCentralEntry {
  rawName: string;
  normalized: string;
  isDirectory: boolean;
  isSymlink: boolean;
}

const SERVER_OR_LOADER_JAR_RE =
  /^(?:server|paper|purpur|folia|spigot|craftbukkit|fabric-server(?:-launch)?|forge|neoforge|minecraft_server).*\.jar$/i;
const INSTALLER_JAR_RE = /(?:installer\.jar$)|^(?:forge|neoforge).*-installer\.jar$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sanitizeModpackFilename(raw: string): string {
  const base = path.basename(raw.replace(/\\/g, '/').trim());
  if (!base || base === '.' || base === '..' || base.includes('\0')) {
    throw new CustomModpackValidationError('Invalid modpack filename.');
  }
  return base;
}

export function getStagedModpacksDir(dataDir: string): string {
  const dir = path.join(dataDir, 'staging', 'modpacks');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Resolves a `staged://<uploadId>` reference strictly inside `stagingRoot`,
 * rejecting any path traversal or invalid ID.
 */
export function resolveStagedModpackPath(source: string, stagingRoot: string): string | null {
  const trimmed = source.trim();
  if (!trimmed.toLowerCase().startsWith(STAGED_SOURCE_PREFIX)) {
    return null;
  }
  const uploadId = trimmed.slice(STAGED_SOURCE_PREFIX.length).trim();
  if (!UUID_RE.test(uploadId)) {
    throw new CustomModpackSecurityError('Invalid staged modpack upload ID.');
  }
  fs.mkdirSync(stagingRoot, { recursive: true });
  const rootReal = fs.realpathSync(stagingRoot);
  const candidate = path.resolve(rootReal, `${uploadId}.zip`);
  if (!candidate.startsWith(rootReal + path.sep)) {
    throw new CustomModpackSecurityError('Staged modpack path escapes staging directory.');
  }
  return candidate;
}

export function deleteStagedModpack(uploadId: string, stagingRoot: string): boolean {
  const trimmed = uploadId.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new CustomModpackValidationError('Invalid upload ID.');
  }
  const zipPath = resolveStagedModpackPath(`${STAGED_SOURCE_PREFIX}${trimmed}`, stagingRoot);
  if (!zipPath || !fs.existsSync(zipPath)) return false;
  fs.rmSync(zipPath, { force: true });
  const metaPath = zipPath.replace(/\.zip$/i, '.json');
  if (fs.existsSync(metaPath)) {
    fs.rmSync(metaPath, { force: true });
  }
  return true;
}

export function cleanupExpiredStagedModpacks(stagingRoot: string, maxAgeMs = STAGED_UPLOAD_TTL_MS): number {
  if (!fs.existsSync(stagingRoot)) return 0;
  let removed = 0;
  const now = Date.now();
  try {
    for (const entry of fs.readdirSync(stagingRoot, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(stagingRoot, entry.name);
      try {
        const st = fs.statSync(fullPath);
        if (now - st.mtimeMs > maxAgeMs) {
          fs.rmSync(fullPath, { force: true });
          removed += 1;
        }
      } catch {
        // non-fatal
      }
    }
  } catch {
    // non-fatal
  }
  return removed;
}

/**
 * Reads ONLY the ZIP central directory (supporting standard ZIP and ZIP64) using
 * bounded file-descriptor reads so multi-gigabyte archives use minimal RAM.
 */
export function readZipCentralDirectoryEntries(zipPath: string): RawZipCentralEntry[] {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const st = fs.fstatSync(fd);
    const fileSize = st.size;
    if (fileSize < 22) {
      throw new CustomModpackValidationError('Invalid or corrupted ZIP archive (file too small).');
    }

    const tailLen = Math.min(fileSize, 65557);
    const tailStart = fileSize - tailLen;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, tailStart);

    // Search backwards for End of Central Directory signature 0x06054b50
    let eocdInTail = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdInTail = i;
          break;
        }
      }
    }
    // Fallback match ignoring trailing padding if strict comment check didn't hit
    if (eocdInTail === -1) {
      for (let i = tailLen - 22; i >= 0; i--) {
        if (tailBuf.readUInt32LE(i) === 0x06054b50) {
          eocdInTail = i;
          break;
        }
      }
    }
    if (eocdInTail === -1) {
      throw new CustomModpackValidationError('Invalid or corrupted ZIP archive (missing central directory).');
    }

    let totalEntries = tailBuf.readUInt16LE(eocdInTail + 10);
    let cdSize = tailBuf.readUInt32LE(eocdInTail + 12);
    let cdOffset = tailBuf.readUInt32LE(eocdInTail + 16);

    // Handle ZIP64 EOCD Locator (0x07064b50) directly preceding EOCD when 32-bit fields overflow
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locatorPos = eocdInTail - 20;
      if (locatorPos >= 0 && tailBuf.readUInt32LE(locatorPos) === 0x07064b50) {
        const zip64EocdOffset = Number(tailBuf.readBigUInt64LE(locatorPos + 8));
        if (zip64EocdOffset >= 0 && zip64EocdOffset + 56 <= fileSize) {
          const z64Buf = Buffer.allocUnsafe(56);
          fs.readSync(fd, z64Buf, 0, 56, zip64EocdOffset);
          if (z64Buf.readUInt32LE(0) === 0x06064b50) {
            totalEntries = Number(z64Buf.readBigUInt64LE(32));
            cdSize = Number(z64Buf.readBigUInt64LE(40));
            cdOffset = Number(z64Buf.readBigUInt64LE(48));
          }
        }
      }
    }

    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize) {
      throw new CustomModpackValidationError('Invalid or corrupted ZIP central directory bounds.');
    }
    // Guard against maliciously huge central directories (> 64 MB)
    if (cdSize > 64 * 1024 * 1024) {
      throw new CustomModpackValidationError('ZIP archive central directory exceeds safe inspection size.');
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    if (cdSize > 0) {
      fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);
    }

    const entries: RawZipCentralEntry[] = [];
    let pos = 0;
    for (let idx = 0; idx < totalEntries; idx++) {
      if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== 0x02014b50) {
        throw new CustomModpackValidationError('Invalid or corrupted ZIP central directory entry.');
      }
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const externalAttrs = cdBuf.readUInt32LE(pos + 38);

      if (pos + 46 + nameLen > cdBuf.length) {
        throw new CustomModpackValidationError('Truncated ZIP entry header.');
      }

      const rawName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
      pos += 46 + nameLen + extraLen + commentLen;

      if (rawName.includes('\0')) {
        throw new CustomModpackSecurityError(`Unsafe ZIP entry containing null byte: "${rawName}"`);
      }

      const unixMode = (externalAttrs >>> 16) & 0o170000;
      const isSymlink = unixMode === 0o120000;
      if (isSymlink) {
        throw new CustomModpackSecurityError(`Refused ZIP archive containing symbolic link: "${rawName}"`);
      }

      const slashNorm = rawName.replace(/\\/g, '/');
      if (slashNorm.startsWith('/') || /^[a-zA-Z]:/.test(slashNorm)) {
        throw new CustomModpackSecurityError(`Refused unsafe absolute ZIP entry path: "${rawName}"`);
      }

      const segments = slashNorm.split('/').filter(Boolean);
      for (const seg of segments) {
        if (seg === '..') {
          throw new CustomModpackSecurityError(`Refused unsafe path traversal ZIP entry: "${rawName}"`);
        }
      }

      const isDirectory = slashNorm.endsWith('/');
      const normalized = segments.join('/');
      if (!normalized) continue;

      if (!isDirectory) {
        const ext = path.posix.extname(normalized).toLowerCase();
        if (BLOCKED_ARCHIVE_EXECUTABLE_EXTS.has(ext)) {
          throw new CustomModpackSecurityError(
            `Blocked potentially unsafe executable inside ZIP archive: "${normalized}". Remove "${ext}" files and re-zip.`
          );
        }
      }

      entries.push({ rawName, normalized, isDirectory, isSymlink });
    }

    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

function unwrapSingleWrapperPaths(
  entries: RawZipCentralEntry[],
  maxPasses = 2
): Array<{ rel: string; isDirectory: boolean }> {
  let items = entries
    .filter((e) => {
      const firstSeg = e.normalized.split('/')[0]?.toLowerCase() ?? '';
      return firstSeg !== '' && !IGNORE_WRAPPER_ENTRIES.has(firstSeg);
    })
    .map((e) => ({ rel: e.normalized, isDirectory: e.isDirectory }));

  for (let pass = 0; pass < maxPasses; pass++) {
    const topRoots = new Set<string>();
    let hasTopLevelFile = false;
    for (const item of items) {
      const parts = item.rel.split('/');
      topRoots.add(parts[0]);
      if (parts.length === 1 && !item.isDirectory) {
        hasTopLevelFile = true;
      }
    }
    if (topRoots.size !== 1 || hasTopLevelFile) {
      break;
    }
    const [wrapper] = Array.from(topRoots);
    const prefix = `${wrapper}/`;
    const next: Array<{ rel: string; isDirectory: boolean }> = [];
    for (const item of items) {
      if (item.rel === wrapper) continue;
      if (item.rel.startsWith(prefix)) {
        const stripped = item.rel.slice(prefix.length);
        if (stripped) {
          const firstSeg = stripped.split('/')[0]?.toLowerCase() ?? '';
          if (!IGNORE_WRAPPER_ENTRIES.has(firstSeg)) {
            next.push({ rel: stripped, isDirectory: item.isDirectory });
          }
        }
      }
    }
    if (next.length === 0) break;
    items = next;
  }

  return items;
}

function detectLoaderAndMcHints(items: Array<{ rel: string; isDirectory: boolean }>): {
  loader: MinecraftLoaderKind | null;
  mcVersion: string | null;
} {
  let loader: MinecraftLoaderKind | null = null;
  let mcVersion: string | null = null;

  // 1. High-confidence checks from libraries/ or installer JARs
  for (const item of items) {
    const rel = item.rel;
    const lower = rel.toLowerCase();

    const neoLib = rel.match(/^libraries\/net\/neoforged\/neoforge\/([^/]+)\//i);
    if (neoLib) {
      loader = 'NEOFORGE';
      mcVersion = inferMcVersionFromNeoForgeVersion(neoLib[1]) ?? mcVersion;
      return { loader, mcVersion };
    }
    const neoInstaller = rel.match(/^neoforge-([0-9]+\.[0-9]+\.[^/]+?)-installer\.jar$/i);
    if (neoInstaller) {
      loader = 'NEOFORGE';
      mcVersion = inferMcVersionFromNeoForgeVersion(neoInstaller[1]) ?? mcVersion;
      return { loader, mcVersion };
    }

    const forgeLib = rel.match(/^libraries\/net\/minecraftforge\/forge\/([0-9]+\.[0-9]+(?:\.[0-9]+)?)-[^/]+\//i);
    if (forgeLib) {
      loader = 'FORGE';
      mcVersion = forgeLib[1];
      return { loader, mcVersion };
    }
    const forgeInstaller = rel.match(/^forge-([0-9]+\.[0-9]+(?:\.[0-9]+)?)-[^/]+-installer\.jar$/i);
    if (forgeInstaller) {
      loader = 'FORGE';
      mcVersion = forgeInstaller[1];
      return { loader, mcVersion };
    }

    if (lower === 'fabric-server-launch.jar' || lower.startsWith('.fabric/') || lower === '.fabric') {
      loader = 'FABRIC';
    }
  }

  // 2. Best-effort heuristics from mod JAR filenames (works great for content_bundle / flat_jars!)
  const loaderVotes: Record<'FORGE' | 'NEOFORGE' | 'FABRIC', number> = {
    FORGE: 0,
    NEOFORGE: 0,
    FABRIC: 0,
  };
  const mcVotes = new Map<string, number>();

  for (const item of items) {
    if (item.isDirectory || !item.rel.toLowerCase().endsWith('.jar')) continue;
    const base = path.posix.basename(item.rel).toLowerCase();
    if (base.includes('neoforge')) {
      loaderVotes.NEOFORGE += 2;
    } else if (
      base.includes('fabric-api') ||
      base.includes('fabric_api') ||
      base.includes('-fabric') ||
      base.includes('+fabric') ||
      base.includes('_fabric')
    ) {
      loaderVotes.FABRIC += base.includes('fabric-api') ? 5 : 2;
    } else if (
      base.includes('-forge') ||
      base.includes('+forge') ||
      base.includes('_forge') ||
      base.includes('[forge]')
    ) {
      loaderVotes.FORGE += 2;
    }

    const mcMatches = base.matchAll(
      /(?:^|[-_+[\](])(1\.(?:1[2-9]|2[0-9])(?:\.\d{1,2})?|2[6-9]\.\d{1,2}(?:\.\d{1,2})?)(?=$|[-_+[\]).])/g
    );
    for (const m of mcMatches) {
      const ver = m[1];
      mcVotes.set(ver, (mcVotes.get(ver) ?? 0) + 1);
    }
  }

  if (!loader) {
    const ranked = (Object.entries(loaderVotes) as Array<['FORGE' | 'NEOFORGE' | 'FABRIC', number]>).sort(
      (a, b) => b[1] - a[1]
    );
    if (ranked[0][1] > 0) {
      loader = ranked[0][0];
    }
  }

  if (!mcVersion && mcVotes.size > 0) {
    const rankedMc = Array.from(mcVotes.entries()).sort((a, b) => b[1] - a[1]);
    mcVersion = rankedMc[0][0];
  }

  return { loader, mcVersion };
}

/**
 * Inspects a modpack ZIP archive safely (central directory only) to validate
 * against Zip-Slip/symlinks/blocked executables and classify its layout.
 */
export function inspectModpackZip(zipPath: string): ModpackZipInspection {
  const entries = readZipCentralDirectoryEntries(zipPath);
  if (entries.length === 0) {
    throw new CustomModpackValidationError('The uploaded ZIP archive is empty.');
  }

  const normalizedItems = unwrapSingleWrapperPaths(entries, 2);
  const topLevelSet = new Set<string>();

  let hasRunScript = false;
  let hasInstallerJar = false;
  let hasServerJar = false;
  let hasLibrariesArgs = false;
  let hasModsDir = false;
  let hasConfig = false;
  let hasKubejs = false;
  let hasDatapacks = false;
  let modsJarCount = 0;
  let rootJarCount = 0;

  for (const item of normalizedItems) {
    const parts = item.rel.split('/');
    const top = parts[0];
    const topLower = top.toLowerCase();
    topLevelSet.add(top);

    if (parts.length === 1 && !item.isDirectory) {
      if (RUN_SCRIPT_NAMES.has(topLower)) {
        hasRunScript = true;
      }
      if (INSTALLER_JAR_RE.test(top)) {
        hasInstallerJar = true;
      } else if (SERVER_OR_LOADER_JAR_RE.test(top)) {
        hasServerJar = true;
      } else if (topLower.endsWith('.jar')) {
        rootJarCount += 1;
      }
    }

    if (topLower === 'mods') {
      hasModsDir = true;
      if (!item.isDirectory && item.rel.toLowerCase().endsWith('.jar')) {
        modsJarCount += 1;
      }
    } else if (topLower === 'config' || topLower === 'defaultconfigs') {
      hasConfig = true;
    } else if (topLower === 'kubejs' || topLower === 'scripts') {
      hasKubejs = true;
    } else if (topLower === 'datapacks' || item.rel.toLowerCase().startsWith('world/datapacks/')) {
      hasDatapacks = true;
    }

    if (
      !item.isDirectory &&
      /^libraries\/net\/(?:minecraftforge|neoforged)\/.+\/(?:win|unix)_args\.txt$/i.test(item.rel)
    ) {
      hasLibrariesArgs = true;
    }
  }

  let layout: CustomModpackLayout = 'unknown';
  if (hasRunScript || hasInstallerJar || hasServerJar || hasLibrariesArgs) {
    layout = 'server_pack';
  } else if (hasModsDir || hasConfig || hasKubejs || hasDatapacks) {
    layout = 'content_bundle';
  } else if (rootJarCount > 0) {
    layout = 'flat_jars';
  }

  const hints = detectLoaderAndMcHints(normalizedItems);
  const modCount = layout === 'flat_jars' ? rootJarCount : modsJarCount;

  return {
    layout,
    modCount,
    hasConfig,
    hasKubejs,
    hasDatapacks,
    hasRunScript,
    hasInstallerJar,
    detectedLoaderHint: hints.loader,
    detectedMcVersionHint: hints.mcVersion,
    topLevelEntries: Array.from(topLevelSet)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 20),
    totalEntries: entries.length,
  };
}

/**
 * Streams a raw HTTP upload directly to a destination `.zip` file on disk,
 * enforcing a dynamic byte cap and validating ZIP magic bytes without buffering in RAM.
 */
export async function streamZipUploadToDisk(
  stream: Readable,
  destPath: string,
  maxBytes: number,
  maxMbForError: number
): Promise<number> {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  return await new Promise<number>((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    let totalBytes = 0;
    let settled = false;
    const magicChunks: Buffer[] = [];
    let magicLen = 0;
    let magicChecked = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      stream.unpipe(out);
      stream.destroy();
      const cleanupAndReject = () => {
        try {
          fs.rmSync(destPath, { force: true, maxRetries: 5, retryDelay: 40 });
        } catch {
          // ignore cleanup error
        }
        reject(err);
      };
      if (out.closed || out.destroyed) {
        cleanupAndReject();
      } else {
        out.once('close', cleanupAndReject);
        out.destroy();
      }
    };

    const verifyMagic = (buf: Buffer) => {
      if (magicChecked) return;
      const needed = 4 - magicLen;
      if (needed > 0) {
        const slice = buf.subarray(0, Math.min(buf.length, needed));
        magicChunks.push(Buffer.from(slice));
        magicLen += slice.length;
      }
      if (magicLen >= 4) {
        magicChecked = true;
        const header = Buffer.concat(magicChunks, 4);
        const isZip =
          header[0] === 0x50 &&
          header[1] === 0x4b &&
          ((header[2] === 0x03 && header[3] === 0x04) ||
            (header[2] === 0x05 && header[3] === 0x06) ||
            (header[2] === 0x07 && header[3] === 0x08));
        if (!isZip) {
          fail(
            new CustomModpackValidationError(
              'Uploaded file does not appear to be a valid .zip archive (missing ZIP signature).'
            )
          );
        }
      }
    };

    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(
          new CustomModpackTooLargeError(
            `Modpack upload exceeds the configured ${maxMbForError} MB limit. You can raise this limit in Settings -> General & Guardrails.`
          )
        );
        return;
      }
      verifyMagic(buf);
      if (settled) return;
      if (!out.write(buf)) {
        stream.pause();
        out.once('drain', () => {
          if (!settled) stream.resume();
        });
      }
    });

    stream.on('end', () => {
      if (settled) return;
      if (totalBytes === 0) {
        fail(new CustomModpackValidationError('Uploaded modpack file is empty.'));
        return;
      }
      if (!magicChecked) {
        fail(new CustomModpackValidationError('Uploaded file is too small to be a valid .zip archive.'));
        return;
      }
      out.end();
    });

    stream.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    out.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    out.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve(totalBytes);
    });
  });
}

/**
 * Stages a streamed modpack `.zip` upload in `<stagingRoot>/<uuid>.zip`,
 * validates its contents safely, and returns inspection metadata for the Deploy UI.
 */
export async function stageModpackStream(
  stream: Readable,
  rawFilename: string,
  stagingRoot: string,
  maxUploadMb = DEFAULT_MAX_MODPACK_UPLOAD_MB
): Promise<StagedModpackUploadResult> {
  const filename = sanitizeModpackFilename(rawFilename || 'custom-modpack.zip');
  if (!filename.toLowerCase().endsWith('.zip')) {
    stream.resume();
    throw new CustomModpackValidationError('Custom modpacks must be uploaded as .zip archives.');
  }

  cleanupExpiredStagedModpacks(stagingRoot);
  fs.mkdirSync(stagingRoot, { recursive: true });

  const uploadId = crypto.randomUUID();
  const zipPath = path.join(stagingRoot, `${uploadId}.zip`);
  const clampedMb = Math.max(100, Math.min(16384, Math.round(maxUploadMb)));
  const maxBytes = clampedMb * 1024 * 1024;

  const sizeBytes = await streamZipUploadToDisk(stream, zipPath, maxBytes, clampedMb);

  let inspection: ModpackZipInspection;
  try {
    inspection = inspectModpackZip(zipPath);
  } catch (err) {
    fs.rmSync(zipPath, { force: true });
    throw err;
  }

  const result: StagedModpackUploadResult = {
    uploadId,
    stagedSource: `${STAGED_SOURCE_PREFIX}${uploadId}`,
    filename,
    sizeBytes,
    layout: inspection.layout,
    modCount: inspection.modCount,
    hasConfig: inspection.hasConfig,
    hasKubejs: inspection.hasKubejs,
    hasDatapacks: inspection.hasDatapacks,
    hasRunScript: inspection.hasRunScript,
    hasInstallerJar: inspection.hasInstallerJar,
    detectedLoaderHint: inspection.detectedLoaderHint,
    detectedMcVersionHint: inspection.detectedMcVersionHint,
    topLevelEntries: inspection.topLevelEntries,
  };

  try {
    fs.writeFileSync(path.join(stagingRoot, `${uploadId}.json`), JSON.stringify(result, null, 2), 'utf8');
  } catch {
    // non-fatal
  }

  return result;
}

export function readStagedModpackFilename(uploadId: string, stagingRoot: string): string | null {
  if (!UUID_RE.test(uploadId)) return null;
  const metaPath = path.join(stagingRoot, `${uploadId}.json`);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { filename?: string };
    return typeof parsed.filename === 'string' && parsed.filename.trim() ? parsed.filename.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Extracts a pre-validated modpack ZIP archive into `destDir`.
 * Always validates the central directory against Zip-Slip, symlinks, and blocked
 * executables BEFORE extraction, then extracts with system tools for multi-GB support
 * (falling back to pure-Node `extractZipSafely` if system tools are unavailable).
 */
export async function extractValidatedModpackZip(zipPath: string, destDir: string): Promise<ModpackZipInspection> {
  const inspection = inspectModpackZip(zipPath);
  fs.mkdirSync(destDir, { recursive: true });

  const runCmd = (cmd: string, args: string[]) =>
    new Promise<void>((resolve, reject) => {
      const proc = spawn(cmd, args, { windowsHide: true });
      let errOut = '';
      proc.stderr?.on('data', (d: Buffer) => {
        errOut += d.toString('utf8');
      });
      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${cmd} exited with code ${code}${errOut ? `: ${errOut.slice(0, 200)}` : ''}`));
      });
    });

  if (process.platform === 'win32') {
    try {
      await runCmd('tar', ['-xf', zipPath, '-C', destDir]);
    } catch {
      try {
        await runCmd('powershell.exe', [
          '-NoProfile',
          '-Command',
          `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
        ]);
      } catch {
        extractZipSafely(zipPath, destDir);
      }
    }
  } else {
    try {
      await runCmd('unzip', ['-o', '-q', zipPath, '-d', destDir]);
    } catch {
      try {
        await runCmd('tar', ['-xf', zipPath, '-C', destDir]);
      } catch {
        extractZipSafely(zipPath, destDir);
      }
    }
  }

  return inspection;
}

function removeJunkEntriesAtRoot(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_WRAPPER_ENTRIES.has(entry.name.toLowerCase())) {
      fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
    }
  }
}

function flattenSingleRootInDir(dir: string, maxPasses = 2): boolean {
  let flattened = false;
  for (let pass = 0; pass < maxPasses; pass++) {
    removeJunkEntriesAtRoot(dir);
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isDirectory()) {
      break;
    }
    const nested = path.join(dir, entries[0].name);
    for (const child of fs.readdirSync(nested, { withFileTypes: true })) {
      const src = path.join(nested, child.name);
      const dst = path.join(dir, child.name);
      if (fs.existsSync(dst)) {
        fs.rmSync(dst, { recursive: true, force: true });
      }
      fs.renameSync(src, dst);
    }
    fs.rmSync(nested, { recursive: true, force: true });
    flattened = true;
  }
  removeJunkEntriesAtRoot(dir);
  return flattened;
}

/**
 * Normalizes an extracted custom modpack directory:
 * 1. Removes macOS/Windows archive junk (`__MACOSX`, `.DS_Store`) and flattens up to 2 nested wrapper folders.
 * 2. If the archive only contained flat `.jar` files at root (`flat_jars`), moves them cleanly into `mods/`.
 */
export function normalizeExtractedCustomPack(
  extractDir: string,
  inspection: ModpackZipInspection,
  onLog?: (line: string) => void
): { layout: CustomModpackLayout; modCount: number } {
  if (flattenSingleRootInDir(extractDir, 2)) {
    onLog?.('[Custom Modpack] Flattened nested wrapper folder into pack root.');
  }

  if (inspection.layout === 'flat_jars') {
    const modsDir = path.join(extractDir, 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    let moved = 0;
    for (const entry of fs.readdirSync(extractDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jar')) continue;
      if (INSTALLER_JAR_RE.test(entry.name) || SERVER_OR_LOADER_JAR_RE.test(entry.name)) continue;
      fs.renameSync(path.join(extractDir, entry.name), path.join(modsDir, entry.name));
      moved += 1;
    }
    if (moved > 0) {
      onLog?.(`[Custom Modpack] Detected flat .jar mod ZIP — organized ${moved} mod JAR(s) into mods/.`);
    }
    return { layout: 'flat_jars', modCount: moved };
  }

  let modCount = inspection.modCount;
  const modsDir = path.join(extractDir, 'mods');
  if (fs.existsSync(modsDir) && fs.statSync(modsDir).isDirectory()) {
    modCount = fs
      .readdirSync(modsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar')).length;
  }

  return { layout: inspection.layout, modCount };
}

export function readInstalledCustomModpackInfo(serverDir: string): CustomModpackInstalledInfo | null {
  const metaPath = path.join(serverDir, CUSTOM_PACK_METADATA_FILE);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<CustomModpackInstalledInfo>;
    if (typeof raw.filename !== 'string' || typeof raw.appliedAt !== 'string') return null;
    return {
      filename: raw.filename,
      layout: raw.layout ?? 'unknown',
      modCount: typeof raw.modCount === 'number' ? raw.modCount : 0,
      mode: raw.mode === 'merge' ? 'merge' : 'replace',
      appliedAt: raw.appliedAt,
      source: raw.source ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Safely extracts and applies a custom modpack ZIP into `serverDir`, preserving user worlds
 * (including custom `level-name`), `server.properties`, `whitelist.json`, `ops.json`,
 * `banned-*.json`, `eula.txt`, and `user_jvm_args.txt`.
 */
export async function applyCustomModpackZip(options: {
  zipPath: string;
  serverDir: string;
  filename: string;
  mode?: CustomModpackApplyMode;
  source?: string | null;
  onLog?: (line: string) => void;
}): Promise<CustomModpackApplyResult> {
  const { zipPath, serverDir, filename, mode = 'replace', source = null, onLog } = options;
  fs.mkdirSync(serverDir, { recursive: true });

  const stagingDir = fs.mkdtempSync(path.join(path.dirname(serverDir), '.sf-custom-pack-'));
  try {
    onLog?.(`[Custom Modpack] Inspecting & extracting "${filename}"...`);
    const inspection = await extractValidatedModpackZip(zipPath, stagingDir);
    const normalized = normalizeExtractedCustomPack(stagingDir, inspection, onLog);

    const preservedIfExisting = new Set(PRESERVED_IF_EXISTING_ROOT_ENTRIES);
    const propsPath = path.join(serverDir, 'server.properties');
    if (fs.existsSync(propsPath)) {
      const props = parsePropertiesFile(fs.readFileSync(propsPath, 'utf8'));
      const levelName = props['level-name']?.trim();
      if (levelName) {
        preservedIfExisting.add(levelName.toLowerCase());
      }
    }

    let replacedCount = 0;
    const skippedPreserved: string[] = [];

    for (const entry of fs.readdirSync(stagingDir, { withFileTypes: true })) {
      const lower = entry.name.toLowerCase();
      const src = path.join(stagingDir, entry.name);
      const dst = path.join(serverDir, entry.name);

      if (ALWAYS_SKIP_ARCHIVE_ENTRIES.has(lower)) {
        continue;
      }
      if (preservedIfExisting.has(lower) && fs.existsSync(dst)) {
        skippedPreserved.push(entry.name);
        continue;
      }

      if (mode === 'replace' && entry.isDirectory() && CUSTOM_PACK_REPLACE_DIRS.has(lower) && fs.existsSync(dst)) {
        fs.rmSync(dst, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      }
      fs.cpSync(src, dst, { recursive: true, force: true });
      replacedCount += 1;
    }

    // Count final mods in serverDir/mods for accurate reporting (especially in merge mode)
    let finalModCount = normalized.modCount;
    const finalModsDir = path.join(serverDir, 'mods');
    if (fs.existsSync(finalModsDir) && fs.statSync(finalModsDir).isDirectory()) {
      finalModCount = fs
        .readdirSync(finalModsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar')).length;
    }

    const appliedAt = new Date().toISOString();
    const meta: CustomModpackInstalledInfo = {
      filename,
      layout: normalized.layout,
      modCount: finalModCount,
      mode,
      appliedAt,
      source,
    };
    fs.writeFileSync(path.join(serverDir, CUSTOM_PACK_METADATA_FILE), JSON.stringify(meta, null, 2), 'utf8');

    onLog?.(
      `[Custom Modpack] Applied "${filename}" (${normalized.layout}, ${mode} mode, ${replacedCount} item(s), ${finalModCount} mod JAR(s)) while preserving worlds & configs${skippedPreserved.length > 0 ? ` (${skippedPreserved.join(', ')})` : ''}.`
    );

    return {
      applied: true,
      layout: normalized.layout,
      mode,
      replacedCount,
      preservedEntries: skippedPreserved,
      modCount: finalModCount,
      filename,
      appliedAt,
    };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
