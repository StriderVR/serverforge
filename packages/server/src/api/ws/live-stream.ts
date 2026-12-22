import type {} from '@fastify/websocket';
import type { WsServerEvent } from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import type { UpdateCountdownNotice } from '../../services/update-countdown.js';
import type { ApiContext } from '../context.js';

export interface WsClient {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface LiveStreamHandle {
  broadcast: (event: WsServerEvent) => void;
  attachEventListeners: () => void;
  registerRoute: (app: FastifyInstance) => void;
  stopMetricsTimer: () => void;
  closeSockets: () => void;
}

export function createLiveStream(ctx: ApiContext): LiveStreamHandle {
  const wsClients = new Set<WsClient>();
  let metricsTimer: ReturnType<typeof setInterval> | null = null;
  let metricsTickCount = 0;

  const broadcast = (event: WsServerEvent) => {
    const payload = JSON.stringify(event);
    for (const sock of wsClients) {
      if (sock.readyState === 1) {
        sock.send(payload);
      }
    }
  };

  const attachEventListeners = () => {
    const syncSleepGuardState = () => {
      const settings = ctx.db.getSettings(ctx.config.publicHost);
      ctx.sleepGuard.sync(ctx.orchestrator.getRunningCount(), settings.sleepGuardEnabled);
    };

    ctx.orchestrator.on('console:line', (data) => {
      broadcast({ type: 'console:line', ...data });
    });
    ctx.orchestrator.on('instance:update', (instance) => {
      syncSleepGuardState();
      broadcast({
        type: 'instance:update',
        instance: ctx.withJoinInfo(instance),
      });
    });
    ctx.orchestrator.on('instance:deleted', (instanceId) => {
      syncSleepGuardState();
      broadcast({ type: 'instance:deleted', instanceId });
    });
    ctx.orchestrator.on('instance:crash', ({ instance, crash }) => {
      const settings = ctx.db.getSettings(ctx.config.publicHost);
      ctx.windowsToast.notify(
        'crash',
        `Server Crashed: ${instance.name}`,
        crash.halted
          ? `${instance.name} hit the crash-loop limit and was halted. Open ServerForge to inspect logs.`
          : `${instance.name} exited unexpectedly (code ${crash.exitCode ?? 'unknown'}).`,
        settings
      );
      broadcast({
        type: 'instance:crash',
        instanceId: instance.id,
        instanceName: instance.name,
        crash,
      });
    });
    ctx.orchestrator.on('lease:warning', ({ lease, instance, reason, minutesRemaining }) => {
      broadcast({
        type: 'lease:warning',
        lease,
        instanceName: instance.name,
        reason,
        minutesRemaining,
      });
    });

    ctx.maintenance.on(
      'notice',
      (notice: { kind: 'warning' | 'deferred' | 'rebooting' | 'online'; message: string }) => {
        broadcast({ type: 'maintenance:notice', ...notice });
        const titleMap = {
          warning: 'Scheduled Maintenance Reboot Warning',
          deferred: 'Maintenance Reboot Deferred',
          rebooting: 'Server PC Rebooting',
          online: 'Server PC Back Online',
        };
        const colorMap = {
          warning: 0xf59e0b,
          deferred: 0x0ea5e9,
          rebooting: 0xef4444,
          online: 0x10b981,
        };
        if (notice.kind === 'warning' || notice.kind === 'rebooting') {
          const settings = ctx.db.getSettings(ctx.config.publicHost);
          ctx.windowsToast.notify('reboot_warning', titleMap[notice.kind], notice.message, settings);
        }
        ctx.discord.setMaintenanceBanner(notice.kind === 'online' ? null : notice.message);
        void ctx.discord.sendAdminNotice(
          'security_maintenance',
          {
            title: titleMap[notice.kind],
            description: notice.message,
            color: colorMap[notice.kind],
          },
          { reanchorAdminHub: notice.kind === 'online' }
        );
      }
    );

    ctx.updateCountdowns.on('changed', (countdowns) => {
      broadcast({ type: 'update:countdowns', countdowns });
    });

    ctx.updateCountdowns.on('notice', (notice: UpdateCountdownNotice) => {
      const titleMap = {
        warning:
          notice.updateKind === 'app_update'
            ? 'Manual ServerForge Update Warning'
            : `Manual Server Update Warning (${notice.instanceName ?? 'Server'})`,
        executing:
          notice.updateKind === 'app_update'
            ? 'Applying ServerForge Update'
            : `Updating ${notice.instanceName ?? 'Server'} Now`,
        cancelled:
          notice.updateKind === 'app_update'
            ? 'ServerForge Update Cancelled'
            : `Manual Server Update Cancelled (${notice.instanceName ?? 'Server'})`,
      };
      const colorMap = {
        warning: 0xf59e0b,
        executing: 0xef4444,
        cancelled: 0x10b981,
      };
      if (notice.kind === 'warning' || notice.kind === 'executing') {
        const settings = ctx.db.getSettings(ctx.config.publicHost);
        ctx.windowsToast.notify('reboot_warning', titleMap[notice.kind], notice.message, settings);
      }
      if (notice.kind === 'cancelled') {
        ctx.discord.setMaintenanceBanner(ctx.updateCountdowns.list().length === 0 ? null : notice.message);
      } else {
        ctx.discord.setMaintenanceBanner(notice.message);
      }
      void ctx.discord.sendAdminNotice(
        'security_maintenance',
        {
          title: titleMap[notice.kind],
          description: notice.message,
          color: colorMap[notice.kind],
        },
        { reanchorAdminHub: notice.kind === 'cancelled' }
      );
    });

    metricsTimer = setInterval(async () => {
      if (wsClients.size === 0) return;
      metricsTickCount += 1;
      try {
        const metrics = await ctx.telemetry.getHostMetrics(ctx.orchestrator.getRunningCount());
        if (metrics.diskFreeGb > 0 && metrics.diskFreeGb < 5) {
          const settings = ctx.db.getSettings(ctx.config.publicHost);
          ctx.windowsToast.notify(
            'low_disk',
            'ServerForge Low Disk Space Warning',
            `Only ${metrics.diskFreeGb.toFixed(1)} GB free on the host drive. Free up space to avoid world corruption.`,
            settings
          );
        }
        broadcast({ type: 'host:metrics', metrics });

        // Refresh per-server RAM, CPU & player stats every 10s while a dashboard tab is open
        if (metricsTickCount % 2 === 0) {
          const running = ctx.orchestrator.listRunningInstances();
          await Promise.allSettled(running.map((inst) => ctx.orchestrator.refreshInstanceStats(inst.id)));
        }
      } catch {
        // ignore transient telemetry error
      }
    }, 5000);
    metricsTimer.unref?.();
  };

  const registerRoute = (app: FastifyInstance) => {
    app.get('/ws', { websocket: true }, (socket, req) => {
      const token = ctx.extractToken(req);
      if (!token || !ctx.auth.verifyToken(token)) {
        socket.close(4001, 'Unauthorized');
        return;
      }
      wsClients.add(socket);
      socket.on('close', () => {
        wsClients.delete(socket);
      });
    });
  };

  const stopMetricsTimer = () => {
    if (metricsTimer) {
      clearInterval(metricsTimer);
      metricsTimer = null;
    }
  };

  const closeSockets = () => {
    for (const sock of wsClients) {
      sock.close();
    }
    wsClients.clear();
  };

  return {
    broadcast,
    attachEventListeners,
    registerRoute,
    stopMetricsTimer,
    closeSockets,
  };
}
