import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SAFE_WORKSHOP_ID_RE = /^\d{4,15}$/;
const WORKSHOP_URL_ID_RE = /[?&]id=(\d{4,15})(?:&|$)/i;
const FLAT_MOD_EXTENSIONS = new Set(['.tmod', '.zip', '.pak']);

export interface ParsedWorkshopIds {
  validIds: string[];
  invalidTokens: string[];
}

export type SteamCmdWorkshopRunner = (
  bin: string,
  args: string[],
  cwd: string
) => Promise<{ code: number | null; output: string }>;

export interface DownloadSteamWorkshopModsOptions {
  steamcmdBin: string;
  workshopAppId: number;
  rawModIds: string | number | boolean | undefined;
  installDir: string;
  targetSubdir?: string;
  onLog?: (line: string) => void;
  runCommand?: SteamCmdWorkshopRunner;
}

/**
 * Parses a comma/semicolon/newline/whitespace-separated list of numeric Steam Workshop IDs
 * or full Steam Workshop URLs (`?id=...`), deduplicating while preserving order.
 */
export function parseSteamWorkshopModIds(raw: string | number | boolean | undefined): ParsedWorkshopIds {
  if (raw === undefined || raw === null || typeof raw === 'boolean') {
    return { validIds: [], invalidTokens: [] };
  }
  const text = String(raw).trim();
  if (!text) return { validIds: [], invalidTokens: [] };

  const tokens = text
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const validIds: string[] = [];
  const invalidTokens: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    let candidate = token;
    if (/^https?:\/\//i.test(token)) {
      const match = token.match(WORKSHOP_URL_ID_RE);
      candidate = match?.[1] ?? '';
    }
    if (SAFE_WORKSHOP_ID_RE.test(candidate)) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        validIds.push(candidate);
      }
    } else {
      invalidTokens.push(token);
    }
  }

  return { validIds, invalidTokens };
}

/**
 * Builds SteamCMD `+workshop_download_item` arguments for one or more validated Workshop IDs.
 * Returns `[]` when `modIds` is empty.
 */
export function buildSteamCmdWorkshopDownloadArgs(
  workshopAppId: number,
  modIds: string[],
  installDir: string
): string[] {
  if (!Number.isInteger(workshopAppId) || workshopAppId <= 0) {
    throw new Error(`Invalid Steam Workshop AppID "${workshopAppId}".`);
  }
  if (modIds.length === 0) return [];

  const args = ['+force_install_dir', path.resolve(installDir), '+login', 'anonymous'];
  for (const id of modIds) {
    if (!SAFE_WORKSHOP_ID_RE.test(id)) {
      throw new Error(`Invalid Steam Workshop mod ID "${id}". Expected 4–15 digits.`);
    }
    args.push('+workshop_download_item', String(workshopAppId), id);
  }
  args.push('+quit');
  return args;
}

export function resolveSteamWorkshopContentDir(installDir: string, workshopAppId: number): string {
  return path.join(path.resolve(installDir), 'steamapps', 'workshop', 'content', String(workshopAppId));
}

function copyDirectoryRecursive(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Copies downloaded Steam Workshop mod artifacts into `<installDir>/<targetSubdir>`
 * while enforcing strict path confinement inside `installDir`.
 */
export function syncWorkshopModsToSubdir(
  installDir: string,
  workshopAppId: number,
  modIds: string[],
  targetSubdir: string
): string[] {
  const cleanSubdir = targetSubdir.trim();
  if (!cleanSubdir || path.isAbsolute(cleanSubdir) || cleanSubdir.includes('..') || cleanSubdir.includes('\0')) {
    throw new Error(`Invalid workshop target subdirectory "${targetSubdir}".`);
  }

  const resolvedInstall = path.resolve(installDir);
  const targetDir = path.resolve(resolvedInstall, cleanSubdir);
  if (targetDir !== resolvedInstall && !targetDir.startsWith(resolvedInstall + path.sep)) {
    throw new Error(`Workshop target subdirectory "${targetSubdir}" escapes install directory.`);
  }
  fs.mkdirSync(targetDir, { recursive: true });

  const workshopRoot = resolveSteamWorkshopContentDir(resolvedInstall, workshopAppId);
  const syncedPaths: string[] = [];

  for (const modId of modIds) {
    if (!SAFE_WORKSHOP_ID_RE.test(modId)) continue;
    const modDir = path.join(workshopRoot, modId);
    if (!fs.existsSync(modDir) || !fs.statSync(modDir).isDirectory()) continue;

    const entries = fs.readdirSync(modDir, { withFileTypes: true });
    const flatModFiles = entries.filter(
      (e) => e.isFile() && FLAT_MOD_EXTENSIONS.has(path.extname(e.name).toLowerCase())
    );

    if (flatModFiles.length > 0) {
      for (const file of flatModFiles) {
        const dest = path.join(targetDir, file.name);
        fs.copyFileSync(path.join(modDir, file.name), dest);
        syncedPaths.push(dest);
      }
    } else {
      const destSub = path.join(targetDir, modId);
      copyDirectoryRecursive(modDir, destSub);
      syncedPaths.push(destSub);
    }
  }

  return syncedPaths;
}

function defaultRunSteamCmd(
  bin: string,
  args: string[],
  cwd: string
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { cwd, windowsHide: true });
    let output = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => resolve({ code, output }));
  });
}

/**
 * Downloads configured Steam Workshop items via SteamCMD and optionally syncs them into `targetSubdir`.
 */
export async function downloadSteamWorkshopMods(
  options: DownloadSteamWorkshopModsOptions
): Promise<{ downloadedIds: string[]; invalidTokens: string[]; syncedPaths: string[] }> {
  const onLog = options.onLog ?? (() => {});
  const { validIds, invalidTokens } = parseSteamWorkshopModIds(options.rawModIds);

  if (invalidTokens.length > 0) {
    onLog(`[SteamCMD Workshop] Ignored invalid Workshop ID token(s): ${invalidTokens.join(', ')}`);
  }
  if (validIds.length === 0) {
    return { downloadedIds: [], invalidTokens, syncedPaths: [] };
  }

  const args = buildSteamCmdWorkshopDownloadArgs(options.workshopAppId, validIds, options.installDir);
  onLog(
    `[SteamCMD Workshop] Downloading ${validIds.length} Workshop mod(s) for AppID ${options.workshopAppId}: ${validIds.join(', ')}...`
  );

  const runner = options.runCommand ?? defaultRunSteamCmd;
  const { code, output } = await runner(options.steamcmdBin, args, path.dirname(options.steamcmdBin));
  const sawSuccess = output.includes('Success. Downloaded item');
  if (code !== 0 && !sawSuccess) {
    throw new Error(
      `SteamCMD Workshop download failed (exit ${code ?? 'unknown'}) for AppID ${options.workshopAppId}.`
    );
  }

  const syncedPaths = options.targetSubdir
    ? syncWorkshopModsToSubdir(options.installDir, options.workshopAppId, validIds, options.targetSubdir)
    : [];

  onLog(
    `[SteamCMD Workshop] Downloaded ${validIds.length} mod(s)${
      syncedPaths.length > 0 ? ` and synced ${syncedPaths.length} item(s) into ${options.targetSubdir}` : ''
    }.`
  );
  return { downloadedIds: validIds, invalidTokens, syncedPaths };
}
