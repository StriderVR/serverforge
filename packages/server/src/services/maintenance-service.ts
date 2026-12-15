import { execFile } from 'node:child_process';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  MaintenanceServerCapability,
  MaintenanceSpec,
  MaintenanceStatus,
  WindowsAutostartMethod,
  WindowsAutostartStatus,
  WindowsRebootEvent,
  WindowsRebootInspection,
  WindowsScheduledRebootTask,
} from '@serverforge/shared';
import { WORKSPACE_ROOT, type AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import type { ServerOrchestrator } from './orchestrator.js';
import type { UpdaterService } from './updater-service.js';

export type OsRebootExecutor = (reason: string) => Promise<void>;
export type WindowsPowerShellRunner = (
  script: string,
  timeoutMs?: number
) => Promise<{ stdout: string; stderr: string }>;

const MAX_BROADCAST_MESSAGE_LENGTH = 200;

/**
 * Strips newlines and ASCII control characters and enforces a 200-character cap
 * so custom messages cannot inject extra console or RCON commands.
 */
export function sanitizeBroadcastMessage(text: string): string {
  return text
    .replace(/[\r\n\0\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_BROADCAST_MESSAGE_LENGTH);
}

/**
 * Interpolates {minutes}, {time}, and {graceMinutes} placeholders and sanitises
 * the resulting message for safe in-game, Discord, and dashboard delivery.
 */
export function formatMaintenanceMessage(
  template: string,
  vars: { minutes?: number; time: string; graceMinutes?: number }
): string {
  const rendered = template
    .replace(/\{minutes\}/g, String(vars.minutes ?? 0))
    .replace(/\{time\}/g, vars.time)
    .replace(/\{graceMinutes\}/g, String(vars.graceMinutes ?? 0));
  return sanitizeBroadcastMessage(rendered);
}

/**
 * Builds the concrete console/RCON command for a game template's maintenance spec,
 * or returns null when in-game broadcast is marked unsupported.
 */
export function buildBroadcastCommand(spec: MaintenanceSpec, message: string): string | null {
  if (spec.broadcastCommand === 'unsupported') {
    return null;
  }
  const clean = sanitizeBroadcastMessage(message);
  if (!clean) return null;
  let escaped = spec.escapeSpacesWith ? clean.replace(/ /g, spec.escapeSpacesWith) : clean;
  if (spec.escapeJson) {
    escaped = JSON.stringify(escaped).slice(1, -1);
  }
  return spec.broadcastCommand.replace(/\{message\}/g, () => escaped);
}

export class MaintenanceService extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private lastStateDateKey: string | null = null;
  private firedWarningMinutes = new Set<number>();
  private lastExecutedDateKey: string | null = null;
  private deferredUntilMs: number | null = null;
  private graceDeadlineMs: number | null = null;
  private finalWarningFired = false;
  private lastRebootTriggeredAt: string | null = null;
  private rebooting = false;
  private shutdownHandler: (() => Promise<void>) | null = null;
  private platformOverride: NodeJS.Platform | null = null;
  private psRunnerOverride: WindowsPowerShellRunner | null = null;
  private xdgConfigHomeOverride: string | null = null;
  private preStopDelayMs: number;

  constructor(
    private readonly config: AppConfig,
    private readonly db: AppDatabase,
    private readonly orchestrator: ServerOrchestrator,
    private readonly updater: UpdaterService,
    private readonly osRebootExecutor?: OsRebootExecutor
  ) {
    super();
    // Skip the 5s pre-stop pause in unit tests where osRebootExecutor is mocked
    this.preStopDelayMs = osRebootExecutor ? 0 : 5_000;
  }

  setShutdownHandler(handler: () => Promise<void>): void {
    this.shutdownHandler = handler;
  }

  setPreStopDelayMsForTesting(delayMs: number): void {
    this.preStopDelayMs = Math.max(0, delayMs);
  }

  setWindowsTestHooks(hooks: {
    platform?: NodeJS.Platform | null;
    psRunner?: WindowsPowerShellRunner | null;
    xdgConfigHome?: string | null;
  }): void {
    if (hooks.platform !== undefined) this.platformOverride = hooks.platform;
    if (hooks.psRunner !== undefined) this.psRunnerOverride = hooks.psRunner;
    if (hooks.xdgConfigHome !== undefined) this.xdgConfigHomeOverride = hooks.xdgConfigHome;
  }

  private getLinuxAutostartFilePath(): string {
    const configHome =
      this.xdgConfigHomeOverride ||
      process.env.XDG_CONFIG_HOME ||
      path.join(os.homedir(), '.config');
    return path.join(configHome, 'autostart', 'serverforge.desktop');
  }

  private getPlatform(): NodeJS.Platform {
    return this.platformOverride ?? process.platform;
  }

  private runPowerShell(script: string, timeoutMs = 15_000): Promise<{ stdout: string; stderr: string }> {
    if (this.psRunnerOverride) {
      return this.psRunnerOverride(script, timeoutMs);
    }
    return new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: timeoutMs, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(stderr.trim() || err.message));
          } else {
            resolve({ stdout, stderr });
          }
        }
      );
    });
  }

  start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runTick();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private getDateKey(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  private formatHHMM(date: Date): string {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  private resetDailyStateIfNewDay(todayKey: string): void {
    if (this.lastStateDateKey !== todayKey) {
      this.lastStateDateKey = todayKey;
      this.firedWarningMinutes.clear();
      this.deferredUntilMs = null;
      this.graceDeadlineMs = null;
      this.finalWarningFired = false;
    }
  }

  computeNextRebootAt(now = new Date(), dailyRebootTime = '06:00'): Date {
    const [hh, mm] = dailyRebootTime.split(':').map((n) => Number.parseInt(n, 10) || 0);
    const target = new Date(now);
    target.setHours(hh, mm, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    return target;
  }

  getRunningServerCapabilities(): MaintenanceServerCapability[] {
    return this.orchestrator.listRunningInstances().map((inst) => {
      const tpl = this.orchestrator.getTemplate(inst.gameId);
      const pairedSatisfactory =
        tpl?.query.protocol === 'satisfactory-api' &&
        Boolean(String(inst.config.SATISFACTORY_API_TOKEN ?? '').trim());
      return {
        id: inst.id,
        name: inst.name,
        gameName: tpl?.shortName ?? inst.gameId,
        inGameWarningsSupported: Boolean(tpl && tpl.maintenance.broadcastCommand !== 'unsupported'),
        playerCountSupported: Boolean(
          (tpl && tpl.maintenance.playerCount !== 'unsupported') || pairedSatisfactory
        ),
      };
    });
  }

  getStatus(now = new Date()): MaintenanceStatus {
    const settings = this.db.getSettings(this.config.publicHost);
    const nextReboot = settings.dailyRebootEnabled
      ? this.deferredUntilMs && this.deferredUntilMs > now.getTime()
        ? new Date(this.deferredUntilMs)
        : this.computeNextRebootAt(now, settings.dailyRebootTime)
      : null;

    const plannedWarningTimes = nextReboot
      ? settings.dailyRebootWarningMinutes.map((minutesBefore) => ({
          minutesBefore,
          at: new Date(nextReboot.getTime() - minutesBefore * 60_000).toISOString(),
        }))
      : [];

    return {
      enabled: settings.dailyRebootEnabled,
      dailyRebootTime: settings.dailyRebootTime,
      nextRebootAt: nextReboot ? nextReboot.toISOString() : null,
      plannedWarningTimes,
      warningMinutes: settings.dailyRebootWarningMinutes,
      maxGraceMinutes: settings.dailyRebootMaxGraceMinutes,
      delayIfPlayersOnline:
        settings.dailyRebootDelayIfPlayersOnline && settings.dailyRebootMaxGraceMinutes > 0,
      resumePolicy: settings.dailyRebootResumePolicy,
      deferredUntil: this.deferredUntilMs ? new Date(this.deferredUntilMs).toISOString() : null,
      graceDeadlineAt: this.graceDeadlineMs ? new Date(this.graceDeadlineMs).toISOString() : null,
      lastRebootTriggeredAt: this.lastRebootTriggeredAt,
      runningServerCapabilities: this.getRunningServerCapabilities(),
    };
  }

  /**
   * Sends a sanitised in-game maintenance message to every running server whose
   * template supports in-game broadcasts. Failures on individual servers are swallowed
   * so they never block the rest of the broadcast or the scheduled reboot.
   */
  async broadcastToRunningServers(message: string): Promise<number> {
    let sent = 0;
    for (const inst of this.orchestrator.listRunningInstances()) {
      const template = this.orchestrator.getTemplate(inst.gameId);
      if (!template) continue;
      const cmd = buildBroadcastCommand(template.maintenance, message);
      if (!cmd) continue;
      try {
        await this.orchestrator.sendCommand(inst.id, cmd, 'MaintenanceScheduler');
        sent += 1;
      } catch {
        // Non-fatal: server may still be booting or RCON unavailable
      }
    }
    return sent;
  }

  /**
   * Evaluates whether a countdown warning, grace deferral, final warning, or
   * the daily reboot itself should fire. Exposed publicly so tests can drive
   * exact local times deterministically.
   */
  async runTick(now = new Date()): Promise<'idle' | 'warned' | 'deferred' | 'rebooted'> {
    if (this.rebooting) return 'idle';

    const settings = this.db.getSettings(this.config.publicHost);
    if (!settings.dailyRebootEnabled) {
      this.deferredUntilMs = null;
      this.graceDeadlineMs = null;
      this.finalWarningFired = false;
      return 'idle';
    }

    const todayKey = this.getDateKey(now);
    this.resetDailyStateIfNewDay(todayKey);

    if (this.lastExecutedDateKey === todayKey) {
      return 'idle';
    }

    const [hh, mm] = settings.dailyRebootTime.split(':').map((n) => Number.parseInt(n, 10) || 0);
    const scheduledToday = new Date(now);
    scheduledToday.setHours(hh, mm, 0, 0);

    const effectiveTargetMs = this.deferredUntilMs ?? scheduledToday.getTime();
    const msUntilTarget = effectiveTargetMs - now.getTime();

    // 1. Pre-schedule countdown warnings (never reboot early even if servers are empty)
    if (!this.deferredUntilMs && msUntilTarget > 0) {
      const minutesUntil = msUntilTarget / 60_000;
      const sortedWarnings = [...settings.dailyRebootWarningMinutes].sort((a, b) => b - a);
      // Find all warning thresholds whose window has started (minutesUntil <= w) and haven't fired yet
      const dueWarnings = sortedWarnings.filter(
        (w) => minutesUntil <= w && !this.firedWarningMinutes.has(w)
      );
      if (dueWarnings.length > 0) {
        // Mark all due thresholds as fired (handles startup mid-countdown without duplicate spam)
        for (const w of dueWarnings) {
          this.firedWarningMinutes.add(w);
        }
        const mins = Math.max(1, Math.ceil(minutesUntil));
        const msg = formatMaintenanceMessage(settings.dailyRebootWarningMessage, {
          minutes: mins,
          time: this.formatHHMM(scheduledToday),
          graceMinutes: settings.dailyRebootMaxGraceMinutes,
        });
        this.emit('notice', { kind: 'warning', message: msg });
        await this.broadcastToRunningServers(msg);
        return 'warned';
      }
      return 'idle';
    }

    // 2. Final 1-minute warning right before the max-grace deadline arrives
    if (
      this.deferredUntilMs !== null &&
      this.graceDeadlineMs !== null &&
      this.deferredUntilMs >= this.graceDeadlineMs &&
      !this.finalWarningFired &&
      msUntilTarget > 0 &&
      msUntilTarget <= 60_000
    ) {
      this.finalWarningFired = true;
      const msg = formatMaintenanceMessage(settings.dailyRebootFinalMessage, {
        minutes: 1,
        time: this.formatHHMM(new Date(this.graceDeadlineMs)),
        graceMinutes: settings.dailyRebootMaxGraceMinutes,
      });
      this.emit('notice', { kind: 'warning', message: msg });
      await this.broadcastToRunningServers(msg);
      return 'warned';
    }

    // 3. Execution window once the scheduled or deferred time arrives
    if (msUntilTarget <= 0 && msUntilTarget >= -15 * 60_000) {
      if (settings.dailyRebootDelayIfPlayersOnline && settings.dailyRebootMaxGraceMinutes > 0) {
        const graceDeadline = scheduledToday.getTime() + settings.dailyRebootMaxGraceMinutes * 60_000;
        const activePlayers = await this.countTotalOnlinePlayers();

        if (activePlayers > 0) {
          if (now.getTime() < graceDeadline) {
            // Defer in 15-minute steps aligned to the schedule, capped at graceDeadline
            const candidateNext = effectiveTargetMs + 15 * 60_000;
            const nextTargetMs = Math.min(
              Math.max(candidateNext, now.getTime() + 60_000),
              graceDeadline
            );
            this.deferredUntilMs = nextTargetMs;
            this.graceDeadlineMs = graceDeadline;

            const msg = formatMaintenanceMessage(settings.dailyRebootDelayedMessage, {
              minutes: Math.max(1, Math.round((nextTargetMs - now.getTime()) / 60_000)),
              time: this.formatHHMM(new Date(nextTargetMs)),
              graceMinutes: settings.dailyRebootMaxGraceMinutes,
            });
            this.emit('notice', { kind: 'deferred', message: msg });
            await this.broadcastToRunningServers(msg);
            this.db.addAuditLog({
              actor: 'MaintenanceScheduler',
              source: 'system',
              action: 'maintenance.reboot_deferred',
              instanceId: null,
              details: `${msg} (${activePlayers} player(s) online)`,
            });
            return 'deferred';
          }

          // Max grace exhausted: guarantee a final 1-minute warning before forcing reset
          if (!this.finalWarningFired) {
            this.finalWarningFired = true;
            this.graceDeadlineMs = graceDeadline;
            this.deferredUntilMs = now.getTime() + 60_000;
            const msg = formatMaintenanceMessage(settings.dailyRebootFinalMessage, {
              minutes: 1,
              time: this.formatHHMM(new Date(this.deferredUntilMs)),
              graceMinutes: settings.dailyRebootMaxGraceMinutes,
            });
            this.emit('notice', { kind: 'warning', message: msg });
            await this.broadcastToRunningServers(msg);
            return 'warned';
          }
        }
      }

      this.lastExecutedDateKey = todayKey;
      this.deferredUntilMs = null;
      this.graceDeadlineMs = null;
      await this.triggerRebootNow({
        resumeRunningServers: settings.dailyRebootResumePolicy === 'resume_running',
        actor: 'MaintenanceScheduler',
        source: 'system',
        reason: 'Scheduled daily maintenance reboot',
      });
      return 'rebooted';
    }

    return 'idle';
  }

  /**
   * Counts reported online players across all running servers.
   * Unknown / unsupported player counts return 0 (treated as empty; warnings are still sent).
   */
  async countTotalOnlinePlayers(): Promise<number> {
    let total = 0;
    for (const inst of this.orchestrator.listRunningInstances()) {
      const tpl = this.orchestrator.getTemplate(inst.gameId);
      const pairedSatisfactory =
        tpl?.query.protocol === 'satisfactory-api' &&
        Boolean(String(inst.config.SATISFACTORY_API_TOKEN ?? '').trim());
      if (tpl && tpl.maintenance.playerCount === 'unsupported' && !pairedSatisfactory) {
        continue;
      }
      const stats = await this.orchestrator.refreshInstanceStats(inst.id);
      if (typeof stats?.playerCount === 'number' && stats.playerCount > 0) {
        total += stats.playerCount;
      }
    }
    return total;
  }

  async triggerRebootNow(options: {
    resumeRunningServers: boolean;
    extraInstanceIds?: string[];
    actor: string;
    source: 'web' | 'discord' | 'system';
    reason: string;
  }): Promise<{ stoppedServers: number; rememberedServers: number }> {
    if (this.rebooting) {
      throw new Error('A server PC reboot is already in progress.');
    }
    this.rebooting = true;

    try {
      const settings = this.db.getSettings(this.config.publicHost);
      const nowMsg = formatMaintenanceMessage(settings.dailyRebootNowMessage, {
        minutes: 0,
        time: this.formatHHMM(new Date()),
        graceMinutes: settings.dailyRebootMaxGraceMinutes,
      });

      this.emit('notice', { kind: 'rebooting', message: nowMsg });
      await this.broadcastToRunningServers(nowMsg);

      if (this.preStopDelayMs > 0 && this.orchestrator.listRunningInstances().length > 0) {
        await new Promise((r) => setTimeout(r, this.preStopDelayMs));
      }

      const snapshot = this.updater.saveResumeState('reboot', {
        includeRunning: options.resumeRunningServers,
        extraInstanceIds: options.extraInstanceIds,
        postRebootNotify: true,
      });

      const stoppedIds = await this.orchestrator.stopAllRunning(options.actor, options.source, options.reason);

      this.lastRebootTriggeredAt = new Date().toISOString();
      this.db.addAuditLog({
        actor: options.actor,
        source: options.source,
        action: 'maintenance.reboot_pc',
        instanceId: null,
        details: `${options.reason} — saved & stopped ${stoppedIds.length} server(s), ${snapshot.servers.length} queued to resume`,
      });

      if (this.osRebootExecutor) {
        await this.osRebootExecutor(options.reason);
      } else {
        setTimeout(() => {
          void this.executeSystemReboot(options.reason);
        }, 500);
      }

      return {
        stoppedServers: stoppedIds.length,
        rememberedServers: snapshot.servers.length,
      };
    } finally {
      this.rebooting = false;
    }
  }

  private async executeSystemReboot(reason: string): Promise<void> {
    try {
      if (this.shutdownHandler) {
        await this.shutdownHandler();
      }
    } catch {
      // Proceed to OS reboot even if close warns
    }

    if (process.platform === 'win32') {
      execFile('shutdown.exe', ['/r', '/t', '5', '/c', `ServerForge: ${reason}`], () => {
        process.exit(0);
      });
    } else {
      execFile('shutdown', ['-r', '+0', `ServerForge: ${reason}`], () => {
        process.exit(0);
      });
    }
  }

  /**
   * Inspects the real OS startup registration (Windows Startup folder / Scheduled Task,
   * or Linux XDG autostart desktop entry) and Windows AutoAdminLogon status.
   * Never relies on a stale stored flag.
   */
  async getWindowsAutostartStatus(): Promise<WindowsAutostartStatus> {
    const platform = this.getPlatform();

    if (platform === 'linux') {
      const desktopFile = this.getLinuxAutostartFilePath();
      const exists = fs.existsSync(desktopFile);
      let targetCommand: string | null = null;
      if (exists) {
        try {
          const content = fs.readFileSync(desktopFile, 'utf8');
          const execMatch = content.match(/^Exec=(.+)$/m);
          targetCommand = execMatch ? execMatch[1].trim() : null;
        } catch {
          // non-fatal
        }
      }
      return {
        platform: 'linux',
        supported: true,
        enabled: exists,
        method: exists ? 'xdg_autostart' : 'none',
        targetCommand,
        legacyAtStartupTaskDetected: false,
        autoLogonEnabled: null,
        autoLogonUser: null,
        notes: [
          exists
            ? `Autostart entry active at ${desktopFile}.`
            : `Will create an XDG autostart entry at ${desktopFile} when enabled.`,
        ],
      };
    }

    if (platform !== 'win32') {
      return {
        platform,
        supported: false,
        enabled: false,
        method: 'none',
        targetCommand: null,
        legacyAtStartupTaskDetected: false,
        autoLogonEnabled: null,
        autoLogonUser: null,
        notes: [
          'Automatic startup registration is supported on Windows (Startup folder) and Linux (XDG autostart).',
        ],
      };
    }

    const psScript = `
$taskExists = $false
$taskTriggers = @()
$taskLogonType = $null
$taskCommand = $null
$taskState = $null
try {
  $t = Get-ScheduledTask -TaskName 'ServerForge' -ErrorAction SilentlyContinue
  if ($t) {
    $taskExists = $true
    $taskState = [string]$t.State
    $taskLogonType = [string]$t.Principal.LogonType
    $taskTriggers = @($t.Triggers | ForEach-Object { $_.CimClass.CimClassName })
    $taskCommand = ($t.Actions | ForEach-Object { ($_.Execute + ' ' + $_.Arguments).Trim() }) -join ' | '
  }
} catch {}

$shortcutPath = Join-Path ([Environment]::GetFolderPath('Startup')) 'ServerForge.lnk'
$shortcutExists = Test-Path $shortcutPath
$shortcutCommand = $null
if ($shortcutExists) {
  try {
    $sh = New-Object -ComObject WScript.Shell
    $sc = $sh.CreateShortcut($shortcutPath)
    $shortcutCommand = ($sc.TargetPath + ' ' + $sc.Arguments).Trim()
  } catch {}
}

$autoLogon = $false
$autoLogonUser = $null
try {
  $wl = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -ErrorAction SilentlyContinue
  if ($wl) {
    $autoLogon = ([string]$wl.AutoAdminLogon -eq '1')
    if ($wl.DefaultUserName) { $autoLogonUser = [string]$wl.DefaultUserName }
  }
} catch {}

[PSCustomObject]@{
  taskExists = $taskExists
  taskState = $taskState
  taskTriggers = $taskTriggers
  taskLogonType = $taskLogonType
  taskCommand = $taskCommand
  shortcutExists = $shortcutExists
  shortcutCommand = $shortcutCommand
  autoLogonEnabled = $autoLogon
  autoLogonUser = $autoLogonUser
} | ConvertTo-Json -Depth 4 -Compress
`;

    try {
      const { stdout } = await this.runPowerShell(psScript, 10_000);
      const parsed = JSON.parse(stdout.trim() || '{}') as {
        taskExists?: boolean;
        taskState?: string | null;
        taskTriggers?: string | string[];
        taskLogonType?: string | null;
        taskCommand?: string | null;
        shortcutExists?: boolean;
        shortcutCommand?: string | null;
        autoLogonEnabled?: boolean;
        autoLogonUser?: string | null;
      };

      const triggers = Array.isArray(parsed.taskTriggers)
        ? parsed.taskTriggers
        : parsed.taskTriggers
          ? [parsed.taskTriggers]
          : [];
      const taskActive = Boolean(parsed.taskExists && parsed.taskState !== 'Disabled');
      const hasBootTrigger = triggers.some((t) => /BootTrigger/i.test(t));
      const hasLogonTrigger = triggers.some((t) => /LogonTrigger/i.test(t));
      const isInteractive = !parsed.taskLogonType || /^Interactive/i.test(parsed.taskLogonType);

      // The old broken install scripts created a BootTrigger task with Interactive LogonType
      const legacyAtStartupTaskDetected = Boolean(
        taskActive && hasBootTrigger && !hasLogonTrigger && isInteractive
      );

      let method: WindowsAutostartMethod = 'none';
      let enabled = false;
      let targetCommand: string | null = null;
      const notes: string[] = [];

      if (parsed.shortcutExists) {
        method = 'startup_shortcut';
        enabled = true;
        targetCommand = parsed.shortcutCommand || null;
      } else if (taskActive && (hasLogonTrigger || (hasBootTrigger && !isInteractive))) {
        method = 'logon_task';
        enabled = true;
        targetCommand = parsed.taskCommand || null;
      } else if (legacyAtStartupTaskDetected) {
        method = 'legacy_startup_task';
        enabled = false;
        targetCommand = parsed.taskCommand || null;
        notes.push(
          'Detected legacy "ServerForge" At-startup task with Interactive logon. Windows does not run Interactive At-startup tasks until someone logs in — turn startup ON to replace it with a Windows Startup folder entry.'
        );
      }

      if (parsed.autoLogonEnabled === false) {
        notes.push(
          'Windows Auto-Logon (AutoAdminLogon) is currently OFF. After an unattended PC reboot, Startup folder apps wait until a user signs in unless Windows auto-logon is enabled (e.g. via Sysinternals Autologon or netplwiz).'
        );
      } else if (parsed.autoLogonEnabled === true) {
        const userSuffix = parsed.autoLogonUser ? ` (user: ${parsed.autoLogonUser})` : '';
        notes.push(
          enabled
            ? `Windows Auto-Logon is ON${userSuffix}. ServerForge will launch automatically after unattended reboots.`
            : `Windows Auto-Logon is ON${userSuffix}. Ready for unattended reboots once startup is enabled.`
        );
      }

      return {
        platform: 'win32',
        supported: true,
        enabled,
        method,
        targetCommand,
        legacyAtStartupTaskDetected,
        autoLogonEnabled: typeof parsed.autoLogonEnabled === 'boolean' ? parsed.autoLogonEnabled : null,
        autoLogonUser: parsed.autoLogonUser ?? null,
        notes,
      };
    } catch (err) {
      return {
        platform: 'win32',
        supported: true,
        enabled: false,
        method: 'none',
        targetCommand: null,
        legacyAtStartupTaskDetected: false,
        autoLogonEnabled: null,
        autoLogonUser: null,
        notes: [
          `Could not inspect Windows startup state: ${err instanceof Error ? err.message : String(err)}`,
        ],
      };
    }
  }

  /**
   * Registers or unregisters ServerForge to start automatically on OS login:
   * - Windows: creates/removes ServerForge.lnk in the user's Windows Startup folder
   *   (no Administrator elevation required; also cleans up any legacy Scheduled Task).
   * - Linux: creates/removes ~/.config/autostart/serverforge.desktop (XDG autostart).
   */
  async setWindowsAutostart(
    enabled: boolean,
    _preferredMethod: 'logon_task' | 'startup_shortcut' = 'startup_shortcut',
    actor = 'admin'
  ): Promise<WindowsAutostartStatus> {
    const platform = this.getPlatform();
    if (platform !== 'win32' && platform !== 'linux') {
      throw new Error('Automatic startup registration is only supported on Windows and Linux.');
    }

    const exeName = path.basename(process.execPath).toLowerCase();
    const isStandaloneExe = exeName !== 'node.exe' && exeName !== 'node';
    const targetExe = process.execPath;
    const targetArgs = isStandaloneExe
      ? ''
      : `"${path.join(WORKSPACE_ROOT, 'packages', 'server', 'dist', 'index.js')}"`;
    const workDir = isStandaloneExe ? path.dirname(process.execPath) : WORKSPACE_ROOT;

    if (platform === 'linux') {
      const desktopFile = this.getLinuxAutostartFilePath();
      if (!enabled) {
        if (fs.existsSync(desktopFile)) {
          fs.unlinkSync(desktopFile);
        }
        this.db.addAuditLog({
          actor,
          source: 'web',
          action: 'maintenance.autostart_disabled',
          instanceId: null,
          details: `Disabled ServerForge Linux XDG autostart (${desktopFile})`,
        });
        return this.getWindowsAutostartStatus();
      }

      fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
      const execCmd = targetArgs ? `"${targetExe}" ${targetArgs}` : `"${targetExe}"`;
      const desktopEntry = [
        '[Desktop Entry]',
        'Type=Application',
        'Version=1.0',
        'Name=ServerForge',
        'Comment=ServerForge Game Server Orchestrator',
        `Exec=${execCmd}`,
        `Path=${workDir}`,
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n');
      fs.writeFileSync(desktopFile, desktopEntry, 'utf8');

      this.db.addAuditLog({
        actor,
        source: 'web',
        action: 'maintenance.autostart_enabled',
        instanceId: null,
        details: `Enabled ServerForge Linux XDG autostart (${desktopFile})`,
      });
      return this.getWindowsAutostartStatus();
    }

    // Windows: use Windows Startup folder (%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ServerForge.lnk)
    const escPs = (v: string) => v.replace(/'/g, "''");

    if (!enabled) {
      const disableScript = `
$ErrorActionPreference = 'Stop'
$shortcutPath = Join-Path ([Environment]::GetFolderPath('Startup')) 'ServerForge.lnk'
if (Test-Path $shortcutPath) { Remove-Item -Path $shortcutPath -Force }
try { Unregister-ScheduledTask -TaskName 'ServerForge' -Confirm:$false -ErrorAction SilentlyContinue } catch {}
Write-Output 'OK'
`;
      await this.runPowerShell(disableScript, 15_000);
      this.db.addAuditLog({
        actor,
        source: 'web',
        action: 'maintenance.autostart_disabled',
        instanceId: null,
        details: 'Disabled ServerForge Windows Startup registration',
      });
      return this.getWindowsAutostartStatus();
    }

    const createShortcutPs = `
$ErrorActionPreference = 'Stop'
$startupDir = [Environment]::GetFolderPath('Startup')
if (-not (Test-Path $startupDir)) { New-Item -ItemType Directory -Path $startupDir -Force | Out-Null }
$shortcutPath = Join-Path $startupDir 'ServerForge.lnk'
$sh = New-Object -ComObject WScript.Shell
$sc = $sh.CreateShortcut($shortcutPath)
$sc.TargetPath = '${escPs(targetExe)}'
$sc.Arguments = '${escPs(targetArgs)}'
$sc.WorkingDirectory = '${escPs(workDir)}'
$sc.Description = 'ServerForge Game Server Orchestrator'
$sc.Save()
if (-not (Test-Path $shortcutPath)) { throw "Shortcut was not created at $shortcutPath" }
try { Unregister-ScheduledTask -TaskName 'ServerForge' -Confirm:$false -ErrorAction SilentlyContinue } catch {}
Write-Output 'SHORTCUT_OK'
`;

    await this.runPowerShell(createShortcutPs, 15_000);

    const status = await this.getWindowsAutostartStatus();
    if (!status.enabled) {
      throw new Error(
        'ServerForge attempted to create the Windows Startup shortcut, but it was not detected afterward. Check antivirus/folder permissions on shell:startup.'
      );
    }

    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'maintenance.autostart_enabled',
      instanceId: null,
      details: `Enabled ServerForge Windows Startup folder shortcut (${targetExe})`,
    });

    return status;
  }

  /**
   * Read-only diagnostic inspecting Windows Event Log (Event ID 1074) and
   * Windows Task Scheduler to discover what is currently auto-restarting the PC.
   */
  async inspectWindowsAutoReboots(): Promise<WindowsRebootInspection> {
    if (this.getPlatform() !== 'win32') {
      return {
        platform: this.getPlatform(),
        supported: false,
        recentRestarts: [],
        scheduledRebootTasks: [],
        notes: [
          'Automatic Windows Event Log & Task Scheduler scanning runs directly on your Windows 11 server PC.',
        ],
      };
    }

    const psScript = `
$events = @()
try {
  $rawEvents = Get-WinEvent -FilterHashtable @{ LogName='System'; Id=1074 } -MaxEvents 6 -ErrorAction SilentlyContinue
  foreach ($e in $rawEvents) {
    $props = $e.Properties
    $events += [PSCustomObject]@{
      timestamp = $e.TimeCreated.ToString('o')
      process = if ($props.Count -gt 0) { [string]$props[0].Value } else { 'Unknown' }
      reason = if ($props.Count -gt 2) { [string]$props[2].Value } else { 'Unknown' }
      message = ($e.Message -replace '\\r?\\n', ' ').Substring(0, [Math]::Min(240, $e.Message.Length))
    }
  }
} catch {}

$tasks = @()
try {
  $allTasks = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.State -ne 'Disabled' }
  foreach ($t in $allTasks) {
    if ($t.TaskName -eq 'ServerForge') { continue }
    $cmdText = ($t.Actions | ForEach-Object { ($_.Execute + ' ' + $_.Arguments).Trim() }) -join ' | '
    if ($cmdText -match '(?i)(shutdown(\\.exe)?\\b.*(/r|-r)|Restart-Computer|\\breboot\\b)') {
      $info = Get-ScheduledTaskInfo -TaskName $t.TaskName -TaskPath $t.TaskPath -ErrorAction SilentlyContinue
      $tasks += [PSCustomObject]@{
        taskPath = $t.TaskPath
        taskName = $t.TaskName
        state = [string]$t.State
        command = $cmdText
        nextRunTime = if ($info -and $info.NextRunTime -and $info.NextRunTime.Year -gt 2000) { $info.NextRunTime.ToString('o') } else { $null }
      }
    }
  }
} catch {}

[PSCustomObject]@{
  recentRestarts = $events
  scheduledRebootTasks = $tasks
} | ConvertTo-Json -Depth 5 -Compress
`;

    try {
      const { stdout } = await this.runPowerShell(psScript, 15_000);
      if (!stdout.trim()) {
        return {
          platform: 'win32',
          supported: true,
          recentRestarts: [],
          scheduledRebootTasks: [],
          notes: [
            'Could not query Windows Event Log / Task Scheduler: empty output. Try running ServerForge.exe as Administrator.',
          ],
        };
      }

      const parsed = JSON.parse(stdout.trim()) as {
        recentRestarts?: WindowsRebootEvent | WindowsRebootEvent[];
        scheduledRebootTasks?: WindowsScheduledRebootTask | WindowsScheduledRebootTask[];
      };

      const recentRestarts = Array.isArray(parsed.recentRestarts)
        ? parsed.recentRestarts
        : parsed.recentRestarts
          ? [parsed.recentRestarts]
          : [];
      const scheduledRebootTasks = Array.isArray(parsed.scheduledRebootTasks)
        ? parsed.scheduledRebootTasks
        : parsed.scheduledRebootTasks
          ? [parsed.scheduledRebootTasks]
          : [];

      const notes: string[] = [];
      if (scheduledRebootTasks.length > 0) {
        notes.push(
          `Found ${scheduledRebootTasks.length} enabled Windows Scheduled Task(s) that trigger a reboot. You can disable them below before enabling ServerForge's managed daily reboot.`
        );
      } else if (
        recentRestarts.some((r) =>
          /MoUsoCoreWorker|UsoClient|Windows Update/i.test(`${r.process} ${r.reason} ${r.message}`)
        )
      ) {
        notes.push(
          'Recent restarts appear to come from Windows Update automatic maintenance. Adjust Active Hours or pause auto-restarts in Windows Settings -> Windows Update -> Advanced Options.'
        );
      } else if (recentRestarts.length === 0) {
        notes.push(
          'No clean OS restart events (Event ID 1074) were found. If the PC restarts every morning without a 1074 event, check BIOS/UEFI power schedule or a smart plug.'
        );
      }

      return {
        platform: 'win32',
        supported: true,
        recentRestarts,
        scheduledRebootTasks,
        notes,
      };
    } catch (err) {
      return {
        platform: 'win32',
        supported: true,
        recentRestarts: [],
        scheduledRebootTasks: [],
        notes: [
          `Could not query Windows Event Log / Task Scheduler: ${err instanceof Error ? err.message : String(err)}. Try running ServerForge.exe as Administrator.`,
        ],
      };
    }
  }

  async disableWindowsScheduledTask(taskPath: string, taskName: string, actor = 'admin'): Promise<void> {
    if (this.getPlatform() !== 'win32') {
      throw new Error('Disabling Windows Scheduled Tasks is only supported on Windows.');
    }
    if (!taskName.trim() || taskName.trim().toLowerCase() === 'serverforge') {
      throw new Error('Refusing to disable the ServerForge startup task.');
    }
    const safeName = taskName.replace(/'/g, "''");
    const safePath = (taskPath || '\\').replace(/'/g, "''");

    try {
      await this.runPowerShell(
        `Disable-ScheduledTask -TaskPath '${safePath}' -TaskName '${safeName}' -ErrorAction Stop | Out-Null`,
        10_000
      );
    } catch (err) {
      throw new Error(
        `Failed to disable "${taskName}". Make sure ServerForge.exe is running as Administrator. (${err instanceof Error ? err.message : String(err)})`
      );
    }

    this.db.addAuditLog({
      actor,
      source: 'web',
      action: 'maintenance.disable_task',
      instanceId: null,
      details: `Disabled conflicting Windows Scheduled Task ${taskPath}${taskName}`,
    });
  }
}
