import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SECRET_MASK_SENTINEL, type GameTemplate, type ServerInstance } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import { QueryService } from '../query/query-service.js';
import { buildSteamCmdAppUpdateArgs } from '../runtimes/steamcmd-helper.js';
import { generateSelfSignedCertificate } from '../security/tls-service.js';
import { SatisfactoryApiClient, SatisfactoryCertMismatchError } from '../services/satisfactory-api-client.js';
import { SatisfactorySavesService } from '../services/satisfactory-saves-service.js';
import { SatisfactorySettingsService } from '../services/satisfactory-settings-service.js';

const tempDirs: string[] = [];
const apps: ServerForgeApp[] = [];
const servers: https.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface MockSatApiServer {
  port: number;
  fingerprint256: string;
  calls: Array<{ fn: string; data?: Record<string, unknown>; auth?: string }>;
  uploadedSaves: Map<string, Buffer>;
  serverOptions: Record<string, string>;
  advancedGameSettings: Record<string, string>;
  activeSessionName: string;
  close: () => Promise<void>;
}

async function startMockSatisfactoryHttpsServer(options?: {
  adminPassword?: string;
  validToken?: string;
}): Promise<MockSatApiServer> {
  const cert = generateSelfSignedCertificate({ commonName: 'Satisfactory Dedicated Server' });
  const adminPassword = options?.adminPassword ?? 'sat-admin-pass';
  const validToken = options?.validToken ?? 'eyJwbCI6IkFkbWluaXN0cmF0b3IifQ.mock-sat-token';
  const calls: Array<{ fn: string; data?: Record<string, unknown>; auth?: string }> = [];
  const uploadedSaves = new Map<string, Buffer>([
    ['MegaFactory_autosave_0', Buffer.from('SATISFACTORY_SAV_BINARY_DATA_V1')],
  ]);
  const serverOptions: Record<string, string> = {
    'FG.DSAutoPause': 'True',
    'FG.DSAutoSaveOnDisconnect': 'True',
    'FG.AutosaveInterval': '300.000000',
    'FG.NetworkQuality': '3',
    'FG.DisableSeasonalEvents': 'False',
    'FG.SendGameplayData': 'True',
  };
  const advancedGameSettings: Record<string, string> = {
    'FG.GameRules.NoPower': 'False',
    'FG.PlayerRules.FlightMode': 'False',
    'FG.PlayerRules.KeepInventory': 'KeepEquipment',
  };
  let activeSessionName = 'Pioneer MegaFactory';

  const srv = https.createServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const auth = String(req.headers.authorization ?? '');
      const contentType = String(req.headers['content-type'] ?? '');

      // Handle multipart UploadSaveGame
      if (contentType.startsWith('multipart/form-data')) {
        if (auth !== `Bearer ${validToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errorCode: 'invalid_token', errorMessage: 'Unauthorized' }));
          return;
        }
        const text = rawBody.toString('utf8');
        const jsonMatch = text.match(/name="data"[\s\S]*?\r\n\r\n(\{[\s\S]*?\})\r\n/);
        const parsed = jsonMatch
          ? (JSON.parse(jsonMatch[1]) as { function: string; data?: { SaveName?: string } })
          : { function: 'UploadSaveGame', data: {} };
        const saveName = parsed.data?.SaveName || 'UploadedSave';
        calls.push({ fn: 'UploadSaveGame', data: parsed.data as Record<string, unknown>, auth });
        uploadedSaves.set(saveName, Buffer.from('UPLOADED_SAV_PAYLOAD'));
        res.writeHead(204);
        res.end();
        return;
      }

      let body: { function?: string; data?: Record<string, unknown> } = {};
      try {
        body = JSON.parse(rawBody.toString('utf8')) as { function?: string; data?: Record<string, unknown> };
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }

      const fn = String(body.function ?? '');
      calls.push({ fn, data: body.data, auth });

      if (fn === 'PasswordLogin') {
        if (body.data?.Password === adminPassword) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: { authenticationToken: validToken } }));
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errorCode: 'wrong_password', errorMessage: 'Wrong administrator password' }));
        }
        return;
      }

      // All remaining endpoints require Bearer token
      if (auth !== `Bearer ${validToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorCode: 'invalid_token', errorMessage: 'Invalid token' }));
        return;
      }

      if (fn === 'VerifyAuthenticationToken') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (fn === 'QueryServerState') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              serverGameState: {
                activeSessionName,
                numConnectedPlayers: 3,
                playerLimit: 8,
                techTier: 7,
                activeSchematic: 'Schematic_7-1_C',
                gamePhase: 'Phase 4: Propulsion',
                isGameRunning: true,
                totalGameDuration: 72400,
                isGamePaused: false,
                averageTickRate: 29.8,
                autoLoadSessionName: activeSessionName,
              },
            },
          })
        );
        return;
      }

      if (fn === 'SaveGame') {
        const saveName = String(body.data?.SaveName ?? 'AutoSave');
        uploadedSaves.set(saveName, Buffer.from(`SAV_${saveName}`));
        res.writeHead(204);
        res.end();
        return;
      }

      if (fn === 'Shutdown') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (fn === 'EnumerateSessions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              currentSessionIndex: 0,
              sessions: [
                {
                  sessionName: activeSessionName,
                  saveHeaders: Array.from(uploadedSaves.keys()).map((name) => ({
                    saveName: name,
                    sessionName: activeSessionName,
                    playDurationSeconds: 72400,
                    saveDateTime: '2026-12-01T12:00:00.000Z',
                  })),
                },
              ],
            },
          })
        );
        return;
      }

      if (fn === 'LoadGame') {
        activeSessionName = String(body.data?.SaveName ?? activeSessionName);
        res.writeHead(204);
        res.end();
        return;
      }

      if (fn === 'DownloadSaveGame') {
        const name = String(body.data?.SaveName ?? '');
        const buf = uploadedSaves.get(name);
        if (!buf) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errorMessage: 'Save not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(buf);
        return;
      }

      if (fn === 'GetServerOptions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { serverOptions, pendingServerOptions: {} } }));
        return;
      }

      if (fn === 'ApplyServerOptions') {
        const upd = (body.data?.UpdatedServerOptions ?? {}) as Record<string, string>;
        Object.assign(serverOptions, upd);
        res.writeHead(204);
        res.end();
        return;
      }

      if (fn === 'GetAdvancedGameSettings') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { creativeModeEnabled: true, advancedGameSettings } }));
        return;
      }

      if (fn === 'ApplyAdvancedGameSettings') {
        const upd = (body.data?.AppliedAdvancedGameSettings ?? {}) as Record<string, string>;
        Object.assign(advancedGameSettings, upd);
        res.writeHead(204);
        res.end();
        return;
      }

      if (fn === 'RenameServer' || fn === 'SetClientPassword') {
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errorMessage: `Unknown fn: ${fn}` }));
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  servers.push(srv);
  const port = (srv.address() as AddressInfo).port;

  return {
    port,
    fingerprint256: cert.fingerprint256,
    calls,
    uploadedSaves,
    serverOptions,
    advancedGameSettings,
    get activeSessionName() {
      return activeSessionName;
    },
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()!.close();
  }
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Satisfactory Deep Integration (M18: #114, #115, #116, #117)', () => {
  it('builds exact SteamCMD arguments for public vs experimental branches (#117)', () => {
    const installDir = makeTempDir('sf-sat-steamcmd-');
    const publicArgs = buildSteamCmdAppUpdateArgs(1690800, installDir, 'public');
    expect(publicArgs).toEqual([
      '+force_install_dir',
      path.resolve(installDir),
      '+login',
      'anonymous',
      '+app_update',
      '1690800',
      'validate',
      '+quit',
    ]);
    expect(publicArgs).not.toContain('-beta');

    const expArgs = buildSteamCmdAppUpdateArgs(1690800, installDir, 'experimental');
    expect(expArgs).toEqual([
      '+force_install_dir',
      path.resolve(installDir),
      '+login',
      'anonymous',
      '+app_update',
      '1690800',
      '-beta',
      'experimental',
      'validate',
      '+quit',
    ]);
  });

  it('pairs via HTTPS API, pins TOFU self-signed cert, rejects cert mismatch, polls live state & gracefully saves+shuts down (#114)', async () => {
    const mockSrv = await startMockSatisfactoryHttpsServer();
    const rogueSrv = await startMockSatisfactoryHttpsServer();

    const client = new SatisfactoryApiClient({ host: '127.0.0.1', port: mockSrv.port });
    const login = await client.passwordLogin('sat-admin-pass');
    expect(login.authenticationToken).toContain('mock-sat-token');
    expect(login.certFingerprint).toBe(mockSrv.fingerprint256);

    // Pinned client succeeds against matching cert
    const pinnedClient = new SatisfactoryApiClient({
      host: '127.0.0.1',
      port: mockSrv.port,
      token: login.authenticationToken,
      expectedCertFingerprint: login.certFingerprint,
    });
    const { state } = await pinnedClient.queryServerState();
    expect(state.activeSessionName).toBe('Pioneer MegaFactory');
    expect(state.numConnectedPlayers).toBe(3);
    expect(state.averageTickRate).toBeCloseTo(29.8, 1);

    // Pinned client REJECTS rogue server with different self-signed cert before sending token
    const rogueClient = new SatisfactoryApiClient({
      host: '127.0.0.1',
      port: rogueSrv.port,
      token: login.authenticationToken,
      expectedCertFingerprint: login.certFingerprint,
    });
    await expect(rogueClient.queryServerState()).rejects.toBeInstanceOf(SatisfactoryCertMismatchError);
    expect(rogueSrv.calls).toHaveLength(0);

    // QueryService polls live telemetry & gracefully saves + shuts down via HTTPS API
    const queryService = new QueryService();
    const fakeInstance: ServerInstance = {
      id: 'sat-1',
      slug: 'factory-one',
      name: 'Factory One',
      gameId: 'satisfactory',
      runtime: 'native',
      status: 'running',
      ports: { game: mockSrv.port, reliable: 8888 },
      config: {
        MAX_PLAYERS: 8,
        SATISFACTORY_API_TOKEN: login.authenticationToken,
        SATISFACTORY_CERT_FINGERPRINT: login.certFingerprint!,
      },
      memoryLimitMb: 8192,
      autoStart: false,
      autoRestartOnCrash: true,
      discordEnabled: true,
      containerId: null,
      externalDir: null,
      launchScript: null,
      lastError: null,
      lastCrash: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastStartedAt: new Date().toISOString(),
    };
    const fakeTemplate = {
      query: { protocol: 'satisfactory-api', portKey: 'game' },
      lifecycle: { bootGraceSeconds: 240, gracefulStopTimeoutSeconds: 60, saveMethod: 'satisfactory-api' },
    } as unknown as GameTemplate;

    const polled = await queryService.queryPlayers(fakeInstance, fakeTemplate);
    expect(polled.playerCount).toBe(3);
    expect(polled.maxPlayers).toBe(8);
    expect(polled.satisfactory?.sessionName).toBe('Pioneer MegaFactory');
    expect(polled.satisfactory?.tickRate).toBe(29.8);
    expect(polled.satisfactory?.gamePhase).toBe('Phase 4: Propulsion');

    const saved = await queryService.performGracefulSave(fakeInstance, fakeTemplate);
    expect(saved).toBe(true);
    const fnNames = mockSrv.calls.map((c) => c.fn);
    expect(fnNames).toContain('SaveGame');
    expect(fnNames).toContain('Shutdown');
    expect(fnNames.indexOf('SaveGame')).toBeLessThan(fnNames.indexOf('Shutdown'));
  });

  it('reads/writes Satisfactory Server Settings & AGS cleanly to INI files when offline and live via API when running (#116)', async () => {
    const serverDir = makeTempDir('sf-sat-cfg-');
    const mockSrv = await startMockSatisfactoryHttpsServer();
    const svc = new SatisfactorySettingsService('linux');

    const inst: ServerInstance = {
      id: 'sat-2',
      slug: 'sat-cfg',
      name: 'My Factory',
      gameId: 'satisfactory',
      runtime: 'native',
      status: 'stopped',
      ports: { game: mockSrv.port, reliable: 8888 },
      config: { MAX_PLAYERS: 8 },
      memoryLimitMb: 8192,
      autoStart: false,
      autoRestartOnCrash: true,
      discordEnabled: true,
      containerId: null,
      externalDir: null,
      launchScript: null,
      lastError: null,
      lastCrash: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastStartedAt: null,
    };

    // Offline INI write + read back
    const { response: offlineSaved } = await svc.write(serverDir, inst, {
      serverOptions: {
        autoPause: false,
        autosaveIntervalSeconds: 600,
        networkQuality: 2,
        disableSeasonalEvents: true,
        maxPlayers: 12,
        serverName: 'Alpha Pioneers',
      },
      advancedGameSettings: {
        noPower: true,
        flightMode: true,
        keepInventoryMode: 'KeepEverything',
      },
      enableAdvancedGameSettings: true,
    });
    expect(offlineSaved.source).toBe('ini');

    const reloaded = await svc.read(serverDir, inst);
    expect(reloaded.serverOptions.autoPause).toBe(false);
    expect(reloaded.serverOptions.autosaveIntervalSeconds).toBe(600);
    expect(reloaded.serverOptions.networkQuality).toBe(2);
    expect(reloaded.serverOptions.disableSeasonalEvents).toBe(true);
    expect(reloaded.serverOptions.maxPlayers).toBe(12);
    expect(reloaded.advancedGameSettings.noPower).toBe(true);
    expect(reloaded.advancedGameSettings.flightMode).toBe(true);
    expect(reloaded.advancedGameSettings.keepInventoryMode).toBe('KeepEverything');

    // Live paired write applies via HTTPS API too
    const runningPairedInst: ServerInstance = {
      ...inst,
      status: 'running',
      config: {
        ...inst.config,
        SATISFACTORY_API_TOKEN: 'eyJwbCI6IkFkbWluaXN0cmF0b3IifQ.mock-sat-token',
        SATISFACTORY_CERT_FINGERPRINT: mockSrv.fingerprint256,
      },
    };
    const { response: liveSaved } = await svc.write(serverDir, runningPairedInst, {
      serverOptions: { autosaveIntervalSeconds: 450, serverName: 'Live Pioneers' },
      advancedGameSettings: { godMode: true },
      enableAdvancedGameSettings: true,
    });
    expect(liveSaved.source).toBe('hybrid');
    expect(mockSrv.serverOptions['FG.AutosaveInterval']).toBe('450');
    expect(mockSrv.advancedGameSettings['FG.PlayerRules.GodMode']).toBe('True');
    expect(mockSrv.calls.some((c) => c.fn === 'RenameServer')).toBe(true);
  });

  it('supports end-to-end Satisfactory API pairing, SecretVault encryption, .sav upload/backup/load, and branch switch (#114-#117)', async () => {
    const dataDir = makeTempDir('sf-sat-e2e-');
    const mockSrv = await startMockSatisfactoryHttpsServer();

    const sf = await createServerForgeApp({
      dataDir,
      runtimeMode: 'mock',
      publicHost: '127.0.0.1',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 8, freeGb: 56 });
    apps.push(sf);

    const setup = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'super-secure-password' },
    });
    const cookie = setup.cookies.find((c) => c.name === 'sf_token')!;
    const authHeaders = { cookie: `sf_token=${cookie.value}` };

    // Enable Host Lockdown to verify .sav whitelist still works safely (#115)
    await sf.app.inject({
      method: 'POST',
      url: '/api/security/lockdown',
      headers: authHeaders,
      payload: {
        currentPassword: 'super-secure-password',
        lockHostFsBrowsing: true,
        blockExecutableUploads: true,
      },
    });

    const createRes = await sf.app.inject({
      method: 'POST',
      url: '/api/instances',
      headers: authHeaders,
      payload: {
        name: 'FICSIT Prime',
        gameId: 'satisfactory',
        ports: { game: mockSrv.port, reliable: 18888 },
        config: {},
      },
    });
    expect(createRes.statusCode).toBe(201);
    const satId = createRes.json().id as string;

    // Start mock instance so status === running
    await sf.orchestrator.startInstance(satId);

    // 1. Pair via PasswordLogin -> stores encrypted token in SecretVault & pins TLS fingerprint
    const pairRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${satId}/satisfactory/pair`,
      headers: authHeaders,
      payload: { mode: 'password', password: 'sat-admin-pass' },
    });
    expect(pairRes.statusCode).toBe(200);
    expect(pairRes.json().paired).toBe(true);
    expect(pairRes.json().certFingerprint).toBe(mockSrv.fingerprint256);
    expect(pairRes.json().liveState.activeSessionName).toBe('Pioneer MegaFactory');

    // Verify instance detail masks SATISFACTORY_API_TOKEN cleanly
    const detailRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${satId}`,
      headers: authHeaders,
    });
    expect(detailRes.json().config.SATISFACTORY_API_TOKEN).toBe(SECRET_MASK_SENTINEL);

    // 2. Reject non-.sav upload (executable blocked)
    const badUpload = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${satId}/satisfactory/saves/upload?filename=evil.exe`,
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('MZ_FAKE_EXE'),
    });
    expect(badUpload.statusCode).toBe(400);

    // 3. Upload .sav twice -> second upload creates automatic safety backup before overwriting
    const firstUpload = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${satId}/satisfactory/saves/upload?filename=MyFactory.sav&loadImmediately=true`,
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('SAV_V1_DATA'),
    });
    expect(firstUpload.statusCode).toBe(200);
    expect(firstUpload.json().uploaded.filename).toBe('MyFactory.sav');
    expect(firstUpload.json().backupFile).toBeNull();
    expect(firstUpload.json().loadedViaApi).toBe(true);

    const secondUpload = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${satId}/satisfactory/saves/upload?filename=MyFactory.sav`,
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('SAV_V2_DATA'),
    });
    expect(secondUpload.statusCode).toBe(200);
    expect(secondUpload.json().backupFile).toMatch(/^MyFactory-pre-overwrite-.*\.sav$/);

    // 4. Download & Named Save & Load Save
    const dlRes = await sf.app.inject({
      method: 'GET',
      url: `/api/instances/${satId}/satisfactory/saves/MyFactory/download`,
      headers: authHeaders,
    });
    expect(dlRes.statusCode).toBe(200);

    const namedRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${satId}/satisfactory/saves/create`,
      headers: authHeaders,
      payload: { saveName: 'BeforeTier8' },
    });
    expect(namedRes.statusCode).toBe(200);
    expect(namedRes.json().created.saveName).toBe('BeforeTier8');

    const loadRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${satId}/satisfactory/saves/BeforeTier8/load`,
      headers: authHeaders,
      payload: { enableAdvancedGameSettings: false },
    });
    expect(loadRes.statusCode).toBe(200);
    expect(mockSrv.activeSessionName).toBe('BeforeTier8');

    // 5. Switch branch public -> experimental (triggers mandatory pre-switch backup)
    const expSwitch = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${satId}/satisfactory/branch`,
      headers: authHeaders,
      payload: { branch: 'experimental' },
    });
    expect(expSwitch.statusCode).toBe(200);
    expect(expSwitch.json().branch).toBe('experimental');
    expect(expSwitch.json().backupCreated).toBeTruthy();

    // Downgrade experimental -> public requires confirmDowngrade=true
    const unconfirmedDowngrade = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${satId}/satisfactory/branch`,
      headers: authHeaders,
      payload: { branch: 'public', confirmDowngrade: false },
    });
    expect(unconfirmedDowngrade.statusCode).toBe(400);

    const confirmedDowngrade = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${satId}/satisfactory/branch`,
      headers: authHeaders,
      payload: { branch: 'public', confirmDowngrade: true },
    });
    expect(confirmedDowngrade.statusCode).toBe(200);
    expect(confirmedDowngrade.json().branch).toBe('public');
    expect(confirmedDowngrade.json().backupCreated).toBeTruthy();

    // Direct unit check on SatisfactorySavesService validation
    const saveSvc = new SatisfactorySavesService();
    const emptyDir = makeTempDir('sf-sat-saves-unit-');
    await expect(
      saveSvc.uploadSave(emptyDir, sf.orchestrator.getInstance(satId)!, 'not-a-save.txt', Buffer.from('x'))
    ).rejects.toThrow(/\.sav/i);
  });
});
