import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerInstance } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import { CatalogService } from '../catalog/catalog-service.js';
import { WORKSPACE_ROOT } from '../config.js';
import {
  buildLinuxUfwScript,
  buildWindowsFirewallScript,
  FirewallService,
  parseWindowsFirewallProbeOutput,
  ruleAppliesToInstanceProgram,
  sanitizeFirewallLabel,
  sanitizeWindowsExecutablePath,
} from '../services/firewall-service.js';
import { NativeProcessRuntimeAdapter } from '../runtimes/native-runtime.js';
import { QueryService } from '../query/query-service.js';
import { isCgnatIp } from '../services/connectivity-service.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sf-net-v140-'));
}

function makeTestInstance(overrides: Partial<ServerInstance> = {}): ServerInstance {
  return {
    id: 'inst-sat-1',
    slug: 'satisfactory-main',
    name: 'Satisfactory Main',
    gameId: 'satisfactory',
    runtime: 'native',
    status: 'running',
    ports: { game: 27777, reliable: 25578 },
    memoryLimitMb: 8192,
    autoStart: false,
    autoRestartOnCrash: true,
    discordEnabled: true,
    config: {},
    containerId: null,
    externalDir: null,
    launchScript: null,
    lastError: null,
    lastCrash: null,
    lastStartedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('v1.4.0 Security-First Networking Suite (#49, #50, #51)', () => {
  const apps: ServerForgeApp[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()!.close();
    }
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('generates least-privilege Private-profile Windows Firewall & UFW scripts excluding internalOnly ports and sanitizing labels', () => {
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const palTpl = catalog.getTemplate('palworld')!;
    const satTpl = catalog.getTemplate('satisfactory')!;

    // Palworld has game (8211/udp), query (27015/udp), plus internalOnly rest (8212/tcp) and rcon (25575/tcp)
    const palInst = makeTestInstance({
      slug: "pal'world; rm -rf /",
      name: 'Palworld $(calc)',
      gameId: 'palworld',
      ports: { game: 8211, query: 27015, rest: 8212, rcon: 25575 },
    });

    const psScript = buildWindowsFirewallScript(palInst, palTpl, {
      switchProfileToPrivate: true,
      profileName: "Network 3'; Start-Process calc",
    });

    const psLines = psScript.split(/\r?\n/);
    const allowLines = psLines.filter((l) => l.includes('-Action Allow'));
    const blockLines = psLines.filter((l) => l.includes('-Action Block'));

    // Strictly Private profile — NEVER Any or Public on Allow rules
    expect(allowLines.length).toBeGreaterThan(0);
    expect(allowLines.every((l) => l.includes('-Profile Private'))).toBe(true);
    expect(allowLines.some((l) => l.includes('-Profile Any') || l.includes('-Profile Public'))).toBe(false);
    // Required external ports included
    expect(allowLines.some((l) => l.includes('-Protocol UDP -LocalPort 8211'))).toBe(true);
    expect(allowLines.some((l) => l.includes('-Protocol UDP -LocalPort 27015'))).toBe(true);
    // Internal-only management ports NEVER opened and explicitly Blocked inbound
    expect(allowLines.some((l) => l.includes('8212') || l.includes('25575'))).toBe(false);
    expect(blockLines.some((l) => l.includes('-Protocol TCP -LocalPort 8212') && l.includes('-Profile Any'))).toBe(
      true
    );
    expect(blockLines.some((l) => l.includes('-Protocol TCP -LocalPort 25575') && l.includes('-Profile Any'))).toBe(
      true
    );
    // Command injection characters stripped from all executable lines
    const executableLines = psScript
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.trim().startsWith('#'))
      .join('\n');
    expect(executableLines).not.toContain(';');
    expect(executableLines).not.toContain('$(');
    expect(sanitizeFirewallLabel("bad;name$(x)'")).toBe('badname(x)');
    expect(psScript).toContain('Set-NetConnectionProfile -Name');

    // Satisfactory generates TCP+UDP for game port and TCP for reliable port
    const satInst = makeTestInstance();
    const satScript = buildWindowsFirewallScript(satInst, satTpl);
    expect(satScript).toContain('-Protocol TCP -LocalPort 27777 -Profile Private');
    expect(satScript).toContain('-Protocol UDP -LocalPort 27777 -Profile Private');
    expect(satScript).toContain('-Protocol TCP -LocalPort 25578 -Profile Private');

    // Factorio includes least-privilege Private-profile Hyper-V Firewall rule for WSL2 without opening RCON
    const facTpl = catalog.getTemplate('factorio')!;
    const facInst = makeTestInstance({
      slug: 'factorio-main',
      name: 'Factorio Main',
      gameId: 'factorio',
      ports: { game: 34197, rcon: 27015 },
    });
    const facScript = buildWindowsFirewallScript(facInst, facTpl);
    const facAllow = facScript.split(/\r?\n/).filter((l) => l.includes('-Action Allow'));
    const facBlock = facScript.split(/\r?\n/).filter((l) => l.includes('-Action Block'));
    expect(facScript).toContain('-Protocol UDP -LocalPort 34197 -Profile Private -Action Allow');
    expect(facScript).toContain("New-NetFirewallHyperVRule -Name 'ServerForge-WSL-factorio-main-34197-UDP'");
    expect(facScript).toContain("-VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}'");
    expect(facAllow.some((l) => l.includes('27015'))).toBe(false);
    expect(facBlock.some((l) => l.includes('-Protocol TCP -LocalPort 27015') && l.includes('-Profile Any'))).toBe(true);
    const facExecLines = facScript
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.trim().startsWith('#'))
      .join('\n');
    expect(facExecLines).not.toContain(';');
    expect(facExecLines).not.toContain('$(');

    // Linux UFW commands also exclude internalOnly ports from allow and deny them explicitly
    const ufw = buildLinuxUfwScript(palInst, palTpl);
    const ufwLines = ufw.split('\n');
    const ufwAllow = ufwLines.filter((l) => l.startsWith('sudo ufw allow '));
    const ufwDeny = ufwLines.filter((l) => l.startsWith('sudo ufw deny '));
    expect(ufwAllow.some((l) => l.includes('8211/udp'))).toBe(true);
    expect(ufwAllow.some((l) => l.includes('27015/udp'))).toBe(true);
    expect(ufwAllow.some((l) => l.includes('8212') || l.includes('25575'))).toBe(false);
    expect(ufwDeny.some((l) => l.includes('8212/tcp'))).toBe(true);
    expect(ufwDeny.some((l) => l.includes('25575/tcp'))).toBe(true);
  });

  it('detects Public network profile, hidden executable Block rules, and exposed internalOnly ports in Windows Firewall inspection', async () => {
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const mcTpl = catalog.getTemplate('minecraft')!;
    const mcInst = makeTestInstance({
      slug: 'mc-main',
      name: 'Minecraft Main',
      gameId: 'minecraft',
      ports: { game: 25565, rcon: 25575 },
    });

    const probeJson = JSON.stringify({
      isAdmin: true,
      profileCategory: 'Public',
      profileName: 'Network 3',
      allowRules: [{ displayName: 'Accidental RCON Allow', protocol: 'TCP', localPort: '25575', profile: 'Any' }],
      appBlockRules: [{ displayName: 'Java Blocked Public', profile: 'Public' }],
    });

    const parsed = parseWindowsFirewallProbeOutput(probeJson);
    expect(parsed.networkProfile).toBe('Public');
    expect(parsed.appBlockRules).toHaveLength(1);

    const fwService = new FirewallService({
      platform: 'win32',
      execImpl: async () => ({ stdout: probeJson, stderr: '', exitCode: 0 }),
    });

    const status = await fwService.inspectInstance(mcInst, mcTpl);
    expect(status.supported).toBe(true);
    expect(status.publicProfileWarning).toBe(true);
    expect(status.appBlockWarnings.length).toBeGreaterThan(0);
    expect(status.internalExposureWarnings.length).toBe(1);
    expect(status.internalExposureWarnings[0]).toContain('25575');

    const rconPort = status.ports.find((p) => p.key === 'rcon')!;
    expect(rconPort.internalOnly).toBe(true);
    expect(rconPort.exposedInternalWarning).toBe(true);

    const gamePort = status.ports.find((p) => p.key === 'game')!;
    expect(gamePort.tcpAllowed).toBe(false);
    expect(gamePort.blockedByAppRule).toBe(true);
  });

  it('runs full 5-hop connectivity troubleshooter, detects LAN IP drift & CGNAT, exposes REST endpoints, and cleans firewall rules on port change / delete', async () => {
    expect(isCgnatIp('100.64.12.3')).toBe(true);
    expect(isCgnatIp('100.127.255.1')).toBe(true);
    expect(isCgnatIp('86.169.37.0')).toBe(false);

    const dataDir = makeTempDir();
    tempDirs.push(dataDir);

    let currentLanIp = '192.168.1.96';
    const removedSlugs: string[] = [];

    const mockExec = vi.fn(async (_file: string, args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('IsInRole')) {
        return { stdout: 'True\r\n', stderr: '', exitCode: 0 };
      }
      // Decode -EncodedCommand UTF-16LE to inspect what PowerShell script is running
      const encIdx = args.indexOf('-EncodedCommand');
      const decoded =
        encIdx >= 0 && args[encIdx + 1] ? Buffer.from(args[encIdx + 1], 'base64').toString('utf16le') : joined;

      if (decoded.includes('Remove-NetFirewallRule') && !decoded.includes('New-NetFirewallRule')) {
        removedSlugs.push(decoded);
        return { stdout: '2\r\n', stderr: '', exitCode: 0 };
      }
      if (decoded.includes('Get-NetTCPConnection -State Listen')) {
        return {
          stdout: JSON.stringify([
            { protocol: 'tcp', localAddress: '0.0.0.0', localPort: 27777 },
            { protocol: 'udp', localAddress: '0.0.0.0', localPort: 27777 },
            { protocol: 'tcp', localAddress: '0.0.0.0', localPort: 25578 },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      // Firewall inspection probe
      return {
        stdout: JSON.stringify({
          isAdmin: true,
          profileCategory: 'Private',
          profileName: 'HomeLAN',
          allowRules: [
            { displayName: 'ServerForge - sat (27777/TCP)', protocol: 'TCP', localPort: '27777', profile: 'Private' },
            { displayName: 'ServerForge - sat (27777/UDP)', protocol: 'UDP', localPort: '27777', profile: 'Private' },
            { displayName: 'ServerForge - sat (25578/TCP)', protocol: 'TCP', localPort: '25578', profile: 'Private' },
          ],
          appBlockRules: [],
        }),
        stderr: '',
        exitCode: 0,
      };
    });

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('ipify.org') || url.includes('icanhazip.com')) {
        return new Response('86.169.37.0', { status: 200 });
      }
      if (url.includes('check-host.net/check-tcp')) {
        return new Response(JSON.stringify({ ok: 1, request_id: 'req-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('check-host.net/check-result/req-123')) {
        return new Response(
          JSON.stringify({
            'uk1.node.check-host.net': [{ time: 0.021, address: '86.169.37.0' }],
            'de1.node.check-host.net': [{ time: 0.035, address: '86.169.37.0' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      fetchImpl: mockFetch,
      detectDuckDnsDomainsImpl: async () => [],
      detectLanIpImpl: () => currentLanIp,
      firewallExecImpl: mockExec,
      platformOverride: 'win32',
      probePollDelayMs: 0,
    });
    apps.push(sf);

    // Setup admin auth
    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password1234' },
    });
    const cookie = setupRes.headers['set-cookie'] as string;
    const headers = { cookie };

    // Deploy Satisfactory with custom ports 27777 & 25578
    const sat = sf.orchestrator.createInstance({
      name: 'Satisfactory Main',
      gameId: 'satisfactory',
      ports: { game: 27777, reliable: 25578 },
      config: {},
      startImmediately: false,
    });
    // Deploy Minecraft (has internalOnly RCON 25575)
    sf.orchestrator.createInstance({
      name: 'Minecraft SMP',
      gameId: 'minecraft',
      ports: { game: 25565, rcon: 25575 },
      config: {},
      startImmediately: false,
    });

    sf.db.saveSettings({ hostRamReserveGb: 1, maxConcurrentServers: 4 }, '127.0.0.1');
    sf.telemetry.getMemorySnapshot = async () => ({ totalGb: 32, usedGb: 8, freeGb: 24 });

    await sf.orchestrator.startInstance(sat.id, { temporary: false });

    // 1. Network Guide (#49)
    const guideRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${sat.id}/network-guide`,
      headers,
    });
    expect(guideRes.statusCode).toBe(200);
    const guide = guideRes.json();
    expect(guide.lanIp).toBe('192.168.1.96');
    expect(guide.copyableRouterText).toContain('External 27777 -> Internal 27777 | Protocol: TCP');
    expect(guide.copyableRouterText).toContain('External 27777 -> Internal 27777 | Protocol: UDP');
    expect(guide.copyableRouterText).toContain('External 25578 -> Internal 25578 | Protocol: TCP');

    // 2. Consolidated Port Map (#49)
    const mapRes = await sf.app.inject({
      method: 'GET',
      url: '/api/network/port-map',
      headers,
    });
    expect(mapRes.statusCode).toBe(200);
    const mapBody = mapRes.json();
    expect(
      mapBody.entries.some((e: { port: number; internalOnly: boolean }) => e.port === 25575 && e.internalOnly)
    ).toBe(true);

    // 3. Full 5-hop External Connectivity Check (#51) — all green!
    const checkRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${sat.id}/network-check`,
      headers,
      payload: {},
    });
    expect(checkRes.statusCode).toBe(200);
    const report = checkRes.json();
    expect(report.overallStatus).toBe('pass');
    expect(report.hops).toHaveLength(5);
    expect(report.hops.every((h: { status: string }) => h.status === 'pass')).toBe(true);
    expect(report.wanProbes.every((w: { status: string }) => w.status === 'open')).toBe(true);

    // 4. Simulate DHCP LAN IP drift (192.168.1.96 -> 192.168.1.142) and re-check
    currentLanIp = '192.168.1.142';
    await sf.network.refresh(true);
    const driftRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${sat.id}/network-check`,
      headers,
      payload: {},
    });
    const driftReport = driftRes.json();
    const lanHop = driftReport.hops.find((h: { id: string }) => h.id === 'lan_ip');
    expect(lanHop.status).toBe('warn');
    expect(lanHop.summary).toContain('192.168.1.96');
    expect(lanHop.summary).toContain('192.168.1.142');

    // 5. Debug report includes Network & Port Exposure Summary
    const debugRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${sat.id}/debug-report`,
      headers,
    });
    expect(debugRes.statusCode).toBe(200);
    expect(debugRes.json().markdown).toContain('## Network & Port Exposure Summary');
    expect(debugRes.json().markdown).toContain('27777/BOTH');

    // 6. Stop + reassign port -> triggers automatic stale firewall rule cleanup!
    await sf.orchestrator.stopInstance(sat.id, 'admin', 'web', 'Port change');
    const prevCleanups = removedSlugs.length;
    sf.orchestrator.updateInstanceConfig(sat.id, { ports: { game: 27779, reliable: 25578 } });
    // Wait a tick for async best-effort cleanup
    await new Promise((r) => setTimeout(r, 30));
    expect(removedSlugs.length).toBeGreaterThan(prevCleanups);

    // 7. Delete instance -> triggers automatic firewall rule cleanup!
    const beforeDeleteCleanups = removedSlugs.length;
    await sf.orchestrator.deleteInstance(sat.id, 'admin');
    expect(removedSlugs.length).toBeGreaterThan(beforeDeleteCleanups);
  }, 15_000);

  it('handles non-admin Windows UAC fallback to manual .ps1 export and distinguishes Public vs Private profiles (#53)', async () => {
    const tmpDir = makeTempDir();
    tempDirs.push(tmpDir);
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), tmpDir);
    const satTpl = catalog.getTemplate('satisfactory')!;
    const satInst = makeTestInstance();

    // 1. Non-admin where UAC elevation is denied/cancelled -> returns method: 'manual' with downloadable .ps1 script
    let uacExitCode = 1;
    let profileCategory: 'Public' | 'Private' = 'Public';
    let uacApplied = false;
    const execCalls: string[] = [];

    const mockExec = vi.fn(async (_file: string, args: string[]) => {
      const encIdx = args.indexOf('-EncodedCommand');
      const decoded =
        encIdx >= 0 && args[encIdx + 1] ? Buffer.from(args[encIdx + 1], 'base64').toString('utf16le') : args.join(' ');
      execCalls.push(decoded);

      if (decoded.includes('-Verb RunAs')) {
        if (uacExitCode === 0) uacApplied = true;
        return {
          stdout: '',
          stderr: uacExitCode === 0 ? '' : 'Access is denied. The operation was canceled by the user.',
          exitCode: uacExitCode,
        };
      }
      return {
        stdout: JSON.stringify({
          isAdmin: false,
          profileCategory,
          profileName: 'Home Wi-Fi',
          allowRules: uacApplied
            ? [
                { displayName: 'SF TCP 27777', protocol: 'TCP', localPort: '27777', profile: 'Private' },
                { displayName: 'SF UDP 27777', protocol: 'UDP', localPort: '27777', profile: 'Private' },
                { displayName: 'SF TCP 25578', protocol: 'TCP', localPort: '25578', profile: 'Private' },
              ]
            : [],
          appBlockRules: [],
        }),
        stderr: '',
        exitCode: 0,
      };
    });

    const fwService = new FirewallService({
      platform: 'win32',
      tmpDir,
      execImpl: mockExec,
    });

    const manualFallback = await fwService.applyInstanceRules(satInst, satTpl, { switchProfileToPrivate: true });
    expect(manualFallback.ok).toBe(false);
    expect(manualFallback.method).toBe('manual');
    expect(manualFallback.message).toMatch(/Administrator|PowerShell/i);
    expect(manualFallback.status.isAdmin).toBe(false);
    expect(manualFallback.status.publicProfileWarning).toBe(true);
    expect(manualFallback.status.scriptFilename).toMatch(/\.ps1$/);
    expect(manualFallback.status.scriptContent).toContain('-Profile Private -Action Allow');
    expect(manualFallback.status.scriptContent).toContain('-LocalPort 27777');
    expect(manualFallback.status.scriptContent).toContain('-LocalPort 25578');
    // Temp .ps1 file must be cleaned up after UAC attempt
    const leftoverTempScripts = fs.readdirSync(tmpDir).filter((f) => f.startsWith('sf-fw-') && f.endsWith('.ps1'));
    expect(leftoverTempScripts).toHaveLength(0);

    // 2. Non-admin where UAC succeeds and profile is Private -> method: 'uac' and no Public profile warning
    uacExitCode = 0;
    profileCategory = 'Private';
    const uacSuccess = await fwService.applyInstanceRules(satInst, satTpl);
    expect(uacSuccess.ok).toBe(true);
    expect(uacSuccess.method).toBe('uac');
    expect(uacSuccess.status.publicProfileWarning).toBe(false);
    expect(uacSuccess.status.networkProfile).toBe('Private');
    expect(execCalls.some((c) => c.includes('-Verb RunAs'))).toBe(true);
  });

  it('scopes Windows Firewall rules to exact server .exe (-Program) + external ports, suppresses Private popups safely, and blocks path injection (v1.8.3)', () => {
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const palTpl = catalog.getTemplate('palworld')!;
    const palInst = makeTestInstance({
      slug: 'palworld-main',
      name: 'Palworld Main',
      gameId: 'palworld',
      ports: { game: 8211, query: 27015, rest: 8212, rcon: 25575 },
    });

    // Strict Windows .exe validation rejects injection attempts and non-.exe paths
    expect(
      sanitizeWindowsExecutablePath(
        'C:\\ServerForge\\servers\\pal\\Pal\\Binaries\\Win64\\PalServer-Win64-Shipping-Cmd.exe'
      )
    ).toBe('C:\\ServerForge\\servers\\pal\\Pal\\Binaries\\Win64\\PalServer-Win64-Shipping-Cmd.exe');
    expect(sanitizeWindowsExecutablePath('C:\\bad;calc.exe')).toBeNull();
    expect(sanitizeWindowsExecutablePath('C:\\$(whoami)\\app.exe')).toBeNull();
    expect(sanitizeWindowsExecutablePath('C:\\ServerForge\\script.ps1')).toBeNull();
    expect(sanitizeWindowsExecutablePath('/usr/bin/java')).toBeNull();

    const exePath = 'C:\\ServerForge\\servers\\pal\\Pal\\Binaries\\Win64\\PalServer-Win64-Shipping-Cmd.exe';
    const script = buildWindowsFirewallScript(palInst, palTpl, {
      programPath: exePath,
      suppressPopups: true,
    });

    const scriptLines = script.split(/\r?\n/);
    const allowLines = scriptLines.filter((l) => l.includes('-Action Allow'));
    const blockLines = scriptLines.filter((l) => l.includes('-Action Block'));

    // Strictly Private profile, exact -Program + -LocalPort, popups silenced without disabling Firewall
    expect(script).toContain('Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False');
    expect(script).not.toContain('-Enabled False');
    expect(allowLines.some((l) => l.includes('-Profile Public') || l.includes('-Profile Any'))).toBe(false);
    expect(script).toContain(`-Program '${exePath}' -Protocol UDP -LocalPort 8211 -Profile Private -Action Allow`);
    expect(script).toContain(`-Program '${exePath}' -Protocol UDP -LocalPort 27015 -Profile Private -Action Allow`);
    // Exact-path stale Block rule cleanup
    expect(script).toContain(`$_.Program -eq '${exePath}'`);
    expect(script).toContain(
      `ForEach-Object { Get-NetFirewallRule -AssociatedNetFirewallApplicationFilter $_ -ErrorAction SilentlyContinue }`
    );
    expect(script).toContain(`$_.Direction -eq 'Inbound' -and $_.Action -eq 'Block'`);
    // Internal RCON & REST ports are STILL never opened and explicitly Blocked inbound
    expect(allowLines.some((l) => l.includes('8212') || l.includes('25575'))).toBe(false);
    expect(blockLines.some((l) => l.includes('-Protocol TCP -LocalPort 8212') && l.includes('-Profile Any'))).toBe(
      true
    );
    expect(blockLines.some((l) => l.includes('-Protocol TCP -LocalPort 25575') && l.includes('-Profile Any'))).toBe(
      true
    );
    // Command-injection safety preserved on all executable lines
    const execLines = script
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.trim().startsWith('#'))
      .join('\n');
    expect(execLines).not.toContain(';');
    expect(execLines).not.toContain('$(');
  });

  it('auto-applies program-scoped rules silently before launch when elevated, and never triggers surprise UAC when non-admin (v1.8.3)', async () => {
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const satTpl = catalog.getTemplate('satisfactory')!;
    const satInst = makeTestInstance();
    const exePath = 'C:\\ServerForge\\servers\\sat\\Engine\\Binaries\\Win64\\FactoryServer-Win64-Shipping-Cmd.exe';

    // 1. Standard non-Admin user -> MUST NOT trigger UAC (-Verb RunAs), logs clean guidance
    const stdCalls: string[] = [];
    const stdLogs: string[] = [];
    const stdFw = new FirewallService({
      platform: 'win32',
      tmpDir: makeTempDir(),
      execImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        stdCalls.push(decoded);
        return {
          stdout: JSON.stringify({
            isAdmin: false,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: 'True',
            allowRules: [],
            appBlockRules: [],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    });
    const stdRes = await stdFw.ensurePreLaunchRules(satInst, satTpl, exePath, (l) => stdLogs.push(l));
    expect(stdRes).toEqual({ applied: false, skippedReason: 'not_admin' });
    expect(stdCalls.some((c) => c.includes('-Verb RunAs'))).toBe(false);
    expect(stdLogs.some((l) => l.includes('Network & Firewall tab'))).toBe(true);

    // 2. Elevated Admin -> silently applies -Program + -LocalPort + NotifyOnListen False before spawn
    const adminCalls: string[] = [];
    const adminLogs: string[] = [];
    let appliedYet = false;
    const adminFw = new FirewallService({
      platform: 'win32',
      tmpDir: makeTempDir(),
      execImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        adminCalls.push(decoded);
        if (decoded.includes('New-NetFirewallRule')) {
          appliedYet = true;
          return { stdout: '[ServerForge] OK', stderr: '', exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({
            isAdmin: true,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: appliedYet ? 'False' : 'True',
            allowRules: appliedYet
              ? [
                  { displayName: 'SF TCP 27777', protocol: 'TCP', localPort: '27777', profile: 'Private' },
                  { displayName: 'SF UDP 27777', protocol: 'UDP', localPort: '27777', profile: 'Private' },
                  { displayName: 'SF TCP 25578', protocol: 'TCP', localPort: '25578', profile: 'Private' },
                ]
              : [],
            appBlockRules: [],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    });

    const firstBoot = await adminFw.ensurePreLaunchRules(satInst, satTpl, exePath, (l) => adminLogs.push(l));
    expect(firstBoot).toEqual({ applied: true });
    expect(adminCalls.some((c) => c.includes(`-Program '${exePath}'`))).toBe(true);
    expect(
      adminCalls.some((c) => c.includes('Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False'))
    ).toBe(true);
    expect(adminCalls.some((c) => c.includes('-Verb RunAs'))).toBe(false);
    expect(adminLogs.some((l) => l.includes('Applied least-privilege Private-profile rules'))).toBe(true);

    // 3. Second boot -> already configured, skips applying again
    const callsBeforeSecond = adminCalls.length;
    const secondBoot = await adminFw.ensurePreLaunchRules(satInst, satTpl, exePath, (l) => adminLogs.push(l));
    expect(secondBoot).toEqual({ applied: false, skippedReason: 'already_configured' });
    expect(adminCalls.slice(callsBeforeSecond).some((c) => c.includes('New-NetFirewallRule'))).toBe(false);

    // 4. Null executable path (e.g. custom .bat wrapper) still applies port-scoped Private rules + popup silence when elevated
    appliedYet = false;
    const wrapperRes = await adminFw.ensurePreLaunchRules(satInst, satTpl, null, (l) => adminLogs.push(l));
    expect(wrapperRes).toEqual({ applied: true });
  });

  it('silences Private-profile popups on elevated Windows startup without opening any ports or triggering UAC (v1.8.3)', async () => {
    // 1. Standard user -> skips with zero writes and zero UAC
    const stdScripts: string[] = [];
    const stdFw = new FirewallService({
      platform: 'win32',
      tmpDir: makeTempDir(),
      execImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        stdScripts.push(decoded);
        return { stdout: JSON.stringify({ isAdmin: false, notifyOnListen: 'True' }), stderr: '', exitCode: 0 };
      },
    });
    expect(await stdFw.ensurePrivatePopupsSilenced()).toEqual({ applied: false, skippedReason: 'not_admin' });
    expect(stdScripts.some((s) => s.includes('Set-NetFirewallProfile'))).toBe(false);
    expect(stdScripts.some((s) => s.includes('-Verb RunAs'))).toBe(false);

    // 2. Elevated admin -> sets Private NotifyOnListen False without creating any Allow rule
    let silenced = false;
    const adminScripts: string[] = [];
    const logs: string[] = [];
    const adminFw = new FirewallService({
      platform: 'win32',
      tmpDir: makeTempDir(),
      execImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        adminScripts.push(decoded);
        if (decoded.includes('Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False')) {
          silenced = true;
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({ isAdmin: true, notifyOnListen: silenced ? 'False' : 'True' }),
          stderr: '',
          exitCode: 0,
        };
      },
    });
    expect(await adminFw.ensurePrivatePopupsSilenced((l) => logs.push(l))).toEqual({ applied: true });
    expect(
      adminScripts.some((s) =>
        s.includes('Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False')
      )
    ).toBe(true);
    expect(adminScripts.some((s) => s.includes('New-NetFirewallRule'))).toBe(false);
    expect(logs.some((l) => l.includes('Silenced interactive Windows Firewall desktop popups'))).toBe(true);

    // 3. Already silenced -> fast skip
    expect(await adminFw.ensurePrivatePopupsSilenced()).toEqual({ applied: false, skippedReason: 'already_silenced' });
  });

  it('invokes NativeProcessRuntimeAdapter beforeSpawnHook right before spawning native server process (v1.8.3)', async () => {
    const toolsDir = makeTempDir();
    const instanceDir = makeTempDir();
    const serverDir = path.join(instanceDir, 'server');
    fs.mkdirSync(serverDir, { recursive: true });

    const adapter = new NativeProcessRuntimeAdapter(toolsDir, new QueryService());
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const baseTpl = catalog.getTemplate('satisfactory')!;

    // Create a minimal cross-platform runnable script using node (`process.execPath`) so spawn succeeds on Linux CI
    const hookOrder: string[] = [];
    let observedExe: string | null = null;
    adapter.setBeforeSpawnHook(async (_inst, _tpl, exePath) => {
      observedExe = exePath;
      hookOrder.push('beforeSpawnHook');
    });

    const scriptFile = path.join(serverDir, 'dummy-server.mjs');
    fs.writeFileSync(scriptFile, 'setTimeout(() => process.exit(0), 250);\n', 'utf8');

    const inst = makeTestInstance({
      id: 'inst-hook-1',
      slug: 'hook-test',
      externalDir: serverDir,
      launchScript: null,
    });
    const fakeTpl = {
      ...baseTpl,
      runtimes: {
        ...baseTpl.runtimes,
        native: {
          ...baseTpl.runtimes.native!,
          installer: 'custom' as const,
          executableWindows: process.execPath,
          executableLinux: process.execPath,
          argsTemplate: scriptFile,
        },
      },
    };

    const logs: string[] = [];
    const res = await adapter.start(
      inst,
      fakeTpl,
      instanceDir,
      (line) => {
        logs.push(line);
        if (line.includes('[Native] Spawning:')) hookOrder.push('spawn');
      },
      () => {}
    );
    expect(res.externalId).toBeTruthy();
    expect(observedExe).toBe(process.execPath);
    expect(hookOrder.slice(0, 2)).toEqual(['beforeSpawnHook', 'spawn']);
    await adapter.stop(inst, fakeTpl, () => {});
  });

  it('preserves explicit bundled java executable for firewall rules even when global JAVA_HOME is set', async () => {
    const toolsDir = makeTempDir();
    const instanceDir = makeTempDir();
    const serverDir = path.join(instanceDir, 'server');
    const bundledJavaDir = path.join(serverDir, 'jre64', 'bin');
    const fakeGlobalJdkDir = path.join(makeTempDir(), 'bin');
    fs.mkdirSync(bundledJavaDir, { recursive: true });
    fs.mkdirSync(fakeGlobalJdkDir, { recursive: true });

    const javaBinName = process.platform === 'win32' ? 'java.exe' : 'java';
    const bundledJava = path.join(bundledJavaDir, javaBinName);
    const globalJava = path.join(fakeGlobalJdkDir, javaBinName);
    fs.copyFileSync(process.execPath, bundledJava);
    fs.writeFileSync(globalJava, 'placeholder', 'utf8');

    const scriptFile = path.join(serverDir, 'dummy-pz.mjs');
    fs.writeFileSync(scriptFile, 'setTimeout(() => process.exit(0), 250);\n', 'utf8');

    const adapter = new NativeProcessRuntimeAdapter(toolsDir, new QueryService());
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const baseTpl = catalog.getTemplate('project-zomboid')!;

    let observedExe: string | null = null;
    adapter.setBeforeSpawnHook(async (_inst, _tpl, exePath) => {
      observedExe = exePath;
    });

    const inst = makeTestInstance({
      id: 'inst-pz-fw',
      gameId: 'project-zomboid',
      slug: 'pz-fw-test',
      externalDir: serverDir,
      launchScript: null,
      ports: { game: 16261, udp: 16262, rcon: 27015 },
    });
    const fakeTpl = {
      ...baseTpl,
      runtimes: {
        ...baseTpl.runtimes,
        native: {
          ...baseTpl.runtimes.native!,
          installer: 'custom' as const,
          executableWindows: bundledJava,
          executableLinux: bundledJava,
          argsTemplate: scriptFile,
          envTemplate: {
            JAVA_HOME: path.dirname(fakeGlobalJdkDir),
          },
        },
      },
    };

    const res = await adapter.start(
      inst,
      fakeTpl,
      instanceDir,
      () => {},
      () => {}
    );
    expect(res.externalId).toBeTruthy();
    expect(observedExe).toBe(path.resolve(bundledJava));
    expect(observedExe).not.toBe(path.resolve(globalJava));
    await adapter.stop(inst, fakeTpl, () => {});
  });

  it('forwards suppressFirewallPopups through /api/instances/:id/firewall endpoints (v1.8.3)', async () => {
    const dataDir = makeTempDir();
    const appliedScripts: string[] = [];
    let notifyFlag = 'True';
    let rulesApplied = false;

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'win32',
      firewallExecImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        if (decoded.includes('New-NetFirewallRule')) {
          rulesApplied = true;
          appliedScripts.push(decoded);
          if (decoded.includes('NotifyOnListen False')) notifyFlag = 'False';
          return { stdout: '[ServerForge] OK', stderr: '', exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({
            isAdmin: true,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: notifyFlag,
            allowRules: rulesApplied
              ? [
                  { displayName: 'SF TCP 27777', protocol: 'TCP', localPort: '27777', profile: 'Private' },
                  { displayName: 'SF UDP 27777', protocol: 'UDP', localPort: '27777', profile: 'Private' },
                  { displayName: 'SF TCP 25578', protocol: 'TCP', localPort: '25578', profile: 'Private' },
                ]
              : [],
            appBlockRules: [],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    });
    apps.push(sf);

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password1234' },
    });
    const headers = { cookie: setupRes.headers['set-cookie'] as string };

    const sat = sf.orchestrator.createInstance({
      name: 'Satisfactory FW API',
      gameId: 'satisfactory',
      ports: { game: 27777, reliable: 25578 },
      config: {},
      startImmediately: false,
    });

    // GET /firewall exposes notifyOnListenEnabled = true initially
    const getRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${sat.id}/firewall`,
      headers,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().notifyOnListenEnabled).toBe(true);

    // POST /firewall/apply with suppressFirewallPopups: false omits NotifyOnListen False
    const noSuppressRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${sat.id}/firewall/apply`,
      headers,
      payload: { switchProfileToPrivate: false, suppressFirewallPopups: false },
    });
    expect(noSuppressRes.statusCode).toBe(200);
    expect(noSuppressRes.json().ok).toBe(true);
    expect(appliedScripts[0]).not.toContain('NotifyOnListen False');

    // POST /firewall/apply with default suppressFirewallPopups (true) emits NotifyOnListen False
    const suppressRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${sat.id}/firewall/apply`,
      headers,
      payload: { switchProfileToPrivate: false },
    });
    expect(suppressRes.statusCode).toBe(200);
    expect(suppressRes.json().ok).toBe(true);
    expect(suppressRes.json().status.notifyOnListenEnabled).toBe(false);
    expect(appliedScripts[1]).toContain('Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False');
  });

  it('uses fast bulk PortFilter probe, scopes Allow rules by program, detects Docker backend blocks, and flags mirrored conflict in Hop 1', async () => {
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const facTpl = catalog.getTemplate('factorio')!;
    const facDocker = makeTestInstance({
      slug: 'factorio-docker',
      name: 'Factorio Docker',
      gameId: 'factorio',
      runtime: 'docker',
      ports: { game: 34197, rcon: 27015 },
    });

    // Program-scoping helpers distinguish Docker Desktop backend vs stale Native binaries
    expect(ruleAppliesToInstanceProgram('C:\\Games\\Factorio\\bin\\x64\\factorio.exe', 'docker', null)).toBe(false);
    expect(
      ruleAppliesToInstanceProgram(
        'C:\\Program Files\\Docker\\Docker\\resources\\com.docker.backend.exe',
        'docker',
        null
      )
    ).toBe(true);
    expect(
      ruleAppliesToInstanceProgram('C:\\Program Files\\Docker\\Docker\\resources\\vpnkit.exe', 'docker', null)
    ).toBe(true);
    expect(
      ruleAppliesToInstanceProgram(
        'C:\\Program Files\\Docker\\Docker\\resources\\com.docker.backend.exe',
        'native',
        'C:\\Games\\Factorio\\bin\\x64\\factorio.exe'
      )
    ).toBe(false);
    expect(ruleAppliesToInstanceProgram('Any', 'docker', null)).toBe(true);

    // Build script cleans Docker backend Block rules, uses -Profiles Private on Hyper-V, and has zero ; or $(
    const dockerFwScript = buildWindowsFirewallScript(facDocker, facTpl);
    expect(dockerFwScript).toContain('com.docker.backend.exe');
    expect(dockerFwScript).toContain('vpnkit.exe');
    expect(dockerFwScript).toContain('-Profiles Private -Action Allow');
    const dockerExecLines = dockerFwScript
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.trim().startsWith('#'))
      .join('\n');
    expect(dockerExecLines).not.toContain(';');
    expect(dockerExecLines).not.toContain('$(');

    // Fast bulk WMI inspect script + stale Native Allow ignored + com.docker.backend Block detected
    let capturedInspectScript = '';
    const fwStale = new FirewallService({
      platform: 'win32',
      execImpl: async (_file, args) => {
        const encIdx = args.indexOf('-EncodedCommand');
        capturedInspectScript = Buffer.from(args[encIdx + 1] ?? '', 'base64').toString('utf16le');
        return {
          stdout: JSON.stringify({
            isAdmin: true,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: 'False',
            allowRules: [
              {
                displayName: 'Old Native Factorio',
                protocol: 'UDP',
                localPort: '34197',
                profile: 'Private',
                program: 'C:\\Games\\Factorio\\bin\\x64\\factorio.exe',
              },
            ],
            appBlockRules: [{ displayName: 'Docker Desktop Backend Block', profile: 'Private' }],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    });
    const staleStatus = await fwStale.inspectInstance(facDocker, facTpl);
    expect(capturedInspectScript).toContain('Get-NetFirewallPortFilter -PolicyStore ActiveStore');
    expect(capturedInspectScript).toContain('Get-NetFirewallApplicationFilter -PolicyStore $store');
    expect(capturedInspectScript).not.toContain('foreach ($rule in $inboundAllow)');
    expect(capturedInspectScript).toContain(
      "'com.docker.backend','vpnkit','wslrelay','Docker Desktop','com.docker.proxy'"
    );
    expect(capturedInspectScript).toContain('LocalNetwork');
    const staleGamePort = staleStatus.ports.find((p) => p.key === 'game')!;
    expect(staleGamePort.udpAllowed).toBe(false);
    expect(staleGamePort.blockedByAppRule).toBe(true);
    expect(staleStatus.appBlockWarnings[0]).toContain('Docker Desktop Backend Block');

    // Valid Docker backend Allow rule satisfies Docker inspection
    const fwDockerAllowed = new FirewallService({
      platform: 'win32',
      execImpl: async () => ({
        stdout: JSON.stringify({
          isAdmin: true,
          profileCategory: 'Private',
          profileName: 'Home Ethernet',
          notifyOnListen: 'False',
          allowRules: [
            {
              displayName: 'Docker Desktop Backend',
              protocol: 'UDP',
              localPort: '34197',
              profile: 'Private',
              program: 'C:\\Program Files\\Docker\\Docker\\resources\\com.docker.backend.exe',
            },
          ],
          appBlockRules: [],
        }),
        stderr: '',
        exitCode: 0,
      }),
    });
    const allowedStatus = await fwDockerAllowed.inspectInstance(facDocker, facTpl);
    expect(allowedStatus.ports.find((p) => p.key === 'game')?.udpAllowed).toBe(true);

    // Hop 1 fails with fix_docker_networking when Windows Docker sockets are missing and .wslconfig has mirrored mode
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    const wslCfg = path.join(dataDir, '.wslconfig');
    fs.writeFileSync(wslCfg, '[wsl2]\nnetworkingMode=mirrored\n', 'utf8');

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'win32',
      discordToken: '',
      dockerSetupOptions: { wslConfigPath: wslCfg },
      firewallExecImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        if (decoded.includes('Get-NetTCPConnection -State Listen')) {
          return { stdout: '[]', stderr: '', exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({
            isAdmin: true,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: 'False',
            allowRules: [
              { displayName: 'ServerForge - fac (34197/UDP)', protocol: 'UDP', localPort: '34197', profile: 'Private' },
            ],
            appBlockRules: [],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
      fetchImpl: async () => new Response('86.169.37.0', { status: 200 }),
    });
    apps.push(sf);
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password1234' },
    });
    const headers = { cookie: setupRes.headers['set-cookie'] as string };

    const facCreated = sf.orchestrator.createInstance({
      name: 'Factorio Hop1 Test',
      gameId: 'factorio',
      runtime: 'docker',
      ports: { game: 34197, rcon: 27015 },
      config: {},
      startImmediately: false,
    });
    const facRunning = await sf.orchestrator.startInstance(facCreated.id, {
      temporary: false,
      requestedBy: 'admin',
      source: 'web',
    });

    const checkRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${facRunning.id}/network-check`,
      headers,
    });
    expect(checkRes.statusCode).toBe(200);
    const hop1 = (
      checkRes.json().hops as Array<{ id: string; status: string; actionId?: string; summary: string }>
    ).find((h) => h.id === 'process_bind')!;
    expect(hop1.status).toBe('fail');
    expect(hop1.actionId).toBe('fix_docker_networking');
    expect(hop1.summary).toContain('mirrored');
    expect(hop1.summary).toContain('34197/UDP');
  });

  it('cleans expanded Docker/WSL binaries & DisplayName blocks safely and flags Public-profile Docker blocks while ignoring ServerForge internal block rules', async () => {
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const mcTpl = catalog.getTemplate('minecraft')!;
    const mcDocker = makeTestInstance({
      slug: 'atm10-docker',
      name: 'ATM10 Docker',
      gameId: 'minecraft',
      runtime: 'docker',
      ports: { game: 25565, rcon: 25575 },
    });

    const script = buildWindowsFirewallScript(mcDocker, mcTpl, { suppressPopups: true });
    const execLines = script
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));

    expect(script).toContain('Set-NetFirewallProfile -Profile Domain,Private,Public -NotifyOnListen False');
    for (const exe of [
      'com.docker.backend.exe',
      'vpnkit.exe',
      'wslrelay.exe',
      'Docker Desktop.exe',
      'com.docker.proxy.exe',
    ]) {
      expect(script).toContain(exe);
    }
    expect(script).toContain("$_.DisplayName -notlike 'ServerForge - * BLOCK Internal*'");
    expect(script).toContain("$_.DisplayName -ilike '*wslrelay*'");
    expect(script).toContain("$_.DisplayName -ilike '*Docker Desktop*'");
    expect(execLines.some((l) => l.includes(';') || l.includes('$('))).toBe(false);

    const allowLines = execLines.filter((l) => l.includes('-Action Allow'));
    expect(allowLines.length).toBeGreaterThan(0);
    expect(
      allowLines.every((l) =>
        l.includes('New-NetFirewallHyperVRule') ? l.includes('-Profiles Private') : l.includes('-Profile Private')
      )
    ).toBe(true);
    expect(
      allowLines.some(
        (l) =>
          l.includes('-Profile Public') ||
          l.includes('-Profile Any') ||
          l.includes('-Profiles Public') ||
          l.includes('-Profiles Any')
      )
    ).toBe(false);

    expect(
      ruleAppliesToInstanceProgram('C:\\Program Files\\Docker\\Docker\\resources\\wslrelay.exe', 'docker', null)
    ).toBe(true);
    expect(ruleAppliesToInstanceProgram('C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe', 'docker', null)).toBe(
      true
    );
    expect(
      ruleAppliesToInstanceProgram('C:\\Program Files\\Docker\\Docker\\resources\\com.docker.proxy.exe', 'docker', null)
    ).toBe(true);

    const fw = new FirewallService({
      platform: 'win32',
      execImpl: async () => ({
        stdout: JSON.stringify({
          isAdmin: true,
          profileCategory: 'Private',
          profileName: 'Home Ethernet',
          notifyOnListen: 'False',
          allowRules: [
            {
              displayName: 'ServerForge - atm10-docker (25565/TCP)',
              protocol: 'TCP',
              localPort: '25565',
              profile: 'Private',
              program: 'C:\\Program Files\\Docker\\Docker\\resources\\wslrelay.exe',
            },
          ],
          appBlockRules: [
            { displayName: 'wslrelay block', profile: 'Public' },
            { displayName: 'ServerForge - atm10-docker BLOCK Internal (25575/TCP)', profile: 'Any' },
          ],
        }),
        stderr: '',
        exitCode: 0,
      }),
    });

    const status = await fw.inspectInstance(mcDocker, mcTpl);
    expect(status.appBlockWarnings).toHaveLength(1);
    expect(status.appBlockWarnings[0]).toContain('wslrelay block');
    expect(status.appBlockWarnings[0]).toContain('Public');
    expect(status.appBlockWarnings[0]).not.toContain('BLOCK Internal');
    expect(status.ports.find((p) => p.key === 'game')?.blockedByAppRule).toBe(true);
    expect(status.ports.find((p) => p.key === 'game')?.tcpAllowed).toBe(true);
  });

  it('parses ActiveStore policy restrictions & secondary Public adapters and surfaces them cleanly in Hop 2', async () => {
    const parsed = parseWindowsFirewallProbeOutput(
      JSON.stringify({
        isAdmin: true,
        profileCategory: 'Private',
        profileName: 'Ethernet',
        notifyOnListen: 'False',
        allowLocalFirewallRules: 'False',
        allowInboundRules: 'False',
        otherPublicAdapters: ['Guest Wi-Fi (Wi-Fi 2)'],
        allowRules: [],
        appBlockRules: [],
      })
    );
    expect(parsed.allowLocalFirewallRules).toBe(false);
    expect(parsed.allowInboundRules).toBe(false);
    expect(parsed.otherPublicAdapters).toEqual(['Guest Wi-Fi (Wi-Fi 2)']);

    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const mcTpl = catalog.getTemplate('minecraft')!;
    const mcDocker = makeTestInstance({
      slug: 'mc-policy',
      name: 'MC Policy',
      gameId: 'minecraft',
      runtime: 'docker',
      ports: { game: 25565, rcon: 25575 },
    });

    const fw = new FirewallService({
      platform: 'win32',
      execImpl: async () => ({
        stdout: JSON.stringify({
          isAdmin: true,
          profileCategory: 'Private',
          profileName: 'Ethernet',
          notifyOnListen: 'False',
          allowLocalFirewallRules: 'False',
          allowInboundRules: 'False',
          otherPublicAdapters: ['Guest Wi-Fi (Wi-Fi 2)'],
          allowRules: [],
          appBlockRules: [],
        }),
        stderr: '',
        exitCode: 0,
      }),
    });
    const inspected = await fw.inspectInstance(mcDocker, mcTpl);
    expect(inspected.policyWarnings).toHaveLength(3);
    expect(inspected.policyWarnings?.[0]).toContain('AllowLocalFirewallRules=False');
    expect(inspected.policyWarnings?.[1]).toContain('Block all incoming connections');
    expect(inspected.policyWarnings?.[2]).toContain('Guest Wi-Fi (Wi-Fi 2)');

    let probeState: 'allow_local_false' | 'shields_up' | 'secondary_public' = 'allow_local_false';
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'win32',
      discordToken: '',
      firewallExecImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        if (decoded.includes('Get-NetTCPConnection -State Listen')) {
          return {
            stdout: JSON.stringify([
              { protocol: 'tcp', localAddress: '0.0.0.0', localPort: 25565, owningProcess: 'com.docker.backend' },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        return {
          stdout: JSON.stringify({
            isAdmin: true,
            profileCategory: 'Private',
            profileName: 'Ethernet',
            notifyOnListen: 'False',
            allowLocalFirewallRules: probeState === 'allow_local_false' ? 'False' : 'True',
            allowInboundRules: probeState === 'shields_up' ? 'False' : 'True',
            otherPublicAdapters: probeState === 'secondary_public' ? ['Guest Wi-Fi (Wi-Fi 2)'] : [],
            allowRules: [
              {
                displayName: 'ServerForge - mc-policy-hop2 (25565/TCP)',
                protocol: 'TCP',
                localPort: '25565',
                profile: 'Private',
                program: 'Any',
              },
            ],
            appBlockRules: [],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
      fetchImpl: async () => new Response('86.169.37.0', { status: 200 }),
    });
    apps.push(sf);
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password1234' },
    });
    const headers = { cookie: setupRes.headers['set-cookie'] as string };
    const inst = sf.orchestrator.createInstance({
      name: 'MC Policy Hop2',
      gameId: 'minecraft',
      runtime: 'docker',
      ports: { game: 25565, rcon: 25575 },
      config: {},
      startImmediately: false,
    });
    const running = await sf.orchestrator.startInstance(inst.id, {
      temporary: false,
      requestedBy: 'admin',
      source: 'web',
    });

    const hop2For = async () => {
      const res = await sf.app.inject({ method: 'POST', url: `/api/instances/${running.id}/network-check`, headers });
      expect(res.statusCode).toBe(200);
      return (res.json().hops as Array<{ id: string; status: string; summary: string }>).find(
        (h) => h.id === 'firewall'
      )!;
    };

    const hLocal = await hop2For();
    expect(hLocal.status).toBe('fail');
    expect(hLocal.summary).toContain('AllowLocalFirewallRules=False');

    probeState = 'shields_up';
    const hShields = await hop2For();
    expect(hShields.status).toBe('fail');
    expect(hShields.summary).toContain('Block all incoming connections');

    probeState = 'secondary_public';
    const hWarn = await hop2For();
    expect(hWarn.status).toBe('warn');
    expect(hWarn.summary).toContain('Guest Wi-Fi (Wi-Fi 2)');
  });

  it('fails applyInstanceRules when post-apply ActiveStore inspection shows rules did not persist or Block/policy remains', async () => {
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), makeTempDir());
    const mcTpl = catalog.getTemplate('minecraft')!;
    const mcDocker = makeTestInstance({
      slug: 'mc-verify',
      name: 'MC Verify',
      gameId: 'minecraft',
      runtime: 'docker',
      ports: { game: 25565, rcon: 25575 },
    });

    // 1. Direct execution exits 0, yet ActiveStore still lacks allow rules
    const fwMissingAfter = new FirewallService({
      platform: 'win32',
      tmpDir: makeTempDir(),
      execImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        if (decoded.includes('New-NetFirewallRule')) {
          return { stdout: '[ServerForge] OK', stderr: '', exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({
            isAdmin: true,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: 'False',
            allowRules: [],
            appBlockRules: [],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    });
    const missingRes = await fwMissingAfter.applyInstanceRules(mcDocker, mcTpl);
    expect(missingRes.ok).toBe(false);
    expect(missingRes.method).toBe('direct');
    expect(missingRes.message).toMatch(/25565\/TCP.*missing or blocked in ActiveStore/i);

    // 2. Direct execution exits 0, yet Docker Inbound Block rule persists
    const fwPersistentBlock = new FirewallService({
      platform: 'win32',
      tmpDir: makeTempDir(),
      execImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        if (decoded.includes('New-NetFirewallRule')) {
          return { stdout: '[ServerForge] OK', stderr: '', exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({
            isAdmin: true,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: 'False',
            allowRules: [{ displayName: 'SF 25565', protocol: 'TCP', localPort: '25565', profile: 'Private' }],
            appBlockRules: [{ displayName: 'com.docker.backend block', profile: 'Public' }],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    });
    const blockRes = await fwPersistentBlock.applyInstanceRules(mcDocker, mcTpl);
    expect(blockRes.ok).toBe(false);
    expect(blockRes.method).toBe('direct');
    expect(blockRes.message).toContain('com.docker.backend block');

    // 3. UAC exits 0, yet AllowLocalFirewallRules=False ignores local rules
    const fwPolicyBlocked = new FirewallService({
      platform: 'win32',
      tmpDir: makeTempDir(),
      execImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        if (decoded.includes('-Verb RunAs')) {
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        return {
          stdout: JSON.stringify({
            isAdmin: false,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: 'False',
            allowLocalFirewallRules: 'False',
            allowRules: [],
            appBlockRules: [],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    });
    const policyRes = await fwPolicyBlocked.applyInstanceRules(mcDocker, mcTpl);
    expect(policyRes.ok).toBe(false);
    expect(policyRes.method).toBe('uac');
    expect(policyRes.message).toContain('AllowLocalFirewallRules=False');
  });

  it('sets actionId open_firewall on Hop 2 when appBlockWarnings are detected for a Docker server', async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'win32',
      discordToken: '',
      firewallExecImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        if (decoded.includes('Get-NetTCPConnection -State Listen')) {
          return {
            stdout: JSON.stringify([
              { protocol: 'tcp', localAddress: '0.0.0.0', localPort: 25565, owningProcess: 'com.docker.backend' },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        return {
          stdout: JSON.stringify({
            isAdmin: true,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: 'True',
            allowRules: [
              { displayName: 'Docker 25565', protocol: 'TCP', localPort: '25565', profile: 'Private', program: 'Any' },
            ],
            appBlockRules: [{ displayName: 'Docker Desktop Backend Block', profile: 'Public' }],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
      fetchImpl: async () => new Response('86.169.37.0', { status: 200 }),
    });
    apps.push(sf);
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password1234' },
    });
    const headers = { cookie: setupRes.headers['set-cookie'] as string };
    const created = sf.orchestrator.createInstance({
      name: 'ATM10 Block Action Test',
      gameId: 'minecraft',
      runtime: 'docker',
      ports: { game: 25565, rcon: 25575 },
      config: {},
      startImmediately: false,
    });
    const running = await sf.orchestrator.startInstance(created.id, {
      temporary: false,
      requestedBy: 'admin',
      source: 'web',
    });

    const checkRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${running.id}/network-check`,
      headers,
    });
    expect(checkRes.statusCode).toBe(200);
    const hop2 = (
      checkRes.json().hops as Array<{
        id: string;
        status: string;
        actionId?: string;
        summary: string;
        fixHint?: string;
      }>
    ).find((h) => h.id === 'firewall')!;
    expect(hop2.status).toBe('fail');
    expect(hop2.actionId).toBe('open_firewall');
    expect(hop2.summary).toContain('Docker Desktop Backend Block');
    expect(hop2.fixHint).toContain('Remove Block Rules & Open Ports');
  });

  it('records listening socket owningProcess in Hop 1 detail and warns when Windows Docker port is owned by non-Docker process', async () => {
    let socketOwner = 'com.docker.backend';
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'win32',
      discordToken: '',
      firewallExecImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        if (decoded.includes('Get-NetTCPConnection -State Listen')) {
          return {
            stdout: JSON.stringify([
              { protocol: 'tcp', localAddress: '0.0.0.0', localPort: 25565, owningProcess: socketOwner },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        return {
          stdout: JSON.stringify({
            isAdmin: true,
            profileCategory: 'Private',
            profileName: 'Home Ethernet',
            notifyOnListen: 'False',
            allowRules: [
              { displayName: 'SF 25565', protocol: 'TCP', localPort: '25565', profile: 'Private', program: 'Any' },
            ],
            appBlockRules: [],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
      fetchImpl: async () => new Response('86.169.37.0', { status: 200 }),
    });
    apps.push(sf);
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password1234' },
    });
    const headers = { cookie: setupRes.headers['set-cookie'] as string };
    const created = sf.orchestrator.createInstance({
      name: 'ATM10 Owner Test',
      gameId: 'minecraft',
      runtime: 'docker',
      ports: { game: 25565, rcon: 25575 },
      config: {},
      startImmediately: false,
    });
    const running = await sf.orchestrator.startInstance(created.id, {
      temporary: false,
      requestedBy: 'admin',
      source: 'web',
    });

    const firstRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${running.id}/network-check`,
      headers,
    });
    expect(firstRes.statusCode).toBe(200);
    const hop1Docker = (firstRes.json().hops as Array<{ id: string; status: string; detail?: string }>).find(
      (h) => h.id === 'process_bind'
    )!;
    expect(hop1Docker.status).toBe('pass');
    expect(hop1Docker.detail).toContain('Listening process(es): 25565/TCP: com.docker.backend.');
    expect(hop1Docker.detail).not.toContain('non-Docker/WSL process');

    socketOwner = 'java';
    const secondRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${running.id}/network-check`,
      headers,
    });
    expect(secondRes.statusCode).toBe(200);
    const hop1Java = (secondRes.json().hops as Array<{ id: string; status: string; detail?: string }>).find(
      (h) => h.id === 'process_bind'
    )!;
    expect(hop1Java.status).toBe('pass');
    expect(hop1Java.detail).toContain('Listening process(es): 25565/TCP: java.');
    expect(hop1Java.detail).toContain('non-Docker/WSL process');
  });
});
