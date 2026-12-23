import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { InstanceUpdateCheckResult, InstanceUpdateOption, ServerInstance } from '@serverforge/shared';
import { extractZipSafely } from '../services/backup-scheduler.js';
import {
  readVintageStoryMetadata,
  SAFE_VS_VERSION_RE,
  syncVintageStoryServerConfig,
  VINTAGESTORY_METADATA_FILE,
  writeVintageStoryMetadata,
  type VintageStoryChannel,
  type VintageStoryMetadata,
} from './vintage-story-config.js';

export {
  readVintageStoryMetadata,
  syncVintageStoryServerConfig,
  VINTAGESTORY_METADATA_FILE,
  writeVintageStoryMetadata,
  type VintageStoryChannel,
  type VintageStoryMetadata,
};

export const VINTAGESTORY_API_BASE = 'https://api.vintagestory.at';
export const VINTAGESTORY_DOCKER_IMAGE = 'devidian/vintagestory';

const ALLOWED_VS_HOSTS = new Set([
  'api.vintagestory.at',
  'cdn.vintagestory.at',
  'vintagestory.at',
  'www.vintagestory.at',
]);

export interface VintageStoryReleaseSpec {
  channel: VintageStoryChannel;
  requestedVersion: string | null;
  dockerTag: string;
  dockerImage: string;
}

export interface VintageStoryManifestEntry {
  version: string;
  windowsUrl: string | null;
  linuxUrl: string | null;
  linuxArm64Url: string | null;
}

export interface InstallVintageStoryOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  forceUpdate?: boolean;
  overrideVersion?: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  checkDotNet?: boolean;
  execFileSyncImpl?: typeof execFileSync;
  onLog?: (line: string) => void;
}

export interface CheckVintageStoryUpdateOptions {
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function resolveVintageStoryReleaseSpec(
  config: Record<string, string | number | boolean> = {}
): VintageStoryReleaseSpec {
  const rawChannel = String(config.VS_CHANNEL ?? 'stable')
    .trim()
    .toLowerCase();
  const channel: VintageStoryChannel = rawChannel === 'unstable' ? 'unstable' : 'stable';
  const rawVersion = String(config.VS_VERSION ?? '').trim();

  if (rawVersion && rawVersion.toLowerCase() !== 'latest') {
    if (!SAFE_VS_VERSION_RE.test(rawVersion)) {
      throw new Error(
        `Invalid Vintage Story version "${rawVersion}". Use a semantic version like 1.22.7 or 1.23.0-rc.1.`
      );
    }
    return {
      channel,
      requestedVersion: rawVersion,
      dockerTag: rawVersion,
      dockerImage: `${VINTAGESTORY_DOCKER_IMAGE}:${rawVersion}`,
    };
  }

  const dockerTag = channel === 'unstable' ? 'unstable' : 'latest';
  return {
    channel,
    requestedVersion: null,
    dockerTag,
    dockerImage: `${VINTAGESTORY_DOCKER_IMAGE}:${dockerTag}`,
  };
}

function compareVsVersionsDesc(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.split('-');
    const nums = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
    const preMatch = pre?.match(/^(rc|pre)\.(\d+)$/);
    const preRank = !pre ? 3 : preMatch?.[1] === 'rc' ? 2 : 1;
    const preNum = preMatch ? Number.parseInt(preMatch[2], 10) : 0;
    return { nums, preRank, preNum };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pb.nums[i] ?? 0) - (pa.nums[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (pb.preRank !== pa.preRank) return pb.preRank - pa.preRank;
  return pb.preNum - pa.preNum;
}

function extractServerDownloadUrl(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object') return null;
  const urls = (entry as { urls?: Record<string, unknown> }).urls;
  if (!urls || typeof urls !== 'object') return null;
  const cdn = typeof urls.cdn === 'string' && urls.cdn.trim() ? urls.cdn.trim() : null;
  const local = typeof urls.local === 'string' && urls.local.trim() ? urls.local.trim() : null;
  return cdn ?? local;
}

export async function fetchVintageStoryManifest(
  channel: VintageStoryChannel,
  options: { apiBaseUrl?: string; fetchImpl?: typeof fetch } = {}
): Promise<VintageStoryManifestEntry[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = (options.apiBaseUrl ?? VINTAGESTORY_API_BASE).replace(/\/+$/, '');
  const url = `${base}/${channel}.json`;
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Vintage Story version API returned HTTP ${res.status} for ${channel}.json.`);
  }
  const raw = (await res.json()) as Record<string, Record<string, unknown>>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Unexpected Vintage Story version manifest format.');
  }

  const entries: VintageStoryManifestEntry[] = [];
  for (const [version, platforms] of Object.entries(raw)) {
    if (!SAFE_VS_VERSION_RE.test(version) || !platforms || typeof platforms !== 'object') continue;
    entries.push({
      version,
      windowsUrl: extractServerDownloadUrl(platforms.windowsserver),
      linuxUrl: extractServerDownloadUrl(platforms.linuxserver),
      linuxArm64Url: extractServerDownloadUrl(platforms.linuxserverarm64),
    });
  }
  entries.sort((a, b) => compareVsVersionsDesc(a.version, b.version));
  return entries;
}

export function checkDotNetRuntimeInstalled(execImpl: typeof execFileSync = execFileSync): {
  installed: boolean;
  runtimes: string[];
} {
  try {
    const out = execImpl('dotnet', ['--list-runtimes'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    });
    const runtimes = String(out)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.includes('Microsoft.NETCore.App'));
    return { installed: runtimes.length > 0, runtimes };
  } catch {
    return { installed: false, runtimes: [] };
  }
}

function assertAllowedVintageStoryUrl(rawUrl: string, apiBaseUrl?: string): URL {
  const parsed = new URL(rawUrl);
  const customHost = apiBaseUrl ? new URL(apiBaseUrl).hostname : null;
  const hostAllowed = ALLOWED_VS_HOSTS.has(parsed.hostname) || (customHost !== null && parsed.hostname === customHost);
  if (!hostAllowed) {
    throw new Error(`Refusing to download Vintage Story archive from untrusted host "${parsed.hostname}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== customHost) {
    throw new Error(`Refusing non-HTTPS Vintage Story download URL "${rawUrl}".`);
  }
  return parsed;
}

function extractTarGz(archivePath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    const proc = spawn('tar', ['-xzf', archivePath, '-C', destDir], { windowsHide: true });
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar extraction failed (exit ${code}): ${stderr.slice(0, 200)}`));
    });
  });
}

export async function installVintageStoryNative(
  instance: ServerInstance,
  serverDir: string,
  options: InstallVintageStoryOptions = {}
): Promise<{ exePath: string; installedVersion: string; channel: VintageStoryChannel; args: string[] }> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchImpl = options.fetchImpl ?? fetch;
  const onLog = options.onLog ?? (() => {});

  if (options.checkDotNet !== false) {
    const dotnet = checkDotNetRuntimeInstalled(options.execFileSyncImpl);
    if (!dotnet.installed) {
      throw new Error(
        'Vintage Story Native server requires the .NET Runtime (e.g. .NET 8/10) installed on this host. Install the .NET Runtime from https://dotnet.microsoft.com/download or switch this instance to Docker.'
      );
    }
  }

  const effectiveConfig = options.overrideVersion
    ? { ...instance.config, VS_VERSION: options.overrideVersion }
    : instance.config;
  const spec = resolveVintageStoryReleaseSpec(effectiveConfig);
  const binDir = path.join(serverDir, 'bin');
  const exeName = platform === 'win32' ? 'VintagestoryServer.exe' : 'VintagestoryServer';
  const exePath = path.join(binDir, exeName);
  const existingMeta = readVintageStoryMetadata(serverDir);

  if (
    !options.forceUpdate &&
    fs.existsSync(exePath) &&
    existingMeta &&
    existingMeta.channel === spec.channel &&
    (!spec.requestedVersion || existingMeta.installedVersion === spec.requestedVersion)
  ) {
    onLog(`[Vintage Story] Using installed v${existingMeta.installedVersion} (${existingMeta.channel}).`);
    return {
      exePath,
      installedVersion: existingMeta.installedVersion,
      channel: existingMeta.channel,
      args: ['--dataPath', serverDir],
    };
  }

  onLog(`[Vintage Story] Checking official ${spec.channel} release manifest...`);
  const manifest = await fetchVintageStoryManifest(spec.channel, {
    apiBaseUrl: options.apiBaseUrl,
    fetchImpl,
  });
  const target = spec.requestedVersion ? manifest.find((m) => m.version === spec.requestedVersion) : manifest[0];
  if (!target) {
    throw new Error(
      spec.requestedVersion
        ? `Vintage Story version "${spec.requestedVersion}" was not found in the ${spec.channel} channel.`
        : `No Vintage Story server builds were found in the ${spec.channel} channel.`
    );
  }

  const downloadUrl =
    platform === 'win32'
      ? target.windowsUrl
      : arch === 'arm64'
        ? (target.linuxArm64Url ?? target.linuxUrl)
        : target.linuxUrl;
  if (!downloadUrl) {
    throw new Error(`No ${platform}/${arch} server download URL found for Vintage Story ${target.version}.`);
  }

  const validatedUrl = assertAllowedVintageStoryUrl(downloadUrl, options.apiBaseUrl);
  const assetName = path.basename(validatedUrl.pathname) || `vs_server_${target.version}.zip`;
  onLog(`[Vintage Story] Downloading ${assetName} (v${target.version})...`);

  const res = await fetchImpl(validatedUrl.toString(), {
    headers: { 'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)' },
    redirect: 'follow',
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to download Vintage Story ${target.version} (HTTP ${res.status}).`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(serverDir, { recursive: true });
  const tmpArchive = path.join(serverDir, `.tmp-${Date.now()}-${assetName}`);
  fs.writeFileSync(tmpArchive, bytes);

  try {
    // Wipe ONLY bin/ so serverconfig.json, Saves/, and Mods/ are never touched
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.mkdirSync(binDir, { recursive: true });
    if (assetName.endsWith('.zip')) {
      extractZipSafely(tmpArchive, binDir);
    } else {
      await extractTarGz(tmpArchive, binDir);
    }
  } finally {
    fs.rmSync(tmpArchive, { force: true });
  }

  if (!fs.existsSync(exePath)) {
    throw new Error(`Extracted Vintage Story archive, but "${exeName}" was not found in ${binDir}.`);
  }
  if (platform !== 'win32') {
    try {
      fs.chmodSync(exePath, 0o755);
    } catch {
      // ignore chmod errors
    }
  }

  writeVintageStoryMetadata(serverDir, {
    installedVersion: target.version,
    installedAt: new Date().toISOString(),
    channel: spec.channel,
    assetName,
  });
  onLog(`[Vintage Story] Installed v${target.version} cleanly into ${binDir}.`);
  return { exePath, installedVersion: target.version, channel: spec.channel, args: ['--dataPath', serverDir] };
}

export async function checkVintageStoryUpdate(
  instance: ServerInstance,
  contentDir: string,
  options: CheckVintageStoryUpdateOptions = {}
): Promise<InstanceUpdateCheckResult> {
  const spec = resolveVintageStoryReleaseSpec(instance.config);
  const meta = readVintageStoryMetadata(contentDir);
  const currentVersionId = meta?.installedVersion ?? spec.requestedVersion;

  try {
    const manifest = await fetchVintageStoryManifest(spec.channel, options);
    const latest = manifest[0];
    if (!latest) {
      return {
        supported: true,
        kind: 'vintagestory_cdn',
        message: `No releases found on the Vintage Story ${spec.channel} channel.`,
        updateAvailable: false,
        currentVersionId,
        latestVersionId: null,
        latestVersionLabel: null,
        availableVersions: [],
        branch: spec.channel,
      };
    }

    const availableVersions: InstanceUpdateOption[] = manifest.slice(0, 12).map((entry) => ({
      id: entry.version,
      label: `v${entry.version} (${spec.channel})`,
      date: '',
      gameVersions: [entry.version],
    }));

    const updateAvailable = currentVersionId !== null ? currentVersionId !== latest.version : false;
    return {
      supported: true,
      kind: 'vintagestory_cdn',
      message: updateAvailable
        ? `Vintage Story ${latest.version} (${spec.channel}) is available (installed: ${currentVersionId}).`
        : currentVersionId
          ? `Vintage Story ${currentVersionId} (${spec.channel}) is up to date.`
          : `Latest Vintage Story ${spec.channel} release is ${latest.version}.`,
      updateAvailable,
      currentVersionId,
      latestVersionId: latest.version,
      latestVersionLabel: `v${latest.version}`,
      availableVersions,
      branch: spec.channel,
    };
  } catch (err) {
    return {
      supported: true,
      kind: 'vintagestory_cdn',
      message: err instanceof Error ? err.message : 'Unable to reach Vintage Story version API.',
      updateAvailable: false,
      currentVersionId,
      latestVersionId: null,
      latestVersionLabel: null,
      availableVersions: [],
      branch: spec.channel,
    };
  }
}
