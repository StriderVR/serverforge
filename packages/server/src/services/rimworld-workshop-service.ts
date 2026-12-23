import { spawn } from 'node:child_process';
import path from 'node:path';
import type {
  RimWorldFetchMissingResponse,
  RimWorldModResolutionSource,
  RimWorldModsResponse,
  RimWorldResolveWorkshopResponse,
  RimWorldWorkshopModEntry,
  ServerInstance,
} from '@serverforge/shared';
import { ensureSteamCmd } from '../runtimes/steamcmd-helper.js';
import {
  buildDefaultRimWorldMods,
  parseRimWorldAboutXml,
  parseRimWorldDescriptionPackageId,
  readExistingRimWorldModConfig,
  RIMWORLD_BUILTIN_DLCS,
  RIMWORLD_ESSENTIAL_MODS,
  RIMWORLD_WORKSHOP_APP_ID,
  scanRimWorldWorkshopOnDisk,
  writeRimWorldModConfig,
  type RimWorldOnDiskMeta,
} from './rimworld-mod-config.js';
import { parseSteamWorkshopInput } from './zomboid-workshop-service.js';

export {
  buildDefaultRimWorldMods,
  parseRimWorldAboutXml,
  parseRimWorldDescriptionPackageId,
  RIMWORLD_BUILTIN_DLCS,
  RIMWORLD_ESSENTIAL_MODS,
  RIMWORLD_WORKSHOP_APP_ID,
  scanRimWorldWorkshopOnDisk,
  writeRimWorldModConfig,
};

const STEAM_GET_COLLECTION_URL = 'https://api.steampowered.com/ISteamRemoteStorage/GetCollectionDetails/v1/';
const STEAM_GET_PUBLISHED_FILE_URL = 'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/';

export type RimWorldSteamCmdRunner = (
  steamCmdBin: string,
  args: string[],
  onLog: (line: string) => void
) => Promise<{ exitCode: number }>;

export interface RimWorldWorkshopServiceOptions {
  fetchImpl?: typeof fetch;
  runSteamCmdImpl?: RimWorldSteamCmdRunner;
  ensureSteamCmdImpl?: typeof ensureSteamCmd;
}

interface SteamPublishedFileDetail {
  publishedfileid: string;
  result?: number;
  title?: string;
  description?: string;
  preview_url?: string;
  file_size?: number | string;
  time_updated?: number;
  consumer_app_id?: number;
}

interface StoredModManifest {
  allowAllMods?: boolean;
  enforceSettings?: boolean;
  mods?: RimWorldWorkshopModEntry[];
}

function defaultSteamCmdRunner(
  steamCmdBin: string,
  args: string[],
  onLog: (line: string) => void
): Promise<{ exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(steamCmdBin, args, {
      cwd: path.dirname(steamCmdBin),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pipe = (stream: NodeJS.ReadableStream | null) => {
      if (!stream) return;
      let buf = '';
      stream.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const l of lines) if (l.trim()) onLog(l.trim());
      });
      stream.on('end', () => {
        if (buf.trim()) onLog(buf.trim());
      });
    };
    pipe(child.stdout);
    pipe(child.stderr);
    child.on('error', reject);
    child.on('close', (code) => resolve({ exitCode: code ?? 1 }));
  });
}

export class RimWorldWorkshopService {
  private readonly fetchImpl: typeof fetch;
  private readonly runSteamCmdImpl: RimWorldSteamCmdRunner;
  private readonly ensureSteamCmdImpl: typeof ensureSteamCmd;

  constructor(options: RimWorldWorkshopServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.runSteamCmdImpl = options.runSteamCmdImpl ?? defaultSteamCmdRunner;
    this.ensureSteamCmdImpl = options.ensureSteamCmdImpl ?? ensureSteamCmd;
  }

  private async fetchCollectionDetails(collectionId: string): Promise<{ exists: boolean; childIds: string[] }> {
    const params = new URLSearchParams();
    params.set('collectioncount', '1');
    params.set('publishedfileids[0]', collectionId);

    const res = await this.fetchImpl(STEAM_GET_COLLECTION_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    if (!res.ok) throw new Error(`Steam Workshop Collection API returned HTTP ${res.status}.`);
    const data = (await res.json()) as {
      response?: {
        collectiondetails?: Array<{
          result?: number;
          children?: Array<{ publishedfileid?: string; sortorder?: number }>;
        }>;
      };
    };
    const details = data.response?.collectiondetails?.[0];
    if (!details || details.result !== 1 || !Array.isArray(details.children) || details.children.length === 0) {
      return { exists: false, childIds: [] };
    }
    const sorted = [...details.children].sort((a, b) => (a.sortorder ?? 0) - (b.sortorder ?? 0));
    const childIds = sorted.map((c) => String(c.publishedfileid ?? '').trim()).filter((id) => /^\d+$/.test(id));
    return { exists: childIds.length > 0, childIds };
  }

  async fetchPublishedFileDetails(ids: string[]): Promise<Map<string, SteamPublishedFileDetail>> {
    const map = new Map<string, SteamPublishedFileDetail>();
    const unique = Array.from(new Set(ids.filter((id) => /^\d+$/.test(id))));
    for (let i = 0; i < unique.length; i += 100) {
      const chunk = unique.slice(i, i + 100);
      const params = new URLSearchParams();
      params.set('itemcount', String(chunk.length));
      chunk.forEach((id, idx) => {
        params.set(`publishedfileids[${idx}]`, id);
      });

      const res = await this.fetchImpl(STEAM_GET_PUBLISHED_FILE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
      if (!res.ok) throw new Error(`Steam Workshop Item API returned HTTP ${res.status}.`);
      const data = (await res.json()) as { response?: { publishedfiledetails?: SteamPublishedFileDetail[] } };
      for (const item of data.response?.publishedfiledetails ?? []) {
        if (item.publishedfileid) map.set(String(item.publishedfileid), item);
      }
    }
    return map;
  }

  private buildEntryFromSteam(
    workshopId: string,
    detail: SteamPublishedFileDetail | undefined,
    disk: RimWorldOnDiskMeta | undefined
  ): RimWorldWorkshopModEntry {
    const essential = RIMWORLD_ESSENTIAL_MODS.find((e) => e.workshopId === workshopId);
    const descPkg = detail?.description ? parseRimWorldDescriptionPackageId(detail.description) : null;
    let packageId = '';
    let source: RimWorldModResolutionSource = 'missing';
    if (essential) {
      packageId = essential.packageId;
      source = 'builtin';
    } else if (disk?.packageId) {
      packageId = disk.packageId;
      source = 'about.xml';
    } else if (descPkg) {
      packageId = descPkg;
      source = 'description';
    }

    const fileSizeRaw = detail?.file_size !== undefined ? Number(detail.file_size) : NaN;
    return {
      workshopId,
      packageId,
      name: disk?.name || detail?.title?.trim() || essential?.name || `Workshop #${workshopId}`,
      policy: 'required',
      isBuiltin: Boolean(essential),
      previewUrl: detail?.preview_url || null,
      workshopUrl: `https://steamcommunity.com/sharedfiles/filedetails/?id=${workshopId}`,
      fileSizeBytes: Number.isFinite(fileSizeRaw) && fileSizeRaw >= 0 ? Math.round(fileSizeRaw) : null,
      updatedAt: detail?.time_updated ? new Date(detail.time_updated * 1000).toISOString() : null,
      supportedVersions: disk?.supportedVersions ?? [],
      source,
    };
  }

  async resolveWorkshopInput(input: string, serverDir?: string): Promise<RimWorldResolveWorkshopResponse> {
    const sourceId = parseSteamWorkshopInput(input);
    if (!sourceId) {
      throw new Error('Could not find a numeric Steam Workshop ID in that URL or value.');
    }

    const collection = await this.fetchCollectionDetails(sourceId);
    const isCollection = collection.exists;
    const targetIds = isCollection ? collection.childIds : [sourceId];
    const detailsMap = await this.fetchPublishedFileDetails(isCollection ? [sourceId, ...targetIds] : targetIds);
    const diskMap = serverDir
      ? scanRimWorldWorkshopOnDisk(serverDir, targetIds)
      : new Map<string, RimWorldOnDiskMeta>();

    const collectionDetail = isCollection ? detailsMap.get(sourceId) : undefined;
    const items: RimWorldWorkshopModEntry[] = [];
    let skippedNonRimWorldCount = 0;

    for (const wid of targetIds) {
      const detail = detailsMap.get(wid);
      if (detail && detail.consumer_app_id && detail.consumer_app_id !== RIMWORLD_WORKSHOP_APP_ID) {
        skippedNonRimWorldCount += 1;
        continue;
      }
      if (!isCollection && detail && detail.result !== undefined && detail.result !== 1) {
        throw new Error(`Steam Workshop item ${wid} was not found or is private.`);
      }
      items.push(this.buildEntryFromSteam(wid, detail, diskMap.get(wid)));
    }

    return {
      kind: isCollection ? 'collection' : 'item',
      sourceId,
      collectionTitle: collectionDetail?.title?.trim() || null,
      collectionUrl: isCollection ? `https://steamcommunity.com/sharedfiles/filedetails/?id=${sourceId}` : null,
      items,
      skippedNonRimWorldCount,
    };
  }

  async getInstanceMods(instance: ServerInstance, serverDir: string): Promise<RimWorldModsResponse> {
    const modConfigPath = path.join(serverDir, 'Configs', 'ModConfig.json');
    const onDiskConfig = readExistingRimWorldModConfig(modConfigPath);

    let storedManifest: StoredModManifest | null = null;
    if (typeof instance.config.RIMWORLD_MOD_MANIFEST === 'string' && instance.config.RIMWORLD_MOD_MANIFEST.trim()) {
      try {
        storedManifest = JSON.parse(instance.config.RIMWORLD_MOD_MANIFEST) as StoredModManifest;
      } catch {
        storedManifest = null;
      }
    }

    let mods: RimWorldWorkshopModEntry[];
    if (storedManifest?.mods && storedManifest.mods.length > 0) {
      mods = storedManifest.mods.map((m) => ({ ...m }));
    } else if (onDiskConfig?.ModConfigs && onDiskConfig.ModConfigs.length > 0) {
      mods = onDiskConfig.ModConfigs.map((entry) => {
        const pkgId = String(entry.ModID ?? '')
          .trim()
          .toLowerCase();
        const dlc = RIMWORLD_BUILTIN_DLCS.find((d) => d.packageId === pkgId);
        const essential = RIMWORLD_ESSENTIAL_MODS.find((e) => e.packageId === pkgId);
        return {
          workshopId: essential?.workshopId ?? null,
          packageId: pkgId,
          name: String(entry.ModName ?? dlc?.name ?? essential?.name ?? pkgId).trim() || pkgId,
          policy: entry.Type === 1 ? 'optional' : 'required',
          isBuiltin: Boolean(dlc?.essential || essential),
          previewUrl: null,
          workshopUrl: essential
            ? `https://steamcommunity.com/sharedfiles/filedetails/?id=${essential.workshopId}`
            : null,
          fileSizeBytes: null,
          updatedAt: null,
          supportedVersions: [],
          source: dlc || essential ? 'builtin' : 'manual',
        };
      });
    } else {
      mods = buildDefaultRimWorldMods();
    }

    const workshopIds = mods.map((m) => m.workshopId).filter((id): id is string => Boolean(id));
    const diskMap = scanRimWorldWorkshopOnDisk(serverDir, workshopIds);
    for (const mod of mods) {
      if (!mod.workshopId) continue;
      const disk = diskMap.get(mod.workshopId);
      if (disk) {
        if (!mod.packageId && disk.packageId) {
          mod.packageId = disk.packageId;
          mod.source = 'about.xml';
        }
        if (disk.supportedVersions.length > 0) mod.supportedVersions = disk.supportedVersions;
      }
    }

    return {
      allowAllMods:
        onDiskConfig?.AllowAllMods !== undefined
          ? Boolean(onDiskConfig.AllowAllMods)
          : Boolean(storedManifest?.allowAllMods),
      enforceSettings:
        onDiskConfig?.EnforceSettings !== undefined
          ? Boolean(onDiskConfig.EnforceSettings)
          : Boolean(storedManifest?.enforceSettings),
      steamWorkshopUrl: String(instance.config.STEAM_WORKSHOP_URL ?? '').trim(),
      mods,
      modConfigPath,
      missingPackageIdCount: mods.filter((m) => !m.packageId.trim()).length,
    };
  }

  async fetchMissingWorkshopItems(
    serverDir: string,
    toolsDir: string,
    workshopIds: string[]
  ): Promise<RimWorldFetchMissingResponse> {
    const validIds = Array.from(new Set(workshopIds.filter((id) => /^\d+$/.test(id))));
    const logs: string[] = [];
    const onLog = (line: string) => logs.push(line);

    const steamCmdBin = await this.ensureSteamCmdImpl(toolsDir, onLog);
    const args = ['+force_install_dir', serverDir, '+login', 'anonymous'];
    for (const id of validIds) {
      args.push('+workshop_download_item', String(RIMWORLD_WORKSHOP_APP_ID), id);
    }
    args.push('+quit');

    await this.runSteamCmdImpl(steamCmdBin, args, onLog);
    const diskMap = scanRimWorldWorkshopOnDisk(serverDir, validIds);

    const resolved: RimWorldFetchMissingResponse['resolved'] = {};
    const unresolvedIds: string[] = [];
    for (const id of validIds) {
      const meta = diskMap.get(id);
      if (meta?.packageId) {
        resolved[id] = { packageId: meta.packageId, name: meta.name, supportedVersions: meta.supportedVersions };
      } else {
        unresolvedIds.push(id);
      }
    }
    return { fetchedIds: validIds, resolved, unresolvedIds, logs };
  }
}
