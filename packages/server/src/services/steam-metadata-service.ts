import fs from 'node:fs';
import path from 'node:path';
import { resolveTemplateGenres, type GameTemplate } from '@serverforge/shared';

export interface SteamAppMetadata {
  appId: number;
  genres: string[];
  headerImage?: string;
  fetchedAt: number;
}

export interface SteamMetadataServiceOptions {
  dataDir: string;
  ttlMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const IGNORED_STEAM_GENRES = new Set([
  'early access',
  'free to play',
  'free-to-play',
  'utilities',
  'software training',
  'animation & modeling',
  'design & illustration',
  'video production',
  'web publishing',
  'accounting',
]);

interface DiskCacheFile {
  version: 1;
  entries: Record<string, SteamAppMetadata>;
}

/**
 * Fetches and caches live Steam Store metadata (`genres` & `header_image`) from
 * Valve's public `appdetails` endpoint with a 24-hour disk cache.
 *
 * - Never blocks server boot or `/api/catalog` responses.
 * - Automatically refreshes stale entries in the background so genre/artwork
 *   updates on Steam propagate without code changes.
 * - Falls back cleanly to YAML `genres` / `category` when offline or for
 *   non-Steam titles (e.g., Minecraft).
 */
export class SteamMetadataService {
  private readonly cachePath: string;
  private readonly ttlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly cache = new Map<number, SteamAppMetadata>();
  private readonly inflight = new Map<number, Promise<SteamAppMetadata | null>>();

  constructor(options: SteamMetadataServiceOptions) {
    this.cachePath = path.join(options.dataDir, 'steam-metadata-cache.json');
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.loadCacheFromDisk();
  }

  private loadCacheFromDisk(): void {
    try {
      if (!fs.existsSync(this.cachePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.cachePath, 'utf8')) as Partial<DiskCacheFile>;
      if (!raw || typeof raw !== 'object' || !raw.entries || typeof raw.entries !== 'object') return;
      for (const entry of Object.values(raw.entries)) {
        if (
          entry &&
          typeof entry.appId === 'number' &&
          Number.isInteger(entry.appId) &&
          entry.appId > 0 &&
          Array.isArray(entry.genres) &&
          typeof entry.fetchedAt === 'number'
        ) {
          this.cache.set(entry.appId, {
            appId: entry.appId,
            genres: entry.genres.filter((g): g is string => typeof g === 'string' && g.trim().length > 0),
            ...(typeof entry.headerImage === 'string' && entry.headerImage.startsWith('https://')
              ? { headerImage: entry.headerImage }
              : {}),
            fetchedAt: entry.fetchedAt,
          });
        }
      }
    } catch {
      // Corrupt or unreadable cache is non-fatal — will refresh cleanly
    }
  }

  private saveCacheToDisk(): void {
    try {
      fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
      const payload: DiskCacheFile = {
        version: 1,
        entries: Object.fromEntries(
          Array.from(this.cache.entries()).map(([appId, entry]) => [String(appId), entry])
        ),
      };
      const tmpPath = `${this.cachePath}.tmp`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, this.cachePath);
    } catch {
      // Non-fatal
    }
  }

  private isFresh(entry: SteamAppMetadata | undefined): boolean {
    if (!entry) return false;
    return this.now() - entry.fetchedAt < this.ttlMs;
  }

  getCached(appId: number): SteamAppMetadata | null {
    return this.cache.get(appId) ?? null;
  }

  /**
   * Fetches live genres & header image for a single Steam Store AppID.
   * Reuses fresh cached data unless `force` is true.
   */
  async fetchAppMetadata(appId: number, force = false): Promise<SteamAppMetadata | null> {
    if (!Number.isInteger(appId) || appId <= 0) return null;
    const existing = this.cache.get(appId);
    if (!force && this.isFresh(existing)) {
      return existing!;
    }

    const pending = this.inflight.get(appId);
    if (pending) return pending;

    const promise = (async (): Promise<SteamAppMetadata | null> => {
      try {
        const url = `https://store.steampowered.com/api/appdetails?appids=${appId}&l=english`;
        const res = await this.fetchImpl(url, {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'ServerForge (+https://github.com/StriderVR/serverforge)',
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) {
          return existing ?? null;
        }
        const json = (await res.json()) as Record<
          string,
          {
            success?: boolean;
            data?: {
              genres?: Array<{ id?: string; description?: string }>;
              header_image?: string;
            };
          }
        >;
        const record = json?.[String(appId)];
        if (!record?.success || !record.data) {
          return existing ?? null;
        }

        const rawGenres = Array.isArray(record.data.genres) ? record.data.genres : [];
        const genres = Array.from(
          new Set(
            rawGenres
              .map((g) => (typeof g?.description === 'string' ? g.description.trim() : ''))
              .filter((desc) => desc.length > 0 && !IGNORED_STEAM_GENRES.has(desc.toLowerCase()))
          )
        );
        const headerImage =
          typeof record.data.header_image === 'string' && record.data.header_image.startsWith('https://')
            ? record.data.header_image.split('?')[0]
            : undefined;

        const next: SteamAppMetadata = {
          appId,
          genres,
          ...(headerImage ? { headerImage } : {}),
          fetchedAt: this.now(),
        };
        this.cache.set(appId, next);
        this.saveCacheToDisk();
        return next;
      } catch {
        return existing ?? null;
      } finally {
        this.inflight.delete(appId);
      }
    })();

    this.inflight.set(appId, promise);
    return promise;
  }

  /**
   * Refreshes all stale/missing Steam Store AppIDs for the provided templates
   * sequentially (gentle on Steam's public Store API rate limit).
   */
  async refreshTemplates(templates: GameTemplate[], force = false): Promise<void> {
    const appIds = Array.from(
      new Set(
        templates
          .map((t) => t.steamStoreAppId)
          .filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0)
      )
    );

    for (const appId of appIds) {
      if (!force && this.isFresh(this.cache.get(appId))) continue;
      await this.fetchAppMetadata(appId, force);
    }
  }

  /**
   * Triggers a non-blocking background refresh for any stale/missing Steam AppIDs.
   */
  refreshTemplatesInBackground(templates: GameTemplate[]): void {
    void this.refreshTemplates(templates, false).catch(() => {
      // Background metadata refresh is best-effort
    });
  }

  /**
   * Returns a shallow copy of `template` enriched with cached live Steam genres
   * and live `headerImage` (when available), always populating `genres`.
   */
  enrichTemplate(template: GameTemplate): GameTemplate {
    const cached = template.steamStoreAppId ? this.cache.get(template.steamStoreAppId) : undefined;
    const liveGenres = cached && cached.genres.length > 0 ? cached.genres : undefined;
    const effectiveGenres = liveGenres ?? resolveTemplateGenres(template);
    const liveBoxArt = cached?.headerImage || template.boxArtUrl;

    return {
      ...template,
      genres: effectiveGenres,
      ...(liveBoxArt ? { boxArtUrl: liveBoxArt } : {}),
    };
  }
}
