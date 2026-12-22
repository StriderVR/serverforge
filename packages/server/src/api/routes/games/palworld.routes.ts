import {
  PalworldAnnounceInputSchema,
  PalworldImportSaveInputSchema,
  PalworldModeratePlayerInputSchema,
  PalworldSettingsUpdateInputSchema,
  PalworldShutdownInputSchema,
  type PalworldLiveStatusResponse,
} from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import {
  announcePalworldRest,
  banPalworldRest,
  getPalworldRestPlayers,
  getPalworldServerInfo,
  kickPalworldRest,
  savePalworldRest,
  shutdownPalworldRest,
} from '../../../query/palworld-rest.js';
import { isPathInsideDir } from '../../../security/host-security.js';
import type { ApiContext } from '../../context.js';

export function registerPalworldRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Palworld Deep Integration Routes (v1.8.2: #118, #119, #120) ---

  app.get('/api/instances/:id/palworld/settings', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'PalWorldSettings.ini editor is only available for Palworld instances.' });
    }
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.palworldSettings.read(serverDir, inst);
  });

  app.put('/api/instances/:id/palworld/settings', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'PalWorldSettings.ini editor is only available for Palworld instances.' });
    }
    const parsed = PalworldSettingsUpdateInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid Palworld settings.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const response = ctx.palworldSettings.write(serverDir, inst, parsed.data);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.palworld_settings',
        instanceId: inst.id,
        details: `Updated PalWorldSettings.ini${parsed.data.preset ? ` (preset: ${parsed.data.preset})` : ''}${parsed.data.restartAfterSave ? ' (with restart)' : ''}`,
      });
      if (parsed.data.restartAfterSave && inst.status === 'running') {
        await ctx.orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = ctx.orchestrator.getInstance(inst.id) ?? inst;
        return { ...ctx.palworldSettings.read(serverDir, refreshed), restarted: true };
      }
      return { ...response, restarted: false };
    } catch (err) {
      return reply
        .status(400)
        .send({ error: err instanceof Error ? err.message : 'Failed to save PalWorldSettings.ini.' });
    }
  });

  const getPalworldRestOpts = (inst: {
    ports: Record<string, number>;
    config: Record<string, string | number | boolean>;
  }) => ({
    host: '127.0.0.1',
    port: inst.ports.rest ?? 8212,
    username: 'admin',
    password: String(inst.config.ADMIN_PASSWORD ?? ''),
    fetchImpl: ctx.fetchImpl,
  });

  app.get('/api/instances/:id/palworld/live', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld REST controls are only available for Palworld instances.' });
    }
    const opts = getPalworldRestOpts(inst);
    const offlineResp: PalworldLiveStatusResponse = {
      online: false,
      restPort: opts.port,
      serverInfo: null,
      players: [],
      error: null,
    };

    if (!opts.password) {
      return { ...offlineResp, error: 'ADMIN_PASSWORD is not configured on this Palworld instance.' };
    }
    if (inst.status !== 'running') {
      return { ...offlineResp, error: 'Start the Palworld server to view live players and send REST API commands.' };
    }

    try {
      const [players, serverInfo] = await Promise.all([
        getPalworldRestPlayers(opts),
        getPalworldServerInfo(opts).catch(() => null),
      ]);
      return {
        online: true,
        restPort: opts.port,
        serverInfo,
        players,
        error: null,
      };
    } catch (err) {
      return {
        ...offlineResp,
        error: err instanceof Error ? err.message : 'Palworld loopback REST API is unreachable.',
      };
    }
  });

  app.post('/api/instances/:id/palworld/announce', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld REST controls are only available for Palworld instances.' });
    }
    const parsed = PalworldAnnounceInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Message is required.' });
    }
    try {
      await announcePalworldRest(getPalworldRestOpts(inst), parsed.data.message);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.palworld_announce',
        instanceId: inst.id,
        details: `Broadcasted Palworld announcement: ${parsed.data.message.slice(0, 80)}`,
      });
      return { ok: true };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Broadcast failed.' });
    }
  });

  app.post('/api/instances/:id/palworld/kick', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld REST controls are only available for Palworld instances.' });
    }
    const parsed = PalworldModeratePlayerInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid player kick request.' });
    }
    try {
      await kickPalworldRest(getPalworldRestOpts(inst), parsed.data.userId, parsed.data.message);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.palworld_kick',
        instanceId: inst.id,
        details: `Kicked Palworld player ${parsed.data.userId}`,
      });
      return { ok: true };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Kick player failed.' });
    }
  });

  app.post('/api/instances/:id/palworld/ban', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld REST controls are only available for Palworld instances.' });
    }
    const parsed = PalworldModeratePlayerInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid player ban request.' });
    }
    try {
      await banPalworldRest(getPalworldRestOpts(inst), parsed.data.userId, parsed.data.message);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.palworld_ban',
        instanceId: inst.id,
        details: `Banned Palworld player ${parsed.data.userId}`,
      });
      return { ok: true };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Ban player failed.' });
    }
  });

  app.post('/api/instances/:id/palworld/save', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld REST controls are only available for Palworld instances.' });
    }
    try {
      await savePalworldRest(getPalworldRestOpts(inst));
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.palworld_save',
        instanceId: inst.id,
        details: 'Triggered manual Palworld world save via REST API',
      });
      return { ok: true };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Manual save failed.' });
    }
  });

  app.post('/api/instances/:id/palworld/shutdown', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld REST controls are only available for Palworld instances.' });
    }
    const parsed = PalworldShutdownInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid shutdown request.' });
    }
    try {
      await savePalworldRest(getPalworldRestOpts(inst)).catch(() => undefined);
      await shutdownPalworldRest(
        getPalworldRestOpts(inst),
        parsed.data.waittimeSeconds,
        parsed.data.message || `Server shutting down in ${parsed.data.waittimeSeconds} seconds.`
      );
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.palworld_shutdown',
        instanceId: inst.id,
        details: `Initiated Palworld countdown shutdown (${parsed.data.waittimeSeconds}s)`,
      });
      return { ok: true, waittimeSeconds: parsed.data.waittimeSeconds };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Graceful shutdown failed.' });
    }
  });

  app.get('/api/instances/:id/palworld/saves/local', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld save import is only available for Palworld instances.' });
    }
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    const serverDir = ctx.orchestrator.getServerContentDir(inst);
    return ctx.palworldSaves.scanLocalCoopSaves(serverDir, {
      localAppDataOverride: ctx.palworldLocalAppDataOverride,
      hostLockdownActive: Boolean(settings.lockHostFsBrowsing),
    });
  });

  app.post('/api/instances/:id/palworld/saves/import', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld save import is only available for Palworld instances.' });
    }
    const parsed = PalworldImportSaveInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid save import request.' });
    }
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    if (settings.lockHostFsBrowsing && !isPathInsideDir(ctx.config.dataDir, parsed.data.sourcePath)) {
      return reply.status(403).send({
        error:
          'Host Lockdown is enabled: importing from host folders outside ServerForge data directory is blocked. Upload a .zip of your save folder instead.',
      });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const result = ctx.palworldSaves.importFromFolder(serverDir, parsed.data.sourcePath, {
        dedicatedServerName: parsed.data.dedicatedServerName,
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.palworld_save_import',
        instanceId: inst.id,
        details: `Imported Palworld Co-Op save as DedicatedServerName="${result.dedicatedServerName}" (${result.copiedFiles} files)`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Palworld save import failed.' });
    }
  });

  app.post('/api/instances/:id/palworld/saves/import-zip', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld save import is only available for Palworld instances.' });
    }
    const q = (req.query ?? {}) as { filename?: string; dedicatedServerName?: string };
    const buffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buffer) {
      return reply.status(400).send({ error: 'Binary upload body (application/octet-stream) is required.' });
    }
    try {
      const serverDir = ctx.orchestrator.getServerContentDir(inst);
      const result = ctx.palworldSaves.importFromZip(serverDir, buffer, {
        dedicatedServerName: q.dedicatedServerName,
        originalFilename: q.filename,
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.palworld_save_import_zip',
        instanceId: inst.id,
        details: `Imported Palworld Co-Op ZIP save as DedicatedServerName="${result.dedicatedServerName}" (${result.copiedFiles} files)`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Palworld ZIP save import failed.' });
    }
  });
}
