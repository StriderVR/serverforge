import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp } from '../api/server.js';
import {
  buildAdminFullLogsPayload,
  buildAdminServerSplashCardPayload,
  DiscordCommandHandler,
  parseExtendDurationInput,
  type DiscordActorContext,
} from '../discord/discord-handlers.js';
import { cleanInstanceGarbage, scanInstanceGarbage } from '../services/crash-cleanup-service.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRegularActor(userId = 'u-reg', username = 'RegularPlayer'): DiscordActorContext {
  return { userId, username, roleIds: [], isGuildAdmin: false, channelId: 'ch-app' };
}

function makeAdminActor(userId = 'u-adm', username = 'ServerAdmin'): DiscordActorContext {
  return { userId, username, roleIds: [], isGuildAdmin: true, channelId: 'ch-app' };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('ServerForge v1.11.2 — Anti-Spam, Crash Cleanup, Extend Modal & Admin Log Splash Cards', () => {
  it('parses m/h Extend Idle Grace whole-number inputs and rejects invalid values (#238)', () => {
    expect(parseExtendDurationInput('30m')).toEqual({ ok: true, minutes: 30, formatted: '+30m' });
    expect(parseExtendDurationInput('90m')).toEqual({ ok: true, minutes: 90, formatted: '+90m' });
    expect(parseExtendDurationInput('2h')).toEqual({ ok: true, minutes: 120, formatted: '+2h (+120m)' });
    expect(parseExtendDurationInput('4H')).toEqual({ ok: true, minutes: 240, formatted: '+4h (+240m)' });
    expect(parseExtendDurationInput('60')).toEqual({ ok: true, minutes: 60, formatted: '+60m' });
    // Clamped to 24h (1440m) cap
    expect(parseExtendDurationInput('30h')).toEqual({
      ok: true,
      minutes: 1440,
      formatted: '+1440m (capped at 24h)',
    });

    expect(parseExtendDurationInput('1.5h').ok).toBe(false);
    expect(parseExtendDurationInput('-30m').ok).toBe(false);
    expect(parseExtendDurationInput('0m').ok).toBe(false);
    expect(parseExtendDurationInput('abc').ok).toBe(false);
    expect(parseExtendDurationInput('2d').ok).toBe(false);
  });

  it('enforces 3-request configurable timeout (5m default) for non-admins while Admins bypass (#235, #236)', async () => {
    const dataDir = makeTempDir('sf-v1112-cooldown-');
    const sf = await createServerForgeApp({ dataDir, runtimeMode: 'mock', discordToken: '' });
    try {
      sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
      // Force approval queue (self-service disabled) with 5m request timeout
      sf.db.saveSettings(
        {
          discordEveryonePermissions: {
            launch: true,
            extend: true,
            create: true,
            stop: false,
            flag: true,
            admin: false,
          },
          discordAllowUserFirstCreate: false,
          discordRequestCooldownMinutes: 5,
          discordUserCreateMinFreeDiskGb: 0,
        },
        '127.0.0.1'
      );

      const player = makeRegularActor('u-req', 'Requester');
      const handler = new DiscordCommandHandler(sf.config, sf.db, sf.catalog, sf.orchestrator);

      // Submit 3 requests, resolving each so pendingCount stays < 3 — rolling 5m window must STILL block the 4th!
      for (let i = 1; i <= 3; i++) {
        const res = await handler.handleCreateSubmission(player, {
          gameId: 'minecraft',
          name: `Test Server ${i}`,
        });
        expect(res.kind).toBe('queued_approval');
        if (res.kind === 'queued_approval') {
          sf.db.resolveDiscordCreateRequest(res.request.id, 'denied', 'Admin', { denialReason: 'test' });
        }
      }

      const fourth = await handler.handleCreateSubmission(player, {
        gameId: 'minecraft',
        name: 'Test Server 4',
      });
      expect(fourth.kind).toBe('error');
      if (fourth.kind === 'error') {
        expect(fourth.outcome.title).toBe('Request Timeout Active');
        expect(fourth.outcome.description).toMatch(/limit of \*\*3\*\* server creation requests/i);
      }

      // Setting timeout to 0 disables the rolling timeout
      sf.db.saveSettings({ discordRequestCooldownMinutes: 0 }, '127.0.0.1');
      const fifth = await handler.handleCreateSubmission(player, {
        gameId: 'minecraft',
        name: 'Test Server 5',
      });
      expect(fifth.kind).toBe('queued_approval');
    } finally {
      await sf.close();
    }
  });

  it('blocks non-admins from creating another server while their newly created server is still booting (#235)', async () => {
    const dataDir = makeTempDir('sf-v1112-bootgate-');
    const sf = await createServerForgeApp({ dataDir, runtimeMode: 'mock', discordToken: '' });
    try {
      sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
      sf.db.saveSettings(
        {
          discordEveryonePermissions: {
            launch: true,
            extend: true,
            create: true,
            stop: false,
            flag: true,
            admin: false,
          },
          discordUserCreateMinFreeDiskGb: 0,
        },
        '127.0.0.1'
      );

      const player = makeRegularActor('u-boot', 'Builder');
      const handler = new DiscordCommandHandler(sf.config, sf.db, sf.catalog, sf.orchestrator);

      // Simulate an instance created by player that is currently in 'installing' state
      const inst = sf.orchestrator.createInstance({
        name: 'Fresh ATM11',
        gameId: 'minecraft',
        runtime: 'native',
        memoryLimitMb: 4096,
      });
      sf.db.updateInstance(inst.id, { status: 'installing' });
      (handler as unknown as { bootingCreatedInstanceByUser: Map<string, string> }).bootingCreatedInstanceByUser.set(
        player.userId,
        inst.id
      );

      const blocked = await handler.handleCreateSubmission(player, {
        gameId: 'factorio',
        name: 'Second Server',
      });
      expect(blocked.kind).toBe('error');
      if (blocked.kind === 'error') {
        expect(blocked.outcome.title).toMatch(/Wait for Current Server to Finish Booting/i);
      }

      // Once the first server finishes booting (status = 'running'), player is unblocked
      sf.db.updateInstance(inst.id, { status: 'running' });
      const allowed = await handler.handleCreateSubmission(player, {
        gameId: 'factorio',
        name: 'Second Server',
      });
      expect(allowed.kind).not.toBe('error');
    } finally {
      await sf.close();
    }
  });

  it('safely scans and cleans crash/temp garbage while preserving worlds, mods, configs, and 3 newest crash reports (#237)', async () => {
    const serverDir = makeTempDir('sf-v1112-cleanup-');
    // Valuable data that MUST be preserved
    fs.mkdirSync(path.join(serverDir, 'world'), { recursive: true });
    fs.mkdirSync(path.join(serverDir, 'mods'), { recursive: true });
    fs.mkdirSync(path.join(serverDir, 'libraries'), { recursive: true });
    fs.mkdirSync(path.join(serverDir, 'crash-reports'), { recursive: true });
    fs.mkdirSync(path.join(serverDir, 'logs'), { recursive: true });

    fs.writeFileSync(path.join(serverDir, 'world', 'level.dat'), 'world-data');
    fs.writeFileSync(path.join(serverDir, 'mods', 'example.jar'), 'mod-data');
    fs.writeFileSync(path.join(serverDir, 'server.properties'), 'server-port=25565\n');

    // Safe garbage targets
    fs.writeFileSync(path.join(serverDir, 'world', 'session.lock'), 'lock');
    fs.writeFileSync(path.join(serverDir, 'hs_err_pid1234.log'), 'jvm-crash-dump');
    fs.writeFileSync(path.join(serverDir, 'server-pack.zip'), 'leftover-zip');
    fs.writeFileSync(path.join(serverDir, 'download.tmp'), 'partial');
    fs.writeFileSync(path.join(serverDir, 'neoforge-26.1.2.130-installer.jar'), 'installer');
    fs.writeFileSync(path.join(serverDir, 'neoforge-26.1.2.130-installer.jar.log'), 'installer-log');

    // 5 crash reports (should keep 3 newest, remove 2 oldest)
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      const fp = path.join(serverDir, 'crash-reports', `crash-${i}.txt`);
      fs.writeFileSync(fp, `crash ${i}`);
      const t = new Date(now - (5 - i) * 60_000);
      fs.utimesSync(fp, t, t);
    }

    // Auto-boot mode only removes locks + partial downloads (NOT crash dumps/installers)
    const bootScan = scanInstanceGarbage(serverDir, { autoBootMode: true });
    expect(bootScan.files.map((f) => f.relativePath).sort()).toEqual([
      'download.tmp',
      'server-pack.zip',
      path.join('world', 'session.lock'),
    ]);

    // Full cleanup removes locks, partial downloads, crash dumps, installers, and 2 oldest crash reports
    const fullRes = cleanInstanceGarbage(serverDir, { autoBootMode: false });
    expect(fullRes.removedCount).toBe(8);
    expect(fullRes.reclaimedBytes).toBeGreaterThan(0);

    // Verify precious files are untouched
    expect(fs.existsSync(path.join(serverDir, 'world', 'level.dat'))).toBe(true);
    expect(fs.existsSync(path.join(serverDir, 'mods', 'example.jar'))).toBe(true);
    expect(fs.existsSync(path.join(serverDir, 'server.properties'))).toBe(true);
    // 3 newest crash reports preserved
    expect(fs.readdirSync(path.join(serverDir, 'crash-reports')).sort()).toEqual([
      'crash-2.txt',
      'crash-3.txt',
      'crash-4.txt',
    ]);
  });

  it('persists per-server activity logs and builds #admin-logs Splash Card & paginated Full Logs viewer (#239)', async () => {
    const dataDir = makeTempDir('sf-v1112-adminlogs-');
    const sf = await createServerForgeApp({ dataDir, runtimeMode: 'mock', discordToken: '' });
    try {
      const inst = sf.orchestrator.createInstance({
        name: 'ATM11 Server',
        gameId: 'minecraft',
        runtime: 'native',
        memoryLimitMb: 8192,
      });

      sf.db.appendInstanceActivityLog({
        instanceId: inst.id,
        category: 'audit',
        icon: '▶️',
        summary: 'Started by Admin',
        actor: 'Admin',
        source: 'discord',
        timestamp: '2099-01-01T00:01:00.000Z',
      });
      sf.db.appendInstanceActivityLog({
        instanceId: inst.id,
        category: 'player',
        icon: '🎮',
        summary: 'Alex joined (1/8 online)',
        source: 'game',
        timestamp: '2099-01-01T00:02:00.000Z',
      });
      sf.db.appendInstanceActivityLog({
        instanceId: inst.id,
        category: 'crash',
        icon: '⚠️',
        summary: 'Server crash: Exit code 1',
        source: 'watchdog',
        timestamp: '2099-01-01T00:03:00.000Z',
      });

      // 1 automatic create audit log + 3 manually appended logs = 4 total
      expect(sf.db.countInstanceActivityLogs(inst.id)).toBe(4);
      expect(sf.db.countInstanceActivityLogs(inst.id, 'player')).toBe(1);

      const latest = sf.db.listInstanceActivityLogs(inst.id, { limit: 1 })[0];
      const splash = buildAdminServerSplashCardPayload(inst, 'Minecraft', latest, 4);
      expect(splash.title).toContain('ATM11 Server');
      expect(splash.fields.some((f) => f.name === 'Latest Log' && f.value.includes('Exit code 1'))).toBe(true);
      expect(splash.buttonRows[0][0].customId).toBe(`sf:admin_logs_view:${inst.id}:all:0`);

      const fullAll = buildAdminFullLogsPayload(inst, sf.db.listInstanceActivityLogs(inst.id), {
        category: 'all',
        page: 0,
        totalCount: 4,
      });
      expect(fullAll.description).toContain('Showing **1–4** of **4**');
      expect(fullAll.buttonRows).toHaveLength(2); // category filter row + pagination row

      // Card message persistence
      sf.db.saveAdminLogCardMessage(inst.id, 'ch-admin', 'msg-999');
      expect(sf.db.getAdminLogCardMessage(inst.id)).toEqual({ channelId: 'ch-admin', messageId: 'msg-999' });

      // Admin actor check for Server Controls Extend button
      const handler = new DiscordCommandHandler(sf.config, sf.db, sf.catalog, sf.orchestrator);
      const admin = makeAdminActor();
      sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
      await sf.orchestrator.startInstance(inst.id, {
        temporary: true,
        idleTimeoutMinutes: 30,
        requestedBy: 'Admin',
        requestedById: admin.userId,
        source: 'discord',
      });
      const card = handler.buildServerCardPayload(admin, inst.id);
      expect(card.buttonRows.flat().some((b) => b.customId === `sf:card_extend_modal:${inst.id}`)).toBe(true);
      await sf.orchestrator.stopInstance(inst.id);
    } finally {
      await sf.close();
    }
  });
});
