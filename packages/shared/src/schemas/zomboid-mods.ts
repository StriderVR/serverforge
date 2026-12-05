import { z } from 'zod';

export const ZomboidModFormatSchema = z.enum(['b42', 'b41']);
export type ZomboidModFormat = z.infer<typeof ZomboidModFormatSchema>;

export const ZomboidModResolutionSourceSchema = z.enum(['mod.info', 'description', 'manual', 'missing']);
export type ZomboidModResolutionSource = z.infer<typeof ZomboidModResolutionSourceSchema>;

export const ZomboidSubModEntrySchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().default(true),
  name: z.string().nullable().optional(),
  mapFolders: z.array(z.string()).default([]),
});
export type ZomboidSubModEntry = z.infer<typeof ZomboidSubModEntrySchema>;

export const ZomboidWorkshopModEntrySchema = z.object({
  workshopId: z.string().regex(/^\d+$/, 'Workshop ID must be numeric'),
  title: z.string().nullable().default(null),
  previewUrl: z.string().nullable().default(null),
  workshopUrl: z.string(),
  fileSizeBytes: z.number().int().nonnegative().nullable().default(null),
  updatedAt: z.string().nullable().default(null),
  source: ZomboidModResolutionSourceSchema,
  subMods: z.array(ZomboidSubModEntrySchema).default([]),
  mapFolders: z.array(z.string()).default([]),
});
export type ZomboidWorkshopModEntry = z.infer<typeof ZomboidWorkshopModEntrySchema>;

export const ZomboidModsResponseSchema = z.object({
  mods: z.array(ZomboidWorkshopModEntrySchema),
  modFormat: ZomboidModFormatSchema,
  mapFolders: z.array(z.string()),
  workshopItemsLine: z.string(),
  modsLine: z.string(),
  mapLine: z.string(),
  iniPath: z.string(),
  missingModIdCount: z.number().int().nonnegative(),
  restarted: z.boolean().optional(),
});
export type ZomboidModsResponse = z.infer<typeof ZomboidModsResponseSchema>;

export const ZomboidResolveWorkshopRequestSchema = z.object({
  input: z.string().trim().min(1, 'Paste a Steam Workshop Collection URL, Mod URL, or numeric ID.'),
});
export type ZomboidResolveWorkshopRequest = z.infer<typeof ZomboidResolveWorkshopRequestSchema>;

export const ZomboidResolveWorkshopResponseSchema = z.object({
  kind: z.enum(['collection', 'item']),
  sourceId: z.string(),
  collectionTitle: z.string().nullable(),
  items: z.array(ZomboidWorkshopModEntrySchema),
  skippedNonZomboidCount: z.number().int().nonnegative(),
});
export type ZomboidResolveWorkshopResponse = z.infer<typeof ZomboidResolveWorkshopResponseSchema>;

export const ZomboidFetchMissingRequestSchema = z.object({
  workshopIds: z.array(z.string().regex(/^\d+$/)).min(1).max(100),
});
export type ZomboidFetchMissingRequest = z.infer<typeof ZomboidFetchMissingRequestSchema>;

export const ZomboidFetchMissingResponseSchema = z.object({
  fetchedIds: z.array(z.string()),
  resolved: z.record(
    z.string(),
    z.object({
      subMods: z.array(ZomboidSubModEntrySchema),
      mapFolders: z.array(z.string()),
    })
  ),
  unresolvedIds: z.array(z.string()),
  logs: z.array(z.string()),
});
export type ZomboidFetchMissingResponse = z.infer<typeof ZomboidFetchMissingResponseSchema>;

export const ZomboidUpdateModsRequestSchema = z.object({
  mods: z.array(ZomboidWorkshopModEntrySchema),
  modFormat: ZomboidModFormatSchema.default('b42'),
  mapFolders: z.array(z.string()).default([]),
  restartIfRunning: z.boolean().optional(),
});
export type ZomboidUpdateModsRequest = z.infer<typeof ZomboidUpdateModsRequestSchema>;
