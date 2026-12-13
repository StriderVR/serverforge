import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  EMBEDDED_APP_VERSION,
  EMBEDDED_CATALOG_FILES,
  EMBEDDED_ENV_EXAMPLE,
  IS_BUNDLED_EXE,
} from './embedded-assets.js';

export function isSeaExecutable(): boolean {
  try {
    // Node 22 built-in node:sea module detects Single Executable Application mode
    const sea = process.getBuiltinModule?.('node:sea') as { isSea?: () => boolean } | undefined;
    if (sea?.isSea?.()) return true;
  } catch {
    // ignore and check fallback below
  }
  if (IS_BUNDLED_EXE) {
    const exeName = path.basename(process.execPath).toLowerCase();
    return exeName !== 'node' && exeName !== 'node.exe';
  }
  return false;
}

function resolveWorkspaceRoot(): string {
  if (process.env.SERVERFORGE_HOME) {
    return path.resolve(process.env.SERVERFORGE_HOME);
  }
  if (isSeaExecutable()) {
    return path.dirname(process.execPath);
  }
  if (IS_BUNDLED_EXE) {
    return process.cwd();
  }
  const currentFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(currentFile), '../../..');
}

export const WORKSPACE_ROOT = resolveWorkspaceRoot();

function resolveAppVersion(): string {
  if (EMBEDDED_APP_VERSION) return EMBEDDED_APP_VERSION;
  try {
    const pkgPath = path.join(WORKSPACE_ROOT, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (pkg.version) return pkg.version;
    }
  } catch {
    // fallback below
  }
  return '1.1.0';
}

export const APP_VERSION = resolveAppVersion();

const LEGACY_NATIVE_ENV_COMMENT =
  '#   native - Local native processes directly on this server PC (default — no Docker needed)';

/**
 * Safely upgrades an untouched legacy default `.env` (`RUNTIME_MODE=native` from pre-v1.12.0 releases)
 * to `RUNTIME_MODE=auto`, while preserving any user-customized `.env` that manually selected `native`.
 */
export function migrateLegacyEnvRuntimeMode(envContent: string): { content: string; migrated: boolean } {
  if (
    !envContent.includes(LEGACY_NATIVE_ENV_COMMENT) ||
    !/^\s*RUNTIME_MODE\s*=\s*native\s*$/im.test(envContent)
  ) {
    return { content: envContent, migrated: false };
  }

  let updated = envContent
    .replace(
      LEGACY_NATIVE_ENV_COMMENT,
      '#   auto   - Enables both Docker and Native (default — Docker for supported games, Native for Windrose & legacy instances)'
    )
    .replace(
      '#   auto   - Enables both Native and Docker (if Docker Engine is running)',
      '#   native - Local native processes directly on this server PC (no Docker needed)'
    )
    .replace(/^(\s*RUNTIME_MODE\s*=\s*)native(\s*)$/im, '$1auto$2');

  if (updated === envContent) {
    return { content: envContent, migrated: false };
  }
  return { content: updated, migrated: true };
}

function materializeBundledDefaults(rootDir: string): void {
  if (!IS_BUNDLED_EXE) return;

  // Create .env beside ServerForge.exe on first run if absent, or upgrade untouched legacy default
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath) && EMBEDDED_ENV_EXAMPLE) {
    fs.writeFileSync(envPath, EMBEDDED_ENV_EXAMPLE, 'utf8');
  } else if (fs.existsSync(envPath)) {
    try {
      const existingEnv = fs.readFileSync(envPath, 'utf8');
      const migrated = migrateLegacyEnvRuntimeMode(existingEnv);
      if (migrated.migrated) {
        fs.writeFileSync(envPath, migrated.content, 'utf8');
      }
    } catch {
      // Non-fatal: continue with existing .env
    }
  }

  // Extract any new built-in YAML game templates beside ServerForge.exe without overwriting user edits
  const catalogDir = path.join(rootDir, 'catalog', 'games');
  fs.mkdirSync(catalogDir, { recursive: true });
  for (const [filename, content] of Object.entries(EMBEDDED_CATALOG_FILES)) {
    const target = path.join(catalogDir, filename);
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, content, 'utf8');
    }
  }
}

materializeBundledDefaults(WORKSPACE_ROOT);
dotenv.config({ path: path.join(WORKSPACE_ROOT, '.env') });

export type RuntimeMode = 'auto' | 'docker' | 'native' | 'mock';

export interface AppConfig {
  appVersion: string;
  port: number;
  host: string;
  publicHost: string;
  runtimeMode: RuntimeMode;
  dataDir: string;
  catalogDir: string;
  customCatalogDir: string;
  instancesDir: string;
  backupsDir: string;
  toolsDir: string;
  updatesDir: string;
  logsDir: string;
  webDistDir: string;
  dbPath: string;
  jwtSecret: string;
  discordToken: string;
  discordClientId: string;
  discordGuildId: string;
  curseforgeApiKey: string;
}

function loadOrCreateJwtSecret(dataDir: string): string {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16) {
    return process.env.JWT_SECRET.trim();
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const secretPath = path.join(dataDir, '.jwt-secret');
  if (fs.existsSync(secretPath)) {
    return fs.readFileSync(secretPath, 'utf8').trim();
  }
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(secretPath, secret, { mode: 0o600 });
  return secret;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = overrides.dataDir
    ? path.resolve(overrides.dataDir)
    : path.resolve(WORKSPACE_ROOT, process.env.DATA_DIR || 'data');

  const runtimeModeRaw = (overrides.runtimeMode || process.env.RUNTIME_MODE || 'auto').toLowerCase();
  const runtimeMode: RuntimeMode =
    runtimeModeRaw === 'docker' || runtimeModeRaw === 'native' || runtimeModeRaw === 'mock'
      ? runtimeModeRaw
      : 'auto';

  const customCatalogDir = path.join(dataDir, 'custom-games');
  const instancesDir = path.join(dataDir, 'instances');
  const backupsDir = path.join(dataDir, 'backups');
  const toolsDir = path.join(dataDir, 'tools');
  const updatesDir = path.join(dataDir, 'updates');
  const logsDir = path.join(dataDir, 'logs');

  for (const dir of [dataDir, customCatalogDir, instancesDir, backupsDir, toolsDir, updatesDir, logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return {
    appVersion: overrides.appVersion ?? APP_VERSION,
    port: overrides.port ?? Number(process.env.PORT || 3000),
    host: overrides.host ?? (process.env.HOST || '0.0.0.0'),
    publicHost: overrides.publicHost ?? (process.env.PUBLIC_HOST || 'localhost'),
    runtimeMode,
    dataDir,
    catalogDir: overrides.catalogDir ?? path.join(WORKSPACE_ROOT, 'catalog', 'games'),
    customCatalogDir,
    instancesDir,
    backupsDir,
    toolsDir,
    updatesDir,
    logsDir,
    webDistDir: overrides.webDistDir ?? path.join(WORKSPACE_ROOT, 'packages', 'web', 'dist'),
    dbPath: overrides.dbPath ?? path.join(dataDir, 'serverforge.sqlite'),
    jwtSecret: overrides.jwtSecret ?? loadOrCreateJwtSecret(dataDir),
    discordToken: overrides.discordToken ?? (process.env.DISCORD_TOKEN || ''),
    discordClientId: overrides.discordClientId ?? (process.env.DISCORD_CLIENT_ID || ''),
    discordGuildId: overrides.discordGuildId ?? (process.env.DISCORD_GUILD_ID || ''),
    curseforgeApiKey: overrides.curseforgeApiKey ?? (process.env.CURSEFORGE_API_KEY || ''),
  };
}
