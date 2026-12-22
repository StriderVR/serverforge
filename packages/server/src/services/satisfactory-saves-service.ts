import fs from 'node:fs';
import path from 'node:path';
import type { SatisfactorySaveEntry, SatisfactorySavesResponse, ServerInstance } from '@serverforge/shared';
import { SatisfactoryApiClient } from './satisfactory-api-client.js';

const MAX_SAV_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB (aligns with Fastify octet-stream limit)

/**
 * Sanitizes a Satisfactory save name or filename, strictly enforcing the `.sav`
 * extension (whitelisted safely under Host Lockdown without allowing executables).
 */
export function sanitizeSatisfactorySaveName(raw: string): { saveName: string; filename: string } {
  const base = path.basename(raw.trim());
  const withoutExt = base.replace(/\.sav$/i, '');
  const cleaned = withoutExt
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 80);
  if (!cleaned) {
    throw new Error('Save name must contain letters or numbers.');
  }
  return { saveName: cleaned, filename: `${cleaned}.sav` };
}

/**
 * Validates that a raw uploaded filename strictly has a `.sav` extension.
 */
export function assertSatisfactorySavFilename(raw: string): { saveName: string; filename: string } {
  const base = path.basename(raw.trim());
  if (!base.toLowerCase().endsWith('.sav')) {
    throw new Error('Only Satisfactory .sav files can be uploaded here.');
  }
  return sanitizeSatisfactorySaveName(base);
}

export class SatisfactorySavesService {
  getSavesDir(serverDir: string, localAppDataOverride?: string): string {
    const serverLocalDir = path.join(serverDir, 'FactoryGame', 'Saved', 'SaveGames', 'server');
    if (fs.existsSync(serverLocalDir)) {
      return serverLocalDir;
    }
    // On Windows dedicated servers, Satisfactory sometimes writes to %LOCALAPPDATA%\FactoryGame\Saved\SaveGames\server
    const localAppData = localAppDataOverride ?? (process.platform === 'win32' ? process.env.LOCALAPPDATA : undefined);
    if (localAppData) {
      const winLocalDir = path.join(localAppData, 'FactoryGame', 'Saved', 'SaveGames', 'server');
      if (fs.existsSync(winLocalDir)) {
        return winLocalDir;
      }
    }
    return serverLocalDir;
  }

  private createClient(instance: ServerInstance, host = '127.0.0.1'): SatisfactoryApiClient | null {
    const token = String(instance.config.SATISFACTORY_API_TOKEN ?? '').trim();
    const port = instance.ports.game ?? 7777;
    if (!token || !port) return null;
    const expectedCertFingerprint = String(instance.config.SATISFACTORY_CERT_FINGERPRINT ?? '').trim() || null;
    return new SatisfactoryApiClient({ host, port, token, expectedCertFingerprint });
  }

  private readDiskSaves(savesDir: string): Map<string, { filename: string; sizeBytes: number; modifiedAt: string }> {
    const map = new Map<string, { filename: string; sizeBytes: number; modifiedAt: string }>();
    if (!fs.existsSync(savesDir)) return map;
    for (const entry of fs.readdirSync(savesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.sav')) continue;
      const fullPath = path.join(savesDir, entry.name);
      const stat = fs.statSync(fullPath);
      const saveName = entry.name.replace(/\.sav$/i, '');
      map.set(saveName.toLowerCase(), {
        filename: entry.name,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      });
    }
    return map;
  }

  async listSaves(
    serverDir: string,
    instance: ServerInstance,
    options?: { clientOverride?: SatisfactoryApiClient | null; isRunningOverride?: boolean }
  ): Promise<SatisfactorySavesResponse> {
    const savesDir = this.getSavesDir(serverDir);
    const diskSaves = this.readDiskSaves(savesDir);
    const paired = Boolean(String(instance.config.SATISFACTORY_API_TOKEN ?? '').trim());
    const serverRunning = options?.isRunningOverride ?? instance.status === 'running';

    let activeSessionName: string | null = null;
    let source: 'api' | 'disk' | 'hybrid' = 'disk';
    let apiWarning: string | null = null;
    const mergedByKey = new Map<string, SatisfactorySaveEntry>();

    // Seed from disk first
    for (const [key, d] of diskSaves.entries()) {
      const saveName = d.filename.replace(/\.sav$/i, '');
      mergedByKey.set(key, {
        saveName,
        filename: d.filename,
        sessionName: saveName,
        sizeBytes: d.sizeBytes,
        modifiedAt: d.modifiedAt,
        playDurationSeconds: null,
        isActive: false,
        source: 'disk',
      });
    }

    if (serverRunning && (paired || options?.clientOverride)) {
      const client = options?.clientOverride !== undefined ? options.clientOverride : this.createClient(instance);
      if (client) {
        try {
          const [sessionsRes, stateRes] = await Promise.all([
            client.enumerateSessions(),
            client.queryServerState().catch(() => null),
          ]);
          activeSessionName =
            stateRes?.state.activeSessionName ||
            sessionsRes.sessions[sessionsRes.currentSessionIndex]?.sessionName ||
            null;

          for (const group of sessionsRes.sessions) {
            for (const header of group.saveHeaders) {
              if (!header.saveName) continue;
              const key = header.saveName.toLowerCase();
              const diskEntry = diskSaves.get(key);
              const existing = mergedByKey.get(key);
              const modifiedAt = header.saveDateTime || diskEntry?.modifiedAt || new Date().toISOString();
              mergedByKey.set(key, {
                saveName: header.saveName,
                filename: diskEntry?.filename ?? `${header.saveName}.sav`,
                sessionName: header.sessionName || group.sessionName || header.saveName,
                sizeBytes: diskEntry?.sizeBytes ?? existing?.sizeBytes ?? 0,
                modifiedAt,
                playDurationSeconds: header.playDurationSeconds ?? null,
                isActive: Boolean(
                  activeSessionName &&
                    (header.sessionName === activeSessionName || group.sessionName === activeSessionName)
                ),
                source: diskEntry ? 'both' : 'api',
              });
            }
          }

          source = diskSaves.size > 0 ? 'hybrid' : 'api';
        } catch (err) {
          apiWarning = `Live Satisfactory API unavailable (${err instanceof Error ? err.message : 'unknown error'}); listing .sav files from disk.`;
        }
      }
    }

    const saves = Array.from(mergedByKey.values()).sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime();
    });

    return {
      savesDir,
      source,
      paired,
      serverRunning,
      activeSessionName,
      saves,
      apiWarning,
    };
  }

  /**
   * Uploads a `.sav` file. If a save with the same name already exists on disk,
   * creates a timestamped safety copy inside `<savesDir>/.backups/` before overwriting.
   */
  async uploadSave(
    serverDir: string,
    instance: ServerInstance,
    rawFilename: string,
    buffer: Buffer,
    options?: {
      loadImmediately?: boolean;
      enableAdvancedGameSettings?: boolean;
      clientOverride?: SatisfactoryApiClient | null;
      isRunningOverride?: boolean;
    }
  ): Promise<{
    uploaded: SatisfactorySaveEntry;
    backupFile: string | null;
    loadedViaApi: boolean;
  }> {
    const { saveName, filename } = assertSatisfactorySavFilename(rawFilename);
    if (buffer.length === 0) {
      throw new Error('Uploaded .sav file is empty.');
    }
    if (buffer.length > MAX_SAV_UPLOAD_BYTES) {
      throw new Error(
        `Save file exceeds the maximum allowed upload size (${Math.round(MAX_SAV_UPLOAD_BYTES / (1024 * 1024))} MB).`
      );
    }

    const savesDir = this.getSavesDir(serverDir);
    fs.mkdirSync(savesDir, { recursive: true });
    const targetPath = path.join(savesDir, filename);

    // Automatic safety backup before overwriting an existing save name
    let backupFile: string | null = null;
    if (fs.existsSync(targetPath)) {
      const backupDir = path.join(savesDir, '.backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupFile = `${saveName}-pre-overwrite-${stamp}.sav`;
      fs.copyFileSync(targetPath, path.join(backupDir, backupFile));
    }

    const paired = Boolean(String(instance.config.SATISFACTORY_API_TOKEN ?? '').trim());
    const serverRunning = options?.isRunningOverride ?? instance.status === 'running';
    let loadedViaApi = false;

    if (serverRunning && (paired || options?.clientOverride)) {
      const client = options?.clientOverride !== undefined ? options.clientOverride : this.createClient(instance);
      if (client) {
        await client.uploadSaveGame(saveName, buffer, {
          loadSaveGame: Boolean(options?.loadImmediately),
          enableAdvancedGameSettings: Boolean(options?.enableAdvancedGameSettings),
        });
        loadedViaApi = Boolean(options?.loadImmediately);
        // Mirror onto disk if not already written by mock/local server so disk list stays consistent
        if (!fs.existsSync(targetPath)) {
          fs.writeFileSync(targetPath, buffer);
        }
      } else {
        fs.writeFileSync(targetPath, buffer);
      }
    } else {
      fs.writeFileSync(targetPath, buffer);
    }

    const stat = fs.existsSync(targetPath) ? fs.statSync(targetPath) : null;
    return {
      uploaded: {
        saveName,
        filename,
        sessionName: saveName,
        sizeBytes: stat?.size ?? buffer.length,
        modifiedAt: (stat?.mtime ?? new Date()).toISOString(),
        playDurationSeconds: null,
        isActive: loadedViaApi,
        source: serverRunning && paired ? 'both' : 'disk',
      },
      backupFile,
      loadedViaApi,
    };
  }

  async downloadSave(
    serverDir: string,
    instance: ServerInstance,
    rawName: string,
    options?: { clientOverride?: SatisfactoryApiClient | null; isRunningOverride?: boolean }
  ): Promise<{ filename: string; buffer: Buffer }> {
    const { saveName, filename } = sanitizeSatisfactorySaveName(rawName);
    const savesDir = this.getSavesDir(serverDir);
    const diskPath = path.join(savesDir, filename);

    const paired = Boolean(String(instance.config.SATISFACTORY_API_TOKEN ?? '').trim());
    const serverRunning = options?.isRunningOverride ?? instance.status === 'running';

    if (serverRunning && (paired || options?.clientOverride)) {
      const client = options?.clientOverride !== undefined ? options.clientOverride : this.createClient(instance);
      if (client) {
        try {
          const buffer = await client.downloadSaveGame(saveName);
          return { filename, buffer };
        } catch (err) {
          if (fs.existsSync(diskPath)) {
            return { filename, buffer: fs.readFileSync(diskPath) };
          }
          throw err;
        }
      }
    }

    if (!fs.existsSync(diskPath)) {
      throw new Error(`Satisfactory save "${filename}" not found.`);
    }
    return { filename, buffer: fs.readFileSync(diskPath) };
  }

  async createNamedSave(
    instance: ServerInstance,
    rawSaveName: string,
    options?: { clientOverride?: SatisfactoryApiClient | null; isRunningOverride?: boolean }
  ): Promise<{ saveName: string }> {
    const { saveName } = sanitizeSatisfactorySaveName(rawSaveName);
    const serverRunning = options?.isRunningOverride ?? instance.status === 'running';
    if (!serverRunning) {
      throw new Error('Server must be running to trigger a live Named Save.');
    }
    const client = options?.clientOverride !== undefined ? options.clientOverride : this.createClient(instance);
    if (!client) {
      throw new Error('Pair this Satisfactory server with the HTTPS API first to trigger Named Saves.');
    }
    await client.saveGame(saveName);
    return { saveName };
  }

  async loadSave(
    instance: ServerInstance,
    rawSaveName: string,
    enableAdvancedGameSettings = false,
    options?: { clientOverride?: SatisfactoryApiClient | null; isRunningOverride?: boolean }
  ): Promise<{ saveName: string }> {
    const { saveName } = sanitizeSatisfactorySaveName(rawSaveName);
    const serverRunning = options?.isRunningOverride ?? instance.status === 'running';
    if (!serverRunning) {
      throw new Error('Start the Satisfactory server to load/switch saves live via the HTTPS API.');
    }
    const client = options?.clientOverride !== undefined ? options.clientOverride : this.createClient(instance);
    if (!client) {
      throw new Error('Pair this Satisfactory server with the HTTPS API first to load saves live.');
    }
    await client.loadGame(saveName, enableAdvancedGameSettings);
    return { saveName };
  }
}
