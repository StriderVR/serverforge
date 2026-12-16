import type { ConfigFileField } from '@serverforge/shared';
import {
  coerceFieldValue,
  detectEol,
  getDotPath,
  setDotPath,
  type ConfigFormatAdapter,
  type ParsedConfigValues,
} from './format-adapter.js';

function detectJsonIndent(raw: string): string | number {
  const match = raw.match(/\n([ \t]+)"/);
  if (!match) return 2;
  const indent = match[1];
  if (indent.startsWith('\t')) return '\t';
  return Math.min(8, Math.max(2, indent.length));
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const parsed: unknown = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON config file root must be an object.');
  }
  return parsed as Record<string, unknown>;
}

export class JsonConfigAdapter implements ConfigFormatAdapter {
  parse(raw: string, fields: ConfigFileField[]): ParsedConfigValues {
    const doc = parseJsonObject(raw);
    const values: ParsedConfigValues = {};
    for (const field of fields) {
      const rawValue = getDotPath(doc, field.key);
      values[field.key] = coerceFieldValue(rawValue, field);
    }
    return values;
  }

  patch(raw: string, updates: ParsedConfigValues, fields: ConfigFileField[]): string {
    const eol = detectEol(raw);
    const indent = detectJsonIndent(raw);
    const doc = parseJsonObject(raw);
    const fieldMap = new Map(fields.map((f) => [f.key, f]));

    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined) continue;
      const field = fieldMap.get(key);
      const coerced = field && value !== null ? coerceFieldValue(value, field) : value;
      setDotPath(doc, key, coerced);
    }

    const serialized = JSON.stringify(doc, null, indent);
    const withEol = eol === '\r\n' ? serialized.replace(/\n/g, '\r\n') : serialized;
    return `${withEol}${eol}`;
  }
}
