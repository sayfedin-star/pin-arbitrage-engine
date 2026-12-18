/**
 * src/modules/keywords/serp-promoted-queries.mjs
 *
 * Promoted / Sponsored Ad Read & Campaign Aggregation Queries (`< 265 LOC`, 0 SCCs).
 * Extracted from `serp-promoted-store.mjs` with `GROUP BY creative_key` deduplication,
 * `matched_keywords` aggregation, `ump_sig` live lateral resolution, and `escapeSqlWildcards`.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { promotedCreativeKeySql } from '../workspaces/campaign-scope-sql.mjs';
import { assertKeywordInWorkspace } from './displaced-and-tombstones.mjs';

const AD_MATCH_REASON_LABELS = Object.freeze({
  '1': 'Promoted Ad',
  '2': 'Sponsored Pin',
  '3': 'Shopping Ad',
  promoted: 'Promoted Ad',
  sponsored: 'Sponsored Pin',
  shopping_ad: 'Shopping Ad',
  shopping: 'Shopping Ad',
  carousel: 'Carousel Ad',
  video_ad: 'Video Ad',
  serp_ad: 'SERP Ad',
  domain_match: 'Domain Match'
});

export function formatAdMatchReasonLabel(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 'Promoted Ad';
  const key = s.toLowerCase();
  if (AD_MATCH_REASON_LABELS[key]) return AD_MATCH_REASON_LABELS[key];
  if (/^\d+$/.test(s)) return 'Promoted Ad';
  return s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

function buildPromotedHasDossierSql(sql, wid) {
  return sql`(
    ump.pin_id IS NOT NULL
    AND kspp.resolved_pin_id IS NOT NULL
    AND kspp.resolved_pin_id ~ '^[0-9]{10,30}$'
    AND (
      EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_p WHERE ctp_p.workspace_id = ${wid} AND ctp_p.pin_id = ump.pin_id AND ctp_p.is_active = TRUE)
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww_p WHERE ww_p.workspace_id = ${wid} AND ww_p.entity_type = 'pin' AND LOWER(ww_p.entity_key) = LOWER(ump.pin_id))
      OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_p WHERE wnp_p.workspace_id = ${wid} AND wnp_p.pin_id = ump.pin_id)
      OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_p WHERE wctp_p.workspace_id = ${wid} AND wctp_p.pin_id = ump.pin_id AND wctp_p.is_active = TRUE)
      OR EXISTS (
        SELECT 1 FROM keyword_serp_positions ksp_p
        WHERE ksp_p.workspace_id = ${wid} AND ksp_p.pin_id = ump.pin_id
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_p WHERE kip_p.workspace_id = ${wid} AND kip_p.keyword_id = ksp_p.keyword_id AND kip_p.pin_id = ksp_p.pin_id)
      )
      OR EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp_p WHERE kspp_p.workspace_id = ${wid} AND kspp_p.pin_id = ump.pin_id)
      OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs_p WHERE cpgs_p.workspace_id = ${wid} AND cpgs_p.seed_pin_id = ump.pin_id AND cpgs_p.status = 'crawled')
      OR EXISTS (SELECT 1 FROM competitor_seed_pins csp_p WHERE csp_p.workspace_id = ${wid} AND csp_p.pin_id = ump.pin_id)
    )
  )`;
}

function sanitizePromotedRow(r) {
  const { ump_pin_id: umpPinId, sig_matched_pin_id: sigPinId, creative_key: creativeKey, ...rest } = (r && typeof r === 'object') ? r : {};
  const rawCandidatePinId = rest.pin_id || sigPinId || null;
  const cleanPinId = rawCandidatePinId && /^\d{10,30}$/.test(String(rawCandidatePinId).trim()) ? String(rawCandidatePinId).trim() : null;
  const hasDossier = Boolean(cleanPinId && (rest.has_dossier === true || (rest.has_dossier === undefined && Boolean(umpPinId))));
  const safeDest = rest.destination_url ? (sanitizeDestinationUrl(toSafePrimitiveString(rest.destination_url)) || '') : '';
  const externalHref = cleanPinId ? `https://www.pinterest.com/pin/${cleanPinId}/` : (safeDest || null);
  const matchedKeywords = Array.isArray(rest.matched_keywords)
    ? rest.matched_keywords.map((k) => decodeHtmlEntities(String(k || '').trim())).filter(Boolean)
    : (rest.keyword ? [decodeHtmlEntities(String(rest.keyword || '').trim())].filter(Boolean) : []);
  return {
    ...rest,
    ...(creativeKey ? { creative_key: creativeKey } : {}),
    ...(Array.isArray(rest.matched_keywords) || rest.keyword ? { matched_keywords: matchedKeywords } : {}),
    pin_id: cleanPinId,
    ad_match_reason_raw: rest.ad_match_reason != null ? String(rest.ad_match_reason) : null,
    ad_match_reason: formatAdMatchReasonLabel(rest.ad_match_reason),
    title: rest.title != null ? decodeHtmlEntities(String(rest.title)) : null,
    advertiser_name: rest.advertiser_name != null ? decodeHtmlEntities(String(rest.advertiser_name)) : null,
    destination_url: safeDest,
    image_url: rest.image_url ? (sanitizeHttpUrl(toSafePrimitiveString(rest.image_url)) || '') : '',
    ad_seen_count: Number(rest.ad_seen_count || 1),
    last_auth_slot: rest.last_auth_slot != null ? Number(rest.last_auth_slot) : null,
    last_guest_slot: rest.last_guest_slot != null ? Number(rest.last_guest_slot) : null,
    best_slot: rest.best_slot != null ? Number(rest.best_slot) : null,
    is_active_latest: Boolean(rest.is_active_latest),
    has_dossier: hasDossier,
    save_count: hasDossier ? toNullableNumber(rest.save_count) : null,
    repin_count: hasDossier ? toNullableNumber(rest.repin_count) : null,
    daily_save_velocity: hasDossier ? toNullableNumber(rest.daily_save_velocity) : null,
    daily_repin_velocity: hasDossier ? toNullableNumber(rest.daily_repin_velocity) : null,
    internal_pin_href: hasDossier ? `/pin/${cleanPinId}` : null,
    external_href: externalHref
  };
}

function queryPromotedPinsPage(sql, { wid, pageCteSql, includeKeywordCols = false, orderBySql }) {
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid, pinIdsCteName: 'promoted_pin_ids', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors'
  });
  const wsVelLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel'
  });
  const liveSigPinSql = liveMasterPinPredicateSql(sql, 'ump_s');
  const hasDossierSql = buildPromotedHasDossierSql(sql, wid);
  const kwSelectSql = includeKeywordCols ? sql`kspp.keyword, kspp.matched_keywords,` : sql``;

  return sql`
    WITH promoted_page AS MATERIALIZED (
      ${pageCteSql}
    ),
    resolved_promoted AS MATERIALIZED (
      SELECT
        pp.*,
        COALESCE(NULLIF(BTRIM(pp.pin_id), ''), ump_sig.pin_id) AS resolved_pin_id,
        ump_sig.pin_id AS sig_matched_pin_id,
        ump_sig.image_signature AS sig_matched_image_signature
      FROM promoted_page pp
      LEFT JOIN LATERAL (
        SELECT ump_s.pin_id, ump_s.image_signature
        FROM universal_master_pins ump_s
        WHERE (pp.pin_id IS NULL OR BTRIM(pp.pin_id) = '')
          AND pp.image_signature IS NOT NULL
          AND ${liveSigPinSql}
          AND ump_s.image_signature IS NOT NULL
          AND ump_s.image_signature = pp.image_signature
        ORDER BY ump_s.save_count DESC NULLS LAST
        LIMIT 1
      ) ump_sig ON TRUE
    ),
    promoted_pin_ids AS (
      SELECT DISTINCT resolved_pin_id AS pin_id
      FROM resolved_promoted
      WHERE resolved_pin_id IS NOT NULL AND resolved_pin_id ~ '^[0-9]{10,30}$'
    ),
    ${anchorsCteSql}
    SELECT
      kspp.workspace_id, kspp.keyword_id, ${kwSelectSql}
      kspp.creative_key,
      kspp.ad_identity_key, kspp.resolved_pin_id AS pin_id,
      COALESCE(NULLIF(kspp.image_signature, ''), ump.image_signature, kspp.sig_matched_image_signature) AS image_signature,
      kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot,
      kspp.ad_seen_count, kspp.is_active_latest,
      kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
      kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
      kspp.metadata, kspp.first_seen_at, kspp.last_seen_at,
      ump.pin_id AS ump_pin_id,
      kspp.sig_matched_pin_id,
      hd.has_dossier,
      CASE WHEN hd.has_dossier THEN ump.save_count ELSE NULL END AS save_count,
      CASE WHEN hd.has_dossier THEN ump.repin_count ELSE NULL END AS repin_count,
      CASE WHEN hd.has_dossier THEN ws_vel.daily_save_velocity ELSE NULL END AS daily_save_velocity,
      CASE WHEN hd.has_dossier THEN ws_vel.daily_repin_velocity ELSE NULL END AS daily_repin_velocity,
      CASE WHEN hd.has_dossier THEN ws_vel.delta_saves_24h ELSE NULL END AS delta_saves_24h,
      CASE WHEN hd.has_dossier THEN ws_vel.delta_repins_24h ELSE NULL END AS delta_repins_24h
    FROM resolved_promoted kspp
    LEFT JOIN universal_master_pins ump ON kspp.resolved_pin_id IS NOT NULL AND ump.pin_id = kspp.resolved_pin_id
    LEFT JOIN ws_pin_anchors pa ON kspp.resolved_pin_id IS NOT NULL AND pa.pin_id = kspp.resolved_pin_id
    CROSS JOIN LATERAL (SELECT ${hasDossierSql} AS has_dossier) hd
    ${wsVelLateralSql}
    ORDER BY ${orderBySql};
  `;
}

function buildGroupedCreativeAggColsSql(sql, { includeKeywordCols = false } = {}) {
  const rankExpr = sql`ORDER BY (sr.pin_id IS NOT NULL) DESC, sr.is_active_latest DESC, sr.ad_seen_count DESC, sr.best_slot ASC NULLS LAST, sr.last_seen_at DESC`;
  const kwCols = includeKeywordCols
    ? sql`
      (ARRAY_AGG(sr.keyword ${rankExpr}))[1] AS keyword,
      COALESCE(ARRAY_REMOVE(ARRAY_AGG(DISTINCT NULLIF(BTRIM(sr.keyword), '') ORDER BY NULLIF(BTRIM(sr.keyword), '')), NULL), ARRAY[]::text[]) AS matched_keywords,`
    : sql``;
  return sql`
    sr.creative_key,
    (ARRAY_AGG(sr.workspace_id ${rankExpr}))[1] AS workspace_id,
    (ARRAY_AGG(sr.keyword_id ${rankExpr}))[1] AS keyword_id,
    ${kwCols}
    (ARRAY_AGG(sr.ad_identity_key ${rankExpr}))[1] AS ad_identity_key,
    (ARRAY_AGG(sr.pin_id) FILTER (WHERE NULLIF(BTRIM(sr.pin_id), '') IS NOT NULL))[1] AS pin_id,
    (ARRAY_AGG(sr.image_signature) FILTER (WHERE NULLIF(BTRIM(sr.image_signature), '') IS NOT NULL))[1] AS image_signature,
    MIN(sr.last_auth_slot) AS last_auth_slot,
    MIN(sr.last_guest_slot) AS last_guest_slot,
    MIN(sr.best_slot) AS best_slot,
    SUM(COALESCE(sr.ad_seen_count, 1))::int AS ad_seen_count,
    BOOL_OR(sr.is_active_latest) AS is_active_latest,
    (ARRAY_AGG(sr.advertiser_name) FILTER (WHERE NULLIF(BTRIM(sr.advertiser_name), '') IS NOT NULL))[1] AS advertiser_name,
    (ARRAY_AGG(sr.promoter_username) FILTER (WHERE NULLIF(BTRIM(sr.promoter_username), '') IS NOT NULL))[1] AS promoter_username,
    (ARRAY_AGG(sr.ad_match_reason ${rankExpr}))[1] AS ad_match_reason,
    (ARRAY_AGG(sr.title) FILTER (WHERE NULLIF(BTRIM(sr.title), '') IS NOT NULL))[1] AS title,
    (ARRAY_AGG(sr.domain) FILTER (WHERE NULLIF(BTRIM(sr.domain), '') IS NOT NULL))[1] AS domain,
    (ARRAY_AGG(sr.clean_domain) FILTER (WHERE NULLIF(BTRIM(sr.clean_domain), '') IS NOT NULL))[1] AS clean_domain,
    (ARRAY_AGG(sr.destination_url) FILTER (WHERE NULLIF(BTRIM(sr.destination_url), '') IS NOT NULL))[1] AS destination_url,
    (ARRAY_AGG(sr.image_url) FILTER (WHERE NULLIF(BTRIM(sr.image_url), '') IS NOT NULL))[1] AS image_url,
    (ARRAY_AGG(sr.dominant_color) FILTER (WHERE NULLIF(BTRIM(sr.dominant_color), '') IS NOT NULL))[1] AS dominant_color,
    (ARRAY_AGG(sr.metadata ${rankExpr}))[1] AS metadata,
    MIN(sr.first_seen_at) AS first_seen_at,
    MAX(sr.last_seen_at) AS last_seen_at
  `;
}

export async function listKeywordPromotedPins(sql, keywordId, { workspaceId = null, activeOnly = false, limit = 100 } = {}) {
  const kid = Number(keywordId);
  if (!Number.isInteger(kid) || kid <= 0) return { keyword_id: kid, total: 0, active_count: 0, promoted_pins: [] };
  if (workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const lim = Math.max(1, Math.min(250, Number(limit) || 100));
  const orderBySql = sql`kspp.is_active_latest DESC, kspp.best_slot ASC NULLS LAST, kspp.ad_seen_count DESC, kspp.last_seen_at DESC`;
  const creativeKeySql = promotedCreativeKeySql(sql, 'kspp');
  const aggColsSql = buildGroupedCreativeAggColsSql(sql, { includeKeywordCols: false });

  const rows = await queryPromotedPinsPage(sql, {
    wid,
    orderBySql,
    pageCteSql: sql`
      SELECT ${aggColsSql}
      FROM (
        SELECT kspp.*, ${creativeKeySql} AS creative_key
        FROM keyword_serp_promoted_pins kspp
        WHERE kspp.workspace_id = ${wid}
          AND kspp.keyword_id = ${kid}
          AND (${Boolean(activeOnly)} = FALSE OR kspp.is_active_latest = TRUE)
      ) sr
      GROUP BY sr.creative_key
      ORDER BY is_active_latest DESC, best_slot ASC NULLS LAST, ad_seen_count DESC, last_seen_at DESC
      LIMIT ${lim}`
  });

  const promotedPins = (rows || []).map(sanitizePromotedRow);
  return {
    keyword_id: kid,
    total: promotedPins.length,
    active_count: promotedPins.filter((r) => r.is_active_latest).length,
    promoted_pins: promotedPins
  };
}

function resolvePromotedOrderSql(sql, sort) {
  const s = String(sort || 'active').toLowerCase().trim();
  if (s === 'seen') return sql`kspp.ad_seen_count DESC, kspp.is_active_latest DESC, kspp.best_slot ASC NULLS LAST`;
  if (s === 'slot') return sql`kspp.best_slot ASC NULLS LAST, kspp.ad_seen_count DESC, kspp.is_active_latest DESC`;
  if (s === 'recent') return sql`kspp.last_seen_at DESC, kspp.is_active_latest DESC`;
  return sql`kspp.is_active_latest DESC, kspp.ad_seen_count DESC, kspp.best_slot ASC NULLS LAST, kspp.last_seen_at DESC`;
}

export async function listFolderPromotedPins(sql, folderId, {
  workspaceId = null, activeOnly = false, page = 1, pageSize = null, limit = null,
  q = '', domain = '', keyword = '', sort = 'active', verifiedFolder = null
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  const rawPageSize = pageSize ?? limit ?? 10;
  const safeSize = [10, 25, 50].includes(Number(rawPageSize))
    ? Number(rawPageSize)
    : Math.max(1, Math.min(200, Number(rawPageSize) || 10));
  let safePage = Math.max(1, Math.trunc(Number(page) || 1));
  const cleanQ = String(q || '').trim().toLowerCase();
  const qLike = cleanQ ? `%${escapeSqlWildcards(cleanQ)}%` : '';
  const cleanDomainFilter = String(domain || '').trim().toLowerCase();
  const cleanKeywordFilter = String(keyword || '').trim().toLowerCase();
  const orderBySql = resolvePromotedOrderSql(sql, sort);
  const creativeKeySql = promotedCreativeKeySql(sql, 'kspp');
  const aggColsSql = buildGroupedCreativeAggColsSql(sql, { includeKeywordCols: true });

  const buildScopedAdsCteSql = () => sql`
    scoped_raw AS (
      SELECT
        kspp.workspace_id, kspp.keyword_id, tk.keyword,
        kspp.ad_identity_key, kspp.pin_id, kspp.image_signature,
        kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot,
        kspp.ad_seen_count, kspp.is_active_latest,
        kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
        kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
        kspp.metadata, kspp.first_seen_at, kspp.last_seen_at,
        ${creativeKeySql} AS creative_key
      FROM keyword_folder_items kfi
      JOIN keyword_serp_promoted_pins kspp
        ON kspp.workspace_id = kfi.workspace_id
       AND kspp.keyword_id = kfi.keyword_id
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid}
        AND kfi.workspace_id = ${wid}
        AND (${Boolean(activeOnly)} = FALSE OR kspp.is_active_latest = TRUE)
    ),
    deduped_ads AS (
      SELECT ${aggColsSql}
      FROM scoped_raw sr
      GROUP BY sr.creative_key
    ),
    filtered_ads AS (
      SELECT *
      FROM deduped_ads da
      WHERE (${qLike} = '' OR (
        COALESCE(da.title, '') ILIKE ${qLike} ESCAPE '\\'
        OR COALESCE(da.advertiser_name, '') ILIKE ${qLike} ESCAPE '\\'
        OR COALESCE(da.promoter_username, '') ILIKE ${qLike} ESCAPE '\\'
        OR COALESCE(da.clean_domain, da.domain, '') ILIKE ${qLike} ESCAPE '\\'
        OR COALESCE(da.keyword, '') ILIKE ${qLike} ESCAPE '\\'
        OR COALESCE(da.pin_id, '') ILIKE ${qLike} ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM UNNEST(COALESCE(da.matched_keywords, ARRAY[]::text[])) mk WHERE mk ILIKE ${qLike} ESCAPE '\\')
      ))
      AND (${cleanDomainFilter} = '' OR LOWER(COALESCE(da.clean_domain, da.domain, '')) = ${cleanDomainFilter})
      AND (${cleanKeywordFilter} = '' OR EXISTS (SELECT 1 FROM UNNEST(COALESCE(da.matched_keywords, ARRAY[]::text[])) mk WHERE LOWER(mk) = ${cleanKeywordFilter}))
    )`;

  const summaryRows = await sql`
    WITH ${buildScopedAdsCteSql()}
    SELECT
      (SELECT COUNT(*)::int FROM deduped_ads) AS unfiltered_total,
      (SELECT COUNT(*) FILTER (WHERE is_active_latest = TRUE)::int FROM deduped_ads) AS active_count,
      (SELECT COUNT(DISTINCT NULLIF(LOWER(COALESCE(NULLIF(clean_domain, ''), NULLIF(advertiser_name, ''), NULLIF(promoter_username, ''), '')), ''))::int FROM deduped_ads) AS unique_advertisers,
      (SELECT COUNT(DISTINCT keyword_id)::int FROM scoped_raw) AS keywords_with_ads,
      (SELECT COUNT(*)::int FROM filtered_ads) AS filtered_total,
      (SELECT COALESCE(ARRAY_AGG(DISTINCT NULLIF(LOWER(COALESCE(NULLIF(clean_domain, ''), domain, '')), '') ORDER BY NULLIF(LOWER(COALESCE(NULLIF(clean_domain, ''), domain, '')), '')), ARRAY[]::text[]) FROM deduped_ads) AS domain_options,
      (SELECT COALESCE(ARRAY_AGG(DISTINCT keyword ORDER BY keyword), ARRAY[]::text[]) FROM scoped_raw WHERE COALESCE(keyword, '') <> '') AS keyword_options;
  `;
  const summary = summaryRows?.[0] || {};
  const filteredTotal = Number(summary.filtered_total || 0);
  const totalPages = Math.max(1, Math.ceil(filteredTotal / safeSize));
  if (safePage > totalPages) safePage = totalPages;
  const offset = (safePage - 1) * safeSize;

  const rows = filteredTotal > 0 ? await queryPromotedPinsPage(sql, {
    wid,
    includeKeywordCols: true,
    orderBySql,
    pageCteSql: sql`
      WITH ${buildScopedAdsCteSql()}
      SELECT
        kspp.workspace_id, kspp.keyword_id, kspp.keyword, kspp.matched_keywords, kspp.creative_key,
        kspp.ad_identity_key, kspp.pin_id, kspp.image_signature,
        kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot,
        kspp.ad_seen_count, kspp.is_active_latest,
        kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
        kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
        kspp.metadata, kspp.first_seen_at, kspp.last_seen_at
      FROM filtered_ads kspp
      ORDER BY ${orderBySql}
      LIMIT ${safeSize} OFFSET ${offset}`
  }) : [];

  const promotedPins = (rows || []).map((r) => ({
    ...sanitizePromotedRow(r),
    keyword: r.keyword != null ? decodeHtmlEntities(String(r.keyword)) : ''
  }));
  const domainOptions = (Array.isArray(summary.domain_options) ? summary.domain_options : []).filter(Boolean);
  const keywordOptions = (Array.isArray(summary.keyword_options) ? summary.keyword_options : []).map((k) => decodeHtmlEntities(String(k || ''))).filter(Boolean);
  return {
    folder_id: fid,
    total: filteredTotal,
    unfiltered_total: Number(summary.unfiltered_total || 0),
    active_count: Number(summary.active_count || 0),
    unique_advertisers: Number(summary.unique_advertisers || 0),
    keywords_with_ads: Number(summary.keywords_with_ads || 0),
    domain_options: domainOptions,
    keyword_options: keywordOptions,
    pagination: {
      page: safePage,
      page_size: safeSize,
      total_items: filteredTotal,
      total_pages: totalPages
    },
    promoted_pins: promotedPins
  };
}
