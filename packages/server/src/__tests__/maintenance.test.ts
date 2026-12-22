import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import {
  buildBroadcastCommand,
  formatMaintenanceMessage,
  sanitizeBroadcastMessage,
} from '../services/maintenance-service.js';

describe('MaintenanceService — Managed Daily PC Reboots (#175) & Windows Start-on-Boot (#174)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(onReboot: (reason: string) => void): Promise<ServerForgeApp> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-maint-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
      osRebootExecutor: async (reason) => {
        onReboot(reason);
      },
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return sf;
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('sanitises custom messages, substitutes placeholders, and escapes Palworld spaces', () => {
    const dirty = 'Hello\r\n/stop\x07  world   at {time} ({minutes}m / grace {graceMinutes}m)';
    const formatted = formatMaintenanceMessage(dirty, { minutes: 5, time: '06:00', graceMinutes: 60 });
    expect(formatted).toBe('Hello /stop world at 06:00 (5m / grace 60m)');
    expect(sanitizeBroadcastMessage('a'.repeat(250)).length).toBe(200);

    expect(
      buildBroadcastCommand(
        { broadcastCommand: 'say {message}', playerCount: 'query' },
        'SERVER RESTART IN 5 MINUTE(S) at 06:00.'
      )
    ).toBe('say SERVER RESTART IN 5 MINUTE(S) at 06:00.');

    const tellrawCmd = buildBroadcastCommand(
      { broadcastCommand: 'tellraw @a {"text":"{message}"}', escapeJson: true, playerCount: 'query' },
      'Quote "test" \\ path $& ok'
    );
    expect(tellrawCmd).toBe('tellraw @a {"text":"Quote \\"test\\" \\\\ path $& ok"}');
    expect(JSON.parse(tellrawCmd!.slice('tellraw @a '.length))).toEqual({
      text: 'Quote "test" \\ path $& ok',
    });

    expect(
      buildBroadcastCommand(
        { broadcastCommand: 'Broadcast {message}', escapeSpacesWith: '_', playerCount: 'query' },
        'RESTARTING IN 1 MINUTE.'
      )
    ).toBe('Broadcast RESTARTING_IN_1_MINUTE.');

    expect(buildBroadcastCommand({ broadcastCommand: 'unsupported', playerCount: 'unsupported' }, 'Hello')).toBeNull();
  });

  it('sends [15, 5, 1] countdown warnings in-game & to notices, never resets early, and resumes running servers by default', async () => {
    const rebootReasons: string[] = [];
    const sf = await makeApp((r) => rebootReasons.push(r));

    // Defaults: 06:00, [15, 5, 1], maxGrace 60, resume_running
    sf.db.saveSettings({ dailyRebootEnabled: true });

    const mc = sf.orchestrator.createInstance({
      name: 'ATM10 Main',
      gameId: 'minecraft',
      config: {},
      autoStart: false,
      discordEnabled: true,
      startImmediately: false,
    });
    const sat = sf.orchestrator.createInstance({
      name: 'Factory',
      gameId: 'satisfactory',
      config: {},
      autoStart: false,
      discordEnabled: true,
      startImmediately: false,
    });

    await sf.orchestrator.startInstance(mc.id);
    await sf.orchestrator.startInstance(sat.id);

    const mcLogs: string[] = [];
    const satLogs: string[] = [];
    sf.orchestrator.on('console:line', (ev: { instanceId: string; line: string }) => {
      if (ev.instanceId === mc.id) mcLogs.push(ev.line);
      if (ev.instanceId === sat.id) satLogs.push(ev.line);
    });

    const notices: Array<{ kind: string; message: string }> = [];
    sf.maintenance.on('notice', (n) => notices.push(n));

    // Status exposes planned warnings & server capabilities
    const status = sf.maintenance.getStatus(new Date(2026, 10, 26, 5, 0, 0));
    expect(status.dailyRebootTime).toBe('06:00');
    expect(status.warningMinutes).toEqual([15, 5, 1]);
    expect(status.plannedWarningTimes.map((w) => w.minutesBefore)).toEqual([15, 5, 1]);
    expect(status.runningServerCapabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: mc.id, inGameWarningsSupported: true, playerCountSupported: true }),
        expect.objectContaining({ id: sat.id, inGameWarningsSupported: false, playerCountSupported: false }),
      ])
    );

    // 05:45 -> 15-min warning (0 players online, must NOT reset early!)
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 5, 45, 0))).toBe('warned');
    expect(rebootReasons).toHaveLength(0);
    expect(notices[0]).toEqual({
      kind: 'warning',
      message: 'SERVER RESTART IN 15 MINUTE(S) at 06:00.',
    });
    expect(mcLogs.some((l) => l.includes('> tellraw @a {"text":"SERVER RESTART IN 15 MINUTE(S) at 06:00."}'))).toBe(
      true
    );
    // Satisfactory has broadcastCommand: unsupported -> no in-game console command sent
    expect(satLogs.some((l) => l.includes('SERVER RESTART'))).toBe(false);

    // 05:50 -> still idle (no early reset even though empty)
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 5, 50, 0))).toBe('idle');
    expect(rebootReasons).toHaveLength(0);

    // 05:55 -> 5-min warning
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 5, 55, 0))).toBe('warned');
    expect(notices[1].message).toBe('SERVER RESTART IN 5 MINUTE(S) at 06:00.');

    // 05:59 -> 1-min warning
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 5, 59, 0))).toBe('warned');
    expect(notices[2].message).toBe('SERVER RESTART IN 1 MINUTE(S) at 06:00.');

    // 06:00 -> empty (and Satisfactory unknown player count treated as empty) -> reboots
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 6, 0, 5))).toBe('rebooted');
    expect(rebootReasons).toHaveLength(1);
    expect(notices[3]).toEqual({
      kind: 'rebooting',
      message: "RESTARTING NOW. We'll be back in a few minutes!",
    });
    expect(
      mcLogs.some((l) => l.includes('> tellraw @a {"text":"RESTARTING NOW. We\'ll be back in a few minutes!"}'))
    ).toBe(true);
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('stopped');
    expect(sf.orchestrator.getInstance(sat.id)?.status).toBe('stopped');

    // Default resume policy (resume_running) restarts both servers on boot
    const resumed = await sf.updater.resumeServersOnStartup();
    expect(resumed.postRebootNotify).toBe(true);
    expect(resumed.resumedIds.sort()).toEqual([mc.id, sat.id].sort());
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('running');
    expect(sf.orchestrator.getInstance(sat.id)?.status).toBe('running');
  });

  it('defers in 15-min steps while players are online and forces reset after maxGrace with a final 1-min warning', async () => {
    const rebootReasons: string[] = [];
    const sf = await makeApp((r) => rebootReasons.push(r));

    sf.db.saveSettings({
      dailyRebootEnabled: true,
      dailyRebootTime: '06:00',
      dailyRebootDelayIfPlayersOnline: true,
      dailyRebootMaxGraceMinutes: 30,
      dailyRebootResumePolicy: 'autostart_only',
    });

    const mc = sf.orchestrator.createInstance({
      name: 'Always On MC',
      gameId: 'minecraft',
      config: {},
      autoStart: true,
      discordEnabled: true,
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(mc.id);
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, ['NightOwl']);

    const notices: Array<{ kind: string; message: string }> = [];
    sf.maintenance.on('notice', (n) => notices.push(n));

    // 06:00 -> deferred to 06:15
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 6, 0, 5))).toBe('deferred');
    expect(notices.at(-1)).toEqual({
      kind: 'deferred',
      message: 'Players are still online - Restart delayed until 06:15. Please finish up and log out.',
    });

    // 06:15 -> still online -> deferred to 06:30 (maxGrace deadline)
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 6, 15, 5))).toBe('deferred');
    expect(notices.at(-1)?.message).toContain('06:30');

    // 06:29 -> final 1-minute warning before forced reset at 06:30
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 6, 29, 5))).toBe('warned');
    expect(notices.at(-1)).toEqual({
      kind: 'warning',
      message: 'RESTARTING IN 1 MINUTE.',
    });
    expect(rebootReasons).toHaveLength(0);

    // 06:30 -> max grace reached -> forced reboot even though NightOwl is still online
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 6, 30, 5))).toBe('rebooted');
    expect(rebootReasons).toHaveLength(1);
    expect(sf.orchestrator.getInstance(mc.id)?.status).toBe('stopped');
  });

  it('supports custom warning messages with placeholders', async () => {
    const sf = await makeApp(() => {});
    sf.db.saveSettings({
      dailyRebootEnabled: true,
      dailyRebootTime: '06:00',
      dailyRebootWarningMinutes: [10],
      dailyRebootWarningMessage: 'Heads up! Reboot in {minutes}m ({time}), max grace {graceMinutes}m.',
    });

    const notices: Array<{ kind: string; message: string }> = [];
    sf.maintenance.on('notice', (n) => notices.push(n));

    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 5, 50, 0))).toBe('warned');
    expect(notices[0].message).toBe('Heads up! Reboot in 10m (06:00), max grace 60m.');
  });

  it('registers Windows Startup folder shortcut with strict error handling, cleans legacy task, and supports Linux XDG autostart (#177)', async () => {
    const sf = await makeApp(() => {});

    // 1. Unsupported platform (e.g. darwin)
    sf.maintenance.setWindowsTestHooks({ platform: 'darwin', psRunner: null });
    const unsupported = await sf.maintenance.getWindowsAutostartStatus();
    expect(unsupported.supported).toBe(false);
    expect(unsupported.enabled).toBe(false);

    // 2. Linux XDG autostart (~/.config/autostart/serverforge.desktop)
    const xdgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-xdg-'));
    cleanups.push(async () => fs.rmSync(xdgDir, { recursive: true, force: true }));
    sf.maintenance.setWindowsTestHooks({ platform: 'linux', psRunner: null, xdgConfigHome: xdgDir });

    const linuxOff = await sf.maintenance.getWindowsAutostartStatus();
    expect(linuxOff.supported).toBe(true);
    expect(linuxOff.enabled).toBe(false);
    expect(linuxOff.method).toBe('none');

    const linuxOn = await sf.maintenance.setWindowsAutostart(true, 'startup_shortcut', 'admin');
    expect(linuxOn.enabled).toBe(true);
    expect(linuxOn.method).toBe('xdg_autostart');
    const desktopPath = path.join(xdgDir, 'autostart', 'serverforge.desktop');
    expect(fs.existsSync(desktopPath)).toBe(true);
    expect(fs.readFileSync(desktopPath, 'utf8')).toContain('Name=ServerForge');

    const linuxDisabled = await sf.maintenance.setWindowsAutostart(false, 'startup_shortcut', 'admin');
    expect(linuxDisabled.enabled).toBe(false);
    expect(fs.existsSync(desktopPath)).toBe(false);

    // 3. Windows: legacy broken At-startup Interactive task + AutoAdminLogon=1
    let mockState = {
      taskExists: true,
      taskState: 'Ready',
      taskTriggers: ['MSFT_TaskBootTrigger'],
      taskLogonType: 'Interactive',
      taskCommand: 'C:\\ServerForge\\ServerForge.exe',
      shortcutExists: false,
      shortcutCommand: null as string | null,
      autoLogonEnabled: true,
      autoLogonUser: 'StriderServer',
    };
    const executedScripts: string[] = [];
    let simulateMissingShortcutAfterWrite = false;

    sf.maintenance.setWindowsTestHooks({
      platform: 'win32',
      psRunner: async (script) => {
        executedScripts.push(script);
        if (script.includes('ConvertTo-Json')) {
          return { stdout: JSON.stringify(mockState), stderr: '' };
        }
        if (script.includes('CreateShortcut')) {
          expect(script).toContain("$ErrorActionPreference = 'Stop'");
          if (!simulateMissingShortcutAfterWrite) {
            mockState = {
              ...mockState,
              taskExists: false,
              taskTriggers: [],
              shortcutExists: true,
              shortcutCommand: 'C:\\ServerForge\\ServerForge.exe',
            };
          }
          return { stdout: 'SHORTCUT_OK', stderr: '' };
        }
        if (script.includes('Remove-Item')) {
          mockState = {
            ...mockState,
            taskExists: false,
            taskTriggers: [],
            shortcutExists: false,
            shortcutCommand: null,
          };
          return { stdout: 'OK', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const legacyStatus = await sf.maintenance.getWindowsAutostartStatus();
    expect(legacyStatus.supported).toBe(true);
    expect(legacyStatus.enabled).toBe(false);
    expect(legacyStatus.method).toBe('legacy_startup_task');
    expect(legacyStatus.legacyAtStartupTaskDetected).toBe(true);
    expect(legacyStatus.autoLogonEnabled).toBe(true);
    // When OFF, note must say "Ready for unattended reboots once startup is enabled" (not "will launch")
    expect(legacyStatus.notes.some((n) => n.includes('Ready for unattended reboots once startup is enabled'))).toBe(
      true
    );

    // 4. Enable -> writes Windows Startup folder shortcut & removes legacy task
    const enabled = await sf.maintenance.setWindowsAutostart(true, 'startup_shortcut', 'admin');
    expect(enabled.enabled).toBe(true);
    expect(enabled.method).toBe('startup_shortcut');
    expect(enabled.legacyAtStartupTaskDetected).toBe(false);
    expect(enabled.notes.some((n) => n.includes('ServerForge will launch automatically'))).toBe(true);

    // 5. Disable -> removes shortcut and task
    const disabled = await sf.maintenance.setWindowsAutostart(false, 'startup_shortcut', 'admin');
    expect(disabled.enabled).toBe(false);
    expect(disabled.method).toBe('none');

    // 6. If shortcut is not detected after write, setWindowsAutostart must throw instead of silently returning OFF
    simulateMissingShortcutAfterWrite = true;
    await expect(sf.maintenance.setWindowsAutostart(true, 'startup_shortcut', 'admin')).rejects.toThrow(
      /not detected/i
    );
  });

  it('treats 0-minute max grace period identically to disabling player grace period (#178)', async () => {
    const rebootReasons: string[] = [];
    const sf = await makeApp((r) => rebootReasons.push(r));

    const saved = sf.db.saveSettings({
      dailyRebootEnabled: true,
      dailyRebootTime: '06:00',
      dailyRebootDelayIfPlayersOnline: true,
      dailyRebootMaxGraceMinutes: 0,
    });
    expect(saved.dailyRebootMaxGraceMinutes).toBe(0);
    expect(saved.dailyRebootDelayIfPlayersOnline).toBe(false);
    expect(sf.maintenance.getStatus().delayIfPlayersOnline).toBe(false);

    const mc = sf.orchestrator.createInstance({
      name: 'Grace Zero MC',
      gameId: 'minecraft',
      config: {},
      autoStart: false,
      discordEnabled: true,
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(mc.id);
    sf.runtimeManager.mock.setSimulatedPlayers(mc.id, ['PlayerOne']);

    // With 0m grace, reboot fires immediately at 06:00 without deferring
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 6, 0, 5))).toBe('rebooted');
    expect(rebootReasons).toHaveLength(1);
  });

  it('skips temp-booted servers during nightly reboot resume while preserving them across self-updates (#184)', async () => {
    const rebootReasons: string[] = [];
    const sf = await makeApp((r) => rebootReasons.push(r));

    sf.db.saveSettings({
      dailyRebootEnabled: true,
      dailyRebootTime: '06:00',
      dailyRebootResumePolicy: 'resume_running',
    });

    const permanentMc = sf.orchestrator.createInstance({
      name: 'Permanent SMP',
      gameId: 'minecraft',
      config: {},
      autoStart: false,
      discordEnabled: true,
      startImmediately: false,
    });
    const tempPal = sf.orchestrator.createInstance({
      name: 'Temp Palworld',
      gameId: 'palworld',
      config: {},
      autoStart: false,
      discordEnabled: true,
      startImmediately: false,
    });

    // Boot one permanent server and one temporary Discord server
    await sf.orchestrator.startInstance(permanentMc.id);
    await sf.orchestrator.startInstance(tempPal.id, {
      temporary: true,
      idleTimeoutMinutes: 45,
      requestedBy: 'Alex',
      source: 'discord',
    });

    // 1. Self-update ('update') preserves BOTH permanent and temp-booted servers
    const updateState = sf.updater.saveResumeState('update', { includeRunning: true });
    expect(updateState.servers.map((s) => s.instanceId).sort()).toEqual([permanentMc.id, tempPal.id].sort());

    // 2. Nightly reboot ('reboot') skips temp-booted servers even under resume_running!
    expect(await sf.maintenance.runTick(new Date(2026, 10, 26, 6, 0, 5))).toBe('rebooted');
    expect(rebootReasons).toHaveLength(1);
    expect(sf.orchestrator.getInstance(permanentMc.id)?.status).toBe('stopped');
    expect(sf.orchestrator.getInstance(tempPal.id)?.status).toBe('stopped');

    const resumed = await sf.updater.resumeServersOnStartup();
    expect(resumed.postRebootNotify).toBe(true);
    expect(resumed.resumedIds).toEqual([permanentMc.id]);
    expect(sf.orchestrator.getInstance(permanentMc.id)?.status).toBe('running');
    expect(sf.orchestrator.getInstance(tempPal.id)?.status).toBe('stopped');
  });
});
