import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { ApiContext } from '../context.js';
import { mapFileErrorStatus } from '../middleware/error-handler.js';

export function registerFilesRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- In-Browser File Manager & Config Editor Routes (Issue #12) ---

  app.get('/api/instances/:id/files', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: relPath = '' } = req.query as { path?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = ctx.orchestrator.getServerContentDir(inst);
      return ctx.fileService.listDirectory(rootDir, relPath);
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Failed to list files' });
    }
  });

  app.get('/api/instances/:id/files/content', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: relPath = '' } = req.query as { path?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = ctx.orchestrator.getServerContentDir(inst);
      return ctx.fileService.readTextFile(rootDir, relPath);
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Failed to read file' });
    }
  });

  app.put('/api/instances/:id/files/content', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { path?: string; content?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (typeof body.path !== 'string' || typeof body.content !== 'string') {
      return reply.status(400).send({ error: 'Both "path" and "content" strings are required.' });
    }
    try {
      const rootDir = ctx.orchestrator.getServerContentDir(inst);
      const saved = ctx.fileService.writeTextFile(rootDir, body.path, body.content);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_edit',
        instanceId: inst.id,
        details: `Edited ${saved.path} (${saved.sizeBytes} bytes)`,
      });
      return saved;
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Failed to save file' });
    }
  });

  app.post('/api/instances/:id/files/mkdir', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { path?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = ctx.orchestrator.getServerContentDir(inst);
      const created = ctx.fileService.createDirectory(rootDir, body.path ?? '');
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_mkdir',
        instanceId: inst.id,
        details: `Created folder ${created.path}`,
      });
      return created;
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Failed to create directory' });
    }
  });

  app.post('/api/instances/:id/files/upload', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { dir = '', filename = '' } = req.query as { dir?: string; filename?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const rawBody = req.body;
    const buffer = Buffer.isBuffer(rawBody)
      ? rawBody
      : typeof rawBody === 'string'
        ? Buffer.from(rawBody, 'utf8')
        : null;
    if (!buffer) {
      return reply.status(400).send({ error: 'Binary upload body (application/octet-stream) is required.' });
    }
    try {
      const settings = ctx.db.getSettings(ctx.config.publicHost);
      const rootDir = ctx.orchestrator.getServerContentDir(inst);
      const entry = ctx.fileService.uploadFile(rootDir, dir, filename, buffer, {
        blockExecutables: settings.blockExecutableUploads,
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_upload',
        instanceId: inst.id,
        details: `Uploaded ${entry.path} (${entry.sizeBytes} bytes)`,
      });
      return reply.status(201).send(entry);
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Upload failed' });
    }
  });

  app.get('/api/instances/:id/files/download', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: relPath = '' } = req.query as { path?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = ctx.orchestrator.getServerContentDir(inst);
      const info = ctx.fileService.getDownloadInfo(rootDir, relPath);
      const safeName = info.filename.replace(/["\r\n]/g, '');
      reply.header('Content-Type', 'application/octet-stream');
      reply.header('Content-Disposition', `attachment; filename="${safeName}"`);
      reply.header('Content-Length', String(info.sizeBytes));
      return reply.send(fs.createReadStream(info.filePath));
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Download failed' });
    }
  });

  app.post('/api/instances/:id/files/rename', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { path?: string; newName?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = ctx.orchestrator.getServerContentDir(inst);
      const result = ctx.fileService.renameEntry(rootDir, body.path ?? '', body.newName ?? '');
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_rename',
        instanceId: inst.id,
        details: `Renamed ${result.fromPath} -> ${result.toPath}`,
      });
      return result;
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Rename failed' });
    }
  });

  app.delete('/api/instances/:id/files', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: relPath = '' } = req.query as { path?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = ctx.orchestrator.getServerContentDir(inst);
      const result = ctx.fileService.deleteEntry(rootDir, relPath);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_delete',
        instanceId: inst.id,
        details: `Deleted ${result.deletedPath}`,
      });
      return { ok: true, ...result };
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Delete failed' });
    }
  });
}
