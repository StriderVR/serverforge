import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp } from '../api/server.js';

describe('Database & Catalog Upgrade Migrations', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('migrates legacy SQLite schema columns and encrypts plaintext secrets at rest without losing existing instances or users', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-migrate-'));
    tmpDirs.push(dataDir);

    const dbPath = path.join(dataDir, 'serverforge.sqlite');
    const legacyDb = new DatabaseSync(dbPath);
    const now = new Date().toISOString();

    // Seed a legacy pre-v1.3 SQLite schema missing newer columns (totp_secret, last_crash_json, backup_policy_json, external_dir, launch_script, etc.)
    legacyDb.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        created_at TEXT NOT NULL
      );

      CREATE TABLE instances (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        game_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'stopped',
        ports_json TEXT NOT NULL,
        config_json TEXT NOT NULL,
        memory_limit_mb INTEGER NOT NULL,
        auto_start INTEGER NOT NULL DEFAULT 0,
        discord_enabled INTEGER NOT NULL DEFAULT 1,
        container_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_started_at TEXT
      );

      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);

    legacyDb
      .prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('legacy-user-1', 'legacyadmin', 'scrypt:fakehash', 'admin', now);

    // Legacy plaintext secrets stored directly in settings and instance config_json
    legacyDb
      .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?)')
      .run(
        'system',
        JSON.stringify({
          discordBotToken: 'LEGACY_PLAINTEXT_DISCORD_TOKEN',
          curseforgeApiKey: 'LEGACY_PLAINTEXT_CF_KEY',
          duckdnsToken: 'LEGACY_PLAINTEXT_DUCKDNS_TOKEN',
          maxConcurrentServers: 3,
        })
      );

    legacyDb
      .prepare(
        `INSERT INTO instances (
          id, slug, name, game_id, runtime, status, ports_json, config_json,
          memory_limit_mb, auto_start, discord_enabled, container_id, last_error,
          created_at, updated_at, last_started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'legacy-inst-1',
        'legacy-mc',
        'Legacy Survival',
        'minecraft',
        'docker',
        'stopped',
        JSON.stringify({ game: 25565, rcon: 25575 }),
        JSON.stringify({ MOTD: 'Custom Legacy World', RCON_PASSWORD: 'plaintext-rcon-secret' }),
        4096,
        1,
        1,
        null,
        null,
        now,
        now,
        null
      );
    legacyDb.close();

    // Boot current ServerForge app against the legacy dataDir
    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      discordToken: '',
    });

    try {
      // 1. Legacy user migrated cleanly with default TOTP disabled
      const user = sf.db.findUserByUsername('legacyadmin');
      expect(user).not.toBeNull();
      expect(user!.totpEnabled).toBe(false);
      expect(user!.totpSecret).toBeNull();

      // 2. Legacy instance preserved with custom config & default backup policy
      const inst = sf.orchestrator.getInstance('legacy-inst-1');
      expect(inst).not.toBeNull();
      expect(inst!.name).toBe('Legacy Survival');
      expect(inst!.config.MOTD).toBe('Custom Legacy World');
      expect(inst!.config.RCON_PASSWORD).toBe('plaintext-rcon-secret');
      expect(inst!.backupPolicy?.enabled).toBe(false);
      expect(inst!.cpuLimitCores ?? null).toBeNull();
      expect(inst!.cpuPriority ?? 'normal').toBe('normal');

      // Updating CPU allocation on a migrated instance persists cleanly
      sf.db.updateInstance(inst!.id, { cpuLimitCores: 2.5, cpuPriority: 'high' });
      const updatedInst = sf.db.getInstanceById(inst!.id);
      expect(updatedInst?.cpuLimitCores).toBe(2.5);
      expect(updatedInst?.cpuPriority).toBe('high');

      // 3. Settings decrypted cleanly in memory
      const settings = sf.db.getSettings();
      expect(settings.discordBotToken).toBe('LEGACY_PLAINTEXT_DISCORD_TOKEN');
      expect(settings.curseforgeApiKey).toBe('LEGACY_PLAINTEXT_CF_KEY');
      expect(settings.duckdnsToken).toBe('LEGACY_PLAINTEXT_DUCKDNS_TOKEN');
      expect(settings.maxConcurrentServers).toBe(3);

      // 4. Raw SQLite rows on disk MUST now be encrypted (no plaintext secrets left at rest)
      const rawSettingsRow = sf.db.db
        .prepare('SELECT value_json FROM settings WHERE key = ?')
        .get('system') as { value_json: string };
      expect(rawSettingsRow.value_json).not.toContain('LEGACY_PLAINTEXT_DISCORD_TOKEN');
      expect(rawSettingsRow.value_json).not.toContain('LEGACY_PLAINTEXT_CF_KEY');
      expect(rawSettingsRow.value_json).not.toContain('LEGACY_PLAINTEXT_DUCKDNS_TOKEN');

      const rawInstRow = sf.db.db
        .prepare('SELECT config_json FROM instances WHERE id = ?')
        .get('legacy-inst-1') as { config_json: string };
      expect(rawInstRow.config_json).not.toContain('plaintext-rcon-secret');
    } finally {
      await sf.close();
    }
  });
});
