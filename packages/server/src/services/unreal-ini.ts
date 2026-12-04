export interface IniSectionRange {
  name: string;
  headerLineIndex: number;
  endLineIndex: number; // exclusive
}

/**
 * Splits text into lines while remembering its preferred line ending (`\r\n` vs `\n`).
 */
function splitLinesPreserveEol(content: string): { lines: string[]; eol: string } {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  if (!content) return { lines: [], eol };
  return { lines: content.split(/\r?\n/), eol };
}

/**
 * Lists all `[SectionName]` headers in an Unreal INI file, preserving original casing.
 */
export function listIniSections(content: string): string[] {
  const { lines } = splitLinesPreserveEol(content);
  const sections: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length > 2) {
      sections.push(trimmed.slice(1, -1));
    }
  }
  return sections;
}

function findSectionRange(lines: string[], sectionName: string): IniSectionRange | null {
  const target = sectionName.trim().toLowerCase();
  let start = -1;
  let actualName = sectionName;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length > 2) {
      const name = trimmed.slice(1, -1);
      if (start === -1) {
        if (name.trim().toLowerCase() === target) {
          start = i;
          actualName = name;
        }
      } else {
        return { name: actualName, headerLineIndex: start, endLineIndex: i };
      }
    }
  }
  if (start !== -1) {
    return { name: actualName, headerLineIndex: start, endLineIndex: lines.length };
  }
  return null;
}

/**
 * Reads all key=value pairs from a specific `[Section]` in an Unreal INI file.
 * Comment lines (`;`, `#`, `//`) and blank lines are skipped. Keys are matched case-insensitively
 * via the returned Map (keys stored in lowercase for lookup, along with original values).
 */
export function readIniSection(content: string, sectionName: string): Map<string, string> {
  const result = new Map<string, string>();
  const { lines } = splitLinesPreserveEol(content);
  const range = findSectionRange(lines, sectionName);
  if (!range) return result;

  for (let i = range.headerLineIndex + 1; i < range.endLineIndex; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const val = trimmed.slice(eqIdx + 1).trim();
    result.set(key, val);
  }
  return result;
}

/**
 * Updates or inserts keys inside `[sectionName]` while preserving EVERY comment,
 * blank line, key order, and unrelated/third-party mod section byte-for-byte.
 */
export function upsertIniSectionKeys(
  content: string,
  sectionName: string,
  updates: Record<string, string>
): string {
  const entries = Object.entries(updates);
  if (entries.length === 0) return content;

  const { lines, eol } = splitLinesPreserveEol(content);
  const remaining = new Map<string, { key: string; value: string }>();
  for (const [k, v] of entries) {
    remaining.set(k.toLowerCase(), { key: k, value: v });
  }

  const range = findSectionRange(lines, sectionName);
  if (!range) {
    // Append new section at end cleanly
    const out = [...lines];
    while (out.length > 0 && out[out.length - 1] === '') {
      out.pop();
    }
    if (out.length > 0) {
      out.push('');
    }
    out.push(`[${sectionName}]`);
    for (const { key, value } of remaining.values()) {
      out.push(`${key}=${value}`);
    }
    return `${out.join(eol)}${eol}`;
  }

  // Update existing keys in-place inside the section
  const out = [...lines];
  for (let i = range.headerLineIndex + 1; i < range.endLineIndex; i++) {
    const line = out[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const rawKey = line.slice(0, eqIdx).trim();
    const lookup = rawKey.toLowerCase();
    const replacement = remaining.get(lookup);
    if (replacement) {
      const leadingWs = line.match(/^(\s*)/)?.[1] ?? '';
      out[i] = `${leadingWs}${rawKey}=${replacement.value}`;
      remaining.delete(lookup);
    }
  }

  // Insert any keys not already present right before trailing blank lines of the section
  if (remaining.size > 0) {
    let insertAt = range.endLineIndex;
    while (insertAt > range.headerLineIndex + 1 && out[insertAt - 1].trim() === '') {
      insertAt--;
    }
    const newLines = Array.from(remaining.values()).map(({ key, value }) => `${key}=${value}`);
    out.splice(insertAt, 0, ...newLines);
  }

  const joined = out.join(eol);
  return joined.endsWith(eol) ? joined : `${joined}${eol}`;
}

export function parseIniBoolean(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined) return fallback;
  const norm = val.trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  return fallback;
}

export function parseIniNumber(val: string | undefined, fallback: number): number {
  if (val === undefined) return fallback;
  const parsed = Number(val.trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function formatUnrealBool(val: boolean): string {
  return val ? 'True' : 'False';
}

export function formatUnrealFloat(val: number): string {
  if (Number.isInteger(val)) return `${val}.000000`;
  return Number(val.toFixed(6)).toString();
}
