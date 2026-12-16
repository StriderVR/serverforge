import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SchemaConfigUpdateInputSchema } from '@serverforge/shared';
import {
  ConfigNotFoundError,
  ConfigValidationError,
} from '../../services/config-engine/index.js';
import { FileSecurityError } from '../../services/file-service.js';
import type { ApiContext } from '../context.js';
import { formatZodIssues } from '../middleware/error-handler.js';

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 120;

function createConfigRateLimiter() {
  const buckets = new Map<string, number[]>();

  return async function enforceConfigRateLimit(
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<unknown> {
    const key = `${req.ip || 'unknown'}:${req.authUser?.username || 'anon'}`;
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    const recent = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);

    if (recent.length >= RATE_MAX_REQUESTS) {
      buckets.set(key, recent);
      return reply.status(429).send({
        error: 'Too many configuration requests. Please wait a moment and try again.',
      });
    }

    recent.push(now);
    buckets.set(key, recent);
    return undefined;
  };
}

function mapConfigErrorStatus(err: unknown): number {
  if (err instanceof FileSecurityError) return 403;
  if (err instanceof ConfigNotFoundError) return 404;
  if (err instanceof ConfigValidationError) return 400;
  return 500;
}

export function registerInstanceConfigRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const rateLimit = createConfigRateLimiter();

  app.get(
    '/api/instances/:id/config/:fileId',
    { preHandler: [ctx.requireAuth, rateLimit] },
    async (req, reply) => {
      const { id, fileId } = req.params as { id: string; fileId: string };
      const query = (req.query ?? {}) as { revealSecrets?: string };
      const inst = ctx.orchestrator.getInstance(id);
      if (!inst) {
        return reply.status(404).send({ error: 'Instance not found' });
      }

      try {
        const serverDir = ctx.orchestrator.getServerContentDir(inst);
        const revealSecrets = query.revealSecrets === 'true' || query.revealSecrets === '1';
        return ctx.configEngine.readConfig(serverDir, inst, fileId, { revealSecrets });
      } catch (err) {
        const status = mapConfigErrorStatus(err);
        return reply
          .status(status)
          .send({ error: err instanceof Error ? err.message : 'Failed to read config file' });
      }
    }
  );

  app.put(
    '/api/instances/:id/config/:fileId',
    { preHandler: [ctx.requireAuth, rateLimit] },
    async (req, reply) => {
      const { id, fileId } = req.params as { id: string; fileId: string };
      const inst = ctx.orchestrator.getInstance(id);
      if (!inst) {
        return reply.status(404).send({ error: 'Instance not found' });
      }

      const parsed = SchemaConfigUpdateInputSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: formatZodIssues('Invalid config update payload', parsed.error.issues),
          issues: parsed.error.issues,
        });
      }

      try {
        const serverDir = ctx.orchestrator.getServerContentDir(inst);
        const updated = ctx.configEngine.writeConfig(serverDir, inst, fileId, parsed.data);

        const mode = parsed.data.rawContent !== undefined ? 'raw file edit' : 'schema form update';
        const changedCount = parsed.data.values ? Object.keys(parsed.data.values).length : 0;
        ctx.db.addAuditLog({
          actor: req.authUser?.username || 'admin',
          source: 'web',
          action: 'instance.config_file_edit',
          instanceId: inst.id,
          details:
            parsed.data.rawContent !== undefined
              ? `Updated ${updated.path} (${fileId}) via ${mode}`
              : `Updated ${updated.path} (${fileId}) via ${mode} (${changedCount} field(s))`,
        });

        return updated;
      } catch (err) {
        const status = mapConfigErrorStatus(err);
        return reply
          .status(status)
          .send({ error: err instanceof Error ? err.message : 'Failed to save config file' });
      }
    }
  );
}
