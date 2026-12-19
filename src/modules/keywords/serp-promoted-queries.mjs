/**
 * src/modules/keywords/serp-promoted-queries.mjs
 *
 * Promoted / Sponsored Ad Read & Campaign Aggregation Queries (`<= 418 NL`, 0 SCCs).
 * Single-pass SQL `listFolderPromotedPins` (`S-02`), strict allowlist wire projection
 * closing stored-XSS `...rest` / `metadata` leaks (`R2-S4-P1-8`), `GROUP BY creative_key`
 * deduplication, `matched_keywords` aggregation, and `ump_sig` live lateral resolution.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  decodeWireTextOnce,
  escapeRawHtmlTags,
  hasDangerousExecutableUriScheme,
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizeWireMetadata
} from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { promotedCreativeKeySql } from '../workspaces/campaign-scope-sql.mjs';
import { assertKeywordInWorkspace } from './displaced-and-tombstones.mjs';

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const IMAGE_SIG_HEX_RE = /^[0-9a-f]{32}$/i;
const CTRL_CHARS_RE = /[\u0000-\u001F\u007F]/;

const AD_MATCH_REASON_LABELS = Object.freeze({
  '1': 'Promoted Ad', '2': 'Sponsored Pin', '3': 'Shopping Ad',
  promoted: 'Promoted Ad', sponsored: 'Sponsored Pin', shopping_ad: 'Shopping Ad',
  shopping: 'Shopping Ad', carousel: 'Carousel Ad', video_ad: 'Video Ad',
  serp_ad: 'SERP Ad', domain_match: 'Domain Match'
});

function sanitizePromotedKey(raw) {
  const s = toSafePrimitiveString(raw).trim();
  if (!s || CTRL_CHARS_RE.test(s) || hasDangerousExecutableUriScheme(s)) return null;
  const escaped = escapeRawHtmlTags(decodeWireTextOnce(s));
  return (!escaped || hasDangerousExecutableUriScheme(escaped)) ? null : escaped.slice(0, 200);
}

function sanitizePromotedText(raw) {
  if (raw === null || raw === undefined) return null;
  const s = toSafePrimitiveString(raw);
  return hasDangerousExecutableUriScheme(s) ? '' : decodeWireTextOnce(s);
}

function sanitizeDominantColor(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function serializeTimestamp(raw) {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.toISOString() : null;
  const s = toSafePrimitiveString(raw).trim();
  return (!s || CTRL_CHARS_RE.test(s) || hasDangerousExecutableUriScheme(s)) ? null : escapeRawHtmlTags(s);
}

export function formatAdMatchReasonLabel(raw) {
  const s = toSafePrimitiveString(raw).trim();
  if (!s || hasDangerousExecutableUriScheme(s)) return 'Promoted Ad';
  const key = s.toLowerCase();
  if (AD_MATCH_REASON_LABELS[key]) return AD_MATCH_REASON_LABELS[key];
  if (/^\d+$/.test(s)) return 'Promoted Ad';
  return decodeWireTextOnce(s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()));
}

function buildPromotedHasDossierSql(sql, wid) {
  return sql`(
    ump.pin_id IS NOT NULL AND kspp.resolved_pin_id IS NOT NULL AND kspp.resolved_pin_id ~ '^[0-9]{10,30}$'
    AND (
      EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_p WHERE ctp_p.workspace_id = ${wid} AND ctp_p.pin_id = ump.pin_id AND ctp_p.is_active = TRUE)
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww_p WHERE ww_p.workspace_id = ${wid} AND ww_p.entity_type = 'pin' AND ww_p.entity_key = ump.pin_id)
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
  const row = (r && typeof r === 'object') ? r : {};
  const rawCandidatePinId = row.pin_id || row.sig_matched_pin_id || null;
  const cleanPinId = rawCandidatePinId && /^\d{10,30}$/.test(String(rawCandidatePinId).trim()) ? String(rawCandidatePinId).trim() : null;
  const hasDossier = Boolean(cleanPinId && (row.has_dossier === true || (row.has_dossier === undefined && Boolean(row.ump_pin_id))));
  const safeDest = row.destination_url ? (sanitizeDestinationUrl(toSafePrimitiveString(row.destination_url)) || '') : '';
  const externalHref = cleanPinId ? `https://www.pinterest.com/pin/${cleanPinId}/` : (safeDest || null);
  const safeCreativeKey = sanitizePromotedKey(row.creative_key);
  const safeCleanDomain = normalizeExternalDomain(row.clean_domain) || normalizeExternalDomain(row.domain) || '';
  const safeDomain = normalizeExternalDomain(row.domain) || safeCleanDomain || '';
  const rawSig = typeof row.image_signature === 'string' ? row.image_signature.trim() : '';
  const matchedKeywords = Array.isArray(row.matched_keywords)
    ? row.matched_keywords.map((k) => sanitizePromotedText(String(k || '').trim())).filter(Boolean)
    : (row.keyword ? [sanitizePromotedText(String(row.keyword || '').trim())].filter(Boolean) : []);
  const safeMeta = row.metadata != null ? sanitizeWireMetadata(row.metadata, { fallback: {} }) : {};

  return {
    ...(row.workspace_id != null ? { workspace_id: Number(row.workspace_id) } : {}),
    ...(row.keyword_id != null ? { keyword_id: Number(row.keyword_id) } : {}),
    ...(safeCreativeKey ? { creative_key: safeCreativeKey } : {}),
    ad_identity_key: sanitizePromotedKey(row.ad_identity_key),
    ...(Array.isArray(row.matched_keywords) || row.keyword ? { matched_keywords: matchedKeywords } : {}),
    pin_id: cleanPinId,
    image_signature: IMAGE_SIG_HEX_RE.test(rawSig) ? rawSig.toLowerCase() : null,
    ad_match_reason_raw: row.ad_match_reason != null ? sanitizePromotedText(row.ad_match_reason) : null,
    ad_match_reason: formatAdMatchReasonLabel(row.ad_match_reason),
    title: sanitizePromotedText(row.title),
    advertiser_name: sanitizePromotedText(row.advertiser_name),
    promoter_username: row.promoter_username != null ? (normalizePinterestUsername(row.promoter_username) || null) : null,
    domain: safeDomain,
    clean_domain: safeCleanDomain,
    destination_url: safeDest,
    image_url: row.image_url ? (sanitizeHttpUrl(toSafePrimitiveString(row.image_url)) || '') : '',
    dominant_color: sanitizeDominantColor(row.dominant_color),
    metadata: (safeMeta && typeof safeMeta === 'object' && !Array.isArray(safeMeta)) ? safeMeta : {},
    first_seen_at: serializeTimestamp(row.first_seen_at),
    last_seen_at: serializeTimestamp(row.last_seen_at),
    ad_seen_count: Number(row.ad_seen_count || 1),
    last_auth_slot: row.last_auth_slot != null ? Number(row.last_auth_slot) : null,
    last_guest_slot: row.last_guest_slot != null ? Number(row.last_guest_slot) : null,
    best_slot: row.best_slot != null ? Number(row.best_slot) : null,
    is_active_latest: Boolean(row.is_active_latest),
    has_dossier: hasDossier,
    save_count: hasDossier ? toNullableNumber(row.save_count) : null,
    repin_count: hasDossier ? toNullableNumber(row.repin_count) : null,
    daily_save_velocity: hasDossier ? toNullableNumber(row.daily_save_velocity) : null,
    daily_repin_velocity: hasDossier ? toNullableNumber(row.daily_repin_velocity) : null,
    delta_saves_24h: hasDossier ? toNullableNumber(row.delta_saves_24h) : null,
    delta_repins_24h: hasDossier ? toNullableNumber(row.delta_repins_24h) : null,
    internal_pin_href: hasDossier ? `/pin/${cleanPinId}` : null,
    external_href: externalHref
  };
}

function buildResolvedPromotedCtesSql(sql, wid) {
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid, pinIdsCteName: 'promoted_pin_ids', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors'
  });
  const liveSigPinSql = liveMasterPinPredicateSql(sql, 'ump_s');
  return sql`
    resolved_promoted AS MATERIALIZED (
      SELECT pp.*, COALESCE(NULLIF(BTRIM(pp.pin_id), ''), ump_sig.pin_id) AS resolved_pin_id,
        ump_sig.pin_id AS sig_matched_pin_id, ump_sig.image_signature AS sig_matched_image_signature
      FROM promoted_page pp
      LEFT JOIN LATERAL (
        SELECT ump_s.pin_id, ump_s.image_signature FROM universal_master_pins ump_s
        WHERE (pp.pin_id IS NULL OR BTRIM(pp.pin_id) = '') AND pp.image_signature IS NOT NULL
          AND ${liveSigPinSql} AND ump_s.image_signature IS NOT NULL AND ump_s.image_signature = pp.image_signature
        ORDER BY ump_s.save_count DESC NULLS LAST LIMIT 1
      ) ump_sig ON TRUE
    ),
    promoted_pin_ids AS (
      SELECT DISTINCT resolved_pin_id AS pin_id FROM resolved_promoted
      WHERE resolved_pin_id IS NOT NULL AND resolved_pin_id ~ '^[0-9]{10,30}$'
    ),
    ${anchorsCteSql}`;
}

function buildResolvedPromotedSelectBodySql(sql, { wid, includeKeywordCols = false, includePageOrd = false, orderBySql = null }) {
  const wsVelLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel'
  });
  const hasDossierSql = buildPromotedHasDossierSql(sql, wid);
  const kwSelectSql = includeKeywordCols ? sql`kspp.keyword, kspp.matched_keywords,` : sql``;
  const pageOrdSql = includePageOrd && orderBySql
    ? sql`ROW_NUMBER() OVER (ORDER BY ${orderBySql}, kspp.creative_key ASC)::int AS _page_ord,`
    : sql``;
  return sql`
    SELECT ${pageOrdSql} kspp.workspace_id, kspp.keyword_id, ${kwSelectSql} kspp.creative_key,
      kspp.ad_identity_key, kspp.resolved_pin_id AS pin_id,
      COALESCE(NULLIF(kspp.image_signature, ''), ump.image_signature, kspp.sig_matched_image_signature) AS image_signature,
      kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot, kspp.ad_seen_count, kspp.is_active_latest,
      kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
      kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
      kspp.metadata, kspp.first_seen_at, kspp.last_seen_at,
      ump.pin_id AS ump_pin_id, kspp.sig_matched_pin_id, hd.has_dossier,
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
    ${wsVelLateralSql}`;
}

function buildGroupedCreativeAggColsSql(sql, { includeKeywordCols = false } = {}) {
  const rankExpr = sql`ORDER BY (sr.pin_id IS NOT NULL) DESC, sr.is_active_latest DESC, sr.ad_seen_count DESC, sr.best_slot ASC NULLS LAST, sr.last_seen_at DESC`;
  const kwCols = includeKeywordCols
    ? sql`(ARRAY_AGG(sr.keyword ${rankExpr}))[1] AS keyword,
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
    MIN(sr.last_auth_slot) AS last_auth_slot, MIN(sr.last_guest_slot) AS last_guest_slot, MIN(sr.best_slot) AS best_slot,
    SUM(COALESCE(sr.ad_seen_count, 1))::int AS ad_seen_count, BOOL_OR(sr.is_active_latest) AS is_active_latest,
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
    MIN(sr.first_seen_at) AS first_seen_at, MAX(sr.last_seen_at) AS last_seen_at`;
}

export async function listKeywordPromotedPins(sql, keywordId, { workspaceId = null, activeOnly = false, limit = 100 } = {}) {
  const kid = Number(keywordId);
  if (!Number.isInteger(kid) || kid <= 0) return { keyword_id: kid, total: 0, active_count: 0, promoted_pins: [] };
  if (workspaceId !== null && workspaceId !== undefined) await assertKeywordInWorkspace(sql, kid, workspaceId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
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
    ${buildResolvedPromotedCtesSql(sql, wid)}
    ${buildResolvedPromotedSelectBodySql(sql, { wid, includeKeywordCols: false })}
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
    : Math.max(1, Math.min(50, Number(rawPageSize) || 10));
  const safePage = Math.max(1, Math.trunc(Number(page) || 1));
  const cleanQ = String(q || '').trim().toLowerCase();
  const qLike = cleanQ ? `%${escapeSqlWildcards(cleanQ)}%` : '';
  const cleanDomainFilter = String(domain || '').trim().toLowerCase();
  const cleanKeywordFilter = String(keyword || '').trim().toLowerCase();
  const orderBySql = resolvePromotedOrderSql(sql, sort);
  const creativeKeySql = promotedCreativeKeySql(sql, 'kspp');
  const aggColsSql = buildGroupedCreativeAggColsSql(sql, { includeKeywordCols: true });

  // S-02: Single SQL pass materializing scoped_raw -> deduped_ads -> filtered_ads once for summary + page rows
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
    ads_summary AS (
      SELECT
        (SELECT COUNT(*)::int FROM deduped_ads) AS total_unfiltered,
        (SELECT COUNT(*) FILTER (WHERE is_active_latest = TRUE)::int FROM deduped_ads) AS total_active,
        (SELECT COUNT(DISTINCT NULLIF(LOWER(COALESCE(NULLIF(clean_domain, ''), NULLIF(advertiser_name, ''), NULLIF(promoter_username, ''), '')), ''))::int FROM deduped_ads) AS total_advertisers,
        (SELECT COUNT(DISTINCT keyword_id)::int FROM scoped_raw) AS total_keywords_with_ads,
        (SELECT COUNT(*)::int FROM filtered_ads) AS total_filtered,
        (SELECT COALESCE(ARRAY_AGG(DISTINCT NULLIF(LOWER(COALESCE(NULLIF(clean_domain, ''), domain, '')), '') ORDER BY NULLIF(LOWER(COALESCE(NULLIF(clean_domain, ''), domain, '')), '')), ARRAY[]::text[]) FROM deduped_ads) AS domain_options,
        (SELECT COALESCE(ARRAY_AGG(DISTINCT keyword ORDER BY keyword), ARRAY[]::text[]) FROM scoped_raw WHERE COALESCE(keyword, '') <> '') AS keyword_options
    ),
    clamped_page AS (
      SELECT GREATEST(1, LEAST(${safePage}::int, GREATEST(1, CEIL(GREATEST(total_filtered, 1)::numeric / ${safeSize}::numeric)::int)))::int AS effective_page
      FROM ads_summary
    ),
    promoted_page AS MATERIALIZED (
      SELECT kspp.workspace_id, kspp.keyword_id, kspp.keyword, kspp.matched_keywords, kspp.creative_key,
        kspp.ad_identity_key, kspp.pin_id, kspp.image_signature, kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot,
        kspp.ad_seen_count, kspp.is_active_latest, kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
        kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
        kspp.metadata, kspp.first_seen_at, kspp.last_seen_at
      FROM filtered_ads kspp
      ORDER BY ${orderBySql}, kspp.creative_key ASC
      LIMIT ${safeSize} OFFSET (((SELECT effective_page FROM clamped_page) - 1) * ${safeSize})
    ),
    ${buildResolvedPromotedCtesSql(sql, wid)},
    page_rows AS (${buildResolvedPromotedSelectBodySql(sql, { wid, includeKeywordCols: true, includePageOrd: true, orderBySql })})
    SELECT s.total_unfiltered, s.total_active, s.total_advertisers, s.total_keywords_with_ads,
      s.total_filtered, s.domain_options, s.keyword_options, cp.effective_page,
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
  const domainOptions = (Array.isArray(summary.domain_options) ? summary.domain_options : [])
    .map((d) => normalizeExternalDomain(d)).filter(Boolean);
  const keywordOptions = (Array.isArray(summary.keyword_options) ? summary.keyword_options : [])
    .map((k) => sanitizePromotedText(String(k || ''))).filter(Boolean);

  return {
    folder_id: fid,
    total: filteredTotal,
    unfiltered_total: summary.total_unfiltered !== undefined ? Number(summary.total_unfiltered || 0) : filteredTotal,
    active_count: summary.total_active !== undefined ? Number(summary.total_active || 0) : promotedPins.filter((r) => r.is_active_latest).length,
    unique_advertisers: Number(summary.total_advertisers || 0),
    keywords_with_ads: Number(summary.total_keywords_with_ads || 0),
    domain_options: domainOptions,
    keyword_options: keywordOptions,
    pagination: { page: effectivePage, page_size: safeSize, total_items: filteredTotal, total_pages: totalPages },
    promoted_pins: promotedPins
  };
}
