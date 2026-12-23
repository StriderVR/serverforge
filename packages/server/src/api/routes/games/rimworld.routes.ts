import {
  RimWorldFetchMissingRequestSchema,
  RimWorldResolveWorkshopRequestSchema,
  RimWorldUpdateModsRequestSchema,
} from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import { syncRimWorldTogetherConfigs } from '../../../runtimes/rimworld-together-helper.js';
import { writeRimWorldModConfig } from '../../../services/rimworld-workshop-service.js';
import type { ApiContext } from '../../context.js';
import { formatZodIssues } from '../../middleware/error-handler.js';

export function registerRimWorldRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.post('/api/rimworld/workshop/resolve', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const parsed = RimWorldResolveWorkshopRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid Steam Workshop URL or ID.' });
    }
    try {
      return await ctx.rimworldWorkshop.resolveWorkshopInput(parsed.data.input);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to resolve Steam Workshop collection or item.',
      });
    }
  });

  app.get('/api/instances/:id/rimworld/mods', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'rimworld-together') {
      return reply.status(400).send({
        error: 'RimWorld Together Workshop manager is only available for RimWorld Together instances.',
      });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.rimworldWorkshop.getInstanceMods(inst, serverDir);
  });

  app.post('/api/instances/:id/rimworld/mods/resolve', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'rimworld-together') {
      return reply.status(400).send({
        error: 'RimWorld Together Workshop manager is only available for RimWorld Together instances.',
      });
    }
    const parsed = RimWorldResolveWorkshopRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid Steam Workshop URL or ID.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    try {
      return await ctx.rimworldWorkshop.resolveWorkshopInput(parsed.data.input, serverDir);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to resolve Steam Workshop collection or item.',
      });
    }
  });

  app.post('/api/instances/:id/rimworld/mods/fetch-missing', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'rimworld-together') {
      return reply.status(400).send({
        error: 'RimWorld Together Workshop manager is only available for RimWorld Together instances.',
      });
    }
    const parsed = RimWorldFetchMissingRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: parsed.error.issues[0]?.message || 'Provide one or more numeric Workshop IDs.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    try {
      const result = await ctx.rimworldWorkshop.fetchMissingWorkshopItems(
        serverDir,
        ctx.config.toolsDir,
        parsed.data.workshopIds
      );
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.rimworld_mods_fetch',
        instanceId: inst.id,
        details: `Fetched ${result.fetchedIds.length} RimWorld Workshop item(s) via SteamCMD (${Object.keys(result.resolved).length} resolved from About.xml)`,
      });
      return result;
    } catch (err) {
      return reply.status(500).send({
        error: err instanceof Error ? err.message : 'Failed to fetch Steam Workshop items via SteamCMD.',
      });
    }
  });

  app.put('/api/instances/:id/rimworld/mods', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'rimworld-together') {
      return reply.status(400).send({
        error: 'RimWorld Together Workshop manager is only available for RimWorld Together instances.',
      });
    }
    const parsed = RimWorldUpdateModsRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: formatZodIssues('Invalid RimWorld Together mod payload', parsed.error.issues),
      });
    }

    const seenKeys = new Set<string>();
    const dedupedMods = parsed.data.mods.filter((m) => {
      const key = m.packageId.trim().toLowerCase() || (m.workshopId ? `ws:${m.workshopId}` : `name:${m.name}`);
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    });

    const manifest = {
      allowAllMods: parsed.data.allowAllMods,
      enforceSettings: parsed.data.enforceSettings,
      mods: dedupedMods.map((m) => ({
        ...m,
        packageId: m.packageId.trim().toLowerCase(),
        name: m.name.trim(),
      })),
    };

    const updated = ctx.db.updateInstance(inst.id, {
      config: {
        ...inst.config,
        STEAM_WORKSHOP_URL: parsed.data.steamWorkshopUrl,
        RIMWORLD_MOD_MANIFEST: JSON.stringify(manifest),
      },
    })!;

    const serverDir = ctx.orchestrator.getServerContentDir(updated);
    writeRimWorldModConfig(serverDir, {
      allowAllMods: manifest.allowAllMods,
      enforceSettings: manifest.enforceSettings,
      mods: manifest.mods,
    });
    syncRimWorldTogetherConfigs(serverDir, updated);

    const requiredCount = manifest.mods.filter((m) => m.packageId && m.policy === 'required').length;
    const optionalCount = manifest.mods.filter((m) => m.packageId && m.policy === 'optional').length;
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.rimworld_mods',
      instanceId: inst.id,
      details: `Updated RimWorld Together mods (${requiredCount} required, ${optionalCount} optional, allowAllMods=${manifest.allowAllMods})`,
    });

    let restarted = false;
    if (parsed.data.restartIfRunning && inst.status === 'running') {
      await ctx.orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
      restarted = true;
    }

    const refreshed = ctx.orchestrator.getInstance(inst.id) ?? updated;
    const response = await ctx.rimworldWorkshop.getInstanceMods(refreshed, serverDir);
    return { ...response, restarted };
  });
}
