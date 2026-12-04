import type { CatalogService } from '../catalog/catalog-service.js';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import type { ServerOrchestrator } from './orchestrator.js';

export class LeaseReaper {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly config: AppConfig,
    private readonly db: AppDatabase,
    private readonly catalog: CatalogService,
    private readonly orchestrator: ServerOrchestrator
  ) {}

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runSweep();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Executes one deterministic player-driven idle auto-shutdown evaluation pass (#184).
   * Temp-booted servers stay running indefinitely while players are connected (`playerCount > 0`)
   * or when player count is unavailable (`playerCount === null`), and only shut down after
   * remaining at 0 players for `idleTimeoutMinutes` past `bootGraceSeconds`.
   */
  async runSweep(nowMs = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      const settings = this.db.getSettings(this.config.publicHost);
      const activeLeases = this.db.listActiveLeases();

      // Refresh stats once per running instance (powers both Web UI/Splash and idle checks)
      const statsByInstance = new Map<string, Awaited<ReturnType<ServerOrchestrator['refreshInstanceStats']>>>();
      for (const inst of this.db.listInstances()) {
        if (inst.status === 'running') {
          const stats = await this.orchestrator.refreshInstanceStats(inst.id);
          statsByInstance.set(inst.id, stats);
        }
      }

      for (const lease of activeLeases) {
        const instance = this.db.getInstanceById(lease.instanceId);
        if (!instance || instance.status !== 'running') {
          this.db.updateLease(lease.id, { active: false });
          continue;
        }

        const template = this.catalog.getTemplate(instance.gameId);
        const bootGraceMs = (template?.lifecycle.bootGraceSeconds ?? 180) * 1000;
        const startedMs = new Date(lease.startedAt).getTime();
        const warnWindowMs = settings.warningBeforeStopMinutes * 60_000;

        // Player-driven empty-server grace timer (after boot grace period; no hard TTL kick)
        if (lease.idleTimeoutMinutes <= 0 || nowMs - startedMs < bootGraceMs) {
          continue;
        }

        const stats = statsByInstance.has(instance.id)
          ? statsByInstance.get(instance.id)
          : await this.orchestrator.refreshInstanceStats(instance.id);
        const playerCount = stats?.playerCount;

        // Ignore transient query blips and games without player-count support (cleaned up at nightly reboot)
        if (playerCount === null || playerCount === undefined) {
          continue;
        }

        if (playerCount > 0) {
          if (lease.emptySince || lease.warningSentAt) {
            this.db.updateLease(lease.id, { emptySince: null, warningSentAt: null });
            const refreshed = this.orchestrator.getInstance(instance.id);
            if (refreshed) this.orchestrator.emit('instance:update', refreshed);
          }
          continue;
        }

        // playerCount === 0: start or advance the empty-server grace countdown
        let currentLease = lease;
        let emptySinceIso = lease.emptySince;
        if (!emptySinceIso) {
          emptySinceIso = new Date(nowMs).toISOString();
          currentLease = this.db.updateLease(lease.id, { emptySince: emptySinceIso }) ?? lease;
          const refreshed = this.orchestrator.getInstance(instance.id);
          if (refreshed) this.orchestrator.emit('instance:update', refreshed);
        }

        const idleExpiresMs = new Date(emptySinceIso).getTime() + currentLease.idleTimeoutMinutes * 60_000;
        if (nowMs >= idleExpiresMs) {
          this.orchestrator.emit('lease:expired', { lease: currentLease, instance, reason: 'idle' });
          await this.orchestrator.stopInstance(
            instance.id,
            'LeaseReaper',
            'system',
            `Server empty for ${currentLease.idleTimeoutMinutes} minutes (idle auto-shutdown)`
          );
          continue;
        }

        const idleRemainingMs = idleExpiresMs - nowMs;
        if (!currentLease.warningSentAt && idleRemainingMs <= warnWindowMs && idleRemainingMs > 0) {
          const updatedLease = this.db.updateLease(currentLease.id, {
            warningSentAt: new Date(nowMs).toISOString(),
          })!;
          this.orchestrator.emit('lease:warning', {
            lease: updatedLease,
            instance,
            reason: 'idle',
            minutesRemaining: Math.max(1, Math.ceil(idleRemainingMs / 60_000)),
          });
          const refreshed = this.orchestrator.getInstance(instance.id);
          if (refreshed) this.orchestrator.emit('instance:update', refreshed);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
