import type { ConfigFileField, ConfigFileFieldValue } from '@serverforge/shared';
import {
  formatUnrealBool,
  formatUnrealFloat,
  parseIniBoolean,
  parseIniNumber,
  readIniSection,
  upsertIniSectionKeys,
} from '../../unreal-ini.js';
import {
  coerceFieldValue,
  parseIniFieldKey,
  type ConfigFormatAdapter,
  type ParsedConfigValues,
} from './format-adapter.js';

function formatUnrealValue(value: ConfigFileFieldValue, field?: ConfigFileField): string {
  if (typeof value === 'boolean') {
    return formatUnrealBool(value);
  }
  if (typeof value === 'number') {
    const isFloat = !Number.isInteger(value) || (field?.step !== undefined && !Number.isInteger(field.step));
    return isFloat ? formatUnrealFloat(value) : String(value);
  }
  return String(value).replace(/[\r\n]+/g, ' ');
}

export class UnrealIniConfigAdapter implements ConfigFormatAdapter {
  parse(raw: string, fields: ConfigFileField[]): ParsedConfigValues {
    const sectionCache = new Map<string, Map<string, string>>();
    const values: ParsedConfigValues = {};

    for (const field of fields) {
      const { section, prop } = parseIniFieldKey(field.key);
      if (!section) {
        values[field.key] = field.default ?? null;
        continue;
      }

      const secKey = section.toLowerCase();
      let sectionMap = sectionCache.get(secKey);
      if (!sectionMap) {
        sectionMap = readIniSection(raw, section);
        sectionCache.set(secKey, sectionMap);
      }

      const rawVal = sectionMap.get(prop.toLowerCase());
      if (rawVal === undefined) {
        values[field.key] = field.default ?? null;
      } else if (field.type === 'boolean') {
        values[field.key] = parseIniBoolean(rawVal, typeof field.default === 'boolean' ? field.default : false);
      } else if (field.type === 'number') {
        const fallback = typeof field.default === 'number' ? field.default : Number.NaN;
        const parsed = parseIniNumber(rawVal, fallback);
        values[field.key] = Number.isFinite(parsed) ? parsed : null;
      } else {
        values[field.key] = coerceFieldValue(rawVal, field);
      }
    }

    return values;
  }

  patch(raw: string, updates: ParsedConfigValues, fields: ConfigFileField[]): string {
    const fieldMap = new Map(fields.map((f) => [f.key, f]));
    const bySection = new Map<string, { name: string; entries: Record<string, string> }>();

    for (const [fullKey, val] of Object.entries(updates)) {
      if (val === undefined || val === null) continue;
      const { section, prop } = parseIniFieldKey(fullKey);
      if (!section || !prop) continue;

      const secNorm = section.toLowerCase();
      let bucket = bySection.get(secNorm);
      if (!bucket) {
        bucket = { name: section, entries: {} };
        bySection.set(secNorm, bucket);
      }
      bucket.entries[prop] = formatUnrealValue(val, fieldMap.get(fullKey));
    }

    let nextContent = raw;
    for (const bucket of bySection.values()) {
      nextContent = upsertIniSectionKeys(nextContent, bucket.name, bucket.entries);
    }
    return nextContent;
  }
}
