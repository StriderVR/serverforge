import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  FactorioEdition,
  FactorioReadinessResult,
  FactorioSourceValidation,
  ServerInstance,
} from '@serverforge/shared';

export const FACTORIO_LINUX_HEADLESS_URL = 'https://factorio.com/get-download/stable/headless/linux64';

export type DetectedFactorioOrigin = 'instance' | 'steam' | 'registry' | 'gog' | 'standalone';

export interface DetectedFactorio {
  exePath: string;
  rootDir: string;
  source: 'instance' | 'local';
  origin: DetectedFactorioOrigin;
}

export type RegQueryFn = (key: string, valueName: string) => Promise<string | null>;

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
 * Checks whether Windows Subsystem for Linux (WSL) has an available Linux distro.
 */
export async function probeWslAvailable(): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  return new Promise((resolve) => {
    execFile('wsl.exe', ['-e', 'true'], { timeout: 5000, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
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

  const wslAvailable =
    platform === 'win32'
      ? (options.wslAvailableOverride ?? (await probeWslAvailable()))
      : false;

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
          dockerAvailable,
          sourceValidation,
          summary: `Ready — Factorio Linux Headless binary installed in this server folder (runs via WSL2).`,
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
      dockerAvailable,
      sourceValidation,
      summary: `Ready — Will auto-download the official Windows 64-bit Factorio (${editionLabel}) ZIP using your Factorio.com account on first boot.`,
    };
  }

  // 6. Windows WSL2 automatic free Linux Headless server
  if (platform === 'win32' && wslAvailable) {
    return {
      platform,
      ready: true,
      source: 'wsl',
      wslAvailable: true,
      dockerAvailable,
      sourceValidation,
      summary: 'Ready — WSL2 detected! ServerForge will auto-download and run the free official Factorio Linux Headless server.',
    };
  }

  return {
    platform,
    ready: false,
    source: 'none',
    wslAvailable,
    dockerAvailable,
    sourceValidation,
    summary:
      'Factorio binary not detected yet on this Windows PC. Install Factorio via Steam/GOG, point to a local folder/ZIP, enter your Factorio.com Username + Token, or enable WSL2.',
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
