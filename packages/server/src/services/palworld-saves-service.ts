import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  PalworldImportSaveResult,
  PalworldLocalSaveCandidate,
  PalworldLocalSavesResponse,
} from '@serverforge/shared';
import { extractZipSafely } from './backup-scheduler.js';
import { readIniSection, upsertIniSectionKeys } from './unreal-ini.js';

const MAX_PALWORLD_ZIP_BYTES = 100 * 1024 * 1024;
const GAME_USER_SETTINGS_SECTION = '/Script/Pal.PalGameLocalSettings';

export const PALWORLD_HOST_GUID_NOTE =
  'Note on Co-Op Host Character: In Palworld single-player/co-op worlds, the host player is stored under the special GUID 00000000000000000000000000000001.sav. Guests keep their characters automatically, while the former host will need to run a community host-GUID converter (such as palworld-host-save-fix) after joining the dedicated server once if they want to reclaim their host character & guild ownership.';

function resolveConfigSubdir(serverDir: string, platform: NodeJS.Platform = process.platform): string {
  const preferred = platform === 'win32' ? 'WindowsServer' : 'LinuxServer';
  const alt = platform === 'win32' ? 'LinuxServer' : 'WindowsServer';
  const p = path.join(serverDir, 'Pal', 'Saved', 'Config', preferred);
  if (fs.existsSync(p)) return p;
  const a = path.join(serverDir, 'Pal', 'Saved', 'Config', alt);
  if (fs.existsSync(a)) return a;
  return p;
}

function getDirStats(dirPath: string): { sizeBytes: number; fileCount: number; playerFileCount: number } {
  let sizeBytes = 0;
  let fileCount = 0;
  let playerFileCount = 0;

  const walk = (current: string, insidePlayers: boolean) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, insidePlayers || entry.name.toLowerCase() === 'players');
      } else if (entry.isFile()) {
        fileCount++;
        try {
          sizeBytes += fs.statSync(full).size;
        } catch {
          // ignore stat errors
        }
        if (insidePlayers && entry.name.toLowerCase().endsWith('.sav')) {
          playerFileCount++;
        }
      }
    }
  };
  walk(dirPath, false);
  return { sizeBytes, fileCount, playerFileCount };
}

function sanitizeDedicatedServerName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);
  if (!cleaned) {
    throw new Error('DedicatedServerName must contain letters or digits.');
  }
  return cleaned;
}

function findSaveRootContainingLevelSav(rootDir: string, maxDepth = 4): string | null {
  const search = (dir: string, depth: number): string | null => {
    if (depth > maxDepth || !fs.existsSync(dir)) return null;
    if (fs.existsSync(path.join(dir, 'Level.sav'))) {
      return dir;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const found = search(path.join(dir, entry.name), depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return search(rootDir, 0);
}

export class PalworldSavesService {
  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  getDefaultLocalSaveGamesRoot(localAppDataOverride?: string): string {
    const localAppData =
      localAppDataOverride ||
      process.env.LOCALAPPDATA ||
      (this.platform === 'win32'
        ? path.join(os.homedir(), 'AppData', 'Local')
        : path.join(os.homedir(), '.local', 'share'));
    return path.join(localAppData, 'Pal', 'Saved', 'SaveGames');
  }

  getGameUserSettingsPath(serverDir: string): string {
    return path.join(resolveConfigSubdir(serverDir, this.platform), 'GameUserSettings.ini');
  }

  readDedicatedServerName(serverDir: string): string | null {
    const gusPath = this.getGameUserSettingsPath(serverDir);
    if (!fs.existsSync(gusPath)) return null;
    const content = fs.readFileSync(gusPath, 'utf8');
    const localSec = readIniSection(content, GAME_USER_SETTINGS_SECTION);
    const val = localSec.get('dedicatedservername');
    if (val) return val.replace(/^"|"$/g, '').trim() || null;
    // Also check top-level fallback if server wrote DedicatedServerName under PalGameWorldSettings
    const worldSec = readIniSection(content, '/Script/Pal.PalGameWorldSettings');
    const fallback = worldSec.get('dedicatedservername');
    return fallback ? fallback.replace(/^"|"$/g, '').trim() || null : null;
  }

  writeDedicatedServerName(serverDir: string, dedicatedServerName: string): string {
    const gusPath = this.getGameUserSettingsPath(serverDir);
    fs.mkdirSync(path.dirname(gusPath), { recursive: true });
    const existing = fs.existsSync(gusPath) ? fs.readFileSync(gusPath, 'utf8') : '';
    const updated = upsertIniSectionKeys(existing, GAME_USER_SETTINGS_SECTION, {
      DedicatedServerName: dedicatedServerName,
    });
    fs.writeFileSync(gusPath, updated, 'utf8');
    return gusPath;
  }

  scanLocalCoopSaves(
    serverDir: string,
    options?: { localAppDataOverride?: string; hostLockdownActive?: boolean }
  ): PalworldLocalSavesResponse {
    const scannedRoot = this.getDefaultLocalSaveGamesRoot(options?.localAppDataOverride);
    const currentDedicatedServerName = this.readDedicatedServerName(serverDir);
    const dedicatedZeroDir = path.join(serverDir, 'Pal', 'Saved', 'SaveGames', '0');
    const existingDedicatedSavePresent =
      fs.existsSync(dedicatedZeroDir) &&
      fs.readdirSync(dedicatedZeroDir, { withFileTypes: true }).some((e) => e.isDirectory());

    const candidates: PalworldLocalSaveCandidate[] = [];
    if (!options?.hostLockdownActive && fs.existsSync(scannedRoot)) {
      try {
        for (const userEntry of fs.readdirSync(scannedRoot, { withFileTypes: true })) {
          if (!userEntry.isDirectory() || userEntry.name === '0') continue;
          const userDir = path.join(scannedRoot, userEntry.name);
          for (const saveEntry of fs.readdirSync(userDir, { withFileTypes: true })) {
            if (!saveEntry.isDirectory()) continue;
            const saveDir = path.join(userDir, saveEntry.name);
            const levelSavPath = path.join(saveDir, 'Level.sav');
            if (!fs.existsSync(levelSavPath)) continue;

            const stat = fs.statSync(levelSavPath);
            const dirStats = getDirStats(saveDir);
            candidates.push({
              saveHash: saveEntry.name,
              steamUserId: userEntry.name,
              fullPath: saveDir,
              modifiedAt: stat.mtime.toISOString(),
              sizeBytes: dirStats.sizeBytes,
              playerFileCount: dirStats.playerFileCount,
              hasLevelMeta: fs.existsSync(path.join(saveDir, 'LevelMeta.sav')),
            });
          }
        }
      } catch {
        // ignore unreadable local folders
      }
    }

    candidates.sort((a, b) => new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime());

    return {
      scannedRoot,
      currentDedicatedServerName,
      existingDedicatedSavePresent,
      hostLockdownActive: Boolean(options?.hostLockdownActive),
      candidates,
    };
  }

  importFromFolder(
    serverDir: string,
    sourceFolder: string,
    options?: { dedicatedServerName?: string }
  ): PalworldImportSaveResult {
    const resolvedSrc = path.resolve(sourceFolder.trim());
    if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isDirectory()) {
      throw new Error(`Save source folder does not exist: ${resolvedSrc}`);
    }

    const actualSaveRoot = findSaveRootContainingLevelSav(resolvedSrc);
    if (!actualSaveRoot) {
      throw new Error(
        `No Level.sav found inside "${resolvedSrc}". Select a Palworld save folder containing Level.sav and Players/.`
      );
    }

    const rawName = options?.dedicatedServerName?.trim() || path.basename(actualSaveRoot);
    const dedicatedServerName = sanitizeDedicatedServerName(rawName);

    const saveGamesRoot = path.join(serverDir, 'Pal', 'Saved', 'SaveGames');
    const dedicatedZeroDir = path.join(saveGamesRoot, '0');
    fs.mkdirSync(dedicatedZeroDir, { recursive: true });

    // Pre-import safety backup of any existing dedicated saves in SaveGames/0/
    let backupDir: string | null = null;
    const existingEntries = fs.readdirSync(dedicatedZeroDir, { withFileTypes: true });
    if (existingEntries.length > 0) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupDir = path.join(saveGamesRoot, '.pre-import-backups', `dedicated-0-${stamp}`);
      fs.mkdirSync(backupDir, { recursive: true });
      fs.cpSync(dedicatedZeroDir, backupDir, { recursive: true, force: true });
    }

    const targetSaveDir = path.join(dedicatedZeroDir, dedicatedServerName);
    if (fs.existsSync(targetSaveDir)) {
      fs.rmSync(targetSaveDir, { recursive: true, force: true });
    }
    fs.mkdirSync(targetSaveDir, { recursive: true });
    fs.cpSync(actualSaveRoot, targetSaveDir, { recursive: true, force: true });

    const gameUserSettingsPath = this.writeDedicatedServerName(serverDir, dedicatedServerName);
    const stats = getDirStats(targetSaveDir);

    return {
      ok: true,
      dedicatedServerName,
      targetSaveDir,
      gameUserSettingsPath,
      backupDir,
      copiedFiles: stats.fileCount,
      playerFileCount: stats.playerFileCount,
      guidMigrationNote: PALWORLD_HOST_GUID_NOTE,
    };
  }

  importFromZip(
    serverDir: string,
    zipBuffer: Buffer,
    options?: { dedicatedServerName?: string; originalFilename?: string }
  ): PalworldImportSaveResult {
    if (zipBuffer.length === 0) {
      throw new Error('Uploaded Palworld save ZIP archive is empty.');
    }
    if (zipBuffer.length > MAX_PALWORLD_ZIP_BYTES) {
      throw new Error(
        `ZIP archive exceeds the maximum allowed size (${Math.round(MAX_PALWORLD_ZIP_BYTES / (1024 * 1024))} MB).`
      );
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-palworld-import-'));
    try {
      const zipPath = path.join(tmpRoot, 'upload.zip');
      const extractDir = path.join(tmpRoot, 'extracted');
      fs.writeFileSync(zipPath, zipBuffer);
      extractZipSafely(zipPath, extractDir);

      const saveRoot = findSaveRootContainingLevelSav(extractDir);
      if (!saveRoot) {
        throw new Error(
          'Uploaded ZIP archive does not contain a Level.sav file. Zip your Palworld save folder (containing Level.sav and Players/) and try again.'
        );
      }

      const fallbackBase =
        path.resolve(saveRoot) === path.resolve(extractDir)
          ? (options?.originalFilename ?? 'ImportedPalworldSave').replace(/\.zip$/i, '')
          : path.basename(saveRoot);

      return this.importFromFolder(serverDir, saveRoot, {
        dedicatedServerName: options?.dedicatedServerName?.trim() || fallbackBase,
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}
