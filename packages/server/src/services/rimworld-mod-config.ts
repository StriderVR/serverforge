import fs from 'node:fs';
import path from 'node:path';
import type { RimWorldModPolicy, RimWorldWorkshopModEntry } from '@serverforge/shared';

export const RIMWORLD_WORKSHOP_APP_ID = 294100;

export const RIMWORLD_BUILTIN_DLCS: ReadonlyArray<{ packageId: string; name: string; essential?: boolean }> = [
  { packageId: 'ludeon.rimworld', name: 'Core', essential: true },
  { packageId: 'ludeon.rimworld.royalty', name: 'Royalty' },
  { packageId: 'ludeon.rimworld.ideology', name: 'Ideology' },
  { packageId: 'ludeon.rimworld.biotech', name: 'Biotech' },
  { packageId: 'ludeon.rimworld.anomaly', name: 'Anomaly' },
  { packageId: 'ludeon.rimworld.odyssey', name: 'Odyssey' },
];

export const RIMWORLD_ESSENTIAL_MODS: ReadonlyArray<{ workshopId: string; packageId: string; name: string }> = [
  { workshopId: '2009463077', packageId: 'brrainz.harmony', name: 'Harmony' },
  { workshopId: '3005289691', packageId: 'nova.rimworldtogether', name: 'RimWorld Together' },
];

export interface RimWorldOnDiskMeta {
  packageId: string | null;
  name: string | null;
  supportedVersions: string[];
}

export interface RawRTModConfigEntry {
  Type?: number;
  ModName?: string;
  ModID?: string;
  Settings?: Record<string, unknown> | null;
}

export interface RawRTModConfigFile {
  AllowAllMods?: boolean;
  EnforceSettings?: boolean;
  ModOrder?: Record<string, unknown> | null;
  ModConfigs?: RawRTModConfigEntry[];
}

export function parseRimWorldAboutXml(xml: string): RimWorldOnDiskMeta {
  const pkgMatch = xml.match(/<packageId>\s*([^<\r\n]+?)\s*<\/packageId>/i);
  const nameMatch = xml.match(/<name>\s*([^<\r\n]+?)\s*<\/name>/i);
  const versionsBlock = xml.match(/<supportedVersions>([\s\S]*?)<\/supportedVersions>/i);
  const supportedVersions: string[] = [];
  if (versionsBlock?.[1]) {
    for (const m of versionsBlock[1].matchAll(/<li>\s*([^<\r\n]+?)\s*<\/li>/gi)) {
      const ver = m[1].trim();
      if (ver && !supportedVersions.includes(ver)) supportedVersions.push(ver);
    }
  }
  return {
    packageId: pkgMatch?.[1]?.trim().toLowerCase() || null,
    name: nameMatch?.[1]?.trim() || null,
    supportedVersions,
  };
}

export function parseRimWorldDescriptionPackageId(description: string): string | null {
  const tagMatch = description.match(/<packageId>\s*([A-Za-z0-9_.-]{3,120})\s*<\/packageId>/i);
  if (tagMatch?.[1]) return tagMatch[1].trim().toLowerCase();
  const labelMatch = description.match(/package\s*id\s*[:=]\s*`?([A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)`?/i);
  return labelMatch?.[1]?.trim().toLowerCase() ?? null;
}

export function scanRimWorldWorkshopOnDisk(
  serverDir: string,
  workshopIds?: string[]
): Map<string, RimWorldOnDiskMeta> {
  const result = new Map<string, RimWorldOnDiskMeta>();
  const contentRoot = path.join(serverDir, 'steamapps', 'workshop', 'content', String(RIMWORLD_WORKSHOP_APP_ID));
  if (!fs.existsSync(contentRoot)) return result;

  const ids =
    workshopIds && workshopIds.length > 0
      ? Array.from(new Set(workshopIds.filter((id) => /^\d+$/.test(id))))
      : fs
          .readdirSync(contentRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
          .map((d) => d.name);

  for (const wid of ids) {
    const aboutPath = path.join(contentRoot, wid, 'About', 'About.xml');
    if (!fs.existsSync(aboutPath)) continue;
    try {
      result.set(wid, parseRimWorldAboutXml(fs.readFileSync(aboutPath, 'utf8')));
    } catch {
      // Ignore unreadable About.xml
    }
  }
  return result;
}

export function buildDefaultRimWorldMods(): RimWorldWorkshopModEntry[] {
  return [
    {
      workshopId: '2009463077',
      packageId: 'brrainz.harmony',
      name: 'Harmony',
      policy: 'required',
      isBuiltin: true,
      previewUrl: null,
      workshopUrl: 'https://steamcommunity.com/sharedfiles/filedetails/?id=2009463077',
      fileSizeBytes: null,
      updatedAt: null,
      supportedVersions: [],
      source: 'builtin',
    },
    {
      workshopId: null,
      packageId: 'ludeon.rimworld',
      name: 'Core',
      policy: 'required',
      isBuiltin: true,
      previewUrl: null,
      workshopUrl: null,
      fileSizeBytes: null,
      updatedAt: null,
      supportedVersions: [],
      source: 'builtin',
    },
    {
      workshopId: '3005289691',
      packageId: 'nova.rimworldtogether',
      name: 'RimWorld Together',
      policy: 'required',
      isBuiltin: true,
      previewUrl: null,
      workshopUrl: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3005289691',
      fileSizeBytes: null,
      updatedAt: null,
      supportedVersions: [],
      source: 'builtin',
    },
  ];
}

export function readExistingRimWorldModConfig(modConfigPath: string): RawRTModConfigFile | null {
  if (!fs.existsSync(modConfigPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(modConfigPath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as RawRTModConfigFile;
    }
  } catch {
    // Ignore malformed JSON
  }
  return null;
}

/**
 * Writes `Configs/ModConfig.json` in RTServer's verified format while preserving
 * existing `ModOrder` and per-mod `Settings` objects (always `null` if absent, never `[]`).
 */
export function writeRimWorldModConfig(
  contentDir: string,
  payload: {
    allowAllMods: boolean;
    enforceSettings: boolean;
    mods: ReadonlyArray<{ packageId: string; name: string; policy: RimWorldModPolicy }>;
  }
): string {
  const configsDir = path.join(contentDir, 'Configs');
  fs.mkdirSync(configsDir, { recursive: true });
  const modConfigPath = path.join(configsDir, 'ModConfig.json');

  const existing = readExistingRimWorldModConfig(modConfigPath);
  const existingSettingsById = new Map<string, Record<string, unknown> | null>();
  for (const entry of existing?.ModConfigs ?? []) {
    const id = typeof entry.ModID === 'string' ? entry.ModID.trim().toLowerCase() : '';
    if (!id) continue;
    const settingsObj =
      entry.Settings && typeof entry.Settings === 'object' && !Array.isArray(entry.Settings) ? entry.Settings : null;
    existingSettingsById.set(id, settingsObj);
  }

  const seenIds = new Set<string>();
  const modConfigs: RawRTModConfigEntry[] = [];
  for (const mod of payload.mods) {
    const modId = mod.packageId.trim().toLowerCase();
    if (!modId || seenIds.has(modId)) continue;
    seenIds.add(modId);
    modConfigs.push({
      Type: mod.policy === 'optional' ? 1 : 0,
      ModName: mod.name.trim() || modId,
      ModID: modId,
      Settings: existingSettingsById.get(modId) ?? null,
    });
  }

  const nextDoc: RawRTModConfigFile = {
    AllowAllMods: Boolean(payload.allowAllMods),
    EnforceSettings: Boolean(payload.enforceSettings),
    ModOrder:
      existing?.ModOrder && typeof existing.ModOrder === 'object' && !Array.isArray(existing.ModOrder)
        ? existing.ModOrder
        : null,
    ModConfigs: modConfigs,
  };

  const tmpPath = `${modConfigPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(nextDoc, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, modConfigPath);
  return modConfigPath;
}
