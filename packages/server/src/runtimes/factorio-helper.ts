import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  FactorioEdition,
  FactorioReadinessResult,
  FactorioRuntimeInstallResult,
  FactorioSourceValidation,
  FactorioWslState,
  ServerInstance,
} from '@serverforge/shared';

export const FACTORIO_LINUX_HEADLESS_URL = 'https://factorio.com/get-download/stable/headless/linux64';
export const SERVERFORGE_WSL_DISTRO = 'ServerForge-Linux';
export const UBUNTU_BASE_RELEASE_DIR_URL = 'https://cdimage.ubuntu.com/ubuntu-base/releases/noble/release';
export const UBUNTU_BASE_FALLBACK_URL =
  'https://cdimage.ubuntu.com/ubuntu-base/releases/noble/release/ubuntu-base-24.04.5-base-amd64.tar.gz';
export const MOZILLA_CA_BUNDLE_URL = 'https://curl.se/ca/cacert.pem';

export type DetectedFactorioOrigin = 'instance' | 'steam' | 'registry' | 'gog' | 'standalone';

export interface DetectedFactorio {
  exePath: string;
  rootDir: string;
  source: 'instance' | 'local';
  origin: DetectedFactorioOrigin;
}

export type RegQueryFn = (key: string, valueName: string) => Promise<string | null>;

export interface WslExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type WslExecFn = (
  command: string,
  args: string[],
  timeoutMs?: number
) => Promise<WslExecResult>;

export interface WslProbeStatus {
  state: FactorioWslState;
  distro: string | null;
  detail: string;
}

export interface WindowsFactorioRegistryDiscovery {
  steamRoots: string[];
  factorioRoots: Array<{ rootDir: string; origin: Exclude<DetectedFactorioOrigin, 'instance'> }>;
}

export interface FindFactorioOptions {
  searchDirs?: string[];
  steamVdfPaths?: string[];
  extraSteamRoots?: string[];
  extraCandidateRoots?: Array<{ rootDir: string; origin: Exclude<DetectedFactorioOrigin, 'instance'> }>;
  driveLetters?: string[];
  regQuery?: RegQueryFn;
  skipRegistry?: boolean;
  skipDefaultWindowsScan?: boolean;
}

export interface ProbeFactorioReadinessOptions {
  serverDir?: string;
  sourceOverride?: string;
  username?: string;
  token?: string;
  edition?: FactorioEdition;
  platform?: NodeJS.Platform;
  dockerAvailable?: boolean;
  wslAvailableOverride?: boolean;
  wslStatusOverride?: WslProbeStatus;
  execWsl?: WslExecFn;
  findOptions?: FindFactorioOptions;
}

/**
 * Normalizes a user-pasted path or URL by trimming whitespace and stripping surrounding quotes
 * (such as those added by Windows Explorer's "Copy as path").
 */
export function normalizeFactorioSourceInput(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Builds the official Wube Factorio Windows 64-bit ZIP download URL using a Factorio.com account token.
 * Supports both Base Game (`alpha`) and Space Age (`expansion`) editions.
 */
export function buildFactorioWin64DownloadUrl(
  username: string,
  token: string,
  edition: FactorioEdition = 'alpha'
): string {
  const channel = edition === 'expansion' ? 'expansion' : 'alpha';
  return `https://www.factorio.com/get-download/stable/${channel}/win64-manual?username=${encodeURIComponent(username.trim())}&token=${encodeURIComponent(token.trim())}`;
}

/**
 * Parses Steam's `libraryfolders.vdf` to extract all configured Steam library root directories.
 */
export function parseSteamLibraryFoldersVdf(vdfContent: string): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const pathRegex = /"path"\s+"([^"]+)"/gi;
  let match: RegExpExecArray | null;
  while ((match = pathRegex.exec(vdfContent)) !== null) {
    const normalized = match[1].replace(/\\\\/g, '\\').trim();
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(normalized);
    }
  }
  return dirs;
}

/**
 * Parses the string value returned by `reg.exe query <key> /v <valueName>`.
 */
export function parseRegQueryValue(output: string, valueName: string): string | null {
  const escapedName = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*${escapedName}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, 'im');
  const match = output.match(re);
  if (!match) return null;
  let val = match[1].trim();
  if (!val) return null;
  // Steam stores SteamPath with forward slashes (e.g. "d:/games/steam"); normalize Windows drive paths.
  if (/^[A-Za-z]:\//.test(val)) {
    val = val.replace(/\//g, '\\');
  }
  return val;
}

function defaultRegQuery(key: string, valueName: string): Promise<string | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', key, '/v', valueName], { timeout: 2000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) {
        resolve(null);
        return;
      }
      resolve(parseRegQueryValue(String(stdout), valueName));
    });
  });
}

function joinForRoot(root: string, ...parts: string[]): string {
  if (root.startsWith('/') && process.platform !== 'win32') {
    return path.posix.join(root, ...parts);
  }
  return path.win32.join(root, ...parts);
}

/**
 * Queries standard Windows Registry locations for Steam install roots, Steam App 427520 (Factorio),
 * GOG Galaxy Factorio, and Wube standalone Factorio installer paths.
 */
export async function discoverWindowsFactorioAndSteamPaths(
  options: { regQuery?: RegQueryFn } = {}
): Promise<WindowsFactorioRegistryDiscovery> {
  const query = options.regQuery ?? defaultRegQuery;

  const steamQueries: Array<[string, string]> = [
    ['HKCU\\Software\\Valve\\Steam', 'SteamPath'],
    ['HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'],
    ['HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath'],
  ];

  const factorioQueries: Array<[string, string, Exclude<DetectedFactorioOrigin, 'instance'>]> = [
    ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Steam App 427520', 'InstallLocation', 'steam'],
    ['HKLM\\SOFTWARE\\WOW6432Node\\GOG.com\\Games\\1456265645', 'path', 'gog'],
    ['HKLM\\SOFTWARE\\GOG.com\\Games\\1456265645', 'path', 'gog'],
    ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Factorio_is1', 'InstallLocation', 'registry'],
    ['HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Factorio_is1', 'InstallLocation', 'registry'],
    ['HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Factorio_is1', 'InstallLocation', 'registry'],
  ];

  const [steamValues, factorioValues] = await Promise.all([
    Promise.all(steamQueries.map(([k, v]) => query(k, v).catch(() => null))),
    Promise.all(
      factorioQueries.map(async ([k, v, origin]) => ({
        rootDir: await query(k, v).catch(() => null),
        origin,
      }))
    ),
  ]);

  const steamRoots: string[] = [];
  const seenSteam = new Set<string>();
  for (const val of steamValues) {
    if (!val) continue;
    const cleaned = normalizeFactorioSourceInput(val);
    const key = cleaned.toLowerCase();
    if (cleaned && !seenSteam.has(key)) {
      seenSteam.add(key);
      steamRoots.push(cleaned);
    }
  }

  const factorioRoots: Array<{ rootDir: string; origin: Exclude<DetectedFactorioOrigin, 'instance'> }> = [];
  const seenFac = new Set<string>();
  for (const entry of factorioValues) {
    if (!entry.rootDir) continue;
    const cleaned = normalizeFactorioSourceInput(entry.rootDir);
    const key = cleaned.toLowerCase();
    if (cleaned && !seenFac.has(key)) {
      seenFac.add(key);
      factorioRoots.push({ rootDir: cleaned, origin: entry.origin });
    }
  }

  return { steamRoots, factorioRoots };
}

/**
 * Resolves a Factorio executable inside a given root directory (`bin/x64/factorio.exe` or `bin/x64/factorio`).
 */
export function findFactorioExecutableInRoot(
  rootDir: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  const relCandidates =
    platform === 'win32'
      ? [path.join('bin', 'x64', 'factorio.exe'), path.join('x64', 'factorio.exe'), 'factorio.exe']
      : [path.join('bin', 'x64', 'factorio'), path.join('x64', 'factorio'), 'factorio'];

  for (const rel of relCandidates) {
    const full = path.join(rootDir, rel);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    } catch {
      // ignore stat errors
    }
  }
  return null;
}

/**
 * Checks whether a file path directly points to a Factorio executable for the target platform.
 */
export function isFactorioExecutableFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  const base = path.basename(filePath).toLowerCase();
  return platform === 'win32' ? base === 'factorio.exe' : base === 'factorio';
}

/**
 * Locates an existing Factorio installation synchronously, checking the instance's own `serverDir` first
 * and then scanning Steam libraries and common Windows/Linux installation paths.
 */
export function findLocalFactorioInstall(
  serverDir: string,
  platform: NodeJS.Platform = process.platform,
  options: FindFactorioOptions = {}
): DetectedFactorio | null {
  if (serverDir) {
    const inInstance = findFactorioExecutableInRoot(serverDir, platform);
    if (inInstance) {
      return { exePath: inInstance, rootDir: serverDir, source: 'instance', origin: 'instance' };
    }
  }

  const candidateRoots: Array<{ rootDir: string; origin: Exclude<DetectedFactorioOrigin, 'instance'> }> = [];
  for (const dir of options.searchDirs ?? []) {
    candidateRoots.push({ rootDir: dir, origin: 'standalone' });
  }
  for (const extra of options.extraCandidateRoots ?? []) {
    candidateRoots.push(extra);
  }

  if (platform === 'win32') {
    const vdfPaths: string[] = [];
    const seenVdf = new Set<string>();
    const addVdf = (p: string) => {
      const key = p.toLowerCase();
      if (!seenVdf.has(key)) {
        seenVdf.add(key);
        vdfPaths.push(p);
      }
    };

    for (const steamRoot of options.extraSteamRoots ?? []) {
      addVdf(joinForRoot(steamRoot, 'steamapps', 'libraryfolders.vdf'));
      candidateRoots.push({
        rootDir: joinForRoot(steamRoot, 'steamapps', 'common', 'Factorio'),
        origin: 'steam',
      });
    }

    const defaultVdfPaths =
      options.steamVdfPaths ??
      (options.skipDefaultWindowsScan
        ? []
        : [
            'C:\\Program Files (x86)\\Steam\\steamapps\\libraryfolders.vdf',
            'C:\\Program Files\\Steam\\steamapps\\libraryfolders.vdf',
          ]);
    for (const vdfPath of defaultVdfPaths) {
      addVdf(vdfPath);
    }

    for (const vdfPath of vdfPaths) {
      if (!fs.existsSync(vdfPath)) continue;
      try {
        const raw = fs.readFileSync(vdfPath, 'utf8');
        for (const libRoot of parseSteamLibraryFoldersVdf(raw)) {
          candidateRoots.push({
            rootDir: joinForRoot(libRoot, 'steamapps', 'common', 'Factorio'),
            origin: 'steam',
          });
        }
      } catch {
        // ignore unreadable VDF
      }
    }

    if (!options.skipDefaultWindowsScan) {
      const drives = options.driveLetters ?? ['C', 'D', 'E', 'F', 'G'];
      candidateRoots.push(
        { rootDir: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Factorio', origin: 'steam' },
        { rootDir: 'C:\\Program Files\\Steam\\steamapps\\common\\Factorio', origin: 'steam' },
        { rootDir: 'C:\\Program Files (x86)\\GOG Galaxy\\Games\\Factorio', origin: 'gog' },
        { rootDir: 'C:\\Program Files\\GOG Galaxy\\Games\\Factorio', origin: 'gog' },
        { rootDir: 'C:\\Program Files\\Factorio', origin: 'standalone' },
        { rootDir: 'C:\\Program Files (x86)\\Factorio', origin: 'standalone' }
      );
      if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
        candidateRoots.push({
          rootDir: path.win32.join(process.env.LOCALAPPDATA, 'Factorio'),
          origin: 'standalone',
        });
      }
      for (const drive of drives) {
        const letter = drive.replace(/[:\\]/g, '').toUpperCase();
        if (!letter) continue;
        candidateRoots.push(
          { rootDir: `${letter}:\\SteamLibrary\\steamapps\\common\\Factorio`, origin: 'steam' },
          { rootDir: `${letter}:\\Steam\\steamapps\\common\\Factorio`, origin: 'steam' },
          { rootDir: `${letter}:\\GOG Games\\Factorio`, origin: 'gog' },
          { rootDir: `${letter}:\\Games\\Factorio`, origin: 'standalone' },
          { rootDir: `${letter}:\\Factorio`, origin: 'standalone' }
        );
      }
    }
  }

  const seen = new Set<string>();
  for (const candidate of candidateRoots) {
    const key = platform === 'win32' ? candidate.rootDir.toLowerCase() : candidate.rootDir;
    if (seen.has(key)) continue;
    seen.add(key);

    const exe = findFactorioExecutableInRoot(candidate.rootDir, platform);
    if (exe) {
      return { exePath: exe, rootDir: candidate.rootDir, source: 'local', origin: candidate.origin };
    }
  }

  return null;
}

/**
 * Locates an existing Factorio installation asynchronously, including Windows Registry discovery
 * for custom Steam install locations, Steam App 427520, GOG Galaxy, and Wube standalone installs.
 */
export async function findLocalFactorioInstallAsync(
  serverDir: string,
  platform: NodeJS.Platform = process.platform,
  options: FindFactorioOptions = {}
): Promise<DetectedFactorio | null> {
  if (serverDir) {
    const inInstance = findFactorioExecutableInRoot(serverDir, platform);
    if (inInstance) {
      return { exePath: inInstance, rootDir: serverDir, source: 'instance', origin: 'instance' };
    }
  }

  let extraSteamRoots = [...(options.extraSteamRoots ?? [])];
  let extraCandidateRoots = [...(options.extraCandidateRoots ?? [])];

  const shouldQueryRegistry =
    platform === 'win32' &&
    !options.skipRegistry &&
    (Boolean(options.regQuery) || process.platform === 'win32');

  if (shouldQueryRegistry) {
    const regResult = await discoverWindowsFactorioAndSteamPaths({ regQuery: options.regQuery });
    extraSteamRoots = [...extraSteamRoots, ...regResult.steamRoots];
    extraCandidateRoots = [...extraCandidateRoots, ...regResult.factorioRoots];
  }

  return findLocalFactorioInstall(serverDir, platform, {
    ...options,
    extraSteamRoots,
    extraCandidateRoots,
  });
}

/**
 * Validates a user-provided `FACTORIO_SOURCE` override (local folder, direct executable, archive file, or HTTP(S) URL).
 */
export function validateFactorioSource(
  rawSource: string,
  platform: NodeJS.Platform = process.platform
): FactorioSourceValidation {
  const cleaned = normalizeFactorioSourceInput(rawSource);
  if (!cleaned) {
    return { valid: false, message: 'No FACTORIO_SOURCE path or URL provided.' };
  }

  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return {
          valid: true,
          kind: 'url',
          resolvedPath: cleaned,
          message: 'Download URL looks valid. ServerForge will download & extract it on Start.',
        };
      }
    } catch {
      return { valid: false, message: 'Invalid download URL format.' };
    }
  }

  if (!fs.existsSync(cleaned)) {
    return {
      valid: false,
      message: `Path not found on this server PC: ${cleaned}`,
    };
  }

  const stat = fs.statSync(cleaned);
  if (stat.isDirectory()) {
    const exe = findFactorioExecutableInRoot(cleaned, platform);
    if (exe) {
      return {
        valid: true,
        kind: 'directory',
        resolvedPath: exe,
        message: `Found Factorio executable at ${exe}`,
      };
    }
    // Also check one nested folder level (e.g. user extracted Factorio_2.0.x.zip into a wrapper folder)
    try {
      const entries = fs.readdirSync(cleaned, { withFileTypes: true }).filter((e) => e.isDirectory());
      for (const entry of entries) {
        const nestedExe = findFactorioExecutableInRoot(path.join(cleaned, entry.name), platform);
        if (nestedExe) {
          return {
            valid: true,
            kind: 'directory',
            resolvedPath: nestedExe,
            message: `Found Factorio executable at ${nestedExe}`,
          };
        }
      }
    } catch {
      // ignore readdir errors
    }

    const expectedExe = platform === 'win32' ? 'bin/x64/factorio.exe' : 'bin/x64/factorio';
    return {
      valid: false,
      kind: 'directory',
      message: `Folder exists, but no Factorio executable was found inside (expected ${expectedExe}).`,
    };
  }

  if (stat.isFile()) {
    if (isFactorioExecutableFile(cleaned, platform)) {
      return {
        valid: true,
        kind: 'executable',
        resolvedPath: cleaned,
        message: `Found Factorio executable at ${cleaned}`,
      };
    }

    const lower = cleaned.toLowerCase();
    if (lower.endsWith('.zip') || lower.endsWith('.tar.xz') || lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
      return {
        valid: true,
        kind: 'archive',
        resolvedPath: cleaned,
        message: `Found Factorio archive (${path.basename(cleaned)}). ServerForge will extract it into the server folder on Start.`,
      };
    }

    return {
      valid: false,
      message: `File exists, but expected a Factorio folder, ${platform === 'win32' ? 'factorio.exe' : 'factorio'}, or a .zip / .tar.xz / .tar.gz archive.`,
    };
  }

  return { valid: false, message: `Unsupported path type: ${cleaned}` };
}

/**
 * Converts a Windows drive path (e.g. `C:\ServerForge\data\server`) to a WSL `/mnt/c/...` path.
 */
export function toWslPath(windowsPath: string): string {
  const normalized = windowsPath.replace(/\\/g, '/');
  const driveMatch = normalized.match(/^([A-Za-z]):\/(.*)$/);
  if (driveMatch) {
    return `/mnt/${driveMatch[1].toLowerCase()}/${driveMatch[2]}`;
  }
  return normalized;
}

/**
 * Strips UTF-16LE NUL bytes and BOM from `wsl.exe` output so parsing works cleanly on all Windows builds.
 */
export function cleanWslOutput(raw: string): string {
  return raw.replace(/\u0000/g, '').replace(/^\uFEFF/, '').trim();
}

export function defaultWslExec(
  command: string,
  args: string[],
  timeoutMs = 10_000
): Promise<WslExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, WSL_UTF8: '1' },
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
            ? Number((err as NodeJS.ErrnoException & { code?: number }).code)
            : err
              ? 1
              : 0;
        resolve({
          exitCode,
          stdout: cleanWslOutput(String(stdout ?? '')),
          stderr: cleanWslOutput(String(stderr ?? '')),
        });
      }
    );
  });
}

const WSL_DISABLED_RE =
  /(0x80370102|0x800701bc|0x8007019e|virtual machine platform|optional component is not enabled|feature is not enabled|wsl\s*2\s*(?:is not supported|requires an update)|must be updated|kernel component|kernel file is not found|class not registered|windows subsystem for linux has not been enabled|windows subsystem for linux is not installed)/i;

/**
 * Inspects Windows Subsystem for Linux (WSL2) readiness in detail, distinguishing:
 * - `ready`: ServerForge-Linux or an existing WSL distro is ready to run commands
 * - `engine_ready_no_distro`: WSL2 engine + kernel are enabled on Windows, just no Linux distro is installed yet
 * - `needs_enable`: Windows Virtual Machine Platform / WSL2 features are not enabled yet
 */
export async function probeWslStatus(options: {
  platform?: NodeJS.Platform;
  execWsl?: WslExecFn;
} = {}): Promise<WslProbeStatus> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return { state: 'unsupported', distro: null, detail: 'WSL2 is only used on Windows.' };
  }
  const execWsl = options.execWsl ?? defaultWslExec;

  // 1. Check our dedicated managed distro first
  const managed = await execWsl('wsl.exe', ['-d', SERVERFORGE_WSL_DISTRO, '-e', 'true'], 6000);
  if (managed.exitCode === 0) {
    return {
      state: 'ready',
      distro: SERVERFORGE_WSL_DISTRO,
      detail: `${SERVERFORGE_WSL_DISTRO} runtime is installed and ready.`,
    };
  }

  // 2. Check whether the default WSL distro already works
  const defaultDistro = await execWsl('wsl.exe', ['-e', 'true'], 6000);
  if (defaultDistro.exitCode === 0) {
    return {
      state: 'ready',
      distro: null,
      detail: 'An existing WSL2 Linux distribution is installed and ready.',
    };
  }

  // 2b. If default distro failed (e.g. Docker Desktop set docker-desktop-data as default),
  // check any other installed non-Docker distro.
  const listRes = await execWsl('wsl.exe', ['--list', '--quiet'], 5000);
  if (listRes.exitCode === 0 && listRes.stdout) {
    const candidates = listRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((name) => name && !/^docker-desktop/i.test(name) && name !== SERVERFORGE_WSL_DISTRO);
    for (const candidate of candidates) {
      const check = await execWsl('wsl.exe', ['-d', candidate, '-e', 'true'], 6000);
      if (check.exitCode === 0) {
        return {
          state: 'ready',
          distro: candidate,
          detail: `Existing WSL2 Linux distribution (${candidate}) is installed and ready.`,
        };
      }
    }
  }

  // 3. Check if the WSL2 engine & kernel are enabled on Windows (even with 0 distros installed)
  const [statusRes, versionRes] = await Promise.all([
    execWsl('wsl.exe', ['--status'], 5000),
    execWsl('wsl.exe', ['--version'], 5000),
  ]);

  const combinedStatus = `${statusRes.stdout}\n${statusRes.stderr}`.trim();
  const combinedVersion = `${versionRes.stdout}\n${versionRes.stderr}`.trim();

  const hasDisabledError = WSL_DISABLED_RE.test(combinedStatus) || WSL_DISABLED_RE.test(combinedVersion);
  const hasKernel =
    (versionRes.exitCode === 0 && /kernel version\s*:/i.test(combinedVersion)) ||
    (statusRes.exitCode === 0 && /kernel version\s*:/i.test(combinedStatus));
  const explicitlyV1 = /default version\s*:\s*1\b/i.test(combinedStatus);
  const statusIndicatesWsl2 =
    !explicitlyV1 &&
    (/default version\s*:\s*2/i.test(combinedStatus) ||
      /no installed distributions/i.test(combinedStatus));

  if (!hasDisabledError && (hasKernel || (statusRes.exitCode === 0 && statusIndicatesWsl2))) {
    return {
      state: 'engine_ready_no_distro',
      distro: null,
      detail:
        'WSL2 is enabled on Windows with no Linux distribution installed yet — ServerForge will auto-install its lightweight Linux runtime automatically.',
    };
  }

  return {
    state: 'needs_enable',
    distro: null,
    detail:
      combinedStatus ||
      combinedVersion ||
      'Windows Subsystem for Linux (WSL2) is not enabled yet on this PC.',
  };
}

/**
 * Checks whether Windows Subsystem for Linux (WSL2) is ready or can auto-bootstrap a distro.
 */
export async function probeWslAvailable(options: {
  platform?: NodeJS.Platform;
  execWsl?: WslExecFn;
} = {}): Promise<boolean> {
  const status = await probeWslStatus(options);
  return status.state === 'ready' || status.state === 'engine_ready_no_distro';
}

/**
 * Resolves the latest official Canonical Ubuntu 24.04 Base amd64 rootfs tarball URL (~29 MB).
 */
export async function resolveUbuntuBaseRootfsUrl(fetchImpl: typeof fetch = fetch): Promise<string> {
  try {
    const res = await fetchImpl(`${UBUNTU_BASE_RELEASE_DIR_URL}/SHA256SUMS`, {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const text = await res.text();
      const matches = [...text.matchAll(/ubuntu-base-24\.04(?:\.(\d+))?-base-amd64\.tar\.gz/g)];
      if (matches.length > 0) {
        matches.sort((a, b) => Number(b[1] ?? 0) - Number(a[1] ?? 0));
        return `${UBUNTU_BASE_RELEASE_DIR_URL}/${matches[0][0]}`;
      }
    }
  } catch {
    // fall back to known LTS release URL
  }
  return UBUNTU_BASE_FALLBACK_URL;
}

/**
 * Safely ensures `[wsl2]\nnetworkingMode=mirrored` is configured in the user's `.wslconfig`
 * without clobbering any existing user settings, so external LAN/WAN UDP game traffic reaches
 * WSL2 directly on the Windows host IP without multi-NAT issues.
 */
export function ensureWslMirroredNetworkingConfig(wslConfigPath?: string): {
  path: string;
  updated: boolean;
} {
  const targetPath = wslConfigPath ?? path.join(os.homedir(), '.wslconfig');
  let existing = '';
  if (fs.existsSync(targetPath)) {
    try {
      existing = fs.readFileSync(targetPath, 'utf8');
    } catch {
      return { path: targetPath, updated: false };
    }
  }

  // Respect any explicit networkingMode already configured by the user
  if (/^\s*networkingMode\s*=/im.test(existing)) {
    return { path: targetPath, updated: false };
  }

  let nextContent: string;
  if (!existing.trim()) {
    nextContent = '[wsl2]\nnetworkingMode=mirrored\n';
  } else if (/^\s*\[wsl2\]\s*$/im.test(existing)) {
    nextContent = existing.replace(/^(\s*\[wsl2\]\s*)$/im, '$1\nnetworkingMode=mirrored');
    if (!nextContent.endsWith('\n')) nextContent += '\n';
  } else {
    const sep = existing.endsWith('\n') ? '\n' : '\n\n';
    nextContent = `${existing}${sep}[wsl2]\nnetworkingMode=mirrored\n`;
  }

  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, nextContent, 'utf8');
    return { path: targetPath, updated: true };
  } catch {
    return { path: targetPath, updated: false };
  }
}

/**
 * Ensures a usable WSL2 Linux distribution is available on Windows.
 * If WSL2 is enabled with no distro installed yet, automatically downloads Canonical's
 * minimal 29 MB Ubuntu 24.04 Base rootfs and imports it silently as `ServerForge-Linux`
 * (zero Microsoft Store or interactive username/password prompts).
 */
export async function ensureServerForgeWslDistro(
  toolsDir: string,
  onLog: (line: string) => void,
  options: {
    execWsl?: WslExecFn;
    downloadFile: (url: string, destPath: string, label: string) => Promise<void>;
    fetchImpl?: typeof fetch;
    wslConfigPath?: string;
    platform?: NodeJS.Platform;
  }
): Promise<string | null> {
  const execWsl = options.execWsl ?? defaultWslExec;
  const status = await probeWslStatus({ platform: options.platform ?? 'win32', execWsl });

  if (status.state === 'ready') {
    return status.distro;
  }

  if (status.state !== 'engine_ready_no_distro') {
    throw new Error(
      'Windows Linux runtime (WSL2) is not enabled yet. Click "Enable & Auto-Download Factorio" on the server page to enable it once.'
    );
  }

  const wslBaseDir = path.join(toolsDir, 'wsl-linux');
  const distroDir = path.join(wslBaseDir, 'distro');
  const rootfsArchive = path.join(wslBaseDir, 'ubuntu-base-amd64.tar.gz');
  fs.mkdirSync(distroDir, { recursive: true });

  const cfgRes = ensureWslMirroredNetworkingConfig(options.wslConfigPath);
  if (cfgRes.updated) {
    onLog('[Factorio] Configured WSL2 mirrored networking (.wslconfig) so LAN/WAN players can connect directly.');
  }

  const rootfsUrl = await resolveUbuntuBaseRootfsUrl(options.fetchImpl ?? fetch);
  onLog(
    `[Factorio] WSL2 is enabled with no Linux runtime yet — auto-downloading lightweight Ubuntu Base runtime (~29 MB)...`
  );
  await options.downloadFile(rootfsUrl, rootfsArchive, 'ServerForge Linux Runtime');

  onLog(`[Factorio] Registering isolated ${SERVERFORGE_WSL_DISTRO} WSL2 runtime (no login or Store required)...`);
  const importRes = await execWsl(
    'wsl.exe',
    ['--import', SERVERFORGE_WSL_DISTRO, distroDir, rootfsArchive, '--version', '2'],
    120_000
  );
  fs.rmSync(rootfsArchive, { force: true });

  if (importRes.exitCode !== 0) {
    const errText = `${importRes.stderr}\n${importRes.stdout}`.trim();
    if (WSL_DISABLED_RE.test(errText)) {
      throw new Error(
        'Windows Virtual Machine Platform is not active yet. Click "Enable & Auto-Download Factorio" on the server page and restart Windows once to activate WSL2.'
      );
    }
    throw new Error(
      `Failed to import ${SERVERFORGE_WSL_DISTRO} into WSL2 (exit ${importRes.exitCode})${errText ? `: ${errText.slice(0, 260)}` : ''}`
    );
  }

  // Install root CA certificates into ServerForge-Linux so Factorio player verification over HTTPS succeeds
  const cacertTemp = path.join(wslBaseDir, 'cacert.pem');
  try {
    await options.downloadFile(MOZILLA_CA_BUNDLE_URL, cacertTemp, 'Root CA Certificates');
    if (fs.existsSync(cacertTemp)) {
      const wslCacert = toWslPath(cacertTemp).replace(/'/g, "'\\''");
      await execWsl(
        'wsl.exe',
        [
          '-d',
          SERVERFORGE_WSL_DISTRO,
          '-e',
          'sh',
          '-c',
          `mkdir -p /etc/ssl/certs && cp '${wslCacert}' /etc/ssl/certs/ca-certificates.crt && chmod 644 /etc/ssl/certs/ca-certificates.crt`,
        ],
        15_000
      );
    }
  } catch {
    // Non-fatal; Factorio can still boot on LAN or if host certs exist
  } finally {
    fs.rmSync(cacertTemp, { force: true });
  }

  const verifyRes = await execWsl('wsl.exe', ['-d', SERVERFORGE_WSL_DISTRO, '-e', 'true'], 10_000);
  if (verifyRes.exitCode !== 0) {
    const errText = `${verifyRes.stderr}\n${verifyRes.stdout}`.trim();
    throw new Error(
      `${SERVERFORGE_WSL_DISTRO} was imported, but WSL2 could not start it yet${errText ? `: ${errText.slice(0, 220)}` : '. Try restarting Windows once to finish enabling virtualization.'}`
    );
  }

  onLog(`[Factorio] ${SERVERFORGE_WSL_DISTRO} runtime is ready!`);
  return SERVERFORGE_WSL_DISTRO;
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Enables Windows Subsystem for Linux (WSL2) with one click via direct Administrator execution
 * or a Windows UAC elevation prompt (`wsl --install --no-distribution`, with DISM fallback),
 * avoiding Microsoft Store and interactive Ubuntu prompts.
 */
export async function enableWindowsWslRuntime(options: {
  platform?: NodeJS.Platform;
  isAdmin?: boolean;
  tmpDir: string;
  execWsl?: WslExecFn;
  wslConfigPath?: string;
} ): Promise<FactorioRuntimeInstallResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      ok: true,
      needsReboot: false,
      method: 'already_ready',
      wslState: 'unsupported',
      message: 'Linux already downloads and runs the free official Factorio dedicated server natively.',
    };
  }

  const execWsl = options.execWsl ?? defaultWslExec;
  const before = await probeWslStatus({ platform, execWsl });
  if (before.state === 'ready' || before.state === 'engine_ready_no_distro') {
    ensureWslMirroredNetworkingConfig(options.wslConfigPath);
    return {
      ok: true,
      needsReboot: false,
      method: 'already_ready',
      wslState: before.state,
      message:
        'Windows Linux runtime (WSL2) is already enabled! Click Start to automatically download and boot the free official Factorio server.',
    };
  }

  ensureWslMirroredNetworkingConfig(options.wslConfigPath);

  fs.mkdirSync(options.tmpDir, { recursive: true });
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const scriptPath = path.join(options.tmpDir, `sf-enable-wsl-${stamp}.ps1`);
  const logPath = path.join(options.tmpDir, `sf-enable-wsl-${stamp}.log`);

  const psScript = `
$ErrorActionPreference = 'Continue'
$env:WSL_UTF8 = '1'
$logFile = '${escapePsSingleQuoted(logPath)}'
$d1 = & dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart 2>&1 | Out-String
$c1 = $LASTEXITCODE
$d2 = & dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart 2>&1 | Out-String
$c2 = $LASTEXITCODE
$uOut = ''
$uCode = -1
$vOut = ''
if ($c1 -eq 0 -and $c2 -eq 0) {
  $uOut = & wsl.exe --update --web-download 2>&1 | Out-String
  $uCode = $LASTEXITCODE
  $vOut = & wsl.exe --set-default-version 2 2>&1 | Out-String
}
$out = "--- DISM WSL ($c1) ---\`n$d1\`n--- DISM VMP ($c2) ---\`n$d2\`n--- WSL Update ($uCode) ---\`n$uOut\`n$vOut"
$code = 1
if (($c1 -eq 0 -or $c1 -eq 3010) -and ($c2 -eq 0 -or $c2 -eq 3010)) {
  $code = if ($c1 -eq 3010 -or $c2 -eq 3010) { 3010 } else { 0 }
} elseif ($uCode -eq 0) {
  $code = 0
}
Set-Content -Path $logFile -Value $out -Encoding UTF8
exit $code
`;

  try {
    fs.writeFileSync(scriptPath, psScript, 'utf8');
    let res: WslExecResult;
    const method: 'direct' | 'uac' = options.isAdmin ? 'direct' : 'uac';

    if (options.isAdmin) {
      res = await execWsl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        180_000
      );
    } else {
      const launcherScript = `
$ErrorActionPreference = 'Stop'
$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File','${escapePsSingleQuoted(scriptPath)}') -Verb RunAs -WindowStyle Hidden -Wait -PassThru
exit $proc.ExitCode
`;
      res = await execWsl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodePowerShellCommand(launcherScript)],
        180_000
      );
    }

    const logOutput = fs.existsSync(logPath)
      ? cleanWslOutput(fs.readFileSync(logPath, 'utf8'))
      : cleanWslOutput(`${res.stdout}\n${res.stderr}`);
    const after = await probeWslStatus({ platform, execWsl });

    if (after.state === 'ready' || after.state === 'engine_ready_no_distro') {
      return {
        ok: true,
        needsReboot: false,
        method,
        wslState: after.state,
        message:
          'Free Factorio Linux runtime (WSL2) enabled! Click Start Server — ServerForge will now automatically download and boot Factorio.',
        details: logOutput || undefined,
      };
    }

    const indicatesReboot =
      res.exitCode === 3010 ||
      /(reboot|restart|changes will not be effective until)/i.test(logOutput) ||
      (res.exitCode === 0 && /operation completed successfully|installed/i.test(logOutput));

    if (indicatesReboot) {
      return {
        ok: true,
        needsReboot: true,
        method,
        wslState: after.state,
        message:
          'Windows Linux runtime (WSL2) enabled! Restart your PC once to activate it — after reboot, clicking Start on Factorio will automatically download and launch the free official server (no login or Ubuntu setup needed).',
        details: logOutput || undefined,
      };
    }

    return {
      ok: false,
      needsReboot: false,
      method: 'manual',
      wslState: after.state,
      message:
        'Administrator approval was cancelled or unavailable. Run `wsl --install --no-distribution` in an Administrator PowerShell window on the server PC, then restart once.',
      details: logOutput || res.stderr || undefined,
    };
  } finally {
    fs.rmSync(scriptPath, { force: true });
    fs.rmSync(logPath, { force: true });
  }
}

/**
 * Syncs `mods/mod-list.json` for official Factorio 2.0+ Linux Headless installs (which bundle
 * Space Age expansion mods inside `data/`) so `FACTORIO_EDITION` (`alpha` vs `expansion`) works
 * consistently without clobbering any custom mods installed by the user.
 */
export function syncFactorioHeadlessModList(
  serverDir: string,
  edition: FactorioEdition
): void {
  const spaceAgeDataDir = path.join(serverDir, 'data', 'space-age');
  if (!fs.existsSync(spaceAgeDataDir)) return;

  const modsDir = path.join(serverDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  const modListPath = path.join(modsDir, 'mod-list.json');

  const enableExpansion = edition === 'expansion';
  const managedMods = new Map<string, boolean>([
    ['base', true],
    ['elevated-rails', enableExpansion],
    ['quality', enableExpansion],
    ['space-age', enableExpansion],
  ]);

  let mods: Array<{ name: string; enabled: boolean }> = [];
  if (fs.existsSync(modListPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(modListPath, 'utf8')) as {
        mods?: Array<{ name?: unknown; enabled?: unknown }>;
      };
      if (Array.isArray(parsed.mods)) {
        mods = parsed.mods
          .filter((m): m is { name: string; enabled: boolean } => typeof m?.name === 'string')
          .map((m) => ({ name: m.name, enabled: Boolean(m.enabled) }));
      }
    } catch {
      mods = [];
    }
  }

  const seen = new Set<string>();
  const updated: Array<{ name: string; enabled: boolean }> = [];
  for (const mod of mods) {
    seen.add(mod.name);
    if (managedMods.has(mod.name)) {
      updated.push({ name: mod.name, enabled: managedMods.get(mod.name)! });
    } else {
      updated.push(mod);
    }
  }
  for (const [name, enabled] of managedMods.entries()) {
    if (!seen.has(name)) {
      updated.push({ name, enabled });
    }
  }

  fs.writeFileSync(modListPath, `${JSON.stringify({ mods: updated }, null, 2)}\n`, 'utf8');
}

function formatOriginLabel(origin: DetectedFactorioOrigin): string {
  switch (origin) {
    case 'steam':
      return 'Steam';
    case 'gog':
      return 'GOG';
    case 'registry':
      return 'installed';
    case 'instance':
      return 'instance';
    default:
      return 'local';
  }
}

/**
 * Evaluates whether a Factorio native server is ready to boot on this host right now,
 * checking instance files, `FACTORIO_SOURCE`, local Steam/GOG/Registry installs,
 * Factorio.com credentials, and WSL2 / Linux headless availability.
 */
export async function probeFactorioReadiness(
  options: ProbeFactorioReadinessOptions = {}
): Promise<FactorioReadinessResult> {
  const platform = options.platform ?? process.platform;
  const dockerAvailable = Boolean(options.dockerAvailable);
  const serverDir = options.serverDir ?? '';
  const sourceOverride = normalizeFactorioSourceInput(options.sourceOverride ?? '');
  const username = (options.username ?? '').trim();
  const token = (options.token ?? '').trim();
  const edition: FactorioEdition = options.edition === 'expansion' ? 'expansion' : 'alpha';

  let wslStatus: WslProbeStatus;
  if (platform !== 'win32') {
    wslStatus = { state: 'unsupported', distro: null, detail: 'Not Windows.' };
  } else if (options.wslStatusOverride) {
    wslStatus = options.wslStatusOverride;
  } else if (options.wslAvailableOverride !== undefined) {
    wslStatus = options.wslAvailableOverride
      ? { state: 'ready', distro: null, detail: 'WSL2 available.' }
      : { state: 'needs_enable', distro: null, detail: 'WSL2 not enabled.' };
  } else {
    wslStatus = await probeWslStatus({ platform, execWsl: options.execWsl });
  }

  const wslAvailable = wslStatus.state === 'ready' || wslStatus.state === 'engine_ready_no_distro';

  const sourceValidation = sourceOverride
    ? validateFactorioSource(sourceOverride, platform)
    : undefined;

  // 1. Existing binary inside the instance serverDir
  if (serverDir) {
    const existingInDir = findFactorioExecutableInRoot(serverDir, platform);
    if (existingInDir) {
      return {
        platform,
        ready: true,
        source: 'instance',
        detectedPath: existingInDir,
        detectedOrigin: 'instance',
        wslAvailable,
        wslState: wslStatus.state,
        wslDistro: wslStatus.distro,
        dockerAvailable,
        sourceValidation,
        summary: `Ready — Factorio binary already installed in this server folder (${existingInDir}).`,
      };
    }
    if (platform === 'win32' && wslAvailable) {
      const existingLinuxInDir = findFactorioExecutableInRoot(serverDir, 'linux');
      if (existingLinuxInDir) {
        return {
          platform,
          ready: true,
          source: 'wsl',
          detectedPath: existingLinuxInDir,
          detectedOrigin: 'instance',
          wslAvailable: true,
          wslState: wslStatus.state,
          wslDistro: wslStatus.distro,
          dockerAvailable,
          sourceValidation,
          summary: `Ready — Official Factorio headless server already installed in this server folder (runs via WSL2).`,
        };
      }
    }
  }

  // 2. Explicit valid FACTORIO_SOURCE override
  if (sourceValidation?.valid) {
    return {
      platform,
      ready: true,
      source: 'override',
      detectedPath: sourceValidation.resolvedPath ?? sourceOverride,
      detectedOrigin: 'override',
      wslAvailable,
      wslState: wslStatus.state,
      wslDistro: wslStatus.distro,
      dockerAvailable,
      sourceValidation,
      summary: `Ready — ${sourceValidation.message}`,
    };
  }

  // 3. Auto-detected local Steam / GOG / Registry / standalone installation
  const localDetected = await findLocalFactorioInstallAsync(serverDir, platform, options.findOptions);
  if (localDetected) {
    const originLabel = formatOriginLabel(localDetected.origin);
    return {
      platform,
      ready: true,
      source: localDetected.source === 'instance' ? 'instance' : 'local',
      detectedPath: localDetected.exePath,
      detectedOrigin: localDetected.origin,
      wslAvailable,
      wslState: wslStatus.state,
      wslDistro: wslStatus.distro,
      dockerAvailable,
      sourceValidation,
      summary: `Ready — Auto-detected ${originLabel} Factorio at ${localDetected.exePath}.`,
    };
  }

  // 4. Linux automatically downloads the free official headless server
  if (platform === 'linux') {
    return {
      platform,
      ready: true,
      source: 'linux_headless',
      wslAvailable: false,
      wslState: 'unsupported',
      wslDistro: null,
      dockerAvailable,
      sourceValidation,
      summary: 'Ready — ServerForge will automatically download the free official Factorio Linux Headless server on first boot.',
    };
  }

  // 5. Windows Factorio.com Username + Auth Token
  if (platform === 'win32' && username && token) {
    const editionLabel = edition === 'expansion' ? 'Space Age' : 'Base Game';
    return {
      platform,
      ready: true,
      source: 'credentials',
      wslAvailable,
      wslState: wslStatus.state,
      wslDistro: wslStatus.distro,
      dockerAvailable,
      sourceValidation,
      summary: `Ready — Will auto-download the official Windows 64-bit Factorio (${editionLabel}) ZIP using your Factorio.com account on first boot.`,
    };
  }

  // 6. Windows WSL2 automatic free Linux Headless server (including auto-importing ServerForge-Linux if no distro yet)
  if (platform === 'win32' && wslAvailable) {
    const summary =
      wslStatus.state === 'engine_ready_no_distro'
        ? 'Ready — WSL2 is enabled! On first Start, ServerForge will automatically download a lightweight Linux runtime (~29 MB) and the free official Factorio dedicated server.'
        : 'Ready — WSL2 detected! ServerForge will automatically download and run the free official Factorio dedicated server on first Start.';
    return {
      platform,
      ready: true,
      source: 'wsl',
      wslAvailable: true,
      wslState: wslStatus.state,
      wslDistro: wslStatus.distro,
      dockerAvailable,
      sourceValidation,
      summary,
    };
  }

  return {
    platform,
    ready: false,
    source: 'none',
    wslAvailable: false,
    wslState: wslStatus.state,
    wslDistro: null,
    dockerAvailable,
    sourceValidation,
    summary:
      "Windows' built-in Linux runtime (WSL2) isn't enabled yet — after clicking Deploy & Boot Now, ServerForge will prompt once to enable it and automatically download the free official Factorio server.",
  };
}

/**
 * Checks whether at least one `.zip` world save exists inside `serverDir/saves`.
 */
export function hasExistingFactorioSave(serverDir: string): boolean {
  const savesDir = path.join(serverDir, 'saves');
  if (!fs.existsSync(savesDir)) return false;
  try {
    return fs.readdirSync(savesDir).some((f) => f.toLowerCase().endsWith('.zip'));
  } catch {
    return false;
  }
}

/**
 * Writes an isolated `config.ini` and `server-settings.json` inside `serverDir` so Factorio
 * keeps all saves, mods, and logs inside the instance folder and applies ServerForge config fields.
 */
export function writeFactorioConfigFiles(
  serverDir: string,
  instance: ServerInstance,
  options: { readDataPath?: string; useWslPaths?: boolean } = {}
): {
  configIniPath: string;
  serverSettingsPath: string;
  saveFilePath: string;
} {
  const savesDir = path.join(serverDir, 'saves');
  fs.mkdirSync(savesDir, { recursive: true });

  const configIniPath = path.join(serverDir, 'config.ini');
  const writeDataPath = options.useWslPaths ? toWslPath(serverDir) : serverDir;
  const readDataPath = options.readDataPath ?? '__PATH__executable__/../../data';

  const configIni = [
    '[path]',
    `read-data=${readDataPath}`,
    `write-data=${writeDataPath}`,
    '',
  ].join('\n');
  fs.writeFileSync(configIniPath, configIni, 'utf8');

  const serverSettingsPath = path.join(serverDir, 'server-settings.json');
  let existingSettings: Record<string, unknown> = {};
  if (fs.existsSync(serverSettingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(serverSettingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        existingSettings = parsed as Record<string, unknown>;
      }
    } catch {
      // regenerate cleanly
    }
  }

  const mergedSettings: Record<string, unknown> = {
    name: instance.name || 'ServerForge Factorio',
    description: 'Hosted on demand via ServerForge',
    tags: ['serverforge'],
    visibility: {
      public: false,
      lan: true,
    },
    username: String(instance.config.FACTORIO_USERNAME ?? ''),
    token: String(instance.config.FACTORIO_TOKEN ?? ''),
    require_user_verification: true,
    max_upload_in_kilobytes_per_second: 0,
    auto_pause: true,
    autosave_interval: 10,
    autosave_slots: 5,
    ...existingSettings,
    // Always sync core ServerForge-managed config fields
    max_players: Number(instance.config.MAX_PLAYERS ?? 10),
    game_password: String(instance.config.SERVER_PASSWORD ?? ''),
  };

  fs.writeFileSync(serverSettingsPath, `${JSON.stringify(mergedSettings, null, 2)}\n`, 'utf8');

  const rawSaveName = String(instance.config.SAVE_NAME ?? 'serverforge-factory').trim() || 'serverforge-factory';
  const safeSaveName = rawSaveName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.zip$/i, '');
  const saveFilePath = path.join(savesDir, `${safeSaveName}.zip`);

  return { configIniPath, serverSettingsPath, saveFilePath };
}
