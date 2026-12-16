import type { FastifyInstance } from 'fastify';
import {
  CustomModpackSecurityError,
  CustomModpackTooLargeError,
  CustomModpackValidationError,
} from '../../services/custom-modpack-service.js';
import { FileSecurityError, FileValidationError } from '../../services/file-service.js';
import { GuardrailError } from '../../services/orchestrator.js';
import type { ApiContext } from '../context.js';

export function formatZodIssues(prefix: string, issues: Array<{ path: (string | number)[]; message: string }>): string {
  if (!issues || issues.length === 0) return prefix;
  const detail = issues
    .slice(0, 4)
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
  return `${prefix}: ${detail}`;
}

export function mapFileErrorStatus(err: unknown): number {
  if (err instanceof FileSecurityError) return 403;
  if (err instanceof FileValidationError) return 400;
  return 500;
}

export function mapCustomModpackErrorStatus(err: unknown): number {
  if (err instanceof CustomModpackTooLargeError) return 413;
  if (err instanceof CustomModpackSecurityError) return 403;
  if (err instanceof GuardrailError) return 409;
  if (err instanceof CustomModpackValidationError) return 400;
  return 400;
}

export function registerErrorHandlerMiddleware(app: FastifyInstance, ctx: ApiContext): void {
  // Capture unhandled Fastify errors and 4xx/5xx API responses into DiagnosticsService
  app.addHook('onError', async (req, reply, err) => {
    if (!req.url.startsWith('/api/')) return;
    ctx.diagnostics.record({
      level: 'error',
      source: 'api',
      statusCode: reply.statusCode >= 400 ? reply.statusCode : 500,
      method: req.method,
      path: req.url,
      message: err.message || 'Unhandled API error',
      details: err.stack?.split('\n').slice(0, 6).join('\n') ?? null,
    });
  });

  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith('/api/') && reply.statusCode >= 400) {
      // Skip expected unauthenticated probes
      if (reply.statusCode === 401 && (req.url === '/api/auth/me' || req.url.startsWith('/api/instances'))) {
        return payload;
      }
      let message = `HTTP ${reply.statusCode}`;
      if (typeof payload === 'string') {
        try {
          const parsed = JSON.parse(payload) as { error?: string; message?: string };
          if (parsed.error || parsed.message) {
            message = parsed.error || parsed.message || message;
          }
        } catch {
          if (payload.trim()) message = payload.trim().slice(0, 220);
        }
      }
      const instanceMatch = req.url.match(/^\/api\/instances\/([^/?]+)/);
      ctx.diagnostics.record({
        level: reply.statusCode >= 500 ? 'error' : 'warn',
        source: 'api',
        statusCode: reply.statusCode,
        method: req.method,
        path: req.url,
        instanceId: instanceMatch?.[1] ?? null,
        message,
      });
    }
    return payload;
  });
}
