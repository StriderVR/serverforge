import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import type { GameTemplate, InstanceRuntimeStats, ServerInstance } from '@serverforge/shared';
import { buildTemplateVariables, renderTemplateString } from '../catalog/catalog-service.js';
import type { QueryService } from '../query/query-service.js';
import {
  applyCustomModpackZip,
  CUSTOM_PACK_METADATA_FILE,
  deleteStagedModpack,
  getStagedModpacksDir,
  readStagedModpackFilename,
  resolveStagedModpackPath,
  STAGED_SOURCE_PREFIX,
} from '../services/custom-modpack-service.js';
import type { CurseForgeService } from '../services/curseforge-service.js';
import { resolveInstanceExecutablePath } from '../services/firewall-service.js';
import { parsePropertiesFile } from '../services/import-service.js';
import { MinecraftLoaderService, parseMinecraftLoaderKind } from '../services/minecraft-loader-service.js';
import type { ModrinthService } from '../services/modrinth-service.js';
import { detectProcessElevation } from '../security/host-security.js';
import { getProcessTreeUsage } from './process-metrics.js';
import {
  buildFactorioWin64DownloadUrl,
  enableWindowsWslRuntime,
  ensureServerForgeWslDistro,
  FACTORIO_LINUX_HEADLESS_URL,
  findFactorioExecutableInRoot,
  findLocalFactorioInstallAsync,
  hasExistingFactorioSave,
  normalizeFactorioSourceInput,
  probeWslStatus,
  syncFactorioHeadlessModList,
  toWslPath,
  validateFactorioSource,
  writeFactorioConfigFiles,
  type RegQueryFn,
  type WslExecFn,
  type WslProbeStatus,
} from './factorio-helper.js';
import {
  buildJavaEnv,
  ensureJavaRuntime,
  javaTagToMajor,
  parseRequiredJavaFromCrashLogs,
  recommendJavaMajorForMcVersion,
  type DetectedJava,
} from './java-helper.js';
import { splitArgs, type RuntimeAdapter, type RuntimeStartResult } from './runtime-adapter.js';
import { installRimWorldTogetherNative, syncRimWorldTogetherConfigs } from './rimworld-together-helper.js';
import { downloadSteamWorkshopMods } from './steamcmd-workshop-helper.js';
import { installTerrariaVanillaNative } from './terraria-helper.js';
import { installVintageStoryNative, syncVintageStoryServerConfig } from './vintage-story-helper.js';
import { prepareWave1NativeLaunch } from './wave1-games-helper.js';
import { prepareWave2NativeLaunch } from './wave2-games-helper.js';
import {
  buildArkAsaNativeLaunchPlan,
  buildPalworldNativeLaunchPlan,
  buildProjectZomboidNativeLaunchPlan,
  buildRustNativeLaunchPlan,
  buildSatisfactoryNativeLaunchPlan,
  buildSteamCmdAppUpdateArgs,
  buildValheimNativeLaunchPlan,
  buildVRisingNativeLaunchPlan,
  buildWindroseNativeLaunchPlan,
  ensureSteamCmd,
  formatByteSize,
  readSteamCmdProgressSnapshot,
  readWindroseServerDescription,
  resolveSatisfactoryBranch,
  writePalworldSettingsIni,
  writeProjectZomboidServerIni,
  writeRustServerCfg,
  writeVRisingSettingsJson,
  writeWindroseServerDescription,
} from './steamcmd-helper.js';
import { pickInternalUdpPort, resolveWslUdpTargetHost, WslUdpBridge } from './wsl-udp-bridge.js';

interface ManagedProcess {
  child: ChildProcess;
  startedAt: number;
  udpBridge?: WslUdpBridge;
  windroseWatcher?: NodeJS.Timeout;
}

export interface NativeLaunchPlan {
  exe: string;
  args: string[];
  extraEnv?: NodeJS.ProcessEnv;
  wslUdpBridge?: {
    publicPort: number;
    internalPort: number;
    distro: string | null;
    lanBroadcastPort?: number;
  };
}

const WIN_SCRIPT_PRIORITY = [
  'startserver.bat',
  'serverstart.bat',
  'start.bat',
  'run.bat',
  'launch.bat',
  'startserver.ps1',
  'serverstart.ps1',
  'start.ps1',
  'run.ps1',
  'launch.ps1',
];

const UNIX_SCRIPT_PRIORITY = ['startserver.sh', 'serverstart.sh', 'start.sh', 'run.sh', 'launch.sh'];

const SERVER_JAR_PRIORITY = ['fabric-server-launch.jar', 'server.jar'];

const IGNORE_ROOT_ENTRIES = new Set(['__macosx', '.ds_store', 'thumbs.db', 'desktop.ini']);

/**
 * If an extracted Server Pack ZIP placed all files inside a single top-level directory
 * (e.g., `All-the-Mods-10-Server-Files/`), moves them up into `serverDir` so startup scripts,
 * `eula.txt`, `server.properties`, and `user_jvm_args.txt` live directly at the root.
 */
export function flattenSingleRootSubdir(serverDir: string, maxPasses = 2): boolean {
  let flattened = false;
  for (let pass = 0; pass < maxPasses; pass++) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(serverDir, { withFileTypes: true });
    } catch {
      break;
    }

    const meaningful = entries.filter(
      (e) =>
        !IGNORE_ROOT_ENTRIES.has(e.name.toLowerCase()) &&
        !e.name.startsWith('.serverforge-') &&
        e.name.toLowerCase() !== 'server-pack.zip'
    );

    if (meaningful.length !== 1 || !meaningful[0].isDirectory()) {
      break;
    }

    const nestedDir = path.join(serverDir, meaningful[0].name);
    const childEntries = fs.readdirSync(nestedDir, { withFileTypes: true });
    for (const child of childEntries) {
      const src = path.join(nestedDir, child.name);
      const dst = path.join(serverDir, child.name);
      if (fs.existsSync(dst)) {
        fs.rmSync(dst, { recursive: true, force: true });
      }
      fs.renameSync(src, dst);
    }
    fs.rmSync(nestedDir, { recursive: true, force: true });
    flattened = true;
  }
  return flattened;
}

/**
 * Checks whether a single JVM flag token is unsupported on the target Java major version.
 */
export function isIncompatibleJvmFlag(token: string, javaMajor: number): boolean {
  const clean = token.trim().replace(/^["']|["']$/g, '');
  if (!clean.startsWith('-XX:')) return false;
  if (javaMajor < 24 && /^-XX:[+-]UseCompactObjectHeaders$/i.test(clean)) return true;
  if (javaMajor < 21 && /^-XX:[+-]ZGenerational$/i.test(clean)) return true;
  if (
    javaMajor >= 14 &&
    /^-XX:[+-](?:UseConcMarkSweepGC|CMSIncrementalMode|UseParNewGC|CMSParallelRemarkEnabled)$/i.test(clean)
  ) {
    return true;
  }
  if (javaMajor >= 18 && /^-XX:[+-]UseBiasedLocking$/i.test(clean)) return true;
  return false;
}

/**
 * Removes or comments out JVM flags in `user_jvm_args.txt` that are incompatible with `javaMajor`
 * (for example `-XX:+UseCompactObjectHeaders`, which requires Java 24/25 and crashes Java 21),
 * and re-enables lines previously commented out by ServerForge when the active Java runtime supports them.
 */
export function sanitizeUserJvmArgs(
  content: string,
  javaMajor: number
): { content: string; removedFlags: string[]; restoredFlags: string[] } {
  const removedFlags: string[] = [];
  const restoredFlags: string[] = [];
  const outLines = content.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    // Re-enable flags previously disabled by ServerForge if the current Java version now supports them
    const disabledMatch = trimmed.match(/^#\s*\[ServerForge\]\s+disabled for Java \d+:\s*(.+)$/i);
    if (disabledMatch) {
      const originalLine = disabledMatch[1].trim();
      const origTokens = originalLine.split(/\s+/).filter(Boolean);
      if (origTokens.length > 0 && !origTokens.some((tok) => isIncompatibleJvmFlag(tok, javaMajor))) {
        restoredFlags.push(...origTokens);
        return originalLine;
      }
      return line;
    }

    if (trimmed.startsWith('#')) return line;
    const tokens = trimmed.split(/\s+/);
    const kept: string[] = [];
    const removedHere: string[] = [];
    for (const tok of tokens) {
      if (isIncompatibleJvmFlag(tok, javaMajor)) {
        removedHere.push(tok);
        removedFlags.push(tok);
      } else {
        kept.push(tok);
      }
    }
    if (removedHere.length === 0) return line;
    if (kept.length === 0) {
      return `# [ServerForge] disabled for Java ${javaMajor}: ${trimmed}`;
    }
    return kept.join(' ');
  });
  return { content: outLines.join('\n'), removedFlags, restoredFlags };
}

function stripIncompatibleJvmFlagsFromScript(
  content: string,
  javaMajor: number
): { content: string; removedFlags: string[] } {
  const removedFlags: string[] = [];
  const updated = content.replace(/(?:^|\s)(-XX:[+-][A-Za-z0-9]+)/g, (match, flag: string) => {
    if (isIncompatibleJvmFlag(flag, javaMajor)) {
      removedFlags.push(flag);
      return '';
    }
    return match;
  });
  return { content: updated, removedFlags };
}

/**
 * Sanitizes a Windows .bat/.cmd startup script for headless execution under ServerForge:
 * - Disables interactive `pause` commands that would hang forever
 * - Disables vendor auto-restart flags (ATM_RESTART/RESTART/AUTO_RESTART)
 * - Neutralizes `timeout /t` (which fails under piped stdio with "Input redirection is not supported")
 *   and breaks auto-restart `goto` loops so ServerForge cleanly detects crashes & stops
 * - Strips JVM flags incompatible with `javaMajor` (e.g., `-XX:+UseCompactObjectHeaders` on Java 21)
 */
export function createPauseSafeBatchWrapper(serverDir: string, scriptName: string, javaMajor?: number): string {
  const fullPath = path.join(serverDir, scriptName);
  try {
    const original = fs.readFileSync(fullPath, 'utf8');
    let changed = false;

    const lines = original.split(/\r?\n/);
    const outLines: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];

      // 1. Disable interactive `pause`
      if (/^\s*@?pause(?:\s+.*)?$/i.test(line)) {
        outLines.push(`rem [ServerForge] disabled interactive ${line.trim()}`);
        changed = true;
        continue;
      }

      // 2. Disable vendor auto-restart variables (e.g., ATM10 `set ATM_RESTART=true`)
      if (/^\s*(?:set\s+["']?(?:ATM_RESTART|RESTART|AUTO_RESTART|SERVER_RESTART)\s*=\s*)true["']?\s*$/i.test(line)) {
        outLines.push(line.replace(/true/i, 'false'));
        changed = true;
        continue;
      }

      // 3. Neutralize `timeout /t ...` (fails under piped stdio and causes tight crash loops)
      if (/^\s*@?timeout(?:\.exe)?\s+/i.test(line)) {
        const prevContext = lines.slice(Math.max(0, i - 3), i).join('\n');
        const nextContext = lines.slice(i + 1, Math.min(lines.length, i + 5)).join('\n');
        const isRestartLoop =
          /restarting\s+automatically|restart/i.test(prevContext) || /^\s*@?goto\s+/im.test(nextContext);

        if (isRestartLoop) {
          outLines.push('rem [ServerForge] disabled vendor auto-restart loop (ServerForge manages lifecycle)');
          outLines.push('exit /b %ERRORLEVEL%');
        } else {
          const secMatch = line.match(/\/t\s+(\d+)/i);
          const secs = Math.min(Math.max(Number(secMatch?.[1] ?? 5), 1), 30);
          outLines.push(`ping -n ${secs + 1} 127.0.0.1 >nul`);
        }
        changed = true;
        continue;
      }

      // 4. Strip incompatible inline JVM flags for active Java major version
      if (javaMajor !== undefined) {
        const stripped = stripIncompatibleJvmFlagsFromScript(line, javaMajor);
        if (stripped.removedFlags.length > 0) {
          line = stripped.content;
          changed = true;
        }
      }

      outLines.push(line);
    }

    if (!changed) {
      return scriptName;
    }

    const wrapperName = '.serverforge-start.bat';
    fs.writeFileSync(path.join(serverDir, wrapperName), outLines.join('\r\n'), 'utf8');
    return wrapperName;
  } catch {
    return scriptName;
  }
}

/**
 * Detects Forge / NeoForge `win_args.txt` or `unix_args.txt` inside `libraries/net/...`.
 */
export function findModloaderArgsFile(serverDir: string, platform: NodeJS.Platform = process.platform): string | null {
  const targetFile = platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';
  const searchRoots = [
    path.join(serverDir, 'libraries', 'net', 'neoforged', 'neoforge'),
    path.join(serverDir, 'libraries', 'net', 'minecraftforge', 'forge'),
  ];

  for (const root of searchRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      const versionDirs = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const ver of versionDirs) {
        const candidate = path.join(root, ver, targetFile);
        if (fs.existsSync(candidate)) {
          return path.relative(serverDir, candidate);
        }
      }
    } catch {
      // ignore unreadable directories
    }
  }
  return null;
}

/**
 * Scans startup scripts and pack metadata in `serverDir` for a declared NeoForge or Forge
 * version (e.g., `set NEOFORGE_VERSION=26.1.2.130` or `libraries/net/neoforged/neoforge/26.1.2.130/win_args.txt`)
 * so ServerForge can proactively download & run the modloader installer when `win_args.txt`/`unix_args.txt` is missing (#229).
 */
export function detectModloaderVersionFromServerDir(
  serverDir: string
): { loader: 'neoforge' | 'forge'; version: string } | null {
  if (!fs.existsSync(serverDir)) return null;
  const candidateFiles = [
    'startserver.bat',
    'startserver.ps1',
    'startserver.sh',
    'serverstart.bat',
    'serverstart.sh',
    'run.bat',
    'run.sh',
    'start.bat',
    'start.sh',
    'variables.txt',
    'server-setup-config.yaml',
  ];

  const isConcreteVersion = (v: string): boolean =>
    Boolean(v) && /^[0-9][0-9A-Za-z._-]{1,48}$/.test(v) && !v.includes('%') && !v.includes('$');

  for (const name of candidateFiles) {
    const full = path.join(serverDir, name);
    if (!fs.existsSync(full)) continue;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      const content = fs.readFileSync(full, 'utf8');

      const neoVar = content.match(/\bNEOFORGE_VERSION\s*[:=]\s*["']?([0-9][0-9A-Za-z._-]+)["']?/i);
      if (neoVar && isConcreteVersion(neoVar[1])) {
        return { loader: 'neoforge', version: neoVar[1] };
      }
      const neoPath = content.match(
        /libraries[\\/]+net[\\/]+neoforged[\\/]+neoforge[\\/]+([0-9][0-9A-Za-z._-]+)[\\/]+(?:win|unix)_args\.txt/i
      );
      if (neoPath && isConcreteVersion(neoPath[1])) {
        return { loader: 'neoforge', version: neoPath[1] };
      }

      const forgeVar = content.match(/\bFORGE_VERSION\s*[:=]\s*["']?([0-9][0-9A-Za-z._-]+)["']?/i);
      if (forgeVar && isConcreteVersion(forgeVar[1])) {
        return { loader: 'forge', version: forgeVar[1] };
      }
      const forgePath = content.match(
        /libraries[\\/]+net[\\/]+minecraftforge[\\/]+forge[\\/]+([0-9][0-9A-Za-z._-]+)[\\/]+(?:win|unix)_args\.txt/i
      );
      if (forgePath && isConcreteVersion(forgePath[1])) {
        return { loader: 'forge', version: forgePath[1] };
      }
    } catch {
      // ignore unreadable hint file
    }
  }
  return null;
}

/**
 * Detects an unrun Forge / NeoForge installer JAR (e.g., `forge-1.20.1-47.3.0-installer.jar`).
 */
export function findForgeOrNeoForgeInstallerJar(serverDir: string): string | null {
  if (!fs.existsSync(serverDir)) return null;
  try {
    const files = fs.readdirSync(serverDir);
    const match = files.find((f) => /^(?:neo)?forge-.*installer\.jar$/i.test(f));
    return match ?? null;
  } catch {
    return null;
  }
}

/**
 * Inspects an extracted Minecraft / CurseForge server folder for artifacts indicating
 * a specific minimum Java major version (for example, Minecraft 26.x / NeoForge 26.x+
 * server libraries, installers, or start scripts that require Java 25).
 */
export function detectRequiredJavaMajorFromServerDir(serverDir: string): number | null {
  if (!fs.existsSync(serverDir)) return null;
  let highest: number | null = null;
  const noteRequired = (major: number | null) => {
    if (major !== null) {
      highest = highest === null ? major : Math.max(highest, major);
    }
  };

  // 1. Check installed NeoForge / Minecraft / Forge library version folders
  const versionedLibRoots: Array<{ dir: string; kind: 'neoforge' | 'minecraft' | 'forge' }> = [
    { dir: path.join(serverDir, 'libraries', 'net', 'neoforged', 'neoforge'), kind: 'neoforge' },
    { dir: path.join(serverDir, 'libraries', 'net', 'minecraft', 'server'), kind: 'minecraft' },
    { dir: path.join(serverDir, 'libraries', 'net', 'minecraftforge', 'forge'), kind: 'forge' },
  ];

  for (const { dir, kind } of versionedLibRoots) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const m = entry.name.match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
        if (!m) continue;
        const major = Number.parseInt(m[1], 10);
        if (major >= 26) {
          // Mojang / NeoForge 26.x+ (2026+ releases) require Java 25
          noteRequired(25);
        } else if (kind === 'minecraft' || kind === 'forge') {
          noteRequired(recommendJavaMajorForMcVersion(entry.name));
        } else if (kind === 'neoforge' && major >= 21) {
          noteRequired(21);
        }
      }
    } catch {
      // ignore unreadable directories
    }
  }

  // 2. Check root installer JARs (e.g., neoforge-26.1.2.126-installer.jar)
  try {
    const files = fs.readdirSync(serverDir);
    for (const file of files) {
      const instMatch = file.match(/^(?:neo)?forge-(\d+)\.(\d+)(?:\.(\d+))?/i);
      if (instMatch) {
        const major = Number.parseInt(instMatch[1], 10);
        if (major >= 26) {
          noteRequired(25);
        } else if (major === 1) {
          noteRequired(recommendJavaMajorForMcVersion(`${instMatch[1]}.${instMatch[2]}.${instMatch[3] ?? '0'}`));
        }
      }
    }
  } catch {
    // ignore unreadable root
  }

  // 3. Inspect pack metadata/startup scripts for explicit 26.x / Java 25 declarations
  const hintFiles = [
    'startserver.bat',
    'startserver.sh',
    'startserver.ps1',
    'variables.txt',
    'server-setup-config.yaml',
  ];
  for (const name of hintFiles) {
    const full = path.join(serverDir, name);
    if (!fs.existsSync(full)) continue;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      const content = fs.readFileSync(full, 'utf8');
      if (
        /\b(?:NEOFORGE_VERSION|MC_VERSION|MINECRAFT_VERSION|MODLOADER_VERSION)\s*[:=]\s*["']?(?:2[6-9]|[3-9]\d)\.\d+/i.test(
          content
        ) ||
        /\bJAVA_VERSION\s*[:=]\s*["']?25\b/i.test(content) ||
        /neoforge-(?:2[6-9]|[3-9]\d)\.\d+/i.test(content)
      ) {
        noteRequired(25);
      }
    } catch {
      // ignore unreadable hint file
    }
  }

  return highest;
}

/**
 * Auto-detects the best startup command for a native Minecraft / CurseForge server folder.
 * Returns null if no runnable script, Forge/NeoForge args file, or server JAR exists.
 */
export function findNativeMinecraftLauncher(
  serverDir: string,
  javaBin: string,
  memoryLimitMb: number,
  platform: NodeJS.Platform = process.platform,
  javaMajor?: number
): NativeLaunchPlan | null {
  if (!fs.existsSync(serverDir)) return null;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(serverDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const fileMap = new Map<string, string>();
  for (const e of entries) {
    if (e.isFile()) {
      fileMap.set(e.name.toLowerCase(), e.name);
    }
  }

  const isWin = platform === 'win32';
  const scriptPriority = isWin ? WIN_SCRIPT_PRIORITY : UNIX_SCRIPT_PRIORITY;

  // 1. Standard startup scripts (case-insensitive)
  for (const lowerCandidate of scriptPriority) {
    const actualName = fileMap.get(lowerCandidate);
    if (!actualName) continue;

    if (lowerCandidate.endsWith('.bat') || lowerCandidate.endsWith('.cmd')) {
      const safeScript = createPauseSafeBatchWrapper(serverDir, actualName, javaMajor);
      // Use relative script name inside cwd=serverDir with /d /c to avoid Windows path-space quote bugs
      return { exe: 'cmd.exe', args: ['/d', '/c', safeScript] };
    }
    if (lowerCandidate.endsWith('.ps1')) {
      return {
        exe: 'powershell.exe',
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(serverDir, actualName)],
      };
    }
    if (lowerCandidate.endsWith('.sh')) {
      try {
        fs.chmodSync(path.join(serverDir, actualName), 0o755);
      } catch {
        // ignore chmod errors
      }
      return { exe: 'bash', args: [actualName] };
    }
  }

  const minMem = Math.min(2048, memoryLimitMb);

  // 2. Forge / NeoForge 1.17+ args file (`libraries/net/.../win_args.txt` or `unix_args.txt`)
  const argsFile = findModloaderArgsFile(serverDir, platform);
  if (argsFile) {
    const args: string[] = [];
    if (fileMap.has('user_jvm_args.txt')) {
      args.push('@user_jvm_args.txt');
    } else {
      args.push(`-Xms${minMem}M`, `-Xmx${memoryLimitMb}M`);
    }
    args.push(`@${argsFile}`, 'nogui');
    return { exe: javaBin, args };
  }

  // 3. Runnable server JAR (explicitly skipping *-installer.jar)
  for (const preferredJar of SERVER_JAR_PRIORITY) {
    const actual = fileMap.get(preferredJar);
    if (actual) {
      return {
        exe: javaBin,
        args: [`-Xms${minMem}M`, `-Xmx${memoryLimitMb}M`, '-jar', actual, 'nogui'],
      };
    }
  }

  const nonInstallerJars = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar') && !/installer\.jar$/i.test(e.name))
    .map((e) => e.name);

  const prioritizedJar =
    nonInstallerJars.find((j) => /^(?:paper|purpur|spigot|fabric|forge|neoforge|minecraft_server)/i.test(j)) ??
    (nonInstallerJars.length === 1 ? nonInstallerJars[0] : null);

  if (prioritizedJar) {
    return {
      exe: javaBin,
      args: [`-Xms${minMem}M`, `-Xmx${memoryLimitMb}M`, '-jar', prioritizedJar, 'nogui'],
    };
  }

  return null;
}

/**
 * Merges core ServerForge values into `server.properties` while preserving any custom modpack keys,
 * and updates/sanitizes `user_jvm_args.txt` for the active Java major version.
 */
export function writeMinecraftBaseConfig(
  serverDir: string,
  instance: ServerInstance,
  defaultMotd: string,
  javaMajor?: number,
  onLog?: (line: string) => void
): void {
  fs.writeFileSync(path.join(serverDir, 'eula.txt'), 'eula=true\n', 'utf8');

  const propsPath = path.join(serverDir, 'server.properties');
  const existingLines = fs.existsSync(propsPath) ? fs.readFileSync(propsPath, 'utf8').split(/\r?\n/) : [];

  const overrides: Record<string, string> = {
    'server-port': String(instance.ports.game ?? 25565),
    'query.port': String(instance.ports.game ?? 25565),
    'enable-rcon': 'true',
    'rcon.port': String(instance.ports.rcon ?? 25575),
    'rcon.password': String(instance.config.RCON_PASSWORD ?? ''),
    'max-players': String(instance.config.MAX_PLAYERS ?? 8),
    motd: String(instance.config.MOTD ?? defaultMotd),
  };

  const existingProps = parsePropertiesFile(existingLines.join('\n'));
  const existingServerIp = String(existingProps['server-ip'] ?? '')
    .trim()
    .toLowerCase();
  if (
    existingServerIp === '127.0.0.1' ||
    existingServerIp === 'localhost' ||
    existingServerIp === '::1' ||
    existingServerIp === '0:0:0:0:0:0:0:1'
  ) {
    overrides['server-ip'] = '';
    onLog?.('[Minecraft] Cleared loopback server-ip in server.properties so external players can connect.');
  }

  if (instance.config.DIFFICULTY !== undefined && instance.config.DIFFICULTY !== '') {
    overrides.difficulty = String(instance.config.DIFFICULTY);
  }
  if (instance.config.GAMEMODE !== undefined && instance.config.GAMEMODE !== '') {
    overrides.gamemode = String(instance.config.GAMEMODE);
  }
  if (instance.config.VIEW_DISTANCE !== undefined && instance.config.VIEW_DISTANCE !== '') {
    overrides['view-distance'] = String(instance.config.VIEW_DISTANCE);
  }
  if (instance.config.ONLINE_MODE !== undefined) {
    overrides['online-mode'] = String(Boolean(instance.config.ONLINE_MODE));
  }

  const seen = new Set<string>();
  const updatedLines = existingLines.map((line) => {
    const idx = line.indexOf('=');
    if (idx > 0 && !line.trimStart().startsWith('#')) {
      const key = line.slice(0, idx).trim();
      if (key in overrides) {
        seen.add(key);
        return `${key}=${overrides[key]}`;
      }
    }
    return line;
  });

  for (const [k, v] of Object.entries(overrides)) {
    if (!seen.has(k)) updatedLines.push(`${k}=${v}`);
  }
  fs.writeFileSync(
    propsPath,
    updatedLines
      .filter((l) => l !== undefined)
      .join('\n')
      .replace(/\n+$/, '\n'),
    'utf8'
  );

  // Update user_jvm_args.txt memory flags & sanitize version-incompatible JVM flags
  const jvmArgsPath = path.join(serverDir, 'user_jvm_args.txt');
  if (fs.existsSync(jvmArgsPath)) {
    const minMem = Math.min(2048, instance.memoryLimitMb);
    let rawJvm = fs.readFileSync(jvmArgsPath, 'utf8');
    if (javaMajor !== undefined) {
      const sanitized = sanitizeUserJvmArgs(rawJvm, javaMajor);
      rawJvm = sanitized.content;
      if (sanitized.removedFlags.length > 0) {
        onLog?.(
          `[Java] Disabled JVM flag(s) incompatible with Java ${javaMajor} in user_jvm_args.txt: ${Array.from(new Set(sanitized.removedFlags)).join(', ')}`
        );
      }
      if (sanitized.restoredFlags.length > 0) {
        onLog?.(
          `[Java] Re-enabled JVM flag(s) compatible with Java ${javaMajor} in user_jvm_args.txt: ${Array.from(new Set(sanitized.restoredFlags)).join(', ')}`
        );
      }
    }
    const existingJvm = rawJvm.split(/\r?\n/);
    const filtered = existingJvm.filter((l) => {
      const t = l.trim();
      return !/^-Xm[sx]\d+[GMK]?$/i.test(t);
    });
    filtered.push(`-Xms${minMem}M`, `-Xmx${instance.memoryLimitMb}M`);
    fs.writeFileSync(jvmArgsPath, filtered.join('\n').replace(/\n+$/, '\n'), 'utf8');
  }
}

const PRESERVED_MODPACK_ROOT_ENTRIES = new Set([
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
  'logs',
  'crash-reports',
  'backups',
  '.serverforge-modrinth.json',
  '.serverforge-modpack.json',
  CUSTOM_PACK_METADATA_FILE,
]);

const MODPACK_REPLACE_DIRS = new Set([
  'mods',
  'config',
  'defaultconfigs',
  'kubejs',
  'scripts',
  'libraries',
  'packmenu',
]);

/**
 * Safely upgrades a modpack server directory from a staged extraction folder while
 * preserving worlds (including custom `level-name`), `server.properties`, `whitelist.json`,
 * `ops.json`, `banned-*.json`, `eula.txt`, and `user_jvm_args.txt`.
 */
export function applySafeModpackUpgrade(
  stagedDir: string,
  serverDir: string,
  onLog: (line: string) => void
): { replacedCount: number; preservedEntries: string[] } {
  fs.mkdirSync(serverDir, { recursive: true });
  const preserved = new Set(PRESERVED_MODPACK_ROOT_ENTRIES);

  // Also preserve custom `level-name` world folder configured in server.properties
  const propsPath = path.join(serverDir, 'server.properties');
  if (fs.existsSync(propsPath)) {
    const props = parsePropertiesFile(fs.readFileSync(propsPath, 'utf8'));
    const levelName = props['level-name']?.trim();
    if (levelName) {
      preserved.add(levelName.toLowerCase());
    }
  }

  let replacedCount = 0;
  const skippedPreserved: string[] = [];

  for (const entry of fs.readdirSync(stagedDir, { withFileTypes: true })) {
    const lower = entry.name.toLowerCase();
    if (preserved.has(lower)) {
      skippedPreserved.push(entry.name);
      continue;
    }

    const src = path.join(stagedDir, entry.name);
    const dst = path.join(serverDir, entry.name);

    if (entry.isDirectory() && MODPACK_REPLACE_DIRS.has(lower) && fs.existsSync(dst)) {
      fs.rmSync(dst, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
    fs.cpSync(src, dst, { recursive: true, force: true });
    replacedCount += 1;
  }

  onLog(
    `[Update] Applied ${replacedCount} modpack item(s) while preserving user worlds & configs${skippedPreserved.length > 0 ? ` (${skippedPreserved.join(', ')})` : ''}.`
  );
  return { replacedCount, preservedEntries: skippedPreserved };
}

export type BeforeNativeSpawnHook = (
  instance: ServerInstance,
  template: GameTemplate,
  exePath: string | null,
  onLog: (line: string) => void
) => Promise<void>;

export class NativeProcessRuntimeAdapter implements RuntimeAdapter {
  public readonly kind = 'native' as const;
  private readonly processes = new Map<string, ManagedProcess>();
  private readonly dataDir: string;
  private beforeSpawnHook: BeforeNativeSpawnHook | null = null;
  private windroseFirstBootSyncHook: ((instanceId: string, needsReload: boolean) => Promise<void>) | null = null;

  constructor(
    private readonly toolsDir: string,
    private readonly queryService: QueryService,
    private readonly curseforge?: CurseForgeService,
    private readonly getGlobalVars: () => Record<string, string> = () => ({}),
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly modrinth?: ModrinthService,
    dataDir?: string
  ) {
    this.dataDir = dataDir ?? path.dirname(toolsDir);
  }

  setBeforeSpawnHook(hook: BeforeNativeSpawnHook | null): void {
    this.beforeSpawnHook = hook;
  }

  setWindroseFirstBootSyncHook(hook: ((instanceId: string, needsReload: boolean) => Promise<void>) | null): void {
    this.windroseFirstBootSyncHook = hook;
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  private async ensureSteamCmdInstalled(
    appId: number,
    installDir: string,
    beta: string | undefined,
    onLog: (line: string) => void
  ): Promise<void> {
    const steamcmdBin = await ensureSteamCmd(this.toolsDir, onLog, {
      fetchImpl: this.fetchImpl,
    });
    const resolvedDir = path.resolve(installDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    const args = buildSteamCmdAppUpdateArgs(appId, resolvedDir, beta);
    const effectiveBeta = beta && beta.trim().toLowerCase() !== 'public' ? beta.trim() : undefined;
    onLog(
      `[SteamCMD] Updating/verifying Steam AppID ${appId}${effectiveBeta ? ` (branch: ${effectiveBeta})` : ' (branch: public)'} in ${resolvedDir}...`
    );

    const runOnce = () =>
      new Promise<{ code: number | null; sawSuccess: boolean }>((resolve, reject) => {
        let sawSuccess = false;
        const startedAt = Date.now();
        let lastOutputAt = startedAt;
        let lastSampleAt = startedAt;
        let lastBytes = readSteamCmdProgressSnapshot(resolvedDir, appId).bytesDownloaded;

        const proc = spawn(steamcmdBin, args, {
          cwd: path.dirname(steamcmdBin),
          windowsHide: true,
        });

        const heartbeat = setInterval(() => {
          const now = Date.now();
          if (now - lastOutputAt < 3500) return;

          const snap = readSteamCmdProgressSnapshot(resolvedDir, appId);
          const elapsedSec = Math.max(1, Math.round((now - startedAt) / 1000));
          const dtSec = Math.max(0.5, (now - lastSampleAt) / 1000);
          const deltaBytes = Math.max(0, snap.bytesDownloaded - lastBytes);
          const speedBps = deltaBytes / dtSec;
          const speedLabel = speedBps >= 1024 * 100 ? ` • ${formatByteSize(speedBps)}/s` : '';

          lastSampleAt = now;
          lastBytes = snap.bytesDownloaded;

          if (snap.source === 'acf' && snap.percent !== null && snap.bytesToDownload > 0) {
            onLog(
              `[SteamCMD] Downloading AppID ${appId}... ${snap.percent}% (${formatByteSize(snap.bytesDownloaded)} / ${formatByteSize(snap.bytesToDownload)}${speedLabel})`
            );
          } else if (snap.diskBytes > 0) {
            onLog(
              `[SteamCMD] Downloading/verifying AppID ${appId}... ${formatByteSize(snap.diskBytes)} on disk${speedLabel} (${elapsedSec}s elapsed)`
            );
          } else {
            onLog(`[SteamCMD] Connecting to Steam & checking manifest for AppID ${appId}... (${elapsedSec}s elapsed)`);
          }
        }, 4000);

        const handleChunk = (d: Buffer) => {
          for (const line of d.toString('utf8').split(/[\r\n]+/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            lastOutputAt = Date.now();
            if (
              new RegExp(`Success!\\s+App\\s+'?${appId}'?\\s+(?:fully installed|already up to date)`, 'i').test(trimmed)
            ) {
              sawSuccess = true;
            }
            onLog(`[SteamCMD] ${trimmed}`);
          }
        };
        proc.stdout?.on('data', handleChunk);
        proc.stderr?.on('data', handleChunk);
        proc.on('error', (err) => {
          clearInterval(heartbeat);
          reject(new Error(`Failed to launch SteamCMD (${steamcmdBin}): ${err.message}`));
        });
        proc.on('close', (code) => {
          clearInterval(heartbeat);
          resolve({ code, sawSuccess });
        });
      });

    // Freshly extracted SteamCMD on Windows self-updates on its first run and may exit with code 7 once.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const { code, sawSuccess } = await runOnce();
      if (code === 0 || sawSuccess) {
        onLog(`[SteamCMD] AppID ${appId} is up to date.`);
        return;
      }
      if (attempt === 1 && (code === 7 || code === 8)) {
        onLog(
          `[SteamCMD] SteamCMD exited with code ${code} (common during first-run SteamCMD self-update or transient CDN reset). Retrying automatically...`
        );
        continue;
      }
      throw new Error(`SteamCMD exited with code ${code ?? 'unknown'} while installing AppID ${appId}.`);
    }
  }

  private async streamDownloadToFile(
    url: string,
    destPath: string,
    onLog: (line: string) => void,
    label: string
  ): Promise<void> {
    const res = await this.fetchImpl(url, {
      headers: { 'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(900_000),
    });
    if (!res.ok) {
      throw new Error(`Failed to download ${label} (HTTP ${res.status})`);
    }

    if (res.body) {
      const totalBytes = Number(res.headers.get('content-length') || 0);
      let downloaded = 0;
      let lastLoggedPct = 0;
      let lastLoggedMb = 0;

      if (totalBytes > 0) {
        onLog(`[Download] ${label}: 0% (0.0 / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB)`);
      } else {
        onLog(`[Download] ${label}: Downloading...`);
      }

      const reader = res.body.getReader();
      const nodeStream = new Readable({
        async read() {
          try {
            const { done, value } = await reader.read();
            if (done) {
              this.push(null);
              return;
            }
            downloaded += value.byteLength;
            if (totalBytes > 0) {
              const pct = Math.min(100, Math.floor((downloaded / totalBytes) * 100));
              if (pct >= lastLoggedPct + 5 || pct === 100) {
                lastLoggedPct = pct;
                onLog(
                  `[Download] ${label}: ${pct}% (${(downloaded / (1024 * 1024)).toFixed(1)} / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB)`
                );
              }
            } else {
              const mb = Math.floor(downloaded / (1024 * 1024));
              if (mb >= lastLoggedMb + 10) {
                lastLoggedMb = mb;
                onLog(`[Download] ${label}: ${mb} MB downloaded...`);
              }
            }
            this.push(Buffer.from(value));
          } catch (err) {
            this.destroy(err instanceof Error ? err : new Error(String(err)));
          }
        },
      });
      await pipeline(nodeStream, fs.createWriteStream(destPath));
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(destPath, buf);
    }
  }

  private async extractZip(zipPath: string, destDir: string): Promise<void> {
    await this.extractArchive(zipPath, destDir);
  }

  private async extractArchive(archivePath: string, destDir: string): Promise<void> {
    fs.mkdirSync(destDir, { recursive: true });
    const runExtractor = (cmd: string, args: string[]) =>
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

    const lower = archivePath.toLowerCase();

    if (process.platform === 'win32') {
      // Windows 10/11 includes native bsdtar (`tar.exe`), which extracts .zip, .tar.gz, and .tar.xz cleanly
      try {
        await runExtractor('tar', ['-xf', archivePath, '-C', destDir]);
        return;
      } catch (tarErr) {
        if (lower.endsWith('.zip')) {
          await runExtractor('powershell.exe', [
            '-NoProfile',
            '-Command',
            `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
          ]);
          return;
        }
        throw tarErr;
      }
    }

    if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) {
      await runExtractor('tar', ['-xJf', archivePath, '-C', destDir]);
      return;
    }
    if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
      await runExtractor('tar', ['-xzf', archivePath, '-C', destDir]);
      return;
    }
    await runExtractor('unzip', ['-o', archivePath, '-d', destDir]);
  }

  private async runModloaderInstaller(
    installerJar: string,
    serverDir: string,
    java: DetectedJava,
    onLog: (line: string) => void
  ): Promise<void> {
    onLog(`[Minecraft] Running modloader server installer (${installerJar}) with Java ${java.major}...`);
    await new Promise<void>((resolve, reject) => {
      const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(java.javaBin);
      const proc = spawn(java.javaBin, ['-jar', installerJar, '--installServer'], {
        cwd: serverDir,
        env: buildJavaEnv(process.env, java),
        windowsHide: true,
        shell: isWinBatch,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      proc.stdout?.on('data', (d: Buffer) => {
        for (const line of d.toString('utf8').split(/\r?\n/)) {
          if (line.trim()) onLog(`[Installer] ${line.trim()}`);
        }
      });
      proc.stderr?.on('data', (d: Buffer) => {
        for (const line of d.toString('utf8').split(/\r?\n/)) {
          if (line.trim()) onLog(`[Installer] ${line.trim()}`);
        }
      });
      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0) {
          onLog(`[Minecraft] Modloader server installation completed.`);
          resolve();
        } else {
          reject(new Error(`Modloader installer (${installerJar}) exited with code ${code}`));
        }
      });
    });
  }

  /**
   * Ensures Forge/NeoForge `libraries/net/.../(win|unix)_args.txt` exists before booting (#229).
   * - If already present, returns its relative path immediately.
   * - If an installer JAR is present in `serverDir`, runs `--installServer` with managed Java.
   * - If a startup script declares `NEOFORGE_VERSION` / `FORGE_VERSION` (e.g., ATM11 `startserver.bat`),
   *   downloads the official installer JAR from Maven and runs `--installServer` with managed Java.
   */
  private async ensureModloaderArgsInstalled(
    serverDir: string,
    java: DetectedJava,
    onLog: (line: string) => void,
    onStatus?: (status: 'installing' | 'starting') => void
  ): Promise<string | null> {
    const existing = findModloaderArgsFile(serverDir, process.platform);
    if (existing) {
      return existing;
    }

    let installerJar = findForgeOrNeoForgeInstallerJar(serverDir);
    if (!installerJar) {
      const detected = detectModloaderVersionFromServerDir(serverDir);
      if (detected) {
        onStatus?.('installing');
        const installerFileName = `${detected.loader}-${detected.version}-installer.jar`;
        const installerPath = path.join(serverDir, installerFileName);
        const installerUrl =
          detected.loader === 'neoforge'
            ? `https://maven.neoforged.net/releases/net/neoforged/neoforge/${encodeURIComponent(detected.version)}/neoforge-${encodeURIComponent(detected.version)}-installer.jar`
            : `https://maven.minecraftforge.net/net/minecraftforge/forge/${encodeURIComponent(detected.version)}/forge-${encodeURIComponent(detected.version)}-installer.jar`;

        onLog(
          `[Minecraft] Detected ${detected.loader === 'neoforge' ? 'NeoForge' : 'Forge'} ${detected.version} with missing server libraries — downloading official installer...`
        );
        await this.streamDownloadToFile(
          installerUrl,
          installerPath,
          onLog,
          `${detected.loader === 'neoforge' ? 'NeoForge' : 'Forge'} ${detected.version} Installer`
        );
        installerJar = installerFileName;
      }
    }

    if (installerJar) {
      onStatus?.('installing');
      await this.runModloaderInstaller(installerJar, serverDir, java, onLog);
      return findModloaderArgsFile(serverDir, process.platform);
    }

    return null;
  }

  public async prepareCurseForgeServerPack(
    instance: ServerInstance,
    serverDir: string,
    onLog: (line: string) => void,
    onStatus?: (status: 'installing' | 'starting') => void,
    javaOverride?: DetectedJava
  ): Promise<NativeLaunchPlan> {
    let zipSource = String(instance.config.SERVER_PACK_ZIP ?? '').trim();
    const markerPath = path.join(serverDir, '.serverforge-pack-installed');
    let recommendedJavaTag = String(instance.config.JAVA_IMAGE_TAG ?? 'java21');

    const alreadyHasRunnable =
      fs.existsSync(markerPath) || Boolean(findNativeMinecraftLauncher(serverDir, 'java', instance.memoryLimitMb));

    if (!alreadyHasRunnable) {
      onStatus?.('installing');

      // Auto-resolve CurseForge Server Pack ZIP from CF_SLUG / CF_FILE_ID / CF_PAGE_URL if SERVER_PACK_ZIP is blank
      let resolvedPackMeta: {
        slug: string;
        modId: number;
        modName: string;
        fileId: number;
        serverPackFileId: number;
        displayName: string;
      } | null = null;
      if (!zipSource) {
        const cfSlug = String(instance.config.CF_SLUG ?? '').trim();
        const cfFileId = String(instance.config.CF_FILE_ID ?? '').trim();
        const cfPageUrl = String(instance.config.CF_PAGE_URL ?? '').trim();
        const apiKey = this.getGlobalVars().CF_API_KEY ?? '';

        if (!this.curseforge) {
          throw new Error(
            'CurseForge Server Pack ZIP is not configured. Provide SERVER_PACK_ZIP (URL or local .zip path) or switch to Docker runtime.'
          );
        }

        onLog(`[CurseForge] Resolving Native Server Pack for "${cfSlug || cfPageUrl || instance.name}"...`);
        const resolved = await this.curseforge.resolveServerPackForNative({
          slug: cfSlug,
          fileId: cfFileId,
          pageUrl: cfPageUrl,
          apiKey,
        });
        zipSource = resolved.downloadUrl;
        recommendedJavaTag = resolved.recommendedJavaTag;
        resolvedPackMeta = {
          slug: cfSlug || resolved.slug,
          modId: resolved.modId,
          modName: resolved.modName,
          fileId: resolved.fileId,
          serverPackFileId: resolved.serverPackFileId,
          displayName: resolved.fileName,
        };
        onLog(
          `[CurseForge] Found Server Pack for "${resolved.modName}" (file #${resolved.serverPackFileId}, recommended ${resolved.recommendedJavaTag}).`
        );
      }

      const localZipPath = path.join(serverDir, 'server-pack.zip');
      if (/^https?:\/\//i.test(zipSource)) {
        onLog(`[CurseForge] Downloading Native Server Pack ZIP...`);
        await this.streamDownloadToFile(zipSource, localZipPath, onLog, 'CurseForge Server Pack');
      } else if (fs.existsSync(zipSource)) {
        onLog(`[CurseForge] Copying local Server Pack ZIP from ${zipSource}...`);
        fs.copyFileSync(zipSource, localZipPath);
      } else {
        throw new Error(`SERVER_PACK_ZIP path not found: ${zipSource}`);
      }

      onLog('[CurseForge] Extracting Server Pack ZIP...');
      await this.extractZip(localZipPath, serverDir);
      fs.rmSync(localZipPath, { force: true });

      if (flattenSingleRootSubdir(serverDir)) {
        onLog('[CurseForge] Flattened nested server pack directory into server root.');
      }

      if (resolvedPackMeta) {
        try {
          fs.writeFileSync(
            path.join(serverDir, '.serverforge-modpack.json'),
            JSON.stringify({ ...resolvedPackMeta, installedAt: new Date().toISOString() }, null, 2),
            'utf8'
          );
        } catch {
          // non-fatal
        }
      }

      fs.writeFileSync(markerPath, new Date().toISOString(), 'utf8');
      onLog('[CurseForge] Server Pack extracted cleanly.');
    }

    // Ensure matching Java runtime first so JVM arg sanitization knows the exact Java major version
    let requiredMajor = javaTagToMajor(recommendedJavaTag);
    const detectedFromDir = detectRequiredJavaMajorFromServerDir(serverDir);
    if (detectedFromDir !== null && detectedFromDir > requiredMajor) {
      onLog(
        `[Java] Detected Minecraft/NeoForge pack files requiring Java ${detectedFromDir} in server directory (was configured for Java ${requiredMajor}) — upgrading runtime automatically.`
      );
      requiredMajor = detectedFromDir;
    }
    const detectedFromCrash = parseRequiredJavaFromCrashLogs(instance.lastCrash?.logTail ?? []);
    if (detectedFromCrash !== null && detectedFromCrash > requiredMajor) {
      onLog(
        `[Java] Previous crash log indicated Java ${detectedFromCrash} is required — upgrading runtime automatically.`
      );
      requiredMajor = detectedFromCrash;
    }

    const java =
      javaOverride ??
      (await ensureJavaRuntime(requiredMajor, this.toolsDir, onLog, {
        fetchImpl: this.fetchImpl,
      }));

    // Write eula.txt, merge server.properties, and update/sanitize user_jvm_args.txt
    writeMinecraftBaseConfig(serverDir, instance, 'ServerForge CurseForge Modpack', java.major, onLog);

    // Proactively provision Forge/NeoForge libraries & args file before launcher selection (#229)
    const modloaderArgsFile = await this.ensureModloaderArgsInstalled(serverDir, java, onLog, onStatus);

    let launcher: NativeLaunchPlan | null = null;
    if (modloaderArgsFile && !instance.launchScript) {
      // Launch directly with ServerForge's managed Java + sanitized user_jvm_args.txt + modloader args file
      const minMem = Math.min(2048, instance.memoryLimitMb);
      const args: string[] = [];
      if (fs.existsSync(path.join(serverDir, 'user_jvm_args.txt'))) {
        args.push('@user_jvm_args.txt');
      } else {
        args.push(`-Xms${minMem}M`, `-Xmx${instance.memoryLimitMb}M`);
      }
      args.push(`@${modloaderArgsFile}`, 'nogui');
      launcher = { exe: java.javaBin, args };
    } else {
      launcher = findNativeMinecraftLauncher(
        serverDir,
        java.javaBin,
        instance.memoryLimitMb,
        process.platform,
        java.major
      );
    }

    if (!launcher) {
      throw new Error(
        `No runnable server startup script (.bat/.ps1/.sh), Forge/NeoForge args file, or server .jar was found in ${serverDir}. Verify the Server Pack ZIP contents or set a Custom Startup Script in Configuration.`
      );
    }

    onStatus?.('starting');
    return {
      ...launcher,
      extraEnv: {
        ...buildJavaEnv(process.env, java),
        ATM_RESTART: 'false',
        RESTART: 'false',
        AUTO_RESTART: 'false',
        SERVER_RESTART: 'false',
      },
    };
  }

  public async prepareModrinthModpack(
    instance: ServerInstance,
    serverDir: string,
    onLog: (line: string) => void,
    onStatus?: (status: 'installing' | 'starting') => void,
    javaOverride?: DetectedJava
  ): Promise<NativeLaunchPlan> {
    const markerPath = path.join(serverDir, '.serverforge-mrpack-installed');
    let recommendedJavaTag = String(instance.config.JAVA_IMAGE_TAG ?? 'java21');
    let mcVersion = '';
    let fabricVersion = '';

    const alreadyHasRunnable =
      fs.existsSync(markerPath) || Boolean(findNativeMinecraftLauncher(serverDir, 'java', instance.memoryLimitMb));

    if (!alreadyHasRunnable) {
      if (!this.modrinth) {
        throw new Error('Modrinth service is unavailable for native .mrpack installation.');
      }
      onStatus?.('installing');
      const { index } = await this.modrinth.installMrpackArchive(
        {
          projectIdOrSlug: String(instance.config.MR_PROJECT_ID ?? ''),
          versionId: String(instance.config.MR_VERSION_ID ?? ''),
          packUrlOrPath: String(instance.config.MR_PACK_URL ?? ''),
        },
        serverDir,
        onLog
      );

      mcVersion = index.dependencies?.minecraft ?? '';
      fabricVersion = index.dependencies?.['fabric-loader'] ?? '';
      if (mcVersion) {
        const major = recommendJavaMajorForMcVersion(mcVersion);
        recommendedJavaTag = `java${major}`;
      }

      // If no server launcher jar exists yet, auto-install the Fabric server jar when Fabric is declared
      const jarPath = path.join(serverDir, 'server.jar');
      if (!findNativeMinecraftLauncher(serverDir, 'java', instance.memoryLimitMb)) {
        if (fabricVersion && mcVersion) {
          onLog(`[Modrinth] Installing Fabric server launcher (MC ${mcVersion}, loader ${fabricVersion})...`);
          const instRes = await this.fetchImpl('https://meta.fabricmc.net/v2/versions/installer', {
            signal: AbortSignal.timeout(15_000),
          });
          if (instRes.ok) {
            const installers = (await instRes.json()) as Array<{ version: string; stable: boolean }>;
            const installerVer = installers.find((i) => i.stable)?.version ?? installers[0]?.version ?? '1.0.1';
            const fabricUrl = `https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}/${encodeURIComponent(fabricVersion)}/${encodeURIComponent(installerVer)}/server/jar`;
            await this.streamDownloadToFile(fabricUrl, jarPath, onLog, `Fabric ${mcVersion}`);
          }
        } else if (mcVersion && !index.dependencies?.forge && !index.dependencies?.neoforge) {
          // Vanilla fallback for pure resource/datapack .mrpack
          const manifestRes = await this.fetchImpl('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', {
            signal: AbortSignal.timeout(15_000),
          });
          if (manifestRes.ok) {
            const manifest = (await manifestRes.json()) as { versions?: Array<{ id: string; url: string }> };
            const entry = (manifest.versions ?? []).find((v) => v.id === mcVersion);
            if (entry) {
              const verRes = await this.fetchImpl(entry.url, { signal: AbortSignal.timeout(15_000) });
              if (verRes.ok) {
                const verMeta = (await verRes.json()) as { downloads?: { server?: { url?: string } } };
                if (verMeta.downloads?.server?.url) {
                  await this.streamDownloadToFile(verMeta.downloads.server.url, jarPath, onLog, `Vanilla ${mcVersion}`);
                }
              }
            }
          }
        }
      }

      fs.writeFileSync(markerPath, new Date().toISOString(), 'utf8');
      onLog('[Modrinth] Modpack installed cleanly.');
    }

    let requiredMajor = javaTagToMajor(recommendedJavaTag);
    const detectedFromDir = detectRequiredJavaMajorFromServerDir(serverDir);
    if (detectedFromDir !== null && detectedFromDir > requiredMajor) {
      requiredMajor = detectedFromDir;
    }

    const java =
      javaOverride ??
      (await ensureJavaRuntime(requiredMajor, this.toolsDir, onLog, {
        fetchImpl: this.fetchImpl,
      }));

    writeMinecraftBaseConfig(serverDir, instance, 'ServerForge Modrinth Modpack', java.major, onLog);

    let launcher = findNativeMinecraftLauncher(
      serverDir,
      java.javaBin,
      instance.memoryLimitMb,
      process.platform,
      java.major
    );
    if (!launcher) {
      const installerJar = findForgeOrNeoForgeInstallerJar(serverDir);
      if (installerJar) {
        onStatus?.('installing');
        await this.runModloaderInstaller(installerJar, serverDir, java, onLog);
        launcher = findNativeMinecraftLauncher(
          serverDir,
          java.javaBin,
          instance.memoryLimitMb,
          process.platform,
          java.major
        );
      }
    }

    if (!launcher) {
      throw new Error(
        `No runnable Minecraft server JAR or startup script was found in ${serverDir} after installing the Modrinth pack.`
      );
    }

    onStatus?.('starting');
    return {
      ...launcher,
      extraEnv: buildJavaEnv(process.env, java),
    };
  }

  public async updateSteamCmdServer(
    template: GameTemplate,
    instance: ServerInstance,
    serverDir: string,
    onLog: (line: string) => void
  ): Promise<void> {
    const appId = template.runtimes.native?.steamAppId;
    if (!appId) {
      throw new Error(`Template "${template.name}" does not have a SteamCMD AppID.`);
    }
    const steamBeta =
      template.id === 'satisfactory'
        ? resolveSatisfactoryBranch(instance) === 'experimental'
          ? 'experimental'
          : undefined
        : template.runtimes.native?.steamBeta;
    await this.ensureSteamCmdInstalled(appId, serverDir, steamBeta, onLog);
    const workshopAppId = template.runtimes.native?.steamWorkshopAppId;
    if (workshopAppId && instance.config.WORKSHOP_MOD_IDS) {
      const steamcmdBin = await ensureSteamCmd(this.toolsDir, onLog, { fetchImpl: this.fetchImpl });
      await downloadSteamWorkshopMods({
        steamcmdBin,
        workshopAppId,
        rawModIds: instance.config.WORKSHOP_MOD_IDS,
        installDir: serverDir,
        targetSubdir: template.runtimes.native?.workshopModSubdir,
        onLog,
      });
    }
  }

  public async upgradeCurseForgeModpack(
    instance: ServerInstance,
    serverDir: string,
    targetFileId: string | undefined,
    onLog: (line: string) => void
  ): Promise<{ newFileId: string; recommendedJavaTag: string }> {
    if (!this.curseforge) {
      throw new Error('CurseForge service is unavailable.');
    }
    const cfSlug = String(instance.config.CF_SLUG ?? '').trim();
    const cfPageUrl = String(instance.config.CF_PAGE_URL ?? '').trim();
    const apiKey = this.getGlobalVars().CF_API_KEY ?? '';

    onLog(`[Update] Resolving CurseForge Server Pack for "${cfSlug || cfPageUrl || instance.name}"...`);
    const resolved = await this.curseforge.resolveServerPackForNative({
      slug: cfSlug,
      fileId: targetFileId ?? '',
      pageUrl: cfPageUrl,
      apiKey,
    });

    const stageDir = path.join(path.dirname(serverDir), `.cf-upgrade-${instance.id}-${Date.now()}`);
    const zipPath = path.join(stageDir, 'server-pack.zip');
    const extractDir = path.join(stageDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true });

    try {
      onLog(`[Update] Downloading "${resolved.modName}" Server Pack (file #${resolved.serverPackFileId})...`);
      await this.streamDownloadToFile(resolved.downloadUrl, zipPath, onLog, 'CurseForge Upgrade');
      onLog('[Update] Extracting staged modpack upgrade...');
      await this.extractZip(zipPath, extractDir);
      flattenSingleRootSubdir(extractDir);
      applySafeModpackUpgrade(extractDir, serverDir, onLog);
      fs.writeFileSync(path.join(serverDir, '.serverforge-pack-installed'), new Date().toISOString(), 'utf8');
      return {
        newFileId: String(resolved.serverPackFileId),
        recommendedJavaTag: resolved.recommendedJavaTag,
      };
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  }

  public async upgradeModrinthModpack(
    instance: ServerInstance,
    serverDir: string,
    targetVersionId: string | undefined,
    onLog: (line: string) => void
  ): Promise<{ newVersionId: string | null; recommendedJavaTag: string }> {
    if (!this.modrinth) {
      throw new Error('Modrinth service is unavailable.');
    }
    const stageDir = path.join(path.dirname(serverDir), `.mr-upgrade-${instance.id}-${Date.now()}`);
    fs.mkdirSync(stageDir, { recursive: true });
    try {
      const { index, resolvedVersionId } = await this.modrinth.installMrpackArchive(
        {
          projectIdOrSlug: String(instance.config.MR_PROJECT_ID ?? ''),
          versionId: targetVersionId ?? '',
          packUrlOrPath: String(instance.config.MR_PACK_URL ?? ''),
        },
        stageDir,
        onLog
      );
      applySafeModpackUpgrade(stageDir, serverDir, onLog);
      fs.writeFileSync(path.join(serverDir, '.serverforge-mrpack-installed'), new Date().toISOString(), 'utf8');
      const mcVer = index.dependencies?.minecraft ?? '';
      const recommendedJavaTag = mcVer
        ? `java${recommendJavaMajorForMcVersion(mcVer)}`
        : String(instance.config.JAVA_IMAGE_TAG ?? 'java21');
      return { newVersionId: resolvedVersionId, recommendedJavaTag };
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  }

  public async runMinecraftLoaderInstaller(
    installerFilename: string,
    serverDir: string,
    requiredJavaMajor: number,
    onLog: (line: string) => void
  ): Promise<void> {
    const java = await ensureJavaRuntime(requiredJavaMajor, this.toolsDir, onLog, {
      fetchImpl: this.fetchImpl,
    });
    await this.runModloaderInstaller(installerFilename, serverDir, java, onLog);
  }

  public async prepareJavaMinecraftServer(
    instance: ServerInstance,
    serverDir: string,
    onLog: (line: string) => void,
    onStatus?: (status: 'installing' | 'starting') => void,
    javaOverride?: DetectedJava
  ): Promise<NativeLaunchPlan> {
    const flavor = String(instance.config.SERVER_TYPE ?? 'PAPER')
      .trim()
      .toUpperCase();
    const modpackSlug = String(instance.config.MODPACK_SLUG ?? '').trim();
    if (flavor === 'MODRINTH' && (modpackSlug || this.modrinth)) {
      if (!modpackSlug) {
        throw new Error(
          'MODPACK_SLUG is required when Server Flavor is set to MODRINTH. Enter a Modrinth modpack slug or deploy the Minecraft (Modrinth Modpack) variant.'
        );
      }
      return this.prepareModrinthModpack(
        {
          ...instance,
          config: {
            ...instance.config,
            MR_PROJECT_ID: modpackSlug,
          },
        },
        serverDir,
        onLog,
        onStatus,
        javaOverride
      );
    }
    const mcVersion = String(instance.config.MC_VERSION ?? 'LATEST').trim();
    const loaderVersion = String(instance.config.LOADER_VERSION ?? '').trim() || undefined;
    const explicitJavaTag = String(instance.config.JAVA_IMAGE_TAG ?? '').trim();

    let requiredMajor = explicitJavaTag ? javaTagToMajor(explicitJavaTag) : recommendJavaMajorForMcVersion(mcVersion);
    const detectedFromDir = detectRequiredJavaMajorFromServerDir(serverDir);
    if (detectedFromDir !== null && !explicitJavaTag && detectedFromDir > requiredMajor) {
      requiredMajor = detectedFromDir;
    }
    const detectedFromCrash = parseRequiredJavaFromCrashLogs(instance.lastCrash?.logTail ?? []);
    if (detectedFromCrash !== null && detectedFromCrash > requiredMajor) {
      requiredMajor = detectedFromCrash;
    }

    let java =
      javaOverride ??
      (await ensureJavaRuntime(requiredMajor, this.toolsDir, onLog, {
        fetchImpl: this.fetchImpl,
      }));

    let launcher = findNativeMinecraftLauncher(
      serverDir,
      java.javaBin,
      instance.memoryLimitMb,
      process.platform,
      java.major
    );

    if (!launcher) {
      onStatus?.('installing');
      const loaderKind = parseMinecraftLoaderKind(flavor);
      if (!loaderKind) {
        throw new Error(
          `Native auto-install for "${flavor}" is not yet built into the vanilla Minecraft template. Use one of VANILLA, PAPER, FABRIC, FORGE, or NEOFORGE, or deploy with the Docker runtime.`
        );
      }

      const loaderService = new MinecraftLoaderService(this.fetchImpl);
      onLog(
        `[Minecraft] Resolving ${loaderKind} server for Minecraft ${mcVersion}${loaderVersion ? ` (build ${loaderVersion})` : ''}...`
      );
      const resolved = await loaderService.resolveLoaderDownload(loaderKind, mcVersion, loaderVersion);

      // Re-select exact compatible JRE if resolved MC version requires a different major (upgrade OR downgrade!)
      if (!javaOverride && resolved.requiredJavaMajor !== java.major) {
        onLog(
          `[Java] Resolved ${resolved.loader} ${resolved.mcVersion} requires Java ${resolved.requiredJavaMajor} (current: Java ${java.major}) — selecting matching JRE automatically.`
        );
        java = await ensureJavaRuntime(resolved.requiredJavaMajor, this.toolsDir, onLog, {
          fetchImpl: this.fetchImpl,
        });
      }

      const destPath = path.join(serverDir, resolved.filename);
      onLog(
        `[Minecraft] Downloading ${resolved.loader} ${resolved.mcVersion}${resolved.loaderVersion ? ` (${resolved.loaderVersion})` : ''} -> ${resolved.filename}...`
      );
      await this.streamDownloadToFile(
        resolved.downloadUrl,
        destPath,
        onLog,
        `${resolved.loader} ${resolved.mcVersion}`
      );

      if (resolved.installerKind === 'modloader_installer') {
        await this.runModloaderInstaller(resolved.filename, serverDir, java, onLog);
      }

      launcher = findNativeMinecraftLauncher(
        serverDir,
        java.javaBin,
        instance.memoryLimitMb,
        process.platform,
        java.major
      );
    }

    writeMinecraftBaseConfig(serverDir, instance, 'ServerForge Minecraft World', java.major, onLog);

    if (!launcher) {
      throw new Error(`Minecraft server JAR was not found in ${serverDir}.`);
    }

    onStatus?.('starting');
    return {
      ...launcher,
      extraEnv: buildJavaEnv(process.env, java),
    };
  }

  public async prepareCustomModpack(
    instance: ServerInstance,
    serverDir: string,
    onLog: (line: string) => void,
    onStatus?: (status: 'installing' | 'starting') => void,
    javaOverride?: DetectedJava
  ): Promise<NativeLaunchPlan> {
    const packSource = String(instance.config.CUSTOM_PACK_SOURCE ?? '').trim();
    const metaPath = path.join(serverDir, CUSTOM_PACK_METADATA_FILE);
    const alreadyExtracted =
      fs.existsSync(metaPath) || Boolean(findNativeMinecraftLauncher(serverDir, 'java', instance.memoryLimitMb));

    if (!alreadyExtracted && packSource) {
      onStatus?.('installing');
      const stagingRoot = getStagedModpacksDir(this.dataDir);
      const stagedPath = resolveStagedModpackPath(packSource, stagingRoot);

      if (stagedPath) {
        if (!fs.existsSync(stagedPath)) {
          throw new Error(
            'Staged custom modpack upload was not found (it may have expired or already been installed). Re-upload your .zip in Manage -> Mods / Plugins / Datapacks.'
          );
        }
        const uploadId = packSource.slice(STAGED_SOURCE_PREFIX.length).trim();
        const origFilename = readStagedModpackFilename(uploadId, stagingRoot) ?? 'custom-modpack.zip';
        await applyCustomModpackZip({
          zipPath: stagedPath,
          serverDir,
          filename: origFilename,
          mode: 'replace',
          source: packSource,
          onLog,
        });
        try {
          deleteStagedModpack(uploadId, stagingRoot);
        } catch {
          // non-fatal
        }
      } else if (/^https?:\/\//i.test(packSource)) {
        const tmpZip = path.join(serverDir, '.serverforge-custom-download.zip');
        try {
          onLog('[Custom Modpack] Downloading custom modpack ZIP...');
          await this.streamDownloadToFile(packSource, tmpZip, onLog, 'Custom Modpack');
          let urlFilename = 'custom-modpack.zip';
          try {
            const parsedUrl = new URL(packSource);
            const base = path.posix.basename(parsedUrl.pathname);
            if (base && base.toLowerCase().endsWith('.zip')) urlFilename = base;
          } catch {
            // keep default filename
          }
          await applyCustomModpackZip({
            zipPath: tmpZip,
            serverDir,
            filename: urlFilename,
            mode: 'replace',
            source: packSource,
            onLog,
          });
        } finally {
          fs.rmSync(tmpZip, { force: true });
        }
      } else if (fs.existsSync(packSource)) {
        const st = fs.statSync(packSource);
        if (!st.isFile() || !packSource.toLowerCase().endsWith('.zip')) {
          throw new Error(
            'CUSTOM_PACK_SOURCE must point to a .zip archive. To host an existing unpacked folder on disk, use Smart Server Import.'
          );
        }
        await applyCustomModpackZip({
          zipPath: packSource,
          serverDir,
          filename: path.basename(packSource),
          mode: 'replace',
          source: packSource,
          onLog,
        });
      } else {
        throw new Error(`Custom modpack source not found: ${packSource}`);
      }
    }

    const flavor = String(instance.config.SERVER_TYPE ?? 'FORGE')
      .trim()
      .toUpperCase();
    const mcVersion = String(instance.config.MC_VERSION ?? '1.20.1').trim();
    const loaderVersion = String(instance.config.LOADER_VERSION ?? '').trim() || undefined;
    const rawJavaTag = String(instance.config.JAVA_IMAGE_TAG ?? 'latest')
      .trim()
      .toLowerCase();
    const explicitJavaTag = rawJavaTag && rawJavaTag !== 'latest' && rawJavaTag !== 'auto' ? rawJavaTag : '';

    let requiredMajor = explicitJavaTag ? javaTagToMajor(explicitJavaTag) : recommendJavaMajorForMcVersion(mcVersion);
    const detectedFromDir = detectRequiredJavaMajorFromServerDir(serverDir);
    if (detectedFromDir !== null && (!explicitJavaTag || detectedFromDir > requiredMajor)) {
      if (detectedFromDir > requiredMajor) {
        onLog(
          `[Java] Detected pack files requiring Java ${detectedFromDir} in server directory (was Java ${requiredMajor}) — upgrading runtime automatically.`
        );
      }
      requiredMajor = detectedFromDir;
    }
    const detectedFromCrash = parseRequiredJavaFromCrashLogs(instance.lastCrash?.logTail ?? []);
    if (detectedFromCrash !== null && detectedFromCrash > requiredMajor) {
      onLog(
        `[Java] Previous crash log indicated Java ${detectedFromCrash} is required — upgrading runtime automatically.`
      );
      requiredMajor = detectedFromCrash;
    }

    let java =
      javaOverride ??
      (await ensureJavaRuntime(requiredMajor, this.toolsDir, onLog, {
        fetchImpl: this.fetchImpl,
      }));

    let launcher = findNativeMinecraftLauncher(
      serverDir,
      java.javaBin,
      instance.memoryLimitMb,
      process.platform,
      java.major
    );

    if (!launcher) {
      const installerJar = findForgeOrNeoForgeInstallerJar(serverDir);
      if (installerJar) {
        onStatus?.('installing');
        await this.runModloaderInstaller(installerJar, serverDir, java, onLog);
        launcher = findNativeMinecraftLauncher(
          serverDir,
          java.javaBin,
          instance.memoryLimitMb,
          process.platform,
          java.major
        );
      }
    }

    if (!launcher) {
      onStatus?.('installing');
      if (flavor === 'AUTO_DETECT') {
        throw new Error(
          'No runnable server script, server JAR, or Forge/NeoForge installer was found in the custom modpack. Set Modloader (FORGE, NEOFORGE, or FABRIC) and Minecraft Version in Configuration (or switch loaders in Version & Updates) so ServerForge can install the modloader automatically.'
        );
      }

      const loaderKind = parseMinecraftLoaderKind(flavor);
      if (!loaderKind) {
        throw new Error(
          `Unsupported modloader "${flavor}" for Custom Modpack. Choose FORGE, NEOFORGE, FABRIC, PAPER, or VANILLA.`
        );
      }

      const loaderService = new MinecraftLoaderService(this.fetchImpl);
      onLog(
        `[Custom Modpack] No bundled server launcher found — auto-installing ${loaderKind} for Minecraft ${mcVersion}${loaderVersion ? ` (${loaderVersion})` : ''}...`
      );
      const resolved = await loaderService.resolveLoaderDownload(loaderKind, mcVersion, loaderVersion);

      if (!javaOverride && resolved.requiredJavaMajor !== java.major) {
        onLog(
          `[Java] Resolved ${resolved.loader} ${resolved.mcVersion} requires Java ${resolved.requiredJavaMajor} (current: Java ${java.major}) — selecting matching JRE automatically.`
        );
        java = await ensureJavaRuntime(resolved.requiredJavaMajor, this.toolsDir, onLog, {
          fetchImpl: this.fetchImpl,
        });
      }

      const destPath = path.join(serverDir, resolved.filename);
      onLog(
        `[Custom Modpack] Downloading ${resolved.loader} ${resolved.mcVersion}${resolved.loaderVersion ? ` (${resolved.loaderVersion})` : ''} -> ${resolved.filename}...`
      );
      await this.streamDownloadToFile(
        resolved.downloadUrl,
        destPath,
        onLog,
        `${resolved.loader} ${resolved.mcVersion}`
      );

      if (resolved.installerKind === 'modloader_installer') {
        await this.runModloaderInstaller(resolved.filename, serverDir, java, onLog);
      }

      launcher = findNativeMinecraftLauncher(
        serverDir,
        java.javaBin,
        instance.memoryLimitMb,
        process.platform,
        java.major
      );
    }

    writeMinecraftBaseConfig(serverDir, instance, 'ServerForge Custom Modpack', java.major, onLog);

    if (!launcher) {
      throw new Error(
        `No runnable server startup script (.bat/.ps1/.sh), Forge/NeoForge args file, or server .jar was found in ${serverDir}. Verify your custom modpack ZIP or configure Modloader & Minecraft Version.`
      );
    }

    onStatus?.('starting');
    return {
      ...launcher,
      extraEnv: buildJavaEnv(process.env, java),
    };
  }

  public async prepareFactorioServer(
    instance: ServerInstance,
    serverDir: string,
    onLog: (line: string) => void,
    onStatus?: (status: 'installing' | 'starting') => void,
    options: {
      platform?: NodeJS.Platform;
      searchDirs?: string[];
      steamVdfPaths?: string[];
      regQuery?: RegQueryFn;
      skipRegistry?: boolean;
      skipDefaultWindowsScan?: boolean;
      wslAvailableOverride?: boolean;
      wslStatusOverride?: WslProbeStatus;
      execWsl?: WslExecFn;
      wslConfigPath?: string;
      skipCreateSaveExec?: boolean;
    } = {}
  ): Promise<NativeLaunchPlan> {
    const platform = options.platform ?? process.platform;
    const edition = String(instance.config.FACTORIO_EDITION ?? 'alpha').trim() === 'expansion' ? 'expansion' : 'alpha';
    let runViaWsl = false;
    let wslDistro: string | null = null;
    let factorioExePath: string | null = null;

    let cachedWslStatus: WslProbeStatus | null = null;
    const getWslStatus = async (): Promise<WslProbeStatus> => {
      if (cachedWslStatus) return cachedWslStatus;
      if (platform !== 'win32') {
        cachedWslStatus = { state: 'unsupported', distro: null, detail: 'Not Windows.' };
      } else if (options.wslStatusOverride) {
        cachedWslStatus = options.wslStatusOverride;
      } else if (options.wslAvailableOverride !== undefined) {
        cachedWslStatus = options.wslAvailableOverride
          ? { state: 'ready', distro: null, detail: 'WSL2 available.' }
          : { state: 'needs_enable', distro: null, detail: 'WSL2 unavailable.' };
      } else {
        cachedWslStatus = await probeWslStatus({ platform, execWsl: options.execWsl });
      }
      return cachedWslStatus;
    };

    const resolveReadyWslDistro = async (): Promise<string | null> => {
      const status = await getWslStatus();
      if (status.state === 'ready') {
        return status.distro;
      }
      if (status.state === 'engine_ready_no_distro') {
        onStatus?.('installing');
        return ensureServerForgeWslDistro(this.toolsDir, onLog, {
          execWsl: options.execWsl,
          downloadFile: (url, dest, label) => this.streamDownloadToFile(url, dest, onLog, label),
          fetchImpl: this.fetchImpl,
          wslConfigPath: options.wslConfigPath,
          platform,
        });
      }
      return null;
    };

    // 1. Check if already installed directly inside this instance's serverDir
    const existingInDir = findFactorioExecutableInRoot(serverDir, platform);
    if (existingInDir) {
      factorioExePath = existingInDir;
    } else if (platform === 'win32') {
      // Also check if a Linux headless build was already extracted for WSL2 in this instance
      const existingLinuxInDir = findFactorioExecutableInRoot(serverDir, 'linux');
      if (existingLinuxInDir) {
        const wslStatus = await getWslStatus();
        if (wslStatus.state === 'ready' || wslStatus.state === 'engine_ready_no_distro') {
          wslDistro = await resolveReadyWslDistro();
          factorioExePath = existingLinuxInDir;
          runViaWsl = true;
        }
      }
    }

    // 2. Optional user-provided FACTORIO_SOURCE (local directory, direct executable, archive path, or URL)
    const sourceOverride = normalizeFactorioSourceInput(String(instance.config.FACTORIO_SOURCE ?? ''));
    if (!factorioExePath && sourceOverride) {
      const validation = validateFactorioSource(sourceOverride, platform);
      if (!validation.valid) {
        throw new Error(`Invalid FACTORIO_SOURCE "${sourceOverride}": ${validation.message}`);
      }
      if ((validation.kind === 'directory' || validation.kind === 'executable') && validation.resolvedPath) {
        onLog(`[Factorio] Using Factorio installation from ${validation.resolvedPath}.`);
        factorioExePath = validation.resolvedPath;
      } else {
        onStatus?.('installing');
        const lowerSource = sourceOverride.toLowerCase();
        const ext = lowerSource.endsWith('.tar.xz')
          ? '.tar.xz'
          : lowerSource.endsWith('.tar.gz') || lowerSource.endsWith('.tgz')
            ? '.tar.gz'
            : '.zip';
        const archivePath = path.join(serverDir, `factorio-source${ext}`);
        if (validation.kind === 'url') {
          onLog('[Factorio] Downloading Factorio archive from FACTORIO_SOURCE URL...');
          await this.streamDownloadToFile(sourceOverride, archivePath, onLog, 'Factorio Server');
        } else {
          onLog(`[Factorio] Copying local Factorio archive from ${sourceOverride}...`);
          fs.copyFileSync(sourceOverride, archivePath);
        }
        onLog('[Factorio] Extracting Factorio archive...');
        await this.extractArchive(archivePath, serverDir);
        fs.rmSync(archivePath, { force: true });
        flattenSingleRootSubdir(serverDir, 1);
        factorioExePath = findFactorioExecutableInRoot(serverDir, platform);
      }
    }

    // 3. Auto-detect local Steam / GOG / Registry / standalone installation (Windows) or download free headless (Linux)
    if (!factorioExePath) {
      const localDetected = await findLocalFactorioInstallAsync(serverDir, platform, {
        searchDirs: options.searchDirs,
        steamVdfPaths: options.steamVdfPaths,
        regQuery: options.regQuery,
        skipRegistry: options.skipRegistry,
        skipDefaultWindowsScan: options.skipDefaultWindowsScan,
      });
      if (localDetected) {
        onLog(
          `[Factorio] Auto-detected local Factorio installation at ${localDetected.exePath}. Using isolated instance config & saves in ${serverDir}.`
        );
        factorioExePath = localDetected.exePath;
      }
    }

    if (!factorioExePath && platform === 'linux') {
      onStatus?.('installing');
      const archivePath = path.join(serverDir, 'factorio-headless.tar.xz');
      onLog('[Factorio] Downloading official free Factorio Linux Headless server from factorio.com...');
      await this.streamDownloadToFile(FACTORIO_LINUX_HEADLESS_URL, archivePath, onLog, 'Factorio Headless');
      onLog('[Factorio] Extracting Factorio Linux Headless archive...');
      await this.extractArchive(archivePath, serverDir);
      fs.rmSync(archivePath, { force: true });
      flattenSingleRootSubdir(serverDir, 1);
      factorioExePath = findFactorioExecutableInRoot(serverDir, 'linux');
    }

    if (!factorioExePath && platform === 'win32') {
      const cfUser = String(instance.config.FACTORIO_USERNAME ?? '').trim();
      const cfToken = String(instance.config.FACTORIO_TOKEN ?? '').trim();

      if (cfUser && cfToken) {
        onStatus?.('installing');
        const archivePath = path.join(serverDir, 'factorio-win64.zip');
        const editionLabel = edition === 'expansion' ? 'Space Age' : 'Base Game';
        onLog(
          `[Factorio] Downloading official Factorio Windows 64-bit ZIP (${editionLabel}) using Factorio.com credentials...`
        );
        await this.streamDownloadToFile(
          buildFactorioWin64DownloadUrl(cfUser, cfToken, edition),
          archivePath,
          onLog,
          `Factorio Windows ZIP (${editionLabel})`
        );
        onLog('[Factorio] Extracting Factorio Windows ZIP...');
        await this.extractArchive(archivePath, serverDir);
        fs.rmSync(archivePath, { force: true });
        flattenSingleRootSubdir(serverDir, 1);
        factorioExePath = findFactorioExecutableInRoot(serverDir, 'win32');
      } else {
        let wslStatus = await getWslStatus();

        // If running elevated as Administrator on Windows, autonomously enable WSL2 silently (no UAC popup)
        if (
          wslStatus.state === 'needs_enable' &&
          options.wslAvailableOverride === undefined &&
          !options.wslStatusOverride &&
          detectProcessElevation({ platform })
        ) {
          onStatus?.('installing');
          onLog('[Factorio] Enabling Windows Linux runtime (WSL2) silently...');
          const installRes = await enableWindowsWslRuntime({
            platform,
            isAdmin: true,
            tmpDir: path.join(this.toolsDir, 'tmp'),
            execWsl: options.execWsl,
            wslConfigPath: options.wslConfigPath,
          });
          if (installRes.needsReboot) {
            throw new Error(installRes.message);
          }
          if (installRes.ok) {
            cachedWslStatus = null;
            wslStatus = await getWslStatus();
          }
        }

        if (wslStatus.state === 'ready' || wslStatus.state === 'engine_ready_no_distro') {
          onStatus?.('installing');
          wslDistro = await resolveReadyWslDistro();
          const wslTarPrefix = wslDistro ? ['-d', wslDistro, '-e'] : ['-e'];
          const archivePath = path.join(serverDir, 'factorio-headless.tar.xz');
          onLog('[Factorio] Auto-downloading free official Factorio dedicated server from factorio.com (via WSL2)...');
          await this.streamDownloadToFile(FACTORIO_LINUX_HEADLESS_URL, archivePath, onLog, 'Factorio Server (WSL2)');
          onLog('[Factorio] Extracting Factorio server archive...');
          try {
            await this.extractArchive(archivePath, serverDir);
          } catch {
            await new Promise<void>((resolve, reject) => {
              const proc = spawn(
                'wsl.exe',
                [...wslTarPrefix, 'tar', '-xJf', toWslPath(archivePath), '-C', toWslPath(serverDir)],
                { windowsHide: true }
              );
              proc.on('error', reject);
              proc.on('close', (code) =>
                code === 0 ? resolve() : reject(new Error(`WSL tar extraction exited with code ${code}`))
              );
            });
          }
          fs.rmSync(archivePath, { force: true });
          flattenSingleRootSubdir(serverDir, 1);
          factorioExePath = findFactorioExecutableInRoot(serverDir, 'linux');
          if (factorioExePath) {
            runViaWsl = true;
          }
        }
      }
    }

    if (!factorioExePath) {
      throw new Error(
        platform === 'win32'
          ? "Factorio server binary was not found. Factorio's developers only publish the free no-login dedicated server for Linux, so on Windows you can: (1) Click 'Enable & Auto-Download Factorio' on the server page to enable Windows' built-in Linux runtime (WSL2) once, (2) Install Factorio via Steam or GOG on this PC (auto-detected automatically), or (3) Enter a local Factorio folder/ZIP path in FACTORIO_SOURCE or your Factorio.com Username + Auth Token."
          : `Factorio server binary was not found in ${serverDir} after installation.`
      );
    }

    if (!runViaWsl && platform !== 'win32') {
      try {
        fs.chmodSync(factorioExePath, 0o755);
      } catch {
        // ignore chmod errors
      }
    }

    // Sync Base Game vs Space Age mod list when running the official Linux headless archive
    // (skip if the host explicitly customized Space Age DLC toggles in the Mods & DLC tab)
    if ((runViaWsl || platform === 'linux') && instance.config.FACTORIO_MODS_CUSTOM !== true) {
      syncFactorioHeadlessModList(serverDir, edition);
    }

    // Write isolated config.ini & server-settings.json inside serverDir
    const { configIniPath, serverSettingsPath, saveFilePath } = writeFactorioConfigFiles(serverDir, instance, {
      useWslPaths: runViaWsl,
    });

    const configArg = runViaWsl ? toWslPath(configIniPath) : configIniPath;
    const settingsArg = runViaWsl ? toWslPath(serverSettingsPath) : serverSettingsPath;
    const saveArg = runViaWsl ? toWslPath(saveFilePath) : saveFilePath;
    const wslExecPrefix = wslDistro ? ['-d', wslDistro, '-e'] : ['-e'];

    // Create an initial save map if saves/ is empty so `--start-server-load-latest` succeeds on first boot
    if (!hasExistingFactorioSave(serverDir) && !options.skipCreateSaveExec) {
      onStatus?.('installing');
      onLog(`[Factorio] No world save found yet — creating initial map (${path.basename(saveFilePath)})...`);
      const createCmd = runViaWsl ? 'wsl.exe' : factorioExePath;
      const createArgs = runViaWsl
        ? [...wslExecPrefix, toWslPath(factorioExePath), '--config', configArg, '--create', saveArg]
        : ['--config', configArg, '--create', saveArg];

      await new Promise<void>((resolve, reject) => {
        const proc = spawn(createCmd, createArgs, {
          cwd: serverDir,
          windowsHide: true,
        });
        proc.stdout?.on('data', (d: Buffer) => {
          for (const line of d.toString('utf8').split(/\r?\n/)) {
            if (line.trim()) onLog(`[Factorio] ${line.trim()}`);
          }
        });
        proc.stderr?.on('data', (d: Buffer) => {
          for (const line of d.toString('utf8').split(/\r?\n/)) {
            if (line.trim()) onLog(`[Factorio] ${line.trim()}`);
          }
        });
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Factorio initial map creation failed with exit code ${code}`));
        });
      });
    }

    const portGame = instance.ports.game ?? 34197;
    const portRcon = instance.ports.rcon ?? 27015;
    const rconPass = String(instance.config.RCON_PASSWORD ?? '').trim();
    const internalGamePort = runViaWsl ? await pickInternalUdpPort(portGame) : portGame;

    const rawPinnedSave = String(instance.config.ACTIVE_SAVE ?? '').trim();
    const pinnedSaveName = rawPinnedSave ? path.basename(rawPinnedSave) : '';
    const pinnedSavePath = pinnedSaveName ? path.join(serverDir, 'saves', pinnedSaveName) : '';
    const hasPinnedSave = Boolean(pinnedSavePath && fs.existsSync(pinnedSavePath));

    const startSaveArgs = hasPinnedSave
      ? ['--start-server', runViaWsl ? toWslPath(pinnedSavePath) : pinnedSavePath]
      : ['--start-server-load-latest'];

    const serverArgs = [
      '--config',
      configArg,
      ...startSaveArgs,
      '--server-settings',
      settingsArg,
      '--port',
      String(internalGamePort),
      '--rcon-bind',
      `127.0.0.1:${portRcon}`,
    ];
    if (rconPass) {
      serverArgs.push('--rcon-password', rconPass);
    }

    onStatus?.('starting');
    if (runViaWsl) {
      return {
        exe: 'wsl.exe',
        args: [...wslExecPrefix, toWslPath(factorioExePath), ...serverArgs],
        wslUdpBridge: {
          publicPort: portGame,
          internalPort: internalGamePort,
          distro: wslDistro,
          lanBroadcastPort: 34196,
        },
      };
    }
    return {
      exe: factorioExePath,
      args: serverArgs,
    };
  }

  async start(
    instance: ServerInstance,
    template: GameTemplate,
    instanceDir: string,
    onLog: (line: string) => void,
    onExit: (code: number | null) => void,
    onStatus?: (status: 'installing' | 'starting') => void
  ): Promise<RuntimeStartResult> {
    const nativeSpec = template.runtimes.native;
    if (!nativeSpec) {
      throw new Error(`Game template "${template.name}" does not define a Native runtime.`);
    }

    const serverDir = instance.externalDir ? path.resolve(instance.externalDir) : path.join(instanceDir, 'server');
    fs.mkdirSync(serverDir, { recursive: true });

    let customLaunch: NativeLaunchPlan | null = null;
    const isWin = process.platform === 'win32';
    let windroseDeferredFirstBoot = false;

    if (instance.launchScript) {
      const script = instance.launchScript.trim();
      const scriptPath = path.isAbsolute(script) ? script : path.join(serverDir, script);
      const lower = script.toLowerCase();
      if (lower.endsWith('.bat') || lower.endsWith('.cmd')) {
        // When relative, run inside cwd=serverDir via `cmd.exe /d /c <script>` to avoid
        // Windows cmd.exe quote-stripping bugs on folder paths containing spaces.
        const cmdTarget = path.isAbsolute(script) ? scriptPath : script;
        customLaunch = { exe: 'cmd.exe', args: ['/d', '/c', cmdTarget] };
      } else if (lower.endsWith('.ps1')) {
        customLaunch = {
          exe: 'powershell.exe',
          args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        };
      } else if (lower.endsWith('.sh')) {
        customLaunch = { exe: 'bash', args: [scriptPath] };
      } else if (lower.endsWith('.jar')) {
        const minMem = Math.min(2048, instance.memoryLimitMb);
        customLaunch = {
          exe: 'java',
          args: [`-Xms${minMem}M`, `-Xmx${instance.memoryLimitMb}M`, '-jar', scriptPath, 'nogui'],
        };
      } else if (fs.existsSync(scriptPath)) {
        customLaunch = { exe: scriptPath, args: [] };
      }
    } else if (!instance.externalDir) {
      if (template.id === 'minecraft-curseforge') {
        customLaunch = await this.prepareCurseForgeServerPack(instance, serverDir, onLog, onStatus);
      } else if (template.id === 'minecraft-modrinth') {
        customLaunch = await this.prepareModrinthModpack(instance, serverDir, onLog, onStatus);
      } else if (template.id === 'minecraft-custom') {
        customLaunch = await this.prepareCustomModpack(instance, serverDir, onLog, onStatus);
      } else if (nativeSpec.installer === 'java') {
        customLaunch = await this.prepareJavaMinecraftServer(instance, serverDir, onLog, onStatus);
      } else if (template.id === 'rimworld-together') {
        onStatus?.('installing');
        const installed = await installRimWorldTogetherNative(instance, serverDir, {
          fetchImpl: this.fetchImpl,
          onLog,
        });
        syncRimWorldTogetherConfigs(serverDir, instance);
        onLog('[RimWorld Together] Synced Configs/ServerConfig.json & Configs/PasswordConfig.json.');
        customLaunch = { exe: installed.exePath, args: [] };
        onStatus?.('starting');
      } else if (template.id === 'vintage-story') {
        onStatus?.('installing');
        const installed = await installVintageStoryNative(instance, serverDir, {
          fetchImpl: this.fetchImpl,
          onLog,
        });
        syncVintageStoryServerConfig(serverDir, instance, { isDocker: false });
        onLog('[Vintage Story] Synced serverconfig.json.');
        customLaunch = { exe: installed.exePath, args: installed.args };
        onStatus?.('starting');
      } else if (template.id === 'terraria') {
        onStatus?.('installing');
        const installed = await installTerrariaVanillaNative(instance, serverDir, {
          fetchImpl: this.fetchImpl,
          onLog,
        });
        customLaunch = { exe: installed.exe, args: installed.args };
        onStatus?.('starting');
      } else if (template.id === 'factorio' || nativeSpec.installer === 'download') {
        customLaunch = await this.prepareFactorioServer(instance, serverDir, onLog, onStatus);
      } else if (nativeSpec.installer === 'steamcmd' && nativeSpec.steamAppId) {
        if (
          !isWin &&
          (!nativeSpec.executableLinux ||
            template.id === 'ark-survival-ascended' ||
            template.id === 'v-rising' ||
            template.id === 'windrose')
        ) {
          throw new Error(
            template.id === 'windrose'
              ? 'Windrose dedicated server currently ships a Windows-only binary and requires a Windows 11 host.'
              : template.runtimes.docker
                ? `${template.name} dedicated server is Windows-only natively. Switch this instance's Runtime to Docker to run it on ${process.platform}.`
                : `${template.name} dedicated server currently ships a Windows-only binary and requires a Windows host.`
          );
        }

        onStatus?.('installing');
        const steamBeta =
          template.id === 'satisfactory'
            ? resolveSatisfactoryBranch(instance) === 'experimental'
              ? 'experimental'
              : undefined
            : nativeSpec.steamBeta;
        await this.ensureSteamCmdInstalled(nativeSpec.steamAppId, serverDir, steamBeta, onLog);

        if (nativeSpec.steamWorkshopAppId && instance.config.WORKSHOP_MOD_IDS) {
          const steamcmdBin = await ensureSteamCmd(this.toolsDir, onLog, { fetchImpl: this.fetchImpl });
          await downloadSteamWorkshopMods({
            steamcmdBin,
            workshopAppId: nativeSpec.steamWorkshopAppId,
            rawModIds: instance.config.WORKSHOP_MOD_IDS,
            installDir: serverDir,
            targetSubdir: nativeSpec.workshopModSubdir,
            onLog,
          });
        }

        if (template.id === 'satisfactory') {
          customLaunch = buildSatisfactoryNativeLaunchPlan(serverDir, instance);
        } else if (template.id === 'palworld') {
          writePalworldSettingsIni(serverDir, instance);
          onLog('[Palworld] Synced PalWorldSettings.ini (Admin Password, RCON & REST API enabled).');
          customLaunch = buildPalworldNativeLaunchPlan(serverDir, instance);
        } else if (template.id === 'ark-survival-ascended') {
          customLaunch = buildArkAsaNativeLaunchPlan(serverDir, instance, { dataDir: this.dataDir });
        } else if (template.id === 'rust') {
          writeRustServerCfg(serverDir, instance);
          onLog('[Rust] Synced server.cfg (Source RCON enabled on loopback 127.0.0.1).');
          customLaunch = buildRustNativeLaunchPlan(serverDir, instance);
        } else if (template.id === 'windrose') {
          const wrSync = writeWindroseServerDescription(serverDir, instance);
          if (wrSync.action === 'synced') {
            onLog('[Windrose] Synced R5/ServerDescription.json (ServerDescription_Persistent).');
          } else if (wrSync.action === 'healed') {
            windroseDeferredFirstBoot = true;
            onLog(
              '[Windrose] Removed broken legacy ServerDescription.json so Windrose can regenerate a valid config on boot.'
            );
          } else {
            windroseDeferredFirstBoot = true;
            onLog(
              '[Windrose] First boot detected — Windrose will generate R5/ServerDescription.json and your Invite Code automatically.'
            );
          }
          customLaunch = buildWindroseNativeLaunchPlan(serverDir, instance);
        } else if (template.id === 'valheim') {
          customLaunch = buildValheimNativeLaunchPlan(serverDir, instance);
        } else if (template.id === 'v-rising') {
          writeVRisingSettingsJson(serverDir, instance);
          onLog('[V Rising] Synced ServerHostSettings.json & ServerGameSettings.json (RCON enabled).');
          customLaunch = buildVRisingNativeLaunchPlan(serverDir, instance);
        } else if (template.id === 'project-zomboid') {
          writeProjectZomboidServerIni(serverDir, instance);
          onLog('[Project Zomboid] Synced server INI (ports, RCON & optional Workshop settings).');
          customLaunch = buildProjectZomboidNativeLaunchPlan(serverDir, instance);
        } else {
          const wavePlan =
            prepareWave1NativeLaunch(template.id, serverDir, instance, onLog) ??
            prepareWave2NativeLaunch(template.id, serverDir, instance, onLog);
          if (wavePlan) {
            customLaunch = wavePlan;
          }
        }

        onStatus?.('starting');
      }
    }

    const vars = buildTemplateVariables({
      config: instance.config,
      ports: instance.ports,
      memoryLimitMb: instance.memoryLimitMb,
    });

    const rawExe = isWin ? nativeSpec.executableWindows : (nativeSpec.executableLinux ?? nativeSpec.executableWindows);
    const localRootExe = path.join(serverDir, rawExe);
    const defaultExePath = path.isAbsolute(rawExe)
      ? rawExe
      : !rawExe.includes('/') && !rawExe.includes('\\')
        ? fs.existsSync(localRootExe)
          ? localRootExe
          : rawExe
        : localRootExe;

    const renderedArgs = renderTemplateString(nativeSpec.argsTemplate, vars);
    const exePath = customLaunch?.exe ?? defaultExePath;
    const args = customLaunch?.args ?? splitArgs(renderedArgs);

    const env: NodeJS.ProcessEnv = { ...process.env, ...(customLaunch?.extraEnv ?? {}) };
    for (const [k, v] of Object.entries(nativeSpec.envTemplate)) {
      env[k] = renderTemplateString(v, vars);
    }

    const cwd = nativeSpec.workingSubdir ? path.join(serverDir, nativeSpec.workingSubdir) : serverDir;
    fs.mkdirSync(cwd, { recursive: true });

    if (this.beforeSpawnHook) {
      let firewallTargetExe: string | null = null;
      const baseName = path.basename(exePath);
      const isJavaBinary = /^java(?:\.exe)?$/i.test(baseName);
      const isMinecraftGame =
        instance.gameId === 'minecraft' ||
        instance.gameId === 'minecraft-curseforge' ||
        instance.gameId === 'minecraft-modrinth' ||
        instance.gameId === 'minecraft-custom';

      if (customLaunch?.wslUdpBridge) {
        firewallTargetExe = process.execPath;
      } else if (path.isAbsolute(exePath) && isJavaBinary && fs.existsSync(exePath)) {
        // Explicit absolute JVM binary (e.g. Project Zomboid's bundled `jre64/bin/java.exe`
        // or a portable Minecraft JRE) — never let a global `JAVA_HOME` hijack the firewall rule.
        firewallTargetExe = path.resolve(exePath);
      } else if (/^(?:cmd|powershell|pwsh|bash|sh|wsl|java)(?:\.exe)?$/i.test(baseName)) {
        const scopedJavaHome = customLaunch?.extraEnv?.JAVA_HOME ?? (isMinecraftGame ? env.JAVA_HOME : undefined);
        const javaHomeBin = scopedJavaHome ? path.join(scopedJavaHome, 'bin', isWin ? 'java.exe' : 'java') : null;
        if (javaHomeBin && fs.existsSync(javaHomeBin)) {
          firewallTargetExe = path.resolve(javaHomeBin);
        } else {
          firewallTargetExe = resolveInstanceExecutablePath(serverDir, this.toolsDir, instance, template);
        }
      } else if (path.isAbsolute(exePath)) {
        firewallTargetExe = exePath;
      } else {
        const candidate = path.join(cwd, exePath);
        firewallTargetExe = fs.existsSync(candidate)
          ? path.resolve(candidate)
          : resolveInstanceExecutablePath(serverDir, this.toolsDir, instance, template);
      }

      try {
        await this.beforeSpawnHook(instance, template, firewallTargetExe, onLog);
      } catch (err) {
        onLog(`[Firewall] Pre-launch preparation skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    let udpBridge: WslUdpBridge | undefined;
    if (customLaunch?.wslUdpBridge) {
      const bridgeSpec = customLaunch.wslUdpBridge;
      const { targetHost, mode } = await resolveWslUdpTargetHost(bridgeSpec.distro);
      udpBridge = new WslUdpBridge({
        publicPort: bridgeSpec.publicPort,
        internalPort: bridgeSpec.internalPort,
        targetHost,
        mode,
        lanBroadcastPort: bridgeSpec.lanBroadcastPort,
        onLog,
      });
      await udpBridge.start();
    }

    onLog(`[Native] Spawning: ${exePath} ${args.join(' ')}`);
    const child = spawn(exePath, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let lanRelayStarted = false;
    const handleLine = (line: string) => {
      onLog(line);
      if (udpBridge && !lanRelayStarted && /Opening socket for broadcast/i.test(line)) {
        lanRelayStarted = true;
        void udpBridge.startLanBroadcastRelay();
      }
    };

    const pipeLines = (stream: NodeJS.ReadableStream | null) => {
      if (!stream) return;
      let leftover = '';
      stream.on('data', (chunk: Buffer) => {
        const combined = leftover + chunk.toString('utf8');
        const lines = combined.split(/\r?\n/);
        leftover = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) handleLine(line);
        }
      });
      stream.on('end', () => {
        if (leftover.trim()) {
          handleLine(leftover.trim());
          leftover = '';
        }
      });
    };

    pipeLines(child.stdout);
    pipeLines(child.stderr);

    // Wait for either successful OS process spawn or immediate spawn error (e.g., ENOENT)
    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          child.off('error', onSpawnError);
          resolve();
        };
        const onSpawnError = (err: Error) => {
          child.off('spawn', onSpawn);
          onLog(`[Native] Process error: ${err.message}`);
          reject(new Error(`Failed to spawn native server binary (${exePath}): ${err.message}`));
        };
        child.once('spawn', onSpawn);
        child.once('error', onSpawnError);
      });

      if (!child.pid) {
        throw new Error(`Failed to spawn native server binary: ${exePath}`);
      }
    } catch (err) {
      udpBridge?.close();
      throw err;
    }

    let windroseWatcher: NodeJS.Timeout | undefined;
    if (template.id === 'windrose' && windroseDeferredFirstBoot) {
      let checks = 0;
      const maxChecks = 25;
      windroseWatcher = setInterval(() => {
        checks += 1;
        const snap = readWindroseServerDescription(serverDir);
        if (snap) {
          if (windroseWatcher) {
            clearInterval(windroseWatcher);
            windroseWatcher = undefined;
          }
          const managedEntry = this.processes.get(instance.id);
          if (managedEntry) managedEntry.windroseWatcher = undefined;

          const wantDirect =
            String(instance.config.CONNECTION_MODE ?? 'invite')
              .trim()
              .toLowerCase() === 'direct';
          const wantPassword = Boolean(String(instance.config.SERVER_PASSWORD ?? '').trim());
          const wantCustomCode = String(instance.config.INVITE_CODE ?? '').trim();
          const wantName = String(instance.config.SERVER_NAME ?? instance.name).trim();

          if (!wantDirect && snap.inviteCode && !wantCustomCode) {
            onLog(`[Windrose] Detected Invite Code: ${snap.inviteCode}`);
          }

          const needsSync =
            wantDirect ||
            wantPassword ||
            Boolean(wantCustomCode && wantCustomCode !== snap.inviteCode) ||
            Boolean(wantName);

          if (needsSync) {
            try {
              const res = writeWindroseServerDescription(serverDir, instance);
              if (res.action === 'synced') {
                onLog('[Windrose] Synced first-boot settings into R5/ServerDescription.json.');
                const needsReload =
                  (wantDirect && snap.useDirectConnection !== true) ||
                  wantPassword ||
                  Boolean(wantCustomCode && wantCustomCode !== snap.inviteCode);
                if (needsReload && this.windroseFirstBootSyncHook) {
                  void this.windroseFirstBootSyncHook(instance.id, true).catch(() => {});
                }
              }
            } catch {
              // Non-fatal: next restart will pick up settings
            }
          }
          return;
        }
        if (checks >= maxChecks && windroseWatcher) {
          clearInterval(windroseWatcher);
          windroseWatcher = undefined;
          const managedEntry = this.processes.get(instance.id);
          if (managedEntry) managedEntry.windroseWatcher = undefined;
        }
      }, 2000);
      windroseWatcher.unref?.();
    }

    this.processes.set(instance.id, { child, startedAt: Date.now(), udpBridge, windroseWatcher });

    child.on('error', (err) => {
      onLog(`[Native] Process error: ${err.message}`);
    });

    child.on('exit', (code) => {
      const managedEntry = this.processes.get(instance.id);
      if (managedEntry?.windroseWatcher) {
        clearInterval(managedEntry.windroseWatcher);
      }
      udpBridge?.close();
      this.processes.delete(instance.id);
      onLog(`[Native] Process exited with code ${code ?? 'unknown'}.`);
      onExit(code);
    });

    return { externalId: String(child.pid) };
  }

  async stop(instance: ServerInstance, template: GameTemplate, onLog: (line: string) => void): Promise<void> {
    const managed = this.processes.get(instance.id);
    if (!managed) return;
    if (managed.windroseWatcher) {
      clearInterval(managed.windroseWatcher);
      managed.windroseWatcher = undefined;
    }

    onLog(`[Native] Saving world & initiating graceful shutdown for ${instance.name}...`);
    await this.queryService.performGracefulSave(instance, template);

    // If the template uses stdin stop commands, write it
    if (template.lifecycle.saveMethod === 'stdin' && template.lifecycle.stopCommand && managed.child.stdin?.writable) {
      managed.child.stdin.write(`${template.lifecycle.stopCommand}\n`);
    }

    const pgid = managed.child.pid;
    const isPosixGroupAlive = (): boolean => {
      if (process.platform === 'win32' || !pgid || pgid <= 0) return false;
      try {
        process.kill(-pgid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const signalTree = (sig: NodeJS.Signals) => {
      if (process.platform !== 'win32' && pgid && pgid > 0) {
        try {
          process.kill(-pgid, sig);
          return;
        } catch {
          // Fallback to direct child kill below
        }
      }
      try {
        managed.child.kill(sig);
      } catch {
        // Already exited
      }
    };

    const waitMs = Math.min(template.lifecycle.gracefulStopTimeoutSeconds * 1000, 15000);
    const exitedCleanly = await new Promise<boolean>((resolve) => {
      let settled = false;
      let pollTimer: NodeJS.Timeout | undefined;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (pollTimer) clearInterval(pollTimer);
        resolve(ok);
      };
      const timeoutTimer = setTimeout(() => done(false), waitMs);

      const checkDone = () => {
        if (managed.child.exitCode === null) return;
        if (!isPosixGroupAlive()) {
          done(true);
        }
      };

      if (process.platform !== 'win32') {
        signalTree('SIGTERM');
        pollTimer = setInterval(checkDone, 150);
      }

      if (managed.child.exitCode !== null) {
        checkDone();
      } else {
        managed.child.once('exit', () => {
          setImmediate(checkDone);
        });
      }
    });

    if (!exitedCleanly && managed.child.pid) {
      onLog(`[Native] Graceful shutdown timed out; terminating process tree (PID ${managed.child.pid})...`);
      if (process.platform === 'win32') {
        await new Promise<void>((resolve) => {
          execFile('taskkill', ['/PID', String(managed.child.pid), '/T', '/F'], () => resolve());
        });
      } else {
        signalTree('SIGKILL');
      }
    }

    managed.udpBridge?.close();
    this.processes.delete(instance.id);
  }

  async sendCommand(instance: ServerInstance, template: GameTemplate, command: string): Promise<string | null> {
    // Prefer RCON when configured
    const rconReply = await this.queryService.sendRcon(instance, template, command);
    if (rconReply !== null) return rconReply;

    // Fallback to stdin
    const managed = this.processes.get(instance.id);
    if (managed?.child.stdin?.writable) {
      const sanitized = command.replace(/[\r\n\x00-\x1f\x7f]/g, '').trim();
      if (!sanitized) return null;
      managed.child.stdin.write(`${sanitized}\n`);
      return 'Command written to server stdin.';
    }
    return null;
  }

  async updateRimWorldTogetherNative(
    instance: ServerInstance,
    serverDir: string,
    targetTag: string | undefined,
    onLog: (line: string) => void
  ): Promise<{ installedTag: string }> {
    const res = await installRimWorldTogetherNative(instance, serverDir, {
      forceUpdate: true,
      overrideTag: targetTag,
      fetchImpl: this.fetchImpl,
      onLog,
    });
    return { installedTag: res.installedTag };
  }

  async getStats(instance: ServerInstance, template: GameTemplate): Promise<InstanceRuntimeStats | null> {
    const managed = this.processes.get(instance.id);
    if (!managed) return null;

    const uptimeSeconds = Math.max(0, Math.floor((Date.now() - managed.startedAt) / 1000));
    const [query, procUsage] = await Promise.all([
      this.queryService.queryPlayers(instance, template),
      getProcessTreeUsage(managed.child.pid),
    ]);

    return {
      cpuPercent: procUsage.cpuPercent,
      memoryMb: procUsage.memoryMb,
      playerCount: query.playerCount,
      maxPlayers: query.maxPlayers,
      players: query.players,
      uptimeSeconds,
      ...(query.satisfactory ? { satisfactory: query.satisfactory } : {}),
    };
  }

  async isRunning(instance: ServerInstance): Promise<boolean> {
    const managed = this.processes.get(instance.id);
    return Boolean(managed && managed.child.exitCode === null);
  }

  async remove(instance: ServerInstance): Promise<void> {
    const managed = this.processes.get(instance.id);
    if (managed) {
      if (managed.windroseWatcher) {
        clearInterval(managed.windroseWatcher);
        managed.windroseWatcher = undefined;
      }
      managed.udpBridge?.close();
      if (managed.child.exitCode === null) {
        if (process.platform === 'win32' && managed.child.pid) {
          await new Promise<void>((resolve) => {
            execFile('taskkill', ['/PID', String(managed.child.pid), '/T', '/F'], () => resolve());
          });
        } else {
          managed.child.kill('SIGKILL');
        }
      }
      this.processes.delete(instance.id);
    }
  }
}
