import dgram from 'node:dgram';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerInstance } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import { CatalogService } from '../catalog/catalog-service.js';
import { WORKSPACE_ROOT } from '../config.js';
import { QueryService } from '../query/query-service.js';
import {
  buildDockerPortBindings,
  DockerRuntimeAdapter,
  prepareDockerContainerFiles,
} from '../runtimes/docker-runtime.js';
import { writeMinecraftBaseConfig } from '../runtimes/native-runtime.js';
import {
  buildLinuxUfwScript,
  buildWindowsFirewallScript,
  getActiveExternalPortSpecs,
  getInternalPortSpecs,
} from '../services/firewall-service.js';

const ALL_13_GAME_IDS = [
  'ark-survival-ascended',
  'ark-survival-evolved',
  'astro-colony',
  'astroneer',
  'barotrauma',
  'colony-survival',
  'core-keeper',
  'dont-starve-together',
  'eco',
  'enshrouded',
  'factorio',
  'icarus',
  'minecraft',
  'minecraft-curseforge',
  'minecraft-custom',
  'minecraft-modrinth',
  'palworld',
  'project-zomboid',
  'rimworld-together',
  'runescape-dragonwilds',
  'rust',
  'satisfactory',
  'sons-of-the-forest',
  'space-engineers',
  'starbound',
  'terraria',
  'the-forest',
  'tmodloader',
  'v-rising',
  'valheim',
  'vintage-story',
  'windrose',
] as const;

function makeTempDir(prefix = 'sf-wan-all-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeInstance(overrides: Partial<ServerInstance> = {}): ServerInstance {
  const now = new Date().toISOString();
  return {
    id: 'inst-test-1',
    slug: 'test-server',
    name: 'Test Server',
    gameId: 'minecraft',
    runtime: 'docker',
    status: 'stopped',
    ports: { game: 25565, rcon: 25575 },
    memoryLimitMb: 4096,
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
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('All-13 Game Server WAN Connectivity & Defense-in-Depth Security', () => {
  const apps: ServerForgeApp[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()!.close();
    }
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('loads all 13 templates with connectSteps/networkNotes and allocates non-overlapping contiguous ports', async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      discordToken: '',
      detectLanIpImpl: () => '192.168.1.96',
    });
    apps.push(sf);

    const templates = sf.catalog.listTemplates();
    const ids = templates.map((t) => t.id).sort();
    expect(ids).toEqual([...ALL_13_GAME_IDS].sort());

    for (const tpl of templates) {
      expect((tpl.connectSteps ?? []).length, `${tpl.id} connectSteps`).toBeGreaterThan(0);
      expect((tpl.networkNotes ?? []).length, `${tpl.id} networkNotes`).toBeGreaterThan(0);
    }

    const claimedPorts = new Set<number>();
    const createdByGame = new Map<string, ServerInstance>();

    for (const gameId of ALL_13_GAME_IDS) {
      const extraConfig: Record<string, string | number | boolean> =
        gameId === 'valheim' ? { SERVER_NAME: 'Midgard One', SERVER_PASS: 'Vikings99!' } : {};
      const inst = sf.orchestrator.createInstance({
        name: `Test ${gameId}`,
        gameId,
        config: extraConfig,
        startImmediately: false,
      });
      createdByGame.set(gameId, inst);
      for (const port of Object.values(inst.ports)) {
        expect(claimedPorts.has(port), `duplicate port ${port} for ${gameId}`).toBe(false);
        claimedPorts.add(port);
      }
    }

    // Second Ark & Valheim instances must auto-offset cleanly while preserving consecutive port blocks
    const ark2 = sf.orchestrator.createInstance({
      name: 'Ark Second',
      gameId: 'ark-survival-ascended',
      config: {},
      startImmediately: false,
    });
    expect(ark2.ports.peer).toBe(ark2.ports.game + 1);
    for (const port of Object.values(ark2.ports)) {
      expect(claimedPorts.has(port)).toBe(false);
      claimedPorts.add(port);
    }

    const valheim2 = sf.orchestrator.createInstance({
      name: 'Valheim Second',
      gameId: 'valheim',
      config: { SERVER_NAME: 'Midgard Two', SERVER_PASS: 'ShieldWall77!' },
      startImmediately: false,
    });
    expect(valheim2.ports.query).toBe(valheim2.ports.game + 1);
    expect(valheim2.ports.extra).toBe(valheim2.ports.game + 2);
    for (const port of Object.values(valheim2.ports)) {
      expect(claimedPorts.has(port)).toBe(false);
      claimedPorts.add(port);
    }

    // Verify middle-of-block collision forces full contiguous shift (occupy 2502 via custom instance)
    sf.orchestrator.createInstance({
      name: 'Blocker MC',
      gameId: 'minecraft',
      ports: { game: 2502, rcon: 2599 },
      config: {},
      startImmediately: false,
    });
    const valheimBlocked = sf.orchestrator.createInstance({
      name: 'Valheim Block Shifted',
      gameId: 'valheim',
      ports: { game: 2500, query: 2501, extra: 2502 },
      config: { SERVER_NAME: 'Midgard Three', SERVER_PASS: 'OdinStrong88!' },
      startImmediately: false,
    });
    expect(valheimBlocked.ports.game).toBe(2503);
    expect(valheimBlocked.ports.query).toBe(2504);
    expect(valheimBlocked.ports.extra).toBe(2505);

    // updateInstanceConfig auto-syncs sibling ports and rejects invalid sibling overrides
    const updatedVal = sf.orchestrator.updateInstanceConfig(valheimBlocked.id, {
      ports: { game: 2520 },
    });
    expect(updatedVal.ports).toMatchObject({ game: 2520, query: 2521, extra: 2522 });
    expect(() =>
      sf.orchestrator.updateInstanceConfig(valheimBlocked.id, {
        ports: { game: 2520, query: 2590 },
      })
    ).toThrow(/consecutive|requires/i);

    // Valheim password enforcement on create and update
    expect(() =>
      sf.orchestrator.createInstance({
        name: 'Bad Valheim Short',
        gameId: 'valheim',
        config: { SERVER_NAME: 'Midgard', SERVER_PASS: '1234' },
        startImmediately: false,
      })
    ).toThrow(/5 characters/i);

    expect(() =>
      sf.orchestrator.updateInstanceConfig(valheimBlocked.id, {
        config: { SERVER_NAME: 'Midgard Realm', SERVER_PASS: 'Midgard' },
      })
    ).toThrow(/Server Name/i);
  });

  it('generates least-privilege Private firewall Allow rules + explicit internal Block/deny rules across all 13 games', () => {
    const tmpDir = makeTempDir();
    tempDirs.push(tmpDir);
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), tmpDir);

    for (const gameId of ALL_13_GAME_IDS) {
      const tpl = catalog.getTemplate(gameId)!;
      const ports: Record<string, number> = {};
      for (const spec of tpl.ports) {
        ports[spec.key] = spec.defaultPort;
      }

      const inst = makeInstance({
        id: `fw-${gameId}`,
        slug: `srv-${gameId}`,
        name: `Server ${gameId}`,
        gameId,
        config: gameId === 'windrose' ? { CONNECTION_MODE: 'direct' } : {},
        ports,
      });

      const ps = buildWindowsFirewallScript(inst, tpl);
      const execLines = ps.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith('#'));

      // Never any command injection tokens
      for (const line of execLines) {
        expect(line, `${gameId} PS semicolon`).not.toContain(';');
        expect(line, `${gameId} PS subshell`).not.toContain('$(');
      }

      const allowLines = execLines.filter((l) => l.includes('-Action Allow'));
      const blockLines = execLines.filter((l) => l.includes('-Action Block'));
      const activeExternal = getActiveExternalPortSpecs(inst, tpl, { includeOptional: true });
      const internalPorts = getInternalPortSpecs(inst, tpl);

      expect(allowLines.length, `${gameId} has Allow lines`).toBeGreaterThan(0);
      for (const allowLine of allowLines) {
        if (allowLine.includes('New-NetFirewallHyperVRule')) {
          expect(allowLine, `${gameId} Private only`).toContain('-Profiles Private');
        } else {
          expect(allowLine, `${gameId} Private only`).toContain('-Profile Private');
        }
        expect(allowLine).not.toContain('-Profile Any');
        expect(allowLine).not.toContain('-Profile Public');
        for (const intPort of internalPorts) {
          expect(allowLine, `${gameId} never allow internal ${intPort.port}`).not.toContain(
            `-LocalPort ${intPort.port}`
          );
        }
      }

      for (const extPort of activeExternal) {
        expect(
          allowLines.some((l) => l.includes(`-LocalPort ${extPort.port}`)),
          `${gameId} missing Allow for ${extPort.port}`
        ).toBe(true);
      }

      for (const intPort of internalPorts) {
        expect(
          blockLines.some((l) => l.includes(`-LocalPort ${intPort.port}`) && l.includes('-Profile Any')),
          `${gameId} missing BLOCK Internal for ${intPort.port}`
        ).toBe(true);
      }

      const ufw = buildLinuxUfwScript(inst, tpl);
      const ufwAllow = ufw.split('\n').filter((l) => l.startsWith('sudo ufw allow '));
      const ufwDeny = ufw.split('\n').filter((l) => l.startsWith('sudo ufw deny '));
      expect(ufwAllow.length).toBeGreaterThan(0);
      for (const intPort of internalPorts) {
        expect(ufwAllow.some((l) => l.includes(String(intPort.port)))).toBe(false);
        expect(ufwDeny.some((l) => l.includes(String(intPort.port)))).toBe(true);
      }
    }

    // Windrose default Invite mode emits zero external Allow rules
    const wrTpl = catalog.getTemplate('windrose')!;
    const wrInvite = makeInstance({
      gameId: 'windrose',
      slug: 'windrose-invite',
      ports: { game: 7777 },
      config: { CONNECTION_MODE: 'invite' },
    });
    const wrPs = buildWindowsFirewallScript(wrInvite, wrTpl);
    expect(wrPs.split(/\r?\n/).filter((l) => l.includes('-Action Allow'))).toHaveLength(0);
    const wrUfw = buildLinuxUfwScript(wrInvite, wrTpl);
    expect(wrUfw.split('\n').filter((l) => l.startsWith('sudo ufw allow '))).toHaveLength(0);
  });

  it('enforces Docker env & loopback-only internal bindings for all 12 Docker games and clears Minecraft loopback IP', () => {
    const tmpDir = makeTempDir();
    tempDirs.push(tmpDir);
    const catalog = new CatalogService(path.join(WORKSPACE_ROOT, 'catalog', 'games'), tmpDir);
    const adapter = new DockerRuntimeAdapter(new QueryService(), () => ({}));

    const dockerTemplates = catalog.listTemplates().filter((t) => Boolean(t.runtimes.docker));
    expect(dockerTemplates).toHaveLength(20);

    for (const tpl of dockerTemplates) {
      const ports: Record<string, number> = {};
      for (const spec of tpl.ports) ports[spec.key] = spec.defaultPort;

      const config: Record<string, string | number | boolean> = {
        SERVER_NAME: `Docker ${tpl.id}`,
        WORLD_NAME: 'TestWorld',
        SERVER_PASS: 'StrongPass42!',
        SERVER_PASSWORD: 'JoinPass42!',
        RCON_PASSWORD: 'RconSecret99!',
        ADMIN_PASSWORD: 'AdminSecret99!',
        REST_PORT: ports.rest ?? 8212,
        RCON_PORT: ports.rcon ?? 25575,
        CONNECTION_MODE: tpl.id === 'windrose' ? 'direct' : '',
        PUBLIC_SERVER: tpl.id === 'valheim' ? true : false,
        CROSSPLAY: tpl.id === 'valheim' ? true : false,
      };

      const inst = makeInstance({
        id: `dk-${tpl.id}`,
        slug: `dk-${tpl.id}`,
        name: `Docker ${tpl.name}`,
        gameId: tpl.id,
        runtime: 'docker',
        ports,
        config,
      });

      const { portBindings } = buildDockerPortBindings(inst, tpl);
      for (const spec of tpl.ports) {
        const protos = spec.protocol === 'both' ? ['tcp', 'udp'] : [spec.protocol];
        for (const proto of protos) {
          const entry = portBindings[`${spec.defaultPort}/${proto}`];
          expect(entry, `${tpl.id} binding ${spec.defaultPort}/${proto}`).toBeDefined();
          if (spec.internalOnly) {
            expect(entry[0].HostIp, `${tpl.id} internal ${spec.key} bound to 127.0.0.1`).toBe('127.0.0.1');
          } else {
            expect(entry[0].HostIp, `${tpl.id} external ${spec.key} open`).toBeUndefined();
          }
        }
      }

      const envList = adapter.buildContainerEnv(inst, tpl);
      const envMap = Object.fromEntries(
        envList.map((row) => {
          const idx = row.indexOf('=');
          return [row.slice(0, idx), row.slice(idx + 1)];
        })
      );

      if (tpl.id === 'satisfactory') {
        expect(envMap.SERVERMESSAGINGPORT).toBe(String(ports.reliable));
      } else if (tpl.id === 'rust') {
        expect(envMap.RUST_RCON_WEB).toBe('0');
        expect(envMap.RUST_SERVER_STARTUP_ARGUMENTS).toContain('+app.port -1');
      } else if (tpl.id === 'valheim') {
        expect(envMap.SERVER_PUBLIC).toBe('1');
        expect(envMap.SERVER_ARGS).toContain('-crossplay');
      } else if (tpl.id === 'palworld') {
        expect(envMap.PUBLIC_PORT).toBe(String(ports.game));
      } else if (tpl.id === 'project-zomboid') {
        expect(envMap.UPNP).toBe('false');
      }

      // Prepare mounted files for Valheim, V Rising, Factorio
      const instDir = path.join(tmpDir, `dir-${tpl.id}`);
      fs.mkdirSync(instDir, { recursive: true });
      prepareDockerContainerFiles(inst, tpl, instDir, () => {});
      if (tpl.id === 'v-rising') {
        const vrHostPath = path.join(instDir, 'saves', 'Settings', 'ServerHostSettings.json');
        expect(fs.existsSync(vrHostPath)).toBe(true);
        const parsed = JSON.parse(fs.readFileSync(vrHostPath, 'utf8'));
        expect(parsed.Port).toBe(ports.game);
        expect(parsed.QueryPort).toBe(ports.query);
        expect(parsed.Rcon?.Enabled).toBe(true);
        expect(parsed.Rcon?.Port).toBe(ports.rcon);
      } else if (tpl.id === 'factorio') {
        expect(fs.existsSync(path.join(instDir, 'factorio', 'config', 'server-settings.json'))).toBe(true);
        const rconPwPath = path.join(instDir, 'factorio', 'config', 'rconpw');
        expect(fs.existsSync(rconPwPath)).toBe(true);
        expect(fs.readFileSync(rconPwPath, 'utf8').trim()).toBe('RconSecret99!');
      }
    }

    // Windrose Invite mode skips external Docker port bindings
    const wrTpl = catalog.getTemplate('windrose')!;
    const wrInviteDocker = makeInstance({
      gameId: 'windrose',
      runtime: 'docker',
      ports: { game: 7777 },
      config: { CONNECTION_MODE: 'invite' },
    });
    expect(Object.keys(buildDockerPortBindings(wrInviteDocker, wrTpl).exposedPorts)).toHaveLength(0);

    // Minecraft writeMinecraftBaseConfig clears loopback server-ip
    for (const loopback of ['127.0.0.1', 'localhost', '::1']) {
      const mcDir = path.join(tmpDir, `mc-${loopback.replace(/[:.]/g, '_')}`);
      fs.mkdirSync(mcDir, { recursive: true });
      fs.writeFileSync(path.join(mcDir, 'server.properties'), `server-ip=${loopback}\nmotd=Old\n`, 'utf8');
      const logs: string[] = [];
      writeMinecraftBaseConfig(
        mcDir,
        makeInstance({ gameId: 'minecraft', ports: { game: 25565, rcon: 25575 }, config: { RCON_PASSWORD: 'secret' } }),
        'Default MOTD',
        21,
        (l) => logs.push(l)
      );
      const written = fs.readFileSync(path.join(mcDir, 'server.properties'), 'utf8');
      expect(written).toContain('server-ip=\n');
      expect(written).not.toContain(`server-ip=${loopback}`);
      expect(logs.some((l) => l.includes('Cleared loopback server-ip'))).toBe(true);
    }
  });

  it('catches busy UDP host ports before spawning native servers', async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'native',
      discordToken: '',
      detectLanIpImpl: () => '192.168.1.96',
    });
    apps.push(sf);
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });

    const blocker = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => blocker.bind(0, '0.0.0.0', () => resolve()));
    const busyUdpPort = (blocker.address() as AddressInfo).port;

    try {
      const pal = sf.orchestrator.createInstance({
        name: 'Palworld UDP Busy',
        gameId: 'palworld',
        runtime: 'native',
        ports: {
          game: busyUdpPort,
          query: busyUdpPort + 1,
          rest: busyUdpPort + 2,
          rcon: busyUdpPort + 3,
        },
        config: {},
        startImmediately: false,
      });

      await expect(sf.orchestrator.startInstance(pal.id, { temporary: false })).rejects.toThrow(
        /already in use by another process on this host \(UDP\)/i
      );
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('detects CGNAT/Double-NAT on Hop 4, passes relay modes, verifies UDP local query+UPnP, and propagates live join codes securely', async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);

    let publicIp = '100.64.15.2'; // CGNAT first
    let routerWanIp = '100.64.15.2';
    const deletedUpnp: Array<{ port: string; proto: string }> = [];

    const igdXml = `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <device>
    <friendlyName>Test Router</friendlyName>
    <modelName>TestModel</modelName>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
        <controlURL>/ctl/IPConn</controlURL>
      </service>
    </serviceList>
  </device>
</root>`;

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://api.ipify.org') || url.startsWith('https://icanhazip.com')) {
        return new Response(publicIp, { status: 200 });
      }
      if (url === 'http://192.168.1.1:5000/rootDesc.xml') {
        return new Response(igdXml, { status: 200 });
      }
      if (url === 'http://192.168.1.1:5000/ctl/IPConn') {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const soapAction = headers.SOAPAction || '';
        const body = String(init?.body ?? '');
        if (soapAction.includes('#GetExternalIPAddress')) {
          return new Response(`<NewExternalIPAddress>${routerWanIp}</NewExternalIPAddress>`, { status: 200 });
        }
        if (soapAction.includes('#GetGenericPortMappingEntry')) {
          return new Response('<errorCode>713</errorCode>', { status: 500 });
        }
        if (soapAction.includes('#AddPortMapping')) {
          return new Response('<AddPortMappingResponse/>', { status: 200 });
        }
        if (soapAction.includes('#DeletePortMapping')) {
          const port = body.match(/<NewExternalPort>(\d+)<\/NewExternalPort>/)?.[1] ?? '';
          const proto = body.match(/<NewProtocol>([A-Z]+)<\/NewProtocol>/)?.[1] ?? '';
          deletedUpnp.push({ port, proto });
          return new Response('<DeletePortMappingResponse/>', { status: 200 });
        }
      }
      return new Response('{}', { status: 200 });
    });

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'win32',
      discordToken: '',
      publicHost: 'play.example.com',
      fetchImpl: mockFetch,
      detectLanIpImpl: () => '192.168.1.96',
      ssdpDiscoverImpl: async () => ['http://192.168.1.1:5000/rootDesc.xml'],
      firewallExecImpl: async (_file, args) => {
        const decoded = Buffer.from(args[args.indexOf('-EncodedCommand') + 1] ?? '', 'base64').toString('utf16le');
        if (decoded.includes('Get-NetTCPConnection')) {
          return {
            stdout: JSON.stringify([
              { proto: 'tcp', addr: '0.0.0.0', port: 7777 },
              { proto: 'tcp', addr: '0.0.0.0', port: 8888 },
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
              { displayName: 'SF-Game', protocol: 'ANY', localPort: '7777', profile: 'Private' },
              { displayName: 'SF-Rel', protocol: 'TCP', localPort: '8888', profile: 'Private' },
            ],
            appBlockRules: [],
          }),
          stderr: '',
          exitCode: 0,
        };
      },
    });
    apps.push(sf);
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    sf.db.saveSettings({
      publicHostMode: 'manual',
      publicHost: 'play.example.com',
      upnpEnabled: true,
      maxConcurrentServers: 5,
    });

    const setup = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password1234' },
    });
    const headers = { cookie: setup.headers['set-cookie'] as string };

    // 1. CGNAT and Double-NAT detected on Hop 4 for direct Satisfactory server
    const sat = sf.orchestrator.createInstance({
      name: 'Satisfactory Direct',
      gameId: 'satisfactory',
      config: {},
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(sat.id, { temporary: false });
    await sf.network.refresh(true);
    const cgnatReport = await sf.connectivity.runConnectivityCheck(sf.orchestrator.getInstance(sat.id)!);
    const hop4Cgnat = cgnatReport.hops.find((h) => h.id === 'nat_cgnat')!;
    expect(hop4Cgnat.status).toBe('fail');
    expect(hop4Cgnat.summary).toContain('CGNAT');

    publicIp = '86.169.37.10';
    routerWanIp = '192.168.0.55';
    await sf.network.refresh(true);
    const doubleNatReport = await sf.connectivity.runConnectivityCheck(sf.orchestrator.getInstance(sat.id)!);
    const hop4Double = doubleNatReport.hops.find((h) => h.id === 'nat_cgnat')!;
    expect(hop4Double.status).toBe('fail');
    expect(hop4Double.summary).toContain('Double-NAT');

    // Switch back to matching public WAN IP for downstream checks
    routerWanIp = '86.169.37.10';

    // Clean exit (exitCode 0) triggers UPnP unmap
    (
      sf.orchestrator as unknown as { handleUnexpectedExit: (id: string, code: number | null) => void }
    ).handleUnexpectedExit(sat.id, 0);
    await new Promise((r) => setTimeout(r, 40));
    expect(deletedUpnp.some((d) => d.port === '7777')).toBe(true);
    expect(sf.db.listUpnpMappings(sat.id)).toHaveLength(0);

    // 2. Crash-loop halt triggers UPnP unmap
    await sf.orchestrator.startInstance(sat.id, { temporary: false });
    expect(sf.db.listUpnpMappings(sat.id).length).toBeGreaterThan(0);
    sf.orchestrator.configureWatchdog({ windowMs: 60_000, maxRestarts: 1, baseBackoffMs: 1000 });
    const handleExit = (
      sf.orchestrator as unknown as { handleUnexpectedExit: (id: string, code: number | null) => void }
    ).handleUnexpectedExit.bind(sf.orchestrator);
    handleExit(sat.id, 1); // attempt 1 (schedules retry)
    handleExit(sat.id, 1); // attempt 2 -> halted
    await new Promise((r) => setTimeout(r, 40));
    expect(sf.db.listUpnpMappings(sat.id)).toHaveLength(0);

    // 3. Switch back to public IP & test Windrose Invite Code + Valheim Crossplay relay modes + Discord redaction
    publicIp = '86.169.37.10';
    routerWanIp = '86.169.37.10';
    await sf.network.refresh(true);

    const wr = sf.orchestrator.createInstance({
      name: 'Windrose Crew',
      gameId: 'windrose',
      config: { CONNECTION_MODE: 'invite', SERVER_PASSWORD: 'TopSecretWindrosePw' },
      startImmediately: false,
    });
    const val = sf.orchestrator.createInstance({
      name: 'Valheim Crossplay',
      gameId: 'valheim',
      config: { SERVER_NAME: 'Odin Hall', SERVER_PASS: 'SuperSecretViking99', CROSSPLAY: true },
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(wr.id, { temporary: false });
    await sf.orchestrator.startInstance(val.id, { temporary: false });

    // Relay modes should never create UPnP leases
    expect(sf.db.listUpnpMappings(wr.id)).toHaveLength(0);
    expect(sf.db.listUpnpMappings(val.id)).toHaveLength(0);

    // Simulate live console lines emitting join codes
    const appendLog = (sf.orchestrator as unknown as { appendLog: (id: string, line: string) => void }).appendLog.bind(
      sf.orchestrator
    );
    appendLog(wr.id, '[Windrose] Detected Invite Code: WR-PIRATE-77');
    appendLog(val.id, '08/12/2026 12:00:00: Session "Odin Hall" with join code 482913 registered');

    const wrInfo = sf.orchestrator.getJoinAddressInfo(sf.orchestrator.getInstance(wr.id)!);
    expect(wrInfo.connectionMode).toBe('invite_code');
    expect(wrInfo.liveJoinCode).toBe('WR-PIRATE-77');
    expect(wrInfo.joinCodeLabel).toBe('Invite Code');

    const valInfo = sf.orchestrator.getJoinAddressInfo(sf.orchestrator.getInstance(val.id)!);
    expect(valInfo.connectionMode).toBe('crossplay');
    expect(valInfo.liveJoinCode).toBe('482913');
    expect(valInfo.joinCodeLabel).toBe('Crossplay Join Code');

    // Network Guide API reflects relay mode & live code
    const wrGuideRes = await sf.app.inject({ method: 'GET', url: `/api/instances/${wr.id}/network-guide`, headers });
    expect(wrGuideRes.statusCode).toBe(200);
    expect(wrGuideRes.json().connectionMode).toBe('invite_code');
    expect(wrGuideRes.json().liveJoinCode).toBe('WR-PIRATE-77');
    expect(wrGuideRes.json().requiresRouterForwarding).toBe(false);

    // Hop 1 & Hop 5 PASS in relay modes with 'relay_active'
    const wrCheck = await sf.connectivity.runConnectivityCheck(sf.orchestrator.getInstance(wr.id)!);
    expect(wrCheck.hops.find((h) => h.id === 'process_bind')?.status).toBe('pass');
    expect(wrCheck.hops.find((h) => h.id === 'wan_probe')?.status).toBe('pass');
    expect(wrCheck.wanProbes[0]?.status).toBe('relay_active');

    const valCheck = await sf.connectivity.runConnectivityCheck(sf.orchestrator.getInstance(val.id)!);
    expect(valCheck.hops.find((h) => h.id === 'process_bind')?.status).toBe('pass');
    expect(valCheck.hops.find((h) => h.id === 'wan_probe')?.status).toBe('pass');
    expect(valCheck.wanProbes[0]?.status).toBe('relay_active');

    // Discord /server guide & /server status surface live codes & hide SERVER_PASS / SERVER_PASSWORD
    const wrDiscord = await sf.discord.handler.handleGuide(wr.slug);
    expect(wrDiscord.ok).toBe(true);
    const wrText = JSON.stringify(wrDiscord.fields);
    expect(wrText).toContain('WR-PIRATE-77');
    expect(wrText).toContain('Password required');
    expect(wrText).not.toContain('TopSecretWindrosePw');

    const valDiscord = await sf.discord.handler.handleGuide(val.slug);
    expect(valDiscord.ok).toBe(true);
    const valText = JSON.stringify(valDiscord.fields);
    expect(valText).toContain('482913');
    expect(valText).toContain('Password required');
    expect(valText).not.toContain('SuperSecretViking99');

    const valStatus = await sf.discord.handler.handleStatus(val.slug);
    expect(JSON.stringify(valStatus.fields)).toContain('482913');
    expect(JSON.stringify(valStatus.fields)).not.toContain('SuperSecretViking99');

    // 4. UDP-only game (Palworld) gets 'udp_local_verified' & Hop 5 PASS when QueryService + UPnP agree
    const pal = sf.orchestrator.createInstance({
      name: 'Palworld UDP Verified',
      gameId: 'palworld',
      config: {},
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(pal.id, { temporary: false });
    const palTpl = sf.catalog.getTemplate('palworld')!;
    const querySpy = vi.spyOn(QueryService.prototype, 'queryPlayers').mockResolvedValue({
      playerCount: 1,
      maxPlayers: 32,
      players: ['Alex'],
    });
    try {
      const palReport = await sf.connectivity.runConnectivityCheck(sf.orchestrator.getInstance(pal.id)!);
      expect(palReport.wanProbes.some((p) => p.status === 'udp_local_verified')).toBe(true);
      expect(palReport.hops.find((h) => h.id === 'wan_probe')?.status).toBe('pass');

      // Stopping clears live join code & unmaps UPnP
      await sf.orchestrator.stopInstance(wr.id, 'admin', 'web', 'Done');
      expect(sf.orchestrator.getJoinAddressInfo(sf.orchestrator.getInstance(wr.id)!).liveJoinCode).toBeNull();
      expect(sf.catalog.getTemplate(palTpl.id)?.id).toBe('palworld');
    } finally {
      querySpy.mockRestore();
    }
  });
});
