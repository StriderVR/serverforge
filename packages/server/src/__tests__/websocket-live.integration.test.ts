import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { WsServerEvent } from '@serverforge/shared';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';

function openWs(
  url: string,
  headers?: Record<string, string>
): Promise<{
  ws: WebSocket;
  events: WsServerEvent[];
  closed: Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? ({ headers } as unknown as string[]) : undefined);
    const events: WsServerEvent[] = [];
    let settled = false;

    const closed = new Promise<{ code: number; reason: string }>((resClose) => {
      ws.addEventListener('close', (ev) => {
        resClose({ code: ev.code, reason: ev.reason });
        if (!settled) {
          settled = true;
          resolve({ ws, events, closed });
        }
      });
    });

    ws.addEventListener('message', (ev) => {
      try {
        events.push(JSON.parse(String(ev.data)) as WsServerEvent);
      } catch {
        // ignore malformed frames
      }
    });

    ws.addEventListener('open', () => {
      if (!settled) {
        settled = true;
        resolve({ ws, events, closed });
      }
    });

    ws.addEventListener('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 6_000, intervalMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for WebSocket condition`);
}

describe('Live WebSocket Streaming & Socket Auth Integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function bootListeningApp(): Promise<{ sf: ServerForgeApp; port: number; baseUrl: string }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-ws-live-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 64, usedGb: 10, freeGb: 54 });
    await sf.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = sf.app.server.address() as AddressInfo;

    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { sf, port, baseUrl: `http://127.0.0.1:${port}` };
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('rejects unauthenticated /ws connections with close code 4001', async () => {
    const { port } = await bootListeningApp();
    const { closed } = await openWs(`ws://127.0.0.1:${port}/ws`);
    const result = await closed;
    expect(result.code).toBe(4001);
  });

  it('streams live instance:log and instance:status events to multiple authenticated WebSocket clients and rejects revoked tokens', async () => {
    const { sf, port, baseUrl } = await bootListeningApp();

    // 1. Setup admin over real HTTP socket and capture sf_token cookie
    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'ws-live-password-123' }),
    });
    expect(setupRes.status).toBe(200);
    const { token } = (await setupRes.json()) as { token: string };
    const setCookie = setupRes.headers.get('set-cookie') ?? '';
    const cookieHeader = setCookie.split(';')[0] || `sf_token=${token}`;

    // Query-string token alone must NOT be accepted (prevents token leakage in URLs)
    const queryOnly = await openWs(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    expect((await queryOnly.closed).code).toBe(4001);

    // 2. Connect two concurrent authenticated WebSocket clients (one via Cookie, one via Bearer header)
    const clientA = await openWs(`ws://127.0.0.1:${port}/ws`, { cookie: cookieHeader });
    const clientB = await openWs(`ws://127.0.0.1:${port}/ws`, { authorization: `Bearer ${token}` });
    cleanups.push(async () => {
      clientA.ws.close();
      clientB.ws.close();
    });

    // 3. Deploy & start a server over real HTTP
    const deployRes = await fetch(`${baseUrl}/api/instances`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        name: 'WS Live MC',
        gameId: 'minecraft',
        startImmediately: true,
      }),
    });
    expect(deployRes.status).toBe(201);
    const instance = (await deployRes.json()) as { id: string };

    // Both clients receive live status + console log broadcasts
    await waitFor(
      () =>
        clientA.events.some(
          (e) => e.type === 'instance:update' && e.instance.id === instance.id && e.instance.status === 'running'
        ) &&
        clientB.events.some(
          (e) => e.type === 'instance:update' && e.instance.id === instance.id && e.instance.status === 'running'
        )
    );
    await waitFor(
      () =>
        clientA.events.some((e) => e.type === 'console:line' && e.instanceId === instance.id) &&
        clientB.events.some((e) => e.type === 'console:line' && e.instanceId === instance.id)
    );

    // 4. Disconnect client B; client A must keep receiving live console output on command
    clientB.ws.close();
    await clientB.closed;

    const cmdRes = await fetch(`${baseUrl}/api/instances/${instance.id}/command`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ command: 'say ws-broadcast-check' }),
    });
    expect(cmdRes.status).toBe(200);

    await waitFor(() =>
      clientA.events.some(
        (e) => e.type === 'console:line' && e.instanceId === instance.id && e.line.includes('ws-broadcast-check')
      )
    );

    // 5. Revoke session via logout endpoint and confirm subsequent WS reconnect is rejected with 4001
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(logoutRes.status).toBe(200);

    const rejected = await openWs(`ws://127.0.0.1:${port}/ws`, { authorization: `Bearer ${token}` });
    const closeRes = await rejected.closed;
    expect(closeRes.code).toBe(4001);
  });
});
