import type { CurseForgeModpackSummary } from '@serverforge/shared';
import { parseCurseForgeUrl } from '../services/curseforge-service.js';

export type ModpackResolveResult =
  | {
      kind: 'resolved';
      displayName: string;
      slug?: string;
      configPatch: Record<string, string>;
    }
  | {
      kind: 'disambiguate';
      originalQuery: string;
      expandedQuery: string;
      fuzzyMatched: boolean;
      candidates: CurseForgeModpackSummary[];
    }
  | {
      kind: 'not_found';
      originalQuery: string;
      expandedQuery: string;
      message: string;
    };

export type ModpackSearchFn = (query: string, pageSize?: number) => Promise<CurseForgeModpackSummary[]>;

const SHORTHAND_ALIASES: Array<[RegExp, string]> = [
  [/^atm\s*11$/i, 'All the Mods 11'],
  [/^atm\s*10\s*tts$/i, 'All the Mods 10 To the Sky'],
  [/^atm\s*10$/i, 'All the Mods 10'],
  [/^atm\s*9\s*tts$/i, 'All the Mods 9 To the Sky'],
  [/^atm\s*9\s*nf$/i, 'All the Mods 9 No Frills'],
  [/^atm\s*9$/i, 'All the Mods 9'],
  [/^atm\s*8$/i, 'All the Mods 8'],
  [/^atm\s*tts$/i, 'All the Mods To the Sky'],
  [/^atm$/i, 'All the Mods'],
  [/^bmc\s*4$/i, 'Better MC 4'],
  [/^bmc\s*3$/i, 'Better MC 3'],
  [/^bmc$/i, 'Better MC'],
  [/^rl\s*craft$/i, 'RLCraft'],
  [/^sf\s*5$/i, 'SkyFactory 5'],
  [/^sf\s*4$/i, 'SkyFactory 4'],
  [/^sf\s*3$/i, 'SkyFactory 3'],
  [/^gtnh$/i, 'GT New Horizons'],
  [/^sevtech$/i, 'SevTech Ages'],
  [/^e2e$/i, 'Enigmatica 2 Expert'],
  [/^e6e$/i, 'Enigmatica 6 Expert'],
  [/^e9e$/i, 'Enigmatica 9 Expert'],
  [/^sb\s*3$/i, 'StoneBlock 3'],
  [/^sb\s*2$/i, 'StoneBlock 2'],
  [/^vh$/i, 'Vault Hunters'],
  [/^mce$/i, 'MC Eternal'],
  [/^cab$/i, 'Create Above and Beyond'],
];

/**
 * Expands popular Minecraft modpack shorthand aliases (e.g. `ATM10` -> `All the Mods 10`,
 * `BMC4` -> `Better MC 4`, `RL Craft` -> `RLCraft`).
 */
export function expandModpackAlias(rawQuery: string): { expanded: string; wasAlias: boolean } {
  const normalized = rawQuery.trim().replace(/\s+/g, ' ');
  for (const [pattern, replacement] of SHORTHAND_ALIASES) {
    if (pattern.test(normalized)) {
      return { expanded: replacement, wasAlias: true };
    }
  }
  return { expanded: normalized, wasAlias: false };
}

export function levenshteinDistance(a: string, b: string): number {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  if (s === t) return 0;
  if (s.length === 0) return t.length;
  if (t.length === 0) return s.length;

  const prev = new Array<number>(t.length + 1);
  const curr = new Array<number>(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;

  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= t.length; j++) prev[j] = curr[j];
  }
  return prev[t.length];
}

function normalizeForCompare(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Scores a CurseForge modpack candidate against the user's normalized query using
 * exact/prefix match, token overlap, Levenshtein distance, and popularity tiebreaker.
 */
export function scoreModpackCandidate(query: string, candidate: CurseForgeModpackSummary): number {
  const qNorm = normalizeForCompare(query);
  const nameNorm = normalizeForCompare(candidate.name);
  const slugNorm = normalizeForCompare(candidate.slug);

  if (!qNorm) return Math.log10(Math.max(10, candidate.downloadCount));

  let score = 0;
  if (candidate.slug.toLowerCase() === query.trim().toLowerCase() || slugNorm === qNorm) {
    score += 100;
  } else if (nameNorm === qNorm) {
    score += 95;
  } else if (nameNorm.startsWith(qNorm) || slugNorm.startsWith(qNorm)) {
    score += 75;
  } else if (nameNorm.includes(qNorm) || slugNorm.includes(qNorm)) {
    score += 55;
  }

  const qTokens = qNorm.split(' ').filter(Boolean);
  const nameTokens = nameNorm.split(' ').filter(Boolean);
  let matchedTokens = 0;
  for (const qt of qTokens) {
    if (nameTokens.some((nt) => nt === qt || nt.startsWith(qt))) {
      matchedTokens += 1;
    } else if (qt.length >= 4 && nameTokens.some((nt) => levenshteinDistance(qt, nt) <= Math.ceil(qt.length * 0.3))) {
      matchedTokens += 0.75;
    }
  }
  if (qTokens.length > 0) {
    score += (matchedTokens / qTokens.length) * 40;
  }

  // Whole-string Levenshtein similarity bonus for single-word typos (e.g. "prominance" -> "prominence")
  const dist = Math.min(
    levenshteinDistance(qNorm, nameNorm.slice(0, Math.max(qNorm.length + 3, nameNorm.length))),
    levenshteinDistance(qNorm, slugNorm.slice(0, Math.max(qNorm.length + 3, slugNorm.length)))
  );
  const maxLen = Math.max(qNorm.length, 1);
  const sim = Math.max(0, 1 - dist / maxLen);
  score += sim * 25;

  // Mild popularity tiebreaker (0..10)
  score += Math.min(10, Math.log10(Math.max(1, candidate.downloadCount)));
  return score;
}

function buildTypoFallbackQueries(expandedQuery: string): string[] {
  const words = normalizeForCompare(expandedQuery)
    .split(' ')
    .filter((w) => w.length >= 4);
  const fallbacks: string[] = [];

  for (const w of words) {
    // Prefix stem (e.g., "prominance" -> "promin", "allthemods" -> "allthe")
    const prefixLen = Math.max(4, Math.min(6, Math.floor(w.length * 0.65)));
    const stem = w.slice(0, prefixLen);
    if (stem !== w && !fallbacks.includes(stem)) {
      fallbacks.push(stem);
    }
    // Common vowel typo swaps (a<->e, i<->e)
    const swapped = w.replace(/ance$/i, 'ence').replace(/ence$/i, 'ance');
    if (swapped !== w && !fallbacks.includes(swapped)) {
      fallbacks.push(swapped);
    }
  }

  if (words.length >= 2) {
    const longest = [...words].sort((a, b) => b.length - a.length)[0];
    if (longest && !fallbacks.includes(longest)) {
      fallbacks.push(longest);
    }
  }

  return fallbacks.slice(0, 3);
}

/**
 * Resolves a Discord user's modpack input (exact slug, CurseForge URL, direct Server Pack .zip URL,
 * shorthand alias, or fuzzy search) without ever silently guessing an ambiguous/fuzzy match (#89).
 */
export async function resolveDiscordModpackInput(
  rawInput: string,
  searchFn?: ModpackSearchFn | null
): Promise<ModpackResolveResult> {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      kind: 'not_found',
      originalQuery: rawInput,
      expandedQuery: '',
      message: 'Please provide a modpack name, CurseForge slug, CurseForge URL, or direct Server Pack `.zip` URL.',
    };
  }

  // 1. Direct Server Pack .zip URL
  if (/^https?:\/\/.+\.zip(?:[?#].*)?$/i.test(trimmed)) {
    return {
      kind: 'resolved',
      displayName: 'Direct Server Pack ZIP',
      configPatch: {
        SERVER_PACK_ZIP: trimmed,
      },
    };
  }

  // 2. Direct CurseForge Modpack URL
  const parsedUrl = parseCurseForgeUrl(trimmed);
  if (parsedUrl.slug) {
    const configPatch: Record<string, string> = {
      CF_SLUG: parsedUrl.slug,
      CF_PAGE_URL: trimmed,
    };
    if (parsedUrl.fileId) {
      configPatch.CF_FILE_ID = parsedUrl.fileId;
    }
    // Enrich with recommended JAVA_IMAGE_TAG if API search is available (best-effort)
    if (searchFn) {
      try {
        const matches = await searchFn(parsedUrl.slug, 5);
        const exact = matches.find((m) => m.slug.toLowerCase() === parsedUrl.slug);
        if (exact) {
          configPatch.JAVA_IMAGE_TAG = exact.recommendedJavaTag;
          return {
            kind: 'resolved',
            displayName: exact.name,
            slug: exact.slug,
            configPatch,
          };
        }
      } catch {
        // Non-fatal: URL slug alone is valid
      }
    }
    return {
      kind: 'resolved',
      displayName: parsedUrl.slug,
      slug: parsedUrl.slug,
      configPatch,
    };
  }

  const { expanded, wasAlias } = expandModpackAlias(trimmed);
  const looksLikeExactSlug = /^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(trimmed);

  // 3. No CurseForge API search available: accept explicit slugs cleanly, warn otherwise
  if (!searchFn) {
    if (looksLikeExactSlug) {
      return {
        kind: 'resolved',
        displayName: trimmed.toLowerCase(),
        slug: trimmed.toLowerCase(),
        configPatch: { CF_SLUG: trimmed.toLowerCase() },
      };
    }
    return {
      kind: 'not_found',
      originalQuery: trimmed,
      expandedQuery: expanded,
      message:
        'CurseForge API key is not configured for search. Paste an exact CurseForge URL, direct `.zip` Server Pack URL, or exact hyphenated slug (e.g. `all-the-mods-10`).',
    };
  }

  // 4. Primary CurseForge search (using alias-expanded query)
  let fuzzyMatched = wasAlias;
  let candidates = await searchFn(expanded, 12);

  // 5. Typo-tolerant fallback searches if primary query returned nothing
  if (candidates.length === 0) {
    fuzzyMatched = true;
    const seenIds = new Set<number>();
    const combined: CurseForgeModpackSummary[] = [];
    for (const fallback of buildTypoFallbackQueries(expanded)) {
      const partial = await searchFn(fallback, 10);
      for (const item of partial) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          combined.push(item);
        }
      }
      if (combined.length >= 10) break;
    }
    candidates = combined;
  }

  if (candidates.length === 0) {
    return {
      kind: 'not_found',
      originalQuery: trimmed,
      expandedQuery: expanded,
      message: `No CurseForge modpacks matched \`${trimmed}\`. Try a different search term or paste the CurseForge modpack URL.`,
    };
  }

  const ranked = [...candidates]
    .sort((a, b) => scoreModpackCandidate(expanded, b) - scoreModpackCandidate(expanded, a))
    .slice(0, 10);

  // Exact slug provided by the user -> resolve directly without disambiguation prompt
  const exactSlugMatch = ranked.find((c) => c.slug.toLowerCase() === trimmed.toLowerCase());
  if (exactSlugMatch && !wasAlias) {
    return {
      kind: 'resolved',
      displayName: exactSlugMatch.name,
      slug: exactSlugMatch.slug,
      configPatch: {
        CF_SLUG: exactSlugMatch.slug,
        CF_PAGE_URL:
          exactSlugMatch.websiteUrl ?? `https://www.curseforge.com/minecraft/modpacks/${exactSlugMatch.slug}`,
        JAVA_IMAGE_TAG: exactSlugMatch.recommendedJavaTag,
      },
    };
  }

  // Only 1 result and exact normalized name match (non-fuzzy) -> resolve cleanly
  if (ranked.length === 1 && !fuzzyMatched && normalizeForCompare(ranked[0].name) === normalizeForCompare(trimmed)) {
    return {
      kind: 'resolved',
      displayName: ranked[0].name,
      slug: ranked[0].slug,
      configPatch: {
        CF_SLUG: ranked[0].slug,
        CF_PAGE_URL: ranked[0].websiteUrl ?? `https://www.curseforge.com/minecraft/modpacks/${ranked[0].slug}`,
        JAVA_IMAGE_TAG: ranked[0].recommendedJavaTag,
      },
    };
  }

  // Ambiguous, alias-expanded, or fuzzy/typo-matched -> open ephemeral Pick Exact Modpack dropdown!
  return {
    kind: 'disambiguate',
    originalQuery: trimmed,
    expandedQuery: expanded,
    fuzzyMatched,
    candidates: ranked,
  };
}

export function formatDownloadCountCompact(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}K`;
  return String(count);
}
