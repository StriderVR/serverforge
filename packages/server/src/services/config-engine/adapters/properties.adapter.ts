import type { ConfigFileField } from '@serverforge/shared';
import {
  coerceFieldValue,
  detectEol,
  type ConfigFormatAdapter,
  type ParsedConfigValues,
} from './format-adapter.js';

function parsePropertiesLines(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (key) {
      map.set(key, val);
    }
  }
  return map;
}

export class PropertiesConfigAdapter implements ConfigFormatAdapter {
  parse(raw: string, fields: ConfigFileField[]): ParsedConfigValues {
    const parsed = parsePropertiesLines(raw);
    const values: ParsedConfigValues = {};
    for (const field of fields) {
      values[field.key] = coerceFieldValue(parsed.get(field.key), field);
    }
    return values;
  }

  patch(raw: string, updates: ParsedConfigValues, _fields: ConfigFileField[]): string {
    const eol = detectEol(raw);
    const cleanUpdates = new Map<string, string>();
    for (const [rawKey, rawVal] of Object.entries(updates)) {
      const key = rawKey.trim();
      if (!key || key.includes('\n') || key.includes('\r') || key.includes('=')) continue;
      if (rawVal === undefined || rawVal === null) continue;
      cleanUpdates.set(key, String(rawVal).replace(/[\r\n]+/g, ' '));
    }

    if (cleanUpdates.size === 0) return raw;

    const lines = raw.length > 0 ? raw.split(/\r?\n/) : [];
    const seen = new Set<string>();

    const out = lines.map((line) => {
      const trimmed = line.trimStart();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) return line;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) return line;
      const key = line.slice(0, eqIdx).trim();
      if (cleanUpdates.has(key)) {
        seen.add(key);
        const leadingWs = line.match(/^(\s*)/)?.[1] ?? '';
        return `${leadingWs}${key}=${cleanUpdates.get(key)}`;
      }
      return line;
    });

    while (out.length > 0 && out[out.length - 1] === '') {
      out.pop();
    }

    for (const [key, value] of cleanUpdates.entries()) {
      if (!seen.has(key)) {
        out.push(`${key}=${value}`);
      }
    }

    return `${out.join(eol)}${eol}`;
  }
}
