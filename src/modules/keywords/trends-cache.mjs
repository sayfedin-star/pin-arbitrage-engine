/**
 * src/modules/keywords/trends-cache.mjs
 *
 * Layer-3 Persistent PostgreSQL Caches (`<= 418 LOC`):
 * - Short/medium-TTL trends cache backed by `public.trends_cache` (forbids `'interest_taxonomy'`).
 * - Interest taxonomy dictionary backed by `public.pinterest_interest_taxonomy`
 *   (`PK (country, slug)`, lossless JSONB diet, 45d unmapped TTL, HOT-safe 100y mapped retention).
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { classifyInterestHierarchy, normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { stripPgNulAndLoneSurrogates, clampPgVarchar, clampPgBigInt } from '../../domain/pg-payload-guards.mjs';
import {
  packCompactBreadcrumbs,
  unpackCompactBreadcrumbs,
  packCompactRelatedInterests,
  unpackCompactRelatedInterests,
  packCompactIdeasPivots,
  unpackCompactIdeasPivots
} from '../../domain/taxonomy-diet.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { getSqlInstanceTag } from '../../lib/sql-guards.mjs';
import { registerWorkspaceCache, invalidateWorkspaceCaches, leanTaxonomyDictCache } from '../../lib/cache-registry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { normalizeCountryCode as normalizeCountry } from './expansion-mappers.mjs';

export const INTEREST_TAXONOMY_CACHE_KIND = 'interest_taxonomy';
const DAY_MS = 86_400_000;
const NUMERIC_ID_RE = /^[1-9]\d{0,29}$/;
const IDEAS_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i;
const trendsDbMemoryCache = registerWorkspaceCache(
  'trendsDbMemoryCache',
  new TtlSingleflightCache({ maxEntries: 400, maxBytes: 8 * 1024 * 1024, defaultTtlMs: 5 * 60 * 1000 }),
  { scope: 'trends', workspaceScoped: false }
);

const getTrendsSqlKey = (sql, kind, cc, fk) => `${getSqlInstanceTag(sql)}:${kind}:${cc}:${fk}`;
const getLeanTaxDictKey = (sql, cc, slug) => `${getSqlInstanceTag(sql)}:${cc}:${slug}`;
export const isPgProgrammingError = isFatalPgSqlError;
const normalizeKind = (cacheKind) => clampPgVarchar(cacheKind || 'top_trends', 32, { trim: true }).toLowerCase() || 'top_trends';
const normalizeFilterKey = (filterKey) => clampPgVarchar(filterKey || '', 255, { trim: true });

function assertNotInterestTaxonomyKind(kind, callerName) {
  if (kind === INTEREST_TAXONOMY_CACHE_KIND) {
    throw new RangeError(`${callerName} rejects cacheKind 'interest_taxonomy'; use pinterest_interest_taxonomy helpers.`);
  }
}

function packInterestTaxonomyRow(slug, payload) {
  const p = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : { mapped: false };
  const rawId = toSafePrimitiveString(p.interest_id ?? p.id ?? '').trim().replace(/^0+(?=\d)/, '');
  const interestId = NUMERIC_ID_RE.test(rawId) ? rawId : null;
  const mapped = Boolean(p.mapped && interestId);
  const rawName = stripPgNulAndLoneSurrogates(p.name != null ? toSafePrimitiveString(p.name) : (p.key != null ? toSafePrimitiveString(p.key) : ''));
  const rawUrlName = stripPgNulAndLoneSurrogates(p.url_name != null ? toSafePrimitiveString(p.url_name) : '').trim();
  const rawCanonical = stripPgNulAndLoneSurrogates(p.canonical_url != null ? toSafePrimitiveString(p.canonical_url) : '').trim();
  const rawVol = p.search_volume !== undefined ? p.search_volume : p.internal_search_count;
  const rawVolNum = (rawVol !== null && rawVol !== undefined && typeof rawVol !== 'boolean' && !(typeof rawVol === 'string' && rawVol.trim() === ''))
    ? Number(rawVol) : NaN;
  const parsedVol = (Number.isFinite(rawVolNum) && rawVolNum >= 0)
    ? clampPgBigInt(Math.round(rawVolNum), { fallback: null, min: 0 }) : null;
  const hasExplicitVolume = Boolean(p.has_explicit_volume === true || (parsedVol !== null && parsedVol > 0));
  return {
    slug,
    mapped,
    interest_id: interestId,
    name: rawName || null,
    url_name: rawUrlName ? (slugifyInterestTerm(rawUrlName) || rawUrlName) : null,
    canonical_url: rawCanonical || null,
    search_volume: (parsedVol === 0 && !hasExplicitVolume) ? null : parsedVol,
    has_explicit_volume: hasExplicitVolume,
    breadcrumbs: packCompactBreadcrumbs(p.seo_breadcrumb_links ?? p.breadcrumbs, p.seo_breadcrumbs),
    related_interests: packCompactRelatedInterests(p.related_interests ?? p.seo_related_objects),
    ideas_pivots: packCompactIdeasPivots(p.ideas_pivots)
  };
}

function parseRowSearchVolume(rawVol) {
  const n = (rawVol !== null && rawVol !== undefined && typeof rawVol !== 'boolean' && !(typeof rawVol === 'string' && rawVol.trim() === '')) ? Number(rawVol) : NaN;
  return (Number.isFinite(n) && n >= 0) ? clampPgBigInt(Math.round(n), { fallback: null, min: 0 }) : null;
}

function hydrateInterestTaxonomyPayload(row) {
  const { seo_breadcrumbs, seo_breadcrumb_links } = unpackCompactBreadcrumbs(row.breadcrumbs, [], { decode: false });
  const interestId = row.interest_id != null ? (String(row.interest_id).trim() || null) : null;
  const name = row.name ?? null;
  return {
    mapped: Boolean(row.mapped), slug: row.slug, interest_id: interestId, id: interestId,
    name, key: name, url_name: row.url_name ?? null, canonical_url: row.canonical_url ?? null,
    search_volume: parseRowSearchVolume(row.search_volume), has_explicit_volume: Boolean(row.has_explicit_volume),
    seo_breadcrumbs, seo_breadcrumb_links,
    related_interests: unpackCompactRelatedInterests(row.related_interests, { decode: false }),
    ideas_pivots: unpackCompactIdeasPivots(row.ideas_pivots, { decode: false })
  };
}

/** Pre-classified lean dict summary (`_leanSummary: true`, ~475 B/row, 0 duplicate keys) computed ONCE on DB load. */
function buildLeanTaxonomySummaryPayload(row) {
  const mapped = Boolean(row.mapped);
  const rawCanonical = sanitizeHttpUrl(toSafePrimitiveString(row.canonical_url || ''), { pinterestBase: true });
  const canonicalUrl = (rawCanonical && IDEAS_URL_RE.test(rawCanonical)) ? rawCanonical : null;
  const interestId = normalizePinterestInterestId(row.interest_id);
  const out = { _leanSummary: true, mapped, interest_id: interestId, canonical_url: canonicalUrl, search_volume: parseRowSearchVolume(row.search_volume), has_explicit_volume: Boolean(row.has_explicit_volume) };
  if (!mapped) return Object.freeze(out);
  const h = classifyInterestHierarchy({ slug: row.slug, interestId, canonicalUrl, mapped: true, links: normalizeTaxonomyBreadcrumbLinks(row.breadcrumbs, []) });
  if (h.is_standalone) out.is_standalone = true;
  if (h.standalone_url) out.standalone_url = h.standalone_url;
  if (h.category_tree) out.category_tree = h.category_tree;
  if (h.parent_branch) out.parent_branch = h.parent_branch;
  return Object.freeze(out);
}

function buildTaxonomyHotUpsertConflictSql(sql) {
  return sql`
    ON CONFLICT (country, slug) DO UPDATE SET
      mapped = EXCLUDED.mapped, interest_id = EXCLUDED.interest_id, name = EXCLUDED.name,
      url_name = EXCLUDED.url_name, canonical_url = EXCLUDED.canonical_url,
      search_volume = EXCLUDED.search_volume, has_explicit_volume = EXCLUDED.has_explicit_volume,
      breadcrumbs = EXCLUDED.breadcrumbs, related_interests = EXCLUDED.related_interests, ideas_pivots = EXCLUDED.ideas_pivots,
      expires_at = CASE
        WHEN EXCLUDED.mapped = TRUE AND pinterest_interest_taxonomy.mapped = TRUE
          AND pinterest_interest_taxonomy.expires_at > NOW() + INTERVAL '50 years'
          THEN pinterest_interest_taxonomy.expires_at
        ELSE EXCLUDED.expires_at
      END,
      updated_at = NOW()
    WHERE pinterest_interest_taxonomy.mapped IS DISTINCT FROM EXCLUDED.mapped
      OR pinterest_interest_taxonomy.interest_id IS DISTINCT FROM EXCLUDED.interest_id
      OR pinterest_interest_taxonomy.name IS DISTINCT FROM EXCLUDED.name
      OR pinterest_interest_taxonomy.url_name IS DISTINCT FROM EXCLUDED.url_name
      OR pinterest_interest_taxonomy.canonical_url IS DISTINCT FROM EXCLUDED.canonical_url
      OR pinterest_interest_taxonomy.search_volume IS DISTINCT FROM EXCLUDED.search_volume
      OR pinterest_interest_taxonomy.has_explicit_volume IS DISTINCT FROM EXCLUDED.has_explicit_volume
      OR pinterest_interest_taxonomy.breadcrumbs IS DISTINCT FROM EXCLUDED.breadcrumbs
      OR pinterest_interest_taxonomy.related_interests IS DISTINCT FROM EXCLUDED.related_interests
      OR pinterest_interest_taxonomy.ideas_pivots IS DISTINCT FROM EXCLUDED.ideas_pivots
      OR pinterest_interest_taxonomy.updated_at IS NULL
      OR pinterest_interest_taxonomy.updated_at <= NOW() - INTERVAL '15 minutes'
      OR (EXCLUDED.mapped = TRUE AND (pinterest_interest_taxonomy.mapped = FALSE OR pinterest_interest_taxonomy.expires_at <= NOW() + INTERVAL '50 years'))
      OR (EXCLUDED.mapped = FALSE AND pinterest_interest_taxonomy.expires_at <= NOW() + INTERVAL '15 days')
  `;
}

export async function getTrendsCacheEntry(sql, { cacheKind, country = 'US', filterKey = '' } = {}) {
  const kind = normalizeKind(cacheKind);
  assertNotInterestTaxonomyKind(kind, 'getTrendsCacheEntry');
  const miss = { hit: false, payload: null, updated_at: null, expires_at: null };
  if (typeof sql !== 'function') return miss;
  const cc = normalizeCountry(country);
  const fk = normalizeFilterKey(filterKey);
  const memKey = getTrendsSqlKey(sql, kind, cc, fk);

  const loadFromDb = async () => {
    try {
      const rows = await sql`
        SELECT payload, updated_at, expires_at FROM trends_cache
        WHERE cache_kind = ${kind} AND country = ${cc} AND filter_key = ${fk} AND expires_at > NOW() LIMIT 1;
      `;
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row || !row.payload || typeof row.payload !== 'object') return miss;
      return { hit: true, payload: row.payload, updated_at: row.updated_at || null, expires_at: row.expires_at || null };
    } catch (err) {
      if (isPgProgrammingError(err)) throw err;
      console.warn(`[trends-cache] read failed (${kind}/${cc}):`, redactSecrets(err?.message || String(err)));
      return miss;
    }
  };

  const entry = await trendsDbMemoryCache.getOrFetch(memKey, loadFromDb, { shouldCache: (val) => Boolean(val && val.hit) });
  if (entry?.hit && entry.expires_at) {
    const expMs = Date.parse(entry.expires_at);
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      trendsDbMemoryCache.delete(memKey);
      return await trendsDbMemoryCache.getOrFetch(memKey, loadFromDb, { forceRefresh: true, shouldCache: (val) => Boolean(val && val.hit) });
    }
  }
  return entry || miss;
}

export async function setTrendsCacheEntry(sql, {
  cacheKind, country = 'US', filterKey = '', payload = {}, ttlSeconds = 21600
} = {}) {
  const kind = normalizeKind(cacheKind);
  assertNotInterestTaxonomyKind(kind, 'setTrendsCacheEntry');
  if (typeof sql !== 'function') return false;
  const cc = normalizeCountry(country);
  const fk = normalizeFilterKey(filterKey);
  const safeTtl = Math.max(60, Math.min(7 * 86400, Math.trunc(Number(ttlSeconds) || 21600)));
  const safePayload = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : { data: payload ?? null };

  try {
    await sql`
      INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (${kind}, ${cc}, ${fk}, ${jsonbParam(sql, safePayload)}, NOW() + make_interval(secs => ${safeTtl}::double precision), NOW())
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = CASE WHEN trends_cache.payload IS DISTINCT FROM EXCLUDED.payload THEN EXCLUDED.payload ELSE trends_cache.payload END,
        expires_at = EXCLUDED.expires_at, updated_at = NOW()
      WHERE trends_cache.payload IS DISTINCT FROM EXCLUDED.payload
        OR trends_cache.expires_at <= NOW() + MAKE_INTERVAL(secs => ${Math.floor(safeTtl * 0.5)}::double precision)
        OR trends_cache.updated_at IS NULL OR trends_cache.updated_at <= NOW() - INTERVAL '15 minutes';
    `;
    trendsDbMemoryCache.delete(getTrendsSqlKey(sql, kind, cc, fk));
    return true;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] write failed (${kind}/${cc}):`, redactSecrets(err?.message || String(err)));
    return false;
  }
}

export async function purgeExpiredTrendsCache(sql) {
  if (typeof sql !== 'function') return 0;
  const deleted = await sql`DELETE FROM trends_cache WHERE expires_at <= NOW() RETURNING cache_kind;`;
  trendsDbMemoryCache.clear();
  return Array.isArray(deleted) ? deleted.length : 0;
}

function deterministicJitterFactor(seed) {
  const str = String(seed || '');
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return 0.90 + ((h % 2001) / 10000);
}

export function invalidateTaxonomyCache(workspaceId = null, { folderId = null, keywordId = null } = {}) {
  return invalidateWorkspaceCaches(workspaceId, {
    folderId, keywordId, scopes: ['taxonomy', 'folders', 'keywords', 'trends']
  });
}

export function isInterestTaxonomyFresh(
  updatedAt,
  refreshDays = 7,
  { nowMs = Date.now(), mapped = true, unmappedRefreshDays = null, jitterSlug = '' } = {}
) {
  if (updatedAt === null || updatedAt === undefined || updatedAt === '') return false;
  const updatedMs = updatedAt instanceof Date ? updatedAt.getTime() : new Date(updatedAt).getTime();
  if (!Number.isFinite(updatedMs)) return false;

  const parsedDays = (refreshDays !== null && refreshDays !== undefined && refreshDays !== '' && typeof refreshDays !== 'boolean')
    ? Number(refreshDays) : 7;
  if (Number.isFinite(parsedDays) && parsedDays === 0) return true;
  let effectiveDays = (Number.isFinite(parsedDays) && parsedDays > 0) ? parsedDays : 7;

  if (mapped === false && unmappedRefreshDays !== null && unmappedRefreshDays !== undefined && unmappedRefreshDays !== '' && typeof unmappedRefreshDays !== 'boolean') {
    const parsedUnmapped = Number(unmappedRefreshDays);
    if (Number.isFinite(parsedUnmapped) && parsedUnmapped > 0) effectiveDays = parsedUnmapped;
  }

  const jitterFactor = jitterSlug ? deterministicJitterFactor(jitterSlug) : 1;
  return (nowMs - updatedMs) < (effectiveDays * DAY_MS * jitterFactor);
}

export async function getInterestTaxonomyCacheEntry(sql, slug, { country = 'US' } = {}) {
  const fk = slugifyInterestTerm(slug).slice(0, 255);
  const miss = { hit: false, slug: fk, payload: null, updated_at: null, expires_at: null };
  if (typeof sql !== 'function' || !fk) return miss;
  const cc = normalizeCountry(country || 'US');
  try {
    const rows = await sql`
      SELECT slug, mapped, interest_id, name, url_name, canonical_url, search_volume, has_explicit_volume,
             breadcrumbs, related_interests, ideas_pivots, updated_at, expires_at
      FROM pinterest_interest_taxonomy WHERE country = ${cc} AND slug = ${fk} LIMIT 1;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || !row.slug) return miss;
    return {
      hit: true, slug: row.slug || fk, payload: hydrateInterestTaxonomyPayload(row),
      updated_at: row.updated_at || null, expires_at: row.expires_at || null
    };
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] taxonomy read failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return miss;
  }
}

async function readInterestTaxonomyBatch(sql, slugs, { country = 'US', lean = false } = {}) {
  const results = new Map();
  if (typeof sql !== 'function' || !Array.isArray(slugs) || slugs.length === 0) return results;
  const cleanSlugs = Array.from(new Set(slugs.map((s) => slugifyInterestTerm(s).slice(0, 255)).filter(Boolean)));
  if (cleanSlugs.length === 0) return results;
  const cc = normalizeCountry(country || 'US');
  let querySlugs = cleanSlugs;
  let dictEpochSnap = null;

  if (lean) {
    querySlugs = [];
    for (const s of cleanSlugs) {
      const cached = leanTaxonomyDictCache.get(getLeanTaxDictKey(sql, cc, s));
      if (cached) results.set(s, cached);
      else querySlugs.push(s);
    }
    if (querySlugs.length === 0) return results;
    dictEpochSnap = leanTaxonomyDictCache.captureEpochSnapshot(getLeanTaxDictKey(sql, cc, querySlugs[0]));
  }

  try {
    const rows = lean
      ? await sql`
          SELECT pit.slug, pit.mapped, pit.interest_id, pit.canonical_url,
                 pit.search_volume, pit.has_explicit_volume, pit.breadcrumbs, pit.updated_at
          FROM pinterest_interest_taxonomy pit
          WHERE pit.country = ${cc} AND pit.slug = ANY(${querySlugs}::text[]);
        `
      : await sql`
          SELECT pit.slug, pit.mapped, pit.interest_id, pit.name, pit.url_name, pit.canonical_url,
                 pit.search_volume, pit.has_explicit_volume, pit.breadcrumbs,
                 pit.related_interests, pit.ideas_pivots, pit.updated_at, pit.expires_at
          FROM pinterest_interest_taxonomy pit
          WHERE pit.country = ${cc} AND pit.slug = ANY(${querySlugs}::text[]);
        `;
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const slugKey = String(row?.slug || '').trim();
      if (!slugKey) continue;
      const entry = lean
        ? Object.freeze({ payload: buildLeanTaxonomySummaryPayload(row), updated_at: row.updated_at || null })
        : { hit: true, slug: slugKey, payload: hydrateInterestTaxonomyPayload(row), updated_at: row.updated_at || null, expires_at: row.expires_at || null };
      results.set(slugKey, entry);
      if (lean) {
        const dk = getLeanTaxDictKey(sql, cc, slugKey);
        if (leanTaxonomyDictCache.isEpochSnapshotValid(dk, dictEpochSnap)) {
          leanTaxonomyDictCache.set(dk, entry, { epochSnapshot: dictEpochSnap });
        }
      }
    }
    return results;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] ${lean ? 'lean ' : ''}taxonomy batch read failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return results;
  }
}

export async function getInterestTaxonomyCacheEntries(sql, slugs = [], { country = 'US' } = {}) {
  return readInterestTaxonomyBatch(sql, slugs, { country, lean: false });
}

export async function getLeanInterestTaxonomyCacheEntries(sql, slugs = [], { country = 'US' } = {}) {
  return readInterestTaxonomyBatch(sql, slugs, { country, lean: true });
}

export async function setInterestTaxonomyCacheEntry(sql, slug, payload = {}, { country = 'US' } = {}) {
  const fk = slugifyInterestTerm(slug).slice(0, 255);
  if (typeof sql !== 'function' || !fk) return false;
  const cc = normalizeCountry(country || 'US');
  const row = packInterestTaxonomyRow(fk, payload);
  try {
    await sql`
      INSERT INTO pinterest_interest_taxonomy (
        country, slug, mapped, interest_id, name, url_name, canonical_url,
        search_volume, has_explicit_volume, breadcrumbs, related_interests, ideas_pivots, expires_at, updated_at
      )
      VALUES (
        ${cc}, ${fk}, ${row.mapped}, ${row.interest_id}, ${row.name}, ${row.url_name}, ${row.canonical_url},
        ${row.search_volume}, ${row.has_explicit_volume},
        ${jsonbParam(sql, row.breadcrumbs)}, ${jsonbParam(sql, row.related_interests)}, ${jsonbParam(sql, row.ideas_pivots)},
        CASE WHEN ${row.mapped} THEN NOW() + INTERVAL '100 years' ELSE NOW() + INTERVAL '45 days' END, NOW()
      )
      ${buildTaxonomyHotUpsertConflictSql(sql)};
    `;
    leanTaxonomyDictCache.delete(getLeanTaxDictKey(sql, cc, fk));
    return true;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] taxonomy write failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return false;
  }
}

export async function setInterestTaxonomyCacheBatch(sql, entries = [], { country = 'US' } = {}) {
  if (typeof sql !== 'function' || !Array.isArray(entries) || entries.length === 0) return 0;
  const cc = normalizeCountry(country || 'US');
  const deduped = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const fk = slugifyInterestTerm(entry.slug ?? entry.filter_key ?? entry.term ?? '').slice(0, 255);
    if (!fk) continue;
    deduped.set(fk, packInterestTaxonomyRow(fk, entry.payload));
  }
  if (deduped.size === 0) return 0;
  const rows = Array.from(deduped.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, row]) => row);
  try {
    await sql`
      INSERT INTO pinterest_interest_taxonomy (
        country, slug, mapped, interest_id, name, url_name, canonical_url,
        search_volume, has_explicit_volume, breadcrumbs, related_interests, ideas_pivots, expires_at, updated_at
      )
      SELECT
        ${cc}, r.slug, r.mapped, r.interest_id, r.name, r.url_name, r.canonical_url, r.search_volume, r.has_explicit_volume,
        COALESCE(r.breadcrumbs, '[]'::jsonb), COALESCE(r.related_interests, '[]'::jsonb), COALESCE(r.ideas_pivots, '[]'::jsonb),
        CASE WHEN r.mapped THEN NOW() + INTERVAL '100 years' ELSE NOW() + INTERVAL '45 days' END, NOW()
      FROM jsonb_to_recordset(${jsonbParam(sql, rows)}) AS r(
        slug text, mapped boolean, interest_id text, name text, url_name text, canonical_url text,
        search_volume bigint, has_explicit_volume boolean,
        breadcrumbs jsonb, related_interests jsonb, ideas_pivots jsonb
      )
      WHERE r.slug IS NOT NULL AND r.slug <> ''
      ${buildTaxonomyHotUpsertConflictSql(sql)};
    `;
    for (const row of rows) leanTaxonomyDictCache.delete(getLeanTaxDictKey(sql, cc, row.slug));
    return rows.length;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] taxonomy batch write failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return 0;
  }
}
