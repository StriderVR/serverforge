import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import type { PendingUpdateCountdown } from '@serverforge/shared';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import { buildBroadcastCommand, sanitizeBroadcastMessage } from './maintenance-service.js';
import type { ServerOrchestrator } from './orchestrator.js';

export interface UpdateCountdownNotice {
  kind: 'warning' | 'executing' | 'cancelled';
  updateKind: 'app_update' | 'instance_update';
  instanceId: string | null;
  instanceName: string | null;
  message: string;
}

interface InternalCountdownEntry {
  data: PendingUpdateCountdown;
  firedSet: Set<number>;
  executing: boolean;
  onExecute: () => Promise<void>;
}

/**
 * Manages player-warning countdowns for manual updates (both ServerForge app updates
 * and individual game server updates), reusing the configured Scheduled Reboot warning
 * intervals (e.g., [15, 5, 1] minutes) to broadcast in-game and Discord warnings before
 * stopping/restarting running servers.
 */
export class UpdateCountdownService extends EventEmitter {
  private entries = new Map<string, InternalCountdownEntry>();
  private timer: NodeJS.Timeout | null = null;
  private preStopDelayMs = 5_000;

  constructor(
    private readonly config: AppConfig,
    private readonly db: AppDatabase,
    private readonly orchestrator: ServerOrchestrator
  ) {
    super();
  }

  setPreStopDelayMsForTesting(delayMs: number): void {
    this.preStopDelayMs = Math.max(0, delayMs);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runTick(new Date()).catch((err) => {
        console.error('[UpdateCountdown] Tick failed:', err);
      });
    }, 5_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  list(): PendingUpdateCountdown[] {
    return Array.from(this.entries.values()).map((entry) => ({
      ...entry.data,
      warningMinutes: [...entry.data.warningMinutes],
      firedWarningMinutes: [...entry.data.firedWarningMinutes],
    }));
  }

  getById(id: string): PendingUpdateCountdown | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    return {
      ...entry.data,
      warningMinutes: [...entry.data.warningMinutes],
      firedWarningMinutes: [...entry.data.firedWarningMinutes],
    };
  }

  hasPendingAppUpdate(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.data.kind === 'app_update') return true;
    }
    return false;
  }

  hasPendingInstanceUpdate(instanceId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.data.kind === 'instance_update' && entry.data.instanceId === instanceId) return true;
    }
    return false;
  }

  private normalizeWarningMinutes(raw?: number[]): number[] {
    const src = raw && raw.length > 0 ? raw : this.db.getSettings(this.config.publicHost).dailyRebootWarningMinutes;
    const cleaned = Array.from(
      new Set(src.map((m) => Math.floor(Number(m))).filter((m) => Number.isFinite(m) && m >= 1 && m <= 240))
    ).sort((a, b) => b - a);
    return cleaned.length > 0 ? cleaned : [15, 5, 1];
  }

  private formatWarningMessage(
    entry: PendingUpdateCountdown,
    minutesRemaining: number
  ): string {
    const minLabel = minutesRemaining === 1 ? '1 minute' : `${minutesRemaining} minutes`;
    if (entry.kind === 'app_update') {
      const ver = entry.targetVersion ? ` to v${entry.targetVersion}` : '';
      return sanitizeBroadcastMessage(
        `[ServerForge] Server is restarting in ${minLabel} for a ServerForge update${ver}. Please find a safe spot!`
      );
    }
    const ver = entry.targetVersion ? ` (${entry.targetVersion})` : '';
    const action = entry.resumeRunningServers ? 'restarting' : 'stopping';
    return sanitizeBroadcastMessage(
      `[ServerForge] ${entry.instanceName ?? 'Server'} is ${action} in ${minLabel} for a manual update${ver}. Please find a safe spot!`
    );
  }

  private formatExecutingMessage(entry: PendingUpdateCountdown): string {
    if (entry.kind === 'app_update') {
      const ver = entry.targetVersion ? ` to v${entry.targetVersion}` : '';
      return sanitizeBroadcastMessage(
        `[ServerForge] Saving worlds and restarting now for a ServerForge update${ver}!`
      );
    }
    const ver = entry.targetVersion ? ` (${entry.targetVersion})` : '';
    const action = entry.resumeRunningServers ? 'restarting' : 'stopping';
    return sanitizeBroadcastMessage(
      `[ServerForge] Saving world and ${action} ${entry.instanceName ?? 'server'} now for a manual update${ver}!`
    );
  }

  private formatCancelledMessage(entry: PendingUpdateCountdown): string {
    if (entry.kind === 'app_update') {
      return sanitizeBroadcastMessage('[ServerForge] The scheduled ServerForge update restart has been cancelled.');
    }
    return sanitizeBroadcastMessage(
      `[ServerForge] The scheduled manual update for ${entry.instanceName ?? 'this server'} has been cancelled.`
    );
  }

  private async broadcastForEntry(entry: PendingUpdateCountdown, message: string): Promise<number> {
    const targets =
      entry.kind === 'app_update'
        ? this.orchestrator.listRunningInstances()
        : this.orchestrator.listRunningInstances().filter((i) => i.id === entry.instanceId);

    let sent = 0;
    for (const inst of targets) {
      const logEntry = this.orchestrator.logs.append(inst.id, `[Update Warning] ${message}`);
      this.orchestrator.emit('console:line', {
        instanceId: inst.id,
        line: logEntry.line,
        timestamp: logEntry.timestamp,
      });
      const template = this.orchestrator.getTemplate(inst.gameId);
      if (!template) continue;
      const cmd = buildBroadcastCommand(template.maintenance, message);
      if (!cmd) continue;
      try {
        await this.orchestrator.sendCommand(inst.id, cmd, 'UpdateWarning');
        sent += 1;
      } catch {
        // Non-fatal: server may still be booting or RCON unavailable
      }
    }
    return sent;
  }

  async scheduleCountdown(options: {
    kind: 'app_update' | 'instance_update';
    instanceId?: string | null;
    instanceName?: string | null;
    targetVersion?: string | null;
    warningMinutes?: number[];
    actor: string;
    resumeRunningServers: boolean;
    now?: Date;
    onExecute: () => Promise<void>;
  }): Promise<PendingUpdateCountdown> {
    if (options.kind === 'app_update' && this.hasPendingAppUpdate()) {
      throw new Error('A ServerForge update countdown is already active.');
    }
    if (
      options.kind === 'instance_update' &&
      options.instanceId &&
      this.hasPendingInstanceUpdate(options.instanceId)
    ) {
      throw new Error('A manual update countdown is already active for this server.');
    }

    const warningMinutes = this.normalizeWarningMinutes(options.warningMinutes);
    const totalMinutes = warningMinutes[0];
    const now = options.now ?? new Date();
    const executeAt = new Date(now.getTime() + totalMinutes * 60_000);

    const data: PendingUpdateCountdown = {
      id: crypto.randomUUID(),
      kind: options.kind,
      instanceId: options.instanceId ?? null,
      instanceName: options.instanceName ?? null,
      targetVersion: options.targetVersion ?? null,
      startedAt: now.toISOString(),
      executeAt: executeAt.toISOString(),
      warningMinutes,
      firedWarningMinutes: [totalMinutes],
      actor: options.actor,
      resumeRunningServers: options.resumeRunningServers,
    };

    const internal: InternalCountdownEntry = {
      data,
      firedSet: new Set([totalMinutes]),
      executing: false,
      onExecute: options.onExecute,
    };
    this.entries.set(data.id, internal);

    this.db.addAuditLog({
      actor: options.actor,
      source: 'web',
      action: options.kind === 'app_update' ? 'updater.countdown_started' : 'instance.update_countdown_started',
      instanceId: data.instanceId,
      details: `Scheduled ${options.kind === 'app_update' ? 'ServerForge' : data.instanceName ?? 'server'} update countdown (${totalMinutes}m; warnings at ${warningMinutes.join(', ')}m)`,
    });

    const msg = this.formatWarningMessage(data, totalMinutes);
    await this.broadcastForEntry(data, msg);
    this.emit('notice', {
      kind: 'warning',
      updateKind: data.kind,
      instanceId: data.instanceId,
      instanceName: data.instanceName,
      message: msg,
    } satisfies UpdateCountdownNotice);
    this.emit('changed', this.list());

    return this.getById(data.id)!;
  }

  /**
   * Evaluates all active countdowns against `now`, firing intermediate warnings and
   * triggering execution once `executeAt` is reached. Public for deterministic tests.
   */
  async runTick(now = new Date()): Promise<{ warned: number; executed: number }> {
    let warned = 0;
    let executed = 0;

    for (const [id, entry] of Array.from(this.entries.entries())) {
      if (entry.executing) continue;
      const msRemaining = new Date(entry.data.executeAt).getTime() - now.getTime();

      if (msRemaining <= 0) {
        executed += 1;
        await this.finishAndExecute(id);
        continue;
      }

      const minutesRemaining = msRemaining / 60_000;
      const due = entry.data.warningMinutes.filter(
        (w) => minutesRemaining <= w && !entry.firedSet.has(w)
      );
      if (due.length > 0) {
        for (const w of due) {
          entry.firedSet.add(w);
        }
        entry.data.firedWarningMinutes = Array.from(entry.firedSet).sort((a, b) => b - a);
        const mins = Math.max(1, Math.ceil(minutesRemaining));
        const msg = this.formatWarningMessage(entry.data, mins);
        await this.broadcastForEntry(entry.data, msg);
        this.emit('notice', {
          kind: 'warning',
          updateKind: entry.data.kind,
          instanceId: entry.data.instanceId,
          instanceName: entry.data.instanceName,
          message: msg,
        } satisfies UpdateCountdownNotice);
        this.emit('changed', this.list());
        warned += 1;
      }
    }

    return { warned, executed };
  }

  private async finishAndExecute(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.executing) return;
    entry.executing = true;

    const msg = this.formatExecutingMessage(entry.data);
    await this.broadcastForEntry(entry.data, msg);
    this.emit('notice', {
      kind: 'executing',
      updateKind: entry.data.kind,
      instanceId: entry.data.instanceId,
      instanceName: entry.data.instanceName,
      message: msg,
    } satisfies UpdateCountdownNotice);

    if (this.preStopDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.preStopDelayMs));
    }

    this.entries.delete(id);
    this.emit('changed', this.list());

    try {
      await entry.onExecute();
    } catch (err) {
      console.error(`[UpdateCountdown] Execution failed for ${entry.data.kind}:`, err);
    }
  }

  async executeNow(id: string, actor = 'admin'): Promise<PendingUpdateCountdown> {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error('Update countdown not found or already completed.');
    }
    const snapshot = this.getById(id)!;
    this.db.addAuditLog({
      actor,
      source: 'web',
      action:
        entry.data.kind === 'app_update'
          ? 'updater.countdown_executed_early'
          : 'instance.update_countdown_executed_early',
      instanceId: entry.data.instanceId,
      details: `Skipped remaining wait and started ${entry.data.kind === 'app_update' ? 'ServerForge' : entry.data.instanceName ?? 'server'} update immediately.`,
    });
    await this.finishAndExecute(id);
    return snapshot;
  }

  async cancel(id: string, actor = 'admin'): Promise<PendingUpdateCountdown> {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error('Update countdown not found or already completed.');
    }
    if (entry.executing) {
      throw new Error('Update is already executing and can no longer be cancelled.');
    }
    const snapshot = this.getById(id)!;
    this.entries.delete(id);

    this.db.addAuditLog({
      actor,
      source: 'web',
      action:
        entry.data.kind === 'app_update'
          ? 'updater.countdown_cancelled'
          : 'instance.update_countdown_cancelled',
      instanceId: snapshot.instanceId,
      details: `Cancelled pending ${snapshot.kind === 'app_update' ? 'ServerForge' : snapshot.instanceName ?? 'server'} update countdown.`,
    });

    const msg = this.formatCancelledMessage(snapshot);
    await this.broadcastForEntry(snapshot, msg);
    this.emit('notice', {
      kind: 'cancelled',
      updateKind: snapshot.kind,
      instanceId: snapshot.instanceId,
      instanceName: snapshot.instanceName,
      message: msg,
    } satisfies UpdateCountdownNotice);
    this.emit('changed', this.list());
    return snapshot;
  }
}
