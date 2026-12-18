import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import type {
  AuditLogEntry,
  BackupPolicy,
  BackupRecord,
  CpuPriority,
  CrashSummary,
  DiscordCreateRequest,
  DiscordCreateRequestReason,
  DiscordCreateRequestStatus,
  DiscordRolePermissionEntry,
  DiscordRolePermissionFlags,
  InstanceStatus,
  RuntimeKind,
  ServerFlagInfo,
  ServerInstance,
  ServerLease,
  SystemSettings,
  UpnpMappingRecord,
  UpnpMode,
  UpnpProtocolKind,
} from '@serverforge/shared';
import {
  BackupPolicySchema,
  DEFAULT_DISCORD_EVERYONE_PERMISSIONS,
  SystemSettingsSchema,
} from '@serverforge/shared';
import type { SecretVault } from '../services/secret-vault.js';

function dedupeDiscordRolePermissions(entries: DiscordRolePermissionEntry[]): DiscordRolePermissionEntry[] {
  const map = new Map<string, DiscordRolePermissionEntry>();
  for (const entry of entries) {
    const roleId = String(entry.roleId ?? '').trim();
    if (!roleId) continue;
    const roleName = entry.roleName?.trim();
    map.set(roleId, {
      roleId,
      ...(roleName ? { roleName } : {}),
      permissions: {
        launch: Boolean(entry.permissions?.launch),
        extend: Boolean(entry.permissions?.extend),
        create: Boolean(entry.permissions?.create),
        stop: Boolean(entry.permissions?.stop),
        flag: Boolean(entry.permissions?.flag),
        admin: Boolean(entry.permissions?.admin),
      },
    });
  }
  return Array.from(map.values());
}

function normalizeCpuLimitCores(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100) / 100;
}

function normalizeCpuPriority(val: unknown): CpuPriority {
  if (val === 'low' || val === 'high' || val === 'normal') return val;
  return 'normal';
}

function normalizePendingMemoryMb(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = Math.round(Number(val));
  if (!Number.isFinite(num) || num < 512) return null;
  return num;
}

export interface UserRecord {
  id: string;
  username: string;
  passwordHash: string;
  role: 'admin';
  createdAt: string;
  totpSecret: string | null;
  totpEnabled: boolean;
  recoveryCodes: string[];
}

export interface SessionRecord {
  id: string;
  userId: string;
  ip: string;
  userAgent: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revoked: boolean;
}

export class AppDatabase {
  public readonly db: DatabaseSync;
  private secretVault: SecretVault | null = null;

  constructor(dbPath: string, secretVault?: SecretVault) {
    this.db = new DatabaseSync(dbPath);
    this.secretVault = secretVault ?? null;
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    if (this.secretVault) {
      this.migratePlaintextSecrets();
    }
  }

  attachSecretVault(vault: SecretVault): { migratedSettings: boolean; migratedInstances: number } {
    this.secretVault = vault;
    return this.migratePlaintextSecrets();
  }

  migratePlaintextSecrets(): { migratedSettings: boolean; migratedInstances: number } {
    if (!this.secretVault) {
      return { migratedSettings: false, migratedInstances: 0 };
    }
    let migratedSettings = false;
    const settingsRow = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get('system') as
      | { value_json: string }
      | undefined;
    if (settingsRow) {
      try {
        const rawObj = JSON.parse(settingsRow.value_json) as Record<string, unknown>;
        const { decrypted, needsMigration } = this.secretVault.decryptSettingsObject(rawObj);
        if (needsMigration) {
          const parsed = SystemSettingsSchema.parse(decrypted);
          const encrypted = this.secretVault.encryptSettingsObject(parsed);
          this.db
            .prepare('UPDATE settings SET value_json = ? WHERE key = ?')
            .run(JSON.stringify(encrypted), 'system');
          migratedSettings = true;
        }
      } catch {
        // ignore malformed row; getSettings handles fallback
      }
    }

    let migratedInstances = 0;
    const instanceRows = this.db.prepare('SELECT id, slug, config_json FROM instances').all() as Array<{
      id: string;
      slug: string;
      config_json: string;
    }>;
    for (const row of instanceRows) {
      try {
        const rawConfig = JSON.parse(row.config_json) as Record<string, string | number | boolean>;
        const { decrypted, needsMigration } = this.secretVault.decryptInstanceConfig(rawConfig, row.slug);
        if (needsMigration) {
          const encrypted = this.secretVault.encryptInstanceConfig(decrypted, row.slug);
          this.db
            .prepare('UPDATE instances SET config_json = ? WHERE id = ?')
            .run(JSON.stringify(encrypted), row.id);
          migratedInstances += 1;
        }
      } catch {
        // ignore malformed config_json
      }
    }

    return { migratedSettings, migratedInstances };
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin',
        created_at TEXT NOT NULL,
        totp_secret TEXT,
        totp_enabled INTEGER NOT NULL DEFAULT 0,
        recovery_codes_json TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ip TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, revoked);

      CREATE TABLE IF NOT EXISTS instances (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        game_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'stopped',
        ports_json TEXT NOT NULL,
        config_json TEXT NOT NULL,
        memory_limit_mb INTEGER NOT NULL,
        pending_memory_mb INTEGER,
        cpu_limit_cores REAL,
        cpu_priority TEXT NOT NULL DEFAULT 'normal',
        auto_start INTEGER NOT NULL DEFAULT 0,
        auto_restart_on_crash INTEGER NOT NULL DEFAULT 1,
        discord_enabled INTEGER NOT NULL DEFAULT 1,
        container_id TEXT,
        external_dir TEXT,
        launch_script TEXT,
        last_error TEXT,
        last_crash_json TEXT,
        flag_json TEXT,
        backup_policy_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_started_at TEXT
      );

      CREATE TABLE IF NOT EXISTS leases (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
        requested_by TEXT NOT NULL,
        requested_by_id TEXT,
        source TEXT NOT NULL,
        channel_id TEXT,
        started_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        max_expires_at TEXT NOT NULL,
        idle_timeout_minutes INTEGER NOT NULL DEFAULT 30,
        empty_since TEXT,
        warning_sent_at TEXT,
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_leases_active ON leases(instance_id, active);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS backups (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        note TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        actor TEXT NOT NULL,
        source TEXT NOT NULL,
        action TEXT NOT NULL,
        instance_id TEXT,
        details TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(timestamp DESC);

      CREATE TABLE IF NOT EXISTS upnp_mappings (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        external_port INTEGER NOT NULL,
        internal_port INTEGER NOT NULL,
        protocol TEXT NOT NULL,
        internal_client TEXT NOT NULL,
        description TEXT NOT NULL,
        lease_duration_seconds INTEGER NOT NULL,
        protocol_used TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_upnp_mappings_inst ON upnp_mappings(instance_id);

      CREATE TABLE IF NOT EXISTS discord_create_requests (
        id TEXT PRIMARY KEY,
        requested_by TEXT NOT NULL,
        requested_by_id TEXT NOT NULL,
        game_id TEXT NOT NULL,
        game_name TEXT NOT NULL,
        server_name TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        memory_limit_mb INTEGER,
        reason TEXT NOT NULL DEFAULT 'duplicate_game',
        status TEXT NOT NULL DEFAULT 'pending',
        discord_channel_id TEXT,
        discord_message_id TEXT,
        resolved_by TEXT,
        resolved_at TEXT,
        created_instance_id TEXT,
        denial_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_discord_req_status ON discord_create_requests(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_discord_req_user ON discord_create_requests(requested_by_id, status);

      CREATE TABLE IF NOT EXISTS discord_admin_log_cards (
        instance_id TEXT PRIMARY KEY REFERENCES instances(id) ON DELETE CASCADE,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS instance_activity_logs (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        icon TEXT NOT NULL,
        summary TEXT NOT NULL,
        actor TEXT,
        source TEXT,
        timestamp TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_inst_activity_inst_ts ON instance_activity_logs(instance_id, timestamp DESC);
    `);

    // Safe additive column migrations for existing SQLite databases
    const userCols = this.db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
    const userColNames = new Set(userCols.map((c) => c.name));
    if (!userColNames.has('totp_secret')) {
      this.db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT;');
    }
    if (!userColNames.has('totp_enabled')) {
      this.db.exec('ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;');
    }
    if (!userColNames.has('recovery_codes_json')) {
      this.db.exec('ALTER TABLE users ADD COLUMN recovery_codes_json TEXT;');
    }

    const cols = this.db.prepare('PRAGMA table_info(instances)').all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('external_dir')) {
      this.db.exec('ALTER TABLE instances ADD COLUMN external_dir TEXT;');
    }
    if (!colNames.has('launch_script')) {
      this.db.exec('ALTER TABLE instances ADD COLUMN launch_script TEXT;');
    }
    if (!colNames.has('auto_restart_on_crash')) {
      this.db.exec('ALTER TABLE instances ADD COLUMN auto_restart_on_crash INTEGER NOT NULL DEFAULT 1;');
    }
    if (!colNames.has('last_crash_json')) {
      this.db.exec('ALTER TABLE instances ADD COLUMN last_crash_json TEXT;');
    }
    if (!colNames.has('backup_policy_json')) {
      this.db.exec('ALTER TABLE instances ADD COLUMN backup_policy_json TEXT;');
    }
    if (!colNames.has('upnp_mode')) {
      this.db.exec("ALTER TABLE instances ADD COLUMN upnp_mode TEXT NOT NULL DEFAULT 'inherit';");
    }
    if (!colNames.has('flag_json')) {
      this.db.exec('ALTER TABLE instances ADD COLUMN flag_json TEXT;');
    }
    if (!colNames.has('cpu_limit_cores')) {
      this.db.exec('ALTER TABLE instances ADD COLUMN cpu_limit_cores REAL;');
    }
    if (!colNames.has('cpu_priority')) {
      this.db.exec("ALTER TABLE instances ADD COLUMN cpu_priority TEXT NOT NULL DEFAULT 'normal';");
    }
    if (!colNames.has('pending_memory_mb')) {
      this.db.exec('ALTER TABLE instances ADD COLUMN pending_memory_mb INTEGER;');
    }
  }

  close(): void {
    this.db.close();
  }

  // --- Users & Sessions ---

  private mapUserRow(row: Record<string, unknown>): UserRecord {
    let recoveryCodes: string[] = [];
    if (row.recovery_codes_json) {
      try {
        const parsed = JSON.parse(String(row.recovery_codes_json));
        if (Array.isArray(parsed)) {
          recoveryCodes = parsed.filter((v): v is string => typeof v === 'string');
        }
      } catch {
        recoveryCodes = [];
      }
    }
    return {
      id: String(row.id),
      username: String(row.username),
      passwordHash: String(row.password_hash),
      role: 'admin',
      createdAt: String(row.created_at),
      totpSecret: row.totp_secret ? String(row.totp_secret) : null,
      totpEnabled: Boolean(row.totp_enabled),
      recoveryCodes,
    };
  }

  private mapSessionRow(row: Record<string, unknown>): SessionRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      ip: String(row.ip ?? ''),
      userAgent: String(row.user_agent ?? ''),
      createdAt: String(row.created_at),
      lastSeenAt: String(row.last_seen_at),
      expiresAt: String(row.expires_at),
      revoked: Boolean(row.revoked),
    };
  }

  countUsers(): number {
    const row = this.db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number };
    return row.count;
  }

  findUserByUsername(username: string): UserRecord | null {
    const row = this.db
      .prepare(
        'SELECT id, username, password_hash, role, created_at, totp_secret, totp_enabled, recovery_codes_json FROM users WHERE username = ?'
      )
      .get(username) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapUserRow(row);
  }

  findUserById(id: string): UserRecord | null {
    const row = this.db
      .prepare(
        'SELECT id, username, password_hash, role, created_at, totp_secret, totp_enabled, recovery_codes_json FROM users WHERE id = ?'
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapUserRow(row);
  }

  createUser(username: string, passwordHash: string): UserRecord {
    const user: UserRecord = {
      id: crypto.randomUUID(),
      username,
      passwordHash,
      role: 'admin',
      createdAt: new Date().toISOString(),
      totpSecret: null,
      totpEnabled: false,
      recoveryCodes: [],
    };
    this.db
      .prepare(
        'INSERT INTO users (id, username, password_hash, role, created_at, totp_secret, totp_enabled, recovery_codes_json) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL)'
      )
      .run(user.id, user.username, user.passwordHash, user.role, user.createdAt);
    return user;
  }

  updateUserPassword(userId: string, passwordHash: string): void {
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
  }

  updateUserTotp(
    userId: string,
    totpSecret: string | null,
    totpEnabled: boolean,
    recoveryCodes: string[]
  ): void {
    this.db
      .prepare('UPDATE users SET totp_secret = ?, totp_enabled = ?, recovery_codes_json = ? WHERE id = ?')
      .run(totpSecret, totpEnabled ? 1 : 0, JSON.stringify(recoveryCodes), userId);
  }

  createSession(input: {
    userId: string;
    ip: string;
    userAgent: string;
    expiresAt: string;
  }): SessionRecord {
    const now = new Date().toISOString();
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      userId: input.userId,
      ip: input.ip,
      userAgent: input.userAgent.slice(0, 240),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: input.expiresAt,
      revoked: false,
    };
    this.db
      .prepare(
        'INSERT INTO sessions (id, user_id, ip, user_agent, created_at, last_seen_at, expires_at, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, 0)'
      )
      .run(
        session.id,
        session.userId,
        session.ip,
        session.userAgent,
        session.createdAt,
        session.lastSeenAt,
        session.expiresAt
      );
    return session;
  }

  getSessionById(sessionId: string): SessionRecord | null {
    const row = this.db
      .prepare(
        'SELECT id, user_id, ip, user_agent, created_at, last_seen_at, expires_at, revoked FROM sessions WHERE id = ?'
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapSessionRow(row) : null;
  }

  listActiveSessions(userId: string): SessionRecord[] {
    const nowIso = new Date().toISOString();
    const rows = this.db
      .prepare(
        'SELECT id, user_id, ip, user_agent, created_at, last_seen_at, expires_at, revoked FROM sessions WHERE user_id = ? AND revoked = 0 AND expires_at > ? ORDER BY last_seen_at DESC'
      )
      .all(userId, nowIso) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionRow(r));
  }

  touchSession(sessionId: string, nowIso = new Date().toISOString()): void {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowIso, sessionId);
  }

  revokeSession(sessionId: string, userId?: string): boolean {
    const res = userId
      ? this.db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ? AND user_id = ?').run(sessionId, userId)
      : this.db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ?').run(sessionId);
    return Number(res.changes ?? 0) > 0;
  }

  revokeAllSessionsForUser(userId: string, exceptSessionId?: string): number {
    const res = exceptSessionId
      ? this.db
          .prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0 AND id != ?')
          .run(userId, exceptSessionId)
      : this.db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0').run(userId);
    return Number(res.changes ?? 0);
  }

  hasSeenUserIp(userId: string, ip: string): boolean {
    const trimmed = ip.trim();
    if (!trimmed) return true;
    const row = this.db
      .prepare('SELECT 1 as found FROM sessions WHERE user_id = ? AND ip = ? LIMIT 1')
      .get(userId, trimmed) as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  // --- Settings ---

  getSettings(defaultPublicHost = 'localhost'): SystemSettings {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get('system') as
      | { value_json: string }
      | undefined;
    if (!row) {
      return SystemSettingsSchema.parse({ publicHost: defaultPublicHost });
    }
    try {
      const rawObj = JSON.parse(row.value_json) as Record<string, unknown>;
      const decryptedObj = this.secretVault
        ? this.secretVault.decryptSettingsObject(rawObj).decrypted
        : rawObj;
      // Seamless migration from legacy Discord notification fields (#192)
      const migratedObj: Record<string, unknown> = { ...decryptedObj };
      if (migratedObj.discordAdminChannelId === undefined && typeof migratedObj.discordNotifyChannelId === 'string') {
        migratedObj.discordAdminChannelId = migratedObj.discordNotifyChannelId;
      }
      if (
        migratedObj.discordAdminFeedPlayerActivity === undefined &&
        typeof migratedObj.discordPlayerActivityEnabled === 'boolean'
      ) {
        migratedObj.discordAdminFeedPlayerActivity = migratedObj.discordPlayerActivityEnabled;
      }
      if (
        migratedObj.discordAdminFeedSecurityMaintenance === undefined &&
        typeof migratedObj.discordSecurityAlertsEnabled === 'boolean'
      ) {
        migratedObj.discordAdminFeedSecurityMaintenance = migratedObj.discordSecurityAlertsEnabled;
      }
      // Seamless migration from legacy Discord role buckets (#245)
      if (
        migratedObj.discordEveryonePermissions === undefined &&
        migratedObj.discordRolePermissions === undefined
      ) {
        const legacyAllowed = Array.isArray(migratedObj.discordAllowedRoleIds)
          ? Array.from(
              new Set(
                migratedObj.discordAllowedRoleIds
                  .filter((id): id is string => typeof id === 'string')
                  .map((id) => id.trim())
                  .filter(Boolean)
              )
            )
          : [];
        const legacyAdmin = Array.isArray(migratedObj.discordAdminRoleIds)
          ? Array.from(
              new Set(
                migratedObj.discordAdminRoleIds
                  .filter((id): id is string => typeof id === 'string')
                  .map((id) => id.trim())
                  .filter(Boolean)
              )
            )
          : [];

        const roleMap = new Map<string, DiscordRolePermissionEntry>();
        for (const id of legacyAllowed) {
          roleMap.set(id, {
            roleId: id,
            permissions: {
              launch: true,
              extend: true,
              create: true,
              stop: false,
              flag: true,
              admin: false,
            },
          });
        }
        for (const id of legacyAdmin) {
          roleMap.set(id, {
            roleId: id,
            permissions: {
              launch: true,
              extend: true,
              create: true,
              stop: true,
              flag: true,
              admin: true,
            },
          });
        }
        migratedObj.discordRolePermissions = Array.from(roleMap.values());
        migratedObj.discordEveryonePermissions = { ...DEFAULT_DISCORD_EVERYONE_PERMISSIONS };
      }
      const parsed = SystemSettingsSchema.parse(migratedObj);
      const trimmedDefault = defaultPublicHost.trim();
      if (
        (!parsed.publicHost.trim() || parsed.publicHost.trim().toLowerCase() === 'localhost') &&
        trimmedDefault &&
        trimmedDefault.toLowerCase() !== 'localhost'
      ) {
        return { ...parsed, publicHost: trimmedDefault };
      }
      return parsed;
    } catch {
      return SystemSettingsSchema.parse({ publicHost: defaultPublicHost });
    }
  }

  saveSettings(patch: Partial<SystemSettings>, defaultPublicHost = 'localhost'): SystemSettings {
    const current = this.getSettings(defaultPublicHost);
    const normalizedPatch: Partial<SystemSettings> = { ...patch };

    // Keep legacy Discord notification aliases synchronized with new Admin Channel & category toggles
    if (patch.discordAdminChannelId !== undefined) {
      normalizedPatch.discordNotifyChannelId = patch.discordAdminChannelId;
      if (
        patch.discordAdminChannelId !== current.discordAdminChannelId &&
        patch.discordAdminPanelMessageId === undefined
      ) {
        normalizedPatch.discordAdminPanelMessageId = '';
      }
    } else if (patch.discordNotifyChannelId !== undefined) {
      normalizedPatch.discordAdminChannelId = patch.discordNotifyChannelId;
      if (
        patch.discordNotifyChannelId !== current.discordAdminChannelId &&
        patch.discordAdminPanelMessageId === undefined
      ) {
        normalizedPatch.discordAdminPanelMessageId = '';
      }
    }

    if (
      patch.discordReadOnlyStatusChannelId !== undefined &&
      patch.discordReadOnlyStatusChannelId !== current.discordReadOnlyStatusChannelId &&
      patch.discordReadOnlyStatusMessageId === undefined
    ) {
      normalizedPatch.discordReadOnlyStatusMessageId = '';
    }

    if (patch.discordAdminFeedPlayerActivity !== undefined) {
      normalizedPatch.discordPlayerActivityEnabled = patch.discordAdminFeedPlayerActivity;
    } else if (patch.discordPlayerActivityEnabled !== undefined) {
      normalizedPatch.discordAdminFeedPlayerActivity = patch.discordPlayerActivityEnabled;
    }

    if (patch.discordAdminFeedSecurityMaintenance !== undefined) {
      normalizedPatch.discordSecurityAlertsEnabled = patch.discordAdminFeedSecurityMaintenance;
    } else if (patch.discordSecurityAlertsEnabled !== undefined) {
      normalizedPatch.discordAdminFeedSecurityMaintenance = patch.discordSecurityAlertsEnabled;
    }

    // Bidirectional sync between Discord Role Permissions Matrix and legacy role ID arrays (#245)
    if (patch.discordEveryonePermissions !== undefined || patch.discordRolePermissions !== undefined) {
      const nextEveryone: DiscordRolePermissionFlags = {
        ...current.discordEveryonePermissions,
        ...(patch.discordEveryonePermissions ?? {}),
      };
      const nextEntries = dedupeDiscordRolePermissions(
        patch.discordRolePermissions ?? current.discordRolePermissions
      );
      normalizedPatch.discordEveryonePermissions = nextEveryone;
      normalizedPatch.discordRolePermissions = nextEntries;
      normalizedPatch.discordAdminRoleIds = nextEntries
        .filter((e) => e.permissions.admin)
        .map((e) => e.roleId);
      normalizedPatch.discordAllowedRoleIds = nextEveryone.launch
        ? []
        : nextEntries
            .filter((e) => e.permissions.launch || e.permissions.admin)
            .map((e) => e.roleId);
    } else if (patch.discordAllowedRoleIds !== undefined || patch.discordAdminRoleIds !== undefined) {
      const nextEveryone: DiscordRolePermissionFlags = { ...current.discordEveryonePermissions };
      const roleMap = new Map<string, DiscordRolePermissionEntry>();
      for (const entry of current.discordRolePermissions) {
        roleMap.set(entry.roleId, {
          roleId: entry.roleId,
          ...(entry.roleName ? { roleName: entry.roleName } : {}),
          permissions: { ...entry.permissions },
        });
      }

      if (patch.discordAllowedRoleIds !== undefined) {
        const nextAllowed = Array.from(
          new Set(patch.discordAllowedRoleIds.map((s) => s.trim()).filter(Boolean))
        );
        const prevAllowed = new Set(current.discordAllowedRoleIds);
        for (const oldId of prevAllowed) {
          if (!nextAllowed.includes(oldId)) {
            const existing = roleMap.get(oldId);
            if (existing && !existing.permissions.admin) {
              existing.permissions.launch = false;
              existing.permissions.extend = false;
              existing.permissions.create = false;
            }
          }
        }
        if (nextAllowed.length > 0) {
          nextEveryone.launch = false;
          nextEveryone.extend = false;
          for (const id of nextAllowed) {
            const existing = roleMap.get(id);
            roleMap.set(id, {
              roleId: id,
              ...(existing?.roleName ? { roleName: existing.roleName } : {}),
              permissions: {
                launch: true,
                extend: true,
                create: true,
                stop: existing?.permissions.stop ?? false,
                flag: true,
                admin: existing?.permissions.admin ?? false,
              },
            });
          }
        }
      }

      if (patch.discordAdminRoleIds !== undefined) {
        const nextAdmin = Array.from(
          new Set(patch.discordAdminRoleIds.map((s) => s.trim()).filter(Boolean))
        );
        const prevAdmin = new Set(current.discordAdminRoleIds);
        for (const oldId of prevAdmin) {
          if (!nextAdmin.includes(oldId)) {
            const existing = roleMap.get(oldId);
            if (existing) {
              existing.permissions.admin = false;
            }
          }
        }
        for (const id of nextAdmin) {
          const existing = roleMap.get(id);
          roleMap.set(id, {
            roleId: id,
            ...(existing?.roleName ? { roleName: existing.roleName } : {}),
            permissions: {
              launch: true,
              extend: true,
              create: true,
              stop: true,
              flag: true,
              admin: true,
            },
          });
        }
      }

      for (const [roleId, entry] of roleMap.entries()) {
        const p = entry.permissions;
        if (!p.launch && !p.extend && !p.create && !p.stop && !p.flag && !p.admin) {
          roleMap.delete(roleId);
        }
      }

      normalizedPatch.discordEveryonePermissions = nextEveryone;
      normalizedPatch.discordRolePermissions = Array.from(roleMap.values());
    }

    const merged = SystemSettingsSchema.parse({ ...current, ...normalizedPatch });
    if (merged.dailyRebootMaxGraceMinutes === 0) {
      merged.dailyRebootDelayIfPlayersOnline = false;
    }
    const toStore = this.secretVault ? this.secretVault.encryptSettingsObject(merged) : merged;
    this.db
      .prepare(
        'INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'
      )
      .run('system', JSON.stringify(toStore));
    return merged;
  }

  // --- Instances ---

  private mapInstanceRow(row: Record<string, unknown>): ServerInstance {
    let lastCrash: CrashSummary | null = null;
    if (row.last_crash_json) {
      try {
        lastCrash = JSON.parse(String(row.last_crash_json)) as CrashSummary;
      } catch {
        lastCrash = null;
      }
    }
    let flag: ServerFlagInfo | null = null;
    if (row.flag_json) {
      try {
        flag = JSON.parse(String(row.flag_json)) as ServerFlagInfo;
      } catch {
        flag = null;
      }
    }
    let backupPolicy: BackupPolicy = BackupPolicySchema.parse({});
    if (row.backup_policy_json) {
      try {
        backupPolicy = BackupPolicySchema.parse(JSON.parse(String(row.backup_policy_json)));
      } catch {
        backupPolicy = BackupPolicySchema.parse({});
      }
    }

    const rawConfig = JSON.parse(String(row.config_json)) as Record<string, string | number | boolean>;
    const config = this.secretVault
      ? this.secretVault.decryptInstanceConfig(rawConfig, String(row.slug)).decrypted
      : rawConfig;

    return {
      id: String(row.id),
      slug: String(row.slug),
      name: String(row.name),
      gameId: String(row.game_id),
      runtime: String(row.runtime) as RuntimeKind,
      status: String(row.status) as InstanceStatus,
      ports: JSON.parse(String(row.ports_json)),
      config,
      memoryLimitMb: Number(row.memory_limit_mb),
      pendingMemoryMb: normalizePendingMemoryMb(row.pending_memory_mb),
      cpuLimitCores: normalizeCpuLimitCores(row.cpu_limit_cores),
      cpuPriority: normalizeCpuPriority(row.cpu_priority),
      autoStart: Boolean(row.auto_start),
      autoRestartOnCrash: row.auto_restart_on_crash === undefined ? true : Boolean(row.auto_restart_on_crash),
      discordEnabled: Boolean(row.discord_enabled),
      upnpMode: (row.upnp_mode ? String(row.upnp_mode) : 'inherit') as UpnpMode,
      containerId: row.container_id ? String(row.container_id) : null,
      externalDir: row.external_dir ? String(row.external_dir) : null,
      launchScript: row.launch_script ? String(row.launch_script) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      lastCrash,
      flag,
      backupPolicy,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastStartedAt: row.last_started_at ? String(row.last_started_at) : null,
    };
  }

  listInstances(): ServerInstance[] {
    const rows = this.db
      .prepare('SELECT * FROM instances ORDER BY created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapInstanceRow(r));
  }

  getInstanceById(id: string): ServerInstance | null {
    const row = this.db.prepare('SELECT * FROM instances WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapInstanceRow(row) : null;
  }

  getInstanceBySlugOrId(identifier: string): ServerInstance | null {
    const row = this.db
      .prepare('SELECT * FROM instances WHERE id = ? OR lower(slug) = lower(?) OR lower(name) = lower(?)')
      .get(identifier, identifier, identifier) as Record<string, unknown> | undefined;
    return row ? this.mapInstanceRow(row) : null;
  }

  createInstance(instance: ServerInstance): ServerInstance {
    const policy = BackupPolicySchema.parse(instance.backupPolicy ?? {});
    const upnpMode: UpnpMode = instance.upnpMode ?? 'inherit';
    const pendingMemoryMb = normalizePendingMemoryMb(instance.pendingMemoryMb);
    const cpuLimitCores = normalizeCpuLimitCores(instance.cpuLimitCores);
    const cpuPriority = normalizeCpuPriority(instance.cpuPriority);
    const storedConfig = this.secretVault
      ? this.secretVault.encryptInstanceConfig(instance.config, instance.slug)
      : instance.config;
    this.db
      .prepare(
        `INSERT INTO instances (
          id, slug, name, game_id, runtime, status, ports_json, config_json,
          memory_limit_mb, pending_memory_mb, cpu_limit_cores, cpu_priority, auto_start, auto_restart_on_crash,
          discord_enabled, upnp_mode, container_id, external_dir, launch_script, last_error,
          last_crash_json, flag_json, backup_policy_json, created_at, updated_at, last_started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        instance.id,
        instance.slug,
        instance.name,
        instance.gameId,
        instance.runtime,
        instance.status,
        JSON.stringify(instance.ports),
        JSON.stringify(storedConfig),
        instance.memoryLimitMb,
        pendingMemoryMb,
        cpuLimitCores,
        cpuPriority,
        instance.autoStart ? 1 : 0,
        instance.autoRestartOnCrash === false ? 0 : 1,
        instance.discordEnabled ? 1 : 0,
        upnpMode,
        instance.containerId,
        instance.externalDir ?? null,
        instance.launchScript ?? null,
        instance.lastError,
        instance.lastCrash ? JSON.stringify(instance.lastCrash) : null,
        instance.flag ? JSON.stringify(instance.flag) : null,
        JSON.stringify(policy),
        instance.createdAt,
        instance.updatedAt,
        instance.lastStartedAt
      );
    return {
      ...instance,
      pendingMemoryMb,
      cpuLimitCores,
      cpuPriority,
      autoRestartOnCrash: instance.autoRestartOnCrash === false ? false : true,
      upnpMode,
      lastCrash: instance.lastCrash ?? null,
      flag: instance.flag ?? null,
      backupPolicy: policy,
    };
  }

  updateInstance(
    id: string,
    patch: Partial<{
      name: string;
      runtime: RuntimeKind;
      status: InstanceStatus;
      ports: Record<string, number>;
      config: Record<string, string | number | boolean>;
      memoryLimitMb: number;
      pendingMemoryMb: number | null;
      cpuLimitCores: number | null;
      cpuPriority: CpuPriority;
      autoStart: boolean;
      autoRestartOnCrash: boolean;
      discordEnabled: boolean;
      upnpMode: UpnpMode;
      containerId: string | null;
      externalDir: string | null;
      launchScript: string | null;
      lastError: string | null;
      lastCrash: CrashSummary | null;
      flag: ServerFlagInfo | null;
      backupPolicy: BackupPolicy;
      lastStartedAt: string | null;
    }>
  ): ServerInstance | null {
    const existing = this.getInstanceById(id);
    if (!existing) return null;

    const updated: ServerInstance = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };

    const policy = BackupPolicySchema.parse(updated.backupPolicy ?? {});
    updated.backupPolicy = policy;
    updated.upnpMode = updated.upnpMode ?? 'inherit';
    updated.pendingMemoryMb = normalizePendingMemoryMb(updated.pendingMemoryMb);
    updated.cpuLimitCores = normalizeCpuLimitCores(updated.cpuLimitCores);
    updated.cpuPriority = normalizeCpuPriority(updated.cpuPriority);

    const storedConfig = this.secretVault
      ? this.secretVault.encryptInstanceConfig(updated.config, updated.slug)
      : updated.config;

    this.db
      .prepare(
        `UPDATE instances SET
          name = ?, runtime = ?, status = ?, ports_json = ?, config_json = ?,
          memory_limit_mb = ?, pending_memory_mb = ?, cpu_limit_cores = ?, cpu_priority = ?, auto_start = ?,
          auto_restart_on_crash = ?, discord_enabled = ?, upnp_mode = ?, container_id = ?,
          external_dir = ?, launch_script = ?, last_error = ?, last_crash_json = ?,
          flag_json = ?, backup_policy_json = ?, updated_at = ?, last_started_at = ?
         WHERE id = ?`
      )
      .run(
        updated.name,
        updated.runtime,
        updated.status,
        JSON.stringify(updated.ports),
        JSON.stringify(storedConfig),
        updated.memoryLimitMb,
        updated.pendingMemoryMb,
        updated.cpuLimitCores,
        updated.cpuPriority,
        updated.autoStart ? 1 : 0,
        updated.autoRestartOnCrash === false ? 0 : 1,
        updated.discordEnabled ? 1 : 0,
        updated.upnpMode,
        updated.containerId,
        updated.externalDir ?? null,
        updated.launchScript ?? null,
        updated.lastError,
        updated.lastCrash ? JSON.stringify(updated.lastCrash) : null,
        updated.flag ? JSON.stringify(updated.flag) : null,
        JSON.stringify(policy),
        updated.updatedAt,
        updated.lastStartedAt,
        id
      );

    return updated;
  }

  deleteInstance(id: string): boolean {
    const result = this.db.prepare('DELETE FROM instances WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // --- Leases ---

  private mapLeaseRow(row: Record<string, unknown>): ServerLease {
    return {
      id: String(row.id),
      instanceId: String(row.instance_id),
      requestedBy: String(row.requested_by),
      requestedById: row.requested_by_id ? String(row.requested_by_id) : null,
      source: String(row.source) as 'discord' | 'web',
      channelId: row.channel_id ? String(row.channel_id) : null,
      startedAt: String(row.started_at),
      expiresAt: String(row.expires_at),
      maxExpiresAt: String(row.max_expires_at),
      idleTimeoutMinutes: Number(row.idle_timeout_minutes),
      emptySince: row.empty_since ? String(row.empty_since) : null,
      warningSentAt: row.warning_sent_at ? String(row.warning_sent_at) : null,
      active: Boolean(row.active),
    };
  }

  createLease(lease: ServerLease): ServerLease {
    // Deactivate any previous active leases for this instance
    this.db.prepare('UPDATE leases SET active = 0 WHERE instance_id = ? AND active = 1').run(lease.instanceId);
    this.db
      .prepare(
        `INSERT INTO leases (
          id, instance_id, requested_by, requested_by_id, source, channel_id,
          started_at, expires_at, max_expires_at, idle_timeout_minutes,
          empty_since, warning_sent_at, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        lease.id,
        lease.instanceId,
        lease.requestedBy,
        lease.requestedById,
        lease.source,
        lease.channelId,
        lease.startedAt,
        lease.expiresAt,
        lease.maxExpiresAt,
        lease.idleTimeoutMinutes,
        lease.emptySince,
        lease.warningSentAt,
        lease.active ? 1 : 0
      );
    return lease;
  }

  getActiveLeaseForInstance(instanceId: string): ServerLease | null {
    const row = this.db
      .prepare('SELECT * FROM leases WHERE instance_id = ? AND active = 1 ORDER BY started_at DESC LIMIT 1')
      .get(instanceId) as Record<string, unknown> | undefined;
    return row ? this.mapLeaseRow(row) : null;
  }

  listActiveLeases(): ServerLease[] {
    const rows = this.db
      .prepare('SELECT * FROM leases WHERE active = 1 ORDER BY expires_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapLeaseRow(r));
  }

  getLeaseById(id: string): ServerLease | null {
    const row = this.db.prepare('SELECT * FROM leases WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapLeaseRow(row) : null;
  }

  updateLease(
    id: string,
    patch: Partial<{
      expiresAt: string;
      idleTimeoutMinutes: number;
      emptySince: string | null;
      warningSentAt: string | null;
      active: boolean;
    }>
  ): ServerLease | null {
    const existing = this.getLeaseById(id);
    if (!existing) return null;
    const updated: ServerLease = { ...existing, ...patch };
    this.db
      .prepare(
        'UPDATE leases SET expires_at = ?, idle_timeout_minutes = ?, empty_since = ?, warning_sent_at = ?, active = ? WHERE id = ?'
      )
      .run(
        updated.expiresAt,
        updated.idleTimeoutMinutes,
        updated.emptySince,
        updated.warningSentAt,
        updated.active ? 1 : 0,
        id
      );
    return updated;
  }

  deactivateLeasesForInstance(instanceId: string): void {
    this.db.prepare('UPDATE leases SET active = 0 WHERE instance_id = ? AND active = 1').run(instanceId);
  }

  // --- Backups ---

  createBackupRecord(record: BackupRecord): BackupRecord {
    this.db
      .prepare(
        'INSERT INTO backups (id, instance_id, filename, size_bytes, created_at, note) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(record.id, record.instanceId, record.filename, record.sizeBytes, record.createdAt, record.note);
    return record;
  }

  listBackups(instanceId: string): BackupRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM backups WHERE instance_id = ? ORDER BY created_at DESC')
      .all(instanceId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      instanceId: String(r.instance_id),
      filename: String(r.filename),
      sizeBytes: Number(r.size_bytes),
      createdAt: String(r.created_at),
      note: r.note ? String(r.note) : null,
    }));
  }

  getBackupById(id: string): BackupRecord | null {
    const r = this.db.prepare('SELECT * FROM backups WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      instanceId: String(r.instance_id),
      filename: String(r.filename),
      sizeBytes: Number(r.size_bytes),
      createdAt: String(r.created_at),
      note: r.note ? String(r.note) : null,
    };
  }

  deleteBackupRecord(id: string): boolean {
    const res = this.db.prepare('DELETE FROM backups WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // --- Audit Logs ---

  addAuditLog(
    entry: Omit<AuditLogEntry, 'id' | 'timestamp' | 'instanceId' | 'details'> & {
      instanceId?: string | null;
      details?: string | null;
    }
  ): AuditLogEntry {
    const record: AuditLogEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      actor: entry.actor,
      source: entry.source,
      action: entry.action,
      instanceId: entry.instanceId ?? null,
      details: entry.details ?? null,
    };
    this.db
      .prepare(
        'INSERT INTO audit_logs (id, timestamp, actor, source, action, instance_id, details) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        record.id,
        record.timestamp,
        record.actor,
        record.source,
        record.action,
        record.instanceId,
        record.details
      );
    return record;
  }

  listAuditLogs(limit = 100): AuditLogEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      timestamp: String(r.timestamp),
      actor: String(r.actor),
      source: String(r.source) as 'web' | 'discord' | 'system',
      action: String(r.action),
      instanceId: r.instance_id ? String(r.instance_id) : null,
      details: r.details ? String(r.details) : null,
    }));
  }

  queryAuditLogs(filters: {
    action?: string;
    actor?: string;
    source?: 'web' | 'discord' | 'system';
    q?: string;
    limit?: number;
    offset?: number;
  } = {}): { items: AuditLogEntry[]; total: number; limit: number; offset: number } {
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (filters.action?.trim()) {
      where.push('lower(action) LIKE ?');
      params.push(`%${filters.action.trim().toLowerCase()}%`);
    }
    if (filters.actor?.trim()) {
      where.push('lower(actor) LIKE ?');
      params.push(`%${filters.actor.trim().toLowerCase()}%`);
    }
    if (filters.source && ['web', 'discord', 'system'].includes(filters.source)) {
      where.push('source = ?');
      params.push(filters.source);
    }
    if (filters.q?.trim()) {
      const needle = `%${filters.q.trim().toLowerCase()}%`;
      where.push('(lower(action) LIKE ? OR lower(actor) LIKE ? OR lower(COALESCE(details, \'\')) LIKE ?)');
      params.push(needle, needle, needle);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.floor(filters.limit ?? 50)));
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) as total FROM audit_logs ${whereSql}`)
      .get(...params) as { total: number };

    const rows = this.db
      .prepare(`SELECT * FROM audit_logs ${whereSql} ORDER BY timestamp DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Record<string, unknown>[];

    return {
      items: rows.map((r) => ({
        id: String(r.id),
        timestamp: String(r.timestamp),
        actor: String(r.actor),
        source: String(r.source) as 'web' | 'discord' | 'system',
        action: String(r.action),
        instanceId: r.instance_id ? String(r.instance_id) : null,
        details: r.details ? String(r.details) : null,
      })),
      total: Number(totalRow?.total ?? 0),
      limit,
      offset,
    };
  }

  // --- UPnP Mappings (Crash-Recovery Tracking) ---

  private mapUpnpRow(r: Record<string, unknown>): UpnpMappingRecord {
    return {
      id: String(r.id),
      instanceId: String(r.instance_id),
      externalPort: Number(r.external_port),
      internalPort: Number(r.internal_port),
      protocol: String(r.protocol) as 'TCP' | 'UDP',
      internalClient: String(r.internal_client),
      description: String(r.description),
      leaseDurationSeconds: Number(r.lease_duration_seconds),
      protocolUsed: String(r.protocol_used) as UpnpProtocolKind,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listUpnpMappings(instanceId?: string): UpnpMappingRecord[] {
    const rows = instanceId
      ? (this.db
          .prepare('SELECT * FROM upnp_mappings WHERE instance_id = ? ORDER BY external_port ASC, protocol ASC')
          .all(instanceId) as Record<string, unknown>[])
      : (this.db
          .prepare('SELECT * FROM upnp_mappings ORDER BY instance_id ASC, external_port ASC, protocol ASC')
          .all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapUpnpRow(r));
  }

  upsertUpnpMapping(
    entry: Omit<UpnpMappingRecord, 'id' | 'createdAt' | 'updatedAt'>
  ): UpnpMappingRecord {
    const now = new Date().toISOString();
    const id = `${entry.instanceId}:${entry.externalPort}:${entry.protocol}`;
    const existing = this.db.prepare('SELECT created_at FROM upnp_mappings WHERE id = ?').get(id) as
      | { created_at: string }
      | undefined;
    const createdAt = existing?.created_at ?? now;
    this.db
      .prepare(
        `INSERT INTO upnp_mappings (
          id, instance_id, external_port, internal_port, protocol, internal_client,
          description, lease_duration_seconds, protocol_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          internal_port = excluded.internal_port,
          internal_client = excluded.internal_client,
          description = excluded.description,
          lease_duration_seconds = excluded.lease_duration_seconds,
          protocol_used = excluded.protocol_used,
          updated_at = excluded.updated_at`
      )
      .run(
        id,
        entry.instanceId,
        entry.externalPort,
        entry.internalPort,
        entry.protocol,
        entry.internalClient,
        entry.description,
        entry.leaseDurationSeconds,
        entry.protocolUsed,
        createdAt,
        now
      );
    return {
      id,
      ...entry,
      createdAt,
      updatedAt: now,
    };
  }

  deleteUpnpMapping(id: string): boolean {
    const res = this.db.prepare('DELETE FROM upnp_mappings WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  deleteUpnpMappingsForInstance(instanceId: string): number {
    const res = this.db.prepare('DELETE FROM upnp_mappings WHERE instance_id = ?').run(instanceId);
    return Number(res.changes);
  }

  // --- Discord Server Creation Approval Requests (#87) ---

  private mapDiscordCreateRequestRow(row: Record<string, unknown>): DiscordCreateRequest {
    let rawConfig: Record<string, string | number | boolean> = {};
    try {
      rawConfig = JSON.parse(String(row.config_json ?? '{}')) as Record<string, string | number | boolean>;
    } catch {
      rawConfig = {};
    }
    const config = this.secretVault
      ? this.secretVault.decryptInstanceConfig(rawConfig, `req-${String(row.id)}`).decrypted
      : rawConfig;
    return {
      id: String(row.id),
      requestedBy: String(row.requested_by),
      requestedById: String(row.requested_by_id),
      gameId: String(row.game_id),
      gameName: String(row.game_name),
      serverName: String(row.server_name),
      config,
      memoryLimitMb: row.memory_limit_mb != null ? Number(row.memory_limit_mb) : null,
      reason: String(row.reason || 'duplicate_game') as DiscordCreateRequestReason,
      status: String(row.status || 'pending') as DiscordCreateRequestStatus,
      discordChannelId: row.discord_channel_id ? String(row.discord_channel_id) : null,
      discordMessageId: row.discord_message_id ? String(row.discord_message_id) : null,
      resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
      resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
      createdInstanceId: row.created_instance_id ? String(row.created_instance_id) : null,
      denialReason: row.denial_reason ? String(row.denial_reason) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createDiscordCreateRequest(
    input: Omit<
      DiscordCreateRequest,
      'id' | 'status' | 'resolvedBy' | 'resolvedAt' | 'createdInstanceId' | 'denialReason' | 'createdAt' | 'updatedAt'
    > & { id?: string }
  ): DiscordCreateRequest {
    const id = input.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const storedConfig = this.secretVault
      ? this.secretVault.encryptInstanceConfig(input.config ?? {}, `req-${id}`)
      : (input.config ?? {});
    this.db
      .prepare(
        `INSERT INTO discord_create_requests (
          id, requested_by, requested_by_id, game_id, game_name, server_name, config_json,
          memory_limit_mb, reason, status, discord_channel_id, discord_message_id,
          resolved_by, resolved_at, created_instance_id, denial_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, NULL, NULL, NULL, ?, ?)`
      )
      .run(
        id,
        input.requestedBy,
        input.requestedById,
        input.gameId,
        input.gameName,
        input.serverName,
        JSON.stringify(storedConfig),
        input.memoryLimitMb ?? null,
        input.reason,
        input.discordChannelId ?? null,
        input.discordMessageId ?? null,
        now,
        now
      );
    return this.getDiscordCreateRequestById(id)!;
  }

  getDiscordCreateRequestById(id: string): DiscordCreateRequest | null {
    const row = this.db.prepare('SELECT * FROM discord_create_requests WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDiscordCreateRequestRow(row) : null;
  }

  listDiscordCreateRequests(status?: DiscordCreateRequestStatus, limit = 50): DiscordCreateRequest[] {
    const rows = status
      ? (this.db
          .prepare('SELECT * FROM discord_create_requests WHERE status = ? ORDER BY created_at DESC LIMIT ?')
          .all(status, limit) as Record<string, unknown>[])
      : (this.db
          .prepare('SELECT * FROM discord_create_requests ORDER BY created_at DESC LIMIT ?')
          .all(limit) as Record<string, unknown>[]);
    return rows.map((r) => this.mapDiscordCreateRequestRow(r));
  }

  countPendingDiscordCreateRequestsByUser(userId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as cnt FROM discord_create_requests WHERE requested_by_id = ? AND status = 'pending'")
      .get(userId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  updateDiscordCreateRequestMessage(id: string, channelId: string, messageId: string): DiscordCreateRequest | null {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE discord_create_requests SET discord_channel_id = ?, discord_message_id = ?, updated_at = ? WHERE id = ?')
      .run(channelId, messageId, now, id);
    return this.getDiscordCreateRequestById(id);
  }

  /**
   * Atomically transitions a pending request to approved or denied.
   * Returns null if the request was already resolved (prevents duplicate-deploy double-click races).
   */
  resolveDiscordCreateRequest(
    id: string,
    status: 'approved' | 'denied',
    resolvedBy: string,
    options: { createdInstanceId?: string | null; denialReason?: string | null } = {}
  ): DiscordCreateRequest | null {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE discord_create_requests
         SET status = ?, resolved_by = ?, resolved_at = ?, created_instance_id = ?, denial_reason = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(
        status,
        resolvedBy,
        now,
        options.createdInstanceId ?? null,
        options.denialReason ?? null,
        now,
        id
      );
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.getDiscordCreateRequestById(id);
  }

  setDiscordCreateRequestInstanceId(id: string, createdInstanceId: string): DiscordCreateRequest | null {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE discord_create_requests SET created_instance_id = ?, updated_at = ? WHERE id = ?')
      .run(createdInstanceId, now, id);
    return this.getDiscordCreateRequestById(id);
  }

  // --- Per-Server Activity Logs & Discord Admin Log Splash Cards (#239) ---

  appendInstanceActivityLog(input: {
    instanceId: string;
    category: 'audit' | 'player' | 'crash';
    icon: string;
    summary: string;
    actor?: string | null;
    source?: string | null;
    timestamp?: string;
  }): InstanceActivityLogRecord {
    const record: InstanceActivityLogRecord = {
      id: crypto.randomUUID(),
      instanceId: input.instanceId,
      category: input.category,
      icon: input.icon,
      summary: input.summary.slice(0, 500),
      actor: input.actor ?? null,
      source: input.source ?? null,
      timestamp: input.timestamp ?? new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO instance_activity_logs (id, instance_id, category, icon, summary, actor, source, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.instanceId,
        record.category,
        record.icon,
        record.summary,
        record.actor,
        record.source,
        record.timestamp
      );

    // Keep ring buffer capped at 200 entries per server
    this.db
      .prepare(
        `DELETE FROM instance_activity_logs
         WHERE instance_id = ?
           AND id NOT IN (
             SELECT id FROM instance_activity_logs
             WHERE instance_id = ?
             ORDER BY timestamp DESC
             LIMIT 200
           )`
      )
      .run(record.instanceId, record.instanceId);

    return record;
  }

  listInstanceActivityLogs(
    instanceId: string,
    options: { category?: 'all' | 'audit' | 'player' | 'crash'; limit?: number; offset?: number } = {}
  ): InstanceActivityLogRecord[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    const cat = options.category && options.category !== 'all' ? options.category : null;
    const rows = cat
      ? (this.db
          .prepare(
            `SELECT * FROM instance_activity_logs
             WHERE instance_id = ? AND category = ?
             ORDER BY timestamp DESC
             LIMIT ? OFFSET ?`
          )
          .all(instanceId, cat, limit, offset) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM instance_activity_logs
             WHERE instance_id = ?
             ORDER BY timestamp DESC
             LIMIT ? OFFSET ?`
          )
          .all(instanceId, limit, offset) as Record<string, unknown>[]);
    return rows.map((r) => ({
      id: String(r.id),
      instanceId: String(r.instance_id),
      category: String(r.category) as 'audit' | 'player' | 'crash',
      icon: String(r.icon),
      summary: String(r.summary),
      actor: r.actor ? String(r.actor) : null,
      source: r.source ? String(r.source) : null,
      timestamp: String(r.timestamp),
    }));
  }

  countInstanceActivityLogs(
    instanceId: string,
    category?: 'all' | 'audit' | 'player' | 'crash'
  ): number {
    const cat = category && category !== 'all' ? category : null;
    const row = cat
      ? (this.db
          .prepare('SELECT COUNT(*) as cnt FROM instance_activity_logs WHERE instance_id = ? AND category = ?')
          .get(instanceId, cat) as { cnt?: number } | undefined)
      : (this.db
          .prepare('SELECT COUNT(*) as cnt FROM instance_activity_logs WHERE instance_id = ?')
          .get(instanceId) as { cnt?: number } | undefined);
    return Number(row?.cnt ?? 0);
  }

  getAdminLogCardMessage(instanceId: string): { channelId: string; messageId: string } | null {
    const row = this.db
      .prepare('SELECT channel_id, message_id FROM discord_admin_log_cards WHERE instance_id = ?')
      .get(instanceId) as { channel_id?: string; message_id?: string } | undefined;
    if (!row?.channel_id || !row?.message_id) return null;
    return { channelId: String(row.channel_id), messageId: String(row.message_id) };
  }

  saveAdminLogCardMessage(instanceId: string, channelId: string, messageId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO discord_admin_log_cards (instance_id, channel_id, message_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(instance_id) DO UPDATE SET
           channel_id = excluded.channel_id,
           message_id = excluded.message_id,
           updated_at = excluded.updated_at`
      )
      .run(instanceId, channelId, messageId, now);
  }

  deleteAdminLogCardMessage(instanceId: string): void {
    this.db.prepare('DELETE FROM discord_admin_log_cards WHERE instance_id = ?').run(instanceId);
  }

  listAdminLogCardMessages(): Array<{ instanceId: string; channelId: string; messageId: string }> {
    const rows = this.db
      .prepare('SELECT instance_id, channel_id, message_id FROM discord_admin_log_cards')
      .all() as Array<{ instance_id?: string; channel_id?: string; message_id?: string }>;
    return rows
      .filter((r) => Boolean(r.instance_id && r.channel_id && r.message_id))
      .map((r) => ({
        instanceId: String(r.instance_id),
        channelId: String(r.channel_id),
        messageId: String(r.message_id),
      }));
  }

  clearAdminLogCardMessages(channelId?: string): void {
    if (channelId) {
      this.db.prepare('DELETE FROM discord_admin_log_cards WHERE channel_id = ?').run(channelId);
    } else {
      this.db.prepare('DELETE FROM discord_admin_log_cards').run();
    }
  }
}

export interface InstanceActivityLogRecord {
  id: string;
  instanceId: string;
  category: 'audit' | 'player' | 'crash';
  icon: string;
  summary: string;
  actor: string | null;
  source: string | null;
  timestamp: string;
}
