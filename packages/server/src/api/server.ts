import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  ArkModsUpdateInputSchema,
  ArkSettingsUpdateInputSchema,
  BackupPolicySchema,
  CreateInstanceInputSchema,
  FactorioCreateMapInputSchema,
  FactorioModInstallInputSchema,
  FactorioModToggleInputSchema,
  FactorioReadinessInputSchema,
  FactorioServerSettingsUpdateSchema,
  FirewallApplyInputSchema,
  ImportServerInputSchema,
  IncreaseRamInputSchema,
  PalworldAnnounceInputSchema,
  PalworldImportSaveInputSchema,
  PalworldModeratePlayerInputSchema,
  PalworldSettingsUpdateInputSchema,
  PalworldShutdownInputSchema,
  RegenerateMinecraftWorldInputSchema,
  SatisfactoryBranchSwitchInputSchema,
  SatisfactoryCreateSaveInputSchema,
  SatisfactoryLoadSaveInputSchema,
  SatisfactoryPairInputSchema,
  SatisfactorySettingsUpdateInputSchema,
  SECRET_MASK_SENTINEL,
  StartInstanceInputSchema,
  SystemSettingsSchema,
  UpdateInstanceConfigInputSchema,
  UpdateInstanceCpuInputSchema,
  UpnpModeSchema,
  ZomboidFetchMissingRequestSchema,
  ZomboidResolveWorkshopRequestSchema,
  ZomboidUpdateModsRequestSchema,
  type ArkModEntry,
  type ArkModsResponse,
  type DiagnosticLevel,
  type DockerSetupActionResult,
  type PalworldLiveStatusResponse,
  type SatisfactoryApiStatusResponse,
  type WsServerEvent,
} from '@serverforge/shared';
interface WsClient {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
import { AuthService, type AuthTokenPayload } from '../auth/auth-service.js';
import { CatalogService } from '../catalog/catalog-service.js';
import { SteamMetadataService } from '../services/steam-metadata-service.js';
import { loadConfig, type AppConfig } from '../config.js';
import { AppDatabase } from '../db/database.js';
import { DiscordBotService } from '../discord/bot.js';
import { EMBEDDED_WEB_ASSETS } from '../embedded-assets.js';
import {
  announcePalworldRest,
  banPalworldRest,
  getPalworldRestPlayers,
  getPalworldServerInfo,
  kickPalworldRest,
  savePalworldRest,
  shutdownPalworldRest,
} from '../query/palworld-rest.js';
import { QueryService } from '../query/query-service.js';
import {
  installDockerRuntime,
  probeDockerReadiness,
  repairDockerWslNetworking,
  startDockerDaemon,
  type DockerSetupOptions,
} from '../runtimes/docker-setup-helper.js';
import {
  enableWindowsWslRuntime,
  normalizeFactorioSourceInput,
  probeFactorioReadiness,
  type ProbeFactorioReadinessOptions,
} from '../runtimes/factorio-helper.js';
import { RuntimeManager } from '../runtimes/runtime-manager.js';
import {
  buildArkAsaLaunchArgs,
  resolveSatisfactoryBranch,
  writeProjectZomboidServerIni,
} from '../runtimes/steamcmd-helper.js';
import {
  ZomboidWorkshopService,
  formatZomboidModIds,
  normalizeZomboidModId,
  type ZomboidSteamCmdRunner,
} from '../services/zomboid-workshop-service.js';
import {
  ArkSettingsService,
  normalizeArkModIds,
} from '../services/ark-settings-service.js';
import { BackupSchedulerService } from '../services/backup-scheduler.js';
import { ConnectivityService } from '../services/connectivity-service.js';
import { CurseForgeService, normalizeCurseForgeApiKey } from '../services/curseforge-service.js';
import {
  CustomModpackSecurityError,
  CustomModpackTooLargeError,
  CustomModpackValidationError,
  deleteStagedModpack,
  getStagedModpacksDir,
  resolveStagedModpackPath,
  sanitizeModpackFilename,
  STAGED_SOURCE_PREFIX,
  stageModpackStream,
  streamZipUploadToDisk,
} from '../services/custom-modpack-service.js';
import { DiagnosticsService } from '../services/diagnostics-service.js';
import { FactorioModsService } from '../services/factorio-mods-service.js';
import { FactorioSavesService, type SpawnCreateMapFn } from '../services/factorio-saves-service.js';
import { FactorioSettingsService } from '../services/factorio-settings-service.js';
import {
  FileSecurityError,
  FileService,
  FileValidationError,
  MAX_UPLOAD_FILE_BYTES,
} from '../services/file-service.js';
import {
  FirewallService,
  resolveInstanceExecutablePath,
  type FirewallExecFn,
} from '../services/firewall-service.js';
import { SmartImportService } from '../services/import-service.js';
import { LeaseReaper } from '../services/lease-reaper.js';
import { MaintenanceService, type OsRebootExecutor } from '../services/maintenance-service.js';
import {
  MinecraftLoaderService,
  parseMinecraftLoaderKind,
} from '../services/minecraft-loader-service.js';
import {
  inspectMinecraftWorld,
  isMinecraftInstance,
  MinecraftPropertiesService,
} from '../services/minecraft-properties-service.js';
import { ModrinthService, resolveWorldDatapacksDir } from '../services/modrinth-service.js';
import { NetworkAddressService, normalizeDuckDnsDomain } from '../services/network-service.js';
import { GuardrailError, ServerOrchestrator } from '../services/orchestrator.js';
import { PalworldSavesService } from '../services/palworld-saves-service.js';
import { PalworldSettingsService } from '../services/palworld-settings-service.js';
import {
  SatisfactoryApiClient,
  SatisfactoryCertMismatchError,
} from '../services/satisfactory-api-client.js';
import { SatisfactorySavesService } from '../services/satisfactory-saves-service.js';
import { SatisfactorySettingsService } from '../services/satisfactory-settings-service.js';
import { SleepGuardService, type SleepGuardSpawnFn } from '../services/sleep-guard-service.js';
import { WindowsToastService, type WindowsToastExecFn } from '../services/windows-toast-service.js';
import {
  buildSecurityHealthReport,
  detectProcessElevation,
  isPathInsideDir,
} from '../security/host-security.js';
import {
  SECURITY_HEADERS,
  isCsrfOriginValid,
  isIpAllowedByPolicy,
  isOriginAllowedForHost,
  normalizeRemoteIp,
} from '../security/http-security.js';
import { TlsService } from '../security/tls-service.js';
import { SecretVault, maskSecretPreview } from '../services/secret-vault.js';
import { TelemetryService } from '../services/telemetry-service.js';
import {
  UpdateCountdownService,
  type UpdateCountdownNotice,
} from '../services/update-countdown.js';
import { UpdaterService } from '../services/updater-service.js';
import { UpnpService } from '../services/upnp-service.js';

const AUTH_COOKIE = 'sf_token';

function formatZodIssues(prefix: string, issues: Array<{ path: (string | number)[]; message: string }>): string {
  if (!issues || issues.length === 0) return prefix;
  const detail = issues
    .slice(0, 4)
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
  return `${prefix}: ${detail}`;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthTokenPayload;
  }
}

export interface CreateAppOptions extends Partial<AppConfig> {
  fetchImpl?: typeof fetch;
  osRebootExecutor?: OsRebootExecutor;
  detectDuckDnsDomainsImpl?: () => Promise<string[]>;
  detectLanIpImpl?: () => string | null;
  firewallExecImpl?: FirewallExecFn;
  platformOverride?: NodeJS.Platform;
  probePollDelayMs?: number;
  ssdpDiscoverImpl?: () => Promise<string[]>;
  natPmpRequestImpl?: (gatewayIp: string, packet: Buffer) => Promise<Buffer | null>;
  dpapiProtectImpl?: (plainKeyBase64: string) => string;
  dpapiUnprotectImpl?: (protectedBase64: string) => string;
  elevatedAdminOverride?: boolean;
  updaterInstallModeOverride?: 'exe' | 'source';
  factorioProbeOptions?: Pick<
    ProbeFactorioReadinessOptions,
    'wslAvailableOverride' | 'wslStatusOverride' | 'execWsl' | 'findOptions'
  >;
  factorioSpawnCreateMap?: SpawnCreateMapFn;
  sleepGuardSpawnWorker?: SleepGuardSpawnFn;
  windowsToastExecImpl?: WindowsToastExecFn;
  palworldLocalAppDataOverride?: string;
  zomboidSteamCmdRunner?: ZomboidSteamCmdRunner;
  dockerSetupOptions?: DockerSetupOptions;
}

export interface ServerForgeApp {
  app: FastifyInstance;
  config: AppConfig;
  db: AppDatabase;
  secretVault: SecretVault;
  tls: TlsService;
  httpsActive: boolean;
  auth: AuthService;
  catalog: CatalogService;
  runtimeManager: RuntimeManager;
  telemetry: TelemetryService;
  network: NetworkAddressService;
  firewall: FirewallService;
  upnp: UpnpService;
  connectivity: ConnectivityService;
  diagnostics: DiagnosticsService;
  orchestrator: ServerOrchestrator;
  backupScheduler: BackupSchedulerService;
  leaseReaper: LeaseReaper;
  discord: DiscordBotService;
  curseforge: CurseForgeService;
  modrinth: ModrinthService;
  fileService: FileService;
  minecraftProps: MinecraftPropertiesService;
  smartImport: SmartImportService;
  updater: UpdaterService;
  maintenance: MaintenanceService;
  updateCountdowns: UpdateCountdownService;
  sleepGuard: SleepGuardService;
  windowsToast: WindowsToastService;
  close: () => Promise<void>;
}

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

  // Capture unhandled Fastify errors and 4xx/5xx API responses into DiagnosticsService
  app.addHook('onError', async (req, reply, err) => {
    if (!req.url.startsWith('/api/')) return;
    diagnostics.record({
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
      diagnostics.record({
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

  const isDevEnv = process.env.NODE_ENV === 'development';

  // Apply HTTP security headers on every API and Web UI response (Issue #61)
  app.addHook('onSend', async (_req, reply, payload) => {
    for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
      if (!reply.hasHeader(header)) {
        reply.header(header, value);
      }
    }
    return payload;
  });

  // Enforce LAN/Tailscale IP allowlist + CSRF Origin/Referer guard on every request (Issue #61)
  app.addHook('onRequest', async (req, reply) => {
    const settings = db.getSettings(config.publicHost);
    const remoteIp = normalizeRemoteIp(req.ip);
    if (!isIpAllowedByPolicy(remoteIp, settings.dashboardAccessMode, settings.trustedCidrs)) {
      diagnostics.record({
        level: 'warn',
        source: 'api',
        statusCode: 403,
        method: req.method,
        path: req.url,
        message: `Blocked dashboard access from non-allowlisted IP ${remoteIp} (mode=${settings.dashboardAccessMode})`,
      });
      return reply.status(403).send({
        error: 'Access denied: your IP address is not in the ServerForge dashboard allowlist.',
      });
    }

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const refererHeader = typeof req.headers.referer === 'string' ? req.headers.referer : undefined;
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (!isCsrfOriginValid(req.method, originHeader, refererHeader, hostHeader, isDevEnv)) {
      diagnostics.record({
        level: 'warn',
        source: 'api',
        statusCode: 403,
        method: req.method,
        path: req.url,
        message: `Blocked cross-origin ${req.method} request (Origin=${originHeader ?? 'none'}, Host=${hostHeader ?? 'none'})`,
      });
      return reply.status(403).send({
        error: 'Cross-origin request blocked by ServerForge CSRF protection.',
      });
    }
  });

  await app.register(cors, () => {
    return (req: FastifyRequest, cb: (err: Error | null, options: { origin: boolean; credentials: boolean }) => void) => {
      const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
      const allowed = Boolean(originHeader) && isOriginAllowedForHost(originHeader, hostHeader, isDevEnv);
      cb(null, { origin: allowed, credentials: allowed });
    };
  });
  await app.register(cookie);
  await app.register(websocket);

  const extractToken = (req: FastifyRequest): string | null => {
    const cookieToken = req.cookies?.[AUTH_COOKIE];
    if (cookieToken) return cookieToken;
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      return header.slice(7).trim();
    }
    return null;
  };

  const requireAuth = async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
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

  app.get('/api/host/metrics', { preHandler: requireAuth }, async () => {
    return telemetry.getHostMetrics(orchestrator.getRunningCount());
  });

  app.get('/api/settings', { preHandler: requireAuth }, async () => {
    return secretVault.sanitizeSettingsForApi(db.getSettings(config.publicHost));
  });

  app.put('/api/settings', { preHandler: requireAuth }, async (req, reply) => {
    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const clearDiscordBotToken = Boolean(rawBody.clearDiscordBotToken);
    const clearDuckdnsToken = Boolean(rawBody.clearDuckdnsToken);
    const clearCurseforgeApiKey = Boolean(rawBody.clearCurseforgeApiKey);
    const clearGithubIssueToken = Boolean(rawBody.clearGithubIssueToken);

    const parsed = SystemSettingsSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: formatZodIssues('Invalid settings payload', parsed.error.issues), issues: parsed.error.issues });
    }
    const previous = db.getSettings(config.publicHost);
    const patch = { ...parsed.data };

    // Host lockdown toggles require password confirmation via POST /api/security/lockdown
    if (
      (patch.lockHostFsBrowsing !== undefined && patch.lockHostFsBrowsing !== previous.lockHostFsBrowsing) ||
      (patch.blockExecutableUploads !== undefined &&
        patch.blockExecutableUploads !== previous.blockExecutableUploads)
    ) {
      return reply.status(403).send({
        error: 'Changing Host Lockdown switches requires current password confirmation via Settings -> Security & Audit.',
      });
    }
    delete patch.lockHostFsBrowsing;
    delete patch.blockExecutableUploads;

    // Write-only secret handling: preserve stored encrypted secrets unless explicitly replaced or cleared
    if (clearCurseforgeApiKey) {
      patch.curseforgeApiKey = '';
    } else if (typeof patch.curseforgeApiKey === 'string') {
      const normalized = normalizeCurseForgeApiKey(patch.curseforgeApiKey);
      if (normalized && !normalized.startsWith('••••')) {
        patch.curseforgeApiKey = normalized;
      } else {
        delete patch.curseforgeApiKey;
      }
    }

    if (typeof patch.duckdnsDomain === 'string' && patch.duckdnsDomain.trim()) {
      patch.duckdnsDomain = normalizeDuckDnsDomain(patch.duckdnsDomain) || patch.duckdnsDomain.trim();
    }

    if (clearDuckdnsToken) {
      patch.duckdnsToken = '';
    } else if (typeof patch.duckdnsToken === 'string') {
      const trimmed = patch.duckdnsToken.trim();
      if (trimmed && !trimmed.startsWith('••••')) {
        patch.duckdnsToken = trimmed;
      } else {
        delete patch.duckdnsToken;
      }
    }

    if (clearDiscordBotToken) {
      patch.discordBotToken = '';
    } else if (typeof patch.discordBotToken === 'string') {
      const trimmed = patch.discordBotToken.trim();
      if (trimmed && !trimmed.startsWith('••••')) {
        patch.discordBotToken = trimmed;
      } else {
        delete patch.discordBotToken;
      }
    }

    if (clearGithubIssueToken) {
      patch.githubIssueToken = '';
    } else if (typeof patch.githubIssueToken === 'string') {
      const trimmed = patch.githubIssueToken.trim();
      if (trimmed && !trimmed.startsWith('••••')) {
        patch.githubIssueToken = trimmed;
      } else {
        delete patch.githubIssueToken;
      }
    }

    const updated = db.saveSettings(patch, config.publicHost);
    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'settings.update',
      instanceId: null,
      details: 'Updated system & Discord guardrails settings',
    });

    // Re-sync slash commands automatically when switching the target Discord guild while connected
    if (discord.getStatus().connected && updated.discordGuildId !== previous.discordGuildId) {
      void discord.resyncSlashCommands().catch(() => {});
    }
    if (discord.getStatus().connected && updated.discordStatusPanelChannelId) {
      discord.scheduleStatusPanelUpdate();
    }
    if (discord.getStatus().connected && updated.discordReadOnlyStatusChannelId) {
      discord.scheduleReadOnlyStatusUpdate();
    }
    if (discord.getStatus().connected && (updated.discordAdminChannelId || updated.discordNotifyChannelId)) {
      discord.scheduleAdminHubUpdate({
        ensureLast: updated.discordAdminChannelId !== previous.discordAdminChannelId,
      });
    }

    sleepGuard.sync(orchestrator.getRunningCount(), updated.sleepGuardEnabled);

    return secretVault.sanitizeSettingsForApi(updated);
  });

  app.get('/api/host/sleep-guard', { preHandler: requireAuth }, async () => {
    const settings = db.getSettings(config.publicHost);
    return sleepGuard.sync(orchestrator.getRunningCount(), settings.sleepGuardEnabled);
  });

  app.post('/api/settings/toast/test', { preHandler: requireAuth }, async () => {
    return windowsToast.sendTestToast();
  });

  app.get('/api/security/health', { preHandler: requireAuth }, async (req) => {
    const settings = db.getSettings(config.publicHost);
    const totpStatus = auth.getTotpStatus(req.authUser!.sub);
    return buildSecurityHealthReport({
      settings,
      vaultStatus: secretVault.getStatus(),
      totpStatus,
      isElevatedAdmin,
      platform: platformOverride ?? process.platform,
      httpsEnabled: httpsActive || req.protocol === 'https',
      recentFailedLogins24h: auth.getRecentFailedLoginCount(),
    });
  });

  app.get('/api/security/tls/status', { preHandler: requireAuth }, async () => {
    const settings = db.getSettings(config.publicHost);
    return tls.getStatus(settings);
  });

  app.post('/api/security/tls/regenerate', { preHandler: requireAuth }, async (req) => {
    const lanIp = network.getStatusSync().lanIp;
    tls.regenerateLocalCertificate(lanIp);
    db.addAuditLog({
      actor: req.authUser!.username,
      source: 'web',
      action: 'security:tls_cert_regenerated',
      details: `Regenerated local TLS certificate (LAN IP=${lanIp ?? 'none'})`,
    });
    return tls.getStatus(db.getSettings(config.publicHost));
  });

  app.get('/api/security/tls/cert', { preHandler: requireAuth }, async (_req, reply) => {
    const settings = db.getSettings(config.publicHost);
    try {
      const pem = tls.getCertificatePemForDownload(settings, network.getStatusSync().lanIp);
      reply.header('Content-Type', 'application/x-x509-ca-cert');
      reply.header('Content-Disposition', 'attachment; filename="serverforge-local.crt"');
      return reply.send(pem);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Unable to read TLS certificate',
      });
    }
  });

  app.post('/api/security/lockdown', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as
      | { currentPassword?: string; lockHostFsBrowsing?: boolean; blockExecutableUploads?: boolean }
      | undefined;
    if (!body?.currentPassword) {
      return reply.status(400).send({ error: 'Current admin password is required to change Host Lockdown settings.' });
    }
    const user = db.findUserById(req.authUser!.sub);
    if (!user || !auth.verifyPassword(body.currentPassword, user.passwordHash)) {
      return reply.status(401).send({ error: 'Current password is incorrect.' });
    }
    const patch: Partial<import('@serverforge/shared').SystemSettings> = {};
    if (typeof body.lockHostFsBrowsing === 'boolean') {
      patch.lockHostFsBrowsing = body.lockHostFsBrowsing;
    }
    if (typeof body.blockExecutableUploads === 'boolean') {
      patch.blockExecutableUploads = body.blockExecutableUploads;
    }
    const updated = db.saveSettings(patch, config.publicHost);
    db.addAuditLog({
      actor: req.authUser!.username,
      source: 'web',
      action: 'security:lockdown_updated',
      details: `lockHostFsBrowsing=${updated.lockHostFsBrowsing}, blockExecutableUploads=${updated.blockExecutableUploads}`,
    });
    return secretVault.sanitizeSettingsForApi(updated);
  });

  // --- Discord Bot Setup, Discovery & Live Status Panel ---

  app.get('/api/discord/status', { preHandler: requireAuth }, async () => {
    return discord.getDiscoveryStatus();
  });

  app.post('/api/discord/connect', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { token?: string } | undefined;
    try {
      const status = await discord.connectWithToken(body?.token);
      db.addAuditLog({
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

  app.post('/api/discord/disconnect', { preHandler: requireAuth }, async (req) => {
    const body = req.body as { clearToken?: boolean } | undefined;
    const status = await discord.disconnect(Boolean(body?.clearToken));
    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'discord.disconnect',
      instanceId: null,
      details: body?.clearToken ? 'Disconnected Discord bot and cleared saved token' : 'Disconnected Discord bot',
    });
    return status;
  });

  app.post('/api/discord/sync-commands', { preHandler: requireAuth }, async (_req, reply) => {
    try {
      return await discord.resyncSlashCommands();
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to sync slash commands',
      });
    }
  });

  app.post('/api/discord/test-message', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { channelId?: string } | undefined;
    try {
      return await discord.sendTestNotification(body?.channelId);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to send Discord test alert',
      });
    }
  });

  app.post('/api/discord/panel', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { channelId?: string; repost?: boolean } | undefined;
    try {
      const res = await discord.postOrUpdateStatusPanel(body?.channelId, Boolean(body?.repost));
      db.addAuditLog({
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

  app.post('/api/discord/readonly-panel', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { channelId?: string; repost?: boolean } | undefined;
    try {
      const res = await discord.postOrUpdateReadOnlyStatusPanel(body?.channelId, Boolean(body?.repost));
      db.addAuditLog({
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

  app.post('/api/discord/admin-log-cards', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { channelId?: string; repost?: boolean } | undefined;
    try {
      const res = await discord.syncAllAdminServerSplashCards({
        channelId: body?.channelId,
        repost: Boolean(body?.repost),
      });
      db.addAuditLog({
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

  app.get('/api/discord/requests', { preHandler: requireAuth }, async (req) => {
    const query = req.query as { status?: string } | undefined;
    const status =
      query?.status === 'pending' || query?.status === 'approved' || query?.status === 'denied'
        ? query.status
        : undefined;
    return {
      requests: db.listDiscordCreateRequests(status, 50),
    };
  });

  app.post('/api/discord/requests/:id/approve', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const actor = req.authUser?.username || 'admin';
    const res = discord.handler.approveCreateRequest(id, actor, 'web');
    if (!res.ok || !res.request) {
      return reply.status(res.error?.includes('not found') ? 404 : 409).send({
        error: res.error || 'Could not approve request.',
      });
    }
    await discord.syncApprovalCard(res.request);
    db.addAuditLog({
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

  app.post('/api/discord/requests/:id/deny', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { reason?: string } | undefined;
    const actor = req.authUser?.username || 'admin';
    const res = discord.handler.denyCreateRequest(id, actor, body?.reason);
    if (!res.ok || !res.request) {
      return reply.status(res.error?.includes('not found') ? 404 : 409).send({
        error: res.error || 'Could not deny request.',
      });
    }
    await discord.syncApprovalCard(res.request);
    db.addAuditLog({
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

  // --- Network & DuckDNS Public Address Discovery ---

  app.get('/api/network/status', { preHandler: requireAuth }, async (req) => {
    const q = req.query as { refresh?: string };
    return network.getStatus(q.refresh === '1' || q.refresh === 'true');
  });

  app.post('/api/network/detect', { preHandler: requireAuth }, async () => {
    return network.refresh(true);
  });

  app.post('/api/network/duckdns/update', { preHandler: requireAuth }, async (req) => {
    const body = req.body as
      | { domain?: string; token?: string; saveOnSuccess?: boolean; autoUpdate?: boolean }
      | undefined;
    const result = await network.updateDuckDns({
      domain: body?.domain,
      token: body?.token,
    });
    let saved = false;
    if (result.ok && body?.saveOnSuccess !== false) {
      const settingsPatch: Partial<import('@serverforge/shared').SystemSettings> = {
        duckdnsDomain: result.domain,
        publicHostMode: 'duckdns',
      };
      if (body?.token !== undefined && body.token.trim()) {
        settingsPatch.duckdnsToken = body.token.trim();
      }
      if (body?.autoUpdate !== undefined) {
        settingsPatch.duckdnsAutoUpdate = Boolean(body.autoUpdate);
      }
      db.saveSettings(settingsPatch, config.publicHost);
      db.addAuditLog({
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
      status: network.getStatusSync(),
    };
  });

  app.get('/api/network/port-map', { preHandler: requireAuth }, async () => {
    return {
      lanIp: network.getStatusSync().lanIp,
      entries: connectivity.buildConsolidatedPortMap(orchestrator.listInstances()),
    };
  });

  app.get('/api/instances/:id/network-guide', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    return connectivity.buildNetworkGuide(inst, orchestrator.getJoinAddressInfo(inst));
  });

  app.get('/api/instances/:id/firewall', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const template = catalog.getTemplate(inst.gameId);
    const serverDir = inst.externalDir
      ? path.resolve(inst.externalDir)
      : path.join(orchestrator.getInstanceDir(inst.id), 'server');
    const programPath = resolveInstanceExecutablePath(serverDir, config.toolsDir, inst, template);
    return firewall.inspectInstance(inst, template, { programPath });
  });

  app.post('/api/instances/:id/firewall/apply', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const parsed = FirewallApplyInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: formatZodIssues('Invalid firewall request', parsed.error.issues) });
    }
    const template = catalog.getTemplate(inst.gameId);
    const serverDir = inst.externalDir
      ? path.resolve(inst.externalDir)
      : path.join(orchestrator.getInstanceDir(inst.id), 'server');
    const programPath = resolveInstanceExecutablePath(serverDir, config.toolsDir, inst, template);
    const result = await firewall.applyInstanceRules(inst, template, {
      switchProfileToPrivate: parsed.data.switchProfileToPrivate,
      programPath,
      suppressFirewallPopups: parsed.data.suppressFirewallPopups,
    });
    if (result.ok) {
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.firewall_applied',
        instanceId: inst.id,
        details: `Applied least-privilege Private-profile Windows Firewall rules for ${inst.name} (${result.method})`,
      });
    }
    return result;
  });

  app.delete('/api/instances/:id/firewall', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const result = await firewall.removeInstanceRules(inst, { allowUac: true });
    if (result.ok) {
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.firewall_removed',
        instanceId: inst.id,
        details: result.message,
      });
    }
    return result;
  });

  app.post('/api/instances/:id/network-check', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    return connectivity.runConnectivityCheck(inst);
  });

  // --- Opt-In UPnP IGD / NAT-PMP Automatic Router Port Forwarding (#52) ---

  app.get('/api/network/upnp/status', { preHandler: requireAuth }, async () => {
    return {
      globalEnabled: upnp.isGlobalEnabled(),
      router: upnp.getCachedRouter(),
      activeMappings: db.listUpnpMappings(),
    };
  });

  app.post('/api/network/upnp/discover', { preHandler: requireAuth }, async () => {
    const router = await upnp.discoverRouter(true);
    return {
      globalEnabled: upnp.isGlobalEnabled(),
      router,
      activeMappings: db.listUpnpMappings(),
    };
  });

  app.get('/api/instances/:id/upnp', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    return upnp.getInstanceStatus(inst);
  });

  app.patch('/api/instances/:id/upnp', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const body = req.body as { upnpMode?: unknown } | undefined;
    const parsed = UpnpModeSchema.safeParse(body?.upnpMode);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'upnpMode must be "inherit", "enabled", or "disabled".' });
    }
    const updated = db.updateInstance(inst.id, { upnpMode: parsed.data });
    if (!updated) return reply.status(404).send({ error: 'Server instance not found.' });

    const template = catalog.getTemplate(updated.gameId);
    if (upnp.isEnabledForInstance(updated) && updated.status === 'running') {
      await upnp.mapInstancePorts(updated, template);
    } else if (!upnp.isEnabledForInstance(updated)) {
      await upnp.unmapInstancePorts(updated.id);
    }

    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.upnp_mode',
      instanceId: updated.id,
      details: `Set UPnP auto-forwarding mode for ${updated.name} to "${parsed.data}"`,
    });
    return upnp.getInstanceStatus(updated);
  });

  app.post('/api/instances/:id/upnp/map', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const template = catalog.getTemplate(inst.gameId);
    const attempts = await upnp.mapInstancePorts(inst, template, { force: true });
    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.upnp_mapped',
      instanceId: inst.id,
      details: `Requested UPnP port mappings for ${inst.name}: ${attempts.filter((a) => a.ok).length}/${attempts.length} succeeded`,
    });
    return upnp.getInstanceStatus(inst);
  });

  app.delete('/api/instances/:id/upnp', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Server instance not found.' });
    const res = await upnp.unmapInstancePorts(inst.id);
    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.upnp_unmapped',
      instanceId: inst.id,
      details: `Removed ${res.removed} UPnP router mapping(s) for ${inst.name}`,
    });
    return {
      ok: true,
      removed: res.removed,
      status: upnp.getInstanceStatus(inst),
    };
  });

  app.get('/api/audit', { preHandler: requireAuth }, async (req) => {
    const q = req.query as { limit?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 250);
    return db.listAuditLogs(limit);
  });

  app.get('/api/audit-logs', { preHandler: requireAuth }, async (req) => {
    const query = req.query as {
      action?: string;
      actor?: string;
      source?: 'web' | 'discord' | 'system';
      q?: string;
      limit?: string;
      offset?: string;
    };
    return db.queryAuditLogs({
      action: query.action,
      actor: query.actor,
      source: query.source,
      q: query.q,
      limit: query.limit ? Number(query.limit) : 50,
      offset: query.offset ? Number(query.offset) : 0,
    });
  });

  // --- Game Catalog ---

  app.get('/api/catalog', { preHandler: requireAuth }, async () => {
    const templates = catalog.listTemplates();
    if (shouldFetchSteamMetadata) {
      steamMetadata.refreshTemplatesInBackground(templates);
    }
    return templates.map((tpl) => steamMetadata.enrichTemplate(tpl));
  });

  app.get('/api/catalog/:id/yaml', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const raw = catalog.getTemplateYaml(id);
    if (!raw) return reply.status(404).send({ error: 'Template not found' });
    return { id, yaml: raw };
  });

  app.post('/api/catalog/validate', { preHandler: requireAuth }, async (req) => {
    const body = req.body as { yaml?: string } | undefined;
    return catalog.validateYaml(body?.yaml ?? '');
  });

  app.post('/api/catalog/import', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { yaml?: string } | undefined;
    if (!body?.yaml) {
      return reply.status(400).send({ error: 'YAML content is required.' });
    }
    try {
      const template = catalog.importCustomTemplate(body.yaml);
      if (template.steamStoreAppId && shouldFetchSteamMetadata) {
        steamMetadata.refreshTemplatesInBackground([template]);
      }
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'catalog.import',
        instanceId: null,
        details: `Imported custom game template "${template.name}" (${template.id})`,
      });
      return reply.status(201).send(steamMetadata.enrichTemplate(template));
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Import failed' });
    }
  });

  app.delete('/api/catalog/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = catalog.deleteCustomTemplate(id);
    if (!deleted) {
      return reply.status(400).send({ error: 'Only custom imported templates can be deleted.' });
    }
    return { ok: true };
  });

  // Resets automatically when Windows restarts and ServerForge boots fresh
  let wslRebootPending = false;

  app.post('/api/games/factorio/readiness', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = FactorioReadinessInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid readiness check input', parsed.error.issues), issues: parsed.error.issues });
    }

    let serverDir = '';
    let effectiveSource = parsed.data.sourceOverride ?? '';
    let effectiveUsername = parsed.data.username ?? '';
    let effectiveToken = parsed.data.token ?? '';
    let effectiveEdition: 'alpha' | 'expansion' = parsed.data.edition ?? 'alpha';

    if (parsed.data.instanceId) {
      const inst = orchestrator.getInstance(parsed.data.instanceId);
      if (!inst) {
        return reply.status(404).send({ error: 'Instance not found' });
      }
      serverDir = inst.externalDir
        ? path.resolve(inst.externalDir)
        : path.join(orchestrator.getInstanceDir(inst.id), 'server');
      if (parsed.data.sourceOverride === undefined) {
        effectiveSource = String(inst.config.FACTORIO_SOURCE ?? '');
      }
      if (parsed.data.username === undefined) {
        effectiveUsername = String(inst.config.FACTORIO_USERNAME ?? '');
      }
      if (parsed.data.token === undefined || parsed.data.token === SECRET_MASK_SENTINEL) {
        effectiveToken = String(inst.config.FACTORIO_TOKEN ?? '');
      }
      if (parsed.data.edition === undefined) {
        effectiveEdition = inst.config.FACTORIO_EDITION === 'expansion' ? 'expansion' : 'alpha';
      }
    }

    const settings = db.getSettings(config.publicHost);
    const normalizedSource = normalizeFactorioSourceInput(effectiveSource);
    const lockdownBlockedSource =
      Boolean(settings.lockHostFsBrowsing) &&
      Boolean(normalizedSource) &&
      !/^https?:\/\//i.test(normalizedSource) &&
      !isPathInsideDir(config.dataDir, normalizedSource);

    const runtimes = await runtimeManager.getAvailability();
    const rawResult = await probeFactorioReadiness({
      serverDir,
      sourceOverride: lockdownBlockedSource ? '' : normalizedSource,
      username: effectiveUsername,
      token: effectiveToken,
      edition: effectiveEdition,
      platform: platformOverride,
      dockerAvailable: runtimes.docker,
      ...factorioProbeOptions,
    });

    if (rawResult.wslAvailable) {
      wslRebootPending = false;
    }

    const result = {
      ...rawResult,
      canAutoEnableSilently: isElevatedAdmin,
      ...(wslRebootPending && !rawResult.wslAvailable && rawResult.wslState === 'needs_enable'
        ? {
            wslState: 'needs_reboot' as const,
            summary:
              'Windows Linux runtime (WSL2) is enabled and waiting for a one-time PC restart — restart the server PC and Factorio will auto-download and boot.',
          }
        : {}),
    };

    if (lockdownBlockedSource) {
      return {
        ...result,
        sourceValidation: {
          valid: false,
          message:
            'Host filesystem lockdown is enabled. Disable Lock Host Filesystem Browsing in Settings -> Security & Audit to validate arbitrary local paths.',
        },
      };
    }

    return result;
  });

  app.post('/api/games/factorio/install-runtime', { preHandler: requireAuth }, async (req) => {
    const result = await enableWindowsWslRuntime({
      platform: platformOverride,
      isAdmin: isElevatedAdmin,
      tmpDir: path.join(config.dataDir, 'tmp'),
      execWsl: factorioProbeOptions?.execWsl,
    });
    if (result.ok && result.needsReboot) {
      wslRebootPending = true;
    } else if (result.ok && !result.needsReboot) {
      wslRebootPending = false;
    }
    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'factorio:install_runtime',
      details: `ok=${result.ok}, needsReboot=${result.needsReboot}, method=${result.method}, wslState=${result.wslState}`,
    });
    return result;
  });

  // --- Docker Auto-Setup & Daemon Lifecycle ---
  let dockerRebootPending = false;
  let dockerInstallInFlight: Promise<DockerSetupActionResult> | null = null;
  let dockerNetworkingRepairInFlight: Promise<DockerSetupActionResult> | null = null;

  const buildDockerSetupOpts = (): DockerSetupOptions => ({
    platform: platformOverride,
    runtimeMode: config.runtimeMode,
    isAdmin: isElevatedAdmin,
    rebootPending: dockerRebootPending,
    toolsDir: config.toolsDir,
    tmpDir: path.join(config.dataDir, 'tmp'),
    execWsl: factorioProbeOptions?.execWsl,
    pingDocker: async () => {
      const version = await runtimeManager.docker.getDockerVersion();
      if (version !== null) return { ok: true, version };
      return { ok: await runtimeManager.docker.isAvailable(), version: null };
    },
    ...dockerSetupOptions,
  });
  runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());

  app.get('/api/system/docker/status', { preHandler: requireAuth }, async () => {
    const status = await probeDockerReadiness(buildDockerSetupOpts());
    if (status.ready && dockerRebootPending) {
      dockerRebootPending = false;
      runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
    }
    return status;
  });

  app.post('/api/system/docker/start', { preHandler: requireAuth }, async (req) => {
    const result = await startDockerDaemon(buildDockerSetupOpts());
    if (result.ok && dockerRebootPending) {
      dockerRebootPending = false;
      runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
    }
    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'docker:start_runtime',
      details: `ok=${result.ok}, state=${result.state}, method=${result.method}`,
    });
    return result;
  });

  app.post('/api/system/docker/install', { preHandler: requireAuth }, async (req) => {
    if (!dockerInstallInFlight) {
      dockerInstallInFlight = (async () => {
        const result = await installDockerRuntime(buildDockerSetupOpts());
        if (result.ok && result.needsReboot) {
          dockerRebootPending = true;
          runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
        } else if (result.ok && !result.needsReboot && dockerRebootPending) {
          dockerRebootPending = false;
          runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
        }
        return result;
      })().finally(() => {
        dockerInstallInFlight = null;
      });
    }
    const result = await dockerInstallInFlight;
    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'docker:install_runtime',
      details: `ok=${result.ok}, needsReboot=${result.needsReboot}, state=${result.state}, method=${result.method}`,
    });
    return result;
  });

  app.post('/api/system/docker/fix-networking', { preHandler: requireAuth }, async (req) => {
    const actor = req.authUser?.username || 'admin';
    if (!dockerNetworkingRepairInFlight) {
      dockerNetworkingRepairInFlight = (async () => {
        const activeDockerIds = orchestrator
          .listInstances()
          .filter(
            (inst) =>
              inst.runtime === 'docker' && (inst.status === 'running' || inst.status === 'starting')
          )
          .map((inst) => inst.id);

        for (const instId of activeDockerIds) {
          try {
            await orchestrator.stopInstance(instId, actor, 'web', 'Docker WSL2 networking repair');
          } catch {
            // Continue repair even if a container stop timed out
          }
        }

        const result = await repairDockerWslNetworking(buildDockerSetupOpts());
        if (result.ok && !result.needsReboot && dockerRebootPending) {
          dockerRebootPending = false;
          runtimeManager.setDockerSetupOptions(buildDockerSetupOpts());
        }

        let restarted = 0;
        if (result.ok && activeDockerIds.length > 0) {
          for (const instId of activeDockerIds) {
            try {
              await orchestrator.startInstance(instId, {
                temporary: false,
                requestedBy: actor,
                source: 'web',
              });
              restarted += 1;
            } catch {
              // Leave instance stopped if restart fails
            }
          }
          if (restarted > 0) {
            result.message = `${result.message} Restarted ${restarted} active Docker server(s).`;
          }
        }
        return result;
      })().finally(() => {
        dockerNetworkingRepairInFlight = null;
      });
    }

    const result = await dockerNetworkingRepairInFlight;
    db.addAuditLog({
      actor,
      source: 'web',
      action: 'docker:fix_networking',
      details: `ok=${result.ok}, state=${result.state}, method=${result.method}`,
    });
    return result;
  });

  // --- Server Instances ---

  const withJoinInfo = <T extends import('@serverforge/shared').ServerInstance>(inst: T) => ({
    ...inst,
    config: secretVault.sanitizeInstanceConfigForApi(inst.config),
    ...orchestrator.getJoinAddressInfo(inst),
  });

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

  app.get('/api/instances/:id/backups', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    return {
      backups: db.listBackups(inst.id),
      policy: inst.backupPolicy ?? BackupPolicySchema.parse({}),
    };
  });

  app.post('/api/instances/:id/backups', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { note?: string; applyRetention?: boolean } | undefined;
    try {
      const inst = orchestrator.getInstance(id);
      const applyRetention = body?.applyRetention ?? Boolean(inst?.backupPolicy?.enabled);
      const backup = await orchestrator.createBackup(id, body?.note, req.authUser?.username || 'admin', {
        source: 'web',
        applyRetention,
      });
      return reply.status(201).send(backup);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Backup failed' });
    }
  });

  app.put('/api/instances/:id/backups/policy', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = BackupPolicySchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: formatZodIssues('Invalid backup policy', parsed.error.issues), issues: parsed.error.issues });
    }
    try {
      const updated = orchestrator.updateBackupPolicy(id, parsed.data, req.authUser?.username || 'admin');
      return {
        policy: updated.backupPolicy,
        instance: withJoinInfo(updated),
      };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to update backup policy' });
    }
  });

  app.get('/api/instances/:id/backups/:backupId/download', { preHandler: requireAuth }, async (req, reply) => {
    const { id, backupId } = req.params as { id: string; backupId: string };
    try {
      const { record, filePath } = orchestrator.getBackupDownload(id, backupId);
      const safeName = record.filename.replace(/["\r\n]/g, '');
      reply.header('Content-Type', 'application/zip');
      reply.header('Content-Disposition', `attachment; filename="${safeName}"`);
      reply.header('Content-Length', String(fs.statSync(filePath).size));
      return reply.send(fs.createReadStream(filePath));
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : 'Backup not found' });
    }
  });

  app.post('/api/instances/:id/backups/:backupId/restore', { preHandler: requireAuth }, async (req, reply) => {
    const { id, backupId } = req.params as { id: string; backupId: string };
    try {
      const result = await orchestrator.restoreBackup(id, backupId, req.authUser?.username || 'admin');
      return { ok: true, ...result };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Restore failed' });
    }
  });

  app.delete('/api/instances/:id/backups/:backupId', { preHandler: requireAuth }, async (req, reply) => {
    const { id, backupId } = req.params as { id: string; backupId: string };
    try {
      const deleted = orchestrator.deleteBackup(id, backupId, req.authUser?.username || 'admin', 'web');
      return { ok: true, deleted };
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : 'Backup not found' });
    }
  });

  // --- In-Browser File Manager & Config Editor Routes (Issue #12) ---

  const mapFileErrorStatus = (err: unknown): number => {
    if (err instanceof FileSecurityError) return 403;
    if (err instanceof FileValidationError) return 400;
    return 500;
  };

  app.get('/api/instances/:id/files', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: relPath = '' } = req.query as { path?: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = orchestrator.getServerContentDir(inst);
      return fileService.listDirectory(rootDir, relPath);
    } catch (err) {
      return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Failed to list files' });
    }
  });

  app.get('/api/instances/:id/files/content', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: relPath = '' } = req.query as { path?: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = orchestrator.getServerContentDir(inst);
      return fileService.readTextFile(rootDir, relPath);
    } catch (err) {
      return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Failed to read file' });
    }
  });

  app.put('/api/instances/:id/files/content', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { path?: string; content?: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (typeof body.path !== 'string' || typeof body.content !== 'string') {
      return reply.status(400).send({ error: 'Both "path" and "content" strings are required.' });
    }
    try {
      const rootDir = orchestrator.getServerContentDir(inst);
      const saved = fileService.writeTextFile(rootDir, body.path, body.content);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_edit',
        instanceId: inst.id,
        details: `Edited ${saved.path} (${saved.sizeBytes} bytes)`,
      });
      return saved;
    } catch (err) {
      return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Failed to save file' });
    }
  });

  app.post('/api/instances/:id/files/mkdir', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { path?: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = orchestrator.getServerContentDir(inst);
      const created = fileService.createDirectory(rootDir, body.path ?? '');
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_mkdir',
        instanceId: inst.id,
        details: `Created folder ${created.path}`,
      });
      return created;
    } catch (err) {
      return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Failed to create directory' });
    }
  });

  app.post('/api/instances/:id/files/upload', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { dir = '', filename = '' } = req.query as { dir?: string; filename?: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const rawBody = req.body;
    const buffer = Buffer.isBuffer(rawBody)
      ? rawBody
      : typeof rawBody === 'string'
        ? Buffer.from(rawBody, 'utf8')
        : null;
    if (!buffer) {
      return reply.status(400).send({ error: 'Binary upload body (application/octet-stream) is required.' });
    }
    try {
      const settings = db.getSettings(config.publicHost);
      const rootDir = orchestrator.getServerContentDir(inst);
      const entry = fileService.uploadFile(rootDir, dir, filename, buffer, {
        blockExecutables: settings.blockExecutableUploads,
      });
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_upload',
        instanceId: inst.id,
        details: `Uploaded ${entry.path} (${entry.sizeBytes} bytes)`,
      });
      return reply.status(201).send(entry);
    } catch (err) {
      return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Upload failed' });
    }
  });

  app.get('/api/instances/:id/files/download', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: relPath = '' } = req.query as { path?: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = orchestrator.getServerContentDir(inst);
      const info = fileService.getDownloadInfo(rootDir, relPath);
      const safeName = info.filename.replace(/["\r\n]/g, '');
      reply.header('Content-Type', 'application/octet-stream');
      reply.header('Content-Disposition', `attachment; filename="${safeName}"`);
      reply.header('Content-Length', String(info.sizeBytes));
      return reply.send(fs.createReadStream(info.filePath));
    } catch (err) {
      return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Download failed' });
    }
  });

  app.post('/api/instances/:id/files/rename', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { path?: string; newName?: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = orchestrator.getServerContentDir(inst);
      const result = fileService.renameEntry(rootDir, body.path ?? '', body.newName ?? '');
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_rename',
        instanceId: inst.id,
        details: `Renamed ${result.fromPath} -> ${result.toPath}`,
      });
      return result;
    } catch (err) {
      return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Rename failed' });
    }
  });

  app.delete('/api/instances/:id/files', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: relPath = '' } = req.query as { path?: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    try {
      const rootDir = orchestrator.getServerContentDir(inst);
      const result = fileService.deleteEntry(rootDir, relPath);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.file_delete',
        instanceId: inst.id,
        details: `Deleted ${result.deletedPath}`,
      });
      return { ok: true, ...result };
    } catch (err) {
      return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Delete failed' });
    }
  });

  // --- Minecraft server.properties Editor Routes (Issue #36) ---

  app.get('/api/instances/:id/minecraft/properties', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'server.properties editor is only available for Minecraft instances.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    return minecraftProps.read(serverDir, inst);
  });

  app.put('/api/instances/:id/minecraft/properties', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'server.properties editor is only available for Minecraft instances.' });
    }
    const body = (req.body ?? {}) as {
      properties?: Record<string, string>;
      rawContent?: string;
      createIfMissing?: boolean;
      allowManagedOverride?: boolean;
      restartAfterSave?: boolean;
    };
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const updated = minecraftProps.write(serverDir, inst, body);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.minecraft_properties',
        instanceId: inst.id,
        details: `Updated server.properties${body.restartAfterSave ? ' (with restart)' : ''}`,
      });
      if (body.restartAfterSave && inst.status === 'running') {
        await orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = orchestrator.getInstance(inst.id) ?? inst;
        return { ...minecraftProps.read(serverDir, refreshed), restarted: true };
      }
      return { ...updated, restarted: false };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to save server.properties' });
    }
  });

  app.get('/api/instances/:id/minecraft/world', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'World inspection is only available for Minecraft instances.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    return inspectMinecraftWorld(serverDir, inst);
  });

  app.post('/api/instances/:id/minecraft/world/regenerate', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'World regeneration is only available for Minecraft instances.' });
    }
    const parsed = RegenerateMinecraftWorldInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid world regeneration options.' });
    }
    try {
      return await orchestrator.regenerateMinecraftWorld(
        inst.id,
        parsed.data,
        req.authUser?.username || 'admin'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to regenerate Minecraft world.';
      const isConflict =
        msg.includes('currently starting') ||
        msg.includes('currently stopping') ||
        msg.includes('currently installing');
      return reply.status(isConflict ? 409 : 400).send({ error: msg });
    }
  });

  // --- Minecraft Crash Report Analyzer Route (Issue #129) ---

  app.get('/api/instances/:id/minecraft/crash-analysis', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'Minecraft crash analyzer is only available for Minecraft instances.' });
    }
    const analysis = orchestrator.analyzeMinecraftCrash(inst.id);
    return { analysis };
  });

  // --- Factorio Deep Integration Routes (v1.6.0: #121, #122, #123) ---

  app.get('/api/instances/:id/factorio/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio server settings are only available for Factorio instances.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    return factorioSettings.read(serverDir, inst);
  });

  app.put('/api/instances/:id/factorio/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio server settings are only available for Factorio instances.' });
    }
    const parsed = FactorioServerSettingsUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid Factorio server settings.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const { response, configPatch } = factorioSettings.write(serverDir, inst, parsed.data);
      db.updateInstance(inst.id, {
        config: {
          ...inst.config,
          ...configPatch,
        },
      });
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_settings',
        instanceId: inst.id,
        details: `Updated Factorio server-settings.json${parsed.data.restartAfterSave ? ' (with restart)' : ''}`,
      });
      if (parsed.data.restartAfterSave && inst.status === 'running') {
        await orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = orchestrator.getInstance(inst.id) ?? inst;
        return { ...factorioSettings.read(serverDir, refreshed), restarted: true };
      }
      return { ...response, restarted: false };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to save server-settings.json' });
    }
  });

  app.get('/api/instances/:id/factorio/saves', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    return factorioSaves.listSaves(serverDir, inst);
  });

  app.post('/api/instances/:id/factorio/saves/upload', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
    }
    const q = (req.query ?? {}) as { filename?: string; setAsActive?: string };
    const filename = String(q.filename ?? '').trim();
    if (!filename) {
      return reply.status(400).send({ error: 'Query parameter "filename" is required.' });
    }
    const buffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buffer) {
      return reply.status(400).send({ error: 'Binary upload body (application/octet-stream) is required.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const uploaded = factorioSaves.uploadSave(serverDir, filename, buffer);
      let activeInst = inst;
      if (q.setAsActive === 'true') {
        activeInst =
          db.updateInstance(inst.id, {
            config: { ...inst.config, ACTIVE_SAVE: uploaded.filename },
          }) ?? inst;
      }
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_save_upload',
        instanceId: inst.id,
        details: `Uploaded Factorio save ${uploaded.filename} (${uploaded.sizeBytes} bytes)`,
      });
      return { uploaded, saves: factorioSaves.listSaves(serverDir, activeInst) };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to upload save' });
    }
  });

  app.get('/api/instances/:id/factorio/saves/:filename/download', { preHandler: requireAuth }, async (req, reply) => {
    const { id, filename } = req.params as { id: string; filename: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const resolved = factorioSaves.resolveExistingSavePath(serverDir, filename);
      reply.header('Content-Type', 'application/zip');
      reply.header('Content-Disposition', `attachment; filename="${resolved.filename}"`);
      return reply.send(fs.createReadStream(resolved.fullPath));
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : 'Save not found' });
    }
  });

  app.post('/api/instances/:id/factorio/saves/:filename/select', { preHandler: requireAuth }, async (req, reply) => {
    const { id, filename } = req.params as { id: string; filename: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const resolved = factorioSaves.resolveExistingSavePath(serverDir, filename);
      const updated =
        db.updateInstance(inst.id, {
          config: { ...inst.config, ACTIVE_SAVE: resolved.filename },
        }) ?? inst;
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_save_select',
        instanceId: inst.id,
        details: `Selected active Factorio save ${resolved.filename}`,
      });
      return factorioSaves.listSaves(serverDir, updated);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to select save' });
    }
  });

  app.delete('/api/instances/:id/factorio/saves/:filename', { preHandler: requireAuth }, async (req, reply) => {
    const { id, filename } = req.params as { id: string; filename: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio save manager is only available for Factorio instances.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      factorioSaves.deleteSave(serverDir, filename, inst);
      let nextInst = inst;
      if (String(inst.config.ACTIVE_SAVE ?? '') === filename) {
        const nextConfig = { ...inst.config };
        delete nextConfig.ACTIVE_SAVE;
        nextInst = db.updateInstance(inst.id, { config: nextConfig }) ?? inst;
      }
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_save_delete',
        instanceId: inst.id,
        details: `Deleted Factorio save ${filename}`,
      });
      return factorioSaves.listSaves(serverDir, nextInst);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to delete save' });
    }
  });

  app.post('/api/instances/:id/factorio/saves/create', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio map generator is only available for Factorio instances.' });
    }
    const parsed = FactorioCreateMapInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid map generator options.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const created = await factorioSaves.createMap(serverDir, inst, parsed.data, {
        platform: platformOverride,
        execWsl: factorioProbeOptions?.execWsl,
        spawnCreateMap: factorioSpawnCreateMap,
      });
      let updatedInst = inst;
      if (parsed.data.setAsActive !== false) {
        updatedInst =
          db.updateInstance(inst.id, {
            config: { ...inst.config, ACTIVE_SAVE: created.filename },
          }) ?? inst;
      }
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_map_create',
        instanceId: inst.id,
        details: `Generated Factorio map ${created.filename} (preset=${created.preset}${created.seed !== null ? `, seed=${created.seed}` : ''})`,
      });
      return {
        created,
        saves: factorioSaves.listSaves(serverDir, updatedInst),
      };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to generate map' });
    }
  });

  app.get('/api/instances/:id/factorio/mods', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio mod manager is only available for Factorio instances.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    return factorioMods.listMods(serverDir, inst);
  });

  app.put('/api/instances/:id/factorio/mods/toggle', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio mod manager is only available for Factorio instances.' });
    }
    const parsed = FactorioModToggleInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid mod toggle payload.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const result = factorioMods.toggleMod(serverDir, inst, parsed.data.name, parsed.data.enabled);
      if (['space-age', 'elevated-rails', 'quality'].includes(parsed.data.name.trim())) {
        db.updateInstance(inst.id, {
          config: { ...inst.config, FACTORIO_MODS_CUSTOM: true },
        });
      }
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_mod_toggle',
        instanceId: inst.id,
        details: `${parsed.data.enabled ? 'Enabled' : 'Disabled'} Factorio mod "${parsed.data.name}"`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to toggle mod' });
    }
  });

  app.delete('/api/instances/:id/factorio/mods/:filename', { preHandler: requireAuth }, async (req, reply) => {
    const { id, filename } = req.params as { id: string; filename: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio mod manager is only available for Factorio instances.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const result = factorioMods.deleteMod(serverDir, inst, filename);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_mod_delete',
        instanceId: inst.id,
        details: `Deleted Factorio mod archive ${filename}`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to remove mod' });
    }
  });

  app.get('/api/factorio/mods/search', { preHandler: requireAuth }, async (req, reply) => {
    const q = (req.query ?? {}) as { q?: string; page?: string };
    try {
      return await factorioMods.searchPortal(String(q.q ?? ''), Number(q.page ?? 1));
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Factorio Mod Portal search failed' });
    }
  });

  app.post('/api/instances/:id/factorio/mods/install', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'factorio') {
      return reply.status(400).send({ error: 'Factorio mod manager is only available for Factorio instances.' });
    }
    const parsed = FactorioModInstallInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid mod install payload.' });
    }

    const effectiveUsername =
      (parsed.data.username && parsed.data.username.trim()) ||
      String(inst.config.FACTORIO_USERNAME ?? '').trim();
    const rawToken = parsed.data.token?.trim() ?? '';
    const effectiveToken =
      rawToken && rawToken !== SECRET_MASK_SENTINEL
        ? rawToken
        : String(inst.config.FACTORIO_TOKEN ?? '').trim();

    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      let activeInst = inst;
      if (
        parsed.data.saveCredentials !== false &&
        parsed.data.username?.trim() &&
        rawToken &&
        rawToken !== SECRET_MASK_SENTINEL
      ) {
        activeInst =
          db.updateInstance(inst.id, {
            config: {
              ...inst.config,
              FACTORIO_USERNAME: effectiveUsername,
              FACTORIO_TOKEN: effectiveToken,
            },
          }) ?? inst;
      }

      const result = await factorioMods.installFromPortal(serverDir, activeInst, {
        modName: parsed.data.modName,
        version: parsed.data.version,
        username: effectiveUsername,
        token: effectiveToken,
      });

      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.factorio_mod_install',
        instanceId: inst.id,
        details: `Installed Factorio mod ${result.installed.name}${result.installed.version ? ` v${result.installed.version}` : ''}`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to install mod' });
    }
  });

  // --- Satisfactory Deep Integration Routes (v1.8.2: #114, #115, #116, #117) ---

  app.get('/api/instances/:id/satisfactory/status', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory API controls are only available for Satisfactory instances.' });
    }

    const token = String(inst.config.SATISFACTORY_API_TOKEN ?? '').trim();
    const certFingerprint = String(inst.config.SATISFACTORY_CERT_FINGERPRINT ?? '').trim() || null;
    const branch = resolveSatisfactoryBranch(inst);
    const apiPort = inst.ports.game ?? 7777;
    const serverRunning = inst.status === 'running';

    const base: SatisfactoryApiStatusResponse = {
      paired: Boolean(token),
      tokenPreview: token ? maskSecretPreview(token) : '',
      certFingerprint,
      branch,
      apiPort,
      serverRunning,
      reachable: false,
      certMismatch: null,
      liveState: null,
      error: null,
    };

    if (!token || !serverRunning) {
      return base;
    }

    const client = new SatisfactoryApiClient({
      host: '127.0.0.1',
      port: apiPort,
      token,
      expectedCertFingerprint: certFingerprint,
      timeoutMs: 4000,
    });

    try {
      const { state, certFingerprint: observedFp } = await client.queryServerState();
      if (!certFingerprint && observedFp) {
        db.updateInstance(inst.id, {
          config: { ...inst.config, SATISFACTORY_CERT_FINGERPRINT: observedFp },
        });
      }
      return {
        ...base,
        certFingerprint: certFingerprint ?? observedFp,
        reachable: true,
        liveState: state,
      };
    } catch (err) {
      if (err instanceof SatisfactoryCertMismatchError) {
        return {
          ...base,
          certMismatch: {
            expected: err.expectedFingerprint,
            received: err.receivedFingerprint,
          },
          error: err.message,
        };
      }
      return {
        ...base,
        error: err instanceof Error ? err.message : 'Satisfactory HTTPS API is unreachable.',
      };
    }
  });

  app.post('/api/instances/:id/satisfactory/pair', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory API pairing is only available for Satisfactory instances.' });
    }
    const parsed = SatisfactoryPairInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid pairing request.' });
    }

    const apiPort = inst.ports.game ?? 7777;
    const existingFp = String(inst.config.SATISFACTORY_CERT_FINGERPRINT ?? '').trim() || null;
    const trustNewCertificate = parsed.data.trustNewCertificate !== false;

    const client = new SatisfactoryApiClient({
      host: '127.0.0.1',
      port: apiPort,
      expectedCertFingerprint: trustNewCertificate ? null : existingFp,
      timeoutMs: 8000,
    });

    try {
      let authToken = '';
      let pinnedFp: string | null = existingFp;

      if (parsed.data.mode === 'password') {
        const login = await client.passwordLogin(parsed.data.password!.trim(), { trustNewCertificate });
        authToken = login.authenticationToken;
        pinnedFp = login.certFingerprint ?? pinnedFp;
      } else {
        const candidateToken = parsed.data.token!.trim();
        const verified = await client.verifyAuthenticationToken(candidateToken, { trustNewCertificate });
        if (!verified.valid) {
          return reply.status(401).send({ error: 'Satisfactory server rejected the provided API token.' });
        }
        authToken = candidateToken;
        pinnedFp = verified.certFingerprint ?? pinnedFp;
      }

      const nextConfig: Record<string, string | number | boolean> = {
        ...inst.config,
        SATISFACTORY_API_TOKEN: authToken,
        SATISFACTORY_CERT_FINGERPRINT: pinnedFp ?? '',
      };
      const updated = db.updateInstance(inst.id, { config: nextConfig }) ?? inst;
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_pair',
        instanceId: inst.id,
        details: `Paired Satisfactory HTTPS API via ${parsed.data.mode}${pinnedFp ? ` (TLS SHA-256 ${pinnedFp.slice(0, 17)}...)` : ''}`,
      });

      const pairedClient = new SatisfactoryApiClient({
        host: '127.0.0.1',
        port: apiPort,
        token: authToken,
        expectedCertFingerprint: pinnedFp,
        timeoutMs: 5000,
      });
      const stateRes = await pairedClient.queryServerState().catch(() => null);

      const response: SatisfactoryApiStatusResponse = {
        paired: true,
        tokenPreview: maskSecretPreview(authToken),
        certFingerprint: pinnedFp,
        branch: resolveSatisfactoryBranch(updated),
        apiPort,
        serverRunning: updated.status === 'running',
        reachable: Boolean(stateRes),
        certMismatch: null,
        liveState: stateRes?.state ?? null,
        error: null,
      };
      return response;
    } catch (err) {
      if (err instanceof SatisfactoryCertMismatchError) {
        return reply.status(409).send({
          error: err.message,
          certMismatch: {
            expected: err.expectedFingerprint,
            received: err.receivedFingerprint,
          },
        });
      }
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Satisfactory API pairing failed.' });
    }
  });

  app.delete('/api/instances/:id/satisfactory/pair', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory API pairing is only available for Satisfactory instances.' });
    }
    const nextConfig = { ...inst.config };
    delete nextConfig.SATISFACTORY_API_TOKEN;
    delete nextConfig.SATISFACTORY_CERT_FINGERPRINT;
    db.updateInstance(inst.id, { config: nextConfig });
    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.satisfactory_unpair',
      instanceId: inst.id,
      details: 'Cleared Satisfactory HTTPS API token & pinned certificate fingerprint',
    });
    return { ok: true };
  });

  app.get('/api/instances/:id/satisfactory/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory settings are only available for Satisfactory instances.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    return satisfactorySettings.read(serverDir, inst);
  });

  app.put('/api/instances/:id/satisfactory/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory settings are only available for Satisfactory instances.' });
    }
    const parsed = SatisfactorySettingsUpdateInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid Satisfactory settings.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const { response, configPatch } = await satisfactorySettings.write(serverDir, inst, parsed.data);
      db.updateInstance(inst.id, {
        config: {
          ...inst.config,
          ...configPatch,
        },
      });
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_settings',
        instanceId: inst.id,
        details: `Updated Satisfactory Server Settings & AGS (${response.source})`,
      });
      if (parsed.data.restartAfterSave && inst.status === 'running') {
        await orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = orchestrator.getInstance(inst.id) ?? inst;
        return { ...(await satisfactorySettings.read(serverDir, refreshed)), restarted: true };
      }
      return { ...response, restarted: false };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to save Satisfactory settings.' });
    }
  });

  app.get('/api/instances/:id/satisfactory/saves', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    return satisfactorySaves.listSaves(serverDir, inst);
  });

  app.post('/api/instances/:id/satisfactory/saves/upload', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
    }
    const q = (req.query ?? {}) as { filename?: string; loadImmediately?: string; enableAgs?: string };
    const filename = String(q.filename ?? '').trim();
    if (!filename) {
      return reply.status(400).send({ error: 'Query parameter "filename" is required.' });
    }
    const buffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buffer) {
      return reply.status(400).send({ error: 'Binary upload body (application/octet-stream) is required.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const result = await satisfactorySaves.uploadSave(serverDir, inst, filename, buffer, {
        loadImmediately: q.loadImmediately === 'true',
        enableAdvancedGameSettings: q.enableAgs === 'true',
      });
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_save_upload',
        instanceId: inst.id,
        details: `Uploaded Satisfactory save ${result.uploaded.filename} (${result.uploaded.sizeBytes} bytes)${result.backupFile ? ` [backed up previous to ${result.backupFile}]` : ''}`,
      });
      const saves = await satisfactorySaves.listSaves(serverDir, inst);
      return { ...result, saves };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to upload .sav file.' });
    }
  });

  app.get('/api/instances/:id/satisfactory/saves/:name/download', { preHandler: requireAuth }, async (req, reply) => {
    const { id, name } = req.params as { id: string; name: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const { filename, buffer } = await satisfactorySaves.downloadSave(serverDir, inst, name);
      reply.header('Content-Type', 'application/octet-stream');
      reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      return reply.send(buffer);
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : 'Save not found' });
    }
  });

  app.post('/api/instances/:id/satisfactory/saves/create', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
    }
    const parsed = SatisfactoryCreateSaveInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid save name.' });
    }
    try {
      const created = await satisfactorySaves.createNamedSave(inst, parsed.data.saveName);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_save_create',
        instanceId: inst.id,
        details: `Triggered Satisfactory named save "${created.saveName}"`,
      });
      const serverDir = orchestrator.getServerContentDir(inst);
      const saves = await satisfactorySaves.listSaves(serverDir, inst);
      return { created, saves };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to create named save.' });
    }
  });

  app.post('/api/instances/:id/satisfactory/saves/:name/load', { preHandler: requireAuth }, async (req, reply) => {
    const { id, name } = req.params as { id: string; name: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Satisfactory save manager is only available for Satisfactory instances.' });
    }
    const parsed = SatisfactoryLoadSaveInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid load request.' });
    }
    try {
      const loaded = await satisfactorySaves.loadSave(inst, name, parsed.data.enableAdvancedGameSettings);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_save_load',
        instanceId: inst.id,
        details: `Loaded Satisfactory save "${loaded.saveName}" via HTTPS API`,
      });
      const serverDir = orchestrator.getServerContentDir(inst);
      const saves = await satisfactorySaves.listSaves(serverDir, inst);
      return { loaded, saves };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to load save.' });
    }
  });

  app.post('/api/instances/:id/satisfactory/branch', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'satisfactory') {
      return reply.status(400).send({ error: 'Steam branch switching is only available for Satisfactory instances.' });
    }
    const parsed = SatisfactoryBranchSwitchInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid branch selection.' });
    }

    const previousBranch = resolveSatisfactoryBranch(inst);
    const targetBranch = parsed.data.branch;
    const isDowngrade = previousBranch === 'experimental' && targetBranch === 'public';

    if (isDowngrade && !parsed.data.confirmDowngrade) {
      return reply.status(400).send({
        error:
          'Downgrading from Experimental to Stable (public) can cause save incompatibility with newer Experimental saves. Confirm downgrade to proceed (an automatic world backup will be created first).',
      });
    }

    try {
      // Persist target branch BEFORE running SteamCMD update so updateSteamCmdServer passes the right -beta flag
      db.updateInstance(inst.id, {
        config: {
          ...inst.config,
          STEAM_BRANCH: targetBranch,
          EXPERIMENTAL: targetBranch === 'experimental',
        },
      });

      const updateResult = await orchestrator.updateInstance(
        inst.id,
        {
          createBackup: true, // Mandatory pre-switch world backup (#117)
          restartIfRunning: parsed.data.restartIfRunning !== false,
        },
        req.authUser?.username || 'admin'
      );

      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.satisfactory_branch_switch',
        instanceId: inst.id,
        details: `Switched Satisfactory Steam branch ${previousBranch} -> ${targetBranch} (backup: ${updateResult.backupCreated ?? 'created'})`,
      });

      return {
        ok: true,
        previousBranch,
        branch: targetBranch,
        backupCreated: updateResult.backupCreated ?? '',
        restarted: updateResult.restarted,
        summary: `Switched Satisfactory to "${targetBranch}" branch (pre-switch backup: ${updateResult.backupCreated ?? 'saved'}).`,
      };
    } catch (err) {
      // Roll back branch metadata on failure
      db.updateInstance(inst.id, {
        config: {
          ...inst.config,
          STEAM_BRANCH: previousBranch,
          EXPERIMENTAL: previousBranch === 'experimental',
        },
      });
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to switch Steam branch.' });
    }
  });

  // --- Palworld Deep Integration Routes (v1.8.2: #118, #119, #120) ---

  app.get('/api/instances/:id/palworld/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'PalWorldSettings.ini editor is only available for Palworld instances.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    return palworldSettings.read(serverDir, inst);
  });

  app.put('/api/instances/:id/palworld/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'PalWorldSettings.ini editor is only available for Palworld instances.' });
    }
    const parsed = PalworldSettingsUpdateInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid Palworld settings.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const response = palworldSettings.write(serverDir, inst, parsed.data);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.palworld_settings',
        instanceId: inst.id,
        details: `Updated PalWorldSettings.ini${parsed.data.preset ? ` (preset: ${parsed.data.preset})` : ''}${parsed.data.restartAfterSave ? ' (with restart)' : ''}`,
      });
      if (parsed.data.restartAfterSave && inst.status === 'running') {
        await orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = orchestrator.getInstance(inst.id) ?? inst;
        return { ...palworldSettings.read(serverDir, refreshed), restarted: true };
      }
      return { ...response, restarted: false };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to save PalWorldSettings.ini.' });
    }
  });

  const getPalworldRestOpts = (inst: { ports: Record<string, number>; config: Record<string, string | number | boolean> }) => ({
    host: '127.0.0.1',
    port: inst.ports.rest ?? 8212,
    username: 'admin',
    password: String(inst.config.ADMIN_PASSWORD ?? ''),
    fetchImpl,
  });

  app.get('/api/instances/:id/palworld/live', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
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

  app.post('/api/instances/:id/palworld/announce', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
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
      db.addAuditLog({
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

  app.post('/api/instances/:id/palworld/kick', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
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
      db.addAuditLog({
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

  app.post('/api/instances/:id/palworld/ban', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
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
      db.addAuditLog({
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

  app.post('/api/instances/:id/palworld/save', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld REST controls are only available for Palworld instances.' });
    }
    try {
      await savePalworldRest(getPalworldRestOpts(inst));
      db.addAuditLog({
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

  app.post('/api/instances/:id/palworld/shutdown', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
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
      db.addAuditLog({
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

  app.get('/api/instances/:id/palworld/saves/local', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld save import is only available for Palworld instances.' });
    }
    const settings = db.getSettings(config.publicHost);
    const serverDir = orchestrator.getServerContentDir(inst);
    return palworldSaves.scanLocalCoopSaves(serverDir, {
      localAppDataOverride: palworldLocalAppDataOverride,
      hostLockdownActive: Boolean(settings.lockHostFsBrowsing),
    });
  });

  app.post('/api/instances/:id/palworld/saves/import', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'palworld') {
      return reply.status(400).send({ error: 'Palworld save import is only available for Palworld instances.' });
    }
    const parsed = PalworldImportSaveInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid save import request.' });
    }
    const settings = db.getSettings(config.publicHost);
    if (settings.lockHostFsBrowsing && !isPathInsideDir(config.dataDir, parsed.data.sourcePath)) {
      return reply.status(403).send({
        error:
          'Host Lockdown is enabled: importing from host folders outside ServerForge data directory is blocked. Upload a .zip of your save folder instead.',
      });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const result = palworldSaves.importFromFolder(serverDir, parsed.data.sourcePath, {
        dedicatedServerName: parsed.data.dedicatedServerName,
      });
      db.addAuditLog({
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

  app.post('/api/instances/:id/palworld/saves/import-zip', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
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
      const serverDir = orchestrator.getServerContentDir(inst);
      const result = palworldSaves.importFromZip(serverDir, buffer, {
        dedicatedServerName: q.dedicatedServerName,
        originalFilename: q.filename,
      });
      db.addAuditLog({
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

  // --- ARK: Survival Ascended Deep Integration Routes (v1.8.2: #124, #125, #126) ---

  app.get('/api/instances/:id/ark/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply.status(400).send({ error: 'ARK: ASA settings are only available for ARK: Survival Ascended instances.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    const preview = buildArkAsaLaunchArgs(inst, { dataDir: config.dataDir, createClusterDir: false });
    return arkSettings.read(serverDir, inst, config.dataDir, preview);
  });

  app.put('/api/instances/:id/ark/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply.status(400).send({ error: 'ARK: ASA settings are only available for ARK: Survival Ascended instances.' });
    }
    const parsed = ArkSettingsUpdateInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]?.message || 'Invalid ARK: ASA settings.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const { response, configPatch } = arkSettings.write(
        serverDir,
        inst,
        config.dataDir,
        parsed.data,
        (nextInst) => buildArkAsaLaunchArgs(nextInst, { dataDir: config.dataDir, createClusterDir: false })
      );
      if (Object.keys(configPatch).length > 0) {
        db.updateInstance(inst.id, {
          config: {
            ...inst.config,
            ...configPatch,
          },
        });
      }
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.ark_settings',
        instanceId: inst.id,
        details: `Updated ARK: ASA INI settings${parsed.data.map ? ` (map: ${parsed.data.map})` : ''}${parsed.data.clusterId !== undefined ? ` (cluster: ${parsed.data.clusterId || 'none'})` : ''}`,
      });
      if (parsed.data.restartAfterSave && inst.status === 'running') {
        await orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
        const refreshed = orchestrator.getInstance(inst.id) ?? inst;
        const refreshedPreview = buildArkAsaLaunchArgs(refreshed, { dataDir: config.dataDir, createClusterDir: false });
        return { ...arkSettings.read(serverDir, refreshed, config.dataDir, refreshedPreview), restarted: true };
      }
      return { ...response, restarted: false };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to save ARK: ASA settings.' });
    }
  });

  app.get('/api/instances/:id/ark/clusters', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply.status(400).send({ error: 'ARK cluster listing is only available for ARK: Survival Ascended instances.' });
    }
    const allInstances = db.listInstances();
    return { clusters: arkSettings.listClusters(allInstances, config.dataDir) };
  });

  app.get('/api/instances/:id/ark/mods', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply.status(400).send({ error: 'ARK: ASA mod manager is only available for ARK: Survival Ascended instances.' });
    }

    const modIds = normalizeArkModIds(String(inst.config.MOD_IDS ?? ''));
    const autoManagedMods = Boolean(inst.config.AUTO_MANAGED_MODS);
    const cfKey = getEffectiveCurseForgeKey();
    const hasCurseForgeApiKey = Boolean(cfKey);

    let metaById = new Map<number, { name: string; summary: string; logoUrl: string | null; websiteUrl: string; downloadCount: number }>();
    if (hasCurseForgeApiKey && modIds.length > 0) {
      try {
        const fetched = await curseforge.getArkModsByIds(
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

  app.put('/api/instances/:id/ark/mods', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'ark-survival-ascended') {
      return reply.status(400).send({ error: 'ARK: ASA mod manager is only available for ARK: Survival Ascended instances.' });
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

    db.updateInstance(inst.id, {
      config: {
        ...inst.config,
        MOD_IDS: nextMods.join(','),
        AUTO_MANAGED_MODS: nextAutoManaged,
      },
    });

    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.ark_mods',
      instanceId: inst.id,
      details: `Updated ARK: ASA mods (${nextMods.length} mod(s), automanagedmods=${nextAutoManaged})`,
    });

    if (parsed.data.restartAfterSave && inst.status === 'running') {
      await orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
    }

    const cfKey = getEffectiveCurseForgeKey();
    const hasCurseForgeApiKey = Boolean(cfKey);
    let metaById = new Map<number, { name: string; summary: string; logoUrl: string | null; websiteUrl: string; downloadCount: number }>();
    if (hasCurseForgeApiKey && nextMods.length > 0) {
      try {
        metaById = await curseforge.getArkModsByIds(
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

  app.get('/api/ark/mods/search', { preHandler: requireAuth }, async (req, reply) => {
    const q = (req.query ?? {}) as { q?: string; pageSize?: string };
    const cfKey = getEffectiveCurseForgeKey();
    if (!cfKey) {
      return reply.status(400).send({
        error:
          'CurseForge API key is not configured. Add your free key in Settings to search CurseForge, or enter numeric Mod IDs manually below.',
      });
    }
    try {
      const results = await curseforge.searchArkMods(
        String(q.q ?? ''),
        cfKey,
        Number(q.pageSize ?? 15) || 15
      );
      return { query: String(q.q ?? ''), results };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'CurseForge ARK mod search failed.' });
    }
  });

  // --- Project Zomboid Steam Workshop Mod & Collection Routes ---

  app.post('/api/zomboid/workshop/resolve', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = ZomboidResolveWorkshopRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: parsed.error.issues[0]?.message || 'Invalid Steam Workshop URL or ID.' });
    }
    try {
      return await zomboidWorkshop.resolveWorkshopInput(parsed.data.input);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to resolve Steam Workshop collection or item.',
      });
    }
  });

  app.get('/api/instances/:id/zomboid/mods', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'project-zomboid') {
      return reply.status(400).send({
        error: 'Project Zomboid Steam Workshop manager is only available for Project Zomboid instances.',
      });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    return zomboidWorkshop.getInstanceMods(inst, serverDir);
  });

  app.post('/api/instances/:id/zomboid/mods/resolve', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'project-zomboid') {
      return reply.status(400).send({
        error: 'Project Zomboid Steam Workshop manager is only available for Project Zomboid instances.',
      });
    }
    const parsed = ZomboidResolveWorkshopRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: parsed.error.issues[0]?.message || 'Invalid Steam Workshop URL or ID.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    try {
      return await zomboidWorkshop.resolveWorkshopInput(parsed.data.input, serverDir);
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to resolve Steam Workshop collection or item.',
      });
    }
  });

  app.post('/api/instances/:id/zomboid/mods/fetch-missing', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'project-zomboid') {
      return reply.status(400).send({
        error: 'Project Zomboid Steam Workshop manager is only available for Project Zomboid instances.',
      });
    }
    const parsed = ZomboidFetchMissingRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: parsed.error.issues[0]?.message || 'Provide one or more numeric Workshop IDs.' });
    }
    const serverDir = orchestrator.getServerContentDir(inst);
    try {
      const result = await zomboidWorkshop.fetchMissingWorkshopItems(
        serverDir,
        config.toolsDir,
        parsed.data.workshopIds
      );
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.zomboid_mods_fetch',
        instanceId: inst.id,
        details: `Fetched ${result.fetchedIds.length} Workshop item(s) via SteamCMD (${Object.keys(result.resolved).length} resolved from mod.info)`,
      });
      return result;
    } catch (err) {
      return reply.status(500).send({
        error: err instanceof Error ? err.message : 'Failed to fetch Steam Workshop items via SteamCMD.',
      });
    }
  });

  app.put('/api/instances/:id/zomboid/mods', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (inst.gameId !== 'project-zomboid') {
      return reply.status(400).send({
        error: 'Project Zomboid Steam Workshop manager is only available for Project Zomboid instances.',
      });
    }
    const parsed = ZomboidUpdateModsRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: formatZodIssues('Invalid Project Zomboid mod payload', parsed.error.issues),
      });
    }

    const seenWorkshop = new Set<string>();
    const dedupedMods = parsed.data.mods.filter((m) => {
      if (seenWorkshop.has(m.workshopId)) return false;
      seenWorkshop.add(m.workshopId);
      return true;
    });

    const modFormat = parsed.data.modFormat;
    const workshopItems = dedupedMods.map((m) => m.workshopId).join(';');
    const activeSubModIds = dedupedMods.flatMap((m) =>
      m.subMods
        .filter((s) => s.enabled)
        .map((s) => normalizeZomboidModId(s.id))
        .filter(Boolean)
    );
    const formattedMods = formatZomboidModIds(activeSubModIds, modFormat);
    const cleanMaps = Array.from(
      new Set(
        parsed.data.mapFolders
          .map((m) => m.replace(/[\r\n]/g, '').trim())
          .filter((m) => Boolean(m) && m.toLowerCase() !== 'muldraugh, ky')
      )
    );

    const manifest = dedupedMods.map((m) => ({
      workshopId: m.workshopId,
      title: m.title,
      source: m.source,
      subMods: m.subMods.map((s) => ({
        id: normalizeZomboidModId(s.id),
        enabled: s.enabled,
        name: s.name ?? null,
        mapFolders: s.mapFolders ?? [],
      })),
      mapFolders: m.mapFolders ?? [],
    }));

    const updated = db.updateInstance(inst.id, {
      config: {
        ...inst.config,
        WORKSHOP_ITEMS: workshopItems,
        MOD_IDS: formattedMods,
        MOD_FORMAT: modFormat,
        MAP_FOLDERS: cleanMaps.join(';'),
        ZOMBOID_MOD_MANIFEST: JSON.stringify(manifest),
      },
    })!;

    const serverDir = orchestrator.getServerContentDir(updated);
    writeProjectZomboidServerIni(serverDir, updated);

    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'instance.zomboid_mods',
      instanceId: inst.id,
      details: `Updated Project Zomboid mods (${dedupedMods.length} Workshop item(s), ${activeSubModIds.length} active Mod ID(s), format=${modFormat})`,
    });

    let restarted = false;
    if (parsed.data.restartIfRunning && inst.status === 'running') {
      await orchestrator.restartInstance(inst.id, req.authUser?.username || 'admin');
      restarted = true;
    }

    const refreshed = orchestrator.getInstance(inst.id) ?? updated;
    const response = await zomboidWorkshop.getInstanceMods(refreshed, serverDir);
    return { ...response, restarted };
  });

  // --- Minecraft Server Loader Discovery & Safe Switcher Routes (Issue #127) ---

  app.get('/api/minecraft/loaders/versions', { preHandler: requireAuth }, async (req, reply) => {
    const q = req.query as { loader?: string; mcVersion?: string };
    const loader = parseMinecraftLoaderKind(q.loader);
    if (!loader) {
      return reply.status(400).send({
        error: 'Invalid loader parameter. Must be one of: VANILLA, PAPER, FABRIC, FORGE, NEOFORGE.',
      });
    }
    try {
      return await minecraftLoader.getLoaderVersions(loader, q.mcVersion);
    } catch (err) {
      return reply.status(502).send({
        error: err instanceof Error ? err.message : 'Failed to fetch Minecraft loader versions.',
      });
    }
  });

  app.post('/api/instances/:id/minecraft/loader/switch', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'Loader switching is only available for Minecraft instances.' });
    }
    const body = (req.body ?? {}) as {
      loader?: string;
      mcVersion?: string;
      loaderVersion?: string;
      createBackup?: boolean;
    };
    const loader = parseMinecraftLoaderKind(body.loader);
    if (!loader) {
      return reply.status(400).send({
        error: 'Invalid loader. Must be one of: VANILLA, PAPER, FABRIC, FORGE, NEOFORGE.',
      });
    }
    const mcVersion = (body.mcVersion ?? '').trim();
    if (!mcVersion) {
      return reply.status(400).send({ error: 'mcVersion is required.' });
    }
    try {
      const result = await orchestrator.switchMinecraftLoader(
        inst.id,
        {
          loader,
          mcVersion,
          loaderVersion: body.loaderVersion?.trim() || undefined,
          createBackup: body.createBackup,
        },
        req.authUser?.username || 'admin'
      );
      return {
        ...result,
        instance: {
          ...result.instance,
          config: secretVault.sanitizeInstanceConfigForApi(result.instance.config),
        },
      };
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to switch Minecraft loader.',
      });
    }
  });

  // --- Modrinth & Minecraft Mods / Plugins / Datapacks Manager Routes (Issues #14, #128) ---

  app.get('/api/modrinth/search', { preHandler: requireAuth }, async (req, reply) => {
    const q = req.query as {
      q?: string;
      type?: 'modpack' | 'mod' | 'plugin' | 'datapack';
      loader?: string;
      version?: string;
      limit?: string;
    };
    const projectType =
      q.type === 'modpack' || q.type === 'plugin' || q.type === 'datapack' ? q.type : 'mod';
    try {
      const results = await modrinth.searchProjects({
        query: q.q ?? '',
        projectType,
        loader: q.loader,
        gameVersion: q.version,
        limit: q.limit ? Number(q.limit) : 15,
      });
      return { results };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Modrinth search failed' });
    }
  });

  app.get('/api/modrinth/projects/:projectId/versions', { preHandler: requireAuth }, async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const q = req.query as { loader?: string; version?: string };
    try {
      const versions = await modrinth.getProjectVersions(projectId, {
        loader: q.loader,
        gameVersion: q.version,
      });
      return { versions };
    } catch (err) {
      return reply.status(502).send({ error: err instanceof Error ? err.message : 'Failed to load Modrinth versions' });
    }
  });

  app.get('/api/instances/:id/addons', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const serverDir = orchestrator.getServerContentDir(inst);
    return modrinth.listInstalledAddons(serverDir, inst);
  });

  app.post('/api/instances/:id/addons/install', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const body = (req.body ?? {}) as {
      projectId?: string;
      versionId?: string;
      folder?: 'mods' | 'plugins' | 'datapacks';
      loader?: string;
      gameVersion?: string;
    };
    if (!body.projectId?.trim()) {
      return reply.status(400).send({ error: 'projectId is required.' });
    }
    if (body.folder && body.folder !== 'mods' && body.folder !== 'plugins' && body.folder !== 'datapacks') {
      return reply.status(400).send({ error: 'folder must be "mods", "plugins", or "datapacks".' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const result = await modrinth.installAddonWithDependencies(serverDir, inst, {
        projectId: body.projectId.trim(),
        versionId: body.versionId?.trim() || undefined,
        folder: body.folder,
        loader: body.loader,
        gameVersion: body.gameVersion,
      });
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.addon_install',
        instanceId: inst.id,
        details: `Installed ${result.installed.map((i) => i.filename).join(', ')}`,
      });
      return { ok: true, ...result };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Addon install failed' });
    }
  });

  app.post('/api/instances/:id/addons/toggle', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const body = (req.body ?? {}) as { filename?: string; folder?: 'mods' | 'plugins' | 'datapacks' };
    if (
      !body.filename ||
      (body.folder !== 'mods' && body.folder !== 'plugins' && body.folder !== 'datapacks')
    ) {
      return reply.status(400).send({ error: 'filename and folder ("mods" | "plugins" | "datapacks") are required.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const res = modrinth.toggleAddon(serverDir, body.folder, body.filename);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.addon_toggle',
        instanceId: inst.id,
        details: `${res.enabled ? 'Enabled' : 'Disabled'} ${body.folder}/${res.filename}`,
      });
      return { ok: true, ...res };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Toggle failed' });
    }
  });

  app.delete('/api/instances/:id/addons', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const q = req.query as { filename?: string; folder?: 'mods' | 'plugins' | 'datapacks' };
    if (
      !q.filename ||
      (q.folder !== 'mods' && q.folder !== 'plugins' && q.folder !== 'datapacks')
    ) {
      return reply.status(400).send({ error: 'filename and folder query params are required.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      modrinth.removeAddon(serverDir, q.folder, q.filename);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.addon_delete',
        instanceId: inst.id,
        details: `Removed ${q.folder}/${q.filename}`,
      });
      return { ok: true };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Remove failed' });
    }
  });

  app.post('/api/instances/:id/addons/datapacks/upload', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { filename = '' } = req.query as { filename?: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'Datapack upload is only available for Minecraft instances.' });
    }
    const cleanFilename = filename.trim();
    if (!cleanFilename) {
      return reply.status(400).send({ error: 'filename query parameter is required.' });
    }
    const settings = db.getSettings(config.publicHost);
    if (settings.blockExecutableUploads && !cleanFilename.toLowerCase().endsWith('.zip')) {
      // Let fileService enforce Host Lockdown executable blocking (403) before extension check if executable
      const rawBody = req.body;
      const buffer = Buffer.isBuffer(rawBody) ? rawBody : typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : null;
      if (buffer) {
        try {
          const serverDir = orchestrator.getServerContentDir(inst);
          const { datapacksRelDir } = resolveWorldDatapacksDir(serverDir);
          fileService.uploadFile(serverDir, datapacksRelDir, cleanFilename, buffer, { blockExecutables: true });
        } catch (err) {
          return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Upload blocked' });
        }
      }
    }
    if (!cleanFilename.toLowerCase().endsWith('.zip')) {
      return reply.status(400).send({ error: 'Datapacks must be uploaded as .zip archives.' });
    }
    const rawBody = req.body;
    const buffer = Buffer.isBuffer(rawBody)
      ? rawBody
      : typeof rawBody === 'string'
        ? Buffer.from(rawBody, 'utf8')
        : null;
    if (!buffer) {
      return reply.status(400).send({ error: 'Binary upload body (application/octet-stream) is required.' });
    }
    try {
      const serverDir = orchestrator.getServerContentDir(inst);
      const { datapacksRelDir } = resolveWorldDatapacksDir(serverDir);
      const entry = fileService.uploadFile(serverDir, datapacksRelDir, cleanFilename, buffer, {
        blockExecutables: settings.blockExecutableUploads,
      });
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'instance.datapack_upload',
        instanceId: inst.id,
        details: `Uploaded datapack ${entry.path} (${entry.sizeBytes} bytes)`,
      });
      return reply.status(201).send(entry);
    } catch (err) {
      return reply.status(mapFileErrorStatus(err)).send({ error: err instanceof Error ? err.message : 'Datapack upload failed' });
    }
  });

  app.get('/api/instances/:id/addons/updates', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const serverDir = orchestrator.getServerContentDir(inst);
    const updates = await modrinth.checkAddonUpdates(serverDir, inst);
    return { updates };
  });

  // --- Custom / Private Minecraft Modpack Upload & Apply Routes ---

  const mapCustomModpackErrorStatus = (err: unknown): number => {
    if (err instanceof CustomModpackTooLargeError) return 413;
    if (err instanceof CustomModpackSecurityError) return 403;
    if (err instanceof GuardrailError) return 409;
    if (err instanceof CustomModpackValidationError) return 400;
    return 400;
  };

  app.get('/api/instances/:id/custom-modpack', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    if (!isMinecraftInstance(inst)) {
      return reply.status(400).send({ error: 'Custom modpack management is only available for Minecraft instances.' });
    }
    const settings = db.getSettings(config.publicHost);
    return {
      installed: orchestrator.getInstanceCustomModpackInfo(inst.id),
      maxModpackUploadMb: settings.maxModpackUploadMb,
    };
  });

  app.delete('/api/uploads/modpack/:uploadId', { preHandler: requireAuth }, async (req, reply) => {
    const { uploadId } = req.params as { uploadId: string };
    try {
      const stagingRoot = getStagedModpacksDir(config.dataDir);
      const removed = deleteStagedModpack(uploadId, stagingRoot);
      return { ok: true, removed };
    } catch (err) {
      return reply
        .status(mapCustomModpackErrorStatus(err))
        .send({ error: err instanceof Error ? err.message : 'Failed to delete staged upload' });
    }
  });

  // Encapsulated streaming upload plugin so multi-GB modpack ZIPs stream directly to disk
  // without buffering in RAM or raising the 100 MB limit on regular file endpoints.
  const MAX_POSSIBLE_MODPACK_BYTES = 16384 * 1024 * 1024;
  await app.register(async (uploadScope) => {
    uploadScope.removeContentTypeParser('application/octet-stream');
    uploadScope.addContentTypeParser(
      ['application/octet-stream', 'application/zip', 'application/x-zip-compressed'],
      { bodyLimit: MAX_POSSIBLE_MODPACK_BYTES },
      (_req, payload, done) => {
        done(null, payload);
      }
    );

    uploadScope.post(
      '/api/uploads/modpack',
      { preHandler: requireAuth, bodyLimit: MAX_POSSIBLE_MODPACK_BYTES },
      async (req, reply) => {
        const { filename = 'custom-modpack.zip' } = req.query as { filename?: string };
        const stream = req.body as Readable | undefined;
        if (!stream || typeof stream.on !== 'function') {
          return reply
            .status(400)
            .send({ error: 'Binary ZIP upload stream (application/octet-stream or application/zip) is required.' });
        }

        const settings = db.getSettings(config.publicHost);
        const maxMb = settings.maxModpackUploadMb;
        const maxBytes = maxMb * 1024 * 1024;
        const contentLenHeader = req.headers['content-length'];
        const declaredLen = contentLenHeader ? Number.parseInt(String(contentLenHeader), 10) : NaN;
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          stream.resume();
          return reply.status(413).send({
            error: `Modpack upload (${Math.ceil(declaredLen / (1024 * 1024))} MB) exceeds the configured ${maxMb} MB limit. You can raise this limit in Settings -> General & Guardrails.`,
          });
        }

        try {
          const stagingRoot = getStagedModpacksDir(config.dataDir);
          const result = await stageModpackStream(stream, filename, stagingRoot, maxMb);
          db.addAuditLog({
            actor: req.authUser?.username || 'admin',
            source: 'web',
            action: 'modpack.stage_upload',
            details: `Staged custom modpack "${result.filename}" (${result.layout}, ${result.modCount} mod JAR(s), ${Math.round(result.sizeBytes / (1024 * 1024))} MB)`,
          });
          return reply.status(201).send(result);
        } catch (err) {
          return reply
            .status(mapCustomModpackErrorStatus(err))
            .send({ error: err instanceof Error ? err.message : 'Custom modpack upload failed' });
        }
      }
    );

    uploadScope.post(
      '/api/instances/:id/custom-modpack/apply',
      { preHandler: requireAuth, bodyLimit: MAX_POSSIBLE_MODPACK_BYTES },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        const { filename = 'custom-modpack.zip', mode = 'replace' } = req.query as {
          filename?: string;
          mode?: string;
        };
        const stream = req.body as Readable | undefined;
        const drainStream = () => {
          if (stream && typeof stream.resume === 'function') stream.resume();
        };

        const inst = orchestrator.getInstance(id);
        if (!inst) {
          drainStream();
          return reply.status(404).send({ error: 'Instance not found' });
        }
        if (!isMinecraftInstance(inst)) {
          drainStream();
          return reply
            .status(400)
            .send({ error: 'Custom modpack ZIP installation is only available for Minecraft instances.' });
        }
        if (inst.status === 'running' || inst.status === 'starting' || inst.status === 'installing') {
          drainStream();
          return reply
            .status(409)
            .send({ error: 'Stop the server before installing or updating a custom modpack ZIP.' });
        }
        if (!stream || typeof stream.on !== 'function') {
          return reply
            .status(400)
            .send({ error: 'Binary ZIP upload stream (application/octet-stream or application/zip) is required.' });
        }

        const applyMode = mode === 'merge' ? 'merge' : 'replace';
        let cleanFilename: string;
        try {
          cleanFilename = sanitizeModpackFilename(filename);
        } catch (err) {
          drainStream();
          return reply
            .status(400)
            .send({ error: err instanceof Error ? err.message : 'Invalid filename.' });
        }
        if (!cleanFilename.toLowerCase().endsWith('.zip')) {
          drainStream();
          return reply.status(400).send({ error: 'Custom modpacks must be uploaded as .zip archives.' });
        }

        const settings = db.getSettings(config.publicHost);
        const maxMb = settings.maxModpackUploadMb;
        const maxBytes = maxMb * 1024 * 1024;
        const contentLenHeader = req.headers['content-length'];
        const declaredLen = contentLenHeader ? Number.parseInt(String(contentLenHeader), 10) : NaN;
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          drainStream();
          return reply.status(413).send({
            error: `Modpack upload (${Math.ceil(declaredLen / (1024 * 1024))} MB) exceeds the configured ${maxMb} MB limit. You can raise this limit in Settings -> General & Guardrails.`,
          });
        }

        const tmpDir = path.join(config.dataDir, 'tmp');
        fs.mkdirSync(tmpDir, { recursive: true });
        const tmpZip = path.join(tmpDir, `apply-modpack-${crypto.randomUUID()}.zip`);

        try {
          await streamZipUploadToDisk(stream, tmpZip, maxBytes, maxMb);
          const result = await orchestrator.applyCustomModpackToInstance(
            inst.id,
            tmpZip,
            cleanFilename,
            applyMode,
            req.authUser?.username || 'admin'
          );
          return reply.status(200).send(result);
        } catch (err) {
          return reply
            .status(mapCustomModpackErrorStatus(err))
            .send({ error: err instanceof Error ? err.message : 'Failed to apply custom modpack ZIP' });
        } finally {
          fs.rmSync(tmpZip, { force: true });
        }
      }
    );
  });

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

  // --- Diagnostics & Console Log Download Routes ---

  app.get('/api/instances/:id/logs/download', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    const text = orchestrator.logs.getFormattedText(inst.id);
    const safeSlug = inst.slug.replace(/[^a-zA-Z0-9._-]/g, '-');
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${safeSlug}-console.log"`);
    return reply.send(text || '(No console output recorded yet)\n');
  });

  app.get('/api/instances/:id/debug-report', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inst = orchestrator.getInstance(id);
    if (!inst) return reply.status(404).send({ error: 'Instance not found' });
    return diagnostics.buildInstanceDebugReport(inst);
  });

  app.get('/api/diagnostics/logs', { preHandler: requireAuth }, async (req) => {
    const q = req.query as { level?: string; limit?: string };
    const level =
      q.level === 'error' || q.level === 'warn' || q.level === 'info' ? (q.level as DiagnosticLevel) : undefined;
    const limit = q.limit ? Number(q.limit) : 100;
    return diagnostics.listLogs({ level, limit: Number.isFinite(limit) ? limit : 100 });
  });

  app.delete('/api/diagnostics/logs', { preHandler: requireAuth }, async (req) => {
    diagnostics.clearLogs();
    db.addAuditLog({
      actor: req.authUser?.username || 'admin',
      source: 'web',
      action: 'diagnostics.clear',
      instanceId: null,
      details: 'Cleared backend diagnostic logs',
    });
    return { ok: true };
  });

  app.get('/api/diagnostics/report', { preHandler: requireAuth }, async () => {
    return diagnostics.buildSystemReport();
  });

  app.post('/api/diagnostics/bug-report/preview', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as Partial<import('@serverforge/shared').BugReportInput> | undefined;
    if (!body?.title?.trim()) {
      return reply.status(400).send({ error: 'A short bug title is required.' });
    }
    return diagnostics.buildBugReport({
      title: body.title.trim(),
      category: body.category ?? 'other',
      description: body.description ?? '',
      stepsToReproduce: body.stepsToReproduce,
      instanceId: body.instanceId ?? null,
      includeDiagnostics: body.includeDiagnostics !== false,
    });
  });

  app.post('/api/diagnostics/bug-report/submit', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as Partial<import('@serverforge/shared').BugReportInput> | undefined;
    if (!body?.title?.trim()) {
      return reply.status(400).send({ error: 'A short bug title is required.' });
    }
    try {
      const result = await diagnostics.submitBugReportToGitHub(
        {
          title: body.title.trim(),
          category: body.category ?? 'other',
          description: body.description ?? '',
          stepsToReproduce: body.stepsToReproduce,
          instanceId: body.instanceId ?? null,
          includeDiagnostics: body.includeDiagnostics !== false,
        },
        fetchImpl
      );
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'diagnostics.bug_report_submitted',
        instanceId: body.instanceId ?? null,
        details: `Created GitHub issue #${result.issueNumber}: ${result.title}`,
      });
      return result;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to submit bug report to GitHub',
      });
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

  const wsClients = new Set<WsClient>();

  const broadcast = (event: WsServerEvent) => {
    const payload = JSON.stringify(event);
    for (const sock of wsClients) {
      if (sock.readyState === 1) {
        sock.send(payload);
      }
    }
  };

  // --- App Self-Updater Routes ---

  app.get('/api/updater/status', { preHandler: requireAuth }, async (req) => {
    const q = req.query as { refresh?: string };
    return updater.checkForUpdates(q.refresh === '1' || q.refresh === 'true');
  });

  app.get('/api/updater/releases', { preHandler: requireAuth }, async (req, reply) => {
    const q = req.query as { refresh?: string };
    try {
      return await updater.listReleases(q.refresh === '1' || q.refresh === 'true');
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Failed to fetch GitHub releases',
      });
    }
  });

  app.get('/api/updater/log', { preHandler: requireAuth }, async () => ({
    log: updater.getLastUpdateLog(),
  }));

  app.post('/api/updater/apply', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as
      | { resumeRunningServers?: boolean; targetTag?: string; dryRun?: boolean; warnPlayers?: boolean }
      | undefined;
    const resumeRunningServers = body?.resumeRunningServers ?? true;
    const targetTag = body?.targetTag?.trim() || undefined;
    const warnPlayers = body?.warnPlayers === true;
    const actor = req.authUser?.username || 'admin';

    const forceShutdown = async () => {
      // Hard exit timer ensures open browser HTTP/WS keep-alive sockets never block .exe swap
      const hardExit = setTimeout(() => process.exit(0), 2500);
      hardExit.unref?.();
      try {
        await close();
      } finally {
        process.exit(0);
      }
    };

    if (body?.dryRun) {
      try {
        const result = await updater.applyUpdate({
          resumeRunningServers,
          targetTag,
          dryRun: true,
          actor,
          onProgress: (ev) => broadcast({ type: 'updater:progress', ...ev }),
          onShutdownRequested: async () => {},
        });
        return { ok: true, restarting: false, ...result };
      } catch (err) {
        return reply.status(400).send({ error: err instanceof Error ? err.message : 'Update failed' });
      }
    }

    if (updater.isUpdating() || updateCountdowns.hasPendingAppUpdate()) {
      return reply.status(409).send({ error: 'An update or update countdown is already in progress.' });
    }

    let resolvedTargetVersion: string;
    const runningCount = orchestrator.listRunningInstances().length;

    if (targetTag) {
      try {
        const releases = await updater.listReleases(true);
        const cleanWanted = targetTag.replace(/^v/i, '');
        const match = releases.find(
          (r) =>
            r.tag.toLowerCase() === targetTag.toLowerCase() ||
            r.version.toLowerCase() === cleanWanted.toLowerCase()
        );
        if (!match) {
          return reply.status(404).send({ error: `Release "${targetTag}" was not found on GitHub.` });
        }
        const status = await updater.checkForUpdates(false);
        if (status.installMode === 'exe' && !match.hasExeAsset) {
          return reply.status(400).send({
            error: `Release ${match.tag} does not have a ServerForge.exe asset attached yet.`,
          });
        }
        resolvedTargetVersion = match.version;
      } catch (err) {
        return reply.status(400).send({
          error: err instanceof Error ? err.message : 'Unable to resolve target release',
        });
      }
    } else {
      const status = await updater.checkForUpdates(true);
      if (status.error) {
        return reply.status(400).send({ error: status.error });
      }
      if (!status.latestVersion) {
        if (status.pendingExeBuild && status.pendingVersion) {
          return reply.status(400).send({
            error: `Release v${status.pendingVersion} is still building ServerForge.exe on GitHub Actions. Try again shortly.`,
          });
        }
        return reply.status(400).send({ error: 'No GitHub Release found to update to.' });
      }
      if (status.installMode === 'exe' && !status.exeDownloadUrl) {
        return reply.status(400).send({ error: `Release v${status.latestVersion} has no ServerForge.exe asset.` });
      }
      resolvedTargetVersion = status.latestVersion;
    }

    const startApply = async () => {
      await updater.applyUpdate({
        resumeRunningServers,
        targetTag,
        dryRun: false,
        actor,
        onProgress: (ev) => broadcast({ type: 'updater:progress', ...ev }),
        onShutdownRequested: forceShutdown,
      });
    };

    if (warnPlayers && runningCount > 0) {
      try {
        const countdown = await updateCountdowns.scheduleCountdown({
          kind: 'app_update',
          targetVersion: resolvedTargetVersion,
          actor,
          resumeRunningServers,
          onExecute: startApply,
        });
        return reply.status(202).send({
          ok: true,
          accepted: true,
          restarting: false,
          scheduled: true,
          countdown,
          targetVersion: resolvedTargetVersion,
          rememberedServers: resumeRunningServers ? runningCount : 0,
        });
      } catch (err) {
        return reply.status(409).send({ error: err instanceof Error ? err.message : 'Countdown already active' });
      }
    }

    // Run download, server save/stop, and Windows EXE swap asynchronously while streaming progress over WebSocket
    void startApply().catch((err) => {
      console.error('[Updater] Background update failed:', err);
    });

    return reply.status(202).send({
      ok: true,
      accepted: true,
      restarting: true,
      scheduled: false,
      targetVersion: resolvedTargetVersion,
      rememberedServers: resumeRunningServers ? runningCount : 0,
    });
  });

  app.get('/api/updates/countdowns', { preHandler: requireAuth }, async () => ({
    countdowns: updateCountdowns.list(),
  }));

  app.post('/api/updates/countdowns/:id/cancel', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const cancelled = await updateCountdowns.cancel(id, req.authUser?.username || 'admin');
      return { ok: true, countdown: cancelled };
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : 'Countdown not found' });
    }
  });

  app.post('/api/updates/countdowns/:id/execute-now', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = updateCountdowns.getById(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Update countdown not found or already completed.' });
    }
    const actor = req.authUser?.username || 'admin';
    void updateCountdowns.executeNow(id, actor).catch((err) => {
      console.error('[UpdateCountdown] Early execution failed:', err);
    });
    return reply.status(202).send({ ok: true, executing: true, countdown: existing });
  });

  // --- Maintenance & Managed Daily PC Reboot Routes ---

  app.get('/api/maintenance/status', { preHandler: requireAuth }, async () => {
    return maintenance.getStatus();
  });

  app.post('/api/maintenance/reboot', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as
      | { resumeRunningServers?: boolean; reason?: string; extraInstanceIds?: unknown }
      | undefined;
    const extraInstanceIds = Array.isArray(body?.extraInstanceIds)
      ? body.extraInstanceIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined;
    try {
      const res = await maintenance.triggerRebootNow({
        resumeRunningServers: body?.resumeRunningServers ?? true,
        extraInstanceIds,
        actor: req.authUser?.username || 'admin',
        source: 'web',
        reason: body?.reason?.trim() || 'Manual reboot from Web Dashboard',
      });
      return { ok: true, rebooting: true, ...res };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Reboot failed' });
    }
  });

  app.get('/api/maintenance/inspect-reboots', { preHandler: requireAuth }, async () => {
    return maintenance.inspectWindowsAutoReboots();
  });

  app.post('/api/maintenance/disable-task', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { taskPath?: string; taskName?: string } | undefined;
    if (!body?.taskName) {
      return reply.status(400).send({ error: 'taskName is required.' });
    }
    try {
      await maintenance.disableWindowsScheduledTask(
        body.taskPath || '\\',
        body.taskName,
        req.authUser?.username || 'admin'
      );
      return { ok: true };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Could not disable task' });
    }
  });

  app.get('/api/maintenance/autostart', { preHandler: requireAuth }, async () => {
    return maintenance.getWindowsAutostartStatus();
  });

  app.post('/api/maintenance/autostart', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as
      | { enabled?: boolean; method?: 'logon_task' | 'startup_shortcut' }
      | undefined;
    if (typeof body?.enabled !== 'boolean') {
      return reply.status(400).send({ error: 'enabled (boolean) is required.' });
    }
    const method = body.method === 'startup_shortcut' ? 'startup_shortcut' : 'logon_task';
    try {
      return await maintenance.setWindowsAutostart(
        body.enabled,
        method,
        req.authUser?.username || 'admin'
      );
    } catch (err) {
      return reply
        .status(400)
        .send({ error: err instanceof Error ? err.message : 'Could not update Windows startup setting' });
    }
  });

  // --- CurseForge Modpack Search & Files Proxy Routes ---

  app.get('/api/curseforge/status', { preHandler: requireAuth }, async () => ({
    configured: Boolean(getEffectiveCurseForgeKey()),
  }));

  app.post('/api/curseforge/test', { preHandler: requireAuth }, async (req) => {
    const body = req.body as { apiKey?: string; saveOnSuccess?: boolean } | undefined;
    const keyToTest = body?.apiKey?.trim() ? body.apiKey : getEffectiveCurseForgeKey();
    const result = await curseforge.testApiKey(keyToTest);
    let saved = false;
    if (result.ok && body?.saveOnSuccess !== false && result.normalizedKey) {
      db.saveSettings({ curseforgeApiKey: result.normalizedKey }, config.publicHost);
      db.addAuditLog({
        actor: req.authUser?.username || 'admin',
        source: 'web',
        action: 'settings.curseforge_key_verified',
        instanceId: null,
        details: 'Verified and saved CurseForge Core API key',
      });
      saved = true;
    }
    return {
      ok: result.ok,
      message: result.message,
      normalizedKey: '',
      keyPreview: result.normalizedKey ? maskSecretPreview(result.normalizedKey) : '',
      saved,
    };
  });

  app.get('/api/curseforge/search', { preHandler: requireAuth }, async (req, reply) => {
    const q = req.query as { q?: string; limit?: string };
    try {
      const results = await curseforge.searchModpacks(
        q.q ?? '',
        getEffectiveCurseForgeKey(),
        Number(q.limit) || 12
      );
      return results;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'CurseForge search failed' });
    }
  });

  app.get('/api/curseforge/mods/:modId/files', { preHandler: requireAuth }, async (req, reply) => {
    const { modId } = req.params as { modId: string };
    const idNum = Number.parseInt(modId, 10);
    if (!Number.isFinite(idNum) || idNum <= 0) {
      return reply.status(400).send({ error: 'Invalid modId' });
    }
    try {
      const files = await curseforge.getModpackFiles(idNum, getEffectiveCurseForgeKey());
      return files;
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Could not fetch modpack versions' });
    }
  });

  app.get('/api/curseforge/mods/:modId/files/:fileId/download-url', { preHandler: requireAuth }, async (req, reply) => {
    const { modId, fileId } = req.params as { modId: string; fileId: string };
    try {
      const url = await curseforge.getServerPackDownloadUrl(
        Number.parseInt(modId, 10),
        Number.parseInt(fileId, 10),
        getEffectiveCurseForgeKey()
      );
      return { url };
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Failed to resolve download URL' });
    }
  });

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

  const syncSleepGuardState = () => {
    const settings = db.getSettings(config.publicHost);
    sleepGuard.sync(orchestrator.getRunningCount(), settings.sleepGuardEnabled);
  };

  orchestrator.on('console:line', (data) => {
    broadcast({ type: 'console:line', ...data });
  });
  orchestrator.on('instance:update', (instance) => {
    syncSleepGuardState();
    broadcast({
      type: 'instance:update',
      instance: withJoinInfo(instance),
    });
  });
  orchestrator.on('instance:deleted', (instanceId) => {
    syncSleepGuardState();
    broadcast({ type: 'instance:deleted', instanceId });
  });
  orchestrator.on('instance:crash', ({ instance, crash }) => {
    const settings = db.getSettings(config.publicHost);
    windowsToast.notify(
      'crash',
      `Server Crashed: ${instance.name}`,
      crash.halted
        ? `${instance.name} hit the crash-loop limit and was halted. Open ServerForge to inspect logs.`
        : `${instance.name} exited unexpectedly (code ${crash.exitCode ?? 'unknown'}).`,
      settings
    );
    broadcast({
      type: 'instance:crash',
      instanceId: instance.id,
      instanceName: instance.name,
      crash,
    });
  });
  orchestrator.on('lease:warning', ({ lease, instance, reason, minutesRemaining }) => {
    broadcast({
      type: 'lease:warning',
      lease,
      instanceName: instance.name,
      reason,
      minutesRemaining,
    });
  });

  maintenance.on('notice', (notice: { kind: 'warning' | 'deferred' | 'rebooting' | 'online'; message: string }) => {
    broadcast({ type: 'maintenance:notice', ...notice });
    const titleMap = {
      warning: 'Scheduled Maintenance Reboot Warning',
      deferred: 'Maintenance Reboot Deferred',
      rebooting: 'Server PC Rebooting',
      online: 'Server PC Back Online',
    };
    const colorMap = {
      warning: 0xf59e0b,
      deferred: 0x0ea5e9,
      rebooting: 0xef4444,
      online: 0x10b981,
    };
    if (notice.kind === 'warning' || notice.kind === 'rebooting') {
      const settings = db.getSettings(config.publicHost);
      windowsToast.notify('reboot_warning', titleMap[notice.kind], notice.message, settings);
    }
    discord.setMaintenanceBanner(notice.kind === 'online' ? null : notice.message);
    void discord.sendAdminNotice(
      'security_maintenance',
      {
        title: titleMap[notice.kind],
        description: notice.message,
        color: colorMap[notice.kind],
      },
      { reanchorAdminHub: notice.kind === 'online' }
    );
  });

  updateCountdowns.on('changed', (countdowns) => {
    broadcast({ type: 'update:countdowns', countdowns });
  });

  updateCountdowns.on('notice', (notice: UpdateCountdownNotice) => {
    const titleMap = {
      warning:
        notice.updateKind === 'app_update'
          ? 'Manual ServerForge Update Warning'
          : `Manual Server Update Warning (${notice.instanceName ?? 'Server'})`,
      executing:
        notice.updateKind === 'app_update'
          ? 'Applying ServerForge Update'
          : `Updating ${notice.instanceName ?? 'Server'} Now`,
      cancelled:
        notice.updateKind === 'app_update'
          ? 'ServerForge Update Cancelled'
          : `Manual Server Update Cancelled (${notice.instanceName ?? 'Server'})`,
    };
    const colorMap = {
      warning: 0xf59e0b,
      executing: 0xef4444,
      cancelled: 0x10b981,
    };
    if (notice.kind === 'warning' || notice.kind === 'executing') {
      const settings = db.getSettings(config.publicHost);
      windowsToast.notify('reboot_warning', titleMap[notice.kind], notice.message, settings);
    }
    if (notice.kind === 'cancelled') {
      discord.setMaintenanceBanner(updateCountdowns.list().length === 0 ? null : notice.message);
    } else {
      discord.setMaintenanceBanner(notice.message);
    }
    void discord.sendAdminNotice(
      'security_maintenance',
      {
        title: titleMap[notice.kind],
        description: notice.message,
        color: colorMap[notice.kind],
      },
      { reanchorAdminHub: notice.kind === 'cancelled' }
    );
  });

  let metricsTickCount = 0;
  const metricsTimer = setInterval(async () => {
    if (wsClients.size === 0) return;
    metricsTickCount += 1;
    try {
      const metrics = await telemetry.getHostMetrics(orchestrator.getRunningCount());
      if (metrics.diskFreeGb > 0 && metrics.diskFreeGb < 5) {
        const settings = db.getSettings(config.publicHost);
        windowsToast.notify(
          'low_disk',
          'ServerForge Low Disk Space Warning',
          `Only ${metrics.diskFreeGb.toFixed(1)} GB free on the host drive. Free up space to avoid world corruption.`,
          settings
        );
      }
      broadcast({ type: 'host:metrics', metrics });

      // Refresh per-server RAM, CPU & player stats every 10s while a dashboard tab is open
      if (metricsTickCount % 2 === 0) {
        const running = orchestrator.listRunningInstances();
        await Promise.allSettled(running.map((inst) => orchestrator.refreshInstanceStats(inst.id)));
      }
    } catch {
      // ignore transient telemetry error
    }
  }, 5000);
  metricsTimer.unref?.();

  app.get('/ws', { websocket: true }, (socket, req) => {
    const token = extractToken(req);
    if (!token || !auth.verifyToken(token)) {
      socket.close(4001, 'Unauthorized');
      return;
    }
    wsClients.add(socket);
    socket.on('close', () => {
      wsClients.delete(socket);
    });
  });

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
    clearInterval(metricsTimer);
    network.stop();
    upnp.stop();
    await upnp.unmapAll().catch(() => {});
    backupScheduler.stop();
    leaseReaper.stop();
    maintenance.stop();
    updateCountdowns.stop();
    orchestrator.dispose();
    await discord.stop();
    for (const sock of wsClients) {
      sock.close();
    }
    wsClients.clear();
    sleepGuard.close();
    await app.close();
    db.close();
  };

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
