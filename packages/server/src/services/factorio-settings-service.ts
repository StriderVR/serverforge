import fs from 'node:fs';
import path from 'node:path';
import {
  FactorioMapGenPresetIdSchema,
  FactorioServerSettingsDataSchema,
  FactorioServerSettingsUpdateSchema,
  type FactorioMapGenPresetId,
  type FactorioMapGenPresetInfo,
  type FactorioServerSettingsData,
  type FactorioServerSettingsResponse,
  type FactorioServerSettingsUpdateInput,
  type ServerInstance,
} from '@serverforge/shared';

export const FACTORIO_MAP_GEN_PRESETS: FactorioMapGenPresetInfo[] = [
  {
    id: 'default',
    name: 'Default',
    description: 'Standard balanced Factorio world generation.',
  },
  {
    id: 'rich-resources',
    name: 'Rich Resources',
    description: 'Higher richness resource patches so mines last much longer.',
  },
  {
    id: 'rail-world',
    name: 'Rail World',
    description: 'Large, spread-out ore patches encouraging train networks; biters do not expand.',
  },
  {
    id: 'ribbon-world',
    name: 'Ribbon World',
    description: 'A narrow 128-tile tall strip stretching infinitely east and west.',
  },
  {
    id: 'death-world',
    name: 'Death World',
    description: 'Dense, fast-evolving biters with aggressive pollution absorption.',
  },
  {
    id: 'death-world-marathon',
    name: 'Death World Marathon',
    description: 'Death World enemies combined with expensive Marathon-style research.',
  },
  {
    id: 'marathon',
    name: 'Marathon',
    description: 'Slower progression with higher technology cost multiplier.',
  },
  {
    id: 'lakes',
    name: 'Lakes',
    description: 'Frequent water bodies and natural choke points.',
  },
  {
    id: 'island',
    name: 'Island',
    description: 'A single large starting island surrounded by an endless ocean.',
  },
];

const MANAGED_VISUAL_KEYS = new Set<string>([
  'name',
  'description',
  'tags',
  'max_players',
  'visibility',
  'game_password',
  'require_user_verification',
  'max_upload_in_kilobytes_per_second',
  'auto_pause',
  'only_admins_can_pause_the_game',
  'autosave_interval',
  'autosave_slots',
  'autosave_only_on_server',
  'non_blocking_saving',
  'afk_autokick_interval',
  'admins',
]);

const REDACTED_TOKEN_PLACEHOLDER = '********';

/**
 * Strips `//` and `/* ... *\/` comments outside JSON string literals so hand-edited
 * Factorio `server-settings.json` files with comments still parse cleanly.
 */
export function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Builds a valid Factorio 2.0 `map-gen-settings.json` object for a named preset and optional seed.
 */
export function buildFactorioMapGenSettingsJson(
  presetId: FactorioMapGenPresetId,
  seed?: number | null
): Record<string, unknown> {
  const validPreset = FactorioMapGenPresetIdSchema.parse(presetId);
  const base: Record<string, unknown> = {
    seed: typeof seed === 'number' && Number.isInteger(seed) && seed >= 0 ? seed : null,
  };

  switch (validPreset) {
    case 'default':
      return base;
    case 'rich-resources':
      return {
        ...base,
        autoplace_controls: {
          coal: { richness: 2 },
          'copper-ore': { richness: 2 },
          'crude-oil': { richness: 2 },
          'iron-ore': { richness: 2 },
          stone: { richness: 2 },
          'uranium-ore': { richness: 2 },
        },
      };
    case 'rail-world':
      return {
        ...base,
        autoplace_controls: {
          coal: { frequency: 0.333333, size: 3 },
          'copper-ore': { frequency: 0.333333, size: 3 },
          'crude-oil': { frequency: 0.333333, size: 3 },
          'iron-ore': { frequency: 0.333333, size: 3 },
          stone: { frequency: 0.333333, size: 3 },
          'uranium-ore': { frequency: 0.333333, size: 3 },
        },
      };
    case 'ribbon-world':
      return {
        ...base,
        height: 128,
        autoplace_controls: {
          coal: { frequency: 3, size: 0.5, richness: 2 },
          'copper-ore': { frequency: 3, size: 0.5, richness: 2 },
          'crude-oil': { frequency: 3, size: 0.5, richness: 2 },
          'iron-ore': { frequency: 3, size: 0.5, richness: 2 },
          stone: { frequency: 3, size: 0.5, richness: 2 },
          'uranium-ore': { frequency: 3, size: 0.5, richness: 2 },
        },
        water: 0.25,
        starting_area: 3,
      };
    case 'death-world':
    case 'death-world-marathon':
      return {
        ...base,
        starting_area: 0.75,
        autoplace_controls: {
          'enemy-base': { frequency: 2, size: 2 },
        },
      };
    case 'marathon':
      return base;
    case 'lakes':
      return {
        ...base,
        water: 2,
        terrain_segmentation: 2,
      };
    case 'island':
      return {
        ...base,
        property_expression_names: {
          elevation: 'elevation_island',
        },
      };
  }
}

/**
 * Builds optional `map-settings.json` overrides for presets that modify biter expansion,
 * evolution, or recipe/technology multipliers (e.g. Rail World, Death World, Marathon).
 */
export function buildFactorioMapSettingsJson(presetId: FactorioMapGenPresetId): Record<string, unknown> | null {
  switch (presetId) {
    case 'rail-world':
      return {
        enemy_expansion: {
          enabled: false,
        },
      };
    case 'death-world':
      return {
        pollution: {
          ageing: 0.5,
          enemy_attack_pollution_consumption_modifier: 0.5,
        },
        enemy_evolution: {
          time_factor: 0.00002,
          pollution_factor: 0.0000012,
        },
      };
    case 'death-world-marathon':
      return {
        pollution: {
          ageing: 0.5,
          enemy_attack_pollution_consumption_modifier: 0.5,
        },
        enemy_evolution: {
          time_factor: 0.00002,
          pollution_factor: 0.0000012,
        },
        difficulty_settings: {
          technology_price_multiplier: 4,
        },
      };
    case 'marathon':
      return {
        difficulty_settings: {
          technology_price_multiplier: 4,
        },
      };
    default:
      return null;
  }
}

function defaultSettingsForInstance(instance: ServerInstance): FactorioServerSettingsData {
  return FactorioServerSettingsDataSchema.parse({
    name: instance.name || 'ServerForge Factorio',
    description: 'Hosted on demand via ServerForge',
    tags: ['serverforge'],
    max_players: Number(instance.config.MAX_PLAYERS ?? 10) || 10,
    visibility: { public: false, lan: true },
    game_password: String(instance.config.SERVER_PASSWORD ?? ''),
    require_user_verification: true,
    max_upload_in_kilobytes_per_second: 0,
    auto_pause: true,
    only_admins_can_pause_the_game: true,
    autosave_interval: 10,
    autosave_slots: 5,
    autosave_only_on_server: true,
    non_blocking_saving: false,
    afk_autokick_interval: 0,
    admins: [],
  });
}

function coerceSettingsFromRaw(
  raw: Record<string, unknown>,
  instance: ServerInstance
): { settings: FactorioServerSettingsData; extraFields: Record<string, unknown> } {
  const defaults = defaultSettingsForInstance(instance);
  const vis = raw.visibility && typeof raw.visibility === 'object' ? (raw.visibility as Record<string, unknown>) : {};
  const tags = Array.isArray(raw.tags)
    ? raw.tags
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim())
        .filter(Boolean)
    : defaults.tags;
  const admins = Array.isArray(raw.admins)
    ? raw.admins
        .filter((a): a is string => typeof a === 'string')
        .map((a) => a.trim())
        .filter(Boolean)
    : defaults.admins;

  const settings = FactorioServerSettingsDataSchema.parse({
    name: typeof raw.name === 'string' ? raw.name : defaults.name,
    description: typeof raw.description === 'string' ? raw.description : defaults.description,
    tags,
    max_players:
      typeof raw.max_players === 'number' && Number.isFinite(raw.max_players)
        ? Math.trunc(raw.max_players)
        : defaults.max_players,
    visibility: {
      public: typeof vis.public === 'boolean' ? vis.public : defaults.visibility.public,
      lan: typeof vis.lan === 'boolean' ? vis.lan : defaults.visibility.lan,
    },
    game_password: typeof raw.game_password === 'string' ? raw.game_password : defaults.game_password,
    require_user_verification:
      typeof raw.require_user_verification === 'boolean'
        ? raw.require_user_verification
        : defaults.require_user_verification,
    max_upload_in_kilobytes_per_second:
      typeof raw.max_upload_in_kilobytes_per_second === 'number' &&
      Number.isFinite(raw.max_upload_in_kilobytes_per_second)
        ? Math.max(0, Math.trunc(raw.max_upload_in_kilobytes_per_second))
        : defaults.max_upload_in_kilobytes_per_second,
    auto_pause: typeof raw.auto_pause === 'boolean' ? raw.auto_pause : defaults.auto_pause,
    only_admins_can_pause_the_game:
      typeof raw.only_admins_can_pause_the_game === 'boolean'
        ? raw.only_admins_can_pause_the_game
        : defaults.only_admins_can_pause_the_game,
    autosave_interval:
      typeof raw.autosave_interval === 'number' && Number.isFinite(raw.autosave_interval)
        ? Math.max(0, Math.trunc(raw.autosave_interval))
        : defaults.autosave_interval,
    autosave_slots:
      typeof raw.autosave_slots === 'number' && Number.isFinite(raw.autosave_slots)
        ? Math.max(1, Math.trunc(raw.autosave_slots))
        : defaults.autosave_slots,
    autosave_only_on_server:
      typeof raw.autosave_only_on_server === 'boolean' ? raw.autosave_only_on_server : defaults.autosave_only_on_server,
    non_blocking_saving:
      typeof raw.non_blocking_saving === 'boolean' ? raw.non_blocking_saving : defaults.non_blocking_saving,
    afk_autokick_interval:
      typeof raw.afk_autokick_interval === 'number' && Number.isFinite(raw.afk_autokick_interval)
        ? Math.max(0, Math.trunc(raw.afk_autokick_interval))
        : defaults.afk_autokick_interval,
    admins,
  });

  const extraFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (MANAGED_VISUAL_KEYS.has(k)) continue;
    if (k === 'token' && typeof v === 'string' && v.trim().length > 0) {
      extraFields[k] = REDACTED_TOKEN_PLACEHOLDER;
    } else {
      extraFields[k] = v;
    }
  }

  return { settings, extraFields };
}

function redactTokenForApi(rawObj: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...rawObj };
  if (typeof copy.token === 'string' && copy.token.trim().length > 0) {
    copy.token = REDACTED_TOKEN_PLACEHOLDER;
  }
  return copy;
}

export class FactorioSettingsService {
  private readRawObject(filePath: string): { exists: boolean; rawObj: Record<string, unknown> } {
    if (!fs.existsSync(filePath)) {
      return { exists: false, rawObj: {} };
    }
    const text = fs.readFileSync(filePath, 'utf8');
    try {
      const parsed = JSON.parse(stripJsonComments(text));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { exists: true, rawObj: parsed as Record<string, unknown> };
      }
    } catch {
      // Fall back to empty object if corrupt
    }
    return { exists: true, rawObj: {} };
  }

  read(serverDir: string, instance: ServerInstance): FactorioServerSettingsResponse {
    const filePath = path.join(serverDir, 'server-settings.json');
    const { exists, rawObj } = this.readRawObject(filePath);
    const { settings, extraFields } = coerceSettingsFromRaw(rawObj, instance);
    const mergedForRaw = exists
      ? redactTokenForApi(rawObj)
      : redactTokenForApi({
          ...settings,
          username: String(instance.config.FACTORIO_USERNAME ?? ''),
          token: String(instance.config.FACTORIO_TOKEN ?? ''),
        });

    return {
      exists,
      filePath,
      settings,
      extraFields,
      rawContent: `${JSON.stringify(mergedForRaw, null, 2)}\n`,
      mapGenPresets: FACTORIO_MAP_GEN_PRESETS,
    };
  }

  write(
    serverDir: string,
    instance: ServerInstance,
    input: FactorioServerSettingsUpdateInput
  ): {
    response: FactorioServerSettingsResponse;
    configPatch: Record<string, string | number>;
  } {
    const parsedInput = FactorioServerSettingsUpdateSchema.parse(input);
    const filePath = path.join(serverDir, 'server-settings.json');
    fs.mkdirSync(serverDir, { recursive: true });

    const { rawObj: existingRaw } = this.readRawObject(filePath);
    let nextObj: Record<string, unknown>;

    if (typeof parsedInput.rawContent === 'string') {
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(stripJsonComments(parsedInput.rawContent));
      } catch (err) {
        throw new Error(`Invalid JSON in server-settings.json: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
        throw new Error('server-settings.json must be a JSON object.');
      }
      nextObj = { ...(parsedRaw as Record<string, unknown>) };
      // Never overwrite an existing real Factorio token with the masked placeholder
      if (nextObj.token === REDACTED_TOKEN_PLACEHOLDER) {
        nextObj.token =
          typeof existingRaw.token === 'string' && existingRaw.token !== REDACTED_TOKEN_PLACEHOLDER
            ? existingRaw.token
            : String(instance.config.FACTORIO_TOKEN ?? '');
      }
    } else {
      const current = coerceSettingsFromRaw(existingRaw, instance).settings;
      const mergedVisual = FactorioServerSettingsDataSchema.parse({
        ...current,
        ...parsedInput.settings,
        visibility: {
          ...current.visibility,
          ...(parsedInput.settings?.visibility ?? {}),
        },
      });
      nextObj = {
        ...existingRaw,
        ...mergedVisual,
      };
      if (nextObj.username === undefined) {
        nextObj.username = String(instance.config.FACTORIO_USERNAME ?? '');
      }
      if (nextObj.token === undefined || nextObj.token === REDACTED_TOKEN_PLACEHOLDER) {
        nextObj.token =
          typeof existingRaw.token === 'string' && existingRaw.token !== REDACTED_TOKEN_PLACEHOLDER
            ? existingRaw.token
            : String(instance.config.FACTORIO_TOKEN ?? '');
      }
    }

    fs.writeFileSync(filePath, `${JSON.stringify(nextObj, null, 2)}\n`, 'utf8');

    const response = this.read(serverDir, instance);
    const configPatch: Record<string, string | number> = {
      MAX_PLAYERS: response.settings.max_players,
      SERVER_PASSWORD: response.settings.game_password,
    };

    return { response, configPatch };
  }
}
