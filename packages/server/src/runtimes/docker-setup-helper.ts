import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Docker from 'dockerode';
import type { DockerReadinessStatus, DockerSetupActionResult } from '@serverforge/shared';
import type { RuntimeMode } from '../config.js';
import { cleanWslOutput, probeWslStatus, type WslExecFn, type WslExecResult } from './factorio-helper.js';

export const DOCKER_DESKTOP_WINDOWS_INSTALLER_URL =
  'https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe';
export const DOCKER_DESKTOP_DOCS_URL = 'https://docs.docker.com/desktop/setup/install/windows-install/';

const WINDOWS_WINGET_DOCKER_CMD =
  'winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements';
const LINUX_INSTALL_DOCKER_CMD =
  'curl -fsSL https://get.docker.com | sudo sh && sudo systemctl enable --now docker && sudo usermod -aG docker $USER';
const LINUX_START_DOCKER_CMD = 'sudo systemctl enable --now docker && sudo usermod -aG docker $USER';

export interface DockerPingResult {
  ok: boolean;
  version?: string | null;
}

export interface DockerSetupOptions {
  platform?: NodeJS.Platform;
  runtimeMode?: RuntimeMode;
  isAdmin?: boolean;
  rebootPending?: boolean;
  toolsDir?: string;
  tmpDir?: string;
  wslConfigPath?: string;
  pingDocker?: () => Promise<DockerPingResult>;
  execCmd?: WslExecFn;
  execWsl?: WslExecFn;
  existsSync?: (targetPath: string) => boolean;
  spawnDetached?: (command: string, args: string[]) => void;
  downloadFile?: (url: string, destPath: string) => Promise<void>;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
  onLog?: (line: string) => void;
}

function defaultExecCmd(command: string, args: string[], timeoutMs = 10_000): Promise<WslExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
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

function defaultSpawnDetached(command: string, args: string[]): void {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

export async function defaultPingDocker(platform: NodeJS.Platform): Promise<DockerPingResult> {
  try {
    const docker = new Docker(
      platform === 'win32' ? { socketPath: '//./pipe/docker_engine' } : { socketPath: '/var/run/docker.sock' }
    );
    const info = (await Promise.race([
      docker.version(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500)),
    ])) as { Version?: string } | undefined;
    return {
      ok: true,
      version: typeof info?.Version === 'string' && info.Version.trim() ? info.Version.trim() : null,
    };
  } catch {
    return { ok: false, version: null };
  }
}

async function defaultDownloadFile(url: string, destPath: string, onLog?: (line: string) => void): Promise<void> {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const partPath = `${destPath}.part`;
  fs.rmSync(partPath, { force: true });

  onLog?.(`[Docker] Downloading Docker Desktop installer from ${url}...`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }

  const totalBytes = Number(res.headers.get('content-length') ?? 0) || 0;
  let downloaded = 0;
  let lastLoggedPct = -10;

  const reader = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>);
  reader.on('data', (chunk: Buffer) => {
    downloaded += chunk.length;
    if (totalBytes > 0) {
      const pct = Math.floor((downloaded / totalBytes) * 100);
      if (pct >= lastLoggedPct + 20) {
        lastLoggedPct = pct;
        onLog?.(
          `[Docker] Download progress: ${pct}% (${(downloaded / (1024 * 1024)).toFixed(0)} MB / ${(totalBytes / (1024 * 1024)).toFixed(0)} MB)`
        );
      }
    }
  });

  try {
    await pipeline(reader, fs.createWriteStream(partPath));
    const stat = fs.statSync(partPath);
    if (stat.size <= 0) {
      throw new Error('Downloaded installer file was empty.');
    }
    fs.renameSync(partPath, destPath);
  } catch (err) {
    fs.rmSync(partPath, { force: true });
    throw err;
  }
}

export function findWindowsDockerDesktopExe(
  options: { existsSync?: (targetPath: string) => boolean; env?: NodeJS.ProcessEnv } = {}
): string | null {
  const exists = options.existsSync ?? fs.existsSync;
  const env = options.env ?? process.env;
  const rawCandidates = [
    'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe',
    env.ProgramFiles ? path.win32.join(env.ProgramFiles, 'Docker', 'Docker', 'Docker Desktop.exe') : '',
    env['ProgramFiles(x86)'] ? path.win32.join(env['ProgramFiles(x86)'], 'Docker', 'Docker', 'Docker Desktop.exe') : '',
    env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Docker', 'Docker Desktop.exe') : '',
  ].filter(Boolean);

  const seen = new Set<string>();
  for (const candidate of rawCandidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (exists(candidate)) {
        return candidate;
      }
    } catch {
      // ignore stat/exists errors
    }
  }
  return null;
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function hasWslMirroredNetworkingConfig(wslConfigPath?: string): boolean {
  const targetPath = wslConfigPath ?? path.join(os.homedir(), '.wslconfig');
  try {
    if (!fs.existsSync(targetPath)) return false;
    const raw = fs.readFileSync(targetPath, 'utf8');
    return /^\s*networkingMode\s*=\s*mirrored\b/im.test(raw);
  } catch {
    return false;
  }
}

export function disableWslMirroredNetworkingConfig(wslConfigPath?: string): {
  path: string;
  updated: boolean;
} {
  const targetPath = wslConfigPath ?? path.join(os.homedir(), '.wslconfig');
  let existing = '';
  try {
    if (!fs.existsSync(targetPath)) {
      return { path: targetPath, updated: false };
    }
    existing = fs.readFileSync(targetPath, 'utf8');
  } catch {
    return { path: targetPath, updated: false };
  }

  if (!/^\s*networkingMode\s*=\s*mirrored\b/im.test(existing)) {
    return { path: targetPath, updated: false };
  }

  const nextContent = existing.replace(
    /^([ \t]*)networkingMode[ \t]*=[ \t]*mirrored\b[^\r\n]*/gim,
    '$1# networkingMode=mirrored (disabled by ServerForge for Docker Desktop LAN/WAN port forwarding)'
  );
  if (nextContent === existing) {
    return { path: targetPath, updated: false };
  }

  try {
    fs.writeFileSync(targetPath, nextContent, 'utf8');
    return { path: targetPath, updated: true };
  } catch {
    return { path: targetPath, updated: false };
  }
}

function detectMirroredConflict(options: DockerSetupOptions): boolean {
  if (options.wslConfigPath !== undefined) {
    return hasWslMirroredNetworkingConfig(options.wslConfigPath);
  }
  if (process.platform === 'win32') {
    return hasWslMirroredNetworkingConfig();
  }
  return false;
}

export async function probeDockerReadiness(options: DockerSetupOptions = {}): Promise<DockerReadinessStatus> {
  const platform = options.platform ?? process.platform;
  const runtimeMode: RuntimeMode = options.runtimeMode ?? 'auto';
  const isAdmin = Boolean(options.isAdmin);
  const execCmd = options.execCmd ?? defaultExecCmd;
  const pingDocker = options.pingDocker ?? (() => defaultPingDocker(platform));

  if (runtimeMode === 'mock' || runtimeMode === 'native') {
    return {
      platform,
      runtimeMode,
      state: 'disabled_by_config',
      ready: false,
      installed: false,
      daemonRunning: false,
      dockerVersion: null,
      canAutoInstall: false,
      canAutoStart: false,
      isAdmin,
      summary: `Docker runtime is disabled by configuration (RUNTIME_MODE=${runtimeMode}). Switch RUNTIME_MODE to auto to deploy and boot Docker containers.`,
    };
  }

  const wslMirroredConflict = platform === 'win32' ? detectMirroredConflict(options) : false;

  const ping = await pingDocker();
  if (ping.ok) {
    const desktopExePath =
      platform === 'win32' ? findWindowsDockerDesktopExe({ existsSync: options.existsSync }) : null;
    const summary = wslMirroredConflict
      ? `Docker Engine is running${ping.version ? ` (v${ping.version})` : ''}, but WSL2 networkingMode=mirrored in .wslconfig is blocking Docker Desktop LAN/WAN port forwarding on Windows.`
      : `Docker Engine is running${ping.version ? ` (v${ping.version})` : ''} and ready to launch servers.`;
    return {
      platform,
      runtimeMode,
      state: 'ready',
      ready: true,
      installed: true,
      daemonRunning: true,
      dockerVersion: ping.version ?? null,
      wslState: platform === 'win32' ? 'ready' : 'unsupported',
      wslMirroredConflict,
      desktopExePath,
      canAutoInstall: false,
      canAutoStart: false,
      isAdmin,
      summary,
    };
  }

  if (platform === 'win32') {
    const desktopExePath = findWindowsDockerDesktopExe({ existsSync: options.existsSync });
    let dockerCliInstalled = false;
    if (!desktopExePath) {
      const verRes = await execCmd('docker.exe', ['--version'], 5000);
      dockerCliInstalled = verRes.exitCode === 0;
    }
    const installed = Boolean(desktopExePath) || dockerCliInstalled;
    const wslStatus = await probeWslStatus({
      platform: 'win32',
      execWsl: options.execWsl,
    });
    const effectiveWslState =
      options.rebootPending && wslStatus.state === 'needs_enable' ? ('needs_reboot' as const) : wslStatus.state;

    if (options.rebootPending) {
      return {
        platform,
        runtimeMode,
        state: 'needs_reboot',
        ready: false,
        installed,
        daemonRunning: false,
        dockerVersion: null,
        wslState: effectiveWslState,
        wslMirroredConflict,
        desktopExePath,
        canAutoInstall: false,
        canAutoStart: false,
        isAdmin,
        summary:
          'WSL2 and Docker Desktop setup are waiting for a one-time PC restart — restart this server PC to finish activating Docker.',
        manualCommand: WINDOWS_WINGET_DOCKER_CMD,
        manualDownloadUrl: DOCKER_DESKTOP_WINDOWS_INSTALLER_URL,
      };
    }

    if (installed && wslStatus.state === 'needs_enable') {
      return {
        platform,
        runtimeMode,
        state: 'needs_wsl',
        ready: false,
        installed: true,
        daemonRunning: false,
        dockerVersion: null,
        wslState: wslStatus.state,
        wslMirroredConflict,
        desktopExePath,
        canAutoInstall: true,
        canAutoStart: false,
        isAdmin,
        summary:
          'Docker Desktop is installed, but Windows Subsystem for Linux (WSL2) needs to be enabled before Docker can start.',
        manualCommand: 'wsl --install --no-distribution',
        manualDownloadUrl: DOCKER_DESKTOP_WINDOWS_INSTALLER_URL,
      };
    }

    if (installed) {
      return {
        platform,
        runtimeMode,
        state: 'installed_stopped',
        ready: false,
        installed: true,
        daemonRunning: false,
        dockerVersion: null,
        wslState: wslStatus.state,
        wslMirroredConflict,
        desktopExePath,
        canAutoInstall: false,
        canAutoStart: Boolean(desktopExePath),
        isAdmin,
        summary:
          'Docker Desktop is installed on this PC, but Docker Engine is not running yet. Click "Start Docker Now" (or ServerForge will start it automatically when launching a Docker server).',
      };
    }

    if (wslStatus.state === 'needs_enable') {
      return {
        platform,
        runtimeMode,
        state: 'needs_wsl',
        ready: false,
        installed: false,
        daemonRunning: false,
        dockerVersion: null,
        wslState: wslStatus.state,
        wslMirroredConflict,
        desktopExePath: null,
        canAutoInstall: true,
        canAutoStart: false,
        isAdmin,
        summary:
          'Windows requires WSL2 + Docker Desktop before running isolated Docker containers. Click "Install & Set Up Docker" to install both automatically.',
        manualCommand: WINDOWS_WINGET_DOCKER_CMD,
        manualDownloadUrl: DOCKER_DESKTOP_WINDOWS_INSTALLER_URL,
      };
    }

    return {
      platform,
      runtimeMode,
      state: 'needs_install',
      ready: false,
      installed: false,
      daemonRunning: false,
      dockerVersion: null,
      wslState: wslStatus.state,
      wslMirroredConflict,
      desktopExePath: null,
      canAutoInstall: true,
      canAutoStart: false,
      isAdmin,
      summary:
        'WSL2 is ready, and Docker Desktop is not installed yet. Click "Install & Set Up Docker" to download and install Docker Desktop automatically.',
      manualCommand: WINDOWS_WINGET_DOCKER_CMD,
      manualDownloadUrl: DOCKER_DESKTOP_WINDOWS_INSTALLER_URL,
    };
  }

  if (platform === 'linux') {
    const verRes = await execCmd('docker', ['--version'], 5000);
    const installed = verRes.exitCode === 0;
    if (installed) {
      return {
        platform,
        runtimeMode,
        state: 'installed_stopped',
        ready: false,
        installed: true,
        daemonRunning: false,
        dockerVersion: null,
        wslState: 'unsupported',
        desktopExePath: null,
        canAutoInstall: false,
        canAutoStart: true,
        isAdmin,
        summary:
          'Docker is installed on this Linux host, but the Docker daemon is not running or accessible to this user.',
        manualCommand: LINUX_START_DOCKER_CMD,
      };
    }

    return {
      platform,
      runtimeMode,
      state: 'needs_install',
      ready: false,
      installed: false,
      daemonRunning: false,
      dockerVersion: null,
      wslState: 'unsupported',
      desktopExePath: null,
      canAutoInstall: true,
      canAutoStart: false,
      isAdmin,
      summary:
        'Docker Engine is not installed yet on this Linux host. Install Docker Engine to launch Docker containers.',
      manualCommand: LINUX_INSTALL_DOCKER_CMD,
    };
  }

  return {
    platform,
    runtimeMode,
    state: 'unsupported',
    ready: false,
    installed: false,
    daemonRunning: false,
    dockerVersion: null,
    canAutoInstall: false,
    canAutoStart: false,
    isAdmin,
    summary: `Automatic Docker setup is not supported on platform "${platform}". Install Docker manually to run Docker servers.`,
  };
}

export async function startDockerDaemon(options: DockerSetupOptions = {}): Promise<DockerSetupActionResult> {
  const platform = options.platform ?? process.platform;
  const execCmd = options.execCmd ?? defaultExecCmd;
  const spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
  const pingDocker = options.pingDocker ?? (() => defaultPingDocker(platform));
  const pollIntervalMs = Math.max(5, options.pollIntervalMs ?? 2000);
  const waitTimeoutMs = Math.max(pollIntervalMs, options.waitTimeoutMs ?? (platform === 'win32' ? 90_000 : 20_000));

  const initial = await probeDockerReadiness(options);
  if (initial.ready) {
    return {
      ok: true,
      state: 'ready',
      needsReboot: false,
      method: 'already_ready',
      message: initial.summary,
      status: initial,
    };
  }

  if (initial.state === 'disabled_by_config' || initial.state === 'unsupported') {
    return {
      ok: false,
      state: initial.state,
      needsReboot: false,
      method: 'manual',
      message: initial.summary,
      status: initial,
    };
  }

  if (platform === 'win32') {
    const desktopExe = initial.desktopExePath ?? findWindowsDockerDesktopExe({ existsSync: options.existsSync });
    if (!desktopExe) {
      return {
        ok: false,
        state: initial.state,
        needsReboot: initial.state === 'needs_reboot',
        method: 'manual',
        message:
          'Docker Desktop executable was not found. Click "Install & Set Up Docker" to install Docker Desktop automatically.',
        status: initial,
      };
    }

    if (detectMirroredConflict(options)) {
      const cfg = disableWslMirroredNetworkingConfig(options.wslConfigPath);
      if (cfg.updated) {
        options.onLog?.(
          '[Docker] Switched WSL2 .wslconfig from mirrored to default NAT mode for reliable Docker Desktop LAN/WAN port forwarding.'
        );
      }
    }

    options.onLog?.(`[Docker] Starting Docker Desktop automatically (${desktopExe})...`);
    spawnDetached(desktopExe, []);

    const deadline = Date.now() + waitTimeoutMs;
    while (Date.now() <= deadline) {
      const ping = await pingDocker();
      if (ping.ok) {
        const after = await probeDockerReadiness({ ...options, rebootPending: false });
        return {
          ok: true,
          state: 'ready',
          needsReboot: false,
          method: 'auto_start',
          message: 'Docker Desktop started and Docker Engine is ready.',
          status: after,
        };
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    }

    const after = await probeDockerReadiness(options);
    if (after.ready) {
      return {
        ok: true,
        state: 'ready',
        needsReboot: false,
        method: 'auto_start',
        message: 'Docker Desktop started and Docker Engine is ready.',
        status: after,
      };
    }

    return {
      ok: false,
      state: after.state,
      needsReboot: after.state === 'needs_reboot',
      method: 'auto_start',
      message:
        'Docker Desktop was launched, but Docker Engine did not finish starting in time. Wait a moment for Docker Desktop to finish initializing or check its system tray icon.',
      status: after,
    };
  }

  if (platform === 'linux') {
    const isRoot = typeof process.getuid === 'function' ? process.getuid() === 0 : false;
    options.onLog?.('[Docker] Starting Docker Engine service...');
    const startRes = isRoot
      ? await execCmd('systemctl', ['start', 'docker'], 20_000)
      : await execCmd('sudo', ['-n', 'systemctl', 'start', 'docker'], 20_000);

    if (startRes.exitCode === 0) {
      const deadline = Date.now() + waitTimeoutMs;
      while (Date.now() <= deadline) {
        const ping = await pingDocker();
        if (ping.ok) {
          const after = await probeDockerReadiness({ ...options, rebootPending: false });
          return {
            ok: true,
            state: 'ready',
            needsReboot: false,
            method: 'auto_start',
            message: 'Docker Engine started cleanly.',
            status: after,
          };
        }
        if (Date.now() >= deadline) break;
        await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
      }
    }

    const after = await probeDockerReadiness(options);
    if (after.ready) {
      return {
        ok: true,
        state: 'ready',
        needsReboot: false,
        method: 'auto_start',
        message: 'Docker Engine started cleanly.',
        status: after,
      };
    }

    return {
      ok: false,
      state: after.state,
      needsReboot: false,
      method: 'manual',
      message:
        'Could not start Docker Engine automatically without interactive sudo permissions. Run the command below on the server host:',
      details: LINUX_START_DOCKER_CMD,
      status: after,
    };
  }

  return {
    ok: false,
    state: initial.state,
    needsReboot: false,
    method: 'manual',
    message: initial.summary,
    status: initial,
  };
}

export async function installDockerRuntime(options: DockerSetupOptions = {}): Promise<DockerSetupActionResult> {
  const platform = options.platform ?? process.platform;
  const execCmd = options.execCmd ?? defaultExecCmd;
  const downloadFile =
    options.downloadFile ?? ((url: string, destPath: string) => defaultDownloadFile(url, destPath, options.onLog));
  const initial = await probeDockerReadiness(options);

  if (initial.ready) {
    return {
      ok: true,
      state: 'ready',
      needsReboot: false,
      method: 'already_ready',
      message: initial.summary,
      status: initial,
    };
  }

  if (initial.state === 'installed_stopped') {
    return startDockerDaemon(options);
  }

  if (initial.state === 'disabled_by_config' || initial.state === 'unsupported' || initial.state === 'needs_reboot') {
    return {
      ok: false,
      state: initial.state,
      needsReboot: initial.state === 'needs_reboot',
      method: 'manual',
      message: initial.summary,
      status: initial,
    };
  }

  if (platform === 'win32') {
    if (detectMirroredConflict(options)) {
      const cfg = disableWslMirroredNetworkingConfig(options.wslConfigPath);
      if (cfg.updated) {
        options.onLog?.(
          '[Docker] Disabled conflicting WSL2 networkingMode=mirrored in .wslconfig so Docker Desktop port forwarding works reliably.'
        );
      }
    }

    const toolsDir = options.toolsDir ?? path.join(os.tmpdir(), 'serverforge-tools');
    const tmpDir = options.tmpDir ?? path.join(os.tmpdir(), 'serverforge-tmp');
    const installerPath = path.join(toolsDir, 'docker', 'DockerDesktopInstaller.exe');

    let installerToRun = '';
    if (!initial.installed) {
      const existsFn = options.existsSync ?? fs.existsSync;
      let alreadyCached = false;
      try {
        if (existsFn(installerPath) && (!fs.existsSync(installerPath) || fs.statSync(installerPath).size > 0)) {
          alreadyCached = true;
        }
      } catch {
        alreadyCached = false;
      }

      if (!alreadyCached) {
        try {
          await downloadFile(DOCKER_DESKTOP_WINDOWS_INSTALLER_URL, installerPath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            state: initial.state,
            needsReboot: false,
            method: 'manual',
            message: `Failed to download Docker Desktop installer: ${msg}. You can download it manually or run the winget command below.`,
            details: WINDOWS_WINGET_DOCKER_CMD,
            status: initial,
          };
        }
      }
      installerToRun = installerPath;
    }

    fs.mkdirSync(tmpDir, { recursive: true });
    const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const scriptPath = path.join(tmpDir, `sf-install-docker-${stamp}.ps1`);
    const logPath = path.join(tmpDir, `sf-install-docker-${stamp}.log`);

    const psScript = `
$ErrorActionPreference = 'Continue'
$env:WSL_UTF8 = '1'
$logFile = '${escapePsSingleQuoted(logPath)}'
$installerPath = '${escapePsSingleQuoted(installerToRun)}'

$d1 = & dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart 2>&1 | Out-String
$c1 = $LASTEXITCODE
$d2 = & dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart 2>&1 | Out-String
$c2 = $LASTEXITCODE
$wslOk = ($c1 -eq 0 -or $c1 -eq 3010) -and ($c2 -eq 0 -or $c2 -eq 3010)
$needsReboot = ($c1 -eq 3010 -or $c2 -eq 3010)

$uOut = ''
$uCode = 0
$vOut = ''
if ($wslOk) {
  $uOut = & wsl.exe --update --web-download 2>&1 | Out-String
  $uCode = $LASTEXITCODE
  $vOut = & wsl.exe --set-default-version 2 2>&1 | Out-String
}

$instOut = ''
$instCode = 0
$groupOut = ''
if ($installerPath -ne '') {
  $instOut = & $installerPath install --quiet --accept-license --backend=wsl-2 2>&1 | Out-String
  $instCode = $LASTEXITCODE
  if ($instCode -eq 3010) {
    $needsReboot = $true
  }
  $groupOut = & net localgroup docker-users "$env:USERNAME" /add 2>&1 | Out-String
}

$out = "--- DISM WSL ($c1) ---\`n$d1\`n--- DISM VMP ($c2) ---\`n$d2\`n--- WSL Update ($uCode) ---\`n$uOut\`n$vOut\`n--- Docker Desktop ($instCode) ---\`n$instOut\`n--- docker-users ---\`n$groupOut"
Set-Content -Path $logFile -Value $out -Encoding UTF8

$instSucceeded = ($installerPath -eq '') -or ($instCode -eq 0 -or $instCode -eq 3010)
if (-not $instSucceeded) {
  exit $instCode
}
if (-not $wslOk -and $uCode -ne 0) {
  exit 1
}
if ($needsReboot) {
  exit 3010
}
exit 0
`;

    try {
      fs.writeFileSync(scriptPath, psScript, 'utf8');
      const method: 'direct' | 'uac' = options.isAdmin ? 'direct' : 'uac';
      options.onLog?.(
        options.isAdmin
          ? '[Docker] Configuring WSL2 and installing Docker Desktop silently...'
          : '[Docker] Requesting Administrator approval (UAC) to configure WSL2 & Docker Desktop...'
      );

      let res: WslExecResult;
      if (options.isAdmin) {
        res = await execCmd(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            scriptPath,
          ],
          600_000
        );
      } else {
        const launcherScript = `
$ErrorActionPreference = 'Stop'
$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File','${escapePsSingleQuoted(scriptPath)}') -Verb RunAs -WindowStyle Hidden -Wait -PassThru
exit $proc.ExitCode
`;
        res = await execCmd(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-EncodedCommand',
            encodePowerShellCommand(launcherScript),
          ],
          600_000
        );
      }

      const logOutput = fs.existsSync(logPath)
        ? cleanWslOutput(fs.readFileSync(logPath, 'utf8'))
        : cleanWslOutput(`${res.stdout}\n${res.stderr}`);

      const wslAfter = await probeWslStatus({ platform: 'win32', execWsl: options.execWsl });
      const desktopAfter = findWindowsDockerDesktopExe({ existsSync: options.existsSync });
      const rebootHintInLogs = /(reboot|restart|changes will not be effective until|log out|sign out)/i.test(logOutput);
      const exitSucceeded = res.exitCode === 0 || res.exitCode === 3010;

      if (!exitSucceeded && !(wslAfter.state === 'needs_enable' && rebootHintInLogs)) {
        const afterFail = await probeDockerReadiness(options);
        const canceledHint =
          !options.isAdmin && !logOutput
            ? 'Administrator approval was cancelled or unavailable. Approve the Windows UAC prompt or run the command below in an Administrator terminal:'
            : 'Docker setup did not finish cleanly. See details below or install Docker Desktop manually:';
        return {
          ok: false,
          state: afterFail.state,
          needsReboot: false,
          method: 'manual',
          message: canceledHint,
          details: logOutput || res.stderr || WINDOWS_WINGET_DOCKER_CMD,
          status: afterFail,
        };
      }

      const needsReboot =
        res.exitCode === 3010 || wslAfter.state === 'needs_enable' || (rebootHintInLogs && !initial.installed);

      if (needsReboot) {
        const rebootStatus = await probeDockerReadiness({ ...options, rebootPending: true });
        return {
          ok: true,
          state: 'needs_reboot',
          needsReboot: true,
          method,
          message:
            'WSL2 and Docker Desktop are installed! Click "Restart Server PC & Resume" once to activate virtualization and finish setup.',
          details: logOutput || undefined,
          status: rebootStatus,
        };
      }

      if (desktopAfter || initial.installed) {
        const startRes = await startDockerDaemon({ ...options, rebootPending: false });
        if (startRes.ok) {
          return {
            ok: true,
            state: 'ready',
            needsReboot: false,
            method,
            message: 'Docker Desktop is installed and Docker Engine is running cleanly!',
            details: logOutput || undefined,
            status: startRes.status,
          };
        }

        if (!initial.installed && desktopAfter) {
          const rebootStatus = await probeDockerReadiness({ ...options, rebootPending: true });
          return {
            ok: true,
            state: 'needs_reboot',
            needsReboot: true,
            method,
            message:
              'Docker Desktop is installed! Restart this server PC once to activate Docker permissions and start Docker Engine.',
            details: logOutput || undefined,
            status: rebootStatus,
          };
        }

        return {
          ok: false,
          state: startRes.state,
          needsReboot: startRes.needsReboot,
          method,
          message: startRes.message,
          details: logOutput || startRes.details,
          status: startRes.status,
        };
      }

      const after = await probeDockerReadiness(options);
      return {
        ok: false,
        state: after.state,
        needsReboot: false,
        method: 'manual',
        message:
          'Installer completed, but Docker Desktop was not detected yet. Try restarting your PC or installing manually.',
        details: logOutput || WINDOWS_WINGET_DOCKER_CMD,
        status: after,
      };
    } finally {
      fs.rmSync(scriptPath, { force: true });
      fs.rmSync(logPath, { force: true });
    }
  }

  if (platform === 'linux') {
    const isRoot = typeof process.getuid === 'function' ? process.getuid() === 0 : false;
    let canSudo = isRoot;
    if (!isRoot) {
      const sudoProbe = await execCmd('sudo', ['-n', 'true'], 5000);
      canSudo = sudoProbe.exitCode === 0;
    }

    if (!canSudo) {
      return {
        ok: false,
        state: initial.state,
        needsReboot: false,
        method: 'manual',
        message:
          'Administrator (sudo) access is required to install Docker Engine on Linux. Run the command below on the server host:',
        details: LINUX_INSTALL_DOCKER_CMD,
        status: initial,
      };
    }

    options.onLog?.('[Docker] Installing Docker Engine on Linux host...');
    const aptCheck = await execCmd('which', ['apt-get'], 5000);
    const installScript =
      aptCheck.exitCode === 0
        ? 'apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io && (systemctl enable --now docker || service docker start || true)'
        : 'curl -fsSL https://get.docker.com | sh && (systemctl enable --now docker || service docker start || true)';
    const installRes = isRoot
      ? await execCmd('sh', ['-c', installScript], 300_000)
      : await execCmd('sudo', ['-n', 'sh', '-c', installScript], 300_000);

    if (installRes.exitCode !== 0) {
      const afterFail = await probeDockerReadiness(options);
      return {
        ok: false,
        state: afterFail.state,
        needsReboot: false,
        method: 'manual',
        message: 'Automatic Linux Docker Engine installation failed. Run the command below manually:',
        details: cleanWslOutput(`${installRes.stderr}\n${installRes.stdout}`) || LINUX_INSTALL_DOCKER_CMD,
        status: afterFail,
      };
    }

    const startRes = await startDockerDaemon(options);
    if (startRes.ok) {
      return {
        ok: true,
        state: 'ready',
        needsReboot: false,
        method: 'direct',
        message: 'Docker Engine installed and started cleanly!',
        status: startRes.status,
      };
    }
    return {
      ok: false,
      state: startRes.state,
      needsReboot: false,
      method: 'manual',
      message: startRes.message,
      details: LINUX_START_DOCKER_CMD,
      status: startRes.status,
    };
  }

  return {
    ok: false,
    state: initial.state,
    needsReboot: false,
    method: 'manual',
    message: initial.summary,
    status: initial,
  };
}

export async function repairDockerWslNetworking(options: DockerSetupOptions = {}): Promise<DockerSetupActionResult> {
  const platform = options.platform ?? process.platform;
  const execCmd = options.execCmd ?? defaultExecCmd;
  const execWsl = options.execWsl ?? execCmd;

  if (platform !== 'win32') {
    const status = await probeDockerReadiness(options);
    return {
      ok: true,
      state: status.state,
      needsReboot: false,
      method: 'already_ready',
      message: 'WSL2 mirrored networking repair is only needed on Windows.',
      status,
    };
  }

  const cfgRes = disableWslMirroredNetworkingConfig(options.wslConfigPath);
  if (cfgRes.updated) {
    options.onLog?.(
      '[Docker] Switched WSL2 .wslconfig from mirrored to default NAT mode for reliable Docker Desktop LAN/WAN port forwarding.'
    );
  }

  options.onLog?.('[Docker] Restarting WSL2 & Docker Desktop to activate LAN/WAN port forwarding...');
  await execCmd(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-Process -Name 'Docker Desktop','com.docker.backend','com.docker.build','vpnkit' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
    ],
    15_000
  );
  await execWsl('wsl.exe', ['--shutdown'], 30_000);
  await sleep(Math.min(2500, Math.max(10, options.pollIntervalMs ?? 2000)));

  const startRes = await startDockerDaemon({ ...options, rebootPending: false });
  if (startRes.ok) {
    return {
      ok: true,
      state: 'ready',
      needsReboot: false,
      method: 'auto_start',
      message:
        'Switched WSL2 to NAT mode and restarted Docker Desktop — Windows LAN & WAN port forwarding is now active!',
      status: startRes.status,
    };
  }

  return startRes;
}
