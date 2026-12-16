import type {} from '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthService } from '../../auth/auth-service.js';
import type {} from '../context.js';

export const AUTH_COOKIE = 'sf_token';

export function createAuthMiddleware(auth: AuthService) {
  const extractToken = (req: FastifyRequest): string | null => {
    const cookieToken = req.cookies?.[AUTH_COOKIE];
    if (cookieToken) return cookieToken;
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      return header.slice(7).trim();
    }
    return null;
  };

  const requireAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const token = extractToken(req);
    if (!token) {
      return reply.status(401).send({ error: 'Authentication required' });
    }
    const payload = auth.verifyToken(token);
    if (!payload) {
      return reply.status(401).send({ error: 'Invalid or expired session' });
    }
    req.authUser = payload;
  };

  return { extractToken, requireAuth };
}
