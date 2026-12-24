import { resolveTemplateGenres, type CatalogDeployTile, type GameTemplate } from './schemas/game-template.js';

export type RuntimeFilter = 'all' | 'docker' | 'native';
export type CatalogSortMode = 'pinned' | 'az' | 'ram';

export interface GenreOption {
  id: string;
  label: string;
  count: number;
}

export interface DeployTileFilterOptions {
  search: string;
  genre: string;
  runtime: RuntimeFilter;
  sort: CatalogSortMode;
  pinnedKeys: ReadonlySet<string>;
}

export interface TemplateFilterOptions {
  search: string;
  genre: string;
  runtime: RuntimeFilter;
}

export function tileHasDocker(tile: CatalogDeployTile): boolean {
  return tile.variants.some((v) => Boolean(v.runtimes.docker));
}

export function tileHasNative(tile: CatalogDeployTile): boolean {
  return tile.hasNative || tile.variants.some((v) => Boolean(v.runtimes.native));
}

export function formatTileRuntimeLabel(tile: CatalogDeployTile): string {
  const docker = tileHasDocker(tile);
  const native = tileHasNative(tile);
  if (docker && native) return 'Docker · Native';
  if (docker) return 'Docker';
  return 'Native';
}

export function tileMatchesRuntime(tile: CatalogDeployTile, runtime: RuntimeFilter): boolean {
  if (runtime === 'all') return true;
  if (runtime === 'docker') return tileHasDocker(tile);
  return tileHasNative(tile);
}

export function templateMatchesRuntime(template: GameTemplate, runtime: RuntimeFilter): boolean {
  if (runtime === 'all') return true;
  if (runtime === 'docker') return Boolean(template.runtimes.docker);
  return Boolean(template.runtimes.native);
}

/**
 * Aggregates unique genre counts for dropdown filters, sorted by popularity
 * descending then alphabetically, with an optional trailing `Custom` entry.
 */
export function buildGenreOptions(
  items: ReadonlyArray<{ genres: readonly string[]; isCustom?: boolean }>
): GenreOption[] {
  const counts = new Map<string, number>();
  let customCount = 0;

  for (const item of items) {
    if (item.isCustom) customCount += 1;
    const seen = new Set<string>();
    for (const raw of item.genres) {
      const label = raw.trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }

  const sorted = Array.from(counts.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .map(([label, count]) => ({ id: label, label, count }));

  if (customCount > 0) {
    sorted.push({ id: '__custom__', label: 'Custom', count: customCount });
  }

  return sorted;
}

export function filterAndSortDeployTiles(
  tiles: readonly CatalogDeployTile[],
  opts: DeployTileFilterOptions
): CatalogDeployTile[] {
  const q = opts.search.trim().toLowerCase();

  const filtered = tiles.filter((tile) => {
    if (opts.genre === '__custom__') {
      if (!tile.isCustom) return false;
    } else if (opts.genre !== 'all') {
      if (!tile.genres.includes(opts.genre)) return false;
    }

    if (!tileMatchesRuntime(tile, opts.runtime)) return false;

    if (!q) return true;
    const hay = [
      tile.name,
      tile.description,
      ...tile.genres,
      tile.isCustom ? 'custom' : '',
      ...tile.variants.map((v) => `${v.name} ${v.variantLabel ?? ''}`),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });

  return [...filtered].sort((a, b) => {
    if (opts.sort === 'ram') {
      const ramDiff = a.minRamGb - b.minRamGb;
      return ramDiff !== 0 ? ramDiff : a.name.localeCompare(b.name);
    }
    if (opts.sort === 'pinned') {
      const pinA = opts.pinnedKeys.has(a.key) ? 0 : 1;
      const pinB = opts.pinnedKeys.has(b.key) ? 0 : 1;
      if (pinA !== pinB) return pinA - pinB;
    }
    return a.name.localeCompare(b.name);
  });
}

export function filterCatalogTemplates(catalog: readonly GameTemplate[], opts: TemplateFilterOptions): GameTemplate[] {
  const q = opts.search.trim().toLowerCase();

  return catalog.filter((tpl) => {
    const genres = resolveTemplateGenres(tpl);
    if (opts.genre === '__custom__') {
      if (!tpl.isCustom) return false;
    } else if (opts.genre !== 'all') {
      if (!genres.includes(opts.genre)) return false;
    }

    if (!templateMatchesRuntime(tpl, opts.runtime)) return false;

    if (!q) return true;
    const hay =
      `${tpl.name} ${tpl.id} ${tpl.description} ${genres.join(' ')} ${tpl.isCustom ? 'custom' : ''}`.toLowerCase();
    return hay.includes(q);
  });
}
