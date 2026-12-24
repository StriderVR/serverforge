import { describe, expect, it } from 'vitest';
import {
  buildGenreOptions,
  filterAndSortDeployTiles,
  filterCatalogTemplates,
  formatTileRuntimeLabel,
} from './catalog-filters.js';
import { groupCatalogTemplates, type GameTemplate } from './schemas/game-template.js';

function makeTemplate(overrides: Partial<GameTemplate> & Pick<GameTemplate, 'id' | 'name'>): GameTemplate {
  return {
    shortName: overrides.name.slice(0, 16),
    category: 'survival',
    description: `${overrides.name} dedicated server`,
    resources: { minRamGb: 4, recommendedRamGb: 8, minDiskGb: 10 },
    ports: [
      {
        key: 'game',
        label: 'Game Port',
        defaultPort: 25565,
        protocol: 'tcp',
        internalOnly: false,
        primary: true,
      },
    ],
    runtimes: {
      preferred: 'docker',
      docker: {
        image: 'example/server:latest',
        volumes: [],
        envTemplate: {},
      },
    },
    query: { protocol: 'none' },
    lifecycle: {
      bootGraceSeconds: 120,
      gracefulStopTimeoutSeconds: 30,
      saveMethod: 'none',
    },
    maintenance: {
      broadcastCommand: 'unsupported',
      playerCount: 'unsupported',
    },
    configFields: [],
    isCustom: false,
    ...overrides,
  };
}

describe('catalog-filters', () => {
  const sampleCatalog: GameTemplate[] = [
    makeTemplate({
      id: 'minecraft',
      name: 'Minecraft (Java)',
      group: 'minecraft',
      groupName: 'Minecraft',
      variantLabel: 'Vanilla / Paper',
      variantOrder: 1,
      category: 'sandbox',
      genres: ['Sandbox', 'Adventure', 'Survival'],
      resources: { minRamGb: 4, recommendedRamGb: 8, minDiskGb: 8 },
      runtimes: {
        preferred: 'docker',
        docker: { image: 'itzg/minecraft-server', volumes: [], envTemplate: {} },
        native: {
          installer: 'java',
          executableWindows: 'java.exe',
          argsTemplate: '',
          envTemplate: {},
          saveSubdir: 'world',
        },
      },
    }),
    makeTemplate({
      id: 'minecraft-modrinth',
      name: 'Minecraft (Modrinth)',
      group: 'minecraft',
      groupName: 'Minecraft',
      variantLabel: 'Modrinth Modpack',
      variantOrder: 2,
      category: 'sandbox',
      genres: ['Sandbox', 'Adventure', 'Survival'],
      resources: { minRamGb: 6, recommendedRamGb: 8, minDiskGb: 10 },
    }),
    makeTemplate({
      id: 'enshrouded',
      name: 'Enshrouded',
      category: 'survival',
      genres: ['Survival', 'RPG'],
      resources: { minRamGb: 6, recommendedRamGb: 12, minDiskGb: 30 },
      runtimes: {
        preferred: 'native',
        native: {
          installer: 'steamcmd',
          steamAppId: 2278520,
          executableWindows: 'enshrouded_server.exe',
          argsTemplate: '',
          envTemplate: {},
          saveSubdir: 'savegame',
        },
      },
    }),
    makeTemplate({
      id: 'terraria',
      name: 'Terraria',
      category: 'sandbox',
      genres: ['Sandbox', 'Co-op'],
      resources: { minRamGb: 1, recommendedRamGb: 2, minDiskGb: 2 },
    }),
    makeTemplate({
      id: 'custom-factory',
      name: 'Custom Factory Mod',
      category: 'factory',
      genres: ['Simulation'],
      resources: { minRamGb: 2, recommendedRamGb: 4, minDiskGb: 5 },
      isCustom: true,
    }),
  ];

  const tiles = groupCatalogTemplates(sampleCatalog);

  it('aggregates genre counts sorted by popularity then alphabetically with trailing Custom option', () => {
    const options = buildGenreOptions(tiles);
    expect(options[0]).toEqual({ id: 'Sandbox', label: 'Sandbox', count: 2 });
    expect(options[1]).toEqual({ id: 'Survival', label: 'Survival', count: 2 });
    expect(options[options.length - 1]).toEqual({ id: '__custom__', label: 'Custom', count: 1 });
  });

  it('formats runtime labels accurately across docker-only, native-only, and dual-runtime tiles', () => {
    const mc = tiles.find((t) => t.key === 'minecraft')!;
    const enshrouded = tiles.find((t) => t.key === 'enshrouded')!;
    const terraria = tiles.find((t) => t.key === 'terraria')!;

    expect(formatTileRuntimeLabel(mc)).toBe('Docker · Native');
    expect(formatTileRuntimeLabel(enshrouded)).toBe('Native');
    expect(formatTileRuntimeLabel(terraria)).toBe('Docker');
  });

  it('filters deploy tiles by search (including variant labels), genre, custom bucket, and runtime', () => {
    const modrinthMatch = filterAndSortDeployTiles(tiles, {
      search: 'modrinth',
      genre: 'all',
      runtime: 'all',
      sort: 'az',
      pinnedKeys: new Set(),
    });
    expect(modrinthMatch.map((t) => t.key)).toEqual(['minecraft']);

    const nativeOnly = filterAndSortDeployTiles(tiles, {
      search: '',
      genre: 'all',
      runtime: 'native',
      sort: 'az',
      pinnedKeys: new Set(),
    });
    expect(nativeOnly.map((t) => t.key)).toEqual(['enshrouded', 'minecraft']);

    const customOnly = filterAndSortDeployTiles(tiles, {
      search: '',
      genre: '__custom__',
      runtime: 'docker',
      sort: 'az',
      pinnedKeys: new Set(),
    });
    expect(customOnly.map((t) => t.key)).toEqual(['custom-factory']);
  });

  it('sorts deploy tiles by pinned-first, A-Z, and lowest RAM', () => {
    const pinnedFirst = filterAndSortDeployTiles(tiles, {
      search: '',
      genre: 'all',
      runtime: 'all',
      sort: 'pinned',
      pinnedKeys: new Set(['terraria', 'enshrouded']),
    });
    expect(pinnedFirst.map((t) => t.key)).toEqual(['enshrouded', 'terraria', 'custom-factory', 'minecraft']);

    const byRam = filterAndSortDeployTiles(tiles, {
      search: '',
      genre: 'all',
      runtime: 'all',
      sort: 'ram',
      pinnedKeys: new Set(['minecraft']),
    });
    expect(byRam.map((t) => t.key)).toEqual(['terraria', 'custom-factory', 'minecraft', 'enshrouded']);
  });

  it('filters flat templates list on Templates page by search, genre, and runtime', () => {
    const nativeRpg = filterCatalogTemplates(sampleCatalog, {
      search: 'ensh',
      genre: 'RPG',
      runtime: 'native',
    });
    expect(nativeRpg.map((t) => t.id)).toEqual(['enshrouded']);

    const customTemplates = filterCatalogTemplates(sampleCatalog, {
      search: '',
      genre: '__custom__',
      runtime: 'all',
    });
    expect(customTemplates.map((t) => t.id)).toEqual(['custom-factory']);
  });
});
