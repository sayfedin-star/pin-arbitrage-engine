/**
 * src/modules/keywords/serp-promoted-query-helpers.mjs
 *
 * Pure SQL fragment & wire-row builders for Promoted / Sponsored Ad reads (`<= 418 NL`, 0 SCCs).
 * Extracted from `serp-promoted-queries.mjs`. Every per-row zero-404 flag (`has_dossier`,
 * K2 advertiser `has_creator_studio`, scoped `has_domain_dossier`) is computed INLINE inside the
 * caller's single SQL pass (`S-02`) — never by a follow-up query.
 */

import { toNullableNumber } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  decodeWireTextOnce,
  escapeRawHtmlTags,
  hasDangerousExecutableUriScheme,
  sanitizeHttpUrl,
  sanitizeWireMetadata
} from '../../domain/wire-sanitizer.mjs';
import { cleanPromotedDestinationUrl } from './displaced-helpers.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { creatorAttributionFlagsSql } from '../workspaces/entity-status-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const IMAGE_SIG_HEX_RE = /^[0-9a-f]{32}$/i;
const CTRL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const CREATOR_PROFILE_STATUSES = new Set(['active', 'personal', 'removed_404']);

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

export function sanitizePromotedText(raw) {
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
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk_p WHERE wk_p.workspace_id = ${wid} AND wk_p.keyword_id = ksp_p.keyword_id)
            OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_p JOIN keyword_folders kf_p ON kf_p.id = kfi_p.folder_id WHERE kfi_p.keyword_id = ksp_p.keyword_id AND kfi_p.workspace_id = ${wid} AND kf_p.workspace_id = ${wid})
          )
      )
      OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs_p WHERE cpgs_p.workspace_id = ${wid} AND cpgs_p.seed_pin_id = ump.pin_id AND cpgs_p.status = 'crawled')
      OR EXISTS (SELECT 1 FROM competitor_seed_pins csp_p WHERE csp_p.workspace_id = ${wid} AND csp_p.pin_id = ump.pin_id)
    )
  )`;
}

/**
 * Inline zero-404 Domain Dossier gate for the advertiser domain (`dk.dom_key`).
 * Folder scope (`fid`) mirrors the campaign-scoped Domain Dossier route: `folder_pinned_domains`
 * OR a live organic pin in the K1 folder membership CTE `folder_member_pins`. Workspace scope mirrors
 * `queryIsDomainAllowedInWorkspace` (domain watchlist, any pinned folder domain, or a live organic pin
 * owned by the workspace through watchlist / campaign / SERP / newborn / creator-tracked surfaces).
 */
function buildPromotedDomainDossierSql(sql, { wid, fid = null }) {
  const liveSql = liveMasterPinPredicateSql(sql, 'ump_d');
  if (fid) {
    return sql`(dk.dom_key IS NOT NULL AND (
      EXISTS (SELECT 1 FROM folder_pinned_domains fpd_d WHERE fpd_d.workspace_id = ${wid} AND fpd_d.folder_id = ${fid} AND fpd_d.domain = dk.dom_key)
      OR EXISTS (
        SELECT 1 FROM folder_member_pins fm_d JOIN universal_master_pins ump_d ON ump_d.pin_id = fm_d.pin_id
        WHERE ump_d.clean_domain = dk.dom_key AND ${liveSql} AND ump_d.deleted_at IS NULL
      )
    ))`;
  }
  return sql`(dk.dom_key IS NOT NULL AND (
    EXISTS (SELECT 1 FROM workspace_watchlist ww_d WHERE ww_d.workspace_id = ${wid} AND ww_d.entity_type = 'domain' AND ww_d.entity_key = dk.dom_key)
    OR EXISTS (SELECT 1 FROM folder_pinned_domains fpd_d JOIN keyword_folders kf_d ON kf_d.id = fpd_d.folder_id WHERE kf_d.workspace_id = ${wid} AND fpd_d.domain = dk.dom_key)
    OR EXISTS (
      SELECT 1 FROM universal_master_pins ump_d
      WHERE ump_d.clean_domain = dk.dom_key AND ${liveSql} AND ump_d.deleted_at IS NULL
        AND (
          EXISTS (SELECT 1 FROM workspace_watchlist ww_dp WHERE ww_dp.workspace_id = ${wid} AND ww_dp.entity_type = 'pin' AND ww_dp.entity_key = ump_d.pin_id)
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_d WHERE ctp_d.workspace_id = ${wid} AND ctp_d.pin_id = ump_d.pin_id AND ctp_d.is_active = TRUE)
          OR EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp_d
            WHERE ksp_d.workspace_id = ${wid} AND ksp_d.pin_id = ump_d.pin_id
              AND (
                EXISTS (SELECT 1 FROM keyword_folder_items kfi_d JOIN keyword_folders kfk_d ON kfk_d.id = kfi_d.folder_id WHERE kfi_d.keyword_id = ksp_d.keyword_id AND kfk_d.workspace_id = ${wid})
                OR EXISTS (SELECT 1 FROM workspace_keywords wk_d WHERE wk_d.workspace_id = ${wid} AND wk_d.keyword_id = ksp_d.keyword_id)
              )
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_d WHERE kip_d.workspace_id = ${wid} AND kip_d.keyword_id = ksp_d.keyword_id AND kip_d.pin_id = ksp_d.pin_id)
          )
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_d WHERE wnp_d.workspace_id = ${wid} AND wnp_d.pin_id = ump_d.pin_id AND COALESCE(wnp_d.stage, '') <> 'discarded')
          OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_d WHERE wctp_d.workspace_id = ${wid} AND wctp_d.pin_id = ump_d.pin_id AND wctp_d.is_active = TRUE)
        )
    )
  ))`;
}

function resolveAdvertiserAttribution(row, promoterUsername) {
  const attr = (row.advertiser_attr && typeof row.advertiser_attr === 'object' && !Array.isArray(row.advertiser_attr)) ? row.advertiser_attr : null;
  const rawStatus = attr ? attr.profile_status : row.profile_status;
  const profileStatus = promoterUsername && CREATOR_PROFILE_STATUSES.has(rawStatus) ? rawStatus : null;
  const hasStudio = attr
    ? Boolean(promoterUsername && attr.has_creator_studio === true && profileStatus === 'active')
    : Boolean(promoterUsername && row.has_creator_studio === true && profileStatus !== 'personal' && profileStatus !== 'removed_404');
  return {
    has_creator_studio: hasStudio,
    profile_status: profileStatus
  };
}

export function sanitizePromotedRow(r) {
  const row = (r && typeof r === 'object') ? r : {};
  const rawCandidatePinId = row.pin_id || row.sig_matched_pin_id || null;
  const cleanPinId = rawCandidatePinId && /^\d{10,30}$/.test(String(rawCandidatePinId).trim()) ? String(rawCandidatePinId).trim() : null;
  const hasDossier = Boolean(cleanPinId && (row.has_dossier === true || (row.has_dossier === undefined && Boolean(row.ump_pin_id))));
  const safeDest = row.destination_url ? (cleanPromotedDestinationUrl(row.destination_url) || '') : '';
  const externalHref = cleanPinId ? `https://www.pinterest.com/pin/${cleanPinId}/` : (safeDest || null);
  const safeCreativeKey = sanitizePromotedKey(row.creative_key);
  const safeCleanDomain = normalizeExternalDomain(row.clean_domain) || normalizeExternalDomain(row.domain) || '';
  const safeDomain = normalizeExternalDomain(row.domain) || safeCleanDomain || '';
  const rawSig = typeof row.image_signature === 'string' ? row.image_signature.trim() : '';
  const matchedKeywords = Array.isArray(row.matched_keywords)
    ? row.matched_keywords.map((k) => sanitizePromotedText(String(k || '').trim())).filter(Boolean)
    : (row.keyword ? [sanitizePromotedText(String(row.keyword || '').trim())].filter(Boolean) : []);
  const safeMeta = row.metadata != null ? sanitizeWireMetadata(row.metadata, { fallback: {} }) : {};
  const promoterUsername = row.promoter_username != null ? (normalizePinterestUsername(row.promoter_username) || null) : null;
  const creatorAttribution = resolveAdvertiserAttribution(row, promoterUsername);

  return {
    ...(row.workspace_id != null ? { workspace_id: Number(row.workspace_id) } : {}),
    ...(row.keyword_id != null ? { keyword_id: Number(row.keyword_id) } : {}),
    ...(safeCreativeKey ? { creative_key: safeCreativeKey } : {}),
    ad_identity_key: sanitizePromotedKey(row.ad_identity_key),
    ...(Array.isArray(row.matched_keywords) || row.keyword ? { matched_keywords: matchedKeywords } : {}),
    matched_keywords_count: row.matched_keywords_count != null
      ? Math.max(matchedKeywords.length, Number(row.matched_keywords_count) || 0)
      : matchedKeywords.length,
    pin_id: cleanPinId,
    image_signature: IMAGE_SIG_HEX_RE.test(rawSig) ? rawSig.toLowerCase() : null,
    ad_match_reason_raw: row.ad_match_reason != null ? sanitizePromotedText(row.ad_match_reason) : null,
    ad_match_reason: formatAdMatchReasonLabel(row.ad_match_reason),
    title: sanitizePromotedText(row.title),
    advertiser_name: sanitizePromotedText(row.advertiser_name),
    promoter_username: promoterUsername,
    has_creator_studio: creatorAttribution.has_creator_studio,
    creator_attribution: creatorAttribution,
    domain: safeDomain,
    clean_domain: safeCleanDomain,
    has_domain_dossier: Boolean(safeCleanDomain && row.has_domain_dossier === true),
    destination_url: safeDest,
    image_url: row.image_url ? (sanitizeHttpUrl(toSafePrimitiveString(row.image_url)) || '') : '',
    dominant_color: sanitizeDominantColor(row.dominant_color),
    metadata: (safeMeta && typeof safeMeta === 'object' && !Array.isArray(safeMeta)) ? safeMeta : {},
    first_seen_at: serializeTimestamp(row.first_seen_at),
    last_seen_at: serializeTimestamp(row.last_seen_at),
    ad_seen_count: Number(row.ad_seen_count || 1),
    ...(row.total_ad_sightings != null ? { total_ad_sightings: Number(row.total_ad_sightings) } : {}),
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

export function buildResolvedPromotedCtesSql(sql, wid, { fid = null } = {}) {
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid, pinIdsCteName: 'promoted_pin_ids', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors'
  });
  const liveSigPinSql = liveMasterPinPredicateSql(sql, 'ump_s');
  const folderMemberCteSql = fid
    ? sql`,
    folder_member_pins AS MATERIALIZED (
      SELECT DISTINCT m.pin_id
      FROM (${buildCampaignPinMembershipUnionSql(sql, {
        fid, wid, surface: 'all', includeRelated: true, includeTrackedSearch: true
      })}) m
    )`
    : sql``;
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
    ${anchorsCteSql}${folderMemberCteSql}`;
}

export function buildResolvedPromotedSelectBodySql(sql, { wid, fid = null, includeKeywordCols = false, includePageOrd = false, orderBySql = null }) {
  const wsVelLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel'
  });
  const hasDossierSql = buildPromotedHasDossierSql(sql, wid);
  const advertiserAttrSql = creatorAttributionFlagsSql(sql, { workspaceId: wid, folderId: fid, cpAlias: null, usernameExpr: 'kspp.promoter_username' });
  const domainDossierSql = buildPromotedDomainDossierSql(sql, { wid, fid });
  const kwSelectSql = includeKeywordCols ? sql`kspp.keyword, kspp.matched_keywords,` : sql``;
  const pageOrdSql = includePageOrd && orderBySql
    ? sql`ROW_NUMBER() OVER (ORDER BY ${orderBySql}, kspp.creative_key ASC)::int AS _page_ord,`
    : sql``;
  return sql`
    SELECT ${pageOrdSql} kspp.workspace_id, kspp.keyword_id, ${kwSelectSql} kspp.creative_key,
      kspp.ad_identity_key, kspp.resolved_pin_id AS pin_id,
      COALESCE(NULLIF(kspp.image_signature, ''), ump.image_signature, kspp.sig_matched_image_signature) AS image_signature,
      kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot, kspp.ad_seen_count, kspp.total_ad_sightings,
      kspp.matched_keywords_count, kspp.is_active_latest,
      kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
      kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
      kspp.metadata, kspp.first_seen_at, kspp.last_seen_at,
      ump.pin_id AS ump_pin_id, kspp.sig_matched_pin_id, hd.has_dossier,
      adv.advertiser_attr, dd.has_domain_dossier,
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
    CROSS JOIN LATERAL (SELECT ${advertiserAttrSql} AS advertiser_attr) adv
    CROSS JOIN LATERAL (
      SELECT CASE WHEN dl.d LIKE 'www.%' THEN NULLIF(SUBSTRING(dl.d FROM 5), '') ELSE dl.d END AS dom_key
      FROM (SELECT NULLIF(LOWER(BTRIM(COALESCE(NULLIF(BTRIM(kspp.clean_domain), ''), kspp.domain, ''))), '') AS d) dl
    ) dk
    CROSS JOIN LATERAL (SELECT ${domainDossierSql} AS has_domain_dossier) dd
    ${wsVelLateralSql}`;
}

export function buildGroupedCreativeAggColsSql(sql, { includeKeywordCols = false } = {}) {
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
    MAX(COALESCE(sr.ad_seen_count, 1))::int AS ad_seen_count,
    SUM(COALESCE(sr.ad_seen_count, 1))::int AS total_ad_sightings,
    COUNT(DISTINCT sr.keyword_id)::int AS matched_keywords_count,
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
    MIN(sr.first_seen_at) AS first_seen_at, MAX(sr.last_seen_at) AS last_seen_at`;
}

export function resolvePromotedOrderSql(sql, sort) {
  const s = String(sort || 'active').toLowerCase().trim();
  if (s === 'seen') return sql`kspp.ad_seen_count DESC, kspp.is_active_latest DESC, kspp.best_slot ASC NULLS LAST`;
  if (s === 'slot') return sql`kspp.best_slot ASC NULLS LAST, kspp.ad_seen_count DESC, kspp.is_active_latest DESC`;
  if (s === 'recent') return sql`kspp.last_seen_at DESC, kspp.is_active_latest DESC`;
  return sql`kspp.is_active_latest DESC, kspp.ad_seen_count DESC, kspp.best_slot ASC NULLS LAST, kspp.last_seen_at DESC`;
}
