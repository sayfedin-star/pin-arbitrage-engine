/**
 * src/modules/keywords/serp-promoted-store.mjs
 *
 * Workspace-scoped Page-1 Promoted / Sponsored Ad Persistence & Query Service
 * (`keyword_serp_promoted_pins`, `< 260 LOC`).
 * Keeps paid ad telemetry completely isolated from organic SERP rank math.
 */

import { jsonbParam } from '../../db/client.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { assertKeywordInWorkspace } from './displaced-and-tombstones.mjs';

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
        ad_match_reason: ad.ad_match_reason || 'promoted',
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
    existing.advertiser_name = existing.advertiser_name || ad.advertiser_name || null;
    existing.promoter_username = existing.promoter_username || ad.promoter_username || null;
    existing.title = existing.title || ad.title || null;
    existing.domain = existing.domain || ad.domain || null;
    existing.clean_domain = existing.clean_domain || ad.clean_domain || null;
    existing.destination_url = existing.destination_url || ad.destination_url || null;
    existing.image_url = existing.image_url || ad.image_url || null;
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

function sanitizePromotedRow(r) {
  return {
    ...r,
    title: r.title != null ? decodeHtmlEntities(String(r.title)) : null,
    advertiser_name: r.advertiser_name != null ? decodeHtmlEntities(String(r.advertiser_name)) : null,
    destination_url: r.destination_url ? (sanitizeDestinationUrl(toSafePrimitiveString(r.destination_url)) || '') : '',
    image_url: r.image_url ? (sanitizeHttpUrl(toSafePrimitiveString(r.image_url)) || '') : '',
    ad_seen_count: Number(r.ad_seen_count || 1),
    last_auth_slot: r.last_auth_slot != null ? Number(r.last_auth_slot) : null,
    last_guest_slot: r.last_guest_slot != null ? Number(r.last_guest_slot) : null,
    best_slot: r.best_slot != null ? Number(r.best_slot) : null,
    is_active_latest: Boolean(r.is_active_latest)
  };
}

export async function listKeywordPromotedPins(sql, keywordId, { workspaceId = null, activeOnly = false, limit = 100 } = {}) {
  const kid = Number(keywordId);
  if (!Number.isInteger(kid) || kid <= 0) return { keyword_id: kid, total: 0, active_count: 0, promoted_pins: [] };
  if (workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const lim = Math.max(1, Math.min(250, Number(limit) || 100));

  const rows = await sql`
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
    ORDER BY kspp.is_active_latest DESC, kspp.best_slot ASC NULLS LAST, kspp.ad_seen_count DESC, kspp.last_seen_at DESC
    LIMIT ${lim};
  `;

  const promotedPins = (rows || []).map(sanitizePromotedRow);
  const activeCount = promotedPins.filter((r) => r.is_active_latest).length;
  return {
    keyword_id: kid,
    total: promotedPins.length,
    active_count: activeCount,
    promoted_pins: promotedPins
  };
}

export async function listFolderPromotedPins(sql, folderId, { workspaceId = null, activeOnly = false, limit = 200, verifiedFolder = null } = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  const lim = Math.max(1, Math.min(500, Number(limit) || 200));

  const rows = await sql`
    SELECT
      kspp.workspace_id, kspp.keyword_id, tk.keyword,
      kspp.ad_identity_key, kspp.pin_id, kspp.image_signature,
      kspp.last_auth_slot, kspp.last_guest_slot, kspp.best_slot,
      kspp.ad_seen_count, kspp.is_active_latest,
      kspp.advertiser_name, kspp.promoter_username, kspp.ad_match_reason,
      kspp.title, kspp.domain, kspp.clean_domain, kspp.destination_url, kspp.image_url, kspp.dominant_color,
      kspp.metadata, kspp.first_seen_at, kspp.last_seen_at
    FROM keyword_folder_items kfi
    JOIN keyword_serp_promoted_pins kspp
      ON kspp.workspace_id = kfi.workspace_id
     AND kspp.keyword_id = kfi.keyword_id
    JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
    WHERE kfi.folder_id = ${fid}
      AND kfi.workspace_id = ${wid}
      AND (${Boolean(activeOnly)} = FALSE OR kspp.is_active_latest = TRUE)
    ORDER BY kspp.is_active_latest DESC, kspp.ad_seen_count DESC, kspp.best_slot ASC NULLS LAST, kspp.last_seen_at DESC
    LIMIT ${lim};
  `;

  const promotedPins = (rows || []).map((r) => ({
    ...sanitizePromotedRow(r),
    keyword: r.keyword != null ? decodeHtmlEntities(String(r.keyword)) : ''
  }));
  const advertisers = new Set(promotedPins.map((p) => (p.clean_domain || p.advertiser_name || p.promoter_username || '').toLowerCase()).filter(Boolean));
  const keywordsWithAds = new Set(promotedPins.map((p) => p.keyword_id));
  return {
    folder_id: fid,
    total: promotedPins.length,
    active_count: promotedPins.filter((p) => p.is_active_latest).length,
    unique_advertisers: advertisers.size,
    keywords_with_ads: keywordsWithAds.size,
    promoted_pins: promotedPins
  };
}
