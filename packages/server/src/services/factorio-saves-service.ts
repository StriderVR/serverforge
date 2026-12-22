import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  FactorioCreateMapInputSchema,
  type FactorioCreateMapInput,
  type FactorioMapGenPresetId,
  type FactorioSaveEntry,
  type FactorioSavesResponse,
  type ServerInstance,
} from '@serverforge/shared';
import {
  findFactorioExecutableInRoot,
  findLocalFactorioInstallAsync,
  probeWslStatus,
  toWslPath,
  writeFactorioConfigFiles,
  type WslExecFn,
} from '../runtimes/factorio-helper.js';
import {
  FACTORIO_MAP_GEN_PRESETS,
  buildFactorioMapGenSettingsJson,
  buildFactorioMapSettingsJson,
} from './factorio-settings-service.js';

const MAX_SAVE_UPLOAD_BYTES = 256 * 1024 * 1024; // 256 MB

export type SpawnCreateMapFn = (
  cmd: string,
  args: string[],
  cwd: string
) => Promise<{ exitCode: number; output: string }>;

export function sanitizeFactorioSaveFilename(raw: string): string {
  const base = path.basename(raw.trim());
  const withoutZip = base.replace(/\.zip$/i, '');
  const cleaned = withoutZip
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80);
  if (!cleaned) {
    throw new Error('Save filename must contain letters or numbers.');
  }
  return `${cleaned}.zip`;
}

export function isValidZipBuffer(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  // Standard ZIP local file header (PK\x03\x04) or empty archive EOCD (PK\x05\x06)
  return (
    buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05) && (buf[3] === 0x04 || buf[3] === 0x06)
  );
}

export interface BuildCreateMapArgsOptions {
  factorioExePath: string;
  configIniPath: string;
  saveFilePath: string;
  mapGenSettingsPath?: string | null;
  mapSettingsPath?: string | null;
  runViaWsl: boolean;
  wslDistro?: string | null;
}

export function buildFactorioCreateMapCommand(options: BuildCreateMapArgsOptions): {
  cmd: string;
  args: string[];
} {
  const toTargetPath = (p: string) => (options.runViaWsl ? toWslPath(p) : p);
  const factorioArgs = [
    '--config',
    toTargetPath(options.configIniPath),
    '--create',
    toTargetPath(options.saveFilePath),
  ];
  if (options.mapGenSettingsPath) {
    factorioArgs.push('--map-gen-settings', toTargetPath(options.mapGenSettingsPath));
  }
  if (options.mapSettingsPath) {
    factorioArgs.push('--map-settings', toTargetPath(options.mapSettingsPath));
  }

  if (options.runViaWsl) {
    const prefix = options.wslDistro ? ['-d', options.wslDistro, '-e'] : ['-e'];
    return {
      cmd: 'wsl.exe',
      args: [...prefix, toWslPath(options.factorioExePath), ...factorioArgs],
    };
  }

  return {
    cmd: options.factorioExePath,
    args: factorioArgs,
  };
}

async function defaultSpawnCreateMap(
  cmd: string,
  args: string[],
  cwd: string
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, windowsHide: true });
    let output = '';
    proc.stdout?.on('data', (d: Buffer) => {
      output += d.toString('utf8');
    });
    proc.stderr?.on('data', (d: Buffer) => {
      output += d.toString('utf8');
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      resolve({ exitCode: code ?? 1, output });
    });
  });
}

export class FactorioSavesService {
  getSavesDir(serverDir: string): string {
    return path.join(serverDir, 'saves');
  }

  listSaves(serverDir: string, instance: ServerInstance): FactorioSavesResponse {
    const savesDir = this.getSavesDir(serverDir);
    const rawPinned = String(instance.config.ACTIVE_SAVE ?? '').trim();
    const pinnedSave = rawPinned ? path.basename(rawPinned) : null;

    if (!fs.existsSync(savesDir)) {
      return {
        savesDir,
        activeSave: null,
        pinnedSave,
        saves: [],
        mapGenPresets: FACTORIO_MAP_GEN_PRESETS,
      };
    }

    const entries = fs
      .readdirSync(savesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip'))
      .map((e) => {
        const fullPath = path.join(savesDir, e.name);
        const stat = fs.statSync(fullPath);
        return {
          filename: e.name,
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
          mtimeMs: stat.mtimeMs,
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const pinnedExists = pinnedSave ? entries.some((e) => e.filename === pinnedSave) : false;
    const activeSave = pinnedExists ? pinnedSave : (entries[0]?.filename ?? null);

    const saves: FactorioSaveEntry[] = entries.map((e) => ({
      filename: e.filename,
      sizeBytes: e.sizeBytes,
      modifiedAt: e.modifiedAt,
      isActive: e.filename === activeSave,
      isPinned: Boolean(pinnedSave && e.filename === pinnedSave),
    }));

    return {
      savesDir,
      activeSave,
      pinnedSave: pinnedExists ? pinnedSave : null,
      saves,
      mapGenPresets: FACTORIO_MAP_GEN_PRESETS,
    };
  }

  uploadSave(serverDir: string, filename: string, buffer: Buffer): FactorioSaveEntry {
    if (!buffer || buffer.length === 0) {
      throw new Error('Uploaded save file is empty.');
    }
    if (buffer.length > MAX_SAVE_UPLOAD_BYTES) {
      throw new Error('Save file exceeds the 256 MB upload limit.');
    }
    if (!isValidZipBuffer(buffer)) {
      throw new Error('Invalid Factorio save file: expected a valid .zip archive.');
    }

    const safeFilename = sanitizeFactorioSaveFilename(filename);
    const savesDir = this.getSavesDir(serverDir);
    fs.mkdirSync(savesDir, { recursive: true });
    const targetPath = path.join(savesDir, safeFilename);
    fs.writeFileSync(targetPath, buffer);
    const stat = fs.statSync(targetPath);

    return {
      filename: safeFilename,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      isActive: false,
      isPinned: false,
    };
  }

  resolveExistingSavePath(serverDir: string, filename: string): { filename: string; fullPath: string } {
    const safeFilename = sanitizeFactorioSaveFilename(filename);
    const savesDir = path.resolve(this.getSavesDir(serverDir));
    const fullPath = path.resolve(savesDir, safeFilename);
    if (!fullPath.startsWith(savesDir + path.sep)) {
      throw new Error('Invalid save filename.');
    }
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Save file "${safeFilename}" was not found.`);
    }
    return { filename: safeFilename, fullPath };
  }

  deleteSave(serverDir: string, filename: string, instance: ServerInstance): void {
    const { filename: safeFilename, fullPath } = this.resolveExistingSavePath(serverDir, filename);
    const listing = this.listSaves(serverDir, instance);
    if (instance.status === 'running' && listing.activeSave === safeFilename) {
      throw new Error(
        'Cannot delete the currently active save while the Factorio server is running. Stop the server first.'
      );
    }
    fs.unlinkSync(fullPath);
  }

  async createMap(
    serverDir: string,
    instance: ServerInstance,
    input: FactorioCreateMapInput,
    options: {
      platform?: NodeJS.Platform;
      execWsl?: WslExecFn;
      spawnCreateMap?: SpawnCreateMapFn;
    } = {}
  ): Promise<{ filename: string; preset: FactorioMapGenPresetId; seed: number | null; output: string }> {
    const parsed = FactorioCreateMapInputSchema.parse(input);
    const platform = options.platform ?? process.platform;
    const safeFilename = sanitizeFactorioSaveFilename(parsed.saveName);
    const savesDir = this.getSavesDir(serverDir);
    fs.mkdirSync(savesDir, { recursive: true });
    const saveFilePath = path.join(savesDir, safeFilename);

    let factorioExePath = findFactorioExecutableInRoot(serverDir, platform);
    let runViaWsl = false;
    let wslDistro: string | null = null;

    if (!factorioExePath && platform === 'win32') {
      const linuxInDir = findFactorioExecutableInRoot(serverDir, 'linux');
      if (linuxInDir) {
        const wsl = await probeWslStatus({ execWsl: options.execWsl });
        if (wsl.state === 'ready') {
          factorioExePath = linuxInDir;
          runViaWsl = true;
          wslDistro = wsl.distro;
        }
      }
    }

    if (!factorioExePath && platform === 'win32') {
      const local = await findLocalFactorioInstallAsync(platform);
      if (local) {
        factorioExePath = local.exePath;
      }
    }

    if (!factorioExePath) {
      throw new Error(
        'Factorio server binary is not installed yet. Start the server once so ServerForge auto-downloads Factorio, then generate a new map.'
      );
    }

    const { configIniPath } = writeFactorioConfigFiles(serverDir, instance, {
      useWslPaths: runViaWsl,
    });

    const tempDir = path.join(serverDir, '.serverforge-mapgen');
    fs.mkdirSync(tempDir, { recursive: true });
    const mapGenPath = path.join(tempDir, 'map-gen-settings.json');
    const mapGenPayload = buildFactorioMapGenSettingsJson(parsed.preset, parsed.seed ?? null);
    fs.writeFileSync(mapGenPath, `${JSON.stringify(mapGenPayload, null, 2)}\n`, 'utf8');

    const mapSettingsPayload = buildFactorioMapSettingsJson(parsed.preset);
    let mapSettingsPath: string | null = null;
    if (mapSettingsPayload) {
      mapSettingsPath = path.join(tempDir, 'map-settings.json');
      fs.writeFileSync(mapSettingsPath, `${JSON.stringify(mapSettingsPayload, null, 2)}\n`, 'utf8');
    }

    try {
      const { cmd, args } = buildFactorioCreateMapCommand({
        factorioExePath,
        configIniPath,
        saveFilePath,
        mapGenSettingsPath: mapGenPath,
        mapSettingsPath,
        runViaWsl,
        wslDistro,
      });

      const runner = options.spawnCreateMap ?? defaultSpawnCreateMap;
      const result = await runner(cmd, args, serverDir);
      if (result.exitCode !== 0) {
        const tail = result.output.trim().split(/\r?\n/).slice(-8).join('\n');
        throw new Error(`Factorio map generator failed (exit code ${result.exitCode})${tail ? `:\n${tail}` : ''}`);
      }

      return {
        filename: safeFilename,
        preset: parsed.preset,
        seed: parsed.seed ?? null,
        output: result.output,
      };
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}
