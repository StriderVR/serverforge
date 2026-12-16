import type { FastifyInstance } from 'fastify';
import type { ApiContext } from '../context.js';

export function registerDiscordRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Discord Bot Setup, Discovery & Live Status Panel ---

  app.get('/api/discord/status', { preHandler: ctx.requireAuth }, async () => {
    return ctx.discord.getDiscoveryStatus();
  });

  app.post('/api/discord/connect', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { token?: string } | undefined;
    try {
      const status = await ctx.discord.connectWithToken(body?.token);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'discord.connect',
        instanceId: null,
        details: `Connected Discord bot as ${status.botTag ?? 'unknown'}`,
      });
      return status;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to connect Discord bot',
      });
    }
  });

  app.post('/api/discord/disconnect', { preHandler: ctx.requireAuth }, async (req) => {
    const body = req.body as { clearToken?: boolean } | undefined;
    const status = await ctx.discord.disconnect(Boolean(body?.clearToken));
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'discord.disconnect',
      instanceId: null,
      details: body?.clearToken ? 'Disconnected Discord bot and cleared saved token' : 'Disconnected Discord bot',
    });
    return status;
  });

  app.post('/api/discord/sync-commands', { preHandler: ctx.requireAuth }, async (_req, reply) => {
    try {
      return await ctx.discord.resyncSlashCommands();
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to sync slash commands',
      });
    }
  });

  app.post('/api/discord/test-message', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { channelId?: string } | undefined;
    try {
      return await ctx.discord.sendTestNotification(body?.channelId);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to send Discord test alert',
      });
    }
  });

  app.post('/api/discord/panel', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { channelId?: string; repost?: boolean } | undefined;
    try {
      const res = await ctx.discord.postOrUpdateStatusPanel(body?.channelId, Boolean(body?.repost));
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'discord.panel',
        instanceId: null,
        details: `${res.updatedExisting ? 'Refreshed' : 'Posted'} live Discord App Splash Screen in channel ${res.channelId}`,
      });
      return res;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to post Discord App Splash Screen',
      });
    }
  });

  app.post('/api/discord/readonly-panel', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { channelId?: string; repost?: boolean } | undefined;
    try {
      const res = await ctx.discord.postOrUpdateReadOnlyStatusPanel(body?.channelId, Boolean(body?.repost));
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'discord.readonly_panel',
        instanceId: null,
        details: `${res.updatedExisting ? 'Refreshed' : 'Posted'} buttonless Read-Only Status Embed in channel ${res.channelId}`,
      });
      return res;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to post Read-Only Status Embed',
      });
    }
  });

  app.post('/api/discord/admin-log-cards', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { channelId?: string; repost?: boolean } | undefined;
    try {
      const res = await ctx.discord.syncAllAdminServerSplashCards({
        channelId: body?.channelId,
        repost: Boolean(body?.repost),
      });
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'discord.admin_log_cards',
        instanceId: null,
        details: `${res.updatedExisting ? 'Refreshed' : 'Posted'} unified Discord Admin Control Hub in channel ${res.channelId}`,
      });
      return res;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to sync Admin Log Splash Cards',
      });
    }
  });

  // --- Discord Server Creation Approval Queue (#87) ---

  app.get('/api/discord/requests', { preHandler: ctx.requireAuth }, async (req) => {
    const query = req.query as { status?: string } | undefined;
    const status =
      query?.status === 'pending' || query?.status === 'approved' || query?.status === 'denied'
        ? query.status
        : undefined;
    return {
      requests: ctx.db.listDiscordCreateRequests(status, 50),
    };
  });

  app.post('/api/discord/requests/:id/approve', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const actor = req.authUser?.username || 'admin';
    const res = ctx.discord.handler.approveCreateRequest(id, actor, 'web');
    if (!res.ok || !res.request) {
      return reply.status(res.error?.includes('not found') ? 404 : 409).send({
        error: res.error || 'Could not approve request.',
      });
    }
    await ctx.discord.syncApprovalCard(res.request);
    ctx.db.addAuditLog({
      actor,
      source: 'web',
      action: 'discord.request_approve',
      instanceId: res.instance?.id ?? null,
      details: `Approved Discord creation request for ${res.request.serverName} (${res.request.gameName}) requested by ${res.request.requestedBy}`,
    });
    return {
      ok: true,
      request: res.request,
      instance: res.instance ?? null,
    };
  });

  app.post('/api/discord/requests/:id/deny', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { reason?: string } | undefined;
    const actor = req.authUser?.username || 'admin';
    const res = ctx.discord.handler.denyCreateRequest(id, actor, body?.reason);
    if (!res.ok || !res.request) {
      return reply.status(res.error?.includes('not found') ? 404 : 409).send({
        error: res.error || 'Could not deny request.',
      });
    }
    await ctx.discord.syncApprovalCard(res.request);
    ctx.db.addAuditLog({
      actor,
      source: 'web',
      action: 'discord.request_deny',
      instanceId: null,
      details: `Denied Discord creation request for ${res.request.serverName} (${res.request.gameName}) requested by ${res.request.requestedBy}${body?.reason ? ` — ${body.reason}` : ''}`,
    });
    return {
      ok: true,
      request: res.request,
    };
  });
}
