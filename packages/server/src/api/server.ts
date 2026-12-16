import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  CreateInstanceInputSchema,
  ImportServerInputSchema,
  IncreaseRamInputSchema,
  StartInstanceInputSchema,
  UpdateInstanceConfigInputSchema,
  UpdateInstanceCpuInputSchema,
  type WsServerEvent,
} from '@serverforge/shared';
import { AuthService } from '../auth/auth-service.js';
import { CatalogService } from '../catalog/catalog-service.js';
import { SteamMetadataService } from '../services/steam-metadata-service.js';
import { loadConfig, type AppConfig } from '../config.js';
import { AppDatabase } from '../db/database.js';
import { DiscordBotService } from '../discord/bot.js';
import { EMBEDDED_WEB_ASSETS } from '../embedded-assets.js';
import { QueryService } from '../query/query-service.js';
import { RuntimeManager } from '../runtimes/runtime-manager.js';
import { ZomboidWorkshopService } from '../services/zomboid-workshop-service.js';
import { ArkSettingsService } from '../services/ark-settings-service.js';
import { BackupSchedulerService } from '../services/backup-scheduler.js';
import { ConnectivityService } from '../services/connectivity-service.js';
import { CurseForgeService, normalizeCurseForgeApiKey } from '../services/curseforge-service.js';
import {
  CustomModpackSecurityError,
  getStagedModpacksDir,
  resolveStagedModpackPath,
  STAGED_SOURCE_PREFIX,
} from '../services/custom-modpack-service.js';
import { DiagnosticsService } from '../services/diagnostics-service.js';
import { FactorioModsService } from '../services/factorio-mods-service.js';
import { FactorioSavesService } from '../services/factorio-saves-service.js';
import { FactorioSettingsService } from '../services/factorio-settings-service.js';
import {
  FileService,
  MAX_UPLOAD_FILE_BYTES,
} from '../services/file-service.js';
import { FirewallService } from '../services/firewall-service.js';
import { SmartImportService } from '../services/import-service.js';
import { LeaseReaper } from '../services/lease-reaper.js';
import { MaintenanceService } from '../services/maintenance-service.js';
import { MinecraftLoaderService } from '../services/minecraft-loader-service.js';
import { MinecraftPropertiesService } from '../services/minecraft-properties-service.js';
import { ModrinthService } from '../services/modrinth-service.js';
import { NetworkAddressService } from '../services/network-service.js';
import { GuardrailError, ServerOrchestrator } from '../services/orchestrator.js';
import { PalworldSavesService } from '../services/palworld-saves-service.js';
import { PalworldSettingsService } from '../services/palworld-settings-service.js';
import { SatisfactorySavesService } from '../services/satisfactory-saves-service.js';
import { SatisfactorySettingsService } from '../services/satisfactory-settings-service.js';
import { SleepGuardService } from '../services/sleep-guard-service.js';
import { WindowsToastService } from '../services/windows-toast-service.js';
import {
  detectProcessElevation,
  isPathInsideDir,
} from '../security/host-security.js';
import { normalizeRemoteIp } from '../security/http-security.js';
import { TlsService } from '../security/tls-service.js';
import { SecretVault } from '../services/secret-vault.js';
import { TelemetryService } from '../services/telemetry-service.js';
import { UpdateCountdownService } from '../services/update-countdown.js';
import { UpdaterService } from '../services/updater-service.js';
import { UpnpService } from '../services/upnp-service.js';
import type { ApiContext, CreateAppOptions, ServerForgeApp } from './context.js';
import { AUTH_COOKIE, createAuthMiddleware } from './middleware/auth.js';
import {
  formatZodIssues,
  registerErrorHandlerMiddleware,
} from './middleware/error-handler.js';
import { registerSecurityMiddleware } from './middleware/security.js';
import { registerBackupsRoutes } from './routes/backups.routes.js';
import { registerCatalogRoutes } from './routes/catalog.routes.js';
import { registerDiscordRoutes } from './routes/discord.routes.js';
import { registerFilesRoutes } from './routes/files.routes.js';
import { registerModsRoutes } from './routes/mods.routes.js';
import { registerNetworkRoutes } from './routes/network.routes.js';
import { registerSystemRoutes } from './routes/system.routes.js';
import { registerArkRoutes } from './routes/games/ark.routes.js';
import { registerFactorioRoutes } from './routes/games/factorio.routes.js';
import { registerMinecraftRoutes } from './routes/games/minecraft.routes.js';
import { registerPalworldRoutes } from './routes/games/palworld.routes.js';
import { registerSatisfactoryRoutes } from './routes/games/satisfactory.routes.js';
import { registerZomboidRoutes } from './routes/games/zomboid.routes.js';
import { createLiveStream } from './ws/live-stream.js';

export type { CreateAppOptions, ServerForgeApp } from './context.js';

export async function createServerForgeApp(overrides: CreateAppOptions = {}): Promise<ServerForgeApp> {
  const {
    fetchImpl,
    osRebootExecutor,
    detectDuckDnsDomainsImpl,
    detectLanIpImpl,
    firewallExecImpl,
    platformOverride,
    probePollDelayMs,
    ssdpDiscoverImpl,
    natPmpRequestImpl,
    dpapiProtectImpl,
    dpapiUnprotectImpl,
    elevatedAdminOverride,
    updaterInstallModeOverride,
    factorioProbeOptions,
    factorioSpawnCreateMap,
    sleepGuardSpawnWorker,
    windowsToastExecImpl,
    palworldLocalAppDataOverride,
    zomboidSteamCmdRunner,
    dockerSetupOptions,
    ...configOverrides
  } = overrides;
  const config = loadConfig(configOverrides);
  const isElevatedAdmin = detectProcessElevation({
    platform: platformOverride,
    disableOsExec: config.runtimeMode === 'mock',
    elevatedOverride: elevatedAdminOverride,
  });
  const secretVault = new SecretVault({
    dataDir: config.dataDir,
    platform: platformOverride,
    disableOsExec: config.runtimeMode === 'mock' && !dpapiProtectImpl && !dpapiUnprotectImpl,
    dpapiProtectImpl,
    dpapiUnprotectImpl,
  });
  const db = new AppDatabase(config.dbPath, secretVault);
  const auth = new AuthService(db, config.jwtSecret);
  const catalog = new CatalogService(config.catalogDir, config.customCatalogDir);
  const steamMetadata = new SteamMetadataService({
    dataDir: config.dataDir,
    fetchImpl,
  });
  const shouldFetchSteamMetadata = config.runtimeMode !== 'mock' || Boolean(fetchImpl);
  if (shouldFetchSteamMetadata) {
    steamMetadata.refreshTemplatesInBackground(catalog.listTemplates());
  }
  const queryService = new QueryService();

  const getEffectiveCurseForgeKey = () => {
    const settings = db.getSettings(config.publicHost);
    return normalizeCurseForgeApiKey(settings.curseforgeApiKey || config.curseforgeApiKey || '');
  };

  const curseforge = new CurseForgeService(fetchImpl);
  const modrinth = new ModrinthService(fetchImpl, config.appVersion);
  const fileService = new FileService();
  const minecraftProps = new MinecraftPropertiesService();
  const factorioSettings = new FactorioSettingsService();
  const factorioSaves = new FactorioSavesService();
  const factorioMods = new FactorioModsService(fetchImpl);
  const satisfactorySettings = new SatisfactorySettingsService(platformOverride);
  const satisfactorySaves = new SatisfactorySavesService();
  const palworldSettings = new PalworldSettingsService(platformOverride);
  const palworldSaves = new PalworldSavesService(platformOverride);
  const arkSettings = new ArkSettingsService(platformOverride);
  const runtimeManager = new RuntimeManager(
    config.runtimeMode,
    config.toolsDir,
    queryService,
    () => ({
      CF_API_KEY: getEffectiveCurseForgeKey(),
    }),
    curseforge,
    fetchImpl,
    modrinth,
    config.dataDir,
    dockerSetupOptions
  );

  let discordStatusFn = () => ({ connected: false, botTag: null as string | null });
  const telemetry = new TelemetryService(db, runtimeManager, () => discordStatusFn(), config.publicHost);
  const network = new NetworkAddressService(config, db, {
    fetchImpl,
    detectDuckDnsDomainsImpl,
    detectLanIpImpl,
  });
  const firewall = new FirewallService({
    platform: platformOverride,
    tmpDir: path.join(config.dataDir, 'tmp'),
    execImpl: firewallExecImpl,
    disableOsExec: config.runtimeMode === 'mock' && !firewallExecImpl,
  });
  const upnp = new UpnpService(config, db, catalog, network, {
    fetchImpl,
    ssdpDiscoverImpl,
    natPmpRequestImpl,
    disableNetworkDiscovery: config.runtimeMode === 'mock' && !ssdpDiscoverImpl && !natPmpRequestImpl,
  });
  const connectivity = new ConnectivityService(config, db, catalog, network, firewall, {
    platform: platformOverride,
    fetchImpl,
    execImpl: firewallExecImpl,
    probePollDelayMs,
    upnp,
    queryService,
    wslConfigPath: dockerSetupOptions?.wslConfigPath,
  });
  const diagnostics = new DiagnosticsService(config, db, telemetry);
  const vaultStatus = secretVault.getStatus();
  if (vaultStatus.undecryptableFields.length > 0) {
    diagnostics.record({
      level: 'warn',
      source: 'system',
      message: `Secret Vault could not decrypt ${vaultStatus.undecryptableFields.length} stored secret(s) (${vaultStatus.undecryptableFields.join(', ')}). Re-enter them in Settings if this database was moved from another PC.`,
    });
  }
  const minecraftLoader = new MinecraftLoaderService(fetchImpl, config.appVersion);
  const orchestrator = new ServerOrchestrator(
    config,
    db,
    catalog,
    runtimeManager,
    telemetry,
    network,
    diagnostics,
    undefined,
    curseforge,
    modrinth,
    minecraftLoader
  );
  orchestrator.attachFirewallService(firewall);
  orchestrator.attachUpnpService(upnp);
  diagnostics.attachOrchestrator(orchestrator);
  diagnostics.attachConnectivity(connectivity);
  const backupScheduler = new BackupSchedulerService(db, orchestrator);
  const leaseReaper = new LeaseReaper(config, db, catalog, orchestrator);
  const discord = new DiscordBotService(config, db, catalog, orchestrator, fetchImpl, curseforge);
  const smartImport = new SmartImportService();
  const zomboidWorkshop = new ZomboidWorkshopService({
    fetchImpl,
    runSteamCmdImpl: zomboidSteamCmdRunner,
  });
  const sleepGuard = new SleepGuardService({
    platform: platformOverride,
    disableOsExec: config.runtimeMode === 'mock' && !sleepGuardSpawnWorker,
    spawnWorker: sleepGuardSpawnWorker,
  });
  const windowsToast = new WindowsToastService({
    platform: platformOverride,
    disableOsExec: config.runtimeMode === 'mock' && !windowsToastExecImpl,
    execImpl: windowsToastExecImpl,
  });
  const updater = new UpdaterService(config, db, orchestrator, fetchImpl, updaterInstallModeOverride);
  const maintenance = new MaintenanceService(config, db, orchestrator, updater, osRebootExecutor);
  const updateCountdowns = new UpdateCountdownService(config, db, orchestrator);
  if (config.runtimeMode === 'mock') {
    updateCountdowns.setPreStopDelayMsForTesting(0);
  }
  updateCountdowns.start();
  discordStatusFn = () => discord.getStatus();

  const tls = new TlsService(config.dataDir);
  const startupSettings = db.getSettings(config.publicHost);
  const startupTls = tls.resolveStartupTls(startupSettings, network.getStatusSync().lanIp);
  const httpsActive = Boolean(startupTls.httpsOptions);
  if (startupTls.status.fallbackReason) {
    diagnostics.record({
      level: 'warn',
      source: 'system',
      message: startupTls.status.fallbackReason,
    });
  }

  const app: FastifyInstance = startupTls.httpsOptions
    ? (Fastify({
        logger: false,
        bodyLimit: MAX_UPLOAD_FILE_BYTES,
        https: startupTls.httpsOptions,
      }) as unknown as FastifyInstance)
    : Fastify({ logger: false, bodyLimit: MAX_UPLOAD_FILE_BYTES });

  // Gracefully allow empty bodies even if a client sends Content-Type: application/json (e.g., DELETE requests)
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const raw = typeof body === 'string' ? body.trim() : '';
    if (!raw) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(err instanceof Error ? err : new Error('Invalid JSON payload'), undefined);
    }
  });

  // Binary file upload parser for in-browser drag-and-drop mod/config uploads (#12)
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_FILE_BYTES },
    (_req, body, done) => {
      done(null, body);
    }
  );

  const isDevEnv = process.env.NODE_ENV === 'development';

  const { extractToken, requireAuth } = createAuthMiddleware(auth);

  const withJoinInfo = <T extends import('@serverforge/shared').ServerInstance>(inst: T) => ({
    ...inst,
    config: secretVault.sanitizeInstanceConfigForApi(inst.config),
    ...orchestrator.getJoinAddressInfo(inst),
  });

  let broadcastImpl: (event: WsServerEvent) => void = () => {};
  let closeImpl: () => Promise<void> = async () => {};

  const ctx: ApiContext = {
    config,
    isElevatedAdmin,
    isDevEnv,
    httpsActive,
    shouldFetchSteamMetadata,
    fetchImpl,
    platformOverride,
    factorioProbeOptions,
    factorioSpawnCreateMap,
    palworldLocalAppDataOverride,
    dockerSetupOptions,
    db,
    secretVault,
    tls,
    auth,
    catalog,
    steamMetadata,
    runtimeManager,
    telemetry,
    network,
    firewall,
    upnp,
    connectivity,
    diagnostics,
    orchestrator,
    backupScheduler,
    leaseReaper,
    discord,
    curseforge,
    modrinth,
    fileService,
    minecraftProps,
    minecraftLoader,
    factorioSettings,
    factorioSaves,
    factorioMods,
    satisfactorySettings,
    satisfactorySaves,
    palworldSettings,
    palworldSaves,
    arkSettings,
    zomboidWorkshop,
    smartImport,
    updater,
    maintenance,
    updateCountdowns,
    sleepGuard,
    windowsToast,
    extractToken,
    requireAuth,
    getEffectiveCurseForgeKey,
    withJoinInfo,
    broadcast: (event) => broadcastImpl(event),
    close: () => closeImpl(),
  };

  registerErrorHandlerMiddleware(app, ctx);

  await registerSecurityMiddleware(app, ctx);
  await app.register(cookie);
  await app.register(websocket);

  // --- Health & Auth ---

  app.get('/api/health', async () => ({
    status: 'ok',
    version: config.appVersion,
    runtimeMode: config.runtimeMode,
    needsSetup: auth.needsInitialSetup(),
  }));

  app.get('/api/auth/me', async (req) => {
    const needsSetup = auth.needsInitialSetup();
    const token = extractToken(req);
    const user = token ? auth.verifyToken(token) : null;
    return {
      needsSetup,
      authenticated: Boolean(user),
      user: user ? { id: user.sub, username: user.username, role: user.role } : null,
    };
  });

  const sendSecurityDiscordAlert = (title: string, description: string, color = 0xf59e0b) => {
    const settings = db.getSettings(config.publicHost);
    if (!settings.discordSecurityAlertsEnabled && !settings.discordAdminFeedSecurityMaintenance) return;
    void discord.sendAdminNotice('security_maintenance', { title, description, color }).catch(() => {});
  };

  app.post('/api/auth/setup', async (req, reply) => {
    const body = req.body as { username?: string; password?: string } | undefined;
    if (!body?.username || !body?.password) {
      return reply.status(400).send({ error: 'Username and password are required.' });
    }
    try {
      const ip = normalizeRemoteIp(req.ip);
      const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
      const { user, token } = auth.setupInitialAdmin(body.username, body.password, { ip, userAgent });
      db.addAuditLog({
        actor: user.username,
        source: 'web',
        action: 'auth:setup',
        details: `Initial admin account created from ${ip}`,
      });
      reply.setCookie(AUTH_COOKIE, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: httpsActive || req.protocol === 'https',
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
    const res = auth.authenticate(body.username, body.password, {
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

      db.addAuditLog({
        actor: body.username.trim() || 'unknown',
        source: 'web',
        action: res.reason === 'invalid_totp' ? 'auth:totp_failed' : 'auth:login_failed',
        details: `Failed login from ${ip} (attempts=${res.failures})`,
      });

      if (res.newlyLocked) {
        db.addAuditLog({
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

    db.addAuditLog({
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
      secure: httpsActive || req.protocol === 'https',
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
    const token = extractToken(req);
    const payload = token ? auth.verifyToken(token) : null;
    if (payload?.jti) {
      auth.logout(payload.jti);
      db.addAuditLog({
        actor: payload.username,
        source: 'web',
        action: 'auth:logout',
        details: `Session ${payload.jti.slice(0, 8)} signed out`,
      });
    }
    reply.clearCookie(AUTH_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/sessions', { preHandler: requireAuth }, async (req) => {
    return auth.listSessions(req.authUser!.sub, req.authUser!.jti);
  });

  app.delete('/api/auth/sessions/:sessionId', { preHandler: requireAuth }, async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    const revoked = auth.revokeSession(req.authUser!.sub, sessionId);
    if (!revoked) {
      return reply.status(404).send({ error: 'Session not found.' });
    }
    db.addAuditLog({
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

  app.post('/api/auth/sessions/revoke-all', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body as { keepCurrent?: boolean } | undefined) ?? {};
    const keepCurrent = Boolean(body.keepCurrent);
    const revokedCount = auth.revokeAllSessions(
      req.authUser!.sub,
      keepCurrent ? req.authUser!.jti : undefined
    );
    db.addAuditLog({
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

  app.post('/api/auth/change-password', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { currentPassword?: string; newPassword?: string } | undefined;
    if (!body?.currentPassword || !body?.newPassword) {
      return reply.status(400).send({ error: 'Current password and new password are required.' });
    }
    try {
      const { revokedOtherSessions } = auth.changePassword(
        req.authUser!.sub,
        body.currentPassword,
        body.newPassword,
        req.authUser!.jti
      );
      db.addAuditLog({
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

  app.get('/api/auth/totp/status', { preHandler: requireAuth }, async (req) => {
    return auth.getTotpStatus(req.authUser!.sub);
  });

  app.post('/api/auth/totp/enroll', { preHandler: requireAuth }, async (req, reply) => {
    try {
      return auth.beginTotpEnrollment(req.authUser!.sub);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : '2FA enrollment failed' });
    }
  });

  app.post('/api/auth/totp/enable', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { code?: string } | undefined;
    if (!body?.code) {
      return reply.status(400).send({ error: 'A 6-digit authenticator code is required.' });
    }
    try {
      const status = auth.confirmTotpEnrollment(req.authUser!.sub, body.code);
      db.addAuditLog({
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

  app.post('/api/auth/totp/disable', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { currentPassword?: string } | undefined;
    if (!body?.currentPassword) {
      return reply.status(400).send({ error: 'Current password is required to disable 2FA.' });
    }
    try {
      auth.disableTotp(req.authUser!.sub, body.currentPassword);
      db.addAuditLog({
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

  // --- Protected API Routes ---

  registerSystemRoutes(app, ctx);

  registerDiscordRoutes(app, ctx);
  registerNetworkRoutes(app, ctx);
  registerCatalogRoutes(app, ctx);

  // --- Server Instances ---

  app.get('/api/instances', { preHandler: requireAuth }, async () => {
    return orchestrator.listInstances().map((inst) => withJoinInfo(inst));
  });

  app.get('/api/instances/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    return {
      ...withJoinInfo(inst),
      logs: orchestrator.logs.getLines(inst.id),
      backups: db.listBackups(inst.id),
    };
  });

  app.get('/api/instances/:id/ram-advisor', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await orchestrator.getRamRecommendation(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to compute RAM recommendation';
      return reply.status(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.post('/api/instances/:id/increase-ram', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = IncreaseRamInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid RAM limit', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const actor = req.authUser?.username || 'admin';
      const result = await orchestrator.increaseInstanceRam(
        id,
        parsed.data.memoryLimitMb,
        parsed.data.restartIfRunning,
        actor
      );
      return {
        ok: true,
        restarted: result.restarted,
        instance: withJoinInfo(result.instance),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update RAM limit';
      const status = err instanceof GuardrailError ? 409 : msg.includes('not found') ? 404 : 400;
      return reply.status(status).send({ error: msg });
    }
  });

  app.patch('/api/instances/:id/cpu', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = UpdateInstanceCpuInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid CPU configuration', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const actor = req.authUser?.username || 'admin';
      const result = await orchestrator.updateInstanceCpuResources(id, parsed.data, actor);
      return {
        ok: true,
        appliedLive: result.appliedLive,
        warning: result.warning,
        instance: withJoinInfo(result.instance),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update CPU limits';
      const status = err instanceof GuardrailError ? 409 : msg.includes('not found') ? 404 : 400;
      return reply.status(status).send({ error: msg });
    }
  });

  app.post('/api/instances', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = CreateInstanceInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid instance configuration', parsed.error.issues), issues: parsed.error.issues });
    }

    try {
      const rawCustomSource =
        parsed.data.gameId === 'minecraft-custom'
          ? String(parsed.data.config?.CUSTOM_PACK_SOURCE ?? '').trim()
          : '';
      if (rawCustomSource.toLowerCase().startsWith(STAGED_SOURCE_PREFIX)) {
        const stagingRoot = getStagedModpacksDir(config.dataDir);
        const stagedPath = resolveStagedModpackPath(rawCustomSource, stagingRoot);
        if (!stagedPath || !fs.existsSync(stagedPath)) {
          return reply.status(400).send({
            error: 'Uploaded custom modpack ZIP was not found or expired. Please upload the .zip file again before deploying.',
          });
        }
      }

      const actor = req.authUser?.username || 'admin';
      let inst = orchestrator.createInstance(parsed.data, actor, 'web');
      try {
        await orchestrator.materializeStagedCustomModpack(inst.id, actor);
      } catch (materializeErr) {
        // Roll back instance creation if staged modpack extraction fails so no orphan instance remains
        try {
          await orchestrator.deleteInstance(inst.id, actor);
        } catch {
          // ignore cleanup failure
        }
        throw materializeErr;
      }

      if (parsed.data.startImmediately) {
        inst = await orchestrator.startInstance(inst.id, {
          temporary: false,
          requestedBy: actor,
          source: 'web',
        });
      }
      return reply.status(201).send(withJoinInfo(inst));
    } catch (err) {
      const status =
        err instanceof GuardrailError
          ? 409
          : err instanceof CustomModpackSecurityError
            ? 403
            : 400;
      return reply.status(status).send({ error: err instanceof Error ? err.message : 'Failed to create instance' });
    }
  });

  app.patch('/api/instances/:id/config', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = UpdateInstanceConfigInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid config update', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const existing = orchestrator.getInstance(id);
      const updatePayload =
        existing && parsed.data.config
          ? {
              ...parsed.data,
              config: secretVault.mergeIncomingInstanceConfig(existing.config, parsed.data.config),
            }
          : parsed.data;
      const updated = orchestrator.updateInstanceConfig(id, updatePayload, req.authUser?.username || 'admin');
      return withJoinInfo(updated);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Update failed' });
    }
  });

  app.post('/api/instances/:id/start', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = StartInstanceInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid start options', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const started = await orchestrator.startInstance(id, {
        ...parsed.data,
        requestedBy: parsed.data.requestedBy || req.authUser?.username || 'admin',
        source: 'web',
      });
      return withJoinInfo(started);
    } catch (err) {
      const status = err instanceof GuardrailError ? 409 : 400;
      return reply.status(status).send({ error: err instanceof Error ? err.message : 'Failed to start server' });
    }
  });

  app.post('/api/instances/:id/stop', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const stopped = await orchestrator.stopInstance(id, req.authUser?.username || 'admin', 'web');
      return withJoinInfo(stopped);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to stop server' });
    }
  });

  app.post('/api/instances/:id/restart', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const restarted = await orchestrator.restartInstance(id, req.authUser?.username || 'admin');
      return withJoinInfo(restarted);
    } catch (err) {
      const status = err instanceof GuardrailError ? 409 : 400;
      return reply.status(status).send({ error: err instanceof Error ? err.message : 'Failed to restart server' });
    }
  });

  app.post('/api/instances/:id/unflag', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const unflagged = orchestrator.unflagInstance(id, req.authUser?.username || 'admin', 'web');
      return withJoinInfo(unflagged);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to unflag server' });
    }
  });

  app.get('/api/instances/:id/cleanup', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return orchestrator.scanCrashGarbage(id);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to scan temp files' });
    }
  });

  app.post('/api/instances/:id/cleanup', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return orchestrator.cleanCrashGarbage(id, req.authUser?.username || 'admin');
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to clean temp files' });
    }
  });

  app.post('/api/instances/:id/command', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { command?: string } | undefined;
    if (!body?.command?.trim()) {
      return reply.status(400).send({ error: 'Command cannot be empty.' });
    }
    try {
      const response = await orchestrator.sendCommand(id, body.command.trim(), req.authUser?.username || 'admin');
      return { ok: true, response };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Command failed' });
    }
  });

  app.post('/api/instances/:id/lease/extend', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { minutes?: number } | undefined;
    const minutes = Math.min(Math.max(Number(body?.minutes) || 60, 15), 480);
    try {
      return orchestrator.extendLease(id, minutes, req.authUser?.username || 'admin', 'web');
    } catch (err) {
      const status = err instanceof GuardrailError ? 409 : 400;
      return reply.status(status).send({ error: err instanceof Error ? err.message : 'Failed to extend lease' });
    }
  });

  app.post('/api/instances/:id/lease/promote', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return orchestrator.promoteToPermanent(id, req.authUser?.username || 'admin');
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to promote lease' });
    }
  });

  registerBackupsRoutes(app, ctx);

  registerFilesRoutes(app, ctx);

  registerMinecraftRoutes(app, ctx);
  registerFactorioRoutes(app, ctx);
  registerSatisfactoryRoutes(app, ctx);
  registerPalworldRoutes(app, ctx);
  registerArkRoutes(app, ctx);
  registerZomboidRoutes(app, ctx);
  await registerModsRoutes(app, ctx);

  // --- One-Click Game Server & Modpack Updater Routes (Issue #13) ---

  app.get('/api/instances/:id/update-check', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await orchestrator.checkInstanceUpdate(id);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Update check failed' });
    }
  });

  app.post('/api/instances/:id/update', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as {
      createBackup?: boolean;
      targetVersionId?: string;
      restartIfRunning?: boolean;
      warnPlayers?: boolean;
    };
    const actor = req.authUser?.username || 'admin';
    try {
      const inst = orchestrator.getInstance(id);
      if (
        body.warnPlayers === true &&
        inst &&
        (inst.status === 'running' || inst.status === 'starting')
      ) {
        const countdown = await updateCountdowns.scheduleCountdown({
          kind: 'instance_update',
          instanceId: inst.id,
          instanceName: inst.name,
          targetVersion: body.targetVersionId?.trim() || null,
          actor,
          resumeRunningServers: body.restartIfRunning !== false,
          onExecute: async () => {
            await orchestrator.updateInstance(
              id,
              {
                createBackup: body.createBackup,
                targetVersionId: body.targetVersionId,
                restartIfRunning: body.restartIfRunning,
              },
              actor
            );
          },
        });
        return reply.status(202).send({
          ok: true,
          scheduled: true,
          countdown,
          summary: `Player warning countdown started for ${inst.name} (${countdown.warningMinutes[0]}m; warnings at ${countdown.warningMinutes.join(', ')}m).`,
        });
      }
      return await orchestrator.updateInstance(id, body, actor);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Update failed' });
    }
  });

  app.delete('/api/instances/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      await orchestrator.deleteInstance(id, req.authUser?.username || 'admin');
      return { ok: true };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Delete failed' });
    }
  });

  // --- WebSocket Live Console & Telemetry Stream ---

  const liveStream = createLiveStream(ctx);
  broadcastImpl = liveStream.broadcast;

  // --- Smart Server Import Routes ---

  const assertHostFsAllowed = (
    targetPath: string | undefined,
    actor: string,
    endpoint: string
  ): string | null => {
    const settings = db.getSettings(config.publicHost);
    if (!settings.lockHostFsBrowsing) return null;
    if (!targetPath?.trim() || !isPathInsideDir(config.dataDir, targetPath)) {
      db.addAuditLog({
        actor,
        source: 'web',
        action: 'security:lockdown_blocked',
        details: `Blocked ${endpoint} for "${targetPath || '<root>'}" while Lock Host Filesystem Browsing is enabled`,
      });
      return 'Host filesystem browsing is locked by Security Lockdown. Unlock it in Settings -> Security & Audit to import folders outside ServerForge data.';
    }
    return null;
  };

  app.get('/api/import/discover', { preHandler: requireAuth }, async () => {
    return smartImport.discoverRunningServers();
  });

  app.get('/api/import/browse', { preHandler: requireAuth }, async (req, reply) => {
    const q = req.query as { dir?: string };
    const blockedMsg = assertHostFsAllowed(q.dir, req.authUser?.username || 'admin', '/api/import/browse');
    if (blockedMsg) {
      return reply.status(403).send({ error: blockedMsg });
    }
    try {
      return smartImport.browseDirectory(q.dir);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Unable to browse directory' });
    }
  });

  app.post('/api/import/pick-folder', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { initialDir?: string } | undefined;
    const settings = db.getSettings(config.publicHost);
    if (settings.lockHostFsBrowsing) {
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'security:lockdown_blocked',
        details: 'Blocked /api/import/pick-folder while Lock Host Filesystem Browsing is enabled',
      });
      return reply.status(403).send({
        error: 'Host filesystem browsing is locked by Security Lockdown. Unlock it in Settings -> Security & Audit first.',
      });
    }
    return smartImport.pickNativeFolder(body?.initialDir);
  });

  app.post('/api/import/inspect', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { folderPath?: string } | undefined;
    if (!body?.folderPath?.trim()) {
      return reply.status(400).send({ error: 'folderPath is required.' });
    }
    const blockedMsg = assertHostFsAllowed(
      body.folderPath,
      req.authUser?.username || 'admin',
      '/api/import/inspect'
    );
    if (blockedMsg) {
      return reply.status(403).send({ error: blockedMsg });
    }
    try {
      return smartImport.inspectDirectory(body.folderPath);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Inspection failed' });
    }
  });

  app.post('/api/import/execute', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = ImportServerInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid import configuration', issues: parsed.error.issues });
    }
    const blockedMsg = assertHostFsAllowed(
      parsed.data.folderPath,
      req.authUser?.username || 'admin',
      '/api/import/execute'
    );
    if (blockedMsg) {
      return reply.status(403).send({ error: blockedMsg });
    }
    try {
      const imported = orchestrator.importInstance(parsed.data, req.authUser?.username || 'admin');
      return reply.status(201).send(withJoinInfo(imported));
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Import failed' });
    }
  });

  liveStream.attachEventListeners();
  liveStream.registerRoute(app);

  // --- Serve Compiled React Web UI in Production / Standalone EXE ---

  const embeddedKeys = Object.keys(EMBEDDED_WEB_ASSETS);
  if (embeddedKeys.length > 0) {
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/ws')) {
        return reply.status(404).send({ error: 'Route not found' });
      }
      const cleanPath = req.url.split('?')[0].replace(/^\/+/, '');
      const hasExact = cleanPath.length > 0 && Object.prototype.hasOwnProperty.call(EMBEDDED_WEB_ASSETS, cleanPath);
      const assetKey = hasExact ? cleanPath : 'index.html';
      const asset = EMBEDDED_WEB_ASSETS[assetKey];
      if (!asset) {
        return reply.status(404).send({ error: 'Asset not found' });
      }
      reply.header('Content-Type', asset.mimeType);
      if (assetKey.startsWith('assets/')) {
        reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (assetKey === 'index.html' || assetKey === 'sw.js' || assetKey === 'manifest.webmanifest') {
        reply.header('Cache-Control', 'no-cache');
      }
      return reply.send(Buffer.from(asset.contentBase64, 'base64'));
    });
  } else if (fs.existsSync(path.join(config.webDistDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      cacheControl: false,
      setHeaders: (res, filePath) => {
        const normalized = filePath.replace(/\\/g, '/');
        const base = path.basename(normalized).toLowerCase();
        if (base === 'manifest.webmanifest') {
          res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
        } else if (base === 'sw.js' || base === 'index.html') {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (normalized.includes('/assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    });

    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/ws')) {
        return reply.status(404).send({ error: 'Route not found' });
      }
      reply.header('Cache-Control', 'no-cache');
      return reply.sendFile('index.html');
    });
  }

  const close = async () => {
    liveStream.stopMetricsTimer();
    network.stop();
    upnp.stop();
    await upnp.unmapAll().catch(() => {});
    backupScheduler.stop();
    leaseReaper.stop();
    maintenance.stop();
    updateCountdowns.stop();
    orchestrator.dispose();
    await discord.stop();
    liveStream.closeSockets();
    sleepGuard.close();
    await app.close();
    db.close();
  };
  closeImpl = close;

  maintenance.setShutdownHandler(close);

  return {
    app,
    config,
    db,
    secretVault,
    tls,
    httpsActive,
    auth,
    catalog,
    runtimeManager,
    telemetry,
    network,
    firewall,
    upnp,
    connectivity,
    diagnostics,
    orchestrator,
    backupScheduler,
    leaseReaper,
    discord,
    curseforge,
    modrinth,
    fileService,
    minecraftProps,
    smartImport,
    updater,
    maintenance,
    updateCountdowns,
    sleepGuard,
    windowsToast,
    close,
  };
}
