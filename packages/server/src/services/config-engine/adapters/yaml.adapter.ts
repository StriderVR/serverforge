import { parseDocument } from 'yaml';
import type { ConfigFileField } from '@serverforge/shared';
import {
  coerceFieldValue,
  type ConfigFormatAdapter,
  type ParsedConfigValues,
} from './format-adapter.js';

const UNSAFE_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function splitSafeSegments(key: string): string[] {
  const segments = key.split('.').filter(Boolean);
  for (const seg of segments) {
    if (UNSAFE_PATH_KEYS.has(seg)) {
      throw new Error(`Unsafe config key segment: ${seg}`);
    }
  }
  return segments;
}

export class YamlConfigAdapter implements ConfigFormatAdapter {
  parse(raw: string, fields: ConfigFileField[]): ParsedConfigValues {
    const doc = parseDocument(raw.trim() ? raw : '{}');
    if (doc.errors.length > 0) {
      throw new Error(`Invalid YAML config: ${doc.errors[0].message}`);
    }

    const values: ParsedConfigValues = {};
    for (const field of fields) {
      const segments = splitSafeSegments(field.key);
      const rawVal = segments.length > 0 ? doc.getIn(segments) : undefined;
      values[field.key] = coerceFieldValue(rawVal, field);
    }
    return values;
  }

  patch(raw: string, updates: ParsedConfigValues, fields: ConfigFileField[]): string {
    const doc = parseDocument(raw.trim() ? raw : '{}');
    if (doc.errors.length > 0) {
      throw new Error(`Invalid YAML config: ${doc.errors[0].message}`);
    }

    const fieldMap = new Map(fields.map((f) => [f.key, f]));
    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined) continue;
      const segments = splitSafeSegments(key);
      if (segments.length === 0) continue;
      const field = fieldMap.get(key);
      const coerced = field && value !== null ? coerceFieldValue(value, field) : value;
      doc.setIn(segments, coerced);
    }

    const serialized = doc.toString();
    return serialized.endsWith('\n') ? serialized : `${serialized}\n`;
  }
}
