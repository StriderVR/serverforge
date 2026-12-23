import { z } from 'zod';

export const RimWorldModPolicySchema = z.enum(['required', 'optional']);
export type RimWorldModPolicy = z.infer<typeof RimWorldModPolicySchema>;

export const RimWorldModResolutionSourceSchema = z.enum([
  'builtin',
  'about.xml',
  'description',
  'manual',
  'missing',
]);
export type RimWorldModResolutionSource = z.infer<typeof RimWorldModResolutionSourceSchema>;

export const RimWorldWorkshopModEntrySchema = z.object({
  workshopId: z.string().regex(/^\d+$/, 'Workshop ID must be numeric').nullable().default(null),
  packageId: z.string().trim().default(''),
  name: z.string().trim().min(1),
  policy: RimWorldModPolicySchema.default('required'),
  isBuiltin: z.boolean().default(false),
  previewUrl: z.string().nullable().default(null),
  workshopUrl: z.string().nullable().default(null),
  fileSizeBytes: z.number().int().nonnegative().nullable().default(null),
  updatedAt: z.string().nullable().default(null),
  supportedVersions: z.array(z.string()).default([]),
  source: RimWorldModResolutionSourceSchema.default('manual'),
});
export type RimWorldWorkshopModEntry = z.infer<typeof RimWorldWorkshopModEntrySchema>;

export const RimWorldModsResponseSchema = z.object({
  allowAllMods: z.boolean(),
  enforceSettings: z.boolean(),
  steamWorkshopUrl: z.string(),
  mods: z.array(RimWorldWorkshopModEntrySchema),
  modConfigPath: z.string(),
  missingPackageIdCount: z.number().int().nonnegative(),
  restarted: z.boolean().optional(),
});
export type RimWorldModsResponse = z.infer<typeof RimWorldModsResponseSchema>;

export const RimWorldResolveWorkshopRequestSchema = z.object({
  input: z.string().trim().min(1, 'Paste a Steam Workshop Collection URL, Mod URL, or numeric ID.'),
});
export type RimWorldResolveWorkshopRequest = z.infer<typeof RimWorldResolveWorkshopRequestSchema>;

export const RimWorldResolveWorkshopResponseSchema = z.object({
  kind: z.enum(['collection', 'item']),
  sourceId: z.string(),
  collectionTitle: z.string().nullable(),
  collectionUrl: z.string().nullable(),
  items: z.array(RimWorldWorkshopModEntrySchema),
  skippedNonRimWorldCount: z.number().int().nonnegative(),
});
export type RimWorldResolveWorkshopResponse = z.infer<typeof RimWorldResolveWorkshopResponseSchema>;

export const RimWorldFetchMissingRequestSchema = z.object({
  workshopIds: z.array(z.string().regex(/^\d+$/)).min(1).max(100),
});
export type RimWorldFetchMissingRequest = z.infer<typeof RimWorldFetchMissingRequestSchema>;

export const RimWorldFetchMissingResponseSchema = z.object({
  fetchedIds: z.array(z.string()),
  resolved: z.record(
    z.string(),
    z.object({
      packageId: z.string(),
      name: z.string().nullable(),
      supportedVersions: z.array(z.string()),
    })
  ),
  unresolvedIds: z.array(z.string()),
  logs: z.array(z.string()),
});
export type RimWorldFetchMissingResponse = z.infer<typeof RimWorldFetchMissingResponseSchema>;

export const RimWorldUpdateModsRequestSchema = z.object({
  allowAllMods: z.boolean().default(false),
  enforceSettings: z.boolean().default(false),
  steamWorkshopUrl: z.string().trim().default(''),
  mods: z.array(RimWorldWorkshopModEntrySchema),
  restartIfRunning: z.boolean().optional(),
});
export type RimWorldUpdateModsRequest = z.infer<typeof RimWorldUpdateModsRequestSchema>;
