/**
 * src/modules/keywords/serp-promoted-queries.mjs
 *
 * Promoted / Sponsored Ad Read & Campaign Aggregation Queries (`<= 418 NL`, 0 SCCs).
 * Single-pass SQL `listFolderPromotedPins` (`S-02`), strict allowlist wire projection
 * closing stored-XSS `...rest` / `metadata` leaks (`R2-S4-P1-8`), inline K2 `has_creator_studio`
 * & zero-404 `has_domain_dossier` computation, `GROUP BY creative_key` deduplication,
 * `matched_keywords` aggregation, and `ump_sig` live lateral resolution.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { escapeSqlWildcards } from '../../utils.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { buildCanonicalCacheKey, safeWaitUntil } from '../../http/security-and-response.mjs';
import { folderPromotedAdsCache } from '../../lib/cache-registry.mjs';
import { getSqlInstanceTag } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { promotedCreativeKeySql } from '../workspaces/campaign-scope-sql.mjs';
import { assertKeywordInWorkspace } from './displaced-and-tombstones.mjs';
import {
  formatAdMatchReasonLabel,
  sanitizePromotedText,
  sanitizePromotedRow,
  buildResolvedPromotedCtesSql,
  buildResolvedPromotedSelectBodySql,
  buildGroupedCreativeAggColsSql,
  resolvePromotedOrderSql
} from './serp-promoted-query-helpers.mjs';

export { formatAdMatchReasonLabel };

const PROMOTED_ADS_TTL_MS = 5 * 60 * 1000;
const PROMOTED_ADS_STALE_MS = 15 * 60 * 1000;
const VALID_PROMOTED_SORTS = new Set(['active', 'seen', 'slot', 'recent']);

export async function listKeywordPromotedPins(sql, keywordId, {
  workspaceId = null, folderId = null, activeOnly = false, limit = 100, skipOwnershipCheck = false
} = {}) {
  const kid = Number(keywordId);
  if (!Number.isInteger(kid) || kid <= 0) return { keyword_id: kid, total: 0, active_count: 0, promoted_pins: [] };
  if (!skipOwnershipCheck && workspaceId !== null && workspaceId !== undefined) await assertKeywordInWorkspace(sql, kid, workspaceId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const rawFid = folderId !== null && folderId !== undefined ? Number(folderId) : null;
  const fid = Number.isInteger(rawFid) && rawFid > 0 ? rawFid : null;
  const lim = Math.max(1, Math.min(250, Number(limit) || 100));
  const orderBySql = sql`kspp.is_active_latest DESC, kspp.best_slot ASC NULLS LAST, kspp.ad_seen_count DESC, kspp.last_seen_at DESC`;
  const creativeKeySql = promotedCreativeKeySql(sql, 'kspp');
  const aggColsSql = buildGroupedCreativeAggColsSql(sql, { includeKeywordCols: false });

  const rows = await sql`
    WITH promoted_page AS MATERIALIZED (
      SELECT ${aggColsSql}
      FROM (
        SELECT kspp.*, ${creativeKeySql} AS creative_key
        FROM keyword_serp_promoted_pins kspp
        WHERE kspp.workspace_id = ${wid} AND kspp.keyword_id = ${kid}
          AND (${Boolean(activeOnly)} = FALSE OR kspp.is_active_latest = TRUE)
      ) sr
      GROUP BY sr.creative_key
      ORDER BY is_active_latest DESC, best_slot ASC NULLS LAST, ad_seen_count DESC, last_seen_at DESC
      LIMIT ${lim}
    ),
    ${buildResolvedPromotedCtesSql(sql, wid, { fid })}
    ${buildResolvedPromotedSelectBodySql(sql, { wid, fid, includeKeywordCols: false })}
    ORDER BY ${orderBySql};
  `;

  const promotedPins = (rows || []).map(sanitizePromotedRow);
  return {
    keyword_id: kid,
    total: promotedPins.length,
    active_count: promotedPins.filter((r) => r.is_active_latest).length,
    promoted_pins: promotedPins
  };
}

export async function listFolderPromotedPins(sql, folderId, {
  workspaceId = null, activeOnly = false, page = 1, pageSize = null, limit = null,
  q = '', domain = '', keyword = '', sort = 'active', verifiedFolder = null, bypassCache = false
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  const rawPageSize = pageSize ?? limit ?? 10;
  const safeSize = [10, 25, 50].includes(Number(rawPageSize))
    ? Number(rawPageSize)
    : Math.max(1, Math.min(50, Number(rawPageSize) || 10));
  const safePage = Math.max(1, Math.trunc(Number(page) || 1));
  const cleanQ = String(q || '').trim().toLowerCase();
  const qLike = cleanQ ? `%${escapeSqlWildcards(cleanQ)}%` : '';
  const cleanDomainFilter = String(domain || '').trim().toLowerCase();
  const cleanKeywordFilter = String(keyword || '').trim().toLowerCase();
  const rawSort = String(sort || 'active').trim().toLowerCase();
  const cleanSort = VALID_PROMOTED_SORTS.has(rawSort) ? rawSort : 'active';
  const activeFlag = activeOnly ? 1 : 0;
  const sqlTag = getSqlInstanceTag(sql);
  const metaKey = buildCanonicalCacheKey(`ws:${wid}:folder:${fid}:promoted:meta`, { sql: sqlTag, a: activeFlag });
  const pageKey = buildCanonicalCacheKey(`ws:${wid}:folder:${fid}:promoted:page`, {
    sql: sqlTag,
    a: activeFlag,
    p: safePage,
    s: safeSize,
    sort: cleanSort,
    q: cleanQ,
    d: cleanDomainFilter,
    k: cleanKeywordFilter
  });
  const storeCtx = globalThis.__requestContextStorage?.getStore?.()?.ctx || null;

  const fetchPromotedPage = async () => {
    const orderBySql = resolvePromotedOrderSql(sql, cleanSort);
    const creativeKeySql = promotedCreativeKeySql(sql, 'kspp');
    const aggColsSql = buildGroupedCreativeAggColsSql(sql, { includeKeywordCols: true });
    const cachedMeta = !bypassCache ? folderPromotedAdsCache.get(metaKey) : null;
    const metaEpochSnap = !cachedMeta ? folderPromotedAdsCache.captureEpochSnapshot(metaKey) : null;
    const summaryCteSql = cachedMeta
      ? sql`
          SELECT
            (SELECT COUNT(*)::int FROM filtered_ads) AS total_filtered
        `
      : sql`
          SELECT
            (SELECT COUNT(*)::int FROM deduped_ads) AS total_unfiltered,
            (SELECT COUNT(*) FILTER (WHERE is_active_latest = TRUE)::int FROM deduped_ads) AS total_active,
            (SELECT COUNT(DISTINCT NULLIF(LOWER(COALESCE(NULLIF(clean_domain, ''), NULLIF(advertiser_name, ''), NULLIF(promoter_username, ''), '')), ''))::int FROM deduped_ads) AS total_advertisers,
            (SELECT COUNT(DISTINCT keyword_id)::int FROM scoped_raw) AS total_keywords_with_ads,
            (SELECT COUNT(*)::int FROM filtered_ads) AS total_filtered,
            (SELECT COALESCE(ARRAY_AGG(DISTINCT NULLIF(LOWER(COALESCE(NULLIF(clean_domain, ''), domain, '')), '') ORDER BY NULLIF(LOWER(COALESCE(NULLIF(clean_domain, ''), domain, '')), '')), ARRAY[]::text[]) FROM deduped_ads) AS domain_options,
            (SELECT COALESCE(ARRAY_AGG(DISTINCT keyword ORDER BY keyword), ARRAY[]::text[]) FROM scoped_raw WHERE COALESCE(keyword, '') <> '') AS keyword_options
        `;
    const summarySelectSql = cachedMeta
      ? sql`s.total_filtered`
      : sql`s.total_unfiltered, s.total_active, s.total_advertisers, s.total_keywords_with_ads, s.total_filtered, s.domain_options, s.keyword_options`;

    // S-02: Single SQL pass materializing scoped_raw -> deduped_ads -> filtered_ads + K2 advertiser/domain gates once
    const rows = await sql`
      WITH scoped_raw AS MATERIALIZED (
        SELECT kspp.workspace_id, kspp.keyword_id, tk.keyword, kspp.ad_identity_key, kspp.pin_id, kspp.image_signature,
          kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot, kspp.ad_seen_count, kspp.is_active_latest,
          kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason, kspp.title, kspp.domain, kspp.clean_domain,
          kspp.destination_url, kspp.image_url, kspp.dominant_color, kspp.metadata, kspp.first_seen_at, kspp.last_seen_at,
          ${creativeKeySql} AS creative_key
        FROM keyword_folder_items kfi
        JOIN keyword_serp_promoted_pins kspp ON kspp.workspace_id = kfi.workspace_id AND kspp.keyword_id = kfi.keyword_id
        JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
          AND (${Boolean(activeOnly)} = FALSE OR kspp.is_active_latest = TRUE)
      ),
      deduped_ads AS MATERIALIZED (
        SELECT ${aggColsSql} FROM scoped_raw sr GROUP BY sr.creative_key
      ),
      filtered_ads AS MATERIALIZED (
        SELECT * FROM deduped_ads da
        WHERE (${qLike} = '' OR (
          COALESCE(da.title, '') ILIKE ${qLike} ESCAPE '\\' OR COALESCE(da.advertiser_name, '') ILIKE ${qLike} ESCAPE '\\'
          OR COALESCE(da.promoter_username, '') ILIKE ${qLike} ESCAPE '\\' OR COALESCE(da.clean_domain, da.domain, '') ILIKE ${qLike} ESCAPE '\\'
          OR COALESCE(da.keyword, '') ILIKE ${qLike} ESCAPE '\\' OR COALESCE(da.pin_id, '') ILIKE ${qLike} ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM UNNEST(COALESCE(da.matched_keywords, ARRAY[]::text[])) mk WHERE mk ILIKE ${qLike} ESCAPE '\\')
        ))
        AND (${cleanDomainFilter} = '' OR LOWER(COALESCE(da.clean_domain, da.domain, '')) = ${cleanDomainFilter})
        AND (${cleanKeywordFilter} = '' OR EXISTS (SELECT 1 FROM UNNEST(COALESCE(da.matched_keywords, ARRAY[]::text[])) mk WHERE LOWER(mk) = ${cleanKeywordFilter}))
      ),
      ads_summary AS (${summaryCteSql}),
      clamped_page AS (
        SELECT GREATEST(1, LEAST(${safePage}::int, GREATEST(1, CEIL(GREATEST(total_filtered, 1)::numeric / ${safeSize}::numeric)::int)))::int AS effective_page
        FROM ads_summary
      ),
      promoted_page AS MATERIALIZED (
        SELECT kspp.workspace_id, kspp.keyword_id, kspp.keyword,
          (COALESCE(kspp.matched_keywords, ARRAY[]::text[]))[1:12] AS matched_keywords,
          kspp.matched_keywords_count, kspp.total_ad_sightings, kspp.creative_key,
          kspp.ad_identity_key, kspp.pin_id, kspp.image_signature, kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot,
          kspp.ad_seen_count, kspp.is_active_latest, kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
          kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
          kspp.metadata, kspp.first_seen_at, kspp.last_seen_at
        FROM filtered_ads kspp
        ORDER BY ${orderBySql}, kspp.creative_key ASC
        LIMIT ${safeSize} OFFSET (((SELECT effective_page FROM clamped_page) - 1) * ${safeSize})
      ),
      ${buildResolvedPromotedCtesSql(sql, wid, { fid })},
      page_rows AS (${buildResolvedPromotedSelectBodySql(sql, { wid, fid, includeKeywordCols: true, includePageOrd: true, orderBySql })})
      SELECT ${summarySelectSql}, cp.effective_page,
        (pr.creative_key IS NOT NULL) AS has_row, pr.*
      FROM ads_summary s
      CROSS JOIN clamped_page cp
      LEFT JOIN page_rows pr ON TRUE
      ORDER BY pr._page_ord ASC NULLS LAST;
    `;

    const rowList = Array.isArray(rows) ? rows : [];
    const summary = rowList[0] || {};
    const dataRows = rowList.filter((r) => r && r.has_row !== false && (
      r.creative_key != null || r.ad_identity_key != null || r.advertiser_name != null
    ));
    const promotedPins = dataRows.map((r) => ({
      ...sanitizePromotedRow(r),
      keyword: r.keyword != null ? (sanitizePromotedText(String(r.keyword)) || '') : ''
    }));
    const filteredTotal = summary.total_filtered !== undefined ? Number(summary.total_filtered || 0) : promotedPins.length;
    const totalPages = Math.max(1, Math.ceil(filteredTotal / safeSize));
    const effectivePage = summary.effective_page !== undefined
      ? Math.min(totalPages, Math.max(1, Number(summary.effective_page) || 1))
      : Math.min(totalPages, safePage);

    let resolvedMeta = cachedMeta;
    if (!resolvedMeta) {
      const domainOptions = (Array.isArray(summary.domain_options) ? summary.domain_options : [])
        .map((d) => normalizeExternalDomain(d)).filter(Boolean);
      const keywordOptions = (Array.isArray(summary.keyword_options) ? summary.keyword_options : [])
        .map((k) => sanitizePromotedText(String(k || ''))).filter(Boolean);
      resolvedMeta = {
        unfiltered_total: summary.total_unfiltered !== undefined ? Number(summary.total_unfiltered || 0) : filteredTotal,
        active_count: summary.total_active !== undefined ? Number(summary.total_active || 0) : promotedPins.filter((r) => r.is_active_latest).length,
        unique_advertisers: Number(summary.total_advertisers || 0),
        keywords_with_ads: Number(summary.total_keywords_with_ads || 0),
        domain_options: domainOptions,
        keyword_options: keywordOptions
      };
      if (folderPromotedAdsCache.isEpochSnapshotValid(metaKey, metaEpochSnap)) {
        folderPromotedAdsCache.set(metaKey, resolvedMeta, {
          ttlMs: PROMOTED_ADS_TTL_MS,
          staleMs: PROMOTED_ADS_STALE_MS,
          epochSnapshot: metaEpochSnap
        });
      }
    }

    return {
      folder_id: fid,
      total: filteredTotal,
      unfiltered_total: resolvedMeta.unfiltered_total,
      active_count: resolvedMeta.active_count,
      unique_advertisers: resolvedMeta.unique_advertisers,
      keywords_with_ads: resolvedMeta.keywords_with_ads,
      domain_options: resolvedMeta.domain_options,
      keyword_options: resolvedMeta.keyword_options,
      pagination: { page: effectivePage, page_size: safeSize, total_items: filteredTotal, total_pages: totalPages },
      promoted_pins: promotedPins
    };
  };

  return await folderPromotedAdsCache.getOrFetch(pageKey, fetchPromotedPage, {
    ttlMs: PROMOTED_ADS_TTL_MS,
    staleMs: PROMOTED_ADS_STALE_MS,
    forceRefresh: Boolean(bypassCache),
    shouldCache: (val) => Boolean(val),
    onBackgroundPromise: (p) => safeWaitUntil(storeCtx, () => p, `folderPromotedAdsSwr:ws${wid}:f${fid}`),
    onSwrError: (err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[serp-promoted-queries] SWR refresh warning (ws=${wid}, fid=${fid}):`, err?.message || err);
    }
  });
}
