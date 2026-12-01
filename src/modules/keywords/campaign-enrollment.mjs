/**
 * Shared Campaign Enrollment Helpers (`src/modules/keywords/campaign-enrollment.mjs`)
 *
 * Layer-3 leaf extracted from `src/modules/newborn/promotions.mjs` to break the
 * `workspaces <-> newborn/promotions` cycle (Cut 5).
 * Shared by both `src/modules/workspaces/tracking.mjs` and `src/modules/newborn/promotions.mjs`.
 */

import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { addKeyword } from './settings.mjs';

export function normalizeCandidateForMasterIngest(cand) {
  const annotations = Array.isArray(cand.visual_annotations)
    ? cand.visual_annotations.map((a) => (typeof a === 'string' ? a : (a?.name || ''))).filter(Boolean)
    : [];
  const hasSaves = cand.save_count !== null && cand.save_count !== undefined;

  return {
    pin_id: String(cand.pin_id),
    creator_username: cand.effective_creator_username || cand.origin_creator_username || cand.pinner_username || null,
    board_id: cand.board_id || null,
    board_name: cand.board_name || null,
    title: cand.title || cand.crossover_blueprint?.recommended_pin_title || '',
    domain: cand.clean_domain || null,
    clean_domain: cand.clean_domain || null,
    destination_url: cand.destination_url || null,
    image_url: cand.image_url || '',
    description: cand.description || '',
    alt_text: cand.alt_text || '',
    dominant_color: cand.dominant_color || '#888888',
    visual_annotations: annotations,
    created_at_pinterest: cand.created_at_pinterest || null,
    save_count: hasSaves ? Number(cand.save_count) : null,
    has_explicit_saves: hasSaves,
    repin_count: cand.repin_count != null ? Number(cand.repin_count) : null,
    has_explicit_repins: cand.repin_count != null,
    comment_count: cand.comment_count != null ? Number(cand.comment_count) : null,
    share_count: cand.share_count != null ? Number(cand.share_count) : null,
    reaction_count: cand.reaction_count != null ? Number(cand.reaction_count) : null,
    // Strictly preserve [INVARIANT: UNHYDRATED-SAVES-NULL] & [INVARIANT: ANTI-HYDRATION-SPIKE]:
    // Never mark hydrated without explicit save_count, and NEVER inject Day-1 velocity or deltas
    // before a genuine multi-day snapshot diff exists (was_live_scraped: false protects against Day-1 fabrication).
    is_hydrated: hasSaves,
    daily_save_velocity: 0,
    daily_repin_velocity: 0,
    delta_saves_24h: null,
    delta_repins_24h: null,
    is_product: Boolean(cand.is_product),
    is_video: Boolean(cand.is_video),
    creation_method: cand.raw_creation_method || cand.upload_provenance?.toLowerCase() || 'pinterest_platform',
    image_signature: cand.image_signature || null,
    was_live_scraped: false,
    metadata: {
      newborn_promoted: true,
      newborn_golden_score: Number(cand.golden_score || 0),
      newborn_lifetime_save_per_day: cand.save_per_day != null ? Number(cand.save_per_day) : null,
      newborn_lifetime_repin_per_day: cand.repin_per_day != null ? Number(cand.repin_per_day) : null,
      upload_provenance: cand.upload_provenance || 'UNKNOWN',
      origin_creator_username: cand.origin_creator_username || null,
      pinner_username: cand.pinner_username || null
    }
  };
}

/**
 * Shared atomic helper to enroll pins into `campaign_tracked_pins` inside an active transaction.
 * Used by both `promoteNewbornCandidates` and `addCampaignTrackedPins`.
 */
export async function enrollCampaignTrackedPinsTx(tx, {
  folderId,
  workspaceId = 1,
  pinIds = [],
  sourceType = 'newborn',
  sourceRef = '',
  seedQueryByPin = null,
  defaultSeedQuery = null
} = {}) {
  const fid = Number(folderId);
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const cleanSource = String(sourceType || 'newborn').trim().toLowerCase();
  const cleanRef = String(sourceRef || '').trim().slice(0, 255);
  const sortedIds = Array.from(new Set((Array.isArray(pinIds) ? pinIds : []).map((id) => String(id || '').trim()).filter(Boolean)))
    .sort((a, b) => a.localeCompare(b));
  if (!fid || sortedIds.length === 0) return 0;

  const seedQueries = sortedIds.map((pid) => (seedQueryByPin && seedQueryByPin.get(pid)) || defaultSeedQuery || null);

  const trackedRows = await tx`
    INSERT INTO campaign_tracked_pins (
      folder_id, workspace_id, pin_id, source_type, source_ref, is_active, added_at, seed_query
    )
    SELECT
      ${fid},
      ${wid},
      t.pin_id,
      ${cleanSource},
      ${cleanRef},
      TRUE,
      NOW(),
      t.seed_query
    FROM UNNEST(${sortedIds}::text[], ${seedQueries}::text[]) AS t(pin_id, seed_query)
    ORDER BY t.pin_id ASC
    ON CONFLICT (folder_id, pin_id, source_type) DO UPDATE SET
      is_active = TRUE,
      source_ref = CASE WHEN EXCLUDED.source_ref <> '' THEN EXCLUDED.source_ref ELSE campaign_tracked_pins.source_ref END,
      seed_query = COALESCE(NULLIF(EXCLUDED.seed_query, ''), campaign_tracked_pins.seed_query)
    WHERE campaign_tracked_pins.is_active IS DISTINCT FROM TRUE
       OR (EXCLUDED.source_ref <> '' AND campaign_tracked_pins.source_ref IS DISTINCT FROM EXCLUDED.source_ref)
       OR (NULLIF(EXCLUDED.seed_query, '') IS NOT NULL AND campaign_tracked_pins.seed_query IS DISTINCT FROM NULLIF(EXCLUDED.seed_query, ''))
    RETURNING pin_id;
  `;
  return Array.isArray(trackedRows) ? trackedRows.length : sortedIds.length;
}

const NON_KEYWORD_SOURCE_REFS = new Set([
  'manual',
  'discover_promote',
  'pin_dossier',
  'campaign_send',
  'newborn',
  'creator',
  'related',
  'search',
  'watchlist',
  'ui'
]);

/**
 * Normalizes a candidate keyword term and rejects synthetic source_ref identifiers.
 */
export function normalizeFolderLinkKeyword(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim().toLowerCase();
  if (cleaned.length < 2 || cleaned.length > 200) return '';
  if (NON_KEYWORD_SOURCE_REFS.has(cleaned)) return '';
  if (/^(snowball|related|creator|board|pin|seed|run|kw|url|https?):/i.test(cleaned)) return '';
  if (/^serp_top_\d+$/i.test(cleaned)) return '';
  if (/^\d{6,30}$/.test(cleaned)) return '';
  return cleaned;
}

/**
 * Shared atomic helper: upserts normalized keywords into `tracked_keywords` (reusing existing
 * canonical_keyword/keyword rows cleanly) and links them to `keyword_folder_items` inside an
 * active transaction. Strictly NEVER fabricates `keyword_serp_positions` rows.
 */
export async function ensureFolderKeywordsLinkedTx(tx, {
  folderId,
  workspaceId = DEFAULT_WORKSPACE_ID,
  keywords = [],
  category = 'Newborn Breakout',
  notes = 'Auto-linked from Discover promotion'
} = {}) {
  const fid = Number(folderId);
  if (!fid || !Number.isInteger(fid) || fid <= 0) return [];
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const normalizedTerms = Array.from(new Set(
    (Array.isArray(keywords) ? keywords : [keywords])
      .map((k) => normalizeFolderLinkKeyword(k))
      .filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));

  if (normalizedTerms.length === 0) return [];

  const linked = [];
  for (const kwTerm of normalizedTerms) {
    const cleanSlug = kwTerm.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const existingRows = await tx`
      SELECT id, keyword
      FROM tracked_keywords
      WHERE LOWER(keyword) = ${kwTerm}
         OR (${cleanSlug} <> '' AND canonical_keyword = ${cleanSlug})
      ORDER BY id ASC
      LIMIT 1;
    `;
    let kwRow = (Array.isArray(existingRows) && existingRows[0]?.id) ? existingRows[0] : null;

    if (!kwRow || !kwRow.id) {
      kwRow = await addKeyword(tx, { keyword: kwTerm, category, workspaceId: wid });
    }

    if (kwRow && kwRow.id) {
      const kwId = Number(kwRow.id);
      await tx`
        INSERT INTO keyword_folder_items (folder_id, keyword_id, notes, added_at)
        VALUES (${fid}, ${kwId}, ${String(notes || 'Auto-linked from Discover promotion').slice(0, 255)}, NOW())
        ON CONFLICT (folder_id, keyword_id) DO NOTHING;
      `;
      linked.push({ id: kwId, keyword: kwRow.keyword || kwTerm });
    }
  }
  return linked;
}
