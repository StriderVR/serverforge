import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServerForgeApp, type ServerForgeApp } from '../api/server.js';
import type { UpdateCountdownNotice } from '../services/update-countdown.js';

describe('Manual Update Player Warning Countdowns (v1.9.5)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function makeApp(): Promise<{ sf: ServerForgeApp; authHeaders: { cookie: string } }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-upd-warn-'));
    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
    });
    sf.telemetry.setMemoryOverrideForTesting({ totalGb: 32, usedGb: 4, freeGb: 28 });
    sf.db.saveSettings({ dailyRebootWarningMinutes: [15, 5, 1] });
    const setup = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'admin', password: 'super-secure-password' },
    });
    const cookie = setup.cookies.find((c) => c.name === 'sf_token');
    const authHeaders = { cookie: `sf_token=${cookie!.value}` };
    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { sf, authHeaders };
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('reuses Scheduled Reboot warning intervals (15m / 5m / 1m) and broadcasts in-game before executing an app update', async () => {
    const { sf } = await makeApp();
    const mc = sf.orchestrator.createInstance({
      name: 'SMP World',
      gameId: 'minecraft',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(mc.id, { temporary: false, requestedBy: 'admin', source: 'web' });

    const sentCmds: string[] = [];
    const origSend = sf.orchestrator.sendCommand.bind(sf.orchestrator);
    vi.spyOn(sf.orchestrator, 'sendCommand').mockImplementation(async (id, cmd, actor) => {
      sentCmds.push(cmd);
      return origSend(id, cmd, actor);
    });

    const notices: UpdateCountdownNotice[] = [];
    sf.updateCountdowns.on('notice', (n: UpdateCountdownNotice) => notices.push(n));

    let executed = false;
    const t0 = new Date('2026-12-05T10:00:00.000Z');
    const cd = await sf.updateCountdowns.scheduleCountdown({
      kind: 'app_update',
      targetVersion: '1.9.5',
      actor: 'admin',
      resumeRunningServers: true,
      now: t0,
      onExecute: async () => {
        executed = true;
      },
    });

    const parseTellrawText = (cmd: string) => {
      expect(cmd.startsWith('tellraw @a ')).toBe(true);
      const parsed = JSON.parse(cmd.slice('tellraw @a '.length)) as { text: string };
      return parsed.text;
    };

    expect(cd.warningMinutes).toEqual([15, 5, 1]);
    expect(cd.firedWarningMinutes).toEqual([15]);
    expect(sentCmds).toHaveLength(1);
    expect(parseTellrawText(sentCmds[0])).toMatch(/^\[ServerForge\] .*15 minutes.*v1\.9\.5/);
    expect(executed).toBe(false);

    // 10 minutes elapsed -> 5m warning fires
    await sf.updateCountdowns.runTick(new Date(t0.getTime() + 10 * 60_000));
    expect(sentCmds).toHaveLength(2);
    expect(parseTellrawText(sentCmds[1])).toMatch(/^\[ServerForge\] .*5 minutes.*v1\.9\.5/);
    expect(executed).toBe(false);

    // 14 minutes elapsed -> 1m warning fires
    await sf.updateCountdowns.runTick(new Date(t0.getTime() + 14 * 60_000));
    expect(sentCmds).toHaveLength(3);
    expect(parseTellrawText(sentCmds[2])).toMatch(/^\[ServerForge\] .*1 minute.*v1\.9\.5/);
    expect(executed).toBe(false);

    // 15 minutes elapsed -> final "now" broadcast + executes callback
    await sf.updateCountdowns.runTick(new Date(t0.getTime() + 15 * 60_000));
    expect(sentCmds).toHaveLength(4);
    expect(parseTellrawText(sentCmds[3])).toMatch(/^\[ServerForge\] .*restarting now.*v1\.9\.5/i);
    expect(executed).toBe(true);
    expect(sf.updateCountdowns.list()).toHaveLength(0);
    expect(notices.map((n) => n.kind)).toEqual(['warning', 'warning', 'warning', 'executing']);
  });

  it('POST /api/instances/:id/update with warnPlayers=true schedules countdown, supports cancel, and supports execute-now', async () => {
    const { sf, authHeaders } = await makeApp();
    const sat = sf.orchestrator.createInstance({
      name: 'Factory Main',
      gameId: 'satisfactory',
      config: {},
      discordEnabled: true,
      startImmediately: false,
    });
    await sf.orchestrator.startInstance(sat.id, { temporary: false, requestedBy: 'admin', source: 'web' });

    // 1) Schedule instance update countdown
    const schedRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${sat.id}/update`,
      headers: authHeaders,
      payload: { createBackup: true, restartIfRunning: true, warnPlayers: true },
    });
    expect(schedRes.statusCode).toBe(202);
    const schedBody = schedRes.json();
    expect(schedBody.scheduled).toBe(true);
    expect(schedBody.countdown.kind).toBe('instance_update');
    expect(schedBody.countdown.warningMinutes).toEqual([15, 5, 1]);

    // Visible in GET /api/updates/countdowns
    const listRes = await sf.app.inject({
      method: 'GET',
      url: '/api/updates/countdowns',
      headers: authHeaders,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().countdowns).toHaveLength(1);

    // 2) Cancel the countdown
    const cancelRes = await sf.app.inject({
      method: 'POST',
      url: `/api/updates/countdowns/${schedBody.countdown.id}/cancel`,
      headers: authHeaders,
      payload: {},
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(sf.updateCountdowns.list()).toHaveLength(0);

    // 3) Re-schedule and immediately execute via execute-now
    const sched2 = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${sat.id}/update`,
      headers: authHeaders,
      payload: { createBackup: true, restartIfRunning: true, warnPlayers: true },
    });
    expect(sched2.statusCode).toBe(202);
    const cdId = sched2.json().countdown.id as string;

    const execRes = await sf.app.inject({
      method: 'POST',
      url: `/api/updates/countdowns/${cdId}/execute-now`,
      headers: authHeaders,
      payload: {},
    });
    expect(execRes.statusCode).toBe(202);

    // Wait briefly for the async update to complete in mock mode
    await new Promise((r) => setTimeout(r, 250));
    expect(sf.updateCountdowns.list()).toHaveLength(0);
    expect(sf.orchestrator.getInstance(sat.id)?.status).toBe('running');
  });

  it('detects CurseForge modpack updates via exact slug= lookup and .serverforge-modpack.json fallback', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cf-upd-'));
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/mods/search') && url.includes('slug=all-the-mods-10')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 925200,
                name: 'All the Mods 10 - ATM10',
                slug: 'all-the-mods-10',
                summary: 'ATM10',
                downloadCount: 5000000,
                latestFilesIndexes: [{ gameVersion: '1.21.1' }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/mods/925200/files')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 7000002,
                displayName: 'All the Mods 10-2.35',
                fileName: 'All the Mods 10-2.35.zip',
                fileDate: '2026-12-04T00:00:00Z',
                gameVersions: ['1.21.1'],
                isServerPack: false,
                serverPackFileId: 7000003,
              },
              {
                id: 6000001,
                displayName: 'All the Mods 10-2.30',
                fileName: 'All the Mods 10-2.30.zip',
                fileDate: '2026-11-20T00:00:00Z',
                gameVersions: ['1.21.1'],
                isServerPack: false,
                serverPackFileId: 6000002,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    };

    const sf = await createServerForgeApp({
      dataDir: tmpDir,
      runtimeMode: 'mock',
      discordToken: '',
      fetchImpl: mockFetch,
    });
    cleanups.push(async () => {
      await sf.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    sf.db.saveSettings({ curseforgeApiKey: '$2a$10$validMockCurseForgeKey1234567890' });
    const inst = sf.orchestrator.createInstance({
      name: 'ATM10',
      gameId: 'minecraft-curseforge',
      runtime: 'native',
      config: { CF_SLUG: 'all-the-mods-10' }, // CF_FILE_ID intentionally blank ("Latest")
      discordEnabled: true,
      startImmediately: false,
    });

    const contentDir = sf.orchestrator.getServerContentDir(inst);
    fs.mkdirSync(contentDir, { recursive: true });
    fs.writeFileSync(
      path.join(contentDir, '.serverforge-modpack.json'),
      JSON.stringify({
        slug: 'all-the-mods-10',
        modId: 925200,
        fileId: 6000001,
        serverPackFileId: 6000002,
      }),
      'utf8'
    );

    const check = await sf.orchestrator.checkInstanceUpdate(inst.id);
    expect(seenUrls.some((u) => u.includes('slug=all-the-mods-10'))).toBe(true);
    expect(check.supported).toBe(true);
    expect(check.updateAvailable).toBe(true);
    expect(check.currentVersionId).toBe('6000001');
    expect(check.latestVersionId).toBe('7000002');
    expect(check.latestVersionLabel).toBe('All the Mods 10-2.35');
  });
});
