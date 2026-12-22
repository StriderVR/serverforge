import fs from 'node:fs';
import path from 'node:path';
import {
  SatisfactoryAdvancedGameSettingsSchema,
  SatisfactoryServerOptionsSchema,
  type SatisfactoryAdvancedGameSettings,
  type SatisfactoryServerOptions,
  type SatisfactorySettingsResponse,
  type SatisfactorySettingsUpdateInput,
  type ServerInstance,
} from '@serverforge/shared';
import { SatisfactoryApiClient, SatisfactoryCertMismatchError } from './satisfactory-api-client.js';
import {
  formatUnrealBool,
  parseIniBoolean,
  parseIniNumber,
  readIniSection,
  upsertIniSectionKeys,
} from './unreal-ini.js';

const SERVER_OPTIONS_SECTION = '/Script/FactoryGame.FGServerOptions';
const AGS_SECTION = '/Script/FactoryGame.FGAdvancedGameSettings';
const GAME_SESSION_SECTION = '/Script/Engine.GameSession';
const ENGINE_NET_SECTION = '/Script/OnlineSubsystemUtils.IpNetDriver';

const NETWORK_QUALITY_BANDWIDTH: Record<number, number> = {
  0: 25_000,
  1: 50_000,
  2: 100_000,
  3: 200_000,
};

function resolveConfigDir(serverDir: string, platform: NodeJS.Platform = process.platform): string {
  const candidates = platform === 'win32' ? ['WindowsServer', 'LinuxServer'] : ['LinuxServer', 'WindowsServer'];

  for (const sub of candidates) {
    const dir = path.join(serverDir, 'FactoryGame', 'Saved', 'Config', sub);
    if (fs.existsSync(dir)) return dir;
  }
  return path.join(serverDir, 'FactoryGame', 'Saved', 'Config', candidates[0]);
}

function readFileSafe(filePath: string): string {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  } catch {
    return '';
  }
}

export class SatisfactorySettingsService {
  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  getIniPaths(serverDir: string): { gameUserSettings: string; engine: string; game: string } {
    const dir = resolveConfigDir(serverDir, this.platform);
    return {
      gameUserSettings: path.join(dir, 'GameUserSettings.ini'),
      engine: path.join(dir, 'Engine.ini'),
      game: path.join(dir, 'Game.ini'),
    };
  }

  private readFromDisk(
    serverDir: string,
    instance: ServerInstance
  ): {
    serverOptions: SatisfactoryServerOptions;
    advancedGameSettings: SatisfactoryAdvancedGameSettings;
    agsCreativeEnabled: boolean;
  } {
    const paths = this.getIniPaths(serverDir);
    const gusContent = readFileSafe(paths.gameUserSettings);
    const gameContent = readFileSafe(paths.game);

    const optSection = readIniSection(gusContent, SERVER_OPTIONS_SECTION);
    const agsSection = readIniSection(gusContent, AGS_SECTION);
    const gameSession = readIniSection(gameContent, GAME_SESSION_SECTION);

    const defaultMaxPlayers = Number(instance.config.MAX_PLAYERS ?? 8) || 8;
    const defaultAutoPause = instance.config.AUTO_PAUSE !== undefined ? Boolean(instance.config.AUTO_PAUSE) : true;
    const defaultAutosaveDisconnect =
      instance.config.AUTOSAVE_ON_DISCONNECT !== undefined ? Boolean(instance.config.AUTOSAVE_ON_DISCONNECT) : true;
    const defaultAutosaveCount = Number(instance.config.AUTOSAVE_COUNT ?? 5) || 5;
    const defaultServerName = String(instance.config.SERVER_NAME ?? instance.name);

    const serverOptions = SatisfactoryServerOptionsSchema.parse({
      autoPause: parseIniBoolean(optSection.get('fg.dsautopause'), defaultAutoPause),
      autosaveOnDisconnect: parseIniBoolean(optSection.get('fg.dsautosaveondisconnect'), defaultAutosaveDisconnect),
      autosaveIntervalSeconds: Math.round(parseIniNumber(optSection.get('fg.autosaveinterval'), 300)),
      autosaveCount: Math.round(parseIniNumber(optSection.get('fg.autosavecount'), defaultAutosaveCount)),
      networkQuality: Math.min(3, Math.max(0, Math.round(parseIniNumber(optSection.get('fg.networkquality'), 3)))),
      disableSeasonalEvents: parseIniBoolean(optSection.get('fg.disableseasonalevents'), false),
      sendGameplayData: parseIniBoolean(optSection.get('fg.sendgameplaydata'), true),
      maxPlayers: Math.min(
        32,
        Math.max(1, Math.round(parseIniNumber(gameSession.get('maxplayers'), defaultMaxPlayers)))
      ),
      serverName: optSection.get('servername') || defaultServerName,
    });

    const keepRaw = agsSection.get('fg.playerrules.keepinventory');
    const keepInventoryMode =
      keepRaw === 'KeepNothing' || keepRaw === 'KeepEquipment' || keepRaw === 'KeepEverything'
        ? keepRaw
        : 'KeepEquipment';

    const advancedGameSettings = SatisfactoryAdvancedGameSettingsSchema.parse({
      noPower: parseIniBoolean(agsSection.get('fg.gamerules.nopower'), false),
      noCost: parseIniBoolean(agsSection.get('fg.gamerules.nocost'), false),
      noUnlockCost: parseIniBoolean(agsSection.get('fg.gamerules.nounlockcost'), false),
      flightMode: parseIniBoolean(agsSection.get('fg.playerrules.flightmode'), false),
      godMode: parseIniBoolean(agsSection.get('fg.playerrules.godmode'), false),
      disableArachnidCreatures: parseIniBoolean(agsSection.get('fg.gamerules.arachnidcreaturesdisabled'), false),
      keepInventoryMode,
      giveAllTiers: parseIniBoolean(agsSection.get('fg.gamerules.givealltiers'), false),
      unlockAllResearchSchematics: parseIniBoolean(agsSection.get('fg.gamerules.unlockallresearchschematics'), false),
      unlockInstantAltRecipes: parseIniBoolean(agsSection.get('fg.gamerules.unlockinstantaltrecipes'), false),
      unlockAllResourceSinkSchematics: parseIniBoolean(
        agsSection.get('fg.gamerules.unlockallresourcesinkschematics'),
        false
      ),
      setGamePhase: Math.min(
        6,
        Math.max(0, Math.round(parseIniNumber(agsSection.get('fg.gamerules.setgamephase'), 0)))
      ),
    });

    const agsCreativeEnabled = parseIniBoolean(agsSection.get('creativemodeenabled'), false);

    return { serverOptions, advancedGameSettings, agsCreativeEnabled };
  }

  private writeToDisk(
    serverDir: string,
    serverOptions: SatisfactoryServerOptions,
    advancedGameSettings: SatisfactoryAdvancedGameSettings,
    agsCreativeEnabled: boolean
  ): void {
    const paths = this.getIniPaths(serverDir);
    fs.mkdirSync(path.dirname(paths.gameUserSettings), { recursive: true });

    // 1. GameUserSettings.ini — Server Options + AGS snapshot
    let gusContent = readFileSafe(paths.gameUserSettings);
    gusContent = upsertIniSectionKeys(gusContent, SERVER_OPTIONS_SECTION, {
      'FG.DSAutoPause': formatUnrealBool(serverOptions.autoPause),
      'FG.DSAutoSaveOnDisconnect': formatUnrealBool(serverOptions.autosaveOnDisconnect),
      'FG.AutosaveInterval': String(serverOptions.autosaveIntervalSeconds),
      'FG.AutosaveCount': String(serverOptions.autosaveCount),
      'FG.NetworkQuality': String(serverOptions.networkQuality),
      'FG.DisableSeasonalEvents': formatUnrealBool(serverOptions.disableSeasonalEvents),
      'FG.SendGameplayData': formatUnrealBool(serverOptions.sendGameplayData),
      ServerName: serverOptions.serverName,
    });
    gusContent = upsertIniSectionKeys(gusContent, AGS_SECTION, {
      CreativeModeEnabled: formatUnrealBool(agsCreativeEnabled),
      'FG.GameRules.NoPower': formatUnrealBool(advancedGameSettings.noPower),
      'FG.GameRules.NoCost': formatUnrealBool(advancedGameSettings.noCost),
      'FG.GameRules.NoUnlockCost': formatUnrealBool(advancedGameSettings.noUnlockCost),
      'FG.PlayerRules.FlightMode': formatUnrealBool(advancedGameSettings.flightMode),
      'FG.PlayerRules.GodMode': formatUnrealBool(advancedGameSettings.godMode),
      'FG.GameRules.ArachnidCreaturesDisabled': formatUnrealBool(advancedGameSettings.disableArachnidCreatures),
      'FG.PlayerRules.KeepInventory': advancedGameSettings.keepInventoryMode,
      'FG.GameRules.GiveAllTiers': formatUnrealBool(advancedGameSettings.giveAllTiers),
      'FG.GameRules.UnlockAllResearchSchematics': formatUnrealBool(advancedGameSettings.unlockAllResearchSchematics),
      'FG.GameRules.UnlockInstantAltRecipes': formatUnrealBool(advancedGameSettings.unlockInstantAltRecipes),
      'FG.GameRules.UnlockAllResourceSinkSchematics': formatUnrealBool(
        advancedGameSettings.unlockAllResourceSinkSchematics
      ),
      'FG.GameRules.SetGamePhase': String(advancedGameSettings.setGamePhase),
    });
    fs.writeFileSync(paths.gameUserSettings, gusContent, 'utf8');

    // 2. Game.ini — MaxPlayers
    let gameContent = readFileSafe(paths.game);
    gameContent = upsertIniSectionKeys(gameContent, GAME_SESSION_SECTION, {
      MaxPlayers: String(serverOptions.maxPlayers),
    });
    fs.writeFileSync(paths.game, gameContent, 'utf8');

    // 3. Engine.ini — Network quality rate ceiling
    const bandwidth = NETWORK_QUALITY_BANDWIDTH[serverOptions.networkQuality] ?? 200_000;
    let engineContent = readFileSafe(paths.engine);
    engineContent = upsertIniSectionKeys(engineContent, ENGINE_NET_SECTION, {
      MaxClientRate: String(bandwidth),
      MaxInternetClientRate: String(bandwidth),
    });
    fs.writeFileSync(paths.engine, engineContent, 'utf8');
  }

  private createClient(instance: ServerInstance, host = '127.0.0.1'): SatisfactoryApiClient | null {
    const token = String(instance.config.SATISFACTORY_API_TOKEN ?? '').trim();
    const port = instance.ports.game ?? 7777;
    if (!token || !port) return null;
    const expectedCertFingerprint = String(instance.config.SATISFACTORY_CERT_FINGERPRINT ?? '').trim() || null;
    return new SatisfactoryApiClient({ host, port, token, expectedCertFingerprint });
  }

  async read(
    serverDir: string,
    instance: ServerInstance,
    options?: { clientOverride?: SatisfactoryApiClient | null; isRunningOverride?: boolean }
  ): Promise<SatisfactorySettingsResponse> {
    const paths = this.getIniPaths(serverDir);
    const disk = this.readFromDisk(serverDir, instance);
    const paired = Boolean(String(instance.config.SATISFACTORY_API_TOKEN ?? '').trim());
    const serverRunning = options?.isRunningOverride ?? instance.status === 'running';
    const hasJoinPassword = Boolean(String(instance.config.SATISFACTORY_JOIN_PASSWORD ?? '').trim());

    let serverOptions = { ...disk.serverOptions };
    let advancedGameSettings = { ...disk.advancedGameSettings };
    let agsCreativeEnabled = disk.agsCreativeEnabled;
    let source: 'api' | 'ini' | 'hybrid' = 'ini';
    let apiWarning: string | null = null;

    if (serverRunning && (paired || options?.clientOverride)) {
      const client = options?.clientOverride !== undefined ? options.clientOverride : this.createClient(instance);
      if (client) {
        try {
          const [apiOpts, apiAgs] = await Promise.all([
            client.getServerOptions(),
            client.getAdvancedGameSettings().catch(() => null),
          ]);
          const merged = { ...apiOpts.serverOptions, ...apiOpts.pendingServerOptions };
          serverOptions = SatisfactoryServerOptionsSchema.parse({
            ...serverOptions,
            autoPause: parseIniBoolean(merged['FG.DSAutoPause'], serverOptions.autoPause),
            autosaveOnDisconnect: parseIniBoolean(
              merged['FG.DSAutoSaveOnDisconnect'],
              serverOptions.autosaveOnDisconnect
            ),
            autosaveIntervalSeconds: Math.round(
              parseIniNumber(merged['FG.AutosaveInterval'], serverOptions.autosaveIntervalSeconds)
            ),
            networkQuality: Math.min(
              3,
              Math.max(0, Math.round(parseIniNumber(merged['FG.NetworkQuality'], serverOptions.networkQuality)))
            ),
            disableSeasonalEvents: parseIniBoolean(
              merged['FG.DisableSeasonalEvents'],
              serverOptions.disableSeasonalEvents
            ),
            sendGameplayData: parseIniBoolean(merged['FG.SendGameplayData'], serverOptions.sendGameplayData),
          });

          if (apiAgs) {
            agsCreativeEnabled = apiAgs.creativeModeEnabled;
            const rawAgs = apiAgs.advancedGameSettings;
            const keepRaw = rawAgs['FG.PlayerRules.KeepInventory'];
            advancedGameSettings = SatisfactoryAdvancedGameSettingsSchema.parse({
              ...advancedGameSettings,
              noPower: parseIniBoolean(rawAgs['FG.GameRules.NoPower'], advancedGameSettings.noPower),
              noCost: parseIniBoolean(rawAgs['FG.GameRules.NoCost'], advancedGameSettings.noCost),
              noUnlockCost: parseIniBoolean(rawAgs['FG.GameRules.NoUnlockCost'], advancedGameSettings.noUnlockCost),
              flightMode: parseIniBoolean(rawAgs['FG.PlayerRules.FlightMode'], advancedGameSettings.flightMode),
              godMode: parseIniBoolean(rawAgs['FG.PlayerRules.GodMode'], advancedGameSettings.godMode),
              disableArachnidCreatures: parseIniBoolean(
                rawAgs['FG.GameRules.ArachnidCreaturesDisabled'],
                advancedGameSettings.disableArachnidCreatures
              ),
              keepInventoryMode:
                keepRaw === 'KeepNothing' || keepRaw === 'KeepEquipment' || keepRaw === 'KeepEverything'
                  ? keepRaw
                  : advancedGameSettings.keepInventoryMode,
              giveAllTiers: parseIniBoolean(rawAgs['FG.GameRules.GiveAllTiers'], advancedGameSettings.giveAllTiers),
              unlockAllResearchSchematics: parseIniBoolean(
                rawAgs['FG.GameRules.UnlockAllResearchSchematics'],
                advancedGameSettings.unlockAllResearchSchematics
              ),
              unlockInstantAltRecipes: parseIniBoolean(
                rawAgs['FG.GameRules.UnlockInstantAltRecipes'],
                advancedGameSettings.unlockInstantAltRecipes
              ),
              unlockAllResourceSinkSchematics: parseIniBoolean(
                rawAgs['FG.GameRules.UnlockAllResourceSinkSchematics'],
                advancedGameSettings.unlockAllResourceSinkSchematics
              ),
              setGamePhase: Math.min(
                6,
                Math.max(
                  0,
                  Math.round(parseIniNumber(rawAgs['FG.GameRules.SetGamePhase'], advancedGameSettings.setGamePhase))
                )
              ),
            });
          }

          source = 'hybrid';
        } catch (err) {
          if (err instanceof SatisfactoryCertMismatchError) {
            apiWarning = err.message;
          } else {
            apiWarning = `Live HTTPS API unreachable (${err instanceof Error ? err.message : 'unknown error'}); showing INI settings from disk.`;
          }
        }
      }
    }

    return {
      source,
      paired,
      serverRunning,
      serverOptions,
      advancedGameSettings,
      agsCreativeEnabled,
      hasJoinPassword,
      iniPaths: paths,
      apiWarning,
    };
  }

  async write(
    serverDir: string,
    instance: ServerInstance,
    input: SatisfactorySettingsUpdateInput,
    options?: { clientOverride?: SatisfactoryApiClient | null; isRunningOverride?: boolean }
  ): Promise<{
    response: SatisfactorySettingsResponse;
    configPatch: Record<string, string | number | boolean>;
  }> {
    const current = await this.read(serverDir, instance, options);
    const nextServerOptions = SatisfactoryServerOptionsSchema.parse({
      ...current.serverOptions,
      ...(input.serverOptions ?? {}),
    });
    const nextAgs = SatisfactoryAdvancedGameSettingsSchema.parse({
      ...current.advancedGameSettings,
      ...(input.advancedGameSettings ?? {}),
    });
    const nextAgsEnabled =
      input.enableAdvancedGameSettings !== undefined ? input.enableAdvancedGameSettings : current.agsCreativeEnabled;

    // 1. Always persist cleanly to INI files so settings survive restarts & work while stopped
    this.writeToDisk(serverDir, nextServerOptions, nextAgs, nextAgsEnabled);

    // 2. Also apply live via Satisfactory HTTPS API when running & paired
    let apiWarning: string | null = null;
    const paired = Boolean(String(instance.config.SATISFACTORY_API_TOKEN ?? '').trim());
    const serverRunning = options?.isRunningOverride ?? instance.status === 'running';
    let appliedLive = false;

    if (serverRunning && (paired || options?.clientOverride)) {
      const client = options?.clientOverride !== undefined ? options.clientOverride : this.createClient(instance);
      if (client) {
        try {
          if (input.serverOptions) {
            await client.applyServerOptions({
              'FG.DSAutoPause': formatUnrealBool(nextServerOptions.autoPause),
              'FG.DSAutoSaveOnDisconnect': formatUnrealBool(nextServerOptions.autosaveOnDisconnect),
              'FG.AutosaveInterval': String(nextServerOptions.autosaveIntervalSeconds),
              'FG.NetworkQuality': String(nextServerOptions.networkQuality),
              'FG.DisableSeasonalEvents': formatUnrealBool(nextServerOptions.disableSeasonalEvents),
              'FG.SendGameplayData': formatUnrealBool(nextServerOptions.sendGameplayData),
            });
            if (input.serverOptions.serverName !== undefined && input.serverOptions.serverName.trim()) {
              await client.renameServer(input.serverOptions.serverName.trim());
            }
            if (input.serverOptions.clearJoinPassword) {
              await client.setClientPassword('');
            } else if (
              typeof input.serverOptions.joinPassword === 'string' &&
              input.serverOptions.joinPassword.length > 0
            ) {
              await client.setClientPassword(input.serverOptions.joinPassword);
            }
          }

          if (input.advancedGameSettings && nextAgsEnabled) {
            await client.applyAdvancedGameSettings({
              'FG.GameRules.NoPower': formatUnrealBool(nextAgs.noPower),
              'FG.GameRules.NoCost': formatUnrealBool(nextAgs.noCost),
              'FG.GameRules.NoUnlockCost': formatUnrealBool(nextAgs.noUnlockCost),
              'FG.PlayerRules.FlightMode': formatUnrealBool(nextAgs.flightMode),
              'FG.PlayerRules.GodMode': formatUnrealBool(nextAgs.godMode),
              'FG.GameRules.ArachnidCreaturesDisabled': formatUnrealBool(nextAgs.disableArachnidCreatures),
              'FG.PlayerRules.KeepInventory': nextAgs.keepInventoryMode,
              'FG.GameRules.GiveAllTiers': formatUnrealBool(nextAgs.giveAllTiers),
              'FG.GameRules.UnlockAllResearchSchematics': formatUnrealBool(nextAgs.unlockAllResearchSchematics),
              'FG.GameRules.UnlockInstantAltRecipes': formatUnrealBool(nextAgs.unlockInstantAltRecipes),
              'FG.GameRules.UnlockAllResourceSinkSchematics': formatUnrealBool(nextAgs.unlockAllResourceSinkSchematics),
              'FG.GameRules.SetGamePhase': String(nextAgs.setGamePhase),
            });
          }

          appliedLive = true;
        } catch (err) {
          apiWarning = `Saved to INI files, but live Satisfactory API update failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    }

    const configPatch: Record<string, string | number | boolean> = {
      MAX_PLAYERS: nextServerOptions.maxPlayers,
      AUTO_PAUSE: nextServerOptions.autoPause,
      AUTOSAVE_ON_DISCONNECT: nextServerOptions.autosaveOnDisconnect,
      AUTOSAVE_COUNT: nextServerOptions.autosaveCount,
      SERVER_NAME: nextServerOptions.serverName,
    };
    if (input.serverOptions?.clearJoinPassword) {
      configPatch.SATISFACTORY_JOIN_PASSWORD = '';
    } else if (typeof input.serverOptions?.joinPassword === 'string' && input.serverOptions.joinPassword.length > 0) {
      configPatch.SATISFACTORY_JOIN_PASSWORD = input.serverOptions.joinPassword;
    }

    const updatedInstance: ServerInstance = {
      ...instance,
      config: { ...instance.config, ...configPatch },
    };

    const response: SatisfactorySettingsResponse = {
      source: appliedLive ? 'hybrid' : 'ini',
      paired,
      serverRunning,
      serverOptions: { ...nextServerOptions, joinPassword: undefined },
      advancedGameSettings: nextAgs,
      agsCreativeEnabled: nextAgsEnabled,
      hasJoinPassword: Boolean(String(updatedInstance.config.SATISFACTORY_JOIN_PASSWORD ?? '').trim()),
      iniPaths: this.getIniPaths(serverDir),
      apiWarning,
    };

    return { response, configPatch };
  }
}
