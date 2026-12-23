import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerInstance, WsServerEvent } from '@serverforge/shared';
import type { AuthService, AuthTokenPayload } from '../auth/auth-service.js';
import type { CatalogService } from '../catalog/catalog-service.js';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import type { DiscordBotService } from '../discord/bot.js';
import type { DockerSetupOptions } from '../runtimes/docker-setup-helper.js';
import type { ProbeFactorioReadinessOptions } from '../runtimes/factorio-helper.js';
import type { RuntimeManager } from '../runtimes/runtime-manager.js';
import type { TlsService } from '../security/tls-service.js';
import type { ArkSettingsService } from '../services/ark-settings-service.js';
import type { BackupSchedulerService } from '../services/backup-scheduler.js';
import type { ConfigEngineService } from '../services/config-engine/index.js';
import type { ConnectivityService } from '../services/connectivity-service.js';
import type { CurseForgeService } from '../services/curseforge-service.js';
import type { DiagnosticsService } from '../services/diagnostics-service.js';
import type { FactorioModsService } from '../services/factorio-mods-service.js';
import type { FactorioSavesService, SpawnCreateMapFn } from '../services/factorio-saves-service.js';
import type { FactorioSettingsService } from '../services/factorio-settings-service.js';
import type { FileService } from '../services/file-service.js';
import type { FirewallExecFn, FirewallService } from '../services/firewall-service.js';
import type { SmartImportService } from '../services/import-service.js';
import type { LeaseReaper } from '../services/lease-reaper.js';
import type { MaintenanceService, OsRebootExecutor } from '../services/maintenance-service.js';
import type { MinecraftLoaderService } from '../services/minecraft-loader-service.js';
import type { MinecraftPropertiesService } from '../services/minecraft-properties-service.js';
import type { ModrinthService } from '../services/modrinth-service.js';
import type { NetworkAddressService } from '../services/network-service.js';
import type { ServerOrchestrator } from '../services/orchestrator.js';
import type { PalworldSavesService } from '../services/palworld-saves-service.js';
import type { PalworldSettingsService } from '../services/palworld-settings-service.js';
import type { SatisfactorySavesService } from '../services/satisfactory-saves-service.js';
import type { SatisfactorySettingsService } from '../services/satisfactory-settings-service.js';
import type { SecretVault } from '../services/secret-vault.js';
import type { SleepGuardService, SleepGuardSpawnFn } from '../services/sleep-guard-service.js';
import type { SteamMetadataService } from '../services/steam-metadata-service.js';
import type { TelemetryService } from '../services/telemetry-service.js';
import type { UpdateCountdownService } from '../services/update-countdown.js';
import type { UpdaterService } from '../services/updater-service.js';
import type { UpnpService } from '../services/upnp-service.js';
import type { WindowsToastExecFn, WindowsToastService } from '../services/windows-toast-service.js';
import type { RimWorldSteamCmdRunner, RimWorldWorkshopService } from '../services/rimworld-workshop-service.js';
import type { VintageStoryModsService } from '../services/vintage-story-mods-service.js';
import type { ZomboidSteamCmdRunner, ZomboidWorkshopService } from '../services/zomboid-workshop-service.js';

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
  rimworldSteamCmdRunner?: RimWorldSteamCmdRunner;
  vintageStoryModDbBaseUrl?: string;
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
  configEngine: ConfigEngineService;
  minecraftProps: MinecraftPropertiesService;
  smartImport: SmartImportService;
  updater: UpdaterService;
  maintenance: MaintenanceService;
  updateCountdowns: UpdateCountdownService;
  sleepGuard: SleepGuardService;
  windowsToast: WindowsToastService;
  vintageStoryMods: VintageStoryModsService;
  close: () => Promise<void>;
}

export interface ApiContext {
  // Config & runtime flags
  config: AppConfig;
  isElevatedAdmin: boolean;
  isDevEnv: boolean;
  httpsActive: boolean;
  shouldFetchSteamMetadata: boolean;

  // Optional DI/test overrides
  fetchImpl?: typeof fetch;
  platformOverride?: NodeJS.Platform;
  factorioProbeOptions?: CreateAppOptions['factorioProbeOptions'];
  factorioSpawnCreateMap?: SpawnCreateMapFn;
  palworldLocalAppDataOverride?: string;
  dockerSetupOptions?: DockerSetupOptions;

  // Services
  db: AppDatabase;
  secretVault: SecretVault;
  tls: TlsService;
  auth: AuthService;
  catalog: CatalogService;
  steamMetadata: SteamMetadataService;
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
  configEngine: ConfigEngineService;
  minecraftProps: MinecraftPropertiesService;
  minecraftLoader: MinecraftLoaderService;
  factorioSettings: FactorioSettingsService;
  factorioSaves: FactorioSavesService;
  factorioMods: FactorioModsService;
  satisfactorySettings: SatisfactorySettingsService;
  satisfactorySaves: SatisfactorySavesService;
  palworldSettings: PalworldSettingsService;
  palworldSaves: PalworldSavesService;
  arkSettings: ArkSettingsService;
  rimworldWorkshop: RimWorldWorkshopService;
  vintageStoryMods: VintageStoryModsService;
  zomboidWorkshop: ZomboidWorkshopService;
  smartImport: SmartImportService;
  updater: UpdaterService;
  maintenance: MaintenanceService;
  updateCountdowns: UpdateCountdownService;
  sleepGuard: SleepGuardService;
  windowsToast: WindowsToastService;

  // Shared helpers
  extractToken: (req: FastifyRequest) => string | null;
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  getEffectiveCurseForgeKey: () => string;
  withJoinInfo: <T extends ServerInstance>(
    inst: T
  ) => T & ReturnType<ServerOrchestrator['getJoinAddressInfo']> & { config: Record<string, string | number | boolean> };
  broadcast: (event: WsServerEvent) => void;
  close: () => Promise<void>;
}
