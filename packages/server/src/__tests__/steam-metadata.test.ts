import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GameTemplateSchema, type GameTemplate } from '@serverforge/shared';
import { SteamMetadataService } from '../services/steam-metadata-service.js';

function makeTemplate(overrides: Partial<GameTemplate> = {}): GameTemplate {
  return GameTemplateSchema.parse({
    id: 'rust',
    name: 'Rust',
    shortName: 'Rust',
    category: 'survival',
    description: 'Rust dedicated server',
    steamStoreAppId: 252490,
    resources: { minRamGb: 8, recommendedRamGb: 16, minDiskGb: 15 },
    ports: [{ key: 'game', label: 'Game', defaultPort: 28015, protocol: 'udp', primary: true }],
    runtimes: {
      preferred: 'native',
      native: { installer: 'steamcmd', steamAppId: 258550, executableWindows: 'RustDedicated.exe' },
    },
    maintenance: { broadcastCommand: 'say {message}', playerCount: 'unsupported' },
    ...overrides,
  });
}

describe('SteamMetadataService — Dynamic Steam Store Genres & Artwork Cache (v1.10.2)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-steam-meta-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('fetches live Steam Store genres, filters meta-labels, caches to disk, and respects 24h TTL', async () => {
    const dataDir = makeTempDir();
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;

    const mockFetch = (async (url: string | URL) => {
      fetchCount += 1;
      expect(String(url)).toContain('store.steampowered.com/api/appdetails?appids=252490');
      return new Response(
        JSON.stringify({
          '252490': {
            success: true,
            data: {
              header_image:
                'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/252490/header.jpg?t=123',
              genres: [
                { id: '1', description: 'Action' },
                { id: '25', description: 'Adventure' },
                { id: '70', description: 'Early Access' },
                { id: '37', description: 'Free To Play' },
                { id: '3', description: 'RPG' },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const service = new SteamMetadataService({
      dataDir,
      ttlMs: 24 * 60 * 60 * 1000,
      fetchImpl: mockFetch,
      now: () => nowMs,
    });

    const tpl = makeTemplate();
    await service.refreshTemplates([tpl]);
    expect(fetchCount).toBe(1);

    const enriched = service.enrichTemplate(tpl);
    expect(enriched.genres).toEqual(['Action', 'Adventure', 'RPG']);
    expect(enriched.boxArtUrl).toBe(
      'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/252490/header.jpg'
    );

    // Re-instantiating from disk within TTL reuses cached metadata without fetching again
    const reloaded = new SteamMetadataService({
      dataDir,
      ttlMs: 24 * 60 * 60 * 1000,
      fetchImpl: mockFetch,
      now: () => nowMs + 60_000,
    });
    await reloaded.refreshTemplates([tpl]);
    expect(fetchCount).toBe(1);
    expect(reloaded.enrichTemplate(tpl).genres).toEqual(['Action', 'Adventure', 'RPG']);

    // Advancing clock past 24h TTL triggers a fresh fetch
    nowMs += 25 * 60 * 60 * 1000;
    await reloaded.refreshTemplates([tpl]);
    expect(fetchCount).toBe(2);
  });

  it('falls back cleanly to YAML genres or formatted category when offline or non-Steam', async () => {
    const dataDir = makeTempDir();
    const failingFetch = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;

    const service = new SteamMetadataService({ dataDir, fetchImpl: failingFetch });

    const rust = makeTemplate({ id: 'rust', category: 'survival', steamStoreAppId: 252490 });
    await service.refreshTemplates([rust]);
    expect(service.enrichTemplate(rust).genres).toEqual(['Survival']);

    const mc = makeTemplate({
      id: 'minecraft',
      category: 'sandbox',
      steamStoreAppId: undefined,
      genres: ['Sandbox', 'Adventure', 'Survival'],
    });
    expect(service.enrichTemplate(mc).genres).toEqual(['Sandbox', 'Adventure', 'Survival']);
  });
});
