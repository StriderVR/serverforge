import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createServerForgeApp } from './api/server.js';
import { isSeaExecutable, WORKSPACE_ROOT } from './config.js';
import { probeDockerReadiness, startDockerDaemon } from './runtimes/docker-setup-helper.js';
import {
  parseTrayCliFlags,
  shouldAutoOpenBrowserOnLaunch,
  shouldStartWindowsTray,
  WindowsTrayService,
} from './services/windows-tray-service.js';

function openBrowserOnWindows(url: string): void {
  if (process.platform !== 'win32') return;
  try {
    const child = spawn('cmd', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch {
    // Ignore if browser cannot be opened automatically
  }
}

async function main() {
  const trayFlags = parseTrayCliFlags(process.argv.slice(2));
  const sf = await createServerForgeApp();
  await sf.orchestrator.reconcileOnStartup();
  await sf.network.start(3000);
  sf.upnp.startRenewalLoop(() => sf.orchestrator.listRunningInstances());
  sf.leaseReaper.start(30_000);
  sf.backupScheduler.start(60_000);
  sf.maintenance.start(60_000);
  await sf.discord.start();

  try {
    await sf.firewall.ensurePrivatePopupsSilenced((line) => console.log(line));
  } catch {
    // Non-fatal: startup continues even if Windows Firewall cmdlets are unavailable
  }

  await sf.app.listen({ host: sf.config.host, port: sf.config.port });

  const scheme = sf.httpsActive ? 'https' : 'http';
  const localUrl = `${scheme}://${sf.config.host === '0.0.0.0' ? 'localhost' : sf.config.host}:${sf.config.port}`;
  const netStatus = sf.network.getStatusSync();

  console.log('');
  console.log('======================================================');
  console.log(`  ServerForge v${sf.config.appVersion} Control Plane is ONLINE`);
  console.log(`  Dashboard:    ${localUrl}${sf.httpsActive ? ' (HTTPS/TLS active)' : ''}`);
  console.log(`  Public Host:  ${netStatus.effectiveHost} (${netStatus.effectiveHostSource})`);
  console.log(`  Data Folder:  ${WORKSPACE_ROOT}`);
  console.log(`  Runtime Mode: ${sf.config.runtimeMode}`);
  console.log(`  Templates:    ${sf.catalog.listTemplates().length} games loaded`);
  console.log(
    `  Discord Bot:  ${sf.discord.getEffectiveToken().token ? 'Connecting...' : 'Not configured (configure in Settings -> Discord Bot)'}`
  );
  console.log('======================================================');
  console.log('  Keep this window open while running game servers.');
  console.log('  Press Ctrl+C to save and shut down cleanly.');
  console.log('');

  let shuttingDown = false;
  let tray: WindowsTrayService | null = null;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[ServerForge] Received ${signal}, saving running servers & shutting down cleanly...`);
    try {
      await sf.orchestrator.stopAllRunning('System', 'system', `Host shutdown (${signal})`);
    } catch {
      // ignore during forced exit
    }
    tray?.stop();
    await sf.close();
    process.exit(0);
  };

  // Pure Windows 11 System Tray & Hide-to-Tray mode (#93)
  // Disabled automatically in CI / mock mode or when --no-tray is passed.
  const shouldStartTray = shouldStartWindowsTray({
    platform: process.platform,
    trayFlags,
    env: process.env,
    runtimeMode: sf.config.runtimeMode,
  });

  if (shouldStartTray) {
    tray = new WindowsTrayService({
      dashboardUrl: localUrl,
      initialRunningCount: sf.orchestrator.getRunningCount(),
      hideConsoleOnStart: !trayFlags.showConsole,
    });
    if (tray.start()) {
      sf.orchestrator.on('instance:update', () => {
        tray?.updateStatus(sf.orchestrator.getRunningCount());
      });
      tray.on('open_dashboard', () => {
        openBrowserOnWindows(localUrl);
      });
      tray.on('check_updates', () => {
        void sf.updater
          .checkForUpdates(true)
          .then((status) => {
            if (status.updateAvailable && status.latestVersion) {
              tray?.showBalloon(
                `ServerForge v${status.latestVersion} Available`,
                'Open Settings -> Updates & Maintenance in the dashboard to install.'
              );
              const s = sf.db.getSettings(sf.config.publicHost);
              sf.windowsToast.notify(
                'update_ready',
                `ServerForge v${status.latestVersion} Ready`,
                'A new ServerForge update is available in Settings -> Updates & Maintenance.',
                s,
                status.latestVersion
              );
            } else {
              tray?.showBalloon(
                'ServerForge Is Up to Date',
                `Running latest version v${sf.config.appVersion}.`
              );
            }
          })
          .catch(() => {
            tray?.showBalloon('Update Check Failed', 'Could not reach GitHub Releases. Check your internet connection.');
          });
      });
      tray.on('quit', () => {
        void shutdown('TRAY_QUIT');
      });
    }
  }

  const launchSettings = sf.db.getSettings(sf.config.publicHost);
  if (
    shouldAutoOpenBrowserOnLaunch({
      platform: process.platform,
      isSea: isSeaExecutable(),
      trayFlags,
      openBrowserOnLaunchSetting: launchSettings.openBrowserOnLaunch,
    })
  ) {
    openBrowserOnWindows(localUrl);
  }

  // 0. If Docker is installed but stopped, start Docker Desktop / Engine automatically
  if (sf.config.runtimeMode !== 'mock' && sf.config.runtimeMode !== 'native') {
    const pingDockerFn = async () => {
      const version = await sf.runtimeManager.docker.getDockerVersion();
      if (version !== null) return { ok: true, version };
      return { ok: await sf.runtimeManager.docker.isAvailable(), version: null };
    };
    const dockerStatus = await probeDockerReadiness({
      platform: process.platform,
      runtimeMode: sf.config.runtimeMode,
      pingDocker: pingDockerFn,
    });
    if (dockerStatus.state === 'installed_stopped') {
      const hasDockerAutoStart = sf.orchestrator
        .listInstances()
        .some((inst) => inst.autoStart && inst.runtime === 'docker');
      const hasResumeSnapshot = fs.existsSync(path.join(sf.config.updatesDir, 'resume-state.json'));
      console.log('[Docker] Docker is installed but not running — starting Docker automatically...');
      const dockerWarmupPromise = startDockerDaemon({
        platform: process.platform,
        runtimeMode: sf.config.runtimeMode,
        pingDocker: pingDockerFn,
        onLog: (line) => console.log(line),
      })
        .then((res) => {
          if (!res.ok) {
            console.warn(`[Docker] Auto-start note: ${res.message}`);
          }
        })
        .catch((err) => {
          console.warn('[Docker] Auto-start error:', err);
        });
      if (hasDockerAutoStart || hasResumeSnapshot) {
        await dockerWarmupPromise;
      }
    }
  }

  // 1. Resume any servers remembered across a self-update or managed PC reboot
  const resumeResult = await sf.updater.resumeServersOnStartup();
  const skipAutoStart = new Set(resumeResult.resumedIds);

  // 2. Start any permanent servers marked 'Auto-Start on PC Boot'
  const autoStartedIds = await sf.orchestrator.startAutoStartInstances(skipAutoStart);
  tray?.updateStatus(sf.orchestrator.getRunningCount());

  if (resumeResult.postRebootNotify) {
    const totalBooted = resumeResult.resumedIds.length + autoStartedIds.length;
    setTimeout(() => {
      sf.discord.setMaintenanceBanner(null);
      void sf.discord.sendAdminNotice('security_maintenance', {
        title: 'Server PC Back Online',
        description:
          totalBooted > 0
            ? `ServerForge v${sf.config.appVersion} is back online after reboot and automatically started ${totalBooted} game server(s).`
            : `ServerForge v${sf.config.appVersion} is back online after reboot. Players can boot servers anytime from the App Splash Screen.`,
        color: 0x10b981,
      });
    }, 5000).unref?.();
  }

  // 3. Optional auto-update check on startup (only if enabled in Settings)
  const settings = sf.db.getSettings(sf.config.publicHost);
  if (settings.autoUpdateOnBoot && resumeResult.reason !== 'update') {
    setTimeout(async () => {
      try {
        const status = await sf.updater.checkForUpdates(true);
        if (status.updateAvailable && status.installMode === 'exe') {
          console.log(`[AutoUpdate] Newer release v${status.latestVersion} detected on startup — applying update...`);
          await sf.updater.applyUpdate({
            resumeRunningServers: true,
            actor: 'AutoUpdateOnBoot',
            onShutdownRequested: async () => {
              const forceExit = setTimeout(() => process.exit(0), 2500);
              forceExit.unref?.();
              try {
                tray?.stop();
                await sf.close();
              } finally {
                process.exit(0);
              }
            },
          });
        }
      } catch (err) {
        console.error('[AutoUpdate] Startup update check skipped:', err);
      }
    }, 15_000).unref?.();
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGBREAK', () => void shutdown('SIGBREAK'));
}

main().catch((err) => {
  console.error('[ServerForge] Fatal startup error:', err);
  if (isSeaExecutable() && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('\nPress Enter to exit...', () => {
      rl.close();
      process.exit(1);
    });
  } else {
    process.exit(1);
  }
});
