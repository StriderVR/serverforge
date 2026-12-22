import fs from 'node:fs';
import path from 'node:path';
import {
  PalworldSettingsDataSchema,
  type PalworldPresetId,
  type PalworldPresetInfo,
  type PalworldSettingsData,
  type PalworldSettingsResponse,
  type PalworldSettingsUpdateInput,
  type ServerInstance,
} from '@serverforge/shared';

export const PALWORLD_PRESETS: PalworldPresetInfo[] = [
  {
    id: 'casual',
    name: 'Casual',
    description: 'Relaxed co-op: 2x XP & capture, instant egg hatching (1h), no death drop, raids disabled.',
  },
  {
    id: 'normal',
    name: 'Normal',
    description: 'Balanced default Palworld dedicated server rates (1x XP/capture, standard survival & raids).',
  },
  {
    id: 'hard',
    name: 'Hard',
    description: 'Challenging survival: 0.8x XP, faster stamina/hunger drain, drop everything on death, raids enabled.',
  },
];

export const PALWORLD_PRESET_VALUES: Record<PalworldPresetId, Partial<PalworldSettingsData>> = {
  casual: {
    ExpRate: 2.0,
    PalCaptureRate: 2.0,
    PalSpawnNumRate: 1.0,
    CollectionDropRate: 2.0,
    CollectionObjectHpRate: 0.75,
    EnemyDropItemRate: 2.0,
    WorkSpeedRate: 2.0,
    DayTimeSpeedRate: 1.0,
    NightTimeSpeedRate: 1.5,
    PlayerStaminaDecreaceRate: 0.7,
    PlayerStomachDecreaceRate: 0.7,
    PalStaminaDecreaceRate: 0.8,
    PalStomachDecreaceRate: 0.8,
    DeathPenalty: 'None',
    PalEggDefaultHatchingTime: 1.0,
    BuildObjectDeteriorationDamageRate: 0.0,
    bEnableInvaderEnemy: false,
    bIsPvP: false,
    bEnablePlayerToPlayerDamage: false,
  },
  normal: {
    ExpRate: 1.0,
    PalCaptureRate: 1.0,
    PalSpawnNumRate: 1.0,
    CollectionDropRate: 1.0,
    CollectionObjectHpRate: 1.0,
    EnemyDropItemRate: 1.0,
    WorkSpeedRate: 1.0,
    DayTimeSpeedRate: 1.0,
    NightTimeSpeedRate: 1.0,
    PlayerStaminaDecreaceRate: 1.0,
    PlayerStomachDecreaceRate: 1.0,
    PalStaminaDecreaceRate: 1.0,
    PalStomachDecreaceRate: 1.0,
    DeathPenalty: 'All',
    PalEggDefaultHatchingTime: 72.0,
    BuildObjectDeteriorationDamageRate: 1.0,
    bEnableInvaderEnemy: true,
    bIsPvP: false,
    bEnablePlayerToPlayerDamage: false,
  },
  hard: {
    ExpRate: 0.8,
    PalCaptureRate: 0.8,
    PalSpawnNumRate: 1.5,
    CollectionDropRate: 0.8,
    CollectionObjectHpRate: 1.5,
    EnemyDropItemRate: 1.0,
    WorkSpeedRate: 1.0,
    DayTimeSpeedRate: 1.0,
    NightTimeSpeedRate: 0.8,
    PlayerStaminaDecreaceRate: 1.3,
    PlayerStomachDecreaceRate: 1.3,
    PalStaminaDecreaceRate: 1.2,
    PalStomachDecreaceRate: 1.2,
    DeathPenalty: 'All',
    PalEggDefaultHatchingTime: 72.0,
    BuildObjectDeteriorationDamageRate: 1.5,
    bEnableInvaderEnemy: true,
    bIsPvP: false,
    bEnablePlayerToPlayerDamage: false,
  },
};

export interface PalworldOptionEntry {
  key: string;
  rawValue: string;
}

export interface ParsedPalworldIni {
  headerLines: string[];
  optionLineIndex: number;
  entries: PalworldOptionEntry[];
  trailerLines: string[];
}

/**
 * Extracts the exact balanced inner content of `OptionSettings=(...)` respecting
 * double-quoted strings and nested parentheses (e.g., `CrossplayPlatforms=(Steam,Xbox)`).
 */
export function findOptionSettingsSpan(
  content: string
): { start: number; innerStart: number; innerEnd: number; end: number } | null {
  const match = /OptionSettings=\(/i.exec(content);
  if (!match || match.index === undefined) return null;
  const start = match.index;
  const innerStart = start + match[0].length;

  let depth = 1;
  let inQuotes = false;
  for (let i = innerStart; i < content.length; i++) {
    const ch = content[i];
    if (ch === '"' && content[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return { start, innerStart, innerEnd: i, end: i + 1 };
      }
    }
  }
  return null;
}

/**
 * Losslessly tokenizes the inner body of `OptionSettings=(Key=Val,Quoted="A, B",Nested=(X,Y))`.
 */
export function parseOptionSettingsInner(inner: string): PalworldOptionEntry[] {
  const entries: PalworldOptionEntry[] = [];
  let tokenStart = 0;
  let depth = 0;
  let inQuotes = false;

  const pushToken = (rawToken: string) => {
    const trimmed = rawToken.trim();
    if (!trimmed) return;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return;
    const key = trimmed.slice(0, eqIdx).trim();
    const rawValue = trimmed.slice(eqIdx + 1).trim();
    if (key) {
      entries.push({ key, rawValue });
    }
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '"' && inner[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      pushToken(inner.slice(tokenStart, i));
      tokenStart = i + 1;
    }
  }
  pushToken(inner.slice(tokenStart));

  return entries;
}

export function serializeOptionSettingsEntries(entries: PalworldOptionEntry[]): string {
  return `OptionSettings=(${entries.map((e) => `${e.key}=${e.rawValue}`).join(',')})`;
}

/**
 * Losslessly merges `updates` into a `PalWorldSettings.ini` string, preserving:
 * - Every unknown/future setting key and its exact value formatting
 * - Original key ordering
 * - Surrounding comments and INI sections
 */
export function mergePalworldOptionSettings(
  content: string,
  updates: Array<{ key: string; rawValue: string }>
): string {
  const span = findOptionSettingsSpan(content);
  const existingEntries = span ? parseOptionSettingsInner(content.slice(span.innerStart, span.innerEnd)) : [];

  const indexByLower = new Map<string, number>();
  existingEntries.forEach((entry, idx) => {
    indexByLower.set(entry.key.toLowerCase(), idx);
  });

  const nextEntries = [...existingEntries];
  for (const upd of updates) {
    const lower = upd.key.toLowerCase();
    const existingIdx = indexByLower.get(lower);
    if (existingIdx !== undefined) {
      nextEntries[existingIdx] = { key: nextEntries[existingIdx].key, rawValue: upd.rawValue };
    } else {
      indexByLower.set(lower, nextEntries.length);
      nextEntries.push({ key: upd.key, rawValue: upd.rawValue });
    }
  }

  const serializedOption = serializeOptionSettingsEntries(nextEntries);
  if (span) {
    const updated = `${content.slice(0, span.start)}${serializedOption}${content.slice(span.end)}`;
    return updated.endsWith('\n') ? updated : `${updated}\n`;
  }

  const trimmed = content.trim();
  if (!trimmed) {
    return `[/Script/Pal.PalGameWorldSettings]\n${serializedOption}\n`;
  }
  if (trimmed.includes('[/Script/Pal.PalGameWorldSettings]')) {
    return `${trimmed}\n${serializedOption}\n`;
  }
  return `${trimmed}\n\n[/Script/Pal.PalGameWorldSettings]\n${serializedOption}\n`;
}

function formatPalFloat(val: number): string {
  return Number(val).toFixed(6);
}

function formatPalBool(val: boolean): string {
  return val ? 'True' : 'False';
}

function parsePalNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw.replace(/^"|"$/g, '').trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parsePalBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const clean = raw.replace(/^"|"$/g, '').trim().toLowerCase();
  if (clean === 'true' || clean === '1') return true;
  if (clean === 'false' || clean === '0') return false;
  return fallback;
}

function parsePalDeathPenalty(raw: string | undefined): PalworldSettingsData['DeathPenalty'] {
  const clean = (raw ?? '').replace(/^"|"$/g, '').trim();
  if (clean === 'None' || clean === 'Item' || clean === 'ItemAndEquipment' || clean === 'All') {
    return clean;
  }
  return 'All';
}

const VISUAL_FIELD_KEYS = new Set<string>([
  'exprate',
  'palcapturerate',
  'palspawnnumrate',
  'collectiondroprate',
  'collectionobjecthprate',
  'enemydropitemrate',
  'workspeedrate',
  'daytimespeedrate',
  'nighttimespeedrate',
  'playerstaminadecreacerate',
  'playerstomachdecreacerate',
  'palstaminadecreacerate',
  'palstomachdecreacerate',
  'deathpenalty',
  'basecampmaxnum',
  'basecampmaxnuminguild',
  'basecampworkermaxnum',
  'paleggdefaulthatchingtime',
  'buildobjectdeteriorationdamagerate',
  'dropitemmaxnum',
  'benableinvaderenemy',
  'bispvp',
  'benableplayertopalyerdamage',
  'benableplayertoplayerdamage',
  'benablefriendlyfire',
  'benablefasttravel',
  'bexistplayerafterlogout',
  'guildplayermaxnum',
]);

function resolvePalworldIniPath(serverDir: string, platform: NodeJS.Platform = process.platform): string {
  const preferred = platform === 'win32' ? 'WindowsServer' : 'LinuxServer';
  const alternate = platform === 'win32' ? 'LinuxServer' : 'WindowsServer';
  const preferredPath = path.join(serverDir, 'Pal', 'Saved', 'Config', preferred, 'PalWorldSettings.ini');
  if (fs.existsSync(preferredPath)) return preferredPath;
  const altPath = path.join(serverDir, 'Pal', 'Saved', 'Config', alternate, 'PalWorldSettings.ini');
  if (fs.existsSync(altPath)) return altPath;
  return preferredPath;
}

export function formatPalworldSettingsUpdates(
  settings: PalworldSettingsData
): Array<{ key: string; rawValue: string }> {
  return [
    { key: 'ExpRate', rawValue: formatPalFloat(settings.ExpRate) },
    { key: 'PalCaptureRate', rawValue: formatPalFloat(settings.PalCaptureRate) },
    { key: 'PalSpawnNumRate', rawValue: formatPalFloat(settings.PalSpawnNumRate) },
    { key: 'CollectionDropRate', rawValue: formatPalFloat(settings.CollectionDropRate) },
    { key: 'CollectionObjectHpRate', rawValue: formatPalFloat(settings.CollectionObjectHpRate) },
    { key: 'EnemyDropItemRate', rawValue: formatPalFloat(settings.EnemyDropItemRate) },
    { key: 'WorkSpeedRate', rawValue: formatPalFloat(settings.WorkSpeedRate) },
    { key: 'DayTimeSpeedRate', rawValue: formatPalFloat(settings.DayTimeSpeedRate) },
    { key: 'NightTimeSpeedRate', rawValue: formatPalFloat(settings.NightTimeSpeedRate) },
    { key: 'PlayerStaminaDecreaceRate', rawValue: formatPalFloat(settings.PlayerStaminaDecreaceRate) },
    { key: 'PlayerStomachDecreaceRate', rawValue: formatPalFloat(settings.PlayerStomachDecreaceRate) },
    { key: 'PalStaminaDecreaceRate', rawValue: formatPalFloat(settings.PalStaminaDecreaceRate) },
    { key: 'PalStomachDecreaceRate', rawValue: formatPalFloat(settings.PalStomachDecreaceRate) },
    { key: 'DeathPenalty', rawValue: settings.DeathPenalty },
    { key: 'BaseCampMaxNum', rawValue: String(settings.BaseCampMaxNum) },
    { key: 'BaseCampMaxNumInGuild', rawValue: String(settings.BaseCampMaxNumInGuild) },
    { key: 'BaseCampWorkerMaxNum', rawValue: String(settings.BaseCampWorkerMaxNum) },
    { key: 'PalEggDefaultHatchingTime', rawValue: formatPalFloat(settings.PalEggDefaultHatchingTime) },
    {
      key: 'BuildObjectDeteriorationDamageRate',
      rawValue: formatPalFloat(settings.BuildObjectDeteriorationDamageRate),
    },
    { key: 'DropItemMaxNum', rawValue: String(settings.DropItemMaxNum) },
    { key: 'bEnableInvaderEnemy', rawValue: formatPalBool(settings.bEnableInvaderEnemy) },
    { key: 'bIsPvP', rawValue: formatPalBool(settings.bIsPvP) },
    { key: 'bEnablePlayerToPlayerDamage', rawValue: formatPalBool(settings.bEnablePlayerToPlayerDamage) },
    { key: 'bEnableFriendlyFire', rawValue: formatPalBool(settings.bEnableFriendlyFire) },
    { key: 'bEnableFastTravel', rawValue: formatPalBool(settings.bEnableFastTravel) },
    { key: 'bExistPlayerAfterLogout', rawValue: formatPalBool(settings.bExistPlayerAfterLogout) },
    { key: 'GuildPlayerMaxNum', rawValue: String(settings.GuildPlayerMaxNum) },
  ];
}

export class PalworldSettingsService {
  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  getFilePath(serverDir: string): string {
    return resolvePalworldIniPath(serverDir, this.platform);
  }

  private getBaseContent(
    serverDir: string,
    instance: ServerInstance
  ): { exists: boolean; filePath: string; content: string } {
    const filePath = this.getFilePath(serverDir);
    if (fs.existsSync(filePath)) {
      const existing = fs.readFileSync(filePath, 'utf8');
      if (existing.includes('OptionSettings=')) {
        return { exists: true, filePath, content: existing };
      }
    }

    const defaultPath = path.join(serverDir, 'DefaultPalWorldSettings.ini');
    if (fs.existsSync(defaultPath)) {
      const rawDefault = fs.readFileSync(defaultPath, 'utf8');
      const idx = rawDefault.indexOf('[/Script/Pal.PalGameWorldSettings]');
      return {
        exists: fs.existsSync(filePath),
        filePath,
        content: (idx >= 0 ? rawDefault.slice(idx) : rawDefault).trim() + '\n',
      };
    }

    const fallbackServerName = String(instance.config.SERVER_NAME ?? instance.name)
      .replace(/["\r\n]/g, '')
      .trim();
    const fallback =
      '[/Script/Pal.PalGameWorldSettings]\n' +
      `OptionSettings=(ServerName="${fallbackServerName}",ServerDescription="${String(instance.config.SERVER_DESCRIPTION ?? 'Hosted on demand via ServerForge').replace(/["\r\n]/g, '')}",ServerPlayerMaxNum=${Number(instance.config.MAX_PLAYERS ?? 8)},PublicPort=${instance.ports.game ?? 8211},RCONEnabled=True,RCONPort=${instance.ports.rcon ?? 25575},RESTAPIEnabled=True,RESTAPIPort=${instance.ports.rest ?? 8212})\n`;
    return { exists: false, filePath, content: fallback };
  }

  read(serverDir: string, instance: ServerInstance): PalworldSettingsResponse {
    const { exists, filePath, content } = this.getBaseContent(serverDir, instance);
    const span = findOptionSettingsSpan(content);
    const entries = span ? parseOptionSettingsInner(content.slice(span.innerStart, span.innerEnd)) : [];
    const map = new Map<string, string>();
    for (const e of entries) {
      map.set(e.key.toLowerCase(), e.rawValue);
    }

    const settings = PalworldSettingsDataSchema.parse({
      ExpRate: parsePalNumber(map.get('exprate'), 1.0),
      PalCaptureRate: parsePalNumber(map.get('palcapturerate'), 1.0),
      PalSpawnNumRate: parsePalNumber(map.get('palspawnnumrate'), 1.0),
      CollectionDropRate: parsePalNumber(map.get('collectiondroprate'), 1.0),
      CollectionObjectHpRate: parsePalNumber(map.get('collectionobjecthprate'), 1.0),
      EnemyDropItemRate: parsePalNumber(map.get('enemydropitemrate'), 1.0),
      WorkSpeedRate: parsePalNumber(map.get('workspeedrate'), 1.0),
      DayTimeSpeedRate: parsePalNumber(map.get('daytimespeedrate'), 1.0),
      NightTimeSpeedRate: parsePalNumber(map.get('nighttimespeedrate'), 1.0),
      PlayerStaminaDecreaceRate: parsePalNumber(map.get('playerstaminadecreacerate'), 1.0),
      PlayerStomachDecreaceRate: parsePalNumber(map.get('playerstomachdecreacerate'), 1.0),
      PalStaminaDecreaceRate: parsePalNumber(map.get('palstaminadecreacerate'), 1.0),
      PalStomachDecreaceRate: parsePalNumber(map.get('palstomachdecreacerate'), 1.0),
      DeathPenalty: parsePalDeathPenalty(map.get('deathpenalty')),
      BaseCampMaxNum: Math.round(parsePalNumber(map.get('basecampmaxnum'), 128)),
      BaseCampMaxNumInGuild: Math.round(parsePalNumber(map.get('basecampmaxnuminguild'), 4)),
      BaseCampWorkerMaxNum: Math.round(parsePalNumber(map.get('basecampworkermaxnum'), 15)),
      PalEggDefaultHatchingTime: parsePalNumber(map.get('paleggdefaulthatchingtime'), 72.0),
      BuildObjectDeteriorationDamageRate: parsePalNumber(map.get('buildobjectdeteriorationdamagerate'), 1.0),
      DropItemMaxNum: Math.round(parsePalNumber(map.get('dropitemmaxnum'), 3000)),
      bEnableInvaderEnemy: parsePalBool(map.get('benableinvaderenemy'), true),
      bIsPvP: parsePalBool(map.get('bispvp'), false),
      bEnablePlayerToPlayerDamage: parsePalBool(map.get('benableplayertoplayerdamage'), false),
      bEnableFriendlyFire: parsePalBool(map.get('benablefriendlyfire'), false),
      bEnableFastTravel: parsePalBool(map.get('benablefasttravel'), true),
      bExistPlayerAfterLogout: parsePalBool(map.get('bexistplayerafterlogout'), false),
      GuildPlayerMaxNum: Math.round(parsePalNumber(map.get('guildplayermaxnum'), 20)),
    });

    const preservedKeyCount = entries.filter((e) => !VISUAL_FIELD_KEYS.has(e.key.toLowerCase())).length;

    return {
      exists,
      filePath,
      settings,
      preservedKeyCount,
      rawContent: content,
      presets: PALWORLD_PRESETS,
    };
  }

  write(serverDir: string, instance: ServerInstance, input: PalworldSettingsUpdateInput): PalworldSettingsResponse {
    const filePath = this.getFilePath(serverDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    if (typeof input.rawContent === 'string') {
      if (!findOptionSettingsSpan(input.rawContent)) {
        throw new Error('Invalid PalWorldSettings.ini: missing balanced OptionSettings=(...) block.');
      }
      const normalized = input.rawContent.endsWith('\n') ? input.rawContent : `${input.rawContent}\n`;
      fs.writeFileSync(filePath, normalized, 'utf8');
      return this.read(serverDir, instance);
    }

    const current = this.read(serverDir, instance);
    const presetPatch = input.preset ? PALWORLD_PRESET_VALUES[input.preset] : {};
    const mergedSettings = PalworldSettingsDataSchema.parse({
      ...current.settings,
      ...presetPatch,
      ...(input.settings ?? {}),
    });

    const updates = formatPalworldSettingsUpdates(mergedSettings);
    const nextContent = mergePalworldOptionSettings(current.rawContent, updates);
    fs.writeFileSync(filePath, nextContent, 'utf8');
    return this.read(serverDir, instance);
  }
}
