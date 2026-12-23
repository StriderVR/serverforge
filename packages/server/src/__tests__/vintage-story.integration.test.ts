import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerForgeApp } from '../api/server.js';

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const tempDirs: string[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    const fn = closeCallbacks.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildTestZip(entries: Array<{ name: string; content: Buffer; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? zlib.deflateRawSync(entry.content) : entry.content;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localParts.push(localHeader, nameBuf, payload);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt32LE(payload.length, 20);
    cdHeader.writeUInt32LE(entry.content.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

async function startLoopbackServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  closeCallbacks.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('Vintage Story REST API integration', () => {
  it('enforces auth/validation and supports ModDB search, install/upgrade, upload, toggle, delete, and updates', async () => {
    const v1Zip = buildTestZip([
      {
        name: 'modinfo.json',
        content: Buffer.from(
          JSON.stringify({ modid: 'carryon', name: 'Carry On', version: '1.7.3', side: 'Universal' })
        ),
        deflate: true,
      },
    ]);
    const v2Zip = buildTestZip([
      {
        name: 'modinfo.json',
        content: Buffer.from(
          JSON.stringify({ modid: 'carryon', name: 'Carry On', version: '1.7.4', side: 'Universal' })
        ),
        deflate: true,
      },
    ]);

    const modDbUrl = await startLoopbackServer((req, res) => {
      if (req.url === '/api/gameversions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ gameversions: [{ name: '1.21.6' }, { name: '1.22.7' }] }));
        return;
      }
      if (req.url?.startsWith('/api/mods')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            mods: [
              {
                modid: 141,
                assetid: 9001,
                name: 'Carry On',
                summary: 'Pick up chests and barrels.',
                author: 'copygirl',
                urlalias: 'carryon',
                side: 'both',
                type: 'mod',
                downloads: 420000,
                follows: 1200,
                tags: ['QoL'],
                modidstrs: ['carryon'],
                lastreleased: '2026-10-01',
              },
            ],
          })
        );
        return;
      }
      if (req.url === '/api/mod/141') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            statuscode: '200',
            mod: {
              modid: 141,
              assetid: 9001,
              name: 'Carry On',
              summary: 'Pick up chests and barrels.',
              author: 'copygirl',
              urlalias: 'carryon',
              side: 'both',
              type: 'mod',
              downloads: 420000,
              follows: 1200,
              tags: ['QoL'],
              modidstrs: ['carryon'],
              releases: [
                {
                  releaseid: 202,
                  modversion: '1.7.4',
                  filename: 'carryon-1.7.4.zip',
                  fileid: 5002,
                  mainfile: '/download//carryon-1.7.4.zip',
                  tags: ['1.22.7'],
                  downloads: 10000,
                  created: '2026-10-01',
                },
                {
                  releaseid: 201,
                  modversion: '1.7.3',
                  filename: 'carryon-1.7.3.zip',
                  fileid: 5001,
                  mainfile: '/download//carryon-1.7.3.zip',
                  tags: ['1.21.6'],
                  downloads: 8000,
                  created: '2026-06-01',
                },
              ],
            },
          })
        );
        return;
      }
      if (req.url === '/download?fileid=5001') {
        res.writeHead(200, { 'content-type': 'application/zip' }).end(v1Zip);
        return;
      }
      if (req.url === '/download?fileid=5002') {
        res.writeHead(200, { 'content-type': 'application/zip' }).end(v2Zip);
        return;
      }
      res.writeHead(404).end();
    });

    const dataDir = makeTempDir('sf-vs-api-');
    const sf = await createServerForgeApp({
      dataDir,
      catalogDir: path.join(WORKSPACE_ROOT, 'catalog', 'games'),
      runtimeMode: 'mock',
      vintageStoryModDbBaseUrl: modDbUrl,
    });
    closeCallbacks.push(() => sf.close());

    // 1. Auth guard
    const unauth = await sf.app.inject({ method: 'GET', url: '/api/vintagestory/moddb/search' });
    expect(unauth.statusCode).toBe(401);

    const setupRes = await sf.app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'owner', password: 'super-secret-password' },
    });
    expect(setupRes.statusCode).toBe(200);
    const { token } = setupRes.json() as { token: string };
    const headers = { authorization: `Bearer ${token}` };

    // 2. Non-Vintage Story instance rejected with 400
    const mc = sf.orchestrator.createInstance({ name: 'MC', gameId: 'minecraft', startImmediately: false });
    const wrongGame = await sf.app.inject({ method: 'GET', url: `/api/instances/${mc.id}/vintagestory/mods`, headers });
    expect(wrongGame.statusCode).toBe(400);

    // 3. Create Vintage Story instance
    const vs = sf.orchestrator.createInstance({
      name: 'Homestead VS',
      gameId: 'vintage-story',
      config: { VS_CHANNEL: 'stable', VS_VERSION: '1.22.7' },
      startImmediately: false,
    });

    // 4. Search ModDB & list game versions
    const gvRes = await sf.app.inject({ method: 'GET', url: '/api/vintagestory/moddb/gameversions', headers });
    expect(gvRes.statusCode).toBe(200);
    expect(gvRes.json().versions).toEqual(['1.22.7', '1.21.6']);

    const searchRes = await sf.app.inject({
      method: 'GET',
      url: '/api/vintagestory/moddb/search?q=carry&gameVersion=1.22.7',
      headers,
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().mods).toHaveLength(1);
    expect(searchRes.json().mods[0].modId).toBe(141);

    // 5. Install older release v1.7.3 then upgrade to v1.7.4 (replaces old zip cleanly)
    const installV1 = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${vs.id}/vintagestory/mods/install`,
      headers,
      payload: { modId: 141, releaseId: 201 },
    });
    expect(installV1.statusCode).toBe(200);
    expect(installV1.json().installed.filename).toBe('carryon-1.7.3.zip');

    const installV2 = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${vs.id}/vintagestory/mods/install`,
      headers,
      payload: { modId: 141 },
    });
    expect(installV2.statusCode).toBe(200);
    expect(installV2.json().installed.filename).toBe('carryon-1.7.4.zip');
    expect(installV2.json().replacedFiles).toEqual(['carryon-1.7.3.zip']);

    // 6. Upload .cs mod & reject invalid extension
    const badExt = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${vs.id}/vintagestory/mods/upload?filename=notes.txt`,
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('hello'),
    });
    expect(badExt.statusCode).toBe(400);

    const uploadCs = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${vs.id}/vintagestory/mods/upload?filename=helper.cs`,
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('// Vintage Story single-file C# mod'),
    });
    expect(uploadCs.statusCode).toBe(201);

    // 7. Toggle disable -> list -> delete
    const disableRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${vs.id}/vintagestory/mods/toggle`,
      headers,
      payload: { filename: 'helper.cs' },
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json()).toMatchObject({ ok: true, filename: 'helper.cs.disabled', enabled: false });

    const listRes = await sf.app.inject({ method: 'GET', url: `/api/instances/${vs.id}/vintagestory/mods`, headers });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().mods.map((m: { filename: string; enabled: boolean }) => [m.filename, m.enabled])).toEqual([
      ['carryon-1.7.4.zip', true],
      ['helper.cs.disabled', false],
    ]);

    const delRes = await sf.app.inject({
      method: 'DELETE',
      url: `/api/instances/${vs.id}/vintagestory/mods?filename=helper.cs.disabled`,
      headers,
    });
    expect(delRes.statusCode).toBe(200);

    // 8. One-click update in mock mode
    const updRes = await sf.app.inject({
      method: 'POST',
      url: `/api/instances/${vs.id}/update`,
      headers,
      payload: { targetVersionId: '1.22.8', createBackup: false, restartIfRunning: false },
    });
    expect(updRes.statusCode).toBe(200);
    expect(updRes.json()).toMatchObject({ ok: true, kind: 'vintagestory_cdn', newVersionId: '1.22.8' });
  });
});
