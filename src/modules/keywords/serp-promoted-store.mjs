/**
 * src/modules/keywords/serp-promoted-store.mjs
 *
 * Workspace-scoped Page-1 Promoted / Sponsored Ad Persistence & Query Facade
 * (`keyword_serp_promoted_pins`, `< 150 LOC`, 0 SCCs).
 * Keeps paid ad telemetry completely isolated from organic SERP rank math.
 */

import { jsonbParam } from '../../db/client.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import {
  formatAdMatchReasonLabel,
  listKeywordPromotedPins,
  listFolderPromotedPins
} from './serp-promoted-queries.mjs';

export { listKeywordPromotedPins, listFolderPromotedPins };

const PIN_ID_RE = /^\d{10,30}$/;
const validPinIdOrNull = (raw) => { const s = String(raw ?? '').trim(); return PIN_ID_RE.test(s) ? s : null; };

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
      const cleanPid = validPinIdOrNull(pid);
      if (IMAGE_SIG_RE.test(String(sig || '')) && cleanPid) {
        sigMap.set(String(sig).toLowerCase(), cleanPid);
      }
    }
  }
  for (const ad of (Array.isArray(authPromoted) ? authPromoted : [])) {
    const cleanPid = validPinIdOrNull(ad?.pin_id);
    if (cleanPid && ad?.image_signature && IMAGE_SIG_RE.test(ad.image_signature)) {
      sigMap.set(ad.image_signature.toLowerCase(), cleanPid);
    }
  }

  const byKey = new Map();
  const upsertMem = (ad, modeOverride) => {
    if (!ad || typeof ad !== 'object') return;
    const mode = modeOverride || (ad.mode === 'guest' ? 'guest' : 'auth');
    const sig = ad.image_signature && IMAGE_SIG_RE.test(String(ad.image_signature).toLowerCase())
      ? String(ad.image_signature).toLowerCase()
      : null;
    const resolvedPinId = validPinIdOrNull(ad.pin_id) || (sig ? sigMap.get(sig) || null : null);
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

    if (mode === 'auth') {
      existing.metadata.seen_in_auth = true;
      if (slot !== null) {
        existing.last_auth_slot = existing.last_auth_slot !== null ? Math.min(existing.last_auth_slot, slot) : slot;
      }
    }
    if (mode === 'guest') {
      existing.metadata.seen_in_guest = true;
      if (slot !== null) {
        existing.last_guest_slot = existing.last_guest_slot !== null ? Math.min(existing.last_guest_slot, slot) : slot;
      }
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
  workspaceId = 1, keywordId, authPromoted = [], guestPromoted = [],
  signatureToPinId = null, deactivateUnseen = true,
  authLegCommitted = undefined, guestLegCommitted = undefined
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
        metadata = (
          COALESCE(keyword_serp_promoted_pins.metadata, '{}'::jsonb)
          || COALESCE(EXCLUDED.metadata, '{}'::jsonb)
          || jsonb_build_object(
            'seen_in_auth',
            (COALESCE(keyword_serp_promoted_pins.metadata->>'seen_in_auth', 'false') = 'true'
              OR COALESCE(EXCLUDED.metadata->>'seen_in_auth', 'false') = 'true'),
            'seen_in_guest',
            (COALESCE(keyword_serp_promoted_pins.metadata->>'seen_in_guest', 'false') = 'true'
              OR COALESCE(EXCLUDED.metadata->>'seen_in_guest', 'false') = 'true')
          )
        ),
        last_seen_at = NOW(),
        updated_at = NOW()
      WHERE COALESCE(EXCLUDED.pin_id, keyword_serp_promoted_pins.pin_id) IS DISTINCT FROM keyword_serp_promoted_pins.pin_id
         OR COALESCE(EXCLUDED.image_signature, keyword_serp_promoted_pins.image_signature) IS DISTINCT FROM keyword_serp_promoted_pins.image_signature
         OR COALESCE(EXCLUDED.last_auth_slot, keyword_serp_promoted_pins.last_auth_slot) IS DISTINCT FROM keyword_serp_promoted_pins.last_auth_slot
         OR COALESCE(EXCLUDED.last_guest_slot, keyword_serp_promoted_pins.last_guest_slot) IS DISTINCT FROM keyword_serp_promoted_pins.last_guest_slot
         OR (CASE
              WHEN keyword_serp_promoted_pins.best_slot IS NULL THEN EXCLUDED.best_slot
              WHEN EXCLUDED.best_slot IS NULL THEN keyword_serp_promoted_pins.best_slot
              ELSE LEAST(keyword_serp_promoted_pins.best_slot, EXCLUDED.best_slot)
            END) IS DISTINCT FROM keyword_serp_promoted_pins.best_slot
         OR keyword_serp_promoted_pins.is_active_latest IS DISTINCT FROM TRUE
         OR COALESCE(NULLIF(EXCLUDED.advertiser_name, ''), keyword_serp_promoted_pins.advertiser_name) IS DISTINCT FROM keyword_serp_promoted_pins.advertiser_name
         OR COALESCE(NULLIF(EXCLUDED.promoter_username, ''), keyword_serp_promoted_pins.promoter_username) IS DISTINCT FROM keyword_serp_promoted_pins.promoter_username
         OR COALESCE(NULLIF(EXCLUDED.ad_match_reason, ''), keyword_serp_promoted_pins.ad_match_reason) IS DISTINCT FROM keyword_serp_promoted_pins.ad_match_reason
         OR COALESCE(NULLIF(EXCLUDED.title, ''), keyword_serp_promoted_pins.title) IS DISTINCT FROM keyword_serp_promoted_pins.title
         OR COALESCE(NULLIF(EXCLUDED.domain, ''), keyword_serp_promoted_pins.domain) IS DISTINCT FROM keyword_serp_promoted_pins.domain
         OR COALESCE(NULLIF(EXCLUDED.clean_domain, ''), keyword_serp_promoted_pins.clean_domain) IS DISTINCT FROM keyword_serp_promoted_pins.clean_domain
         OR COALESCE(NULLIF(EXCLUDED.destination_url, ''), keyword_serp_promoted_pins.destination_url) IS DISTINCT FROM keyword_serp_promoted_pins.destination_url
         OR COALESCE(NULLIF(EXCLUDED.image_url, ''), keyword_serp_promoted_pins.image_url) IS DISTINCT FROM keyword_serp_promoted_pins.image_url
         OR COALESCE(NULLIF(EXCLUDED.dominant_color, ''), keyword_serp_promoted_pins.dominant_color) IS DISTINCT FROM keyword_serp_promoted_pins.dominant_color
         OR (
              COALESCE(keyword_serp_promoted_pins.metadata, '{}'::jsonb)
              || COALESCE(EXCLUDED.metadata, '{}'::jsonb)
              || jsonb_build_object(
                'seen_in_auth',
                (COALESCE(keyword_serp_promoted_pins.metadata->>'seen_in_auth', 'false') = 'true'
                  OR COALESCE(EXCLUDED.metadata->>'seen_in_auth', 'false') = 'true'),
                'seen_in_guest',
                (COALESCE(keyword_serp_promoted_pins.metadata->>'seen_in_guest', 'false') = 'true'
                  OR COALESCE(EXCLUDED.metadata->>'seen_in_guest', 'false') = 'true')
              )
            ) IS DISTINCT FROM keyword_serp_promoted_pins.metadata
         OR (keyword_serp_promoted_pins.last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date;
    `;
  }

  if (deactivateUnseen) {
    const hasLegFlags = typeof authLegCommitted === 'boolean' || typeof guestLegCommitted === 'boolean';
    const authDone = authLegCommitted === true;
    const guestDone = guestLegCommitted === true;
    if (!hasLegFlags || (authDone && guestDone)) {
      await tx`
        UPDATE keyword_serp_promoted_pins
        SET is_active_latest = FALSE,
            updated_at = NOW()
        WHERE workspace_id = ${workspaceId}
          AND keyword_id = ${keywordId}
          AND is_active_latest = TRUE
          AND NOT (ad_identity_key = ANY(${activeKeys}::text[]));
      `;
    } else if (authDone) {
      await tx`
        UPDATE keyword_serp_promoted_pins
        SET is_active_latest = (COALESCE(metadata->>'seen_in_guest', 'false') = 'true'),
            metadata = CASE WHEN COALESCE(metadata->>'seen_in_guest', 'false') = 'true' AND COALESCE(metadata->>'seen_in_auth', 'false') = 'true'
              THEN jsonb_set(COALESCE(metadata, '{}'::jsonb), '{seen_in_auth}', 'false'::jsonb, true) ELSE metadata END,
            updated_at = NOW()
        WHERE workspace_id = ${workspaceId} AND keyword_id = ${keywordId} AND is_active_latest = TRUE
          AND NOT (ad_identity_key = ANY(${activeKeys}::text[]))
          AND (COALESCE(metadata->>'seen_in_guest', 'false') <> 'true' OR COALESCE(metadata->>'seen_in_auth', 'false') = 'true');
      `;
    } else if (guestDone) {
      await tx`
        UPDATE keyword_serp_promoted_pins
        SET is_active_latest = (COALESCE(metadata->>'seen_in_auth', 'false') = 'true'),
            metadata = CASE WHEN COALESCE(metadata->>'seen_in_auth', 'false') = 'true' AND COALESCE(metadata->>'seen_in_guest', 'false') = 'true'
              THEN jsonb_set(COALESCE(metadata, '{}'::jsonb), '{seen_in_guest}', 'false'::jsonb, true) ELSE metadata END,
            updated_at = NOW()
        WHERE workspace_id = ${workspaceId} AND keyword_id = ${keywordId} AND is_active_latest = TRUE
          AND NOT (ad_identity_key = ANY(${activeKeys}::text[]))
          AND (COALESCE(metadata->>'seen_in_auth', 'false') <> 'true' OR COALESCE(metadata->>'seen_in_guest', 'false') = 'true');
      `;
    }
  }

  return { persisted_count: merged.length };
}
