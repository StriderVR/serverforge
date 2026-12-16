import type { ConfigFileField, ConfigFileFieldValue } from '@serverforge/shared';

export type ParsedConfigValues = Record<string, ConfigFileFieldValue | null>;

export interface ConfigFormatAdapter {
  parse(raw: string, fields: ConfigFileField[]): ParsedConfigValues;
  patch(raw: string, updates: ParsedConfigValues, fields: ConfigFileField[]): string;
}

const UNSAFE_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Splits an INI field key formatted as `[Section]Key` into section and property name.
 * Flat keys without a `[Section]` prefix return `section: null`.
 */
export function parseIniFieldKey(key: string): { section: string | null; prop: string } {
  const trimmed = key.trim();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx > 1 && closeIdx < trimmed.length - 1) {
      return {
        section: trimmed.slice(1, closeIdx).trim(),
        prop: trimmed.slice(closeIdx + 1).trim(),
      };
    }
  }
  return { section: null, prop: trimmed };
}

/**
 * Reads a value from a nested record using a dot-separated path (e.g. `Rcon.Port`).
 * Falls back to checking the literal key at the root first.
 */
export function getDotPath(obj: Record<string, unknown>, dotPath: string): unknown {
  if (Object.prototype.hasOwnProperty.call(obj, dotPath)) {
    return obj[dotPath];
  }
  const segments = dotPath.split('.').filter(Boolean);
  let cursor: unknown = obj;
  for (const segment of segments) {
    if (UNSAFE_PATH_KEYS.has(segment)) return undefined;
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) {
      return undefined;
    }
    const record = cursor as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, segment)) {
      return undefined;
    }
    cursor = record[segment];
  }
  return cursor;
}

/**
 * Sets a value on a nested record using a dot-separated path, creating intermediate
 * plain objects as needed while preserving sibling keys.
 */
export function setDotPath(obj: Record<string, unknown>, dotPath: string, value: unknown): void {
  const segments = dotPath.split('.').filter(Boolean);
  if (segments.length === 0) return;

  for (const segment of segments) {
    if (UNSAFE_PATH_KEYS.has(segment)) {
      throw new Error(`Unsafe config key segment: ${segment}`);
    }
  }

  let cursor: Record<string, unknown> = obj;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    const next = cursor[seg];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
}

/**
 * Coerces a raw parsed value into the typed representation expected by `field`.
 */
export function coerceFieldValue(raw: unknown, field: ConfigFileField): ConfigFileFieldValue | null {
  if (raw === undefined || raw === null) {
    return field.default ?? null;
  }

  switch (field.type) {
    case 'boolean': {
      if (typeof raw === 'boolean') return raw;
      if (typeof raw === 'number') return raw !== 0;
      const norm = String(raw).trim().toLowerCase();
      if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true;
      if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
      return typeof field.default === 'boolean' ? field.default : false;
    }
    case 'number': {
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
      const num = Number(String(raw).trim());
      if (Number.isFinite(num)) return num;
      return typeof field.default === 'number' ? field.default : null;
    }
    case 'select': {
      if (field.options && field.options.length > 0) {
        const exact = field.options.find((opt) => opt.value === raw);
        if (exact) return exact.value;
        const asString = String(raw).trim();
        const byString = field.options.find((opt) => String(opt.value) === asString);
        if (byString) return byString.value;
      }
      if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
        return raw;
      }
      return field.default ?? null;
    }
    case 'string':
    case 'secret':
    default:
      return String(raw);
  }
}

export function detectEol(content: string): string {
  return content.includes('\r\n') ? '\r\n' : '\n';
}
