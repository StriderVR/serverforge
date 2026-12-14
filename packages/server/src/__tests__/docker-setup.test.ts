import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import archiver from 'archiver';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BackupPolicySchema,
  GameTemplateSchema,
  type ServerInstance,
} from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import { CatalogService } from '../catalog/catalog-service.js';
import { migrateLegacyEnvRuntimeMode, WORKSPACE_ROOT } from '../config.js';
import { QueryService } from '../query/query-service.js';
import { DockerRuntimeAdapter } from '../runtimes/docker-runtime.js';
import {
  disableWslMirroredNetworkingConfig,
  findWindowsDockerDesktopExe,
  hasWslMirroredNetworkingConfig,
  installDockerRuntime,
  probeDockerReadiness,
  repairDockerWslNetworking,
  startDockerDaemon,
} from '../runtimes/docker-setup-helper.js';
import { RuntimeManager } from '../runtimes/runtime-manager.js';
import { getStagedModpacksDir, stageModpackStream } from '../services/custom-modpack-service.js';
import { buildWindowsFirewallScript } from '../services/firewall-service.js';

async function createZipBuffer(entries: Record<string, string | Buffer>): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 6 } });
    const chunks: Buffer[] = [];
    archive.on('data', (c: Buffer) => chunks.push(c));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(content, { name });
    }
    void archive.finalize();
  });
}

describe('Docker-First Deployment, Auto-Start, Auto-Setup, & Firewall Hardening (v1.12.0)', () => {
  const apps: ServerForgeApp[] = [];
  const tempDirs: string[] = [];
  const serversToClose: http.Server[] = [];

  const makeTempDir = (prefix = 'sf-docker-setup-') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const sf of apps.splice(0)) {
      await sf.close();
    }
    for (const srv of serversToClose.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates untouched pre-v1.12.0 default RUNTIME_MODE=native in .env while preserving user overrides', () => {
    const legacyDefaultEnv = [
      'PORT=3000',
      'HOST=0.0.0.0',
      '# Runtime mode:',
      '#   native - Local native processes directly on this server PC (default — no Docker needed)',
      '#   auto   - Enables both Native and Docker (if Docker Engine is running)',
      '#   docker - Docker containers only',
      '#   mock   - Simulated runtime for testing & UI previews without game downloads',
      'RUNTIME_MODE=native',
      '',
    ].join('\n');

    const migrated = migrateLegacyEnvRuntimeMode(legacyDefaultEnv);
    expect(migrated.migrated).toBe(true);
    expect(migrated.content).toContain('RUNTIME_MODE=auto');

    // User-customized .env (no legacy default comment, or custom RUNTIME_MODE) must be untouched
    const customNativeEnv = [
      '# My custom setting',
      'RUNTIME_MODE=native',
    ].join('\n');
    const kept = migrateLegacyEnvRuntimeMode(customNativeEnv);
    expect(kept.migrated).toBe(false);
    expect(kept.content).toBe(customNativeEnv);
  });

  it('probes Docker readiness across Windows, Linux, and disabled RUNTIME_MODE states', async () => {
    const desktopPath = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';

    // 1. disabled_by_config for native & mock modes
    const nativeDisabled = await probeDockerReadiness({ runtimeMode: 'native' });
    expect(nativeDisabled.state).toBe('disabled_by_config');
    expect(nativeDisabled.ready).toBe(false);

    const mockDisabled = await probeDockerReadiness({ runtimeMode: 'mock' });
    expect(mockDisabled.state).toBe('disabled_by_config');

    // 2. Windows ready when ping succeeds
    const winReady = await probeDockerReadiness({
      platform: 'win32',
      runtimeMode: 'auto',
      pingDocker: async () => ({ ok: true, version: '27.4.0' }),
      existsSync: (p) => p === desktopPath,
    });
    expect(winReady.state).toBe('ready');
    expect(winReady.ready).toBe(true);
    expect(winReady.dockerVersion).toBe('27.4.0');
    expect(winReady.desktopExePath).toBe(desktopPath);

    // 3. Windows installed_stopped when Docker Desktop exists and WSL2 is ready
    const winStopped = await probeDockerReadiness({
      platform: 'win32',
      runtimeMode: 'auto',
      pingDocker: async () => ({ ok: false }),
      existsSync: (p) => p === desktopPath,
      execWsl: async (_cmd, args) =>
        args[0] === '-d' || args[0] === '-e'
          ? { exitCode: 0, stdout: '', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: '' },
    });
    expect(winStopped.state).toBe('installed_stopped');
    expect(winStopped.canAutoStart).toBe(true);
    expect(winStopped.canAutoInstall).toBe(false);

    // 4. Windows needs_wsl when WSL2 features are disabled
    const winNeedsWsl = await probeDockerReadiness({
      platform: 'win32',
      runtimeMode: 'auto',
      pingDocker: async () => ({ ok: false }),
      existsSync: () => false,
      execCmd: async () => ({ exitCode: 1, stdout: '', stderr: 'not found' }),
      execWsl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Virtual Machine Platform optional component is not enabled.',
      }),
    });
    expect(winNeedsWsl.state).toBe('needs_wsl');
    expect(winNeedsWsl.canAutoInstall).toBe(true);

    // 5. Windows needs_install when WSL2 kernel is ready but Docker Desktop is missing
    const winNeedsInstall = await probeDockerReadiness({
      platform: 'win32',
      runtimeMode: 'auto',
      pingDocker: async () => ({ ok: false }),
      existsSync: () => false,
      execCmd: async () => ({ exitCode: 1, stdout: '', stderr: 'not found' }),
      execWsl: async (_cmd, args) => {
        if (args[0] === '--status') {
          return { exitCode: 0, stdout: 'Default Version: 2\nNo installed distributions', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    });
    expect(winNeedsInstall.state).toBe('needs_install');
    expect(winNeedsInstall.canAutoInstall).toBe(true);

    // 6. Windows needs_reboot when rebootPending flag is active
    const winNeedsReboot = await probeDockerReadiness({
      platform: 'win32',
      runtimeMode: 'auto',
      rebootPending: true,
      pingDocker: async () => ({ ok: false }),
      existsSync: (p) => p === desktopPath,
      execWsl: async () => ({ exitCode: 1, stdout: '', stderr: 'not enabled' }),
    });
    expect(winNeedsReboot.state).toBe('needs_reboot');

    // 7. Linux installed_stopped vs needs_install
    const linuxStopped = await probeDockerReadiness({
      platform: 'linux',
      runtimeMode: 'auto',
      pingDocker: async () => ({ ok: false }),
      execCmd: async () => ({ exitCode: 0, stdout: 'Docker version 27.4.0', stderr: '' }),
    });
    expect(linuxStopped.state).toBe('installed_stopped');
    expect(linuxStopped.canAutoStart).toBe(true);

    const linuxMissing = await probeDockerReadiness({
      platform: 'linux',
      runtimeMode: 'auto',
      pingDocker: async () => ({ ok: false }),
      execCmd: async () => ({ exitCode: 127, stdout: '', stderr: 'command not found' }),
    });
    expect(linuxMissing.state).toBe('needs_install');
    expect(linuxMissing.canAutoInstall).toBe(true);
  });

  it('auto-starts stopped Docker Desktop on Windows and handles timeouts & Linux systemd fallback', async () => {
    const desktopPath = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';
    expect(findWindowsDockerDesktopExe({ existsSync: (p) => p === desktopPath })).toBe(desktopPath);

    let pingCalls = 0;
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const started = await startDockerDaemon({
      platform: 'win32',
      runtimeMode: 'auto',
      pollIntervalMs: 5,
      waitTimeoutMs: 500,
      existsSync: (p) => p === desktopPath,
      execWsl: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      spawnDetached: (cmd, args) => spawned.push({ cmd, args }),
      pingDocker: async () => {
        pingCalls += 1;
        return pingCalls >= 3 ? { ok: true, version: '27.4.0' } : { ok: false };
      },
    });
    expect(started.ok).toBe(true);
    expect(started.state).toBe('ready');
    expect(started.method).toBe('auto_start');
    expect(spawned).toHaveLength(1);
    expect(spawned[0].cmd).toBe(desktopPath);

    // Timeout returns clean actionable message
    const timedOut = await startDockerDaemon({
      platform: 'win32',
      runtimeMode: 'auto',
      pollIntervalMs: 5,
      waitTimeoutMs: 20,
      existsSync: (p) => p === desktopPath,
      execWsl: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      spawnDetached: () => {},
      pingDocker: async () => ({ ok: false }),
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.state).toBe('installed_stopped');

    // Linux systemctl start & permission failure fallback
    let linuxPings = 0;
    const linuxOk = await startDockerDaemon({
      platform: 'linux',
      runtimeMode: 'auto',
      pollIntervalMs: 5,
      waitTimeoutMs: 300,
      execCmd: async (_cmd, args) =>
        args[0] === '--version'
          ? { exitCode: 0, stdout: 'Docker 27', stderr: '' }
          : { exitCode: 0, stdout: '', stderr: '' },
      pingDocker: async () => {
        linuxPings += 1;
        return linuxPings >= 2 ? { ok: true, version: '27.4.0' } : { ok: false };
      },
    });
    expect(linuxOk.ok).toBe(true);
    expect(linuxOk.state).toBe('ready');

    const linuxDenied = await startDockerDaemon({
      platform: 'linux',
      runtimeMode: 'auto',
      pollIntervalMs: 5,
      waitTimeoutMs: 20,
      execCmd: async (_cmd, args) =>
        args[0] === '--version'
          ? { exitCode: 0, stdout: 'Docker 27', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: 'sudo: a password is required' },
      pingDocker: async () => ({ ok: false }),
    });
    expect(linuxDenied.ok).toBe(false);
    expect(linuxDenied.method).toBe('manual');
    expect(linuxDenied.details).toContain('systemctl enable --now docker');
  });

  it('installs WSL2 + Docker Desktop on Windows (reboot path, immediate ready path, UAC cancel, & Linux fallback)', async () => {
    const tmpDir = makeTempDir();
    const toolsDir = path.join(tmpDir, 'tools');
    const workTmp = path.join(tmpDir, 'tmp');
    const wslCfg = path.join(tmpDir, '.wslconfig');
    fs.writeFileSync(wslCfg, '[wsl2]\nmemory=8GB\nnetworkingMode=mirrored\n', 'utf8');
    const desktopPath = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';

    // 1. Windows 3010 reboot path downloads installer and runs single elevated script with DISM + --accept-license
    let downloadedUrl = '';
    let capturedScript = '';
    const rebootRes = await installDockerRuntime({
      platform: 'win32',
      runtimeMode: 'auto',
      isAdmin: true,
      toolsDir,
      tmpDir: workTmp,
      wslConfigPath: wslCfg,
      pollIntervalMs: 5,
      waitTimeoutMs: 50,
      pingDocker: async () => ({ ok: false }),
      existsSync: () => false,
      downloadFile: async (url, dest) => {
        downloadedUrl = url;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, 'fake-installer-binary', 'utf8');
      },
      execWsl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Virtual Machine Platform optional component is not enabled.',
      }),
      execCmd: async (_cmd, args) => {
        const fileIdx = args.indexOf('-File');
        if (fileIdx !== -1 && args[fileIdx + 1]) {
          capturedScript = fs.readFileSync(args[fileIdx + 1], 'utf8');
          return { exitCode: 3010, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    });
    expect(downloadedUrl).toContain('Docker%20Desktop%20Installer.exe');
    expect(capturedScript).toContain('Microsoft-Windows-Subsystem-Linux');
    expect(capturedScript).toContain('VirtualMachinePlatform');
    expect(capturedScript).toContain('--quiet --accept-license --backend=wsl-2');
    expect(fs.existsSync(wslCfg)).toBe(true);
    expect(hasWslMirroredNetworkingConfig(wslCfg)).toBe(false);
    const updatedCfg = fs.readFileSync(wslCfg, 'utf8');
    expect(updatedCfg).toContain('# networkingMode=mirrored');
    expect(updatedCfg).toContain('memory=8GB');
    expect(rebootRes.ok).toBe(true);
    expect(rebootRes.needsReboot).toBe(true);
    expect(rebootRes.state).toBe('needs_reboot');

    // 2. Windows immediate ready path when WSL2 already ready and Docker starts right after install
    let installedNow = false;
    let readyNow = false;
    const readyRes = await installDockerRuntime({
      platform: 'win32',
      runtimeMode: 'auto',
      isAdmin: true,
      toolsDir,
      tmpDir: workTmp,
      wslConfigPath: wslCfg,
      pollIntervalMs: 5,
      waitTimeoutMs: 200,
      existsSync: (p) => installedNow && p === desktopPath,
      downloadFile: async (_url, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, 'fake', 'utf8');
      },
      execWsl: async (_cmd, args) =>
        args[0] === '--status'
          ? { exitCode: 0, stdout: 'Default Version: 2\nNo installed distributions', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: '' },
      execCmd: async (cmd, args) => {
        if (cmd === 'powershell.exe' && args.includes('-File')) {
          installedNow = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
      spawnDetached: () => {
        readyNow = true;
      },
      pingDocker: async () => (readyNow ? { ok: true, version: '27.4.0' } : { ok: false }),
    });
    expect(readyRes.ok).toBe(true);
    expect(readyRes.needsReboot).toBe(false);
    expect(readyRes.state).toBe('ready');

    // 3. UAC cancellation falls back to manual instructions cleanly
    const uacCancelRes = await installDockerRuntime({
      platform: 'win32',
      runtimeMode: 'auto',
      isAdmin: false,
      toolsDir,
      tmpDir: workTmp,
      wslConfigPath: wslCfg,
      existsSync: () => false,
      downloadFile: async (_url, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, 'fake', 'utf8');
      },
      execWsl: async () => ({ exitCode: 1, stdout: '', stderr: 'not enabled' }),
      execCmd: async () => ({ exitCode: 1, stdout: '', stderr: 'The operation was canceled by the user.' }),
      pingDocker: async () => ({ ok: false }),
    });
    expect(uacCancelRes.ok).toBe(false);
    expect(uacCancelRes.method).toBe('manual');

    // 4. Linux non-root without passwordless sudo returns manual instructions
    const linuxManualRes = await installDockerRuntime({
      platform: 'linux',
      runtimeMode: 'auto',
      execCmd: async (_cmd, args) =>
        args[0] === '--version'
          ? { exitCode: 127, stdout: '', stderr: 'not found' }
          : { exitCode: 1, stdout: '', stderr: 'sudo: a password is required' },
      pingDocker: async () => ({ ok: false }),
    });
    expect(linuxManualRes.ok).toBe(false);
    expect(linuxManualRes.method).toBe('manual');
    expect(linuxManualRes.details).toContain('get.docker.com');
  });

  it('auto-starts stopped Docker daemon cleanly when RuntimeManager.resolveAdapter("docker") is called', async () => {
    const tmpDir = makeTempDir();
    let started = false;
    const desktopPath = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';
    const logs: string[] = [];

    const rm = new RuntimeManager(
      'auto',
      path.join(tmpDir, 'tools'),
      new QueryService(),
      () => ({}),
      undefined,
      fetch,
      undefined,
      tmpDir,
      {
        platform: 'win32',
        pollIntervalMs: 5,
        waitTimeoutMs: 200,
        existsSync: (p) => p === desktopPath,
        execWsl: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        spawnDetached: () => {
          started = true;
        },
        pingDocker: async () => (started ? { ok: true, version: '27.4.0' } : { ok: false }),
      }
    );

    const adapter = await rm.resolveAdapter('docker', (line) => logs.push(line));
    expect(adapter.kind).toBe('docker');
    expect(started).toBe(true);
    expect(logs.some((l) => l.includes('Starting Docker Desktop automatically'))).toBe(true);
  });

  it('extracts minecraft-custom staged ZIPs into data/, resolves AUTO_DETECT loader, fires beforeStartHook & onStatus, and writes Hyper-V firewall rules for Docker', async () => {
    const tmpDir = makeTempDir();
    const dataDir = path.join(tmpDir, 'data');
    const instanceDir = path.join(tmpDir, 'inst');
    fs.mkdirSync(dataDir, { recursive: true });

    // Create a staged Forge custom modpack ZIP
    const zipBuf = await createZipBuffer({
      'libraries/net/minecraftforge/forge/1.20.1/unix_args.txt': '-jar forge.jar',
      'mods/example-mod.jar': Buffer.from('jar'),
      'config/sample.toml': 'enabled=true',
    });
    const staged = await stageModpackStream(
      Readable.from([zipBuf]),
      'custom-pack.zip',
      getStagedModpacksDir(dataDir),
      50 * 1024 * 1024
    );

    let createdPayload: Record<string, unknown> | null = null;
    const fakeDaemon = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname.replace(/^\/v\d+\.\d+/, '');
      const method = req.method ?? 'GET';

      if (method === 'GET' && pathname.startsWith('/images/') && pathname.endsWith('/json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Id: 'sha256:mc' }));
        return;
      }
      if (method === 'GET' && pathname.startsWith('/containers/') && pathname.endsWith('/json')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'No such container' }));
        return;
      }
      if (method === 'POST' && pathname === '/containers/create') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          createdPayload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ Id: 'container1234567890' }));
        });
        return;
      }
      if (method === 'POST' && pathname.endsWith('/start')) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === 'GET' && pathname.endsWith('/logs')) {
        res.writeHead(200);
        res.end();
        return;
      }
      if (method === 'POST' && pathname.endsWith('/wait')) {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ StatusCode: 0 }));
        }, 15);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });

    await new Promise<void>((resolve) => fakeDaemon.listen(0, '127.0.0.1', () => resolve()));
    serversToClose.push(fakeDaemon);
    const port = (fakeDaemon.address() as AddressInfo).port;

    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), tmpDir);
    const tpl = catalog.getTemplate('minecraft-custom')!;
    const adapter = new DockerRuntimeAdapter(
      new QueryService(),
      () => ({}),
      { host: '127.0.0.1', port },
      dataDir
    );

    const hooked = vi.fn(async () => {});
    adapter.setBeforeStartHook(hooked);

    const now = new Date().toISOString();
    const inst: ServerInstance = {
      id: 'mc-custom-docker',
      slug: 'mc-custom-docker',
      name: 'Custom Docker MC',
      gameId: 'minecraft-custom',
      runtime: 'docker',
      status: 'stopped',
      ports: { game: 25565, rcon: 25575 },
      config: {
        SERVER_TYPE: 'AUTO_DETECT',
        MC_VERSION: '1.20.1',
        CUSTOM_PACK_SOURCE: staged.stagedSource,
        JAVA_IMAGE_TAG: 'java17',
        RCON_PASSWORD: 'SecretPassword',
      },
      memoryLimitMb: 4096,
      autoStart: false,
      autoRestartOnCrash: true,
      discordEnabled: true,
      containerId: null,
      externalDir: null,
      launchScript: null,
      lastError: null,
      lastCrash: null,
      backupPolicy: BackupPolicySchema.parse({}),
      createdAt: now,
      updatedAt: now,
      lastStartedAt: null,
    };

    const statuses: string[] = [];
    const logs: string[] = [];
    await adapter.start(
      inst,
      tpl,
      instanceDir,
      (line) => logs.push(line),
      () => {},
      (status) => statuses.push(status)
    );

    expect(statuses).toContain('installing');
    expect(statuses[statuses.length - 1]).toBe('starting');
    expect(hooked).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(instanceDir, 'data', 'mods', 'example-mod.jar'))).toBe(true);
    expect((createdPayload as { Env?: string[] } | null)?.Env).toContain('TYPE=FORGE');

    // Firewall script for Docker adds Private-profile Hyper-V rules for game port and BLOCK Internal for RCON
    const fwScript = buildWindowsFirewallScript(inst, GameTemplateSchema.parse(tpl));
    expect(fwScript).toContain('New-NetFirewallHyperVRule');
    expect(fwScript).toContain('-LocalPorts 25565');
    expect(fwScript).toContain('BLOCK Internal (25575/TCP)');
  });

  it('exposes Docker status/start/install API routes and honors SystemSettings.defaultRuntime', async () => {
    const dataDir = makeTempDir();
    let pingOk = false;
    let startedCalled = false;
    let installScriptRuns = 0;

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'auto',
      platformOverride: 'win32',
      elevatedAdminOverride: true,
      discordToken: '',
      dockerSetupOptions: {
        platform: 'win32',
        pollIntervalMs: 5,
        waitTimeoutMs: 100,
        existsSync: () => false,
        execWsl: async (_cmd, args) =>
          args[0] === '--status'
            ? { exitCode: 0, stdout: 'Default Version: 2\nNo installed distributions', stderr: '' }
            : { exitCode: 1, stdout: '', stderr: '' },
        downloadFile: async (_url, dest) => {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, 'fake', 'utf8');
        },
        execCmd: async (cmd, args) => {
          if (cmd === 'powershell.exe' && args.includes('-File')) {
            installScriptRuns += 1;
            return { exitCode: 3010, stdout: '', stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: '' };
        },
        spawnDetached: () => {
          startedCalled = true;
          pingOk = true;
        },
        pingDocker: async () => (pingOk ? { ok: true, version: '27.4.0' } : { ok: false }),
      },
    });
    apps.push(sf);

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'super-secure-password' },
    });
    const { token } = setupRes.json() as { token: string };
    const headers = { authorization: `Bearer ${token}` };

    // Unauthenticated access blocked
    const unauth = await sf.app.inject({ method: 'GET', url: '/api/system/docker/status' });
    expect(unauth.statusCode).toBe(401);

    // 1. Default runtime persists as 'docker' and defaults deploys to Docker (except Windrose -> native)
    const settingsRes = await sf.app.inject({ method: 'GET', url: '/api/settings', headers });
    expect(settingsRes.statusCode).toBe(200);
    expect(settingsRes.json().defaultRuntime).toBe('docker');

    const mcInst = sf.orchestrator.createInstance({ name: 'MC Docker Default', gameId: 'minecraft' });
    expect(mcInst.runtime).toBe('docker');
    const windroseInst = sf.orchestrator.createInstance({ name: 'Windrose Native', gameId: 'windrose' });
    expect(windroseInst.runtime).toBe('native');

    // Switching defaultRuntime setting to native affects future deploys
    const saveSettings = await sf.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers,
      payload: { defaultRuntime: 'native' },
    });
    expect(saveSettings.statusCode).toBe(200);
    expect(saveSettings.json().defaultRuntime).toBe('native');
    const mcNativeInst = sf.orchestrator.createInstance({ name: 'MC Native OptOut', gameId: 'minecraft' });
    expect(mcNativeInst.runtime).toBe('native');

    // 2. Docker status -> needs_install
    const status1 = await sf.app.inject({ method: 'GET', url: '/api/system/docker/status', headers });
    expect(status1.statusCode).toBe(200);
    expect(status1.json().state).toBe('needs_install');

    // 3. Install endpoint triggers 3010 reboot pending state
    const installRes = await sf.app.inject({
      method: 'POST',
      url: '/api/system/docker/install',
      headers,
      payload: {},
    });
    expect(installRes.statusCode).toBe(200);
    expect(installRes.json().ok).toBe(true);
    expect(installRes.json().needsReboot).toBe(true);
    expect(installRes.json().state).toBe('needs_reboot');
    expect(installScriptRuns).toBe(1);

    const status2 = await sf.app.inject({ method: 'GET', url: '/api/system/docker/status', headers });
    expect(status2.json().state).toBe('needs_reboot');

    // 4. Start endpoint succeeds once daemon pings back and clears reboot pending
    pingOk = true;
    const startRes = await sf.app.inject({
      method: 'POST',
      url: '/api/system/docker/start',
      headers,
      payload: {},
    });
    expect(startRes.statusCode).toBe(200);
    expect(startRes.json().ok).toBe(true);
    expect(startRes.json().state).toBe('ready');
    expect(startedCalled).toBe(false); // already pinging ok -> already_ready

    const status3 = await sf.app.inject({ method: 'GET', url: '/api/system/docker/status', headers });
    expect(status3.json().ready).toBe(true);
    expect(status3.json().dockerVersion).toBe('27.4.0');
  });

  it('detects and repairs conflicting WSL2 networkingMode=mirrored across .wslconfig, probe, auto-start, and repairDockerWslNetworking', async () => {
    const tmpDir = makeTempDir();
    const wslCfg = path.join(tmpDir, '.wslconfig');
    const desktopPath = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';

    fs.writeFileSync(
      wslCfg,
      '[wsl2]\nmemory=12GB\nnetworkingMode=mirrored\nprocessors=4\n',
      'utf8'
    );
    expect(hasWslMirroredNetworkingConfig(wslCfg)).toBe(true);

    // 1. probeDockerReadiness flags wslMirroredConflict when Docker Engine is already running
    const conflictProbe = await probeDockerReadiness({
      platform: 'win32',
      runtimeMode: 'auto',
      wslConfigPath: wslCfg,
      existsSync: (p) => p === desktopPath,
      pingDocker: async () => ({ ok: true, version: '27.4.0' }),
    });
    expect(conflictProbe.ready).toBe(true);
    expect(conflictProbe.wslMirroredConflict).toBe(true);
    expect(conflictProbe.summary).toContain('networkingMode=mirrored');

    // 2. startDockerDaemon auto-disables mirrored mode before starting stopped Docker Desktop
    let startedOnce = false;
    const autoStartLogs: string[] = [];
    const autoStartRes = await startDockerDaemon({
      platform: 'win32',
      runtimeMode: 'auto',
      wslConfigPath: wslCfg,
      pollIntervalMs: 5,
      waitTimeoutMs: 200,
      existsSync: (p) => p === desktopPath,
      execWsl: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      spawnDetached: () => {
        startedOnce = true;
      },
      pingDocker: async () => (startedOnce ? { ok: true, version: '27.4.0' } : { ok: false }),
      onLog: (line) => autoStartLogs.push(line),
    });
    expect(autoStartRes.ok).toBe(true);
    expect(autoStartRes.status?.wslMirroredConflict).toBe(false);
    expect(hasWslMirroredNetworkingConfig(wslCfg)).toBe(false);
    expect(fs.readFileSync(wslCfg, 'utf8')).toContain('memory=12GB');
    expect(fs.readFileSync(wslCfg, 'utf8')).toContain('processors=4');
    expect(autoStartLogs.some((l) => l.includes('default NAT mode'))).toBe(true);

    // Already commented mirrored line must remain untouched (updated: false)
    const noopDisable = disableWslMirroredNetworkingConfig(wslCfg);
    expect(noopDisable.updated).toBe(false);

    // 3. repairDockerWslNetworking stops Docker Desktop, shuts down WSL2, and restarts Docker cleanly
    fs.writeFileSync(wslCfg, '[wsl2]\nnetworkingMode=mirrored\n', 'utf8');
    const events: string[] = [];
    let runningAfterRestart = false;
    const repairRes = await repairDockerWslNetworking({
      platform: 'win32',
      runtimeMode: 'auto',
      wslConfigPath: wslCfg,
      pollIntervalMs: 5,
      waitTimeoutMs: 200,
      existsSync: (p) => p === desktopPath,
      execCmd: async (_cmd, args) => {
        if (args.join(' ').includes('Stop-Process')) {
          events.push('stop_docker');
          runningAfterRestart = false;
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      execWsl: async (_cmd, args) => {
        if (args[0] === '--shutdown') {
          events.push('wsl_shutdown');
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      spawnDetached: () => {
        events.push('spawn_docker');
        runningAfterRestart = true;
      },
      pingDocker: async () => (runningAfterRestart ? { ok: true, version: '27.4.0' } : { ok: false }),
    });
    expect(repairRes.ok).toBe(true);
    expect(repairRes.state).toBe('ready');
    expect(repairRes.status?.wslMirroredConflict).toBe(false);
    expect(hasWslMirroredNetworkingConfig(wslCfg)).toBe(false);
    expect(events).toEqual(['stop_docker', 'wsl_shutdown', 'spawn_docker']);
  });

  it('POST /api/system/docker/fix-networking cleanly stops and restarts running Docker servers across repair', async () => {
    const dataDir = makeTempDir();
    const wslCfg = path.join(dataDir, '.wslconfig');
    fs.writeFileSync(wslCfg, '[wsl2]\nnetworkingMode=mirrored\n', 'utf8');
    const desktopPath = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';
    let daemonAlive = true;

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'win32',
      elevatedAdminOverride: true,
      discordToken: '',
      dockerSetupOptions: {
        platform: 'win32',
        runtimeMode: 'auto',
        wslConfigPath: wslCfg,
        pollIntervalMs: 5,
        waitTimeoutMs: 200,
        existsSync: (p) => p === desktopPath,
        execCmd: async (_cmd, args) => {
          if (args.join(' ').includes('Stop-Process')) {
            daemonAlive = false;
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
        execWsl: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        spawnDetached: () => {
          daemonAlive = true;
        },
        pingDocker: async () => (daemonAlive ? { ok: true, version: '27.4.0' } : { ok: false }),
      },
    });
    apps.push(sf);
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'super-secure-password' },
    });
    const { token } = setupRes.json() as { token: string };
    const headers = { authorization: `Bearer ${token}` };

    const fac = sf.orchestrator.createInstance({
      name: 'Factorio Repair Test',
      gameId: 'factorio',
      runtime: 'docker',
      startImmediately: false,
    });
    const startedFac = await sf.orchestrator.startInstance(fac.id, {
      temporary: false,
      requestedBy: 'admin',
      source: 'web',
    });
    expect(startedFac.status).toBe('running');

    const statusBefore = await sf.app.inject({ method: 'GET', url: '/api/system/docker/status', headers });
    expect(statusBefore.statusCode).toBe(200);
    expect(statusBefore.json().wslMirroredConflict).toBe(true);

    const stopSpy = vi.spyOn(sf.orchestrator, 'stopInstance');
    const startSpy = vi.spyOn(sf.orchestrator, 'startInstance');

    const fixRes = await sf.app.inject({
      method: 'POST',
      url: '/api/system/docker/fix-networking',
      headers,
      payload: {},
    });
    expect(fixRes.statusCode).toBe(200);
    expect(fixRes.json().ok).toBe(true);
    expect(fixRes.json().message).toContain('Restarted 1 active Docker server(s)');
    expect(stopSpy).toHaveBeenCalledWith(fac.id, 'admin', 'web', 'Docker WSL2 networking repair');
    expect(startSpy).toHaveBeenCalledWith(fac.id, {
      temporary: false,
      requestedBy: 'admin',
      source: 'web',
    });
    expect(hasWslMirroredNetworkingConfig(wslCfg)).toBe(false);
    expect(sf.orchestrator.getInstance(fac.id)?.status).toBe('running');

    const statusAfter = await sf.app.inject({ method: 'GET', url: '/api/system/docker/status', headers });
    expect(statusAfter.statusCode).toBe(200);
    expect(statusAfter.json().wslMirroredConflict).toBe(false);
  });
});

