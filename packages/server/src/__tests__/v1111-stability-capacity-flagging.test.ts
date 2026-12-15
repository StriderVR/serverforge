import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerInstance } from '@serverforge/shared';
import { createServerForgeApp } from '../api/server.js';
import {
  canStopFromDiscord,
  DiscordCommandHandler,
  type DiscordActorContext,
} from '../discord/discord-handlers.js';
import { QueryService } from '../query/query-service.js';
import {
  detectModloaderVersionFromServerDir,
  NativeProcessRuntimeAdapter,
} from '../runtimes/native-runtime.js';
import { GuardrailError } from '../services/orchestrator.js';
import { computeSmartActiveCapacity } from '../services/telemetry-service.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRegularActor(userId = 'user-1', username = 'PlayerOne'): DiscordActorContext {
  return { userId, username, roleIds: [], isGuildAdmin: false, channelId: 'ch-1' };
}

function makeAdminActor(userId = 'admin-1', username = 'AdminUser'): DiscordActorContext {
  return { userId, username, roleIds: [], isGuildAdmin: true, channelId: 'ch-1' };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('ServerForge v1.11.1 — Stability, Smart Capacity, Flagging & CurseForge Fixes', () => {
  it('blocks duplicate ports in updateInstanceConfig and active port conflicts in startInstance (#226)', async () => {
    const dataDir = makeTempDir('sf-v1111-ports-');
    const sf = await createServerForgeApp({ dataDir, runtimeMode: 'mock', discordToken: '' });
    try {
      sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
      sf.db.saveSettings({ hostRamReserveGb: 4, maxConcurrentServers: 4 }, '127.0.0.1');

      const mc1 = sf.orchestrator.createInstance({
        name: 'Minecraft Alpha',
        gameId: 'minecraft',
        runtime: 'native',
        memoryLimitMb: 4096,
      });
      const mc2 = sf.orchestrator.createInstance({
        name: 'Minecraft Beta',
        gameId: 'minecraft',
        runtime: 'native',
        memoryLimitMb: 4096,
      });

      // Auto-offset on create gave distinct ports
      expect(mc1.ports.game).not.toBe(mc2.ports.game);

      // updateInstanceConfig must reject colliding port
      expect(() =>
        sf.orchestrator.updateInstanceConfig(mc2.id, { ports: { ...mc2.ports, game: mc1.ports.game } })
      ).toThrow(/already assigned to "Minecraft Alpha"/i);

      // Simulate legacy DB where both servers share port 25565
      sf.db.updateInstance(mc2.id, { ports: { ...mc1.ports } });
      await sf.orchestrator.startInstance(mc1.id, { temporary: false });

      await expect(sf.orchestrator.startInstance(mc2.id, { temporary: false })).rejects.toThrow(GuardrailError);
      await expect(sf.orchestrator.startInstance(mc2.id, { temporary: false })).rejects.toThrow(
        /Port conflict.*Minecraft Alpha/i
      );

      await sf.orchestrator.stopInstance(mc1.id);
    } finally {
      await sf.close();
    }
  });

  it('enforces configured RAM and committed host RAM guardrails on boot (#227)', async () => {
    const dataDir = makeTempDir('sf-v1111-ram-');
    const sf = await createServerForgeApp({ dataDir, runtimeMode: 'mock', discordToken: '' });
    try {
      sf.db.saveSettings({ hostRamReserveGb: 4, maxConcurrentServers: 4 }, '127.0.0.1');

      const big1 = sf.orchestrator.createInstance({
        name: 'ATM11 Heavy',
        gameId: 'minecraft',
        runtime: 'native',
        memoryLimitMb: 12288, // 12 GB configured
      });
      const big2 = sf.orchestrator.createInstance({
        name: 'ATM10 Heavy',
        gameId: 'minecraft',
        runtime: 'native',
        memoryLimitMb: 12288, // 12 GB configured
      });

      // Only 10 GB free (6 GB usable after 4 GB reserve) — even though minRamGb is 2 GB,
      // configured 12 GB must be blocked!
      sf.telemetry.setMemoryOverrideForTesting({ totalGb: 24, usedGb: 14, freeGb: 10 });
      await expect(sf.orchestrator.startInstance(big1.id, { temporary: false })).rejects.toThrow(
        /Insufficient free RAM.*12 GB/i
      );

      // Now 24 GB total, 22 GB free (18 GB usable after 4 GB reserve):
      // First 12 GB server boots fine; second 12 GB server would commit 24 GB > 20 GB usable budget!
      sf.telemetry.setMemoryOverrideForTesting({ totalGb: 24, usedGb: 2, freeGb: 22 });
      await sf.orchestrator.startInstance(big1.id, { temporary: false });
      await expect(sf.orchestrator.startInstance(big2.id, { temporary: false })).rejects.toThrow(
        /Insufficient host RAM budget|Insufficient free RAM/i
      );

      await sf.orchestrator.stopInstance(big1.id);
    } finally {
      await sf.close();
    }
  });

  it('restricts Discord Save & Stop to Admins only even for the user who started the server (#228)', async () => {
    const dataDir = makeTempDir('sf-v1111-stop-');
    const sf = await createServerForgeApp({ dataDir, runtimeMode: 'mock', discordToken: '' });
    try {
      sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
      sf.db.saveSettings({
        discordEveryonePermissions: {
          launch: true,
          extend: true,
          create: false,
          stop: false,
          flag: true,
          admin: false,
        },
      });
      const inst = sf.orchestrator.createInstance({
        name: 'Community SMP',
        gameId: 'minecraft',
        runtime: 'native',
        memoryLimitMb: 4096,
      });

      const starter = makeRegularActor('u-starter', 'RegularStarter');
      const admin = makeAdminActor('u-admin', 'ServerAdmin');
      const handler = new DiscordCommandHandler(sf.config, sf.db, sf.catalog, sf.orchestrator);

      const startOutcome = await handler.handleStart(starter, inst.id);
      expect(startOutcome.ok).toBe(true);

      const running = sf.orchestrator.getInstance(inst.id)!;
      const settings = sf.db.getSettings(sf.config.publicHost);

      expect(canStopFromDiscord(starter, running, settings)).toBe(false);
      expect(canStopFromDiscord(admin, running, settings)).toBe(true);

      const stopAttempt = await handler.handleStop(starter, inst.id);
      expect(stopAttempt.ok).toBe(false);
      expect(stopAttempt.description).toMatch(/Only Discord Admins can stop/i);

      // Regular user's Server Controls card must NOT show Save & Stop, while Admin's card DOES
      const userCard = handler.buildServerCardPayload(starter, inst.id);
      const userButtonIds = userCard.buttonRows.flat().map((b) => b.customId);
      expect(userButtonIds).not.toContain(`sf:card_stop:${inst.id}`);
      expect(userButtonIds).toContain(`sf:card_flag_modal:${inst.id}`);

      const adminCard = handler.buildServerCardPayload(admin, inst.id);
      const adminButtonIds = adminCard.buttonRows.flat().map((b) => b.customId);
      expect(adminButtonIds).toContain(`sf:card_stop:${inst.id}`);

      await sf.orchestrator.stopInstance(inst.id);
    } finally {
      await sf.close();
    }
  });

  it('computes RAM-aware Smart Active Capacity accurately across heavy and light fleets (#231)', () => {
    // 24 GB total, 4 GB OS reserve = 20 GB usable budget; 1 running 12 GB modpack + 1 stopped 12 GB modpack
    // Remaining 8 GB cannot fit another 12 GB modpack -> smartMax = 1, bottleneck = 'ram'
    const ramLimited = computeSmartActiveCapacity({
      instances: [
        { status: 'running', memoryLimitMb: 12288 },
        { status: 'stopped', memoryLimitMb: 12288 },
      ],
      runningServers: 1,
      maxConcurrentServers: 4,
      memoryTotalGb: 24,
      memoryFreeGb: 12, // 8 GB live headroom
      osReserveGb: 4,
    });
    expect(ramLimited.committedRamGb).toBe(12);
    expect(ramLimited.usableRamBudgetGb).toBe(20);
    expect(ramLimited.smartMaxConcurrentServers).toBe(1);
    expect(ramLimited.capacityBottleneck).toBe('ram');

    // 32 GB total, 4 GB reserve = 28 GB usable; 1 running 12 GB + 2 stopped (2 GB, 4 GB) -> fits both (+1 more) -> smartMax = 4
    const roomy = computeSmartActiveCapacity({
      instances: [
        { status: 'running', memoryLimitMb: 12288 },
        { status: 'stopped', memoryLimitMb: 2048 },
        { status: 'stopped', memoryLimitMb: 4096 },
      ],
      runningServers: 1,
      maxConcurrentServers: 4,
      memoryTotalGb: 32,
      memoryFreeGb: 20, // 16 GB live headroom
      osReserveGb: 4,
    });
    expect(roomy.committedRamGb).toBe(12);
    expect(roomy.smartMaxConcurrentServers).toBeGreaterThanOrEqual(3);
    expect(roomy.smartMaxConcurrentServers).toBeLessThanOrEqual(4);
    expect(roomy.capacityBottleneck).toBe('ok');

    // At hard concurrency ceiling -> bottleneck = 'limit'
    const atLimit = computeSmartActiveCapacity({
      instances: [
        { status: 'running', memoryLimitMb: 2048 },
        { status: 'running', memoryLimitMb: 2048 },
      ],
      runningServers: 2,
      maxConcurrentServers: 2,
      memoryTotalGb: 64,
      memoryFreeGb: 56,
      osReserveGb: 4,
    });
    expect(atLimit.smartMaxConcurrentServers).toBe(2);
    expect(atLimit.capacityBottleneck).toBe('limit');
  });

  it('persists server flags, locks re-flagging until Admin unflags, and supports Discord Admin flag actions (#232)', async () => {
    const dataDir = makeTempDir('sf-v1111-flag-');
    const sf = await createServerForgeApp({ dataDir, runtimeMode: 'mock', discordToken: '' });
    try {
      sf.db.saveSettings({
        discordEveryonePermissions: {
          launch: true,
          extend: true,
          create: false,
          stop: false,
          flag: true,
          admin: false,
        },
      });
      const inst = sf.orchestrator.createInstance({
        name: 'Modded World',
        gameId: 'minecraft',
        runtime: 'native',
        memoryLimitMb: 4096,
      });

      const player = makeRegularActor('u-1', 'Alice');
      const otherPlayer = makeRegularActor('u-2', 'Bob');
      const admin = makeAdminActor('a-1', 'ModAdmin');
      const handler = new DiscordCommandHandler(sf.config, sf.db, sf.catalog, sf.orchestrator);

      // 1. Flagging works while server is offline
      const firstFlag = handler.handleFlagSubmission(player, inst.id, 'Modpack crashes on startup');
      expect(firstFlag.ok).toBe(true);
      expect(firstFlag.instance?.flag?.flaggedBy).toBe('Alice');
      expect(firstFlag.instance?.flag?.reason).toBe('Modpack crashes on startup');

      // 2. Duplicate flag is blocked until an Admin unflags
      const secondFlag = handler.handleFlagSubmission(otherPlayer, inst.id, 'Still broken');
      expect(secondFlag.ok).toBe(false);
      expect(secondFlag.message).toMatch(/already flagged/i);

      // 3. Server Controls card shows disabled Flagged button for players & Unflag button for Admins
      const playerCard = handler.buildServerCardPayload(otherPlayer, inst.id);
      const flagBtn = playerCard.buttonRows.flat().find((b) => b.customId === `sf:card_flag_modal:${inst.id}`);
      expect(flagBtn?.disabled).toBe(true);
      expect(flagBtn?.label).toContain('Flagged');

      const adminCard = handler.buildServerCardPayload(admin, inst.id);
      expect(adminCard.buttonRows.flat().some((b) => b.customId === `sf:card_unflag:${inst.id}`)).toBe(true);

      // 4. Non-admin cannot execute Admin flag actions
      const deniedAction = await handler.handleAdminFlagAction(otherPlayer, 'unflag', inst.id);
      expect(deniedAction.ok).toBe(false);

      // 5. Admin restrict action locks server to Admins AND unflags it
      const restrictRes = await handler.handleAdminFlagAction(admin, 'restrict', inst.id);
      expect(restrictRes.ok).toBe(true);
      expect(restrictRes.resolved).toBe(true);
      expect(sf.orchestrator.getInstance(inst.id)?.flag).toBeNull();
      expect(sf.db.getSettings(sf.config.publicHost).discordRestrictedInstanceIds).toContain(inst.id);

      // 6. Now server can be flagged again (by Admin since it's restricted) and unflagged via Web orchestrator
      const reflag = sf.orchestrator.flagInstance(
        inst.id,
        { reason: 'Needs update', flaggedBy: 'ModAdmin', flaggedById: 'a-1' },
        'discord'
      );
      expect(reflag.flag?.reason).toBe('Needs update');
      const unflagged = sf.orchestrator.unflagInstance(inst.id, 'web-admin', 'web');
      expect(unflagged.flag).toBeNull();
    } finally {
      await sf.close();
    }
  });

  it('detects NeoForge 26.1.2.130 from startserver.bat, provisions missing args file, and syncs query.port (#226, #229)', async () => {
    const toolsDir = makeTempDir('sf-v1111-tools-');
    const serverDir = makeTempDir('sf-v1111-atm11-');
    const fakeJavaBin = path.join(toolsDir, process.platform === 'win32' ? 'fake-java.cmd' : 'fake-java.sh');

    // Simulate ATM11 server dir where startserver.bat declares NEOFORGE_VERSION=26.1.2.130
    // but libraries/net/neoforged/neoforge/26.1.2.130/(win|unix)_args.txt does NOT exist yet!
    fs.writeFileSync(
      path.join(serverDir, 'startserver.bat'),
      '@echo off\r\nset NEOFORGE_VERSION=26.1.2.130\r\njava @user_jvm_args.txt @libraries\\net\\neoforged\\neoforge\\%NEOFORGE_VERSION%\\win_args.txt nogui\r\n',
      'utf8'
    );
    fs.writeFileSync(path.join(serverDir, 'user_jvm_args.txt'), '-Xmx8192M\n', 'utf8');
    fs.writeFileSync(path.join(serverDir, '.serverforge-pack-installed'), '2026-12-09T00:00:00.000Z', 'utf8');

    expect(detectModloaderVersionFromServerDir(serverDir)).toEqual({
      loader: 'neoforge',
      version: '26.1.2.130',
    });

    // Fake Java script that simulates `--installServer` creating libraries/net/neoforged/neoforge/26.1.2.130/(win|unix)_args.txt
    const argsFileName = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';
    if (process.platform === 'win32') {
      fs.writeFileSync(
        fakeJavaBin,
        `@echo off\r\nmkdir "libraries\\net\\neoforged\\neoforge\\26.1.2.130" 2>nul\r\necho -cp fake.jar > "libraries\\net\\neoforged\\neoforge\\26.1.2.130\\${argsFileName}"\r\nexit /b 0\r\n`,
        'utf8'
      );
    } else {
      fs.writeFileSync(
        fakeJavaBin,
        `#!/bin/sh
mkdir -p "libraries/net/neoforged/neoforge/26.1.2.130"
echo "-cp fake.jar" > "libraries/net/neoforged/neoforge/26.1.2.130/${argsFileName}"
exit 0
`,
        { mode: 0o755 }
      );
    }

    let downloadedUrl = '';
    const mockFetch = (async (url: string | URL) => {
      downloadedUrl = String(url);
      return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
        status: 200,
        headers: { 'content-length': '4' },
      });
    }) as unknown as typeof fetch;

    const adapter = new NativeProcessRuntimeAdapter(toolsDir, new QueryService(), undefined, () => ({}), mockFetch);
    const logs: string[] = [];
    const inst: ServerInstance = {
      id: 'inst-atm11',
      slug: 'atm11',
      name: 'All the Mods 11 - ATM11',
      gameId: 'minecraft-curseforge',
      runtime: 'native',
      status: 'stopped',
      ports: { game: 25566, rcon: 25576 },
      config: {
        CF_SLUG: 'all-the-mods-11',
        JAVA_IMAGE_TAG: 'java25',
        MOTD: 'ATM11',
        MAX_PLAYERS: 8,
        RCON_PASSWORD: 'secret',
      },
      memoryLimitMb: 12288,
      autoStart: false,
      autoRestartOnCrash: true,
      discordEnabled: true,
      containerId: null,
      externalDir: null,
      launchScript: null,
      lastError: null,
      lastCrash: null,
      flag: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastStartedAt: null,
    };

    const launchPlan = await adapter.prepareCurseForgeServerPack(
      inst,
      serverDir,
      (line) => logs.push(line),
      undefined,
      { javaBin: fakeJavaBin, javaHome: toolsDir, major: 25, source: 'managed' }
    );

    // Downloaded official NeoForge 26.1.2.130 installer from NeoForge Maven
    expect(downloadedUrl).toBe(
      'https://maven.neoforged.net/releases/net/neoforged/neoforge/26.1.2.130/neoforge-26.1.2.130-installer.jar'
    );
    // Launched directly with ServerForge's managed Java + @user_jvm_args.txt + @libraries/.../(win|unix)_args.txt
    expect(launchPlan.exe).toBe(fakeJavaBin);
    expect(launchPlan.args).toContain('@user_jvm_args.txt');
    expect(launchPlan.args.some((a) => a.includes(argsFileName))).toBe(true);
    expect(launchPlan.args).toContain('nogui');

    // server.properties has both server-port and query.port synced to 25566 (#226)
    const props = fs.readFileSync(path.join(serverDir, 'server.properties'), 'utf8');
    expect(props).toContain('server-port=25566');
    expect(props).toContain('query.port=25566');
    expect(props).toContain('rcon.port=25576');
  });
});
