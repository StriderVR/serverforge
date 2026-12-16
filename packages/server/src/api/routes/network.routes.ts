import path from 'node:path';
import {
  FirewallApplyInputSchema,
  UpnpModeSchema,
  type SystemSettings,
} from '@serverforge/shared';
import type { FastifyInstance } from 'fastify';
import { resolveInstanceExecutablePath } from '../../services/firewall-service.js';
import type { ApiContext } from '../context.js';
import { formatZodIssues } from '../middleware/error-handler.js';

export function registerNetworkRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Network & DuckDNS Public Address Discovery ---

  app.get('/api/network/status', { preHandler: ctx.requireAuth }, async (req) => {
    const q = req.query as { refresh?: string };
    return ctx.network.getStatus(q.refresh === '1' || q.refresh === 'true');
  });

  app.post('/api/network/detect', { preHandler: ctx.requireAuth }, async () => {
    return ctx.network.refresh(true);
  });

  app.post('/api/network/duckdns/update', { preHandler: ctx.requireAuth }, async (req) => {
    const body = req.body as
      | { domain?: string; token?: string; saveOnSuccess?: boolean; autoUpdate?: boolean }
      | undefined;
    const result = await ctx.network.updateDuckDns({
      domain: body?.domain,
      token: body?.token,
    });
    let saved = false;
    if (result.ok && body?.saveOnSuccess !== false) {
      const settingsPatch: Partial<SystemSettings> = {
        duckdnsDomain: result.domain,
        publicHostMode: 'duckdns',
      };
      if (body?.token !== undefined && body.token.trim()) {
        settingsPatch.duckdnsToken = body.token.trim();
      }
      if (body?.autoUpdate !== undefined) {
        settingsPatch.duckdnsAutoUpdate = Boolean(body.autoUpdate);
      }
      ctx.db.saveSettings(settingsPatch, ctx.config.publicHost);
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'settings.duckdns_updated',
        instanceId: null,
        details: `Verified and updated DuckDNS domain ${result.domain}`,
      });
      saved = true;
    }
    return {
      ...result,
      saved,
      status: ctx.network.getStatusSync(),
    };
  });

  app.get('/api/network/port-map', { preHandler: ctx.requireAuth }, async () => {
    return {
      lanIp: ctx.network.getStatusSync().lanIp,
      entries: ctx.connectivity.buildConsolidatedPortMap(ctx.orchestrator.listInstances()),
    };
  });

  app.get('/api/instances/:id/network-guide', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    return ctx.connectivity.buildNetworkGuide(inst, ctx.orchestrator.getJoinAddressInfo(inst));
  });

  app.get('/api/instances/:id/firewall', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const template = ctx.catalog.getTemplate(inst.gameId);
    const serverDir = inst.externalDir
      ? path.resolve(inst.externalDir)
      : path.join(ctx.orchestrator.getInstanceDir(inst.id), 'server');
    const programPath = resolveInstanceExecutablePath(serverDir, ctx.config.toolsDir, inst, template);
    return ctx.firewall.inspectInstance(inst, template, { programPath });
  });

  app.post('/api/instances/:id/firewall/apply', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const parsed = FirewallApplyInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: formatZodIssues('Invalid firewall request', parsed.error.issues) });
    }
    const template = ctx.catalog.getTemplate(inst.gameId);
    const serverDir = inst.externalDir
      ? path.resolve(inst.externalDir)
      : path.join(ctx.orchestrator.getInstanceDir(inst.id), 'server');
    const programPath = resolveInstanceExecutablePath(serverDir, ctx.config.toolsDir, inst, template);
    const result = await ctx.firewall.applyInstanceRules(inst, template, {
      switchProfileToPrivate: parsed.data.switchProfileToPrivate,
      programPath,
      suppressFirewallPopups: parsed.data.suppressFirewallPopups,
    });
    if (result.ok) {
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.firewall_applied',
        instanceId: inst.id,
        details: `Applied least-privilege Private-profile Windows Firewall rules for ${inst.name} (${result.method})`,
      });
    }
    return result;
  });

  app.delete('/api/instances/:id/firewall', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const result = await ctx.firewall.removeInstanceRules(inst, { allowUac: true });
    if (result.ok) {
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.firewall_removed',
        instanceId: inst.id,
        details: result.message,
      });
    }
    return result;
  });

  app.post('/api/instances/:id/network-check', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    return ctx.connectivity.runConnectivityCheck(inst);
  });

  // --- Opt-In UPnP IGD / NAT-PMP Automatic Router Port Forwarding (#52) ---

  app.get('/api/network/upnp/status', { preHandler: ctx.requireAuth }, async () => {
    return {
      globalEnabled: ctx.upnp.isGlobalEnabled(),
      router: ctx.upnp.getCachedRouter(),
      activeMappings: ctx.db.listUpnpMappings(),
    };
  });

  app.post('/api/network/upnp/discover', { preHandler: ctx.requireAuth }, async () => {
    const router = await ctx.upnp.discoverRouter(true);
    return {
      globalEnabled: ctx.upnp.isGlobalEnabled(),
      router,
      activeMappings: ctx.db.listUpnpMappings(),
    };
  });

  app.get('/api/instances/:id/upnp', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    return ctx.upnp.getInstanceStatus(inst);
  });

  app.patch('/api/instances/:id/upnp', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const body = req.body as { upnpMode?: unknown } | undefined;
    const parsed = UpnpModeSchema.safeParse(body?.upnpMode);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'upnpMode must be "inherit", "enabled", or "disabled".' });
    }
    const updated = ctx.db.updateInstance(inst.id, { upnpMode: parsed.data });
    if (!updated) return reply.status(404).send({ error: 'Server instance not found.' });

    const template = ctx.catalog.getTemplate(updated.gameId);
    if (ctx.upnp.isEnabledForInstance(updated) && updated.status === 'running') {
      await ctx.upnp.mapInstancePorts(updated, template);
    } else if (!ctx.upnp.isEnabledForInstance(updated)) {
      await ctx.upnp.unmapInstancePorts(updated.id);
    }

    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.upnp_mode',
      instanceId: updated.id,
      details: `Set UPnP auto-forwarding mode for ${updated.name} to "${parsed.data}"`,
    });
    return ctx.upnp.getInstanceStatus(updated);
  });

  app.post('/api/instances/:id/upnp/map', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const template = ctx.catalog.getTemplate(inst.gameId);
    const attempts = await ctx.upnp.mapInstancePorts(inst, template, { force: true });
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.upnp_mapped',
      instanceId: inst.id,
      details: `Requested UPnP port mappings for ${inst.name}: ${attempts.filter((a) => a.ok).length}/${attempts.length} succeeded`,
    });
    return ctx.upnp.getInstanceStatus(inst);
  });

  app.delete('/api/instances/:id/upnp', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = ctx.orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const res = await ctx.upnp.unmapInstancePorts(inst.id);
    ctx.db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.upnp_unmapped',
      instanceId: inst.id,
      details: `Removed ${res.removed} UPnP router mapping(s) for ${inst.name}`,
    });
    return {
      ok: true,
      removed: res.removed,
      status: ctx.upnp.getInstanceStatus(inst),
    };
  });
}
