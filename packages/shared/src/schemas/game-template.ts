import { z } from 'zod';
import { ConfigFileSpecSchema } from './config-file.js';

export const RuntimeKindSchema = z.enum(['docker', 'native']);
export type RuntimeKind = z.infer<typeof RuntimeKindSchema>;

export const PortProtocolSchema = z.enum(['tcp', 'udp', 'both']);
export type PortProtocol = z.infer<typeof PortProtocolSchema>;

export const PortSpecSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]*$/),
  label: z.string().min(1),
  defaultPort: z.number().int().min(1024).max(65535),
  protocol: PortProtocolSchema,
  internalOnly: z.boolean().optional().default(false),
  primary: z.boolean().optional().default(false),
  requiredForWan: z.boolean().optional(),
  notes: z.string().trim().min(1).optional(),
  alternatePortHint: z.number().int().min(1024).max(65535).optional(),
  relativeToPrimaryOffset: z.number().int().min(1).max(10).optional(),
});
export type PortSpec = z.infer<typeof PortSpecSchema>;

export const VolumeSpecSchema = z.object({
  hostSubdir: z.string().min(1),
  containerPath: z.string().min(1),
});
export type VolumeSpec = z.infer<typeof VolumeSpecSchema>;

export const DockerRuntimeSpecSchema = z.object({
  image: z.string().min(1),
  volumes: z.array(VolumeSpecSchema).default([]),
  envTemplate: z.record(z.string(), z.string()).default({}),
  command: z.array(z.string()).optional(),
  stopSignal: z.string().optional(),
});
export type DockerRuntimeSpec = z.infer<typeof DockerRuntimeSpecSchema>;

export const NativeInstallerSchema = z.enum(['steamcmd', 'java', 'download', 'custom']);
export type NativeInstaller = z.infer<typeof NativeInstallerSchema>;

export const NativeRuntimeSpecSchema = z.object({
  installer: NativeInstallerSchema,
  steamAppId: z.number().int().positive().optional(),
  steamBeta: z.string().optional(),
  steamWorkshopAppId: z.number().int().positive().optional(),
  workshopModSubdir: z.string().min(1).optional(),
  downloadUrlTemplate: z.string().optional(),
  executableWindows: z.string().min(1),
  executableLinux: z.string().min(1).optional(),
  argsTemplate: z.string().default(''),
  envTemplate: z.record(z.string(), z.string()).default({}),
  workingSubdir: z.string().optional(),
  saveSubdir: z.string().default('data'),
});
export type NativeRuntimeSpec = z.infer<typeof NativeRuntimeSpecSchema>;

export const QueryProtocolSchema = z.enum([
  'rcon',
  'a2s',
  'minecraft-slp',
  'palworld-rest',
  'satisfactory-api',
  'none',
]);
export type QueryProtocol = z.infer<typeof QueryProtocolSchema>;

export const QuerySpecSchema = z.object({
  protocol: QueryProtocolSchema.default('none'),
  portKey: z.string().optional(),
  rconPortKey: z.string().optional(),
  passwordField: z.string().optional(),
  username: z.string().optional(),
  listPlayersCommand: z.string().optional(),
  listPlayersPattern: z.string().optional(),
  listPlayersCountRegex: z.string().optional(),
  listPlayersNameRegex: z.string().optional(),
});
export type QuerySpec = z.infer<typeof QuerySpecSchema>;

export const PlayerEventsSpecSchema = z.object({
  joinRegex: z.string().min(1).optional(),
  leaveRegex: z.string().min(1).optional(),
});
export type PlayerEventsSpec = z.infer<typeof PlayerEventsSpecSchema>;

export const LifecycleSpecSchema = z.object({
  bootGraceSeconds: z.number().int().min(15).max(1800).default(180),
  gracefulStopTimeoutSeconds: z.number().int().min(5).max(300).default(60),
  saveCommand: z.string().optional(),
  stopCommand: z.string().optional(),
  saveMethod: z.enum(['rcon', 'palworld-rest', 'satisfactory-api', 'stdin', 'none']).default('none'),
});
export type LifecycleSpec = z.infer<typeof LifecycleSpecSchema>;

export const MaintenanceBroadcastCommandSchema = z.union([
  z.literal('unsupported'),
  z
    .string()
    .trim()
    .min(1)
    .refine((cmd) => cmd.includes('{message}'), {
      message: 'maintenance.broadcastCommand must include the {message} placeholder or be "unsupported"',
    }),
]);
export type MaintenanceBroadcastCommand = z.infer<typeof MaintenanceBroadcastCommandSchema>;

export const MaintenanceSpecSchema = z.object({
  broadcastCommand: MaintenanceBroadcastCommandSchema,
  playerCount: z.enum(['query', 'unsupported']),
  escapeSpacesWith: z.string().max(4).optional(),
  escapeJson: z.boolean().optional(),
});
export type MaintenanceSpec = z.infer<typeof MaintenanceSpecSchema>;

export const ConfigFieldTypeSchema = z.enum(['string', 'number', 'boolean', 'select', 'secret']);
export type ConfigFieldType = z.infer<typeof ConfigFieldTypeSchema>;

export const ConfigFieldSchema = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  label: z.string().min(1),
  description: z.string().optional(),
  type: ConfigFieldTypeSchema,
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  options: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  required: z.boolean().optional().default(false),
  autoGenerate: z.boolean().optional().default(false),
});
export type ConfigField = z.infer<typeof ConfigFieldSchema>;

export const GameResourcesSchema = z.object({
  minRamGb: z.number().positive(),
  recommendedRamGb: z.number().positive(),
  minDiskGb: z.number().positive(),
});
export type GameResources = z.infer<typeof GameResourcesSchema>;

export const GameTemplateSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string().min(1),
  shortName: z.string().min(1).max(24),
  group: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/)
    .optional(),
  groupName: z.string().min(1).optional(),
  groupDescription: z.string().min(1).optional(),
  variantLabel: z.string().min(1).optional(),
  variantDescription: z.string().min(1).optional(),
  variantOrder: z.number().int().optional(),
  category: z.enum(['sandbox', 'automation', 'survival', 'factory', 'fps', 'rpg', 'other']).default('other'),
  genres: z.array(z.string().trim().min(1)).optional(),
  description: z.string().min(1),
  accentColor: z.string().optional(),
  steamStoreAppId: z.number().int().positive().optional(),
  boxArtUrl: z.string().url().optional(),
  joinHint: z.string().optional(),
  connectSteps: z.array(z.string().trim().min(1)).optional(),
  networkNotes: z.array(z.string().trim().min(1)).optional(),
  resources: GameResourcesSchema,
  ports: z.array(PortSpecSchema).min(1),
  runtimes: z
    .object({
      preferred: RuntimeKindSchema,
      docker: DockerRuntimeSpecSchema.optional(),
      native: NativeRuntimeSpecSchema.optional(),
    })
    .refine((r) => Boolean(r.docker || r.native), {
      message: 'At least one runtime (docker or native) must be configured',
    }),
  query: QuerySpecSchema.default({ protocol: 'none' }),
  playerEvents: PlayerEventsSpecSchema.optional(),
  lifecycle: LifecycleSpecSchema.default({
    bootGraceSeconds: 180,
    gracefulStopTimeoutSeconds: 60,
    saveMethod: 'none',
  }),
  maintenance: MaintenanceSpecSchema,
  configFields: z.array(ConfigFieldSchema).default([]),
  configFiles: z
    .array(ConfigFileSpecSchema)
    .refine((files) => new Set(files.map((f) => f.id)).size === files.length, {
      message: 'configFiles entries must have unique ids',
    })
    .optional(),
  isCustom: z.boolean().optional().default(false),
});

export type GameTemplate = z.infer<typeof GameTemplateSchema>;

export interface CatalogDeployTile {
  key: string;
  name: string;
  description: string;
  category: GameTemplate['category'];
  genres: string[];
  accentColor?: string;
  steamStoreAppId?: number;
  boxArtUrl?: string;
  isCustom: boolean;
  minRamGb: number;
  hasNative: boolean;
  variants: GameTemplate[];
}

/**
 * Maps a static template `category` enum to a clean human-readable genre label
 * used as a fallback when dynamic Steam Store genres are unavailable.
 */
export function formatCategoryFallbackLabel(category: GameTemplate['category']): string {
  switch (category) {
    case 'factory':
      return 'Simulation';
    case 'automation':
      return 'Strategy';
    case 'sandbox':
      return 'Sandbox';
    case 'survival':
      return 'Survival';
    case 'fps':
      return 'Action';
    case 'rpg':
      return 'RPG';
    default:
      return 'Other';
  }
}

/**
 * Resolves the effective display genres for a game template (prefers dynamic
 * Steam Store genres or explicit YAML `genres`, falling back to `category`).
 */
export function resolveTemplateGenres(template: Pick<GameTemplate, 'genres' | 'category'>): string[] {
  const list = (template.genres ?? []).map((g) => g.trim()).filter(Boolean);
  if (list.length > 0) {
    return Array.from(new Set(list));
  }
  return [formatCategoryFallbackLabel(template.category)];
}

/**
 * Resolves the online box art URL for a game template or deploy tile.
 * Explicit `boxArtUrl` takes precedence; otherwise derives Steam's standard
 * 460x215 header capsule URL from `steamStoreAppId`. Returns `null` when
 * neither is configured (triggering the built-in stylized fallback badge).
 */
export function resolveTemplateBoxArtUrl(
  source: Pick<GameTemplate, 'boxArtUrl' | 'steamStoreAppId'> | null | undefined
): string | null {
  if (!source) return null;
  const explicit = source.boxArtUrl?.trim();
  if (explicit) return explicit;
  if (source.steamStoreAppId && Number.isInteger(source.steamStoreAppId) && source.steamStoreAppId > 0) {
    return `https://cdn.cloudflare.steamstatic.com/steam/apps/${source.steamStoreAppId}/header.jpg`;
  }
  return null;
}

/**
 * Consolidates catalog templates that declare the same `group` into a single
 * deploy tile while leaving standalone templates as single-variant tiles.
 */
export function groupCatalogTemplates(catalog: GameTemplate[]): CatalogDeployTile[] {
  const buckets = new Map<string, GameTemplate[]>();
  const order: string[] = [];

  for (const tpl of catalog) {
    const key = tpl.group?.trim() || tpl.id;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      order.push(key);
    }
    list.push(tpl);
  }

  return order.map((key) => {
    const variants = [...(buckets.get(key) ?? [])].sort((a, b) => {
      const orderDiff = (a.variantOrder ?? 999) - (b.variantOrder ?? 999);
      return orderDiff !== 0 ? orderDiff : a.name.localeCompare(b.name);
    });
    const primary = variants[0];
    const groupName = variants.find((v) => v.groupName)?.groupName ?? primary.name;
    const groupDescription = variants.find((v) => v.groupDescription)?.groupDescription ?? primary.description;
    const accentColor = variants.find((v) => v.accentColor)?.accentColor;
    const boxArtUrl = variants.find((v) => v.boxArtUrl)?.boxArtUrl;
    const steamStoreAppId = variants.find((v) => v.steamStoreAppId)?.steamStoreAppId;
    const genres = Array.from(new Set(variants.flatMap((v) => resolveTemplateGenres(v))));
    return {
      key,
      name: groupName,
      description: groupDescription,
      category: primary.category,
      genres,
      accentColor,
      steamStoreAppId,
      boxArtUrl,
      isCustom: variants.every((v) => Boolean(v.isCustom)),
      minRamGb: Math.min(...variants.map((v) => v.resources.minRamGb)),
      hasNative: variants.some((v) => Boolean(v.runtimes.native)),
      variants,
    };
  });
}
