import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import {
  CreateInstanceInputSchema,
  ImportServerInputSchema,
  IncreaseRamInputSchema,
  PendingRamInputSchema,
  StartInstanceInputSchema,
  UpdateInstanceConfigInputSchema,
  UpdateInstanceCpuInputSchema,
} from '@serverforge/shared';
import type { ApiContext } from '../context.js';
import { formatZodIssues } from '../middleware/error-handler.js';
import { isPathInsideDir } from '../../security/host-security.js';
import {
  CustomModpackSecurityError,
  getStagedModpacksDir,
  resolveStagedModpackPath,
  STAGED_SOURCE_PREFIX,
} from '../../services/custom-modpack-service.js';
import { GuardrailError } from '../../services/orchestrator.js';

export function registerInstancesRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Server Instances ---

  app.get('/api/instances', { preHandler: ctx.requireAuth }, async () => {
    return ctx.orchestrator.listInstances().map((inst) => ctx.withJoinInfo(inst));
  });

  app.get('/api/instances/:id', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    return {
      ...ctx.withJoinInfo(inst),
      logs: ctx.orchestrator.logs.getLines(inst.id),
      backups: ctx.db.listBackups(inst.id),
    };
  });

  app.get('/api/instances/:id/ram-advisor', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await ctx.orchestrator.getRamRecommendation(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to compute RAM recommendation';
      return reply.status(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.post('/api/instances/:id/increase-ram', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = IncreaseRamInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid RAM limit', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const actor = req.authUser?.username || 'admin';
      const result = await ctx.orchestrator.increaseInstanceRam(
        id,
        parsed.data.memoryLimitMb,
        parsed.data.restartIfRunning,
        actor
      );
      return {
        ok: true,
        restarted: result.restarted,
        instance: ctx.withJoinInfo(result.instance),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update RAM limit';
      const status = err instanceof GuardrailError ? 409 : msg.includes('not found') ? 404 : 400;
      return reply.status(status).send({ error: msg });
    }
  });

  app.put('/api/instances/:id/pending-ram', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const rawBody = req.body as Record<string, unknown> | undefined;
    const normalizedBody =
      rawBody && typeof rawBody === 'object' && !('memoryLimitMb' in rawBody) && 'pendingMemoryMb' in rawBody
        ? { memoryLimitMb: rawBody.pendingMemoryMb }
        : rawBody;
    const parsed = PendingRamInputSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid pending RAM limit', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const actor = req.authUser?.username || 'admin';
      const updated = await ctx.orchestrator.queuePendingRam(id, parsed.data.memoryLimitMb, actor);
      return {
        ok: true,
        instance: ctx.withJoinInfo(updated),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to queue pending RAM change';
      const status = err instanceof GuardrailError ? 409 : msg.includes('not found') ? 404 : 400;
      return reply.status(status).send({ error: msg });
    }
  });

  app.delete('/api/instances/:id/pending-ram', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const actor = req.authUser?.username || 'admin';
      const updated = ctx.orchestrator.cancelPendingRam(id, actor);
      return {
        ok: true,
        instance: ctx.withJoinInfo(updated),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to cancel pending RAM change';
      return reply.status(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.patch('/api/instances/:id/cpu', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = UpdateInstanceCpuInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid CPU configuration', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const actor = req.authUser?.username || 'admin';
      const result = await ctx.orchestrator.updateInstanceCpuResources(id, parsed.data, actor);
      return {
        ok: true,
        appliedLive: result.appliedLive,
        warning: result.warning,
        instance: ctx.withJoinInfo(result.instance),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update CPU limits';
      const status = err instanceof GuardrailError ? 409 : msg.includes('not found') ? 404 : 400;
      return reply.status(status).send({ error: msg });
    }
  });

  app.post('/api/instances', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const parsed = CreateInstanceInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid instance configuration', parsed.error.issues), issues: parsed.error.issues });
    }

    try {
      const rawCustomSource =
        parsed.data.gameId === 'minecraft-custom'
          ? String(parsed.data.config?.CUSTOM_PACK_SOURCE ?? '').trim()
          : '';
      if (rawCustomSource.toLowerCase().startsWith(STAGED_SOURCE_PREFIX)) {
        const stagingRoot = getStagedModpacksDir(ctx.config.dataDir);
        const stagedPath = resolveStagedModpackPath(rawCustomSource, stagingRoot);
        if (!stagedPath || !fs.existsSync(stagedPath)) {
          return reply.status(400).send({
            error: 'Uploaded custom modpack ZIP was not found or expired. Please upload the .zip file again before deploying.',
          });
        }
      }

      const actor = req.authUser?.username || 'admin';
      let inst = ctx.orchestrator.createInstance(parsed.data, actor, 'web');
      try {
        await ctx.orchestrator.materializeStagedCustomModpack(inst.id, actor);
      } catch (materializeErr) {
        // Roll back instance creation if staged modpack extraction fails so no orphan instance remains
        try {
          await ctx.orchestrator.deleteInstance(inst.id, actor);
        } catch {
          // ignore cleanup failure
        }
        throw materializeErr;
      }

      if (parsed.data.startImmediately) {
        inst = await ctx.orchestrator.startInstance(inst.id, {
          temporary: false,
          requestedBy: actor,
          source: 'web',
        });
      }
      return reply.status(201).send(ctx.withJoinInfo(inst));
    } catch (err) {
      const status =
        err instanceof GuardrailError
          ? 409
          : err instanceof CustomModpackSecurityError
            ? 403
            : 400;
      return reply.status(status).send({ error: err instanceof Error ? err.message : 'Failed to create instance' });
    }
  });

  app.patch('/api/instances/:id/config', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = UpdateInstanceConfigInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid config update', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const existing = ctx.orchestrator.getInstance(id);
      const updatePayload =
        existing && parsed.data.config
          ? {
              ...parsed.data,
              config: ctx.secretVault.mergeIncomingInstanceConfig(existing.config, parsed.data.config),
            }
          : parsed.data;
      const updated = ctx.orchestrator.updateInstanceConfig(id, updatePayload, req.authUser?.username || 'admin');
      return ctx.withJoinInfo(updated);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Update failed' });
    }
  });

  app.post('/api/instances/:id/start', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = StartInstanceInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid start options', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const started = await ctx.orchestrator.startInstance(id, {
        ...parsed.data,
        requestedBy: parsed.data.requestedBy || req.authUser?.username || 'admin',
        source: 'web',
      });
      return ctx.withJoinInfo(started);
    } catch (err) {
      const status = err instanceof GuardrailError ? 409 : 400;
      return reply.status(status).send({ error: err instanceof Error ? err.message : 'Failed to start server' });
    }
  });

  app.post('/api/instances/:id/stop', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const stopped = await ctx.orchestrator.stopInstance(id, req.authUser?.username || 'admin', 'web');
      return ctx.withJoinInfo(stopped);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to stop server' });
    }
  });

  app.post('/api/instances/:id/restart', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const restarted = await ctx.orchestrator.restartInstance(id, req.authUser?.username || 'admin');
      return ctx.withJoinInfo(restarted);
    } catch (err) {
      const status = err instanceof GuardrailError ? 409 : 400;
      return reply.status(status).send({ error: err instanceof Error ? err.message : 'Failed to restart server' });
    }
  });

  app.post('/api/instances/:id/unflag', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const unflagged = ctx.orchestrator.unflagInstance(id, req.authUser?.username || 'admin', 'web');
      return ctx.withJoinInfo(unflagged);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to unflag server' });
    }
  });

  app.get('/api/instances/:id/cleanup', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return ctx.orchestrator.scanCrashGarbage(id);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to scan temp files' });
    }
  });

  app.post('/api/instances/:id/cleanup', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return ctx.orchestrator.cleanCrashGarbage(id, req.authUser?.username || 'admin');
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to clean temp files' });
    }
  });

  app.post('/api/instances/:id/command', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { command?: string } | undefined;
    if (!body?.command?.trim()) {
      return reply.status(400).send({ error: 'Command cannot be empty.' });
    }
    try {
      const response = await ctx.orchestrator.sendCommand(id, body.command.trim(), req.authUser?.username || 'admin');
      return { ok: true, response };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Command failed' });
    }
  });

  app.post('/api/instances/:id/lease/extend', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { minutes?: number } | undefined;
    const minutes = Math.min(Math.max(Number(body?.minutes) || 60, 15), 480);
    try {
      return ctx.orchestrator.extendLease(id, minutes, req.authUser?.username || 'admin', 'web');
    } catch (err) {
      const status = err instanceof GuardrailError ? 409 : 400;
      return reply.status(status).send({ error: err instanceof Error ? err.message : 'Failed to extend lease' });
    }
  });

  app.post('/api/instances/:id/lease/promote', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return ctx.orchestrator.promoteToPermanent(id, req.authUser?.username || 'admin');
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to promote lease' });
    }
  });

  // --- One-Click Game Server & Modpack Updater Routes (Issue #13) ---

  app.get('/api/instances/:id/update-check', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await ctx.orchestrator.checkInstanceUpdate(id);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Update check failed' });
    }
  });

  app.post('/api/instances/:id/update', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as {
      createBackup?: boolean;
      targetVersionId?: string;
      restartIfRunning?: boolean;
      warnPlayers?: boolean;
    };
    const actor = req.authUser?.username || 'admin';
    try {
      const inst = ctx.orchestrator.getInstance(id);
      if (
        body.warnPlayers === true &&
        inst &&
        (inst.status === 'running' || inst.status === 'starting')
      ) {
        const countdown = await ctx.updateCountdowns.scheduleCountdown({
          kind: 'instance_update',
          instanceId: inst.id,
          instanceName: inst.name,
          targetVersion: body.targetVersionId?.trim() || null,
          actor,
          resumeRunningServers: body.restartIfRunning !== false,
          onExecute: async () => {
            await ctx.orchestrator.updateInstance(
              id,
              {
                createBackup: body.createBackup,
                targetVersionId: body.targetVersionId,
                restartIfRunning: body.restartIfRunning,
              },
              actor
            );
          },
        });
        return reply.status(202).send({
          ok: true,
          scheduled: true,
          countdown,
          summary: `Player warning countdown started for ${inst.name} (${countdown.warningMinutes[0]}m; warnings at ${countdown.warningMinutes.join(', ')}m).`,
        });
      }
      return await ctx.orchestrator.updateInstance(id, body, actor);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Update failed' });
    }
  });

  app.delete('/api/instances/:id', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      await ctx.orchestrator.deleteInstance(id, req.authUser?.username || 'admin');
      return { ok: true };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Delete failed' });
    }
  });

  // --- Smart Server Import Routes ---

  const assertHostFsAllowed = (
    targetPath: string | undefined,
    actor: string,
    endpoint: string
  ): string | null => {
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    if (!settings.lockHostFsBrowsing) return null;
    if (!targetPath?.trim() || !isPathInsideDir(ctx.config.dataDir, targetPath)) {
      ctx.db.addAuditLog({
        actor,
        source: 'web',
        action: 'security:lockdown_blocked',
        details: `Blocked ${endpoint} for "${targetPath || '<root>'}" while Lock Host Filesystem Browsing is enabled`,
      });
      return 'Host filesystem browsing is locked by Security Lockdown. Unlock it in Settings -> Security & Audit to import folders outside ServerForge data.';
    }
    return null;
  };

  app.get('/api/import/discover', { preHandler: ctx.requireAuth }, async () => {
    return ctx.smartImport.discoverRunningServers();
  });

  app.get('/api/import/browse', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = req.query as { dir?: string };
    const blockedMsg = assertHostFsAllowed(q.dir, req.authUser?.username || 'admin', '/api/import/browse');
    if (blockedMsg) {
      return reply.status(403).send({ error: blockedMsg });
    }
    try {
      return ctx.smartImport.browseDirectory(q.dir);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Unable to browse directory' });
    }
  });

  app.post('/api/import/pick-folder', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { initialDir?: string } | undefined;
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    if (settings.lockHostFsBrowsing) {
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'security:lockdown_blocked',
        details: 'Blocked /api/import/pick-folder while Lock Host Filesystem Browsing is enabled',
      });
      return reply.status(403).send({
        error: 'Host filesystem browsing is locked by Security Lockdown. Unlock it in Settings -> Security & Audit first.',
      });
    }
    return ctx.smartImport.pickNativeFolder(body?.initialDir);
  });

  app.post('/api/import/inspect', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { folderPath?: string } | undefined;
    if (!body?.folderPath?.trim()) {
      return reply.status(400).send({ error: 'folderPath is required.' });
    }
    const blockedMsg = assertHostFsAllowed(
      body.folderPath,
      req.authUser?.username || 'admin',
      '/api/import/inspect'
    );
    if (blockedMsg) {
      return reply.status(403).send({ error: blockedMsg });
    }
    try {
      return ctx.smartImport.inspectDirectory(body.folderPath);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Inspection failed' });
    }
  });

  app.post('/api/import/execute', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const parsed = ImportServerInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid import configuration', issues: parsed.error.issues });
    }
    const blockedMsg = assertHostFsAllowed(
      parsed.data.folderPath,
      req.authUser?.username || 'admin',
      '/api/import/execute'
    );
    if (blockedMsg) {
      return reply.status(403).send({ error: blockedMsg });
    }
    try {
      const imported = ctx.orchestrator.importInstance(parsed.data, req.authUser?.username || 'admin');
      return reply.status(201).send(ctx.withJoinInfo(imported));
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Import failed' });
    }
  });
}
