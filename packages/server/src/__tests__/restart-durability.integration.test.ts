import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp } from '../api/server.js';
import { generateTotpCode } from '../auth/totp.js';

describe('Process-Restart Durability (SQLite + SecretVault + Leases + Sessions + Backups)', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('persists admin auth, 2FA, encrypted secrets, instances, active leases, and backups across full app shutdown & reboot', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-durability-'));
    tmpDirs.push(dataDir);

    // --- BOOT #1 ---
    const sf1 = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf1.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });

    let token = '';
    let totpSecret = '';
    let runningInstanceId = '';
    let stoppedInstanceId = '';
    let backupId = '';

    try {
      // 1. Admin setup
      const setupRes = await sf1.app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { username: 'owner', password: 'durability-password-123' },
      });
      expect(setupRes.statusCode).toBe(200);
      token = (setupRes.json() as { token: string }).token;
      const authHeaders = { authorization: `Bearer ${token}` };

      // 2. Enable TOTP 2FA
      const totpSetupRes = await sf1.app.inject({
        method: 'POST',
        url: '/api/auth/totp/enroll',
        headers: authHeaders,
      });
      expect(totpSetupRes.statusCode).toBe(200);
      totpSecret = (totpSetupRes.json() as { secret: string }).secret;

      const totpEnableRes = await sf1.app.inject({
        method: 'POST',
        url: '/api/auth/totp/enable',
        headers: authHeaders,
        payload: { secret: totpSecret, code: generateTotpCode(totpSecret) },
      });
      expect(totpEnableRes.statusCode).toBe(200);

      // 3. Save secrets into SecretVault via Settings API
      const settingsRes = await sf1.app.inject({
        method: 'PUT',
        url: '/api/settings',
        headers: authHeaders,
        payload: {
          discordBotToken: 'MTIzNDU2Nzg5.secret.discordtoken',
          curseforgeApiKey: '$2a$10$curseforge-secret-key',
          duckdnsToken: 'duckdns-secret-token-xyz',
          duckdnsDomain: 'myforge.duckdns.org',
          maxConcurrentServers: 4,
        },
      });
      expect(settingsRes.statusCode).toBe(200);

      // 4. Deploy 2 instances: one running with active temporary lease, one stopped
      const inst1 = sf1.orchestrator.createInstance({
        name: 'Durable MC',
        gameId: 'minecraft',
        config: { MOTD: 'Survives Restart' },
        autoStart: true,
        discordEnabled: true,
        startImmediately: false,
      });
      runningInstanceId = inst1.id;
      await sf1.orchestrator.startInstance(inst1.id, {
        temporary: true,
        durationMinutes: 120,
        idleTimeoutMinutes: 30,
        requestedBy: 'friend-durable',
        source: 'discord',
      });

      const inst2 = sf1.orchestrator.createInstance({
        name: 'Parked Factorio',
        gameId: 'factorio',
        config: {},
        autoStart: false,
        discordEnabled: true,
        startImmediately: false,
      });
      stoppedInstanceId = inst2.id;

      // 5. Create a backup
      const backup = await sf1.orchestrator.createBackup(inst1.id, 'Pre-reboot snapshot');
      backupId = backup.id;
      expect(backup.sizeBytes).toBeGreaterThan(0);
    } finally {
      await sf1.close();
    }

    // --- BOOT #2 (brand-new app instance on the exact same dataDir) ---
    const sf2 = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf2.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });

    try {
      // 1. Previous session token still authenticates cleanly and TOTP remains enabled
      const authMe = await sf2.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(authMe.statusCode).toBe(200);
      expect(authMe.json().user.username).toBe('owner');

      const totpStatus = await sf2.app.inject({
        method: 'GET',
        url: '/api/auth/totp/status',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(totpStatus.statusCode).toBe(200);
      expect(totpStatus.json().enabled).toBe(true);

      // 2. Fresh login enforces 2FA and accepts live TOTP code
      const loginNoCode = await sf2.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'owner', password: 'durability-password-123' },
      });
      expect([200, 401]).toContain(loginNoCode.statusCode);
      expect(loginNoCode.json().requiresTotp).toBe(true);

      const loginWithCode = await sf2.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          username: 'owner',
          password: 'durability-password-123',
          totpCode: generateTotpCode(totpSecret),
        },
      });
      expect(loginWithCode.statusCode).toBe(200);
      expect(loginWithCode.json().token).toBeTruthy();

      // 3. Encrypted secrets decrypt cleanly internally and remain masked on GET /api/settings
      const decryptedSettings = sf2.db.getSettings();
      expect(decryptedSettings.discordBotToken).toBe('MTIzNDU2Nzg5.secret.discordtoken');
      expect(decryptedSettings.curseforgeApiKey).toBe('$2a$10$curseforge-secret-key');
      expect(decryptedSettings.duckdnsToken).toBe('duckdns-secret-token-xyz');
      expect(decryptedSettings.maxConcurrentServers).toBe(4);

      const apiSettingsRes = await sf2.app.inject({
        method: 'GET',
        url: '/api/settings',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(apiSettingsRes.statusCode).toBe(200);
      const apiSettingsText = apiSettingsRes.body;
      expect(apiSettingsText).not.toContain('MTIzNDU2Nzg5.secret.discordtoken');
      expect(apiSettingsText).not.toContain('$2a$10$curseforge-secret-key');
      expect(apiSettingsText).not.toContain('duckdns-secret-token-xyz');

      // 4. Instances, custom config, active lease, and backup records all survived
      const loaded1 = sf2.orchestrator.getInstance(runningInstanceId);
      const loaded2 = sf2.orchestrator.getInstance(stoppedInstanceId);
      expect(loaded1).not.toBeNull();
      expect(loaded1!.config.MOTD).toBe('Survives Restart');
      expect(loaded2).not.toBeNull();

      const survivingLease = sf2.db.getActiveLeaseForInstance(runningInstanceId);
      expect(survivingLease).not.toBeNull();
      expect(survivingLease!.requestedBy).toBe('friend-durable');

      const backups = sf2.db.listBackups(runningInstanceId);
      expect(backups.some((b) => b.id === backupId && b.note === 'Pre-reboot snapshot')).toBe(true);
    } finally {
      await sf2.close();
    }
  });
});
