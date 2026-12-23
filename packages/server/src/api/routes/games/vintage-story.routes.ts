import { VintageStoryModDbInstallRequestSchema, VintageStoryModToggleRequestSchema } from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import { sanitizeVintageStoryModFilename } from '../../../services/vintage-story-mods-service.js';
import type { ApiContext } from '../../context.js';
import { formatZodIssues, mapFileErrorStatus } from '../../middleware/error-handler.js';

export function registerVintageStoryRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.get('/api/vintagestory/moddb/gameversions', { preHandler: ctx.requireAuth }, async (_req, reply) => {
    try {
      const versions = await ctx.vintageStoryMods.listGameVersions();
      return { versions };
    } catch (err) {
      return reply.status(502).send({
        error: err instanceof Error ? err.message : 'Failed to fetch Vintage Story game versions from ModDB.',
      });
    }
  });

  app.get('/api/vintagestory/moddb/search', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = req.query as { q?: string; gameVersion?: string; orderBy?: string; limit?: string };
    try {
      const mods = await ctx.vintageStoryMods.searchModDb({
        query: q.q,
        gameVersion: q.gameVersion,
        orderBy: q.orderBy,
        limit: q.limit ? Number(q.limit) : undefined,
      });
      return { mods };
    } catch (err) {
      return reply.status(502).send({
        error: err instanceof Error ? err.message : 'Vintage Story ModDB search failed.',
      });
    }
  });

  app.get('/api/vintagestory/moddb/mods/:modId', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { modId } = req.params as { modId: string };
    try {
      return await ctx.vintageStoryMods.getModDetail(modId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load Vintage Story mod details.';
      const status = msg.includes('Invalid ModDB') ? 400 : msg.includes('not found') ? 404 : 502;
      return reply.status(status).send({ error: msg });
    }
  });

  app.get('/api/instances/:id/vintagestory/mods', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'vintage-story') {
      return reply.status(400).send({
        error: 'Vintage Story mod manager is only available for Vintage Story instances.',
      });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.vintageStoryMods.listInstalledMods(serverDir, inst);
  });

  app.post('/api/instances/:id/vintagestory/mods/install', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'vintage-story') {
      return reply.status(400).send({
        error: 'Vintage Story mod manager is only available for Vintage Story instances.',
      });
    }
    const parsed = VintageStoryModDbInstallRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: formatZodIssues('Invalid Vintage Story mod install request', parsed.error.issues),
      });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    try {
      const result = await ctx.vintageStoryMods.installModFromModDb(serverDir, inst, parsed.data);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.vintagestory_mod_install',
        instanceId: inst.id,
        details: `Installed Vintage Story mod ${result.installed.filename} (v${result.release.modVersion || 'unknown'})${
          result.replacedFiles.length > 0 ? ` replacing ${result.replacedFiles.join(', ')}` : ''
        }`,
      });
      return { ok: true, ...result };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to install Vintage Story mod.';
      const status = msg.includes('Invalid') || msg.includes('not found') || msg.includes('Unsupported') ? 400 : 502;
      return reply.status(status).send({ error: msg });
    }
  });

  app.post('/api/instances/:id/vintagestory/mods/upload', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { filename = '' } = req.query as { filename?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'vintage-story') {
      return reply.status(400).send({
        error: 'Vintage Story mod manager is only available for Vintage Story instances.',
      });
    }

    const rawFilename = filename.trim();
    if (!rawFilename) {
      return reply.status(400).send({ error: 'filename query parameter is required.' });
    }
    const rawBody = req.body;
    const buffer = Buffer.isBuffer(rawBody)
      ? rawBody
      : typeof rawBody === 'string'
        ? Buffer.from(rawBody, 'utf8')
        : null;
    if (!buffer) {
      return reply.status(400).send({ error: 'Binary upload body (application/octet-stream) is required.' });
    }

    const settings = ctx.db.getSettings(ctx.config.publicHost);
    const serverDir = ctx.orchestrator.getServerContentDir(inst);

    let cleanFilename: string;
    try {
      cleanFilename = sanitizeVintageStoryModFilename(rawFilename);
    } catch (err) {
      if (settings.blockExecutableUploads) {
        try {
          ctx.fileService.uploadFile(serverDir, 'Mods', rawFilename, buffer, { blockExecutables: true });
        } catch (fileErr) {
          return reply
            .status(mapFileErrorStatus(fileErr))
            .send({ error: fileErr instanceof Error ? fileErr.message : 'Upload blocked' });
        }
      }
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid mod filename.' });
    }

    try {
      const entry = ctx.fileService.uploadFile(serverDir, 'Mods', cleanFilename, buffer, {
        blockExecutables: settings.blockExecutableUploads,
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.vintagestory_mod_upload',
        instanceId: inst.id,
        details: `Uploaded Vintage Story mod ${entry.path} (${entry.sizeBytes} bytes)`,
      });
      return reply.status(201).send(entry);
    } catch (err) {
      return reply
        .status(mapFileErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Failed to upload Vintage Story mod.' });
    }
  });

  app.post('/api/instances/:id/vintagestory/mods/toggle', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'vintage-story') {
      return reply.status(400).send({
        error: 'Vintage Story mod manager is only available for Vintage Story instances.',
      });
    }
    const parsed = VintageStoryModToggleRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: formatZodIssues('Invalid mod toggle payload', parsed.error.issues),
      });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const res = ctx.vintageStoryMods.toggleInstalledMod(serverDir, parsed.data.filename);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.vintagestory_mod_toggle',
        instanceId: inst.id,
        details: `${res.enabled ? 'Enabled' : 'Disabled'} Vintage Story mod ${res.filename}`,
      });
      return { ok: true, ...res };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to toggle Vintage Story mod.';
      return reply.status(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.delete('/api/instances/:id/vintagestory/mods', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { filename = '' } = req.query as { filename?: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'vintage-story') {
      return reply.status(400).send({
        error: 'Vintage Story mod manager is only available for Vintage Story instances.',
      });
    }
    if (!filename.trim()) {
      return reply.status(400).send({ error: 'filename query parameter is required.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      ctx.vintageStoryMods.deleteInstalledMod(serverDir, filename.trim());
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.vintagestory_mod_delete',
        instanceId: inst.id,
        details: `Deleted Vintage Story mod ${filename.trim()}`,
      });
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete Vintage Story mod.';
      return reply.status(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });
}
