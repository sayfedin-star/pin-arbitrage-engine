/**
 * src/modules/keywords/serp-promoted-store.mjs
 *
 * Workspace-scoped Page-1 Promoted / Sponsored Ad Persistence & Query Service
 * (`keyword_serp_promoted_pins`, `< 260 LOC`).
 * Keeps paid ad telemetry completely isolated from organic SERP rank math.
 */

import { jsonbParam } from '../../db/client.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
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

function formatAdMatchReasonLabel(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 'Promoted Ad';
  const key = s.toLowerCase();
  if (AD_MATCH_REASON_LABELS[key]) return AD_MATCH_REASON_LABELS[key];
  if (/^\d+$/.test(s)) return 'Promoted Ad';
  return s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

/**
 * Unifies Auth + Guest Page-1 promoted records so the same ad seen across both modes
 * merges onto a single `ad_identity_key` (preferring numeric `pin_id` over `sig:<32hex>`).
 */
function mergeDualSerpPromotedRecords({
  authPromoted = [],
  guestPromoted = [],
  signatureToPinId = null
} = {}) {
  const sigMap = new Map();
  if (signatureToPinId instanceof Map) {
    for (const [sig, pid] of signatureToPinId.entries()) {
      if (IMAGE_SIG_RE.test(String(sig || '')) && /^\d{10,30}$/.test(String(pid || ''))) {
        sigMap.set(String(sig).toLowerCase(), String(pid));
      }
    }
  }
  for (const ad of (Array.isArray(authPromoted) ? authPromoted : [])) {
    if (ad?.pin_id && ad?.image_signature && IMAGE_SIG_RE.test(ad.image_signature)) {
      sigMap.set(ad.image_signature.toLowerCase(), String(ad.pin_id));
    }
  }

  const byKey = new Map();
  const upsertMem = (ad, modeOverride) => {
    if (!ad || typeof ad !== 'object') return;
    const mode = modeOverride || (ad.mode === 'guest' ? 'guest' : 'auth');
    const sig = ad.image_signature && IMAGE_SIG_RE.test(String(ad.image_signature).toLowerCase())
      ? String(ad.image_signature).toLowerCase()
      : null;
    const resolvedPinId = ad.pin_id || (sig ? sigMap.get(sig) || null : null);
    const identityKey = (resolvedPinId || (sig ? `sig:${sig}` : ad.ad_identity_key || '')).slice(0, 96);
    if (!identityKey) return;

    const slot = Number.isInteger(Number(ad.slot)) && Number(ad.slot) >= 1 ? Number(ad.slot) : null;
    const existing = byKey.get(identityKey);
    if (!existing) {
      byKey.set(identityKey, {
        ad_identity_key: identityKey,
        pin_id: resolvedPinId || null,
        image_signature: sig,
        last_auth_slot: mode === 'auth' ? slot : null,
        last_guest_slot: mode === 'guest' ? slot : null,
        best_slot: slot,
        advertiser_name: ad.advertiser_name || null,
        promoter_username: ad.promoter_username || null,
        ad_match_reason: formatAdMatchReasonLabel(ad.ad_match_reason),
        title: ad.title || null,
        domain: ad.domain || null,
        clean_domain: ad.clean_domain || null,
        destination_url: ad.destination_url || null,
        image_url: ad.image_url || null,
        dominant_color: ad.dominant_color || '#888888',
        metadata: {
          seen_in_auth: mode === 'auth',
          seen_in_guest: mode === 'guest'
        }
      });
      return;
    }

    if (mode === 'auth' && slot !== null) {
      existing.last_auth_slot = existing.last_auth_slot !== null ? Math.min(existing.last_auth_slot, slot) : slot;
      existing.metadata.seen_in_auth = true;
    }
    if (mode === 'guest' && slot !== null) {
      existing.last_guest_slot = existing.last_guest_slot !== null ? Math.min(existing.last_guest_slot, slot) : slot;
      existing.metadata.seen_in_guest = true;
    }
    const slots = [existing.last_auth_slot, existing.last_guest_slot].filter((s) => Number.isInteger(s) && s >= 1);
    existing.best_slot = slots.length > 0 ? Math.min(...slots) : existing.best_slot;
    existing.pin_id = existing.pin_id || resolvedPinId || null;
    existing.image_signature = existing.image_signature || sig || null;
    for (const k of ['advertiser_name', 'promoter_username', 'title', 'domain', 'clean_domain', 'destination_url', 'image_url']) {
      existing[k] = existing[k] || ad[k] || null;
    }
  };

  for (const ad of (Array.isArray(authPromoted) ? authPromoted : [])) upsertMem(ad, 'auth');
  for (const ad of (Array.isArray(guestPromoted) ? guestPromoted : [])) upsertMem(ad, 'guest');

  return Array.from(byKey.values()).sort((a, b) => a.ad_identity_key.localeCompare(b.ad_identity_key));
}

/**
 * Atomically persists Page-1 Promoted / Sponsored ads into `keyword_serp_promoted_pins`,
 * incrementing `ad_seen_count` at most once per UTC calendar day and marking unseen ads inactive.
 */
export async function persistSerpPromotedPinsTx(tx, {
  workspaceId = 1,
  keywordId,
  authPromoted = [],
  guestPromoted = [],
  signatureToPinId = null,
  deactivateUnseen = true
} = {}) {
  const merged = mergeDualSerpPromotedRecords({ authPromoted, guestPromoted, signatureToPinId });
  const activeKeys = merged.map((m) => m.ad_identity_key);

  if (merged.length > 0) {
    await tx`
      INSERT INTO keyword_serp_promoted_pins (
        workspace_id, keyword_id, ad_identity_key, pin_id, image_signature,
        last_auth_slot, last_guest_slot, best_slot, ad_seen_count, is_active_latest,
        advertiser_name, promoter_username, ad_match_reason,
        title, domain, clean_domain, destination_url, image_url, dominant_color,
        metadata, first_seen_at, last_seen_at, updated_at
      )
      SELECT
        ${workspaceId}, ${keywordId}, r.ad_identity_key, r.pin_id, r.image_signature,
        r.last_auth_slot, r.last_guest_slot, r.best_slot, 1, TRUE,
        r.advertiser_name, r.promoter_username, COALESCE(NULLIF(r.ad_match_reason, ''), 'promoted'),
        r.title, r.domain, r.clean_domain, r.destination_url, r.image_url, COALESCE(NULLIF(r.dominant_color, ''), '#888888'),
        COALESCE(r.metadata, '{}'::jsonb), NOW(), NOW(), NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, merged)}) AS r(
        ad_identity_key text, pin_id text, image_signature text,
        last_auth_slot int, last_guest_slot int, best_slot int,
        advertiser_name text, promoter_username text, ad_match_reason text,
        title text, domain text, clean_domain text, destination_url text,
        image_url text, dominant_color text, metadata jsonb
      )
      ORDER BY r.ad_identity_key ASC
      ON CONFLICT (workspace_id, keyword_id, ad_identity_key) DO UPDATE SET
        pin_id = COALESCE(EXCLUDED.pin_id, keyword_serp_promoted_pins.pin_id),
        image_signature = COALESCE(EXCLUDED.image_signature, keyword_serp_promoted_pins.image_signature),
        last_auth_slot = COALESCE(EXCLUDED.last_auth_slot, keyword_serp_promoted_pins.last_auth_slot),
        last_guest_slot = COALESCE(EXCLUDED.last_guest_slot, keyword_serp_promoted_pins.last_guest_slot),
        best_slot = CASE
          WHEN keyword_serp_promoted_pins.best_slot IS NULL THEN EXCLUDED.best_slot
          WHEN EXCLUDED.best_slot IS NULL THEN keyword_serp_promoted_pins.best_slot
          ELSE LEAST(keyword_serp_promoted_pins.best_slot, EXCLUDED.best_slot)
        END,
        ad_seen_count = CASE
          WHEN (keyword_serp_promoted_pins.last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN keyword_serp_promoted_pins.ad_seen_count + 1
          ELSE keyword_serp_promoted_pins.ad_seen_count
        END,
        is_active_latest = TRUE,
        advertiser_name = COALESCE(NULLIF(EXCLUDED.advertiser_name, ''), keyword_serp_promoted_pins.advertiser_name),
        promoter_username = COALESCE(NULLIF(EXCLUDED.promoter_username, ''), keyword_serp_promoted_pins.promoter_username),
        ad_match_reason = COALESCE(NULLIF(EXCLUDED.ad_match_reason, ''), keyword_serp_promoted_pins.ad_match_reason),
        title = COALESCE(NULLIF(EXCLUDED.title, ''), keyword_serp_promoted_pins.title),
        domain = COALESCE(NULLIF(EXCLUDED.domain, ''), keyword_serp_promoted_pins.domain),
        clean_domain = COALESCE(NULLIF(EXCLUDED.clean_domain, ''), keyword_serp_promoted_pins.clean_domain),
        destination_url = COALESCE(NULLIF(EXCLUDED.destination_url, ''), keyword_serp_promoted_pins.destination_url),
        image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), keyword_serp_promoted_pins.image_url),
        dominant_color = COALESCE(NULLIF(EXCLUDED.dominant_color, ''), keyword_serp_promoted_pins.dominant_color),
        metadata = COALESCE(keyword_serp_promoted_pins.metadata, '{}'::jsonb) || COALESCE(EXCLUDED.metadata, '{}'::jsonb),
        last_seen_at = NOW(),
        updated_at = NOW();
    `;
  }

  if (deactivateUnseen) {
    await tx`
      UPDATE keyword_serp_promoted_pins
      SET is_active_latest = FALSE,
          updated_at = NOW()
      WHERE workspace_id = ${workspaceId}
        AND keyword_id = ${keywordId}
        AND is_active_latest = TRUE
        AND NOT (ad_identity_key = ANY(${activeKeys}::text[]));
    `;
  }

  return { persisted_count: merged.length };
}

function buildPromotedHasDossierSql(sql, wid) {
  return sql`(
    ump.pin_id IS NOT NULL
    AND kspp.pin_id IS NOT NULL
    AND kspp.pin_id ~ '^[0-9]{10,30}$'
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
  const { ump_pin_id: umpPinId, sig_matched_pin_id: _sigPinId, creative_key: creativeKey, ...rest } = (r && typeof r === 'object') ? r : {};
  const cleanPinId = rest.pin_id && /^\d{10,30}$/.test(String(rest.pin_id).trim()) ? String(rest.pin_id).trim() : null;
  const hasDossier = Boolean(cleanPinId && (rest.has_dossier === true || (rest.has_dossier === undefined && Boolean(umpPinId))));
  const safeDest = rest.destination_url ? (sanitizeDestinationUrl(toSafePrimitiveString(rest.destination_url)) || '') : '';
  const externalHref = cleanPinId ? `https://www.pinterest.com/pin/${cleanPinId}/` : (safeDest || null);
  return {
    ...rest,
    ...(creativeKey ? { creative_key: creativeKey } : {}),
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

function queryPromotedPinsPage(sql, { wid, pageCteSql, includeKeywordCol = false, orderBySql }) {
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid, pinIdsCteName: 'promoted_pin_ids', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors'
  });
  const wsVelLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel'
  });
  const hasDossierSql = buildPromotedHasDossierSql(sql, wid);
  const kwSelectSql = includeKeywordCol ? sql`kspp.keyword,` : sql``;

  return sql`
    WITH promoted_page AS MATERIALIZED (
      ${pageCteSql}
    ),
    promoted_pin_ids AS (
      SELECT DISTINCT pin_id FROM promoted_page WHERE pin_id IS NOT NULL
    ),
    ${anchorsCteSql}
    SELECT
      kspp.workspace_id, kspp.keyword_id, ${kwSelectSql}
      kspp.ad_identity_key, kspp.pin_id,
      COALESCE(NULLIF(kspp.image_signature, ''), ump.image_signature, ump_sig.image_signature) AS image_signature,
      kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot,
      kspp.ad_seen_count, kspp.is_active_latest,
      kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
      kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
      kspp.metadata, kspp.first_seen_at, kspp.last_seen_at,
      ump.pin_id AS ump_pin_id,
      ump_sig.pin_id AS sig_matched_pin_id,
      hd.has_dossier,
      CASE WHEN hd.has_dossier THEN ump.save_count ELSE NULL END AS save_count,
      CASE WHEN hd.has_dossier THEN ump.repin_count ELSE NULL END AS repin_count,
      CASE WHEN hd.has_dossier THEN ws_vel.daily_save_velocity ELSE NULL END AS daily_save_velocity,
      CASE WHEN hd.has_dossier THEN ws_vel.daily_repin_velocity ELSE NULL END AS daily_repin_velocity,
      CASE WHEN hd.has_dossier THEN ws_vel.delta_saves_24h ELSE NULL END AS delta_saves_24h,
      CASE WHEN hd.has_dossier THEN ws_vel.delta_repins_24h ELSE NULL END AS delta_repins_24h
    FROM promoted_page kspp
    LEFT JOIN universal_master_pins ump ON kspp.pin_id IS NOT NULL AND ump.pin_id = kspp.pin_id
    LEFT JOIN LATERAL (
      SELECT ump_s.pin_id, ump_s.image_signature
      FROM universal_master_pins ump_s
      WHERE kspp.pin_id IS NULL
        AND kspp.image_signature IS NOT NULL
        AND ump_s.image_signature = kspp.image_signature
      ORDER BY ump_s.save_count DESC NULLS LAST
      LIMIT 1
    ) ump_sig ON TRUE
    LEFT JOIN ws_pin_anchors pa ON kspp.pin_id IS NOT NULL AND pa.pin_id = kspp.pin_id
    CROSS JOIN LATERAL (SELECT ${hasDossierSql} AS has_dossier) hd
    ${wsVelLateralSql}
    ORDER BY ${orderBySql};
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

  const rows = await queryPromotedPinsPage(sql, {
    wid,
    orderBySql,
    pageCteSql: sql`
      SELECT
        kspp.workspace_id, kspp.keyword_id, kspp.ad_identity_key, kspp.pin_id, kspp.image_signature,
        kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot,
        kspp.ad_seen_count, kspp.is_active_latest,
        kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
        kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
        kspp.metadata, kspp.first_seen_at, kspp.last_seen_at
      FROM keyword_serp_promoted_pins kspp
      WHERE kspp.workspace_id = ${wid}
        AND kspp.keyword_id = ${kid}
        AND (${Boolean(activeOnly)} = FALSE OR kspp.is_active_latest = TRUE)
      ORDER BY ${orderBySql}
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
  const qLike = cleanQ ? `%${cleanQ}%` : '';
  const cleanDomainFilter = String(domain || '').trim().toLowerCase();
  const cleanKeywordFilter = String(keyword || '').trim().toLowerCase();
  const orderBySql = resolvePromotedOrderSql(sql, sort);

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
        ${promotedCreativeKeySql(sql, 'kspp')} AS creative_key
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
      SELECT DISTINCT ON (creative_key) *
      FROM scoped_raw
      ORDER BY creative_key, is_active_latest DESC, ad_seen_count DESC, best_slot ASC NULLS LAST, last_seen_at DESC
    ),
    filtered_ads AS (
      SELECT *
      FROM deduped_ads da
      WHERE (${qLike} = '' OR (
        COALESCE(da.title, '') ILIKE ${qLike}
        OR COALESCE(da.advertiser_name, '') ILIKE ${qLike}
        OR COALESCE(da.promoter_username, '') ILIKE ${qLike}
        OR COALESCE(da.clean_domain, da.domain, '') ILIKE ${qLike}
        OR COALESCE(da.keyword, '') ILIKE ${qLike}
        OR COALESCE(da.pin_id, '') ILIKE ${qLike}
      ))
      AND (${cleanDomainFilter} = '' OR LOWER(COALESCE(da.clean_domain, da.domain, '')) = ${cleanDomainFilter})
      AND (${cleanKeywordFilter} = '' OR LOWER(COALESCE(da.keyword, '')) = ${cleanKeywordFilter})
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
    includeKeywordCol: true,
    orderBySql,
    pageCteSql: sql`
      WITH ${buildScopedAdsCteSql()}
      SELECT
        kspp.workspace_id, kspp.keyword_id, kspp.keyword,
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
