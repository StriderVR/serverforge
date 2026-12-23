import fs from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import type { WsServerEvent } from '@serverforge/shared';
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
import { ConfigEngineService } from '../services/config-engine/index.js';
import { ConnectivityService } from '../services/connectivity-service.js';
import { CurseForgeService, normalizeCurseForgeApiKey } from '../services/curseforge-service.js';
import { DiagnosticsService } from '../services/diagnostics-service.js';
import { FactorioModsService } from '../services/factorio-mods-service.js';
import { FactorioSavesService } from '../services/factorio-saves-service.js';
import { FactorioSettingsService } from '../services/factorio-settings-service.js';
import { FileService, MAX_UPLOAD_FILE_BYTES } from '../services/file-service.js';
import { FirewallService } from '../services/firewall-service.js';
import { SmartImportService } from '../services/import-service.js';
import { LeaseReaper } from '../services/lease-reaper.js';
import { MaintenanceService } from '../services/maintenance-service.js';
import { MinecraftLoaderService } from '../services/minecraft-loader-service.js';
import { MinecraftPropertiesService } from '../services/minecraft-properties-service.js';
import { ModrinthService } from '../services/modrinth-service.js';
import { NetworkAddressService } from '../services/network-service.js';
import { ServerOrchestrator } from '../services/orchestrator.js';
import { PalworldSavesService } from '../services/palworld-saves-service.js';
import { PalworldSettingsService } from '../services/palworld-settings-service.js';
import { SatisfactorySavesService } from '../services/satisfactory-saves-service.js';
import { SatisfactorySettingsService } from '../services/satisfactory-settings-service.js';
import { SleepGuardService } from '../services/sleep-guard-service.js';
import { WindowsToastService } from '../services/windows-toast-service.js';
import { detectProcessElevation } from '../security/host-security.js';
import { TlsService } from '../security/tls-service.js';
import { SecretVault } from '../services/secret-vault.js';
import { TelemetryService } from '../services/telemetry-service.js';
import { UpdateCountdownService } from '../services/update-countdown.js';
import { UpdaterService } from '../services/updater-service.js';
import { UpnpService } from '../services/upnp-service.js';
import type { ApiContext, CreateAppOptions, ServerForgeApp } from './context.js';
import { createAuthMiddleware } from './middleware/auth.js';
import { registerErrorHandlerMiddleware } from './middleware/error-handler.js';
import { registerSecurityMiddleware } from './middleware/security.js';
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerBackupsRoutes } from './routes/backups.routes.js';
import { registerCatalogRoutes } from './routes/catalog.routes.js';
import { registerDiscordRoutes } from './routes/discord.routes.js';
import { registerFilesRoutes } from './routes/files.routes.js';
import { registerInstanceConfigRoutes } from './routes/instance-config.routes.js';
import { registerInstancesRoutes } from './routes/instances.routes.js';
import { registerModsRoutes } from './routes/mods.routes.js';
import { registerNetworkRoutes } from './routes/network.routes.js';
import { registerSystemRoutes } from './routes/system.routes.js';
import { registerArkRoutes } from './routes/games/ark.routes.js';
import { registerFactorioRoutes } from './routes/games/factorio.routes.js';
import { registerMinecraftRoutes } from './routes/games/minecraft.routes.js';
import { registerPalworldRoutes } from './routes/games/palworld.routes.js';
import { registerRimWorldRoutes } from './routes/games/rimworld.routes.js';
import { registerSatisfactoryRoutes } from './routes/games/satisfactory.routes.js';
import { registerVintageStoryRoutes } from './routes/games/vintage-story.routes.js';
import { registerZomboidRoutes } from './routes/games/zomboid.routes.js';
import { RimWorldWorkshopService } from '../services/rimworld-workshop-service.js';
import { VintageStoryModsService } from '../services/vintage-story-mods-service.js';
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
    rimworldSteamCmdRunner,
    vintageStoryModDbBaseUrl,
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
  const configEngine = new ConfigEngineService(catalog);
  const minecraftProps = new MinecraftPropertiesService();
  const factorioSettings = new FactorioSettingsService();
  const factorioSaves = new FactorioSavesService();
  const factorioMods = new FactorioModsService(fetchImpl);
  const satisfactorySettings = new SatisfactorySettingsService(platformOverride);
  const satisfactorySaves = new SatisfactorySavesService();
  const palworldSettings = new PalworldSettingsService(platformOverride);
  const palworldSaves = new PalworldSavesService(platformOverride);
  const arkSettings = new ArkSettingsService(platformOverride);
  const vintageStoryMods = new VintageStoryModsService(fetchImpl, vintageStoryModDbBaseUrl);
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
  const rimworldWorkshop = new RimWorldWorkshopService({
    fetchImpl,
    runSteamCmdImpl: rimworldSteamCmdRunner,
  });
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
    configEngine,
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
    rimworldWorkshop,
    vintageStoryMods,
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

  const liveStream = createLiveStream(ctx);
  broadcastImpl = liveStream.broadcast;

  registerAuthRoutes(app, ctx);

  // --- Protected API Routes ---

  registerSystemRoutes(app, ctx);
  registerDiscordRoutes(app, ctx);
  registerNetworkRoutes(app, ctx);
  registerCatalogRoutes(app, ctx);
  registerInstancesRoutes(app, ctx);
  registerInstanceConfigRoutes(app, ctx);
  registerBackupsRoutes(app, ctx);
  registerFilesRoutes(app, ctx);
  registerMinecraftRoutes(app, ctx);
  registerFactorioRoutes(app, ctx);
  registerSatisfactoryRoutes(app, ctx);
  registerPalworldRoutes(app, ctx);
  registerArkRoutes(app, ctx);
  registerRimWorldRoutes(app, ctx);
  registerVintageStoryRoutes(app, ctx);
  registerZomboidRoutes(app, ctx);
  await registerModsRoutes(app, ctx);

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
    configEngine,
    minecraftProps,
    smartImport,
    updater,
    maintenance,
    updateCountdowns,
    sleepGuard,
    windowsToast,
    vintageStoryMods,
    close,
  };
}
