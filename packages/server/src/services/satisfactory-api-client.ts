import https from 'node:https';
import type tls from 'node:tls';
import type { SatisfactoryServerState } from '@serverforge/shared';

export function normalizeCertFingerprint(fp?: string | null): string | null {
  if (!fp) return null;
  const cleaned = fp.trim().toUpperCase();
  return cleaned || null;
}

export class SatisfactoryCertMismatchError extends Error {
  public readonly code = 'CERT_MISMATCH' as const;
  constructor(
    public readonly expectedFingerprint: string,
    public readonly receivedFingerprint: string
  ) {
    super(
      `Satisfactory server TLS certificate fingerprint changed (expected ${expectedFingerprint.slice(0, 23)}..., got ${receivedFingerprint.slice(0, 23)}...). Click "Re-trust Certificate" if you regenerated or reinstalled the server.`
    );
    this.name = 'SatisfactoryCertMismatchError';
  }
}

export class SatisfactoryApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly errorCode?: string
  ) {
    super(message);
    this.name = 'SatisfactoryApiError';
  }
}

export interface SatisfactoryClientOptions {
  host?: string;
  port: number;
  token?: string | null;
  expectedCertFingerprint?: string | null;
  timeoutMs?: number;
}

export interface SatisfactorySessionSaveHeader {
  saveName: string;
  sessionName: string;
  mapName?: string;
  playDurationSeconds: number;
  saveDateTime: string;
  isModdedSave?: boolean;
  isCreativeModeEnabled?: boolean;
}

export interface SatisfactorySessionGroup {
  sessionName: string;
  saveHeaders: SatisfactorySessionSaveHeader[];
}

export interface SatisfactoryEnumerateSessionsResult {
  sessions: SatisfactorySessionGroup[];
  currentSessionIndex: number;
}

interface RawHttpsResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  certFingerprint: string | null;
}

/**
 * Pure-Node HTTPS client for the Satisfactory 1.1+ Dedicated Server API (`POST /api/v1`)
 * with Trust-On-First-Use (TOFU) self-signed TLS certificate SHA-256 fingerprint pinning.
 */
export class SatisfactoryApiClient {
  private readonly host: string;
  private readonly port: number;
  private readonly token: string | null;
  private readonly expectedCertFingerprint: string | null;
  private readonly timeoutMs: number;

  constructor(options: SatisfactoryClientOptions) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port;
    this.token = options.token?.trim() || null;
    this.expectedCertFingerprint = normalizeCertFingerprint(options.expectedCertFingerprint);
    this.timeoutMs = options.timeoutMs ?? 8_000;
  }

  private rawRequest(
    payload: Buffer,
    contentType: string,
    overrideOptions?: {
      token?: string | null;
      skipCertPinCheck?: boolean;
      timeoutMs?: number;
    }
  ): Promise<RawHttpsResponse> {
    const authToken = overrideOptions?.token !== undefined ? overrideOptions.token : this.token;
    const expectedFp = overrideOptions?.skipCertPinCheck ? null : this.expectedCertFingerprint;
    const timeoutMs = overrideOptions?.timeoutMs ?? this.timeoutMs;

    return new Promise<RawHttpsResponse>((resolve, reject) => {
      let settled = false;
      let observedFingerprint: string | null = null;
      let bodySent = false;

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const finishOk = (res: RawHttpsResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const headers: Record<string, string | number> = {
        'Content-Type': contentType,
        'Content-Length': payload.byteLength,
        Accept: 'application/json, application/octet-stream',
      };
      if (authToken) {
        headers.Authorization = `Bearer ${authToken}`;
      }

      const req = https.request(
        {
          host: this.host,
          port: this.port,
          path: '/api/v1',
          method: 'POST',
          headers,
          rejectUnauthorized: false,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          const socket = res.socket as tls.TLSSocket | null;
          if (!observedFingerprint && socket && typeof socket.getPeerCertificate === 'function') {
            observedFingerprint = normalizeCertFingerprint(socket.getPeerCertificate(false)?.fingerprint256);
          }
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            finishOk({
              statusCode: res.statusCode ?? 0,
              headers: res.headers as Record<string, string | string[] | undefined>,
              body: Buffer.concat(chunks),
              certFingerprint: observedFingerprint,
            });
          });
          res.on('error', (err) => finishErr(err));
        }
      );

      const timer = setTimeout(() => {
        const err = new Error(`Satisfactory HTTPS API timeout (${this.host}:${this.port})`);
        req.destroy(err);
        finishErr(err);
      }, timeoutMs);

      const sendBodyOnce = () => {
        if (bodySent || settled) return;
        bodySent = true;
        req.end(payload);
      };

      req.on('socket', (socket) => {
        const tlsSock = socket as tls.TLSSocket;
        const onSecure = () => {
          if (typeof tlsSock.getPeerCertificate === 'function') {
            observedFingerprint = normalizeCertFingerprint(tlsSock.getPeerCertificate(false)?.fingerprint256);
          }
          if (expectedFp && observedFingerprint && observedFingerprint !== expectedFp) {
            const mismatch = new SatisfactoryCertMismatchError(expectedFp, observedFingerprint);
            req.destroy(mismatch);
            finishErr(mismatch);
            return;
          }
          sendBodyOnce();
        };

        if (
          tlsSock.encrypted &&
          typeof tlsSock.getPeerCertificate === 'function' &&
          tlsSock.getPeerCertificate(false)?.fingerprint256
        ) {
          onSecure();
        } else {
          tlsSock.once('secureConnect', onSecure);
        }
      });

      req.on('error', (err) => finishErr(err));
    });
  }

  private async callJson<T = Record<string, unknown>>(
    fn: string,
    data?: Record<string, unknown>,
    overrideOptions?: {
      token?: string | null;
      skipCertPinCheck?: boolean;
      timeoutMs?: number;
    }
  ): Promise<{ data: T; certFingerprint: string | null }> {
    const bodyObj: Record<string, unknown> = { function: fn };
    if (data !== undefined) {
      bodyObj.data = data;
    }
    const res = await this.rawRequest(
      Buffer.from(JSON.stringify(bodyObj), 'utf8'),
      'application/json',
      overrideOptions
    );

    if (res.statusCode === 204 || (res.statusCode >= 200 && res.statusCode < 300 && res.body.length === 0)) {
      return { data: {} as T, certFingerprint: res.certFingerprint };
    }

    let parsed: { data?: T; errorCode?: string; errorMessage?: string } = {};
    if (res.body.length > 0) {
      try {
        parsed = JSON.parse(res.body.toString('utf8')) as { data?: T; errorCode?: string; errorMessage?: string };
      } catch {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return { data: {} as T, certFingerprint: res.certFingerprint };
        }
      }
    }

    if (res.statusCode < 200 || res.statusCode >= 300 || parsed.errorCode) {
      const msg =
        parsed.errorMessage ||
        (res.statusCode === 401
          ? 'Satisfactory API rejected the authentication token or password (HTTP 401).'
          : `Satisfactory API "${fn}" failed (HTTP ${res.statusCode}${parsed.errorCode ? `: ${parsed.errorCode}` : ''})`);
      throw new SatisfactoryApiError(msg, res.statusCode, parsed.errorCode);
    }

    return {
      data: (parsed.data ?? (parsed as unknown as T)) as T,
      certFingerprint: res.certFingerprint,
    };
  }

  async passwordLogin(
    password: string,
    options?: { trustNewCertificate?: boolean }
  ): Promise<{ authenticationToken: string; certFingerprint: string | null }> {
    const res = await this.callJson<{ authenticationToken?: string }>(
      'PasswordLogin',
      {
        MinimumPrivilegeLevel: 'Administrator',
        Password: password,
      },
      {
        token: null,
        skipCertPinCheck: Boolean(options?.trustNewCertificate),
      }
    );
    const token = String(res.data?.authenticationToken ?? '').trim();
    if (!token) {
      throw new SatisfactoryApiError(
        'Satisfactory PasswordLogin succeeded without returning an authenticationToken.',
        500
      );
    }
    return {
      authenticationToken: token,
      certFingerprint: res.certFingerprint,
    };
  }

  async verifyAuthenticationToken(
    token?: string,
    options?: { trustNewCertificate?: boolean }
  ): Promise<{ valid: boolean; certFingerprint: string | null }> {
    try {
      const res = await this.callJson('VerifyAuthenticationToken', undefined, {
        token: token ?? this.token,
        skipCertPinCheck: Boolean(options?.trustNewCertificate),
      });
      return { valid: true, certFingerprint: res.certFingerprint };
    } catch (err) {
      if (err instanceof SatisfactoryCertMismatchError) throw err;
      if (err instanceof SatisfactoryApiError && (err.statusCode === 401 || err.statusCode === 403)) {
        return { valid: false, certFingerprint: null };
      }
      throw err;
    }
  }

  async queryServerState(): Promise<{ state: SatisfactoryServerState; certFingerprint: string | null }> {
    const res = await this.callJson<{ serverGameState?: Record<string, unknown> }>('QueryServerState');
    const raw = (res.data?.serverGameState ?? res.data ?? {}) as Record<string, unknown>;
    const state: SatisfactoryServerState = {
      activeSessionName: String(raw.activeSessionName ?? ''),
      numConnectedPlayers: Number(raw.numConnectedPlayers ?? 0) || 0,
      playerLimit: Number(raw.playerLimit ?? 0) || 0,
      techTier: Number(raw.techTier ?? 0) || 0,
      activeSchematic: String(raw.activeSchematic ?? ''),
      gamePhase: String(raw.gamePhase ?? ''),
      isGameRunning: Boolean(raw.isGameRunning),
      totalGameDuration: Number(raw.totalGameDuration ?? 0) || 0,
      isGamePaused: Boolean(raw.isGamePaused),
      averageTickRate: Number(raw.averageTickRate ?? 0) || 0,
      autoLoadSessionName: String(raw.autoLoadSessionName ?? ''),
    };
    return { state, certFingerprint: res.certFingerprint };
  }

  async saveGame(saveName: string): Promise<void> {
    await this.callJson('SaveGame', { SaveName: saveName }, { timeoutMs: 30_000 });
  }

  async shutdown(): Promise<void> {
    await this.callJson('Shutdown', undefined, { timeoutMs: 10_000 });
  }

  async enumerateSessions(): Promise<SatisfactoryEnumerateSessionsResult> {
    const res = await this.callJson<{
      sessions?: Array<{
        sessionName?: string;
        saveHeaders?: Array<Record<string, unknown>>;
      }>;
      currentSessionIndex?: number;
    }>('EnumerateSessions');

    const sessions: SatisfactorySessionGroup[] = (res.data?.sessions ?? []).map((s) => ({
      sessionName: String(s.sessionName ?? ''),
      saveHeaders: (s.saveHeaders ?? []).map((h) => ({
        saveName: String(h.saveName ?? ''),
        sessionName: String(h.sessionName ?? s.sessionName ?? ''),
        mapName: h.mapName ? String(h.mapName) : undefined,
        playDurationSeconds: Number(h.playDurationSeconds ?? 0) || 0,
        saveDateTime: String(h.saveDateTime ?? ''),
        isModdedSave: Boolean(h.isModdedSave),
        isCreativeModeEnabled: Boolean(h.isCreativeModeEnabled),
      })),
    }));

    return {
      sessions,
      currentSessionIndex: Number(res.data?.currentSessionIndex ?? -1),
    };
  }

  async loadGame(saveName: string, enableAdvancedGameSettings = false): Promise<void> {
    await this.callJson(
      'LoadGame',
      {
        SaveName: saveName,
        EnableAdvancedGameSettings: Boolean(enableAdvancedGameSettings),
      },
      { timeoutMs: 30_000 }
    );
  }

  async deleteSaveFile(saveName: string): Promise<void> {
    await this.callJson('DeleteSaveFile', { SaveName: saveName });
  }

  async downloadSaveGame(saveName: string): Promise<Buffer> {
    const payload = Buffer.from(JSON.stringify({ function: 'DownloadSaveGame', data: { SaveName: saveName } }), 'utf8');
    const res = await this.rawRequest(payload, 'application/json', { timeoutMs: 60_000 });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      let msg = `Failed to download save "${saveName}" (HTTP ${res.statusCode})`;
      try {
        const parsed = JSON.parse(res.body.toString('utf8')) as { errorMessage?: string };
        if (parsed.errorMessage) msg = parsed.errorMessage;
      } catch {
        // ignore non-json error
      }
      throw new SatisfactoryApiError(msg, res.statusCode);
    }
    return res.body;
  }

  async uploadSaveGame(
    saveName: string,
    saveBuffer: Buffer,
    options?: { loadSaveGame?: boolean; enableAdvancedGameSettings?: boolean }
  ): Promise<void> {
    const boundary = `----ServerForgeSatBoundary${Date.now().toString(16)}`;
    const jsonPart = JSON.stringify({
      function: 'UploadSaveGame',
      data: {
        SaveName: saveName,
        LoadSaveGame: Boolean(options?.loadSaveGame),
        EnableAdvancedGameSettings: Boolean(options?.enableAdvancedGameSettings),
      },
    });
    const safeFileName = `${saveName.replace(/[^a-zA-Z0-9._-]/g, '_')}.sav`;

    const parts: Buffer[] = [
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="data"\r\n` +
          `Content-Type: application/json\r\n\r\n` +
          `${jsonPart}\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="saveGameFile"; filename="${safeFileName}"\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n`,
        'utf8'
      ),
      saveBuffer,
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
    ];

    const body = Buffer.concat(parts);
    const res = await this.rawRequest(body, `multipart/form-data; boundary=${boundary}`, {
      timeoutMs: 60_000,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      let msg = `Satisfactory UploadSaveGame failed (HTTP ${res.statusCode})`;
      try {
        const parsed = JSON.parse(res.body.toString('utf8')) as { errorMessage?: string };
        if (parsed.errorMessage) msg = parsed.errorMessage;
      } catch {
        // ignore non-json error
      }
      throw new SatisfactoryApiError(msg, res.statusCode);
    }
  }

  async getServerOptions(): Promise<{
    serverOptions: Record<string, string>;
    pendingServerOptions: Record<string, string>;
  }> {
    const res = await this.callJson<{
      serverOptions?: Record<string, string>;
      pendingServerOptions?: Record<string, string>;
    }>('GetServerOptions');
    return {
      serverOptions: res.data?.serverOptions ?? {},
      pendingServerOptions: res.data?.pendingServerOptions ?? {},
    };
  }

  async applyServerOptions(updatedServerOptions: Record<string, string>): Promise<void> {
    await this.callJson('ApplyServerOptions', {
      UpdatedServerOptions: updatedServerOptions,
    });
  }

  async getAdvancedGameSettings(): Promise<{
    creativeModeEnabled: boolean;
    advancedGameSettings: Record<string, string>;
  }> {
    const res = await this.callJson<{
      creativeModeEnabled?: boolean;
      advancedGameSettings?: Record<string, string>;
    }>('GetAdvancedGameSettings');
    return {
      creativeModeEnabled: Boolean(res.data?.creativeModeEnabled),
      advancedGameSettings: res.data?.advancedGameSettings ?? {},
    };
  }

  async applyAdvancedGameSettings(appliedAdvancedGameSettings: Record<string, string>): Promise<void> {
    await this.callJson('ApplyAdvancedGameSettings', {
      AppliedAdvancedGameSettings: appliedAdvancedGameSettings,
    });
  }

  async renameServer(serverName: string): Promise<void> {
    await this.callJson('RenameServer', { ServerName: serverName });
  }

  async setClientPassword(password: string): Promise<void> {
    await this.callJson('SetClientPassword', { Password: password });
  }
}
