import type { FastifyInstance } from 'fastify';
import type { ApiContext } from '../context.js';

export function registerCatalogRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Game Catalog ---
  const shouldFetchSteamMetadata = ctx.shouldFetchSteamMetadata;

  app.get('/api/catalog', { preHandler: ctx.requireAuth }, async () => {
    const templates = ctx.catalog.listTemplates();
    if (shouldFetchSteamMetadata) {
      ctx.steamMetadata.refreshTemplatesInBackground(templates);
    }
    return templates.map((tpl) => ctx.steamMetadata.enrichTemplate(tpl));
  });

  app.get('/api/catalog/:id/yaml', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const raw = ctx.catalog.getTemplateYaml(id);
    if (!raw) return reply.status(404).send({ error: 'Template not found' });
    return { id, yaml: raw };
  });

  app.post('/api/catalog/validate', { preHandler: ctx.requireAuth }, async (req) => {
    const body = req.body as { yaml?: string } | undefined;
    return ctx.catalog.validateYaml(body?.yaml ?? '');
  });

  app.post('/api/catalog/import', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { yaml?: string } | undefined;
    if (!body?.yaml) {
      return reply.status(400).send({ error: 'YAML content is required.' });
    }
    try {
      const template = ctx.catalog.importCustomTemplate(body.yaml);
      if (template.steamStoreAppId && shouldFetchSteamMetadata) {
        ctx.steamMetadata.refreshTemplatesInBackground([template]);
      }
      ctx.db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'catalog.import',
        instanceId: null,
        details: `Imported custom game template "${template.name}" (${template.id})`,
      });
      return reply.status(201).send(ctx.steamMetadata.enrichTemplate(template));
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Import failed' });
    }
  });

  app.delete('/api/catalog/:id', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = ctx.catalog.deleteCustomTemplate(id);
    if (!deleted) {
      return reply.status(400).send({ error: 'Only custom imported templates can be deleted.' });
    }
    return { ok: true };
  });
}
