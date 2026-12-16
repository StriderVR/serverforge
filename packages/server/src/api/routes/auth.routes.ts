import type { FastifyInstance } from 'fastify';
import type { ApiContext } from '../context.js';
import { AUTH_COOKIE } from '../middleware/auth.js';
import { normalizeRemoteIp } from '../../security/http-security.js';

export function registerAuthRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // --- Health & Auth ---

  app.get('/api/health', async () => ({
    status: 'ok',
    version: ctx.config.appVersion,
    runtimeMode: ctx.config.runtimeMode,
    needsSetup: ctx.auth.needsInitialSetup(),
  }));

  app.get('/api/auth/me', async (req) => {
    const needsSetup = ctx.auth.needsInitialSetup();
    const token = ctx.extractToken(req);
    const user = token ? ctx.auth.verifyToken(token) : null;
    return {
      needsSetup,
      authenticated: Boolean(user),
      user: user ? { id: user.sub, username: user.username, role: user.role } : null,
    };
  });

  const sendSecurityDiscordAlert = (title: string, description: string, color = 0xf59e0b) => {
    const settings = ctx.db.getSettings(ctx.config.publicHost);
    if (!settings.discordSecurityAlertsEnabled && !settings.discordAdminFeedSecurityMaintenance) return;
    void ctx.discord.sendAdminNotice('security_maintenance', { title, description, color }).catch(() => {});
  };

  app.post('/api/auth/setup', async (req, reply) => {
    const body = req.body as { username?: string; password?: string } | undefined;
    if (!body?.username || !body?.password) {
      return reply.status(400).send({ error: 'Username and password are required.' });
    }
    try {
      const ip = normalizeRemoteIp(req.ip);
      const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
      const { user, token } = ctx.auth.setupInitialAdmin(body.username, body.password, { ip, userAgent });
      ctx.db.addAuditLog({
        actor: user.username,
        source: 'web',
        action: 'auth:setup',
        details: `Initial admin account created from ${ip}`,
      });
      reply.setCookie(AUTH_COOKIE, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: ctx.httpsActive || req.protocol === 'https',
        path: '/',
        maxAge: 60 * 60 * 24 * 7,
      });
      return {
        user: { id: user.id, username: user.username, role: user.role },
        token,
      };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Setup failed' });
    }
  });

  app.post('/api/auth/login', async (req, reply) => {
    const body = req.body as { username?: string; password?: string; totpCode?: string } | undefined;
    if (!body?.username || !body?.password) {
      return reply.status(400).send({ error: 'Username and password are required.' });
    }
    const ip = normalizeRemoteIp(req.ip);
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
    const res = ctx.auth.authenticate(body.username, body.password, {
      ip,
      userAgent,
      totpCode: body.totpCode,
    });

    if (!res.ok) {
      if (res.reason === 'totp_required') {
        return {
          requiresTotp: true,
        };
      }
      if (res.reason === 'rate_limited') {
        reply.header('Retry-After', String(res.retryAfterSeconds));
        return reply.status(429).send({
          error: `Too many failed login attempts. Try again in ${res.retryAfterSeconds} seconds.`,
          retryAfterSeconds: res.retryAfterSeconds,
        });
      }

      ctx.db.addAuditLog({
        actor: body.username.trim() || 'unknown',
        source: 'web',
        action: res.reason === 'invalid_totp' ? 'auth:totp_failed' : 'auth:login_failed',
        details: `Failed login from ${ip} (attempts=${res.failures})`,
      });

      if (res.newlyLocked) {
        ctx.db.addAuditLog({
          actor: body.username.trim() || 'unknown',
          source: 'system',
          action: 'auth:rate_limited',
          details: `IP ${ip} locked out for ${res.retryAfterSeconds}s after ${res.failures} failed attempts`,
        });
        sendSecurityDiscordAlert(
          'Security Alert: Repeated Failed Logins',
          `Detected **${res.failures} failed login attempts** for user \`${body.username.trim()}\` from IP \`${ip}\`. Login is temporarily locked for **${res.retryAfterSeconds}s**.`,
          0xef4444
        );
      }

      if (res.locked) {
        reply.header('Retry-After', String(res.retryAfterSeconds));
        return reply.status(429).send({
          error: `Too many failed login attempts. Try again in ${res.retryAfterSeconds} seconds.`,
          retryAfterSeconds: res.retryAfterSeconds,
        });
      }

      return reply.status(401).send({
        error:
          res.reason === 'invalid_totp'
            ? 'Invalid 2FA verification code or recovery code.'
            : 'Invalid username or password.',
      });
    }

    ctx.db.addAuditLog({
      actor: res.user.username,
      source: 'web',
      action: 'auth:login',
      details: `Signed in from ${ip}${res.usedRecoveryCode ? ' (used recovery code)' : ''}`,
    });

    if (res.isNewIp) {
      sendSecurityDiscordAlert(
        'Security Notice: Dashboard Sign-In From New IP',
        `Admin \`${res.user.username}\` signed into ServerForge from a new IP address \`${ip}\`.\nIf this wasn't you, open **Settings → Security** and click **Sign Out All Devices**.`,
        0xf59e0b
      );
    }

    reply.setCookie(AUTH_COOKIE, res.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: ctx.httpsActive || req.protocol === 'https',
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
    });
    return {
      user: { id: res.user.id, username: res.user.username, role: res.user.role },
      token: res.token,
      usedRecoveryCode: res.usedRecoveryCode,
      recoveryCodesRemaining: res.recoveryCodesRemaining,
    };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = ctx.extractToken(req);
    const payload = token ? ctx.auth.verifyToken(token) : null;
    if (payload?.jti) {
      ctx.auth.logout(payload.jti);
      ctx.db.addAuditLog({
        actor: payload.username,
        source: 'web',
        action: 'auth:logout',
        details: `Session ${payload.jti.slice(0, 8)} signed out`,
      });
    }
    reply.clearCookie(AUTH_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/sessions', { preHandler: ctx.requireAuth }, async (req) => {
    return ctx.auth.listSessions(req.authUser!.sub, req.authUser!.jti);
  });

  app.delete('/api/auth/sessions/:sessionId', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    const revoked = ctx.auth.revokeSession(req.authUser!.sub, sessionId);
    if (!revoked) {
      return reply.status(404).send({ error: 'Session not found.' });
    }
    ctx.db.addAuditLog({
      actor: req.authUser!.username,
      source: 'web',
      action: 'auth:session_revoked',
      details: `Revoked session ${sessionId.slice(0, 8)}`,
    });
    if (sessionId === req.authUser!.jti) {
      reply.clearCookie(AUTH_COOKIE, { path: '/' });
    }
    return { ok: true };
  });

  app.post('/api/auth/sessions/revoke-all', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = (req.body as { keepCurrent?: boolean } | undefined) ?? {};
    const keepCurrent = Boolean(body.keepCurrent);
    const revokedCount = ctx.auth.revokeAllSessions(
      req.authUser!.sub,
      keepCurrent ? req.authUser!.jti : undefined
    );
    ctx.db.addAuditLog({
      actor: req.authUser!.username,
      source: 'web',
      action: 'auth:sessions_revoked_all',
      details: `Revoked ${revokedCount} session(s) (keepCurrent=${keepCurrent})`,
    });
    if (!keepCurrent) {
      reply.clearCookie(AUTH_COOKIE, { path: '/' });
    }
    return { ok: true, revokedCount };
  });

  app.post('/api/auth/change-password', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { currentPassword?: string; newPassword?: string } | undefined;
    if (!body?.currentPassword || !body?.newPassword) {
      return reply.status(400).send({ error: 'Current password and new password are required.' });
    }
    try {
      const { revokedOtherSessions } = ctx.auth.changePassword(
        req.authUser!.sub,
        body.currentPassword,
        body.newPassword,
        req.authUser!.jti
      );
      ctx.db.addAuditLog({
        actor: req.authUser!.username,
        source: 'web',
        action: 'auth:password_changed',
        details: `Admin password rotated; revoked ${revokedOtherSessions} other session(s)`,
      });
      sendSecurityDiscordAlert(
        'Security Notice: Admin Password Changed',
        `Admin \`${req.authUser!.username}\` changed the ServerForge dashboard password and revoked **${revokedOtherSessions}** other session(s).`,
        0x3b82f6
      );
      return { ok: true, revokedOtherSessions };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Password change failed' });
    }
  });

  app.get('/api/auth/totp/status', { preHandler: ctx.requireAuth }, async (req) => {
    return ctx.auth.getTotpStatus(req.authUser!.sub);
  });

  app.post('/api/auth/totp/enroll', { preHandler: ctx.requireAuth }, async (req, reply) => {
    try {
      return ctx.auth.beginTotpEnrollment(req.authUser!.sub);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : '2FA enrollment failed' });
    }
  });

  app.post('/api/auth/totp/enable', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { code?: string } | undefined;
    if (!body?.code) {
      return reply.status(400).send({ error: 'A 6-digit authenticator code is required.' });
    }
    try {
      const status = ctx.auth.confirmTotpEnrollment(req.authUser!.sub, body.code);
      ctx.db.addAuditLog({
        actor: req.authUser!.username,
        source: 'web',
        action: 'auth:totp_enabled',
        details: 'Two-factor authentication (TOTP) enabled',
      });
      return status;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : '2FA verification failed' });
    }
  });

  app.post('/api/auth/totp/disable', { preHandler: ctx.requireAuth }, async (req, reply) => {
    const body = req.body as { currentPassword?: string } | undefined;
    if (!body?.currentPassword) {
      return reply.status(400).send({ error: 'Current password is required to disable 2FA.' });
    }
    try {
      ctx.auth.disableTotp(req.authUser!.sub, body.currentPassword);
      ctx.db.addAuditLog({
        actor: req.authUser!.username,
        source: 'web',
        action: 'auth:totp_disabled',
        details: 'Two-factor authentication (TOTP) disabled',
      });
      return { enabled: false, recoveryCodesRemaining: 0 };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to disable 2FA' });
    }
  });
}
