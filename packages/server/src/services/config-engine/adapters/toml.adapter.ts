import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import type { ConfigFileField } from '@serverforge/shared';
import {
  coerceFieldValue,
  getDotPath,
  setDotPath,
  type ConfigFormatAdapter,
  type ParsedConfigValues,
} from './format-adapter.js';

function parseTomlDocument(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  return parseToml(trimmed) as Record<string, unknown>;
}

export class TomlConfigAdapter implements ConfigFormatAdapter {
  parse(raw: string, fields: ConfigFileField[]): ParsedConfigValues {
    const doc = parseTomlDocument(raw);
    const values: ParsedConfigValues = {};
    for (const field of fields) {
      const rawVal = getDotPath(doc, field.key);
      values[field.key] = coerceFieldValue(rawVal, field);
    }
    return values;
  }

  patch(raw: string, updates: ParsedConfigValues, fields: ConfigFileField[]): string {
    const doc = parseTomlDocument(raw);
    const fieldMap = new Map(fields.map((f) => [f.key, f]));

    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined || value === null) continue;
      const field = fieldMap.get(key);
      const coerced = field ? coerceFieldValue(value, field) : value;
      if (coerced !== null) {
        setDotPath(doc, key, coerced);
      }
    }

    const serialized = stringifyToml(doc);
    return serialized.endsWith('\n') ? serialized : `${serialized}\n`;
  }
}
