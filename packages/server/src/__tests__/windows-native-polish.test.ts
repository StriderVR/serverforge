import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SystemSettingsSchema } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import { SleepGuardService, type SleepGuardWorker } from '../services/sleep-guard-service.js';
import { buildWindowsToastScript, escapeXmlText, WindowsToastService } from '../services/windows-toast-service.js';
import {
  buildWindowsTrayScript,
  formatTrayTooltip,
  parseTrayCliFlags,
  shouldAutoOpenBrowserOnLaunch,
  shouldStartWindowsTray,
} from '../services/windows-tray-service.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sf-win12-'));
}

describe('Milestone #12 — Windows Native Polish & Always-On Host (#93, #95, #96)', () => {
  const apps: ServerForgeApp[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()!.close();
    }
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('acquires Sleep Guard wake-lock on first server start, holds across multiple servers, releases on last stop/toggle/shutdown (#95)', () => {
    let spawnedCount = 0;
    let closedCount = 0;
    const workers: Array<{ closed: boolean; killed: boolean }> = [];

    const guard = new SleepGuardService({
      platform: 'win32',
      spawnWorker: (): SleepGuardWorker => {
        spawnedCount += 1;
        const state = { closed: false, killed: false };
        workers.push(state);
        return {
          closeStdin: () => {
            if (!state.closed) {
              state.closed = true;
              closedCount += 1;
            }
          },
          kill: () => {
            state.killed = true;
          },
          onExit: () => {},
        };
      },
    });

    // 0 running -> inactive
    expect(guard.sync(0, true).active).toBe(false);
    expect(spawnedCount).toBe(0);

    // 0 -> 1 running -> acquires wake-lock
    const s1 = guard.sync(1, true);
    expect(s1.active).toBe(true);
    expect(s1.runningServerCount).toBe(1);
    expect(spawnedCount).toBe(1);

    // 1 -> 2 running -> stays active without spawning a duplicate worker
    expect(guard.sync(2, true).active).toBe(true);
    expect(spawnedCount).toBe(1);

    // 2 -> 1 running -> stays active
    expect(guard.sync(1, true).active).toBe(true);
    expect(closedCount).toBe(0);

    // Toggle off while running -> releases immediately
    expect(guard.sync(1, false).active).toBe(false);
    expect(closedCount).toBe(1);

    // Toggle back on while running -> re-acquires
    expect(guard.sync(1, true).active).toBe(true);
    expect(spawnedCount).toBe(2);

    // 1 -> 0 running -> releases
    expect(guard.sync(0, true).active).toBe(false);
    expect(closedCount).toBe(2);

    // Shutdown while active -> releases
    guard.sync(1, true);
    expect(guard.getStatus().active).toBe(true);
    guard.close();
    expect(guard.getStatus().active).toBe(false);
    expect(closedCount).toBe(3);

    // Linux is a safe no-op
    const linuxGuard = new SleepGuardService({ platform: 'linux' });
    expect(linuxGuard.isSupported()).toBe(false);
    expect(linuxGuard.sync(2, true).active).toBe(false);
  });

  it('parses System Tray CLI flags, bounds Win32 63-char tooltip, and builds hidden NotifyIcon script (#93)', () => {
    expect(parseTrayCliFlags([], {})).toEqual({ noTray: false, showConsole: false, noBrowser: false });
    expect(parseTrayCliFlags(['--console'], {})).toEqual({
      noTray: false,
      showConsole: true,
      noBrowser: false,
    });
    expect(parseTrayCliFlags(['--no-tray'], {})).toEqual({
      noTray: true,
      showConsole: false,
      noBrowser: false,
    });
    expect(parseTrayCliFlags(['--no-browser'], {})).toEqual({
      noTray: false,
      showConsole: false,
      noBrowser: true,
    });
    expect(parseTrayCliFlags([], { SERVERFORGE_NO_BROWSER: '1' })).toEqual({
      noTray: false,
      showConsole: false,
      noBrowser: true,
    });
    expect(parseTrayCliFlags([], { NO_OPEN_BROWSER: '1' })).toEqual({
      noTray: false,
      showConsole: false,
      noBrowser: true,
    });

    expect(
      shouldAutoOpenBrowserOnLaunch({
        platform: 'win32',
        isSea: true,
        trayFlags: { noBrowser: false },
        openBrowserOnLaunchSetting: true,
      })
    ).toBe(true);
    expect(
      shouldAutoOpenBrowserOnLaunch({
        platform: 'win32',
        isSea: true,
        trayFlags: { noBrowser: false },
        openBrowserOnLaunchSetting: false,
      })
    ).toBe(false);
    expect(
      shouldAutoOpenBrowserOnLaunch({
        platform: 'win32',
        isSea: true,
        trayFlags: { noBrowser: true },
        openBrowserOnLaunchSetting: true,
      })
    ).toBe(false);
    expect(
      shouldAutoOpenBrowserOnLaunch({
        platform: 'win32',
        isSea: false,
        trayFlags: { noBrowser: false },
        openBrowserOnLaunchSetting: true,
      })
    ).toBe(false);
    expect(
      shouldAutoOpenBrowserOnLaunch({
        platform: 'linux',
        isSea: true,
        trayFlags: { noBrowser: false },
        openBrowserOnLaunchSetting: true,
      })
    ).toBe(false);

    expect(
      shouldStartWindowsTray({
        platform: 'win32',
        trayFlags: { noTray: false },
        env: { SERVERFORGE_NO_BROWSER: '1' },
        runtimeMode: 'native',
      })
    ).toBe(true);
    expect(
      shouldStartWindowsTray({
        platform: 'win32',
        trayFlags: { noTray: true },
        env: {},
        runtimeMode: 'native',
      })
    ).toBe(false);
    expect(
      shouldStartWindowsTray({
        platform: 'win32',
        trayFlags: { noTray: false },
        env: { NO_OPEN_BROWSER: '1' },
        runtimeMode: 'native',
      })
    ).toBe(false);
    expect(
      shouldStartWindowsTray({
        platform: 'win32',
        trayFlags: { noTray: false },
        env: {},
        runtimeMode: 'mock',
      })
    ).toBe(false);
    expect(
      shouldStartWindowsTray({
        platform: 'linux',
        trayFlags: { noTray: false },
        env: {},
        runtimeMode: 'native',
      })
    ).toBe(false);

    const tip0 = formatTrayTooltip(0, 'http://localhost:3000');
    expect(tip0).toContain('0 servers running');
    expect(tip0.length).toBeLessThanOrEqual(63);

    const tipLong = formatTrayTooltip(12, 'https://very-long-custom-hostname.internal.example.com:3000');
    expect(tipLong.length).toBeLessThanOrEqual(63);

    const script = buildWindowsTrayScript({
      parentPid: 12345,
      dashboardUrl: 'http://localhost:3000',
      initialRunningCount: 1,
      hideConsoleOnStart: true,
    });
    expect(script).toContain('System.Windows.Forms.NotifyIcon');
    expect(script).toContain('ShowWindow');
    expect(script).toContain('Open Dashboard');
    expect(script).toContain('Check for Updates');
    expect(script).toContain('Quit Safely');
  });

  it('enforces opt-in defaults and per-event switches for Windows Desktop Toasts and escapes XML safely (#96)', () => {
    const defaults = SystemSettingsSchema.parse({});
    expect(defaults.sleepGuardEnabled).toBe(true);
    expect(defaults.windowsToastEnabled).toBe(false);
    expect(defaults.windowsToastOnCrash).toBe(true);
    expect(defaults.windowsToastOnLowDisk).toBe(true);
    expect(defaults.windowsToastOnUpdateReady).toBe(true);
    expect(defaults.windowsToastOnRebootWarning).toBe(true);

    expect(escapeXmlText('<Alert & "Test">')).toBe('&lt;Alert &amp; &quot;Test&quot;&gt;');
    const toastScript = buildWindowsToastScript('Server Crashed', 'Factorio <main> exited');
    expect(toastScript).toContain('ToastNotificationManager');
    expect(toastScript).toContain('Factorio &lt;main&gt; exited');

    const sentScripts: string[] = [];
    const toastSvc = new WindowsToastService({
      platform: 'win32',
      execImpl: (encoded) => sentScripts.push(encoded),
    });

    // Master OFF -> no notifications sent
    expect(toastSvc.notify('crash', 'Crash', 'Body', defaults)).toBe(false);
    expect(sentScripts).toHaveLength(0);

    // Master ON, crash ON, low_disk OFF
    const enabledSettings = SystemSettingsSchema.parse({
      windowsToastEnabled: true,
      windowsToastOnCrash: true,
      windowsToastOnLowDisk: false,
    });
    expect(toastSvc.notify('crash', 'Crash', 'Body', enabledSettings)).toBe(true);
    expect(toastSvc.notify('low_disk', 'Low Disk', 'Body', enabledSettings)).toBe(false);
    expect(sentScripts).toHaveLength(1);

    // Update ready deduplicates per version
    expect(toastSvc.notify('update_ready', 'Update', 'v1.8.0', enabledSettings, '1.8.0')).toBe(true);
    expect(toastSvc.notify('update_ready', 'Update', 'v1.8.0', enabledSettings, '1.8.0')).toBe(false);
    expect(sentScripts).toHaveLength(2);

    // Linux is a safe no-op
    const linuxToast = new WindowsToastService({ platform: 'linux' });
    expect(linuxToast.sendTestToast().supported).toBe(false);
  });

  it('exposes GET /api/host/sleep-guard and POST /api/settings/toast/test and syncs wake-lock on server start/stop', async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    const toastCalls: string[] = [];
    const spawnWorker = vi.fn(
      (): SleepGuardWorker => ({
        closeStdin: vi.fn(),
        kill: vi.fn(),
        onExit: vi.fn(),
      })
    );

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'win32',
      sleepGuardSpawnWorker: spawnWorker,
      windowsToastExecImpl: (encoded) => toastCalls.push(encoded),
    });
    apps.push(sf);

    sf.db.saveSettings({ hostRamReserveGb: 1, maxConcurrentServers: 4 }, '127.0.0.1');
    sf.telemetry.getMemorySnapshot = async () => ({ totalGb: 32, usedGb: 8, freeGb: 24 });

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password1234' },
    });
    const headers = { cookie: setupRes.headers['set-cookie'] as string };

    // Before starting any server: supported=true, enabled=true, active=false
    const beforeRes = await sf.app.inject({ method: 'GET', url: '/api/host/sleep-guard', headers });
    expect(beforeRes.statusCode).toBe(200);
    expect(beforeRes.json()).toMatchObject({ supported: true, enabled: true, active: false, runningServerCount: 0 });

    // Start a server -> sleepGuard activates automatically
    const mc = sf.orchestrator.createInstance({
      name: 'Sleep Guard MC',
      gameId: 'minecraft',
      config: {},
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(mc.id, { temporary: false });

    const runningRes = await sf.app.inject({ method: 'GET', url: '/api/host/sleep-guard', headers });
    expect(runningRes.statusCode).toBe(200);
    expect(runningRes.json()).toMatchObject({ supported: true, enabled: true, active: true, runningServerCount: 1 });
    expect(spawnWorker).toHaveBeenCalledTimes(1);

    // Stop server -> sleepGuard releases automatically
    await sf.orchestrator.stopInstance(mc.id, 'admin', 'web', 'Done');
    const stoppedRes = await sf.app.inject({ method: 'GET', url: '/api/host/sleep-guard', headers });
    expect(stoppedRes.json()).toMatchObject({ active: false, runningServerCount: 0 });

    // Send Test Toast endpoint triggers native toast helper cleanly
    const toastRes = await sf.app.inject({
      method: 'POST',
      url: '/api/settings/toast/test',
      headers,
      payload: {},
    });
    expect(toastRes.statusCode).toBe(200);
    expect(toastRes.json()).toMatchObject({ ok: true, supported: true });
    expect(toastCalls).toHaveLength(1);
  });

  it('persists openBrowserOnLaunch via GET and PUT /api/settings', async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      platformOverride: 'win32',
    });
    apps.push(sf);

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'password1234' },
    });
    const headers = { cookie: setupRes.headers['set-cookie'] as string };

    const initialRes = await sf.app.inject({ method: 'GET', url: '/api/settings', headers });
    expect(initialRes.statusCode).toBe(200);
    expect(initialRes.json().openBrowserOnLaunch).toBe(true);

    const updateRes = await sf.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers,
      payload: { openBrowserOnLaunch: false },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().openBrowserOnLaunch).toBe(false);

    const afterRes = await sf.app.inject({ method: 'GET', url: '/api/settings', headers });
    expect(afterRes.statusCode).toBe(200);
    expect(afterRes.json().openBrowserOnLaunch).toBe(false);
  });
});
