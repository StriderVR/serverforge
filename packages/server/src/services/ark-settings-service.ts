import fs from 'node:fs';
import path from 'node:path';
import {
  ARK_OFFICIAL_MAPS,
  ArkSettingsDataSchema,
  type ArkClusterSummary,
  type ArkPresetId,
  type ArkPresetInfo,
  type ArkSettingsData,
  type ArkSettingsResponse,
  type ArkSettingsUpdateInput,
  type ServerInstance,
} from '@serverforge/shared';
import {
  formatUnrealBool,
  listIniSections,
  parseIniBoolean,
  parseIniNumber,
  readIniSection,
  upsertIniSectionKeys,
} from './unreal-ini.js';

const GUS_SECTION = 'ServerSettings';
const GAME_MODE_SECTION = '/Script/ShooterGame.ShooterGameMode';

const STANDARD_ARK_SECTIONS = new Set([
  'serversettings',
  'sessionsettings',
  '/script/engine.gamesession',
  '/script/shootergame.shootergameusersettings',
  '/script/shootergame.shootergamemode',
  'scalabilitygroups',
  'messageoftheday',
]);

export const ARK_PRESETS: ArkPresetInfo[] = [
  {
    id: 'official_1x',
    name: 'Official 1x',
    description: 'Standard official ARK: Survival Ascended rates (1x Harvest, Taming, XP, and Breeding).',
  },
  {
    id: 'friend_group_3x',
    name: 'Friend Group 3x',
    description: 'Balanced private co-op: 3x Harvest/Taming/XP, 6x Egg Hatch & Baby Mature, PvE with Flyer Carry.',
  },
  {
    id: 'fast_weekend_5x',
    name: 'Fast Weekend 5x',
    description: 'Fast progression for weekend sessions: 5x Harvest/Taming/XP, 10x Breeding, 2x Loot Quality.',
  },
];

export const ARK_PRESET_VALUES: Record<ArkPresetId, Partial<ArkSettingsData>> = {
  official_1x: {
    HarvestAmountMultiplier: 1.0,
    TamingSpeedMultiplier: 1.0,
    XPMultiplier: 1.0,
    DifficultyOffset: 1.0,
    OverrideOfficialDifficulty: 5.0,
    ServerPVE: false,
    AllowFlyerCarryPvE: false,
    AllowCaveBuildingPvE: false,
    EggHatchSpeedMultiplier: 1.0,
    BabyMatureSpeedMultiplier: 1.0,
    BabyCuddleIntervalMultiplier: 1.0,
    BabyImprintingStatScaleMultiplier: 1.0,
    MatingIntervalMultiplier: 1.0,
    SupplyCrateLootQualityMultiplier: 1.0,
  },
  friend_group_3x: {
    HarvestAmountMultiplier: 3.0,
    TamingSpeedMultiplier: 3.0,
    XPMultiplier: 3.0,
    DifficultyOffset: 1.0,
    OverrideOfficialDifficulty: 5.0,
    ServerPVE: true,
    AllowFlyerCarryPvE: true,
    AllowCaveBuildingPvE: true,
    EggHatchSpeedMultiplier: 6.0,
    BabyMatureSpeedMultiplier: 6.0,
    BabyCuddleIntervalMultiplier: 0.25,
    BabyImprintingStatScaleMultiplier: 1.5,
    MatingIntervalMultiplier: 0.3,
    SupplyCrateLootQualityMultiplier: 1.5,
  },
  fast_weekend_5x: {
    HarvestAmountMultiplier: 5.0,
    TamingSpeedMultiplier: 5.0,
    XPMultiplier: 5.0,
    DifficultyOffset: 1.0,
    OverrideOfficialDifficulty: 5.0,
    ServerPVE: true,
    AllowFlyerCarryPvE: true,
    AllowCaveBuildingPvE: true,
    EggHatchSpeedMultiplier: 10.0,
    BabyMatureSpeedMultiplier: 10.0,
    BabyCuddleIntervalMultiplier: 0.15,
    BabyImprintingStatScaleMultiplier: 2.0,
    MatingIntervalMultiplier: 0.2,
    SupplyCrateLootQualityMultiplier: 2.0,
  },
};

export function sanitizeArkClusterId(raw: string | undefined | null): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) {
    throw new Error('Cluster ID may only contain letters, numbers, hyphens, and underscores (max 64 characters).');
  }
  return trimmed;
}

export function sanitizeArkMapName(raw: string | undefined | null): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return 'TheIsland_WP';
  if (!/^[A-Za-z0-9_.-]{1,120}$/.test(trimmed)) {
    throw new Error('Map name may only contain letters, numbers, underscores, hyphens, and dots.');
  }
  return trimmed;
}

export function normalizeArkModIds(input: string | string[] | undefined | null): string[] {
  const rawList = Array.isArray(input)
    ? input
    : String(input ?? '')
        .split(/[\s,]+/)
        .filter(Boolean);

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const clean = item.trim();
    if (!clean) continue;
    if (!/^\d+$/.test(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function resolveArkClusterDir(dataDir: string, clusterId: string): string {
  const cleanId = sanitizeArkClusterId(clusterId);
  return path.resolve(dataDir, 'ark-clusters', cleanId);
}

function resolveArkConfigDir(serverDir: string, platform: NodeJS.Platform = process.platform): string {
  // ARK: Survival Ascended uses WindowsServer even under Proton/Linux containers most of the time
  const preferred = platform === 'win32' ? 'WindowsServer' : 'WindowsServer';
  const primary = path.join(serverDir, 'ShooterGame', 'Saved', 'Config', preferred);
  if (fs.existsSync(primary)) return primary;
  const linuxFallback = path.join(serverDir, 'ShooterGame', 'Saved', 'Config', 'LinuxServer');
  if (fs.existsSync(linuxFallback)) return linuxFallback;
  return primary;
}

function readSafe(filePath: string): string {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  } catch {
    return '';
  }
}

function formatArkNum(val: number): string {
  return Number.isInteger(val) ? `${val}.0` : String(Number(val.toFixed(4)));
}

export class ArkSettingsService {
  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  getIniPaths(serverDir: string): { gameUserSettingsPath: string; gameIniPath: string } {
    const dir = resolveArkConfigDir(serverDir, this.platform);
    return {
      gameUserSettingsPath: path.join(dir, 'GameUserSettings.ini'),
      gameIniPath: path.join(dir, 'Game.ini'),
    };
  }

  read(
    serverDir: string,
    instance: ServerInstance,
    dataDir: string,
    launchArgsPreview: string[] = []
  ): ArkSettingsResponse {
    const { gameUserSettingsPath, gameIniPath } = this.getIniPaths(serverDir);
    const gusExists = fs.existsSync(gameUserSettingsPath);
    const gameExists = fs.existsSync(gameIniPath);
    const gusContent = readSafe(gameUserSettingsPath);
    const gameContent = readSafe(gameIniPath);

    const gusMap = readIniSection(gusContent, GUS_SECTION);
    const gameMap = readIniSection(gameContent, GAME_MODE_SECTION);

    const settings = ArkSettingsDataSchema.parse({
      HarvestAmountMultiplier: parseIniNumber(gusMap.get('harvestamountmultiplier'), 1.0),
      TamingSpeedMultiplier: parseIniNumber(gusMap.get('tamingspeedmultiplier'), 1.0),
      XPMultiplier: parseIniNumber(gusMap.get('xpmultiplier'), 1.0),
      DifficultyOffset: parseIniNumber(gusMap.get('difficultyoffset'), 1.0),
      OverrideOfficialDifficulty: parseIniNumber(gusMap.get('overrideofficialdifficulty'), 5.0),
      ServerPVE: parseIniBoolean(gusMap.get('serverpve'), false),
      AllowFlyerCarryPvE: parseIniBoolean(gusMap.get('allowflyercarrypve'), true),
      AllowCaveBuildingPvE: parseIniBoolean(gusMap.get('allowcavebuildingpve'), false),
      AllowCaveBuildingPvP: parseIniBoolean(gusMap.get('allowcavebuildingpvp'), true),
      AllowThirdPersonPlayer: parseIniBoolean(gusMap.get('allowthirdpersonplayer'), true),
      ShowMapPlayerLocation: parseIniBoolean(gusMap.get('showmapplayerlocation'), true),
      DayCycleSpeedScale: parseIniNumber(gusMap.get('daycyclespeedscale'), 1.0),
      NightTimeSpeedScale: parseIniNumber(gusMap.get('nighttimespeedscale'), 1.0),
      PlayerCharacterFoodDrainMultiplier: parseIniNumber(gusMap.get('playercharacterfooddrainmultiplier'), 1.0),
      PlayerCharacterWaterDrainMultiplier: parseIniNumber(gusMap.get('playercharacterwaterdrainmultiplier'), 1.0),
      EggHatchSpeedMultiplier: parseIniNumber(gameMap.get('egghatchspeedmultiplier'), 1.0),
      BabyMatureSpeedMultiplier: parseIniNumber(gameMap.get('babymaturespeedmultiplier'), 1.0),
      BabyCuddleIntervalMultiplier: parseIniNumber(gameMap.get('babycuddleintervalmultiplier'), 1.0),
      BabyImprintingStatScaleMultiplier: parseIniNumber(gameMap.get('babyimprintingstatscalemultiplier'), 1.0),
      MatingIntervalMultiplier: parseIniNumber(gameMap.get('matingintervalmultiplier'), 1.0),
      SupplyCrateLootQualityMultiplier: parseIniNumber(gameMap.get('supplycratelootqualitymultiplier'), 1.0),
    });

    const allSections = [...listIniSections(gusContent), ...listIniSections(gameContent)];
    const preservedCustomSections = Array.from(
      new Set(allSections.filter((s) => !STANDARD_ARK_SECTIONS.has(s.trim().toLowerCase())))
    );

    const map = String(instance.config.MAP ?? 'TheIsland_WP').trim() || 'TheIsland_WP';
    const clusterId = String(instance.config.CLUSTER_ID ?? '').trim();
    const clusterDir = clusterId ? resolveArkClusterDir(dataDir, clusterId) : null;

    return {
      gameUserSettingsPath,
      gameIniPath,
      gameUserSettingsExists: gusExists,
      gameIniExists: gameExists,
      settings,
      preservedCustomSections,
      map,
      officialMaps: [...ARK_OFFICIAL_MAPS],
      clusterId,
      clusterDir,
      launchArgsPreview,
      presets: ARK_PRESETS,
    };
  }

  write(
    serverDir: string,
    instance: ServerInstance,
    dataDir: string,
    input: ArkSettingsUpdateInput,
    buildPreview: (inst: ServerInstance) => string[]
  ): {
    response: ArkSettingsResponse;
    configPatch: Record<string, string | number | boolean>;
  } {
    const current = this.read(serverDir, instance, dataDir);
    const presetPatch = input.preset ? ARK_PRESET_VALUES[input.preset] : {};
    const mergedSettings = ArkSettingsDataSchema.parse({
      ...current.settings,
      ...presetPatch,
      ...(input.settings ?? {}),
    });

    const { gameUserSettingsPath, gameIniPath } = this.getIniPaths(serverDir);
    fs.mkdirSync(path.dirname(gameUserSettingsPath), { recursive: true });

    // 1. Update GameUserSettings.ini preserving comments and all third-party mod sections
    const existingGus = readSafe(gameUserSettingsPath);
    const updatedGus = upsertIniSectionKeys(existingGus, GUS_SECTION, {
      HarvestAmountMultiplier: formatArkNum(mergedSettings.HarvestAmountMultiplier),
      TamingSpeedMultiplier: formatArkNum(mergedSettings.TamingSpeedMultiplier),
      XPMultiplier: formatArkNum(mergedSettings.XPMultiplier),
      DifficultyOffset: formatArkNum(mergedSettings.DifficultyOffset),
      OverrideOfficialDifficulty: formatArkNum(mergedSettings.OverrideOfficialDifficulty),
      ServerPVE: formatUnrealBool(mergedSettings.ServerPVE),
      AllowFlyerCarryPvE: formatUnrealBool(mergedSettings.AllowFlyerCarryPvE),
      AllowCaveBuildingPvE: formatUnrealBool(mergedSettings.AllowCaveBuildingPvE),
      AllowCaveBuildingPvP: formatUnrealBool(mergedSettings.AllowCaveBuildingPvP),
      AllowThirdPersonPlayer: formatUnrealBool(mergedSettings.AllowThirdPersonPlayer),
      ShowMapPlayerLocation: formatUnrealBool(mergedSettings.ShowMapPlayerLocation),
      DayCycleSpeedScale: formatArkNum(mergedSettings.DayCycleSpeedScale),
      NightTimeSpeedScale: formatArkNum(mergedSettings.NightTimeSpeedScale),
      PlayerCharacterFoodDrainMultiplier: formatArkNum(mergedSettings.PlayerCharacterFoodDrainMultiplier),
      PlayerCharacterWaterDrainMultiplier: formatArkNum(mergedSettings.PlayerCharacterWaterDrainMultiplier),
    });
    fs.writeFileSync(gameUserSettingsPath, updatedGus, 'utf8');

    // 2. Update Game.ini preserving comments and all third-party mod sections
    const existingGame = readSafe(gameIniPath);
    const updatedGame = upsertIniSectionKeys(existingGame, GAME_MODE_SECTION, {
      EggHatchSpeedMultiplier: formatArkNum(mergedSettings.EggHatchSpeedMultiplier),
      BabyMatureSpeedMultiplier: formatArkNum(mergedSettings.BabyMatureSpeedMultiplier),
      BabyCuddleIntervalMultiplier: formatArkNum(mergedSettings.BabyCuddleIntervalMultiplier),
      BabyImprintingStatScaleMultiplier: formatArkNum(mergedSettings.BabyImprintingStatScaleMultiplier),
      MatingIntervalMultiplier: formatArkNum(mergedSettings.MatingIntervalMultiplier),
      SupplyCrateLootQualityMultiplier: formatArkNum(mergedSettings.SupplyCrateLootQualityMultiplier),
    });
    fs.writeFileSync(gameIniPath, updatedGame, 'utf8');

    // 3. Map & Cluster config patch
    const configPatch: Record<string, string | number | boolean> = {};
    if (input.map !== undefined) {
      configPatch.MAP = sanitizeArkMapName(input.map);
    }
    if (input.clusterId !== undefined) {
      const cleanCluster = sanitizeArkClusterId(input.clusterId);
      configPatch.CLUSTER_ID = cleanCluster;
      if (cleanCluster) {
        fs.mkdirSync(resolveArkClusterDir(dataDir, cleanCluster), { recursive: true });
      }
    }

    const updatedInstance: ServerInstance = {
      ...instance,
      config: {
        ...instance.config,
        ...configPatch,
      },
    };

    const preview = buildPreview(updatedInstance);
    return {
      response: this.read(serverDir, updatedInstance, dataDir, preview),
      configPatch,
    };
  }

  listClusters(instances: ServerInstance[], dataDir: string): ArkClusterSummary[] {
    const byCluster = new Map<string, ArkClusterSummary>();

    const ensureCluster = (clusterId: string) => {
      let item = byCluster.get(clusterId);
      if (!item) {
        item = {
          clusterId,
          clusterDir: resolveArkClusterDir(dataDir, clusterId),
          instances: [],
        };
        byCluster.set(clusterId, item);
      }
      return item;
    };

    // Include existing cluster directories on disk
    const clustersRoot = path.join(dataDir, 'ark-clusters');
    if (fs.existsSync(clustersRoot)) {
      try {
        for (const entry of fs.readdirSync(clustersRoot, { withFileTypes: true })) {
          if (entry.isDirectory() && /^[A-Za-z0-9_-]{1,64}$/.test(entry.name)) {
            ensureCluster(entry.name);
          }
        }
      } catch {
        // ignore unreadable cluster dir
      }
    }

    // Attach ARK instances that belong to each cluster
    for (const inst of instances) {
      if (inst.gameId !== 'ark-survival-ascended') continue;
      const cid = String(inst.config.CLUSTER_ID ?? '').trim();
      if (!cid || !/^[A-Za-z0-9_-]{1,64}$/.test(cid)) continue;
      const cluster = ensureCluster(cid);
      cluster.instances.push({
        id: inst.id,
        name: inst.name,
        map: String(inst.config.MAP ?? 'TheIsland_WP'),
        status: inst.status,
      });
    }

    return Array.from(byCluster.values()).sort((a, b) => a.clusterId.localeCompare(b.clusterId));
  }
}
