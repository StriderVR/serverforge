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
      buildBroadcastCommand({ broadcastCommand: 'say {message}', playerCount: 'query' }, 'SERVER RESTART IN 5 MINUTE(S) at 06:00.')
    ).toBe('say SERVER RESTART IN 5 MINUTE(S) at 06:00.');

    expect(
      buildBroadcastCommand(
        { broadcastCommand: 'Broadcast {message}', escapeSpacesWith: '_', playerCount: 'query' },
        'RESTARTING IN 1 MINUTE.'
      )
    ).toBe('Broadcast RESTARTING_IN_1_MINUTE.');

    expect(
      buildBroadcastCommand({ broadcastCommand: 'unsupported', playerCount: 'unsupported' }, 'Hello')
    ).toBeNull();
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
    expect(mcLogs.some((l) => l.includes('> say SERVER RESTART IN 15 MINUTE(S) at 06:00.'))).toBe(true);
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
    expect(mcLogs.some((l) => l.includes("> say RESTARTING NOW. We'll be back in a few minutes!"))).toBe(true);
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

  it('detects legacy At-startup task, registers logon task, falls back to Startup shortcut on Access Denied, and unregisters cleanly (#174)', async () => {
    const sf = await makeApp(() => {});

    // 1. Non-Windows platform
    sf.maintenance.setWindowsTestHooks({ platform: 'linux', psRunner: null });
    const nonWin = await sf.maintenance.getWindowsAutostartStatus();
    expect(nonWin.supported).toBe(false);
    expect(nonWin.enabled).toBe(false);

    // 2. Windows: legacy broken At-startup Interactive task + AutoAdminLogon=0
    let mockState = {
      taskExists: true,
      taskState: 'Ready',
      taskTriggers: ['MSFT_TaskBootTrigger'],
      taskLogonType: 'Interactive',
      taskCommand: 'C:\\ServerForge\\ServerForge.exe',
      shortcutExists: false,
      shortcutCommand: null as string | null,
      autoLogonEnabled: false,
      autoLogonUser: 'ServerAdmin',
    };
    const executedScripts: string[] = [];
    let failTaskRegistrationWithAccessDenied = false;

    sf.maintenance.setWindowsTestHooks({
      platform: 'win32',
      psRunner: async (script) => {
        executedScripts.push(script);
        if (script.includes('ConvertTo-Json')) {
          return { stdout: JSON.stringify(mockState), stderr: '' };
        }
        if (script.includes('Register-ScheduledTask')) {
          if (failTaskRegistrationWithAccessDenied) {
            throw new Error('Access is denied. (0x80070005)');
          }
          mockState = {
            ...mockState,
            taskExists: true,
            taskTriggers: ['MSFT_TaskLogonTrigger'],
            taskLogonType: 'Interactive',
            shortcutExists: false,
          };
          return { stdout: 'TASK_OK', stderr: '' };
        }
        if (script.includes('CreateShortcut')) {
          mockState = {
            ...mockState,
            taskExists: false,
            taskTriggers: [],
            shortcutExists: true,
            shortcutCommand: 'C:\\ServerForge\\ServerForge.exe',
          };
          return { stdout: 'SHORTCUT_OK', stderr: '' };
        }
        if (script.includes('Unregister-ScheduledTask')) {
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
    expect(legacyStatus.autoLogonEnabled).toBe(false);
    expect(legacyStatus.notes.some((n) => n.includes('legacy'))).toBe(true);
    expect(legacyStatus.notes.some((n) => n.includes('Auto-Logon'))).toBe(true);

    // 3. Enable -> replaces legacy task with working AtLogOn task
    const enabledTask = await sf.maintenance.setWindowsAutostart(true, 'logon_task', 'admin');
    expect(enabledTask.enabled).toBe(true);
    expect(enabledTask.method).toBe('logon_task');
    expect(enabledTask.legacyAtStartupTaskDetected).toBe(false);
    expect(executedScripts.some((s) => s.includes('-AtLogOn'))).toBe(true);

    // 4. Disable -> removes task and shortcut
    const disabled = await sf.maintenance.setWindowsAutostart(false, 'logon_task', 'admin');
    expect(disabled.enabled).toBe(false);
    expect(disabled.method).toBe('none');

    // 5. Access denied on Task Scheduler -> automatically falls back to Startup-folder shortcut
    failTaskRegistrationWithAccessDenied = true;
    const fallbackStatus = await sf.maintenance.setWindowsAutostart(true, 'logon_task', 'admin');
    expect(fallbackStatus.enabled).toBe(true);
    expect(fallbackStatus.method).toBe('startup_shortcut');
  });
});
