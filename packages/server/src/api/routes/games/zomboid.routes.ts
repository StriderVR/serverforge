import {
  ZomboidFetchMissingRequestSchema,
  ZomboidResolveWorkshopRequestSchema,
  ZomboidUpdateModsRequestSchema,
} from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import { writeProjectZomboidServerIni } from '../../../runtimes/steamcmd-helper.js';
import {
  formatZomboidModIds,
  normalizeZomboidModId,
} from '../../../services/zomboid-workshop-service.js';
import type { ApiContext } from '../../context.js';
import { formatZodIssues } from '../../middleware/error-handler.js';

export function registerZomboidRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Project Zomboid Steam Workshop Mod & Collection Routes ---

  app.post('/api/zomboid/workshop/resolve', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const parsed = ZomboidResolveWorkshopRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: parsed.error.issues[0]?.message || 'Invalid Steam Workshop URL or ID.' });
    }
    try {
      return await ctx.zomboidWorkshop.resolveWorkshopInput(parsed.data.input);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to resolve Steam Workshop collection or item.',
      });
    }
  });

  app.get('/api/instances/:id/zomboid/mods', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'project-zomboid') {
      return reply.status(400).send({
        error: 'Project Zomboid Steam Workshop manager is only available for Project Zomboid instances.',
      });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.zomboidWorkshop.getInstanceMods(inst, serverDir);
  });

  app.post('/api/instances/:id/zomboid/mods/resolve', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'project-zomboid') {
      return reply.status(400).send({
        error: 'Project Zomboid Steam Workshop manager is only available for Project Zomboid instances.',
      });
    }
    const parsed = ZomboidResolveWorkshopRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: parsed.error.issues[0]?.message || 'Invalid Steam Workshop URL or ID.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    try {
      return await ctx.zomboidWorkshop.resolveWorkshopInput(parsed.data.input, serverDir);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to resolve Steam Workshop collection or item.',
      });
    }
  });

  app.post('/api/instances/:id/zomboid/mods/fetch-missing', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'project-zomboid') {
      return reply.status(400).send({
        error: 'Project Zomboid Steam Workshop manager is only available for Project Zomboid instances.',
      });
    }
    const parsed = ZomboidFetchMissingRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: parsed.error.issues[0]?.message || 'Provide one or more numeric Workshop IDs.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    try {
      const result = await ctx.zomboidWorkshop.fetchMissingWorkshopItems(
        serverDir,
        ctx.config.toolsDir,
        parsed.data.workshopIds
      );
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.zomboid_mods_fetch',
        instanceId: inst.id,
        details: `Fetched ${result.fetchedIds.length} Workshop item(s) via SteamCMD (${Object.keys(result.resolved).length} resolved from mod.info)`,
      });
      return result;
    } catch (err) {
      return reply.status(500).send({
        error: err instanceof Error ? err.message : 'Failed to fetch Steam Workshop items via SteamCMD.',
      });
    }
  });

  app.put('/api/instances/:id/zomboid/mods', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'project-zomboid') {
      return reply.status(400).send({
        error: 'Project Zomboid Steam Workshop manager is only available for Project Zomboid instances.',
      });
    }
    const parsed = ZomboidUpdateModsRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: formatZodIssues('Invalid Project Zomboid mod payload', parsed.error.issues),
      });
    }

    const seenWorkshop = new Set<string>();
    const dedupedMods = parsed.data.mods.filter((m) => {
      if (seenWorkshop.has(m.workshopId)) return false;
      seenWorkshop.add(m.workshopId);
      return true;
    });

    const modFormat = parsed.data.modFormat;
    const workshopItems = dedupedMods.map((m) => m.workshopId).join(';');
    const activeSubModIds = dedupedMods.flatMap((m) =>
      m.subMods
        .filter((s) => s.enabled)
        .map((s) => normalizeZomboidModId(s.id))
        .filter(Boolean)
    );
    const formattedMods = formatZomboidModIds(activeSubModIds, modFormat);
    const cleanMaps = Array.from(
      new Set(
        parsed.data.mapFolders
          .map((m) => m.replace(/[\r\n]/g, '').trim())
          .filter((m) => Boolean(m) && m.toLowerCase() !== 'muldraugh, ky')
      )
    );

    const manifest = dedupedMods.map((m) => ({
      workshopId: m.workshopId,
      title: m.title,
      source: m.source,
      subMods: m.subMods.map((s) => ({
        id: normalizeZomboidModId(s.id),
        enabled: s.enabled,
        name: s.name ?? null,
        mapFolders: s.mapFolders ?? [],
      })),
      mapFolders: m.mapFolders ?? [],
    }));

    const updated = ctx.db.updateInstance(inst.id, {
      config: {
        ...inst.config,
        WORKSHOP_ITEMS: workshopItems,
        MOD_IDS: formattedMods,
        MOD_FORMAT: modFormat,
        MAP_FOLDERS: cleanMaps.join(';'),
        ZOMBOID_MOD_MANIFEST: JSON.stringify(manifest),
      },
    })!;

    const serverDir = ctx.orchestrator.getServerContentDir(updated);
    writeProjectZomboidServerIni(serverDir, updated);

    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.zomboid_mods',
      instanceId: inst.id,
      details: `Updated Project Zomboid mods (${dedupedMods.length} Workshop item(s), ${activeSubModIds.length} active Mod ID(s), format=${modFormat})`,
    });

    let restarted = false;
    if (parsed.data.restartIfRunning && inst.status === 'running') {
      await ctx.orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
      restarted = true;
    }

    const refreshed = ctx.orchestrator.getInstance(inst.id) ?? updated;
    const response = await ctx.zomboidWorkshop.getInstanceMods(refreshed, serverDir);
    return { ...response, restarted };
  });
}
