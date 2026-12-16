import type { ConfigFileField } from '@serverforge/shared';
import {
  coerceFieldValue,
  detectEol,
  parseIniFieldKey,
  type ConfigFormatAdapter,
  type ParsedConfigValues,
} from './format-adapter.js';

function isCommentOrBlank(trimmed: string): boolean {
  return !trimmed || trimmed.startsWith(';') || trimmed.startsWith('#') || trimmed.startsWith('//');
}

function parseSectionHeader(trimmed: string): string | null {
  if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length > 2) {
    return trimmed.slice(1, -1).trim();
  }
  return null;
}

export class IniConfigAdapter implements ConfigFormatAdapter {
  parse(raw: string, fields: ConfigFileField[]): ParsedConfigValues {
    const sections = new Map<string, Map<string, string>>();
    const rootKeys = new Map<string, string>();

    let currentSection: string | null = null;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (isCommentOrBlank(trimmed)) continue;

      const header = parseSectionHeader(trimmed);
      if (header !== null) {
        currentSection = header.toLowerCase();
        if (!sections.has(currentSection)) {
          sections.set(currentSection, new Map());
        }
        continue;
      }

      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const prop = line.slice(0, eqIdx).trim().toLowerCase();
      const val = line.slice(eqIdx + 1).trim();
      if (currentSection === null) {
        rootKeys.set(prop, val);
      } else {
        sections.get(currentSection)!.set(prop, val);
      }
    }

    const values: ParsedConfigValues = {};
    for (const field of fields) {
      const { section, prop } = parseIniFieldKey(field.key);
      const lookupKey = prop.toLowerCase();
      const rawValue =
        section === null
          ? rootKeys.get(lookupKey)
          : sections.get(section.toLowerCase())?.get(lookupKey);
      values[field.key] = coerceFieldValue(rawValue, field);
    }
    return values;
  }

  patch(raw: string, updates: ParsedConfigValues, _fields: ConfigFileField[]): string {
    const eol = detectEol(raw);
    const rootUpdates = new Map<string, { key: string; value: string }>();
    const sectionUpdates = new Map<string, { name: string; entries: Map<string, { key: string; value: string }> }>();

    for (const [fullKey, rawVal] of Object.entries(updates)) {
      if (rawVal === undefined || rawVal === null) continue;
      const { section, prop } = parseIniFieldKey(fullKey);
      const cleanVal = String(rawVal).replace(/[\r\n]+/g, ' ');
      if (section === null) {
        rootUpdates.set(prop.toLowerCase(), { key: prop, value: cleanVal });
      } else {
        const secNorm = section.toLowerCase();
        let bucket = sectionUpdates.get(secNorm);
        if (!bucket) {
          bucket = { name: section, entries: new Map() };
          sectionUpdates.set(secNorm, bucket);
        }
        bucket.entries.set(prop.toLowerCase(), { key: prop, value: cleanVal });
      }
    }

    if (rootUpdates.size === 0 && sectionUpdates.size === 0) return raw;

    const lines = raw.length > 0 ? raw.split(/\r?\n/) : [];
    const out: string[] = [];
    let currentSection: string | null = null;
    const visitedSections = new Set<string>();

    const flushPendingForCurrentSection = () => {
      const pending =
        currentSection === null ? rootUpdates : sectionUpdates.get(currentSection)?.entries;
      if (!pending || pending.size === 0) return;

      // Insert right before trailing blank lines of the section
      const trailingBlanks: string[] = [];
      while (out.length > 0 && out[out.length - 1].trim() === '') {
        trailingBlanks.push(out.pop()!);
      }
      for (const { key, value } of pending.values()) {
        out.push(`${key}=${value}`);
      }
      pending.clear();
      while (trailingBlanks.length > 0) {
        out.push(trailingBlanks.pop()!);
      }
    };

    for (const line of lines) {
      const trimmed = line.trim();
      const header = parseSectionHeader(trimmed);
      if (header !== null) {
        flushPendingForCurrentSection();
        currentSection = header.toLowerCase();
        visitedSections.add(currentSection);
        out.push(line);
        continue;
      }

      if (isCommentOrBlank(trimmed)) {
        out.push(line);
        continue;
      }

      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) {
        out.push(line);
        continue;
      }

      const rawKey = line.slice(0, eqIdx).trim();
      const lookup = rawKey.toLowerCase();
      const targetMap =
        currentSection === null ? rootUpdates : sectionUpdates.get(currentSection)?.entries;
      const replacement = targetMap?.get(lookup);
      if (replacement) {
        const leadingWs = line.match(/^(\s*)/)?.[1] ?? '';
        const sepMatch = line.slice(0, eqIdx + 1).match(/(\s*=\s*)$/);
        const eqBefore = sepMatch ? sepMatch[1] : '=';
        const afterEqWs = line.slice(eqIdx + 1).match(/^(\s*)/)?.[1] ?? '';
        const separator = eqBefore.includes(' ') || afterEqWs.includes(' ') ? ' = ' : '=';
        out.push(`${leadingWs}${rawKey}${separator}${replacement.value}`);
        targetMap!.delete(lookup);
      } else {
        out.push(line);
      }
    }

    flushPendingForCurrentSection();

    // Append any sections that were not present in the original file
    for (const [secNorm, bucket] of sectionUpdates.entries()) {
      if (visitedSections.has(secNorm) || bucket.entries.size === 0) continue;
      while (out.length > 0 && out[out.length - 1] === '') {
        out.pop();
      }
      if (out.length > 0) {
        out.push('');
      }
      out.push(`[${bucket.name}]`);
      for (const { key, value } of bucket.entries.values()) {
        out.push(`${key}=${value}`);
      }
    }

    while (out.length > 0 && out[out.length - 1] === '') {
      out.pop();
    }

    return `${out.join(eol)}${eol}`;
  }
}
