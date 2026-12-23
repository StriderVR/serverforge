import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  InstanceUpdateCheckResult,
  InstanceUpdateOption,
  RimWorldWorkshopModEntry,
  ServerInstance,
} from '@serverforge/shared';
import { extractZipSafely } from '../services/backup-scheduler.js';
import { writeRimWorldModConfig } from '../services/rimworld-mod-config.js';

export const RIMWORLD_TOGETHER_REPO = 'RimWorld-Together/Rimworld-Together';
export const RIMWORLD_TOGETHER_LEGACY_16_TAG = '26.10.15.1';
export const RIMWORLD_TOGETHER_DOCKER_IMAGE = 'ghcr.io/rimworld-together/rimworld-together';
export const RIMWORLD_TOGETHER_METADATA_FILE = '.serverforge-rimworld-together.json';

const SAFE_RELEASE_TAG_RE = /^[A-Za-z0-9._()-]{1,40}$/;
const ALLOWED_GITHUB_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export interface RimWorldTogetherReleaseSpec {
  channel: '1.7' | '1.6' | 'custom';
  rimworldVersion: '1.7' | '1.6';
  githubTag: string;
  dockerTag: string;
  dockerImage: string;
}

export interface RimWorldTogetherMetadata {
  installedTag: string;
  installedAt: string;
  assetName: string;
  rimworldVersion: '1.7' | '1.6';
}

export interface InstallRimWorldTogetherOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  forceUpdate?: boolean;
  overrideTag?: string;
  downloadBaseUrl?: string;
  fetchImpl?: typeof fetch;
  onLog?: (line: string) => void;
}

export interface CheckRimWorldTogetherUpdateOptions {
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function normalizeGhcrTag(githubTag: string): string {
  const trimmed = githubTag.trim();
  return !trimmed || trimmed.toLowerCase() === 'latest' ? 'latest' : trimmed.replace(/[()]/g, '-');
}

export function resolveRimWorldTogetherRelease(
  config: Record<string, string | number | boolean> = {}
): RimWorldTogetherReleaseSpec {
  const rimworldVersion: '1.7' | '1.6' = String(config.RIMWORLD_VERSION ?? '1.7').trim() === '1.6' ? '1.6' : '1.7';
  const customTag = String(config.SERVER_RELEASE_TAG ?? '').trim();

  if (customTag && customTag.toLowerCase() !== 'latest') {
    if (!SAFE_RELEASE_TAG_RE.test(customTag) || customTag.includes('..')) {
      throw new Error(
        `Invalid RimWorld Together release tag "${customTag}". Use a GitHub release tag like 26.11.21.1_(1) or 26.10.15.1.`
      );
    }
    const dockerTag = normalizeGhcrTag(customTag);
    return {
      channel: 'custom',
      rimworldVersion,
      githubTag: customTag,
      dockerTag,
      dockerImage: `${RIMWORLD_TOGETHER_DOCKER_IMAGE}:${dockerTag}`,
    };
  }

  if (rimworldVersion === '1.6') {
    return {
      channel: '1.6',
      rimworldVersion: '1.6',
      githubTag: RIMWORLD_TOGETHER_LEGACY_16_TAG,
      dockerTag: RIMWORLD_TOGETHER_LEGACY_16_TAG,
      dockerImage: `${RIMWORLD_TOGETHER_DOCKER_IMAGE}:${RIMWORLD_TOGETHER_LEGACY_16_TAG}`,
    };
  }
  return {
    channel: '1.7',
    rimworldVersion: '1.7',
    githubTag: 'latest',
    dockerTag: 'latest',
    dockerImage: `${RIMWORLD_TOGETHER_DOCKER_IMAGE}:latest`,
  };
}

/** Computes RTServer's PasswordConfig.json hash: uppercase hex SHA-256 of UTF-8 input, or "" when blank. */
export function hashRimWorldTogetherPassword(password: string): string {
  return password ? crypto.createHash('sha256').update(password, 'utf8').digest('hex').toUpperCase() : '';
}

export function selectRimWorldTogetherAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  if (platform === 'win32') return 'Server-win-x64.zip';
  return arch === 'arm64' ? 'Server-linux-arm64.zip' : 'Server-linux-x64.zip';
}

export function readRimWorldTogetherMetadata(contentDir: string): RimWorldTogetherMetadata | null {
  const metaPath = path.join(contentDir, RIMWORLD_TOGETHER_METADATA_FILE);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<RimWorldTogetherMetadata>;
    if (typeof parsed.installedTag === 'string' && parsed.installedTag.trim()) {
      return {
        installedTag: parsed.installedTag.trim(),
        installedAt: typeof parsed.installedAt === 'string' ? parsed.installedAt : '',
        assetName: typeof parsed.assetName === 'string' ? parsed.assetName : '',
        rimworldVersion: parsed.rimworldVersion === '1.6' ? '1.6' : '1.7',
      };
    }
  } catch {
    // Ignore corrupted metadata
  }
  return null;
}

export function writeRimWorldTogetherMetadata(contentDir: string, meta: RimWorldTogetherMetadata): void {
  fs.mkdirSync(contentDir, { recursive: true });
  const metaPath = path.join(contentDir, RIMWORLD_TOGETHER_METADATA_FILE);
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

/** Syncs Configs/ServerConfig.json, Configs/PasswordConfig.json, and (if configured) Configs/ModConfig.json. */
export function syncRimWorldTogetherConfigs(
  contentDir: string,
  instance: Pick<ServerInstance, 'name' | 'ports' | 'config'>
): { serverConfigPath: string; passwordConfigPath: string } {
  const configsDir = path.join(contentDir, 'Configs');
  fs.mkdirSync(configsDir, { recursive: true });

  const serverConfigPath = path.join(configsDir, 'ServerConfig.json');
  const existing = readJsonObjectOrEmpty(serverConfigPath);
  const rawMax = Number(instance.config.MAX_PLAYERS ?? existing.MaxPlayers ?? 20);
  const maxPlayers = Number.isFinite(rawMax) ? Math.min(150, Math.max(1, Math.round(rawMax))) : 20;

  writeJsonAtomic(serverConfigPath, {
    ServerImageURL: '',
    Verbosity: 0,
    EnableServerTelemetry: true,
    ...existing,
    Name:
      String(instance.config.SERVER_NAME ?? instance.name ?? 'ServerForge RimWorld').trim() || 'ServerForge RimWorld',
    Description: String(
      instance.config.SERVER_DESCRIPTION ?? existing.Description ?? 'Hosted on demand via ServerForge'
    ),
    DiscordURL: String(instance.config.DISCORD_URL ?? existing.DiscordURL ?? '').trim(),
    SteamWorkshopURL: String(instance.config.STEAM_WORKSHOP_URL ?? existing.SteamWorkshopURL ?? '').trim(),
    IP: '0.0.0.0',
    Port: instance.ports.game ?? 25555,
    MaxPlayers: maxPlayers,
    DisplayChatInConsole:
      instance.config.DISPLAY_CHAT_IN_CONSOLE !== undefined
        ? Boolean(instance.config.DISPLAY_CHAT_IN_CONSOLE)
        : Boolean(existing.DisplayChatInConsole ?? true),
    UseUPnP: false,
    UseClientSave:
      instance.config.USE_CLIENT_SAVE !== undefined
        ? Boolean(instance.config.USE_CLIENT_SAVE)
        : Boolean(existing.UseClientSave ?? true),
    EnableServerBrowser:
      instance.config.ENABLE_SERVER_BROWSER !== undefined
        ? Boolean(instance.config.ENABLE_SERVER_BROWSER)
        : Boolean(existing.EnableServerBrowser ?? false),
  });

  const passwordConfigPath = path.join(configsDir, 'PasswordConfig.json');
  writeJsonAtomic(passwordConfigPath, {
    Password: hashRimWorldTogetherPassword(String(instance.config.SERVER_PASSWORD ?? '')),
  });

  if (typeof instance.config.RIMWORLD_MOD_MANIFEST === 'string' && instance.config.RIMWORLD_MOD_MANIFEST.trim()) {
    try {
      const parsed = JSON.parse(instance.config.RIMWORLD_MOD_MANIFEST) as {
        allowAllMods?: boolean;
        enforceSettings?: boolean;
        mods?: RimWorldWorkshopModEntry[];
      };
      if (Array.isArray(parsed.mods)) {
        writeRimWorldModConfig(contentDir, {
          allowAllMods: Boolean(parsed.allowAllMods),
          enforceSettings: Boolean(parsed.enforceSettings),
          mods: parsed.mods,
        });
      }
    } catch {
      // Ignore malformed manifest
    }
  }

  return { serverConfigPath, passwordConfigPath };
}

function assertAllowedDownloadUrl(rawUrl: string, allowCustomBase: boolean): void {
  if (allowCustomBase) return;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || !ALLOWED_GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Refused to download RimWorld Together archive from untrusted host: ${parsed.hostname}`);
  }
}

export async function installRimWorldTogetherNative(
  instance: Pick<ServerInstance, 'config'>,
  serverDir: string,
  options: InstallRimWorldTogetherOptions = {}
): Promise<{ exePath: string; installedTag: string; skipped: boolean }> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchImpl = options.fetchImpl ?? fetch;
  const onLog = options.onLog ?? (() => {});

  const effectiveConfig =
    options.overrideTag !== undefined
      ? { ...instance.config, SERVER_RELEASE_TAG: options.overrideTag }
      : instance.config;
  const release = resolveRimWorldTogetherRelease(effectiveConfig);
  const exeName = platform === 'win32' ? 'RTServer.exe' : 'RTServer';
  const exePath = path.join(serverDir, exeName);
  const existingMeta = readRimWorldTogetherMetadata(serverDir);

  if (
    !options.forceUpdate &&
    fs.existsSync(exePath) &&
    existingMeta &&
    (existingMeta.installedTag === release.githubTag ||
      (release.githubTag === 'latest' && existingMeta.rimworldVersion === release.rimworldVersion))
  ) {
    return { exePath, installedTag: existingMeta.installedTag, skipped: true };
  }

  const assetName = selectRimWorldTogetherAssetName(platform, arch);
  const baseUrl = (options.downloadBaseUrl ?? `https://github.com/${RIMWORLD_TOGETHER_REPO}`).replace(/\/+$/, '');
  const downloadUrl =
    release.githubTag === 'latest'
      ? `${baseUrl}/releases/latest/download/${encodeURIComponent(assetName)}`
      : `${baseUrl}/releases/download/${encodeURIComponent(release.githubTag)}/${encodeURIComponent(assetName)}`;

  assertAllowedDownloadUrl(downloadUrl, Boolean(options.downloadBaseUrl));
  onLog(`[RimWorld Together] Downloading ${assetName} (${release.githubTag})...`);

  const res = await fetchImpl(downloadUrl, { headers: { 'User-Agent': 'ServerForge' }, redirect: 'follow' });
  if (!res.ok) throw new Error(`Failed to download RimWorld Together server (${assetName}): HTTP ${res.status}`);
  if (res.url) assertAllowedDownloadUrl(res.url, Boolean(options.downloadBaseUrl));

  fs.mkdirSync(serverDir, { recursive: true });
  const tmpZip = path.join(serverDir, `.rwt-download-${Date.now()}.zip`);
  try {
    fs.writeFileSync(tmpZip, Buffer.from(await res.arrayBuffer()));
    extractZipSafely(tmpZip, serverDir);
  } finally {
    if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
  }

  if (!fs.existsSync(exePath)) {
    throw new Error(`RimWorld Together archive did not contain expected executable "${exeName}".`);
  }
  if (platform !== 'win32') fs.chmodSync(exePath, 0o755);

  const finalTagFromUrl = res.url?.match(/\/releases\/download\/([^/]+)\//)?.[1];
  const installedTag = finalTagFromUrl ? decodeURIComponent(finalTagFromUrl) : release.githubTag;
  writeRimWorldTogetherMetadata(serverDir, {
    installedTag,
    installedAt: new Date().toISOString(),
    assetName,
    rimworldVersion: release.rimworldVersion,
  });
  onLog(`[RimWorld Together] Installed ${exeName} (${installedTag}).`);
  return { exePath, installedTag, skipped: false };
}

function isLegacy16Tag(tag: string): boolean {
  const parts = tag
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number);
  const cutoff = [26, 10, 15, 1];
  for (let i = 0; i < Math.min(parts.length, cutoff.length); i++) {
    if (parts[i] < cutoff[i]) return true;
    if (parts[i] > cutoff[i]) return false;
  }
  return parts.length >= cutoff.length;
}

export async function checkRimWorldTogetherUpdate(
  instance: Pick<ServerInstance, 'config'>,
  contentDir: string,
  options: CheckRimWorldTogetherUpdateOptions = {}
): Promise<InstanceUpdateCheckResult> {
  const release = resolveRimWorldTogetherRelease(instance.config);
  const meta = readRimWorldTogetherMetadata(contentDir);
  const currentVersionId = meta?.installedTag ?? (release.githubTag !== 'latest' ? release.githubTag : null);

  if (release.channel === '1.6') {
    const updateAvailable = Boolean(currentVersionId && currentVersionId !== RIMWORLD_TOGETHER_LEGACY_16_TAG);
    return {
      supported: true,
      kind: 'github_release',
      message: updateAvailable
        ? `RimWorld 1.6 channel is pinned to final legacy release ${RIMWORLD_TOGETHER_LEGACY_16_TAG}.`
        : `RimWorld 1.6 channel is up to date (${RIMWORLD_TOGETHER_LEGACY_16_TAG} is the final RimWorld 1.6 release).`,
      updateAvailable,
      currentVersionId: currentVersionId ?? RIMWORLD_TOGETHER_LEGACY_16_TAG,
      latestVersionId: RIMWORLD_TOGETHER_LEGACY_16_TAG,
      latestVersionLabel: `${RIMWORLD_TOGETHER_LEGACY_16_TAG} (RimWorld 1.6 Legacy)`,
      availableVersions: [
        {
          id: RIMWORLD_TOGETHER_LEGACY_16_TAG,
          label: `${RIMWORLD_TOGETHER_LEGACY_16_TAG} (RimWorld 1.6 Legacy)`,
          date: '2026-10-16T00:00:00Z',
          gameVersions: ['1.6'],
        },
      ],
      branch: '1.6',
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  try {
    const res = await fetchImpl(`${apiBase}/repos/${RIMWORLD_TOGETHER_REPO}/releases?per_page=15`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ServerForge' },
    });
    if (!res.ok) throw new Error(`GitHub Releases API returned HTTP ${res.status}.`);
    const rawList = (await res.json()) as Array<{
      tag_name?: string;
      name?: string;
      draft?: boolean;
      prerelease?: boolean;
      published_at?: string;
    }>;
    const usable = rawList.filter(
      (r) => !r.draft && !r.prerelease && typeof r.tag_name === 'string' && r.tag_name.trim()
    );
    const filtered =
      release.rimworldVersion === '1.7' && release.channel !== 'custom'
        ? usable.filter((r) => !isLegacy16Tag(r.tag_name!))
        : usable;
    const candidates = filtered.length > 0 ? filtered : usable;
    const latest = candidates[0] ?? null;
    const latestTag = latest?.tag_name?.trim() ?? null;
    const updateAvailable = Boolean(
      latestTag && (!currentVersionId || (currentVersionId !== 'latest' && currentVersionId !== latestTag))
    );

    const availableVersions: InstanceUpdateOption[] = candidates.slice(0, 12).map((r) => {
      const tag = r.tag_name!.trim();
      return {
        id: tag,
        label: r.name?.trim() || tag,
        date: r.published_at ?? '',
        gameVersions: [isLegacy16Tag(tag) ? '1.6' : '1.7'],
      };
    });

    return {
      supported: true,
      kind: 'github_release',
      message: updateAvailable
        ? `New RimWorld Together release available: ${latestTag}`
        : latestTag
          ? `RimWorld Together is up to date (${latestTag}).`
          : 'No RimWorld Together releases found on GitHub.',
      updateAvailable,
      currentVersionId,
      latestVersionId: latestTag,
      latestVersionLabel: latest?.name?.trim() || latestTag,
      availableVersions,
      branch: release.rimworldVersion,
    };
  } catch (err) {
    return {
      supported: true,
      kind: 'github_release',
      message: err instanceof Error ? err.message : 'Unable to reach GitHub Releases API.',
      updateAvailable: false,
      currentVersionId,
      latestVersionId: null,
      latestVersionLabel: null,
      availableVersions: [],
      branch: release.rimworldVersion,
    };
  }
}
