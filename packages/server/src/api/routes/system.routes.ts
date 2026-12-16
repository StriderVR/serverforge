import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  SystemSettingsSchema,
  type BugReportInput,
  type DiagnosticLevel,
  type DockerSetupActionResult,
  type SystemSettings,
} from '@serverforge/shared';
import type { ApiContext } from '../context.js';
import { formatZodIssues } from '../middleware/error-handler.js';
import {
  installDockerRuntime,
  probeDockerReadiness,
  repairDockerWslNetworking,
  startDockerDaemon,
  type DockerSetupOptions,
} from '../../runtimes/docker-setup-helper.js';
import { buildSecurityHealthReport } from '../../security/host-security.js';
import { normalizeCurseForgeApiKey } from '../../services/curseforge-service.js';
import { normalizeDuckDnsDomain } from '../../services/network-service.js';

export function registerSystemRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Host, Settings, Security & Audit Routes ---

  app.get('/api/host/metrics', { preHandler: ctx.requireAuth }, async () => {
    return ctx.telemetry.getHostMetrics(ctx.orchestrator.getRunningCount());
  });

  app.get('/api/settings', { preHandler: ctx.requireAuth }, async () => {
    return ctx.secretVault.sanitizeSettingsForApi(ctx.db.getSettings(ctx.config.publicHost));
  });

  app.put('/api/settings', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const clearDiscordBotToken = Boolean(rawBody.clearDiscordBotToken);
    const clearDuckdnsToken = Boolean(rawBody.clearDuckdnsToken);
    const clearCurseforgeApiKey = Boolean(rawBody.clearCurseforgeApiKey);
    const clearGithubIssueToken = Boolean(rawBody.clearGithubIssueToken);

    const parsed = SystemSettingsSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid settings payload', parsed.error.issues), issues: parsed.error.issues });
    }
    const previous = ctx.db.getSettings(ctx.config.publicHost);
    const patch = { ...parsed.data };

    // Host lockdown toggles require password confirmation via POST /api/security/lockdown
    if (
      (patch.lockHostFsBrowsing !== undefined && patch.lockHostFsBrowsing !== previous.lockHostFsBrowsing) ||
      (patch.blockExecutableUploads !== undefined &&
        patch.blockExecutableUploads !== previous.blockExecutableUploads)
    ) {
      return reply.status(403).send({
        error: 'Changing Host Lockdown switches requires current password confirmation via Settings -> Security & Audit.',
      });
    }
    delete patch.lockHostFsBrowsing;
    delete patch.blockExecutableUploads;

    // Write-only secret handling: preserve stored encrypted secrets unless explicitly replaced or cleared
    if (clearCurseforgeApiKey) {
      patch.curseforgeApiKey = '';
    } else if (typeof patch.curseforgeApiKey === 'string') {
      const normalized = normalizeCurseForgeApiKey(patch.curseforgeApiKey);
      if (normalized && !normalized.startsWith('••••')) {
        patch.curseforgeApiKey = normalized;
      } else {
        delete patch.curseforgeApiKey;
      }
    }

    if (typeof patch.duckdnsDomain === 'string' && patch.duckdnsDomain.trim()) {
      patch.duckdnsDomain = normalizeDuckDnsDomain(patch.duckdnsDomain) || patch.duckdnsDomain.trim();
    }

    if (clearDuckdnsToken) {
      patch.duckdnsToken = '';
    } else if (typeof patch.duckdnsToken === 'string') {
      const trimmed = patch.duckdnsToken.trim();
      if (trimmed && !trimmed.startsWith('••••')) {
        patch.duckdnsToken = trimmed;
      } else {
        delete patch.duckdnsToken;
      }
    }

    if (clearDiscordBotToken) {
      patch.discordBotToken = '';
    } else if (typeof patch.discordBotToken === 'string') {
      const trimmed = patch.discordBotToken.trim();
      if (trimmed && !trimmed.startsWith('••••')) {
        patch.discordBotToken = trimmed;
      } else {
        delete patch.discordBotToken;
      }
    }

    if (clearGithubIssueToken) {
      patch.githubIssueToken = '';
    } else if (typeof patch.githubIssueToken === 'string') {
      const trimmed = patch.githubIssueToken.trim();
      if (trimmed && !trimmed.startsWith('••••')) {
        patch.githubIssueToken = trimmed;
      } else {
        delete patch.githubIssueToken;
      }
    }

    const updated = ctx.db.saveSettings(patch, ctx.config.publicHost);
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'settings.update',
      instanceId: null,
      details: 'Updated system & Discord guardrails settings',
    });

    // Re-sync slash commands automatically when switching the target Discord guild while connected
    if (ctx.discord.getStatus().connected && updated.discordGuildId !== previous.discordGuildId) {
      void ctx.discord.resyncSlashCommands().catch(() => {});
    }
    if (ctx.discord.getStatus().connected && updated.discordStatusPanelChannelId) {
      ctx.discord.scheduleStatusPanelUpdate();
    }
    if (ctx.discord.getStatus().connected && updated.discordReadOnlyStatusChannelId) {
      ctx.discord.scheduleReadOnlyStatusUpdate();
    }
    if (ctx.discord.getStatus().connected && (updated.discordAdminChannelId || updated.discordNotifyChannelId)) {
      ctx.discord.scheduleAdminHubUpdate({
        ensureLast: updated.discordAdminChannelId !== previous.discordAdminChannelId,
      });
    }

    ctx.sleepGuard.sync(ctx.orchestrator.getRunningCount(), updated.sleepGuardEnabled);

    return ctx.secretVault.sanitizeSettingsForApi(updated);
  });

  app.get('/api/host/sleep-guard', { preHandler: ctx.requireAuth }, async () => {
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    return ctx.sleepGuard.sync(ctx.orchestrator.getRunningCount(), settings.sleepGuardEnabled);
  });

  app.post('/api/settings/toast/test', { preHandler: ctx.requireAuth }, async () => {
    return ctx.windowsToast.sendTestToast();
  });

  app.get('/api/security/health', { preHandler: ctx.requireAuth }, async (req) => {
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    const totpStatus = ctx.auth.getTotpStatus(req.authUser!.sub);
    return buildSecurityHealthReport({
      settings,
      vaultStatus: ctx.secretVault.getStatus(),
      totpStatus,
      isElevatedAdmin: ctx.isElevatedAdmin,
      platform: ctx.platformOverride ?? process.platform,
      httpsEnabled: ctx.httpsActive || req.protocol === 'https',
      recentFailedLogins24h: ctx.auth.getRecentFailedLoginCount(),
    });
  });

  app.get('/api/security/tls/status', { preHandler: ctx.requireAuth }, async () => {
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    return ctx.tls.getStatus(settings);
  });

  app.post('/api/security/tls/regenerate', { preHandler: ctx.requireAuth }, async (req) => {
    const lanIp = ctx.network.getStatusSync().lanIp;
    ctx.tls.regenerateLocalCertificate(lanIp);
    ctx.db.addAuditLog({
      actor: req.authUser!.username,
      source: 'web',
      action: 'security:tls_cert_regenerated',
      details: `Regenerated local TLS certificate (LAN IP=${lanIp ?? 'none'})`,
    });
    return ctx.tls.getStatus(ctx.db.getSettings(ctx.config.publicHost));
  });

  app.get('/api/security/tls/cert', { preHandler: ctx.requireAuth }, async (_req, reply) => {
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    try {
      const pem = ctx.tls.getCertificatePemForDownload(settings, ctx.network.getStatusSync().lanIp);
      reply.header('Content-Type', 'application/x-x509-ca-cert');
      reply.header('Content-Disposition', 'attachment; filename="serverforge-local.crt"');
      return reply.send(pem);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Unable to read TLS certificate',
      });
    }
  });

  app.post('/api/security/lockdown', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as
      | { currentPassword?: string; lockHostFsBrowsing?: boolean; blockExecutableUploads?: boolean }
      | undefined;
    if (!body?.currentPassword) {
      return reply.status(400).send({ error: 'Current admin password is required to change Host Lockdown settings.' });
    }
    const user = ctx.db.findUserById(req.authUser!.sub);
    if (!user || !ctx.auth.verifyPassword(body.currentPassword, user.passwordHash)) {
      return reply.status(401).send({ error: 'Current password is incorrect.' });
    }
    const patch: Partial<SystemSettings> = {};
    if (typeof body.lockHostFsBrowsing === 'boolean') {
      patch.lockHostFsBrowsing = body.lockHostFsBrowsing;
    }
    if (typeof body.blockExecutableUploads === 'boolean') {
      patch.blockExecutableUploads = body.blockExecutableUploads;
    }
    const updated = ctx.db.saveSettings(patch, ctx.config.publicHost);
    ctx.db.addAuditLog({
      actor: req.authUser!.username,
      source: 'web',
      action: 'security:lockdown_updated',
      details: `lockHostFsBrowsing=${updated.lockHostFsBrowsing}, blockExecutableUploads=${updated.blockExecutableUploads}`,
    });
    return ctx.secretVault.sanitizeSettingsForApi(updated);
  });

  app.get('/api/audit', { preHandler: ctx.requireAuth }, async (req) => {
    const q = req.query as { limit?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 250);
    return ctx.db.listAuditLogs(limit);
  });

  app.get('/api/audit-logs', { preHandler: ctx.requireAuth }, async (req) => {
    const query = req.query as {
      action?: string;
      actor?: string;
      source?: 'web' | 'discord' | 'system';
      q?: string;
      limit?: string;
      offset?: string;
    };
    return ctx.db.queryAuditLogs({
      action: query.action,
      actor: query.actor,
      source: query.source,
      q: query.q,
      limit: query.limit ? Number(query.limit) : 50,
      offset: query.offset ? Number(query.offset) : 0,
    });
  });

  // --- Docker Auto-Setup & Daemon Lifecycle ---
  let dockerRebootPending = false;
  let dockerInstallInFlight: Promise<DockerSetupActionResult> | null = null;
  let dockerNetworkingRepairInFlight: Promise<DockerSetupActionResult> | null = null;

  const buildDockerSetupOpts = (): DockerSetupOptions => ({
    platform: ctx.platformOverride,
    runtimeMode: ctx.config.runtimeMode,
    isAdmin: ctx.isElevatedAdmin,
    rebootPending: dockerRebootPending,
    toolsDir: ctx.config.toolsDir,
    tmpDir: path.join(ctx.config.dataDir, 'tmp'),
    execWsl: ctx.factorioProbeOptions?.execWsl,
    pingDocker: async () => {
      const version = await ctx.runtimeManager.docker.getDockerVersion();
      if (version !== null) return { ok: true, version };
      return { ok: await ctx.runtimeManager.docker.isAvailable(), version: null };
    },
    ...ctx.dockerSetupOptions,
  });
  ctx.runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());

  app.get('/api/system/docker/status', { preHandler: ctx.requireAuth }, async () => {
    const status = await probeDockerReadiness(buildDockerSetupOpts());
    if (status.ready && dockerRebootPending) {
      dockerRebootPending = false;
      ctx.runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
    }
    return status;
  });

  app.post('/api/system/docker/start', { preHandler: ctx.requireAuth }, async (req) => {
    const result = await startDockerDaemon(buildDockerSetupOpts());
    if (result.ok && dockerRebootPending) {
      dockerRebootPending = false;
      ctx.runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
    }
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'docker:start_runtime',
      details: `ok=${result.ok}, state=${result.state}, method=${result.method}`,
    });
    return result;
  });

  app.post('/api/system/docker/install', { preHandler: ctx.requireAuth }, async (req) => {
    if (!dockerInstallInFlight) {
      dockerInstallInFlight = (async () => {
        const result = await installDockerRuntime(buildDockerSetupOpts());
        if (result.ok && result.needsReboot) {
          dockerRebootPending = true;
          ctx.runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
        } else if (result.ok && !result.needsReboot && dockerRebootPending) {
          dockerRebootPending = false;
          ctx.runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
        }
        return result;
      })().finally(() => {
        dockerInstallInFlight = null;
      });
    }
    const result = await dockerInstallInFlight;
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'docker:install_runtime',
      details: `ok=${result.ok}, needsReboot=${result.needsReboot}, state=${result.state}, method=${result.method}`,
    });
    return result;
  });

  app.post('/api/system/docker/fix-networking', { preHandler: ctx.requireAuth }, async (req) => {
    const actor = req.authUser?.username || 'admin';
    if (!dockerNetworkingRepairInFlight) {
      dockerNetworkingRepairInFlight = (async () => {
        const activeDockerIds = ctx.orchestrator
          .listInstances()
          .filter(
            (inst) =>
              inst.runtime === 'docker' && (inst.status === 'running' || inst.status === 'starting')
          )
          .map((inst) => inst.id);

        for (const instId of activeDockerIds) {
          try {
            await ctx.orchestrator.stopInstance(instId, actor, 'web', 'Docker WSL2 networking repair');
          } catch {
            // Continue repair even if a container stop timed out
          }
        }

        const result = await repairDockerWslNetworking(buildDockerSetupOpts());
        if (result.ok && !result.needsReboot && dockerRebootPending) {
          dockerRebootPending = false;
          ctx.runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
        }

        let restarted = 0;
        if (result.ok && activeDockerIds.length > 0) {
          for (const instId of activeDockerIds) {
            try {
              await ctx.orchestrator.startInstance(instId, {
                temporary: false,
                requestedBy: actor,
                source: 'web',
              });
              restarted += 1;
            } catch {
              // Leave instance stopped if restart fails
            }
          }
          if (restarted > 0) {
            result.message = `${result.message} Restarted ${restarted} active Docker server(s).`;
          }
        }
        return result;
      })().finally(() => {
        dockerNetworkingRepairInFlight = null;
      });
    }

    const result = await dockerNetworkingRepairInFlight;
    ctx.db.addAuditLog({
      actor,
      source: 'web',
      action: 'docker:fix_networking',
      details: `ok=${result.ok}, state=${result.state}, method=${result.method}`,
    });
    return result;
  });

  // --- Diagnostics & Console Log Download Routes ---

  app.get('/api/instances/:id/logs/download', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const text = ctx.orchestrator.logs.getFormattedText(inst.id);
    const safeSlug = inst.slug.replace(/[^a-zA-Z0-9._-]/g, '-');
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${safeSlug}-console.log"`);
    return reply.send(text || '(No console output recorded yet)\n');
  });

  app.get('/api/instances/:id/debug-report', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    return ctx.diagnostics.buildInstanceDebugReport(inst);
  });

  app.get('/api/diagnostics/logs', { preHandler: ctx.requireAuth }, async (req) => {
    const q = req.query as { level?: string; limit?: string };
    const level =
      q.level === 'error' || q.level === 'warn' || q.level === 'info' ? (q.level as DiagnosticLevel) : undefined;
    const limit = q.limit ? Number(q.limit) : 100;
    return ctx.diagnostics.listLogs({ level, limit: Number.isFinite(limit) ? limit : 100 });
  });

  app.delete('/api/diagnostics/logs', { preHandler: ctx.requireAuth }, async (req) => {
    ctx.diagnostics.clearLogs();
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'diagnostics.clear',
      instanceId: null,
      details: 'Cleared backend diagnostic logs',
    });
    return { ok: true };
  });

  app.get('/api/diagnostics/report', { preHandler: ctx.requireAuth }, async () => {
    return ctx.diagnostics.buildSystemReport();
  });

  app.post('/api/diagnostics/bug-report/preview', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as Partial<BugReportInput> | undefined;
    if (!body?.title?.trim()) {
      return reply.status(400).send({ error: 'A short bug title is required.' });
    }
    return ctx.diagnostics.buildBugReport({
      title: body.title.trim(),
      category: body.category ?? 'other',
      description: body.description ?? '',
      stepsToReproduce: body.stepsToReproduce,
      instanceId: body.instanceId ?? null,
      includeDiagnostics: body.includeDiagnostics !== false,
    });
  });

  app.post('/api/diagnostics/bug-report/submit', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as Partial<BugReportInput> | undefined;
    if (!body?.title?.trim()) {
      return reply.status(400).send({ error: 'A short bug title is required.' });
    }
    try {
      const result = await ctx.diagnostics.submitBugReportToGitHub(
        {
          title: body.title.trim(),
          category: body.category ?? 'other',
          description: body.description ?? '',
          stepsToReproduce: body.stepsToReproduce,
          instanceId: body.instanceId ?? null,
          includeDiagnostics: body.includeDiagnostics !== false,
        },
        ctx.fetchImpl
      );
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'diagnostics.bug_report_submitted',
        instanceId: body.instanceId ?? null,
        details: `Created GitHub issue #${result.issueNumber}: ${result.title}`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to submit bug report to GitHub',
      });
    }
  });

  // --- App Self-Updater Routes ---

  app.get('/api/updater/status', { preHandler: ctx.requireAuth }, async (req) => {
    const q = req.query as { refresh?: string };
    return ctx.updater.checkForUpdates(q.refresh === '1' || q.refresh === 'true');
  });

  app.get('/api/updater/releases', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = req.query as { refresh?: string };
    try {
      return await ctx.updater.listReleases(q.refresh === '1' || q.refresh === 'true');
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to fetch GitHub releases',
      });
    }
  });

  app.get('/api/updater/log', { preHandler: ctx.requireAuth }, async () => ({
    log: ctx.updater.getLastUpdateLog(),
  }));

  app.post('/api/updater/apply', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as
      | { resumeRunningServers?: boolean; targetTag?: string; dryRun?: boolean; warnPlayers?: boolean }
      | undefined;
    const resumeRunningServers = body?.resumeRunningServers ?? true;
    const targetTag = body?.targetTag?.trim() || undefined;
    const warnPlayers = body?.warnPlayers === true;
    const actor = req.authUser?.username || 'admin';

    const forceShutdown = async () => {
      // Hard exit timer ensures open browser HTTP/WS keep-alive sockets never block .exe swap
      const hardExit = setTimeout(() => process.exit(0), 2500);
      hardExit.unref?.();
      try {
        await ctx.close();
      } finally {
        process.exit(0);
      }
    };

    if (body?.dryRun) {
      try {
        const result = await ctx.updater.applyUpdate({
          resumeRunningServers,
          targetTag,
          dryRun: true,
          actor,
          onProgress: (ev) => ctx.broadcast({ type: 'updater:progress', ...ev }),
          onShutdownRequested: async () => {},
        });
        return { ok: true, restarting: false, ...result };
      } catch (err) {
        return reply.status(400).send({ error: err instanceof Error ? err.message : 'Update failed' });
      }
    }

    if (ctx.updater.isUpdating() || ctx.updateCountdowns.hasPendingAppUpdate()) {
      return reply.status(409).send({ error: 'An update or update countdown is already in progress.' });
    }

    let resolvedTargetVersion: string;
    const runningCount = ctx.orchestrator.listRunningInstances().length;

    if (targetTag) {
      try {
        const releases = await ctx.updater.listReleases(true);
        const cleanWanted = targetTag.replace(/^v/i, '');
        const match = releases.find(
          (r) =>
            r.tag.toLowerCase() === targetTag.toLowerCase() ||
            r.version.toLowerCase() === cleanWanted.toLowerCase()
        );
        if (!match) {
          return reply.status(404).send({ error: `Release "${targetTag}" was not found on GitHub.` });
        }
        const status = await ctx.updater.checkForUpdates(false);
        if (status.installMode === 'exe' && !match.hasExeAsset) {
          return reply.status(400).send({
            error: `Release ${match.tag} does not have a ServerForge.exe asset attached yet.`,
          });
        }
        resolvedTargetVersion = match.version;
      } catch (err) {
        return reply.status(400).send({
          error: err instanceof Error ? err.message : 'Unable to resolve target release',
        });
      }
    } else {
      const status = await ctx.updater.checkForUpdates(true);
      if (status.error) {
        return reply.status(400).send({ error: status.error });
      }
      if (!status.latestVersion) {
        if (status.pendingExeBuild && status.pendingVersion) {
          return reply.status(400).send({
            error: `Release v${status.pendingVersion} is still building ServerForge.exe on GitHub Actions. Try again shortly.`,
          });
        }
        return reply.status(400).send({ error: 'No GitHub Release found to update to.' });
      }
      if (status.installMode === 'exe' && !status.exeDownloadUrl) {
        return reply.status(400).send({ error: `Release v${status.latestVersion} has no ServerForge.exe asset.` });
      }
      resolvedTargetVersion = status.latestVersion;
    }

    const startApply = async () => {
      await ctx.updater.applyUpdate({
        resumeRunningServers,
        targetTag,
        dryRun: false,
        actor,
        onProgress: (ev) => ctx.broadcast({ type: 'updater:progress', ...ev }),
        onShutdownRequested: forceShutdown,
      });
    };

    if (warnPlayers && runningCount > 0) {
      try {
        const countdown = await ctx.updateCountdowns.scheduleCountdown({
          kind: 'app_update',
          targetVersion: resolvedTargetVersion,
          actor,
          resumeRunningServers,
          onExecute: startApply,
        });
        return reply.status(202).send({
          ok: true,
          accepted: true,
          restarting: false,
          scheduled: true,
          countdown,
          targetVersion: resolvedTargetVersion,
          rememberedServers: resumeRunningServers ? runningCount : 0,
        });
      } catch (err) {
        return reply.status(409).send({ error: err instanceof Error ? err.message : 'Countdown already active' });
      }
    }

    // Run download, server save/stop, and Windows EXE swap asynchronously while streaming progress over WebSocket
    void startApply().catch((err) => {
      console.error('[Updater] Background update failed:', err);
    });

    return reply.status(202).send({
      ok: true,
      accepted: true,
      restarting: true,
      scheduled: false,
      targetVersion: resolvedTargetVersion,
      rememberedServers: resumeRunningServers ? runningCount : 0,
    });
  });

  app.get('/api/updates/countdowns', { preHandler: ctx.requireAuth }, async () => ({
    countdowns: ctx.updateCountdowns.list(),
  }));

  app.post('/api/updates/countdowns/:id/cancel', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const cancelled = await ctx.updateCountdowns.cancel(id, req.authUser?.username || 'admin');
      return { ok: true, countdown: cancelled };
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : 'Countdown not found' });
    }
  });

  app.post('/api/updates/countdowns/:id/execute-now', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = ctx.updateCountdowns.getById(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Update countdown not found or already completed.' });
    }
    const actor = req.authUser?.username || 'admin';
    void ctx.updateCountdowns.executeNow(id, actor).catch((err) => {
      console.error('[UpdateCountdown] Early execution failed:', err);
    });
    return reply.status(202).send({ ok: true, executing: true, countdown: existing });
  });

  // --- Maintenance & Managed Daily PC Reboot Routes ---

  app.get('/api/maintenance/status', { preHandler: ctx.requireAuth }, async () => {
    return ctx.maintenance.getStatus();
  });

  app.post('/api/maintenance/reboot', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as
      | { resumeRunningServers?: boolean; reason?: string; extraInstanceIds?: unknown }
      | undefined;
    const extraInstanceIds = Array.isArray(body?.extraInstanceIds)
      ? body.extraInstanceIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined;
    try {
      const res = await ctx.maintenance.triggerRebootNow({
        resumeRunningServers: body?.resumeRunningServers ?? true,
        extraInstanceIds,
        actor: req.authUser?.username || 'admin',
        source: 'web',
        reason: body?.reason?.trim() || 'Manual reboot from Web Dashboard',
      });
      return { ok: true, rebooting: true, ...res };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Reboot failed' });
    }
  });

  app.get('/api/maintenance/inspect-reboots', { preHandler: ctx.requireAuth }, async () => {
    return ctx.maintenance.inspectWindowsAutoReboots();
  });

  app.post('/api/maintenance/disable-task', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { taskPath?: string; taskName?: string } | undefined;
    if (!body?.taskName) {
      return reply.status(400).send({ error: 'taskName is required.' });
    }
    try {
      await ctx.maintenance.disableWindowsScheduledTask(
        body.taskPath || '\\',
        body.taskName,
        req.authUser?.username || 'admin'
      );
      return { ok: true };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Could not disable task' });
    }
  });

  app.get('/api/maintenance/autostart', { preHandler: ctx.requireAuth }, async () => {
    return ctx.maintenance.getWindowsAutostartStatus();
  });

  app.post('/api/maintenance/autostart', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as
      | { enabled?: boolean; method?: 'logon_task' | 'startup_shortcut' }
      | undefined;
    if (typeof body?.enabled !== 'boolean') {
      return reply.status(400).send({ error: 'enabled (boolean) is required.' });
    }
    const method = body.method === 'startup_shortcut' ? 'startup_shortcut' : 'logon_task';
    try {
      return await ctx.maintenance.setWindowsAutostart(
        body.enabled,
        method,
        req.authUser?.username || 'admin'
      );
    } catch (err) {
      return reply
        .status(400)
        .send({ error: err instanceof Error ? err.message : 'Could not update Windows startup setting' });
    }
  });
}
