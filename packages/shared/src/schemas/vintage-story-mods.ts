import { z } from 'zod';

export const VintageStoryModInfoSchema = z.object({
  modid: z.string().min(1),
  name: z.string().min(1),
  version: z.string().default(''),
  description: z.string().optional(),
  authors: z.array(z.string()).optional(),
  side: z.string().optional(),
});
export type VintageStoryModInfo = z.infer<typeof VintageStoryModInfoSchema>;

export const VintageStoryInstalledModSchema = z.object({
  filename: z.string().min(1),
  enabled: z.boolean(),
  sizeBytes: z.number().int().nonnegative(),
  modifiedAt: z.string(),
  ext: z.enum(['.zip', '.cs']),
  modInfo: VintageStoryModInfoSchema.nullable(),
});
export type VintageStoryInstalledMod = z.infer<typeof VintageStoryInstalledModSchema>;

export const VintageStoryInstalledModsResponseSchema = z.object({
  modsDir: z.string(),
  serverVersion: z.string().nullable(),
  channel: z.enum(['stable', 'unstable']),
  mods: z.array(VintageStoryInstalledModSchema),
});
export type VintageStoryInstalledModsResponse = z.infer<typeof VintageStoryInstalledModsResponseSchema>;

export const VintageStoryModDbReleaseSchema = z.object({
  releaseId: z.number().int().nonnegative(),
  modVersion: z.string(),
  filename: z.string(),
  fileId: z.number().int().positive().nullable(),
  downloadUrl: z.string(),
  gameVersions: z.array(z.string()),
  downloads: z.number().int().nonnegative(),
  created: z.string(),
  changelog: z.string().nullable(),
});
export type VintageStoryModDbRelease = z.infer<typeof VintageStoryModDbReleaseSchema>;

export const VintageStoryModDbSummarySchema = z.object({
  modId: z.number().int().positive(),
  assetId: z.number().int().nonnegative(),
  name: z.string(),
  summary: z.string(),
  author: z.string(),
  urlAlias: z.string().nullable(),
  logoUrl: z.string().nullable(),
  side: z.string(),
  type: z.string(),
  downloads: z.number().int().nonnegative(),
  follows: z.number().int().nonnegative(),
  tags: z.array(z.string()),
  modIdStrs: z.array(z.string()),
  lastReleased: z.string().nullable(),
});
export type VintageStoryModDbSummary = z.infer<typeof VintageStoryModDbSummarySchema>;

export const VintageStoryModDbDetailSchema = VintageStoryModDbSummarySchema.extend({
  homepageUrl: z.string().nullable(),
  sourceCodeUrl: z.string().nullable(),
  releases: z.array(VintageStoryModDbReleaseSchema),
});
export type VintageStoryModDbDetail = z.infer<typeof VintageStoryModDbDetailSchema>;

export const VintageStoryModDbInstallRequestSchema = z.object({
  modId: z.union([z.number().int().positive(), z.string().trim().min(1).max(128)]),
  releaseId: z.number().int().positive().optional(),
  gameVersion: z.string().trim().max(32).optional(),
});
export type VintageStoryModDbInstallRequest = z.infer<typeof VintageStoryModDbInstallRequestSchema>;

export const VintageStoryModToggleRequestSchema = z.object({
  filename: z.string().trim().min(1).max(255),
});
export type VintageStoryModToggleRequest = z.infer<typeof VintageStoryModToggleRequestSchema>;

export const VintageStoryModInstallResultSchema = z.object({
  ok: z.literal(true),
  installed: VintageStoryInstalledModSchema,
  replacedFiles: z.array(z.string()),
  release: VintageStoryModDbReleaseSchema,
  compatible: z.boolean(),
});
export type VintageStoryModInstallResult = z.infer<typeof VintageStoryModInstallResultSchema>;
