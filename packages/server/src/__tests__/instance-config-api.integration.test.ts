import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SECRET_MASK_SENTINEL, type SchemaConfigReadResponse } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';

const CUSTOM_SCHEMA_TEMPLATE_YAML = `
id: schema-demo-game
name: "Schema Demo Game"
shortName: "SchemaDemo"
category: survival
description: "Test template with declarative configFiles"
resources:
  minRamGb: 2
  recommendedRamGb: 4
  minDiskGb: 4
ports:
  - key: game
    label: "Game Port"
    defaultPort: 19876
    protocol: udp
    primary: true
runtimes:
  preferred: native
  native:
    installer: custom
    executableWindows: "demo.exe"
    executableLinux: "demo"
maintenance:
  broadcastCommand: unsupported
  playerCount: unsupported
configFiles:
  - id: host-settings
    label: "Host Settings"
    path: "Settings/ServerHostSettings.json"
    format: json
    restartRequired: true
    fields:
      - key: Name
        label: "Server Name"
        category: "General"
        type: string
        default: "Demo Server"
      - key: MaxPlayers
        label: "Max Players"
        category: "General"
        type: number
        default: 10
        min: 2
        max: 40
      - key: Port
        label: "Game Port"
        category: "Network"
        type: number
        bindSystem: "ports.game"
      - key: Rcon.Password
        label: "RCON Password"
        category: "Security"
        type: secret
      - key: SchemaVersion
        label: "Schema Version"
        category: "System"
        type: number
        readOnly: true
`;

describe('Generic Instance Schema Config API (/api/instances/:id/config/:fileId)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function setupAppWithCustomTemplate(): Promise<{
    sf: ServerForgeApp;
    authHeaders: Record<string, string>;
    instanceId: string;
    allocatedPort: number;
  }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-config-api-'));

    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 32, usedGb: 4, freeGb: 28 });

    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'owner', password: 'super-secret-password' },
    });
    expect(setupRes.statusCode).toBe(200);
    const { token } = setupRes.json() as { token: string };
    const authHeaders = { authorization: `Bearer ${token}` };

    const importRes = await sf.app.inject({
      method: 'POST',
      url: '/api/catalog/import',
      headers: authHeaders,
      payload: { yaml: CUSTOM_SCHEMA_TEMPLATE_YAML },
    });
    expect(importRes.statusCode, importRes.body).toBe(201);

    const deployRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'Schema Demo Instance',
        gameId: 'schema-demo-game',
        runtime: 'native',
        startImmediately: false,
      },
    });
    expect(deployRes.statusCode, deployRes.body).toBe(201);
    const created = deployRes.json() as { id: string; ports: Record<string, number> };

    return {
      sf,
      authHeaders,
      instanceId: created.id,
      allocatedPort: created.ports.game,
    };
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('enforces authentication on GET and PUT config endpoints', async () => {
    const { sf, instanceId } = await setupAppWithCustomTemplate();

    const unauthGet = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${instanceId}/config/host-settings`,
    });
    expect(unauthGet.statusCode).toBe(401);

    const unauthPut = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${instanceId}/config/host-settings`,
      payload: { values: { Name: 'Hijack' } },
    });
    expect(unauthPut.statusCode).toBe(401);
  });

  it('returns 400 on validation errors and 404 on unknown instance or fileId', async () => {
    const { sf, authHeaders, instanceId } = await setupAppWithCustomTemplate();

    const unknownInst = await sf.app.inject({
      method: 'GET',
      url: '/api/instances/does-not-exist/config/host-settings',
      headers: authHeaders,
    });
    expect(unknownInst.statusCode).toBe(404);

    const unknownFile = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${instanceId}/config/no-such-file`,
      headers: authHeaders,
    });
    expect(unknownFile.statusCode).toBe(404);

    // Empty body fails SchemaConfigUpdateInputSchema
    const emptyPut = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${instanceId}/config/host-settings`,
      headers: authHeaders,
      payload: {},
    });
    expect(emptyPut.statusCode).toBe(400);

    // Out-of-range number fails validation
    const outOfRange = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${instanceId}/config/host-settings`,
      headers: authHeaders,
      payload: { values: { MaxPlayers: 500 } },
    });
    expect(outOfRange.statusCode).toBe(400);

    // Editing bindSystem or readOnly field fails with 400
    const bindEdit = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${instanceId}/config/host-settings`,
      headers: authHeaders,
      payload: { values: { Port: 12345 } },
    });
    expect(bindEdit.statusCode).toBe(400);

    const readOnlyEdit = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${instanceId}/config/host-settings`,
      headers: authHeaders,
      payload: { values: { SchemaVersion: 9 } },
    });
    expect(readOnlyEdit.statusCode).toBe(400);
  });

  it('supports round-trip schema saves, secret masking/reveal, and raw saves with bindSystem enforcement', async () => {
    const { sf, authHeaders, instanceId, allocatedPort } = await setupAppWithCustomTemplate();

    // Initial GET before file exists returns defaults and locked system port
    const initialRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${instanceId}/config/host-settings`,
      headers: authHeaders,
    });
    expect(initialRes.statusCode).toBe(200);
    const initial = initialRes.json() as SchemaConfigReadResponse;
    expect(initial.exists).toBe(false);
    expect(initial.values.Name).toBe('Demo Server');
    expect(initial.values.Port).toBe(allocatedPort);
    expect(initial.lockedFields.Port?.reason).toBe('bindSystem');
    expect(initial.lockedFields.SchemaVersion?.reason).toBe('readOnly');

    // Save structured form values including a secret
    const saveRes = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${instanceId}/config/host-settings`,
      headers: authHeaders,
      payload: {
        values: {
          Name: 'Vampire Keep',
          MaxPlayers: 24,
          'Rcon.Password': 'my-rcon-secret-99',
        },
      },
    });
    expect(saveRes.statusCode).toBe(200);
    const saved = saveRes.json() as SchemaConfigReadResponse;
    expect(saved.exists).toBe(true);
    expect(saved.values.Name).toBe('Vampire Keep');
    expect(saved.values.MaxPlayers).toBe(24);
    expect(saved.values.Port).toBe(allocatedPort);
    expect(saved.values['Rcon.Password']).toBe(SECRET_MASK_SENTINEL);
    expect(saved.secretState['Rcon.Password']).toEqual({ hasValue: true, revealed: false });
    expect(saved.rawContent).not.toContain('my-rcon-secret-99');

    // Explicit revealSecrets=true returns the real secret
    const revealRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${instanceId}/config/host-settings?revealSecrets=true`,
      headers: authHeaders,
    });
    expect(revealRes.statusCode).toBe(200);
    const revealed = revealRes.json() as SchemaConfigReadResponse;
    expect(revealed.values['Rcon.Password']).toBe('my-rcon-secret-99');
    expect(revealed.secretState['Rcon.Password']).toEqual({ hasValue: true, revealed: true });

    // Raw save trying to change Port gets clamped back to allocatedPort
    const rawSaveRes = await sf.app.inject({
      method: 'PUT',
      url: `/api/instances/${instanceId}/config/host-settings`,
      headers: authHeaders,
      payload: {
        rawContent: JSON.stringify(
          {
            Name: 'Raw Updated Keep',
            MaxPlayers: 16,
            Port: 5555,
            CustomUnknownKey: 'preserved',
            Rcon: { Password: 'my-rcon-secret-99' },
          },
          null,
          2
        ),
      },
    });
    expect(rawSaveRes.statusCode).toBe(200);
    const afterRaw = rawSaveRes.json() as SchemaConfigReadResponse;
    expect(afterRaw.values.Name).toBe('Raw Updated Keep');
    expect(afterRaw.values.Port).toBe(allocatedPort);
    expect(afterRaw.rawContent).toContain('CustomUnknownKey');

    // Audit log must never contain the plaintext secret
    const logs = sf.db.listAuditLogs(20);
    const editLogs = logs.filter((l) => l.action === 'instance.config_file_edit');
    expect(editLogs.length).toBeGreaterThanOrEqual(2);
    for (const entry of editLogs) {
      expect(entry.details).not.toContain('my-rcon-secret-99');
    }
  });
});
