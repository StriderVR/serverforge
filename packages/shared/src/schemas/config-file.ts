import { z } from 'zod';

export const ConfigFileFormatSchema = z.enum([
  'json',
  'ini',
  'unreal-ini',
  'properties',
  'toml',
  'yaml',
]);
export type ConfigFileFormat = z.infer<typeof ConfigFileFormatSchema>;

export const ConfigFileFieldTypeSchema = z.enum([
  'string',
  'number',
  'boolean',
  'select',
  'secret',
]);
export type ConfigFileFieldType = z.infer<typeof ConfigFileFieldTypeSchema>;

export const ConfigFileFieldValueSchema = z.union([z.string(), z.number(), z.boolean()]);
export type ConfigFileFieldValue = z.infer<typeof ConfigFileFieldValueSchema>;

export const ConfigFileFieldOptionSchema = z.object({
  label: z.string().trim().min(1),
  value: ConfigFileFieldValueSchema,
});
export type ConfigFileFieldOption = z.infer<typeof ConfigFileFieldOptionSchema>;

export const ConfigFileFieldSchema = z
  .object({
    key: z.string().trim().min(1),
    label: z.string().trim().min(1),
    description: z.string().trim().min(1).optional(),
    category: z.string().trim().min(1).optional().default('General'),
    type: ConfigFileFieldTypeSchema,
    default: ConfigFileFieldValueSchema.optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().positive().optional(),
    options: z.array(ConfigFileFieldOptionSchema).optional(),
    bindSystem: z.string().trim().min(1).optional(),
    readOnly: z.boolean().optional(),
  })
  .superRefine((field, ctx) => {
    if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['min'],
        message: 'Field min must be less than or equal to max',
      });
    }
    if (field.type === 'select' && (!field.options || field.options.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['options'],
        message: 'Select fields must define at least one option',
      });
    }
  });
export type ConfigFileField = z.infer<typeof ConfigFileFieldSchema>;

export const ConfigFileSpecSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/, 'Config file id must be a lowercase slug'),
  label: z.string().trim().min(1),
  path: z
    .string()
    .trim()
    .min(1)
    .refine((p) => !p.includes('\0') && !p.startsWith('/') && !/^[a-zA-Z]:/.test(p), {
      message: 'Config file path must be relative to the instance directory',
    })
    .refine((p) => !p.replace(/\\/g, '/').split('/').includes('..'), {
      message: 'Config file path must not contain ".." traversal segments',
    }),
  format: ConfigFileFormatSchema,
  restartRequired: z.boolean().optional().default(true),
  fields: z.array(ConfigFileFieldSchema).default([]),
});
export type ConfigFileSpec = z.infer<typeof ConfigFileSpecSchema>;

export interface SchemaConfigSecretState {
  hasValue: boolean;
  revealed: boolean;
}

export interface SchemaConfigLockedField {
  reason: 'bindSystem' | 'readOnly';
  bindSystem?: string;
  systemValue?: ConfigFileFieldValue;
}

export interface SchemaConfigReadResponse {
  fileId: string;
  label: string;
  path: string;
  format: ConfigFileFormat;
  exists: boolean;
  restartRequired: boolean;
  isRunning: boolean;
  fields: ConfigFileField[];
  values: Record<string, ConfigFileFieldValue | null>;
  secretState: Record<string, SchemaConfigSecretState>;
  lockedFields: Record<string, SchemaConfigLockedField>;
  rawContent: string;
}

export const SchemaConfigUpdateInputSchema = z
  .object({
    values: z.record(z.string(), z.union([ConfigFileFieldValueSchema, z.null()])).optional(),
    rawContent: z.string().optional(),
    createIfMissing: z.boolean().optional().default(true),
  })
  .refine((data) => data.values !== undefined || data.rawContent !== undefined, {
    message: 'Either values or rawContent must be provided',
  });
export type SchemaConfigUpdateInput = z.infer<typeof SchemaConfigUpdateInputSchema>;
