import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSteamCmdWorkshopDownloadArgs,
  downloadSteamWorkshopMods,
  parseSteamWorkshopModIds,
  resolveSteamWorkshopContentDir,
  syncWorkshopModsToSubdir,
} from '../runtimes/steamcmd-workshop-helper.js';

const tempDirs: string[] = [];

afterEach(() => {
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

describe('Native SteamCMD Workshop helper (Issue #20)', () => {
  it('parses numeric IDs and Steam Workshop URLs, deduplicates, and flags invalid tokens', () => {
    const res = parseSteamWorkshopModIds(
      '2824688072, https://steamcommunity.com/sharedfiles/filedetails/?id=2824688072\n2563309347; ../evil; abc123; 12'
    );
    expect(res.validIds).toEqual(['2824688072', '2563309347']);
    expect(res.invalidTokens).toEqual(['../evil', 'abc123', '12']);

    expect(parseSteamWorkshopModIds('')).toEqual({ validIds: [], invalidTokens: [] });
    expect(parseSteamWorkshopModIds(undefined)).toEqual({ validIds: [], invalidTokens: [] });
  });

  it('builds SteamCMD +workshop_download_item arguments and rejects unsafe IDs', () => {
    const dir = makeTempDir('sf-ws-args-');
    expect(buildSteamCmdWorkshopDownloadArgs(1281930, [], dir)).toEqual([]);

    const args = buildSteamCmdWorkshopDownloadArgs(1281930, ['2824688072', '2563309347'], dir);
    expect(args).toEqual([
      '+force_install_dir',
      path.resolve(dir),
      '+login',
      'anonymous',
      '+workshop_download_item',
      '1281930',
      '2824688072',
      '+workshop_download_item',
      '1281930',
      '2563309347',
      '+quit',
    ]);

    expect(() => buildSteamCmdWorkshopDownloadArgs(1281930, ['2824688072; rm -rf /'], dir)).toThrow(
      /Invalid Steam Workshop mod ID/i
    );
    expect(() => buildSteamCmdWorkshopDownloadArgs(0, ['2824688072'], dir)).toThrow(/Invalid Steam Workshop AppID/i);
  });

  it('skips spawning when empty, syncs .tmod/.zip files into targetSubdir, and rejects traversal', async () => {
    const dir = makeTempDir('sf-ws-sync-');
    let called = false;
    const emptyRes = await downloadSteamWorkshopMods({
      steamcmdBin: '/fake/steamcmd',
      workshopAppId: 1281930,
      rawModIds: '   ',
      installDir: dir,
      runCommand: async () => {
        called = true;
        return { code: 0, output: '' };
      },
    });
    expect(called).toBe(false);
    expect(emptyRes.downloadedIds).toEqual([]);

    const logs: string[] = [];
    const dlRes = await downloadSteamWorkshopMods({
      steamcmdBin: '/fake/steamcmd',
      workshopAppId: 1281930,
      rawModIds: '2824688072, bad-token',
      installDir: dir,
      targetSubdir: 'Mods',
      onLog: (l) => logs.push(l),
      runCommand: async (_bin, args) => {
        expect(args).toContain('+workshop_download_item');
        expect(args).toContain('2824688072');
        const wsDir = path.join(resolveSteamWorkshopContentDir(dir, 1281930), '2824688072');
        fs.mkdirSync(wsDir, { recursive: true });
        fs.writeFileSync(path.join(wsDir, 'CalamityMod.tmod'), 'tmod-bytes');
        return { code: 0, output: 'Success. Downloaded item 2824688072' };
      },
    });

    expect(dlRes.downloadedIds).toEqual(['2824688072']);
    expect(dlRes.invalidTokens).toEqual(['bad-token']);
    expect(fs.existsSync(path.join(dir, 'Mods', 'CalamityMod.tmod'))).toBe(true);
    expect(logs.some((l) => l.includes('Ignored invalid Workshop ID'))).toBe(true);

    expect(() => syncWorkshopModsToSubdir(dir, 1281930, ['2824688072'], '../outside')).toThrow(
      /Invalid workshop target subdirectory/i
    );

    await expect(
      downloadSteamWorkshopMods({
        steamcmdBin: '/fake/steamcmd',
        workshopAppId: 1281930,
        rawModIds: '2824688072',
        installDir: dir,
        runCommand: async () => ({ code: 8, output: 'ERROR! Download item failed' }),
      })
    ).rejects.toThrow(/SteamCMD Workshop download failed/i);
  });
});
