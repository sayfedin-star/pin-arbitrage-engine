/**
 * src/modules/keywords/taxonomy-service.mjs
 *
 * Canonical `tracked_keywords` Pinterest Taxonomy (`/ideas/<slug>/<id>/` Breadcrumb Chain)
 * & Leaf `search_volume` Persistence + Formatting Service (`< 180 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  interestSlugNoAmpPgExprSql,
  interestSlugPgExprSql,
  isValidPinterestInterestId,
  normalizePinterestInterestId,
  slugifyInterestTerm
} from '../../domain/interest-slug.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { isInterestTaxonomyFresh } from './trends-cache.mjs';
import { fetchPinterestInterestTaxonomyOutcome } from './trends-interest.mjs';

const PINTEREST_IDEAS_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i;
const RECONCILE_SLUG_CHUNK_SIZE = 500;

function canonicalizeIdeaUrl(rawUrl, fallbackName = '', fallbackId = null) {
  const cleaned = sanitizeHttpUrl(toSafePrimitiveString(rawUrl), { pinterestBase: true });
  if (cleaned && PINTEREST_IDEAS_URL_RE.test(cleaned)) {
    return cleaned.endsWith('/') ? cleaned : `${cleaned}/`;
  }
  const slug = slugifyInterestTerm(fallbackName || '');
  const idStr = normalizePinterestInterestId(fallbackId);
  if (slug && idStr) {
    return `https://www.pinterest.com/ideas/${slug}/${idStr}/`;
  }
  return slug ? `https://www.pinterest.com/ideas/${slug}/` : '';
}

/**
 * Normalizes stored or live `seo_breadcrumbs` into a full untruncated clickable
 * `/ideas/...` taxonomy chain, preserving the leaf `search_volume`.
 * Choice 1A: returns `[]` when Pinterest provides no real parent hierarchy
 * (empty crumbs or 1-element self-only crumb matching `keyword`).
 */
export function buildCanonicalTaxonomyChain(rawBreadcrumbs = [], {
  keyword = '',
  interestId = null,
  searchVolume = null
} = {}) {
  const normalized = normalizeTaxonomyBreadcrumbLinks(rawBreadcrumbs);
  const rawKw = toSafePrimitiveString(keyword).trim();
  const cleanKw = decodeHtmlEntities(rawKw).trim();
  const cleanKwSlug = rawKw ? slugifyInterestTerm(rawKw) : '';

  if (
    normalized.length === 0 ||
    (normalized.length === 1 && cleanKwSlug && slugifyInterestTerm(normalized[0].name) === cleanKwSlug)
  ) {
    return [];
  }

  const chain = normalized.map((c) => ({ name: c.name, url: c.url || '', id: normalizePinterestInterestId(c.id) }));
  const cleanId = normalizePinterestInterestId(interestId);
  const volNum = searchVolume !== null && searchVolume !== undefined && Number.isFinite(Number(searchVolume))
    ? Math.max(0, Math.round(Number(searchVolume)))
    : null;

  if (cleanKw) {
    const existingLeaf = chain.find(
      (c) => c.name.toLowerCase() === cleanKw.toLowerCase() || (cleanKwSlug && slugifyInterestTerm(c.name) === cleanKwSlug)
    );
    if (existingLeaf) {
      if (!existingLeaf.id && cleanId) existingLeaf.id = cleanId;
      if (!existingLeaf.url || (cleanId && !existingLeaf.url.includes(`/${cleanId}/`))) {
        existingLeaf.url = canonicalizeIdeaUrl(existingLeaf.url, rawKw, existingLeaf.id || cleanId);
      }
      if (volNum !== null) existingLeaf.search_volume = volNum;
    } else if (cleanId || volNum !== null) {
      chain.push({
        name: cleanKw,
        url: canonicalizeIdeaUrl('', rawKw, cleanId),
        id: cleanId,
        ...(volNum !== null ? { search_volume: volNum } : {})
      });
    }
  } else if (chain.length > 0 && volNum !== null) {
    chain[chain.length - 1].search_volume = volNum;
  }

  return chain;
}

/**
 * Persists resolved `InterestResource` taxonomy (`interest_id`, `search_volume`,
 * full clickable `seo_breadcrumbs`, `taxonomy_checked_at`) onto `tracked_keywords`.
 */
async function persistKeywordTaxonomy(sql, keywordId, interestInfo = {}, { keyword = '' } = {}) {
  const kid = Number(keywordId);
  if (typeof sql !== 'function' || !Number.isInteger(kid) || kid <= 0) return { updated: false };

  const interestId = normalizePinterestInterestId(interestInfo?.interest_id ?? interestInfo?.id);
  const rawVol = interestInfo?.internal_search_count ?? interestInfo?.search_volume ?? null;
  const searchVolume = (rawVol !== null && rawVol !== undefined && Number.isFinite(Number(rawVol)))
    ? Math.max(0, Math.round(Number(rawVol)))
    : null;

  const rawBreadcrumbs = Array.isArray(interestInfo?.seo_breadcrumb_links) && interestInfo.seo_breadcrumb_links.length > 0
    ? interestInfo.seo_breadcrumb_links
    : (Array.isArray(interestInfo?.seo_breadcrumbs) && interestInfo.seo_breadcrumbs.length > 0
      ? interestInfo.seo_breadcrumbs
      : (Array.isArray(interestInfo?.breadcrumbs) ? interestInfo.breadcrumbs : []));
  const canonicalChain = buildCanonicalTaxonomyChain(rawBreadcrumbs, {
    keyword: keyword || interestInfo?.name || interestInfo?.keyword || '',
    interestId,
    searchVolume
  });

  await sql`
    UPDATE tracked_keywords
    SET interest_id = COALESCE(${interestId}, interest_id),
        search_volume = COALESCE(${searchVolume}, search_volume),
        seo_breadcrumbs = CASE
          WHEN ${canonicalChain.length > 0} THEN ${jsonbParam(sql, canonicalChain)}
          ELSE seo_breadcrumbs
        END,
        taxonomy_checked_at = NOW(),
        updated_at = NOW()
    WHERE id = ${kid};
  `;

  return {
    updated: true,
    interest_id: interestId,
    search_volume: searchVolume,
    seo_breadcrumbs: canonicalChain
  };
}

/**
 * Checks workspace taxonomy refresh cadence (`0` = Manual, `7|14|30` days) and refreshes
 * `tracked_keywords` taxonomy/volume via `InterestResource` + `pinterest_interest_taxonomy`.
 * Preserves existing taxonomy state on transient upstream failures (anti-poisoning).
 */
export async function ensureKeywordTaxonomySynced(sql, {
  keywordId,
  keyword,
  interestId = null,
  taxonomyCheckedAt = null,
  refreshDays = 7,
  force = false,
  env = null,
  signal = null,
  fetchImpl = undefined
} = {}) {
  const kid = Number(keywordId);
  const cleanKw = toSafePrimitiveString(keyword).trim();
  if (!Number.isInteger(kid) || kid <= 0 || !cleanKw) return { skipped: true };

  if (!force && taxonomyCheckedAt) {
    const isManual = Number(refreshDays) === 0;
    if ((isManual || isValidPinterestInterestId(interestId)) && isInterestTaxonomyFresh(taxonomyCheckedAt, refreshDays)) {
      return { skipped: true, cached: true };
    }
  }

  try {
    const res = await fetchPinterestInterestTaxonomyOutcome(cleanKw, {
      sql,
      force,
      refreshDays,
      env,
      signal,
      fetchImpl,
      persistExpansions: false
    });
    if (res.outcome === 'transient_error') {
      return { updated: false, transient_error: true, status: res.status || null, reason: res.reason || 'transient_error' };
    }
    if (res.outcome !== 'mapped' || !res.data) {
      if (typeof sql === 'function') {
        await sql`
          UPDATE tracked_keywords
          SET taxonomy_checked_at = NOW(), updated_at = NOW()
          WHERE id = ${kid};
        `;
      }
      return { updated: false, found: false, mapped: false };
    }
    return await persistKeywordTaxonomy(sql, kid, res.data, { keyword: cleanKw });
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    const safeMsg = redactSecrets(err?.message || String(err));
    console.warn(`[taxonomy-service] Taxonomy sync warning for keyword ${kid}:`, safeMsg);
    return { updated: false, error: safeMsg };
  }
}

/**
 * Set-based `pinterest_interest_taxonomy -> tracked_keywords` reconciliation SSOT.
 * Reconciles BOTH `pit.mapped = TRUE` (filling `interest_id`, `search_volume`, `seo_breadcrumbs`,
 * `taxonomy_checked_at`) AND `pit.mapped = FALSE` (stamping `taxonomy_checked_at` without nulling
 * already-populated fields). Pass `slugs` for bounded Stage-0 back-sync or omit for full sweep.
 */
export async function reconcileTrackedKeywordsFromTaxonomy(sql, { country = 'US', slugs = null } = {}) {
  if (typeof sql !== 'function') return 0;
  const ccRaw = String(country || '').trim().toUpperCase();
  const cc = /^[A-Z]{2}$/.test(ccRaw) ? ccRaw : 'US';
  const kwNoAmpSql = interestSlugNoAmpPgExprSql(sql, 'tk.keyword');
  const kwAmpSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const firstCrumbSlugSql = interestSlugPgExprSql(sql, "COALESCE(pit.breadcrumbs->0->>'name', pit.breadcrumbs->>0, '')");

  const runUpdate = async (slugChunk) => {
    const matchedCteSql = Array.isArray(slugChunk)
      ? sql`target_pit AS (
          SELECT pit.slug, pit.mapped, pit.updated_at AS pit_updated_at,
                 CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' THEN pit.interest_id ELSE NULL END AS pit_interest_id,
                 CASE WHEN pit.mapped = TRUE AND pit.search_volume IS NOT NULL AND (pit.search_volume > 0 OR pit.has_explicit_volume = TRUE)
                      THEN pit.search_volume ELSE NULL END AS pit_search_volume,
                 CASE WHEN pit.mapped = TRUE AND jsonb_typeof(pit.breadcrumbs) = 'array' AND jsonb_array_length(pit.breadcrumbs) > 0
                           AND NOT (jsonb_array_length(pit.breadcrumbs) = 1 AND ${firstCrumbSlugSql} = pit.slug)
                      THEN pit.breadcrumbs ELSE NULL END AS pit_breadcrumbs
          FROM UNNEST(${slugChunk}::text[]) AS req(slug)
          JOIN pinterest_interest_taxonomy pit ON pit.country = ${cc} AND pit.slug = req.slug
        ),
        matched AS (
          SELECT tk.id, p.mapped, p.pit_interest_id, p.pit_search_volume, p.pit_breadcrumbs, p.pit_updated_at
          FROM target_pit p
          JOIN tracked_keywords tk ON POSITION('&' IN COALESCE(tk.keyword, '')) = 0 AND ${kwNoAmpSql} = p.slug
          UNION ALL
          SELECT tk.id, p.mapped, p.pit_interest_id, p.pit_search_volume, p.pit_breadcrumbs, p.pit_updated_at
          FROM target_pit p
          JOIN tracked_keywords tk ON POSITION('&' IN COALESCE(tk.keyword, '')) > 0 AND ${kwAmpSql} = p.slug
        )`
      : sql`tk_slugs AS (
          SELECT tk.id,
                 CASE WHEN POSITION('&' IN COALESCE(tk.keyword, '')) = 0 THEN ${kwNoAmpSql} ELSE ${kwAmpSql} END AS slug
          FROM tracked_keywords tk
        ),
        matched AS (
          SELECT ts.id, pit.mapped, pit.updated_at AS pit_updated_at,
                 CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' THEN pit.interest_id ELSE NULL END AS pit_interest_id,
                 CASE WHEN pit.mapped = TRUE AND pit.search_volume IS NOT NULL AND (pit.search_volume > 0 OR pit.has_explicit_volume = TRUE)
                      THEN pit.search_volume ELSE NULL END AS pit_search_volume,
                 CASE WHEN pit.mapped = TRUE AND jsonb_typeof(pit.breadcrumbs) = 'array' AND jsonb_array_length(pit.breadcrumbs) > 0
                           AND NOT (jsonb_array_length(pit.breadcrumbs) = 1 AND ${firstCrumbSlugSql} = pit.slug)
                      THEN pit.breadcrumbs ELSE NULL END AS pit_breadcrumbs
          FROM tk_slugs ts
          JOIN pinterest_interest_taxonomy pit ON pit.country = ${cc} AND pit.slug = ts.slug
        )`;

    const updated = await sql`
      WITH ${matchedCteSql}
      UPDATE tracked_keywords tk
      SET interest_id = CASE WHEN m.mapped = TRUE THEN COALESCE(m.pit_interest_id, tk.interest_id) ELSE tk.interest_id END,
          search_volume = CASE WHEN m.mapped = TRUE THEN COALESCE(m.pit_search_volume, tk.search_volume) ELSE tk.search_volume END,
          seo_breadcrumbs = CASE
            WHEN m.mapped = TRUE AND m.pit_breadcrumbs IS NOT NULL AND jsonb_array_length(COALESCE(tk.seo_breadcrumbs, '[]'::jsonb)) = 0
              THEN m.pit_breadcrumbs
            ELSE tk.seo_breadcrumbs
          END,
          taxonomy_checked_at = CASE
            WHEN m.mapped = TRUE THEN GREATEST(COALESCE(tk.taxonomy_checked_at, '-infinity'::timestamptz), COALESCE(m.pit_updated_at, NOW()))
            ELSE COALESCE(tk.taxonomy_checked_at, m.pit_updated_at, NOW())
          END,
          updated_at = NOW()
      FROM matched m
      WHERE tk.id = m.id
        AND (
          tk.taxonomy_checked_at IS NULL
          OR (m.mapped = TRUE AND (
            (m.pit_interest_id IS NOT NULL AND tk.interest_id IS DISTINCT FROM m.pit_interest_id)
            OR (m.pit_search_volume IS NOT NULL AND tk.search_volume IS DISTINCT FROM m.pit_search_volume)
            OR (m.pit_breadcrumbs IS NOT NULL AND jsonb_array_length(COALESCE(tk.seo_breadcrumbs, '[]'::jsonb)) = 0)
          ))
        )
      RETURNING tk.id;
    `;
    return Array.isArray(updated) ? updated.length : 0;
  };

  if (Array.isArray(slugs)) {
    const cleanSlugs = Array.from(new Set(slugs.map((s) => slugifyInterestTerm(s).slice(0, 255)).filter(Boolean))).sort();
    if (cleanSlugs.length === 0) return 0;
    let totalUpdated = 0;
    for (let i = 0; i < cleanSlugs.length; i += RECONCILE_SLUG_CHUNK_SIZE) {
      totalUpdated += await runUpdate(cleanSlugs.slice(i, i + RECONCILE_SLUG_CHUNK_SIZE));
    }
    return totalUpdated;
  }

  return await runUpdate(null);
}
