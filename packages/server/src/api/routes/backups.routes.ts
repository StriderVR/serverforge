import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { BackupPolicySchema } from '@serverforge/shared';
import type { ApiContext } from '../context.js';
import { formatZodIssues } from '../middleware/error-handler.js';

export function registerBackupsRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Instance Backups & Retention Policy Routes ---

  app.get('/api/instances/:id/backups', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    return {
      backups: ctx.db.listBackups(inst.id),
      policy: inst.backupPolicy ?? BackupPolicySchema.parse({}),
    };
  });

  app.post('/api/instances/:id/backups', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { note?: string; applyRetention?: boolean } | undefined;
    try {
      const inst = ctx.orchestrator.getInstance(id);
      const applyRetention = body?.applyRetention ?? Boolean(inst?.backupPolicy?.enabled);
      const backup = await ctx.orchestrator.createBackup(id, body?.note, req.authUser?.username || 'admin', {
        source: 'web',
        applyRetention,
      });
      return reply.status(201).send(backup);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Backup failed' });
    }
  });

  app.put('/api/instances/:id/backups/policy', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = BackupPolicySchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid backup policy', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const updated = ctx.orchestrator.updateBackupPolicy(id, parsed.data, req.authUser?.username || 'admin');
      return {
        policy: updated.backupPolicy,
        instance: ctx.withJoinInfo(updated),
      };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to update backup policy' });
    }
  });

  app.get('/api/instances/:id/backups/:backupId/download', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id, backupId } = req.params as { id: string; backupId: string };
    try {
      const { record, filePath } = ctx.orchestrator.getBackupDownload(id, backupId);
      const safeName = record.filename.replace(/["\r\n]/g, '');
      reply.header('Content-Type', 'application/zip');
      reply.header('Content-Disposition', `attachment; filename="${safeName}"`);
      reply.header('Content-Length', String(fs.statSync(filePath).size));
      return reply.send(fs.createReadStream(filePath));
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : 'Backup not found' });
    }
  });

  app.post('/api/instances/:id/backups/:backupId/restore', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id, backupId } = req.params as { id: string; backupId: string };
    try {
      const result = await ctx.orchestrator.restoreBackup(id, backupId, req.authUser?.username || 'admin');
      return { ok: true, ...result };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Restore failed' });
    }
  });

  app.delete('/api/instances/:id/backups/:backupId', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id, backupId } = req.params as { id: string; backupId: string };
    try {
      const deleted = ctx.orchestrator.deleteBackup(id, backupId, req.authUser?.username || 'admin', 'web');
      return { ok: true, deleted };
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : 'Backup not found' });
    }
  });
}
