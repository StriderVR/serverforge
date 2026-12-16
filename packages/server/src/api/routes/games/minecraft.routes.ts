import { RegenerateMinecraftWorldInputSchema } from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import { parseMinecraftLoaderKind } from '../../../services/minecraft-loader-service.js';
import {
  inspectMinecraftWorld,
  isMinecraftInstance,
} from '../../../services/minecraft-properties-service.js';
import type { ApiContext } from '../../context.js';

export function registerMinecraftRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Minecraft server.properties Editor Routes (Issue #36) ---

  app.get('/api/instances/:id/minecraft/properties', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'server.properties editor is only available for Minecraft instances.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.minecraftProps.read(serverDir, inst);
  });

  app.put('/api/instances/:id/minecraft/properties', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'server.properties editor is only available for Minecraft instances.' });
    }
    const body = (req.body ?? {}) as {
      properties?: Record<string, string>;
      rawContent?: string;
      createIfMissing?: boolean;
      allowManagedOverride?: boolean;
      restartAfterSave?: boolean;
    };
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const updated = ctx.minecraftProps.write(serverDir, inst, body);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.minecraft_properties',
        instanceId: inst.id,
        details: `Updated server.properties${body.restartAfterSave ? ' (with restart)' : ''}`,
      });
      if (body.restartAfterSave && inst.status === 'running') {
        await ctx.orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = ctx.orchestrator.getInstance(inst.id) ?? inst;
        return { ...ctx.minecraftProps.read(serverDir, refreshed), restarted: true };
      }
      return { ...updated, restarted: false };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to save server.properties' });
    }
  });

  app.get('/api/instances/:id/minecraft/world', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'World inspection is only available for Minecraft instances.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return inspectMinecraftWorld(serverDir, inst);
  });

  app.post('/api/instances/:id/minecraft/world/regenerate', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'World regeneration is only available for Minecraft instances.' });
    }
    const parsed = RegenerateMinecraftWorldInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid world regeneration options.' });
    }
    try {
      return await ctx.orchestrator.regenerateMinecraftWorld(
        inst.id,
        parsed.data,
        req.authUser?.username || 'admin'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to regenerate Minecraft world.';
      const isConflict =
        msg.includes('currently starting') ||
        msg.includes('currently stopping') ||
        msg.includes('currently installing');
      return reply.status(isConflict ? 409 : 400).send({ error: msg });
    }
  });

  // --- Minecraft Crash Report Analyzer Route (Issue #129) ---

  app.get('/api/instances/:id/minecraft/crash-analysis', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'Minecraft crash analyzer is only available for Minecraft instances.' });
    }
    const analysis = ctx.orchestrator.analyzeMinecraftCrash(inst.id);
    return { analysis };
  });

  // --- Minecraft Server Loader Discovery & Safe Switcher Routes (Issue #127) ---

  app.get('/api/minecraft/loaders/versions', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = req.query as { loader?: string; mcVersion?: string };
    const loader = parseMinecraftLoaderKind(q.loader);
    if (!loader) {
      return reply.status(400).send({
        error: 'Invalid loader parameter. Must be one of: VANILLA, PAPER, FABRIC, FORGE, NEOFORGE.',
      });
    }
    try {
      return await ctx.minecraftLoader.getLoaderVersions(loader, q.mcVersion);
    } catch (err) {
      return reply.status(502).send({
        error: err instanceof Error ? err.message : 'Failed to fetch Minecraft loader versions.',
      });
    }
  });

  app.post('/api/instances/:id/minecraft/loader/switch', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'Loader switching is only available for Minecraft instances.' });
    }
    const body = (req.body ?? {}) as {
      loader?: string;
      mcVersion?: string;
      loaderVersion?: string;
      createBackup?: boolean;
    };
    const loader = parseMinecraftLoaderKind(body.loader);
    if (!loader) {
      return reply.status(400).send({
        error: 'Invalid loader. Must be one of: VANILLA, PAPER, FABRIC, FORGE, NEOFORGE.',
      });
    }
    const mcVersion = (body.mcVersion ?? '').trim();
    if (!mcVersion) {
      return reply.status(400).send({ error: 'mcVersion is required.' });
    }
    try {
      const result = await ctx.orchestrator.switchMinecraftLoader(
        inst.id,
        {
          loader,
          mcVersion,
          loaderVersion: body.loaderVersion?.trim() || undefined,
          createBackup: body.createBackup,
        },
        req.authUser?.username || 'admin'
      );
      return {
        ...result,
        instance: {
          ...result.instance,
          config: ctx.secretVault.sanitizeInstanceConfigForApi(result.instance.config),
        },
      };
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to switch Minecraft loader.',
      });
    }
  });
}
