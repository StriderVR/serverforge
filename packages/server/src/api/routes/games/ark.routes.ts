import {
  ArkModsUpdateInputSchema,
  ArkSettingsUpdateInputSchema,
  type ArkModEntry,
  type ArkModsResponse,
} from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import { buildArkAsaLaunchArgs } from '../../../runtimes/steamcmd-helper.js';
import { normalizeArkModIds } from '../../../services/ark-settings-service.js';
import type { ApiContext } from '../../context.js';

export function registerArkRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- ARK: Survival Ascended Deep Integration Routes (v1.8.2: #124, #125, #126) ---

  app.get('/api/instances/:id/ark/settings', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply
        .status(400)
        .send({ error: 'ARK: ASA settings are only available for ARK: Survival Ascended instances.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    const preview = buildArkAsaLaunchArgs(inst, { dataDir: ctx.config.dataDir, createClusterDir: false });
    return ctx.arkSettings.read(serverDir, inst, ctx.config.dataDir, preview);
  });

  app.put('/api/instances/:id/ark/settings', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply
        .status(400)
        .send({ error: 'ARK: ASA settings are only available for ARK: Survival Ascended instances.' });
    }
    const parsed = ArkSettingsUpdateInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid ARK: ASA settings.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const { response, configPatch } = ctx.arkSettings.write(
        serverDir,
        inst,
        ctx.config.dataDir,
        parsed.data,
        (nextInst) => buildArkAsaLaunchArgs(nextInst, { dataDir: ctx.config.dataDir, createClusterDir: false })
      );
      if (Object.keys(configPatch).length > 0) {
        ctx.db.updateInstance(inst.id, {
          config: {
            ...inst.config,
            ...configPatch,
          },
        });
      }
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.ark_settings',
        instanceId: inst.id,
        details: `Updated ARK: ASA INI settings${parsed.data.map ? ` (map: ${parsed.data.map})` : ''}${parsed.data.clusterId !== undefined ? ` (cluster: ${parsed.data.clusterId || 'none'})` : ''}`,
      });
      if (parsed.data.restartAfterSave && inst.status === 'running') {
        await ctx.orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = ctx.orchestrator.getInstance(inst.id) ?? inst;
        const refreshedPreview = buildArkAsaLaunchArgs(refreshed, {
          dataDir: ctx.config.dataDir,
          createClusterDir: false,
        });
        return { ...ctx.arkSettings.read(serverDir, refreshed, ctx.config.dataDir, refreshedPreview), restarted: true };
      }
      return { ...response, restarted: false };
    } catch (err) {
      return reply
        .status(400)
        .send({ error: err instanceof Error ? err.message : 'Failed to save ARK: ASA settings.' });
    }
  });

  app.get('/api/instances/:id/ark/clusters', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply
        .status(400)
        .send({ error: 'ARK cluster listing is only available for ARK: Survival Ascended instances.' });
    }
    const allInstances = ctx.db.listInstances();
    return { clusters: ctx.arkSettings.listClusters(allInstances, ctx.config.dataDir) };
  });

  app.get('/api/instances/:id/ark/mods', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply
        .status(400)
        .send({ error: 'ARK: ASA mod manager is only available for ARK: Survival Ascended instances.' });
    }

    const modIds = normalizeArkModIds(String(inst.config.MOD_IDS ?? ''));
    const autoManagedMods = Boolean(inst.config.AUTO_MANAGED_MODS);
    const cfKey = ctx.getEffectiveCurseForgeKey();
    const hasCurseForgeApiKey = Boolean(cfKey);

    let metaById = new Map<
      number,
      { name: string; summary: string; logoUrl: string | null; websiteUrl: string; downloadCount: number }
    >();
    if (hasCurseForgeApiKey && modIds.length > 0) {
      try {
        const fetched = await ctx.curseforge.getArkModsByIds(
          modIds.map((m) => Number.parseInt(m, 10)),
          cfKey
        );
        metaById = fetched;
      } catch {
        // Gracefully degrade to numeric Mod IDs if CurseForge API is unreachable
      }
    }

    const mods: ArkModEntry[] = modIds.map((mid) => {
      const meta = metaById.get(Number.parseInt(mid, 10));
      return {
        id: mid,
        name: meta?.name ?? null,
        summary: meta?.summary ?? null,
        logoUrl: meta?.logoUrl ?? null,
        websiteUrl: meta?.websiteUrl ?? null,
        downloadCount: meta?.downloadCount ?? null,
      };
    });

    const flags: string[] = [];
    if (modIds.length > 0) flags.push(`-mods=${modIds.join(',')}`);
    if (autoManagedMods) flags.push('-automanagedmods');

    const response: ArkModsResponse = {
      mods,
      modIds,
      autoManagedMods,
      hasCurseForgeApiKey,
      launchArgsPreview: flags.join(' '),
    };
    return response;
  });

  app.put('/api/instances/:id/ark/mods', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply
        .status(400)
        .send({ error: 'ARK: ASA mod manager is only available for ARK: Survival Ascended instances.' });
    }
    const parsed = ArkModsUpdateInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid ARK mod list.' });
    }

    const prevMods = normalizeArkModIds(String(inst.config.MOD_IDS ?? ''));
    const nextMods = normalizeArkModIds(parsed.data.modIds);
    // Auto-enable -automanagedmods when adding the first mod if caller did not explicitly pass a toggle value
    const nextAutoManaged =
      parsed.data.autoManagedMods !== undefined
        ? parsed.data.autoManagedMods
        : prevMods.length === 0 && nextMods.length > 0
          ? true
          : Boolean(inst.config.AUTO_MANAGED_MODS);

    ctx.db.updateInstance(inst.id, {
      config: {
        ...inst.config,
        MOD_IDS: nextMods.join(','),
        AUTO_MANAGED_MODS: nextAutoManaged,
      },
    });

    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.ark_mods',
      instanceId: inst.id,
      details: `Updated ARK: ASA mods (${nextMods.length} mod(s), automanagedmods=${nextAutoManaged})`,
    });

    if (parsed.data.restartAfterSave && inst.status === 'running') {
      await ctx.orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
    }

    const cfKey = ctx.getEffectiveCurseForgeKey();
    const hasCurseForgeApiKey = Boolean(cfKey);
    let metaById = new Map<
      number,
      { name: string; summary: string; logoUrl: string | null; websiteUrl: string; downloadCount: number }
    >();
    if (hasCurseForgeApiKey && nextMods.length > 0) {
      try {
        metaById = await ctx.curseforge.getArkModsByIds(
          nextMods.map((m) => Number.parseInt(m, 10)),
          cfKey
        );
      } catch {
        // ignore lookup errors
      }
    }

    const mods: ArkModEntry[] = nextMods.map((mid) => {
      const meta = metaById.get(Number.parseInt(mid, 10));
      return {
        id: mid,
        name: meta?.name ?? null,
        summary: meta?.summary ?? null,
        logoUrl: meta?.logoUrl ?? null,
        websiteUrl: meta?.websiteUrl ?? null,
        downloadCount: meta?.downloadCount ?? null,
      };
    });

    const flags: string[] = [];
    if (nextMods.length > 0) flags.push(`-mods=${nextMods.join(',')}`);
    if (nextAutoManaged) flags.push('-automanagedmods');

    return {
      mods,
      modIds: nextMods,
      autoManagedMods: nextAutoManaged,
      hasCurseForgeApiKey,
      launchArgsPreview: flags.join(' '),
    };
  });

  app.get('/api/ark/mods/search', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const q = (req.query ?? {}) as { q?: string; pageSize?: string };
    const cfKey = ctx.getEffectiveCurseForgeKey();
    if (!cfKey) {
      return reply.status(400).send({
        error:
          'CurseForge API key is not configured. Add your free key in Settings to search CurseForge, or enter numeric Mod IDs manually below.',
      });
    }
    try {
      const results = await ctx.curseforge.searchArkMods(String(q.q ?? ''), cfKey, Number(q.pageSize ?? 15) || 15);
      return { query: String(q.q ?? ''), results };
    } catch (err) {
      return reply
        .status(502)
        .send({ error: err instanceof Error ? err.message : 'CurseForge ARK mod search failed.' });
    }
  });
}
