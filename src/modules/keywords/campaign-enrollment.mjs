/**
 * Shared Campaign Enrollment Helpers (`src/modules/keywords/campaign-enrollment.mjs`)
 *
 * Layer-3 leaf extracted from `src/modules/newborn/promotions.mjs` to break the
 * `workspaces <-> newborn/promotions` cycle (Cut 5).
 * Shared by both `src/modules/workspaces/tracking.mjs` and `src/modules/newborn/promotions.mjs`.
 */

import { runInSavepoint } from '../../db/client.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { DEFAULT_WORKSPACE_ID, VALID_TRACKING_SOURCES, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { initializeFolderKeywordNewbornScheduleTx } from '../newborn/cadence-store.mjs';

export function normalizeCandidateForMasterIngest(cand) {
  const annotations = sanitizeVisualAnnotations(cand.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  const hasSaves = cand.save_count !== null && cand.save_count !== undefined;
  const candMeta = (cand.metadata && typeof cand.metadata === 'object' && !Array.isArray(cand.metadata))
    ? cand.metadata
    : {};
  const pinIdStr = String(cand.pin_id);
  const isRepin = Boolean(cand.is_repin === true || candMeta.is_repin === true);
  const hasExplicitNotRepin = cand.is_repin === false || candMeta.is_repin === false;
  const hasExplicitRepinFlag = Boolean(
    typeof cand.is_repin === 'boolean' ||
    typeof candMeta.is_repin === 'boolean' ||
    isRepin
  );
  const rootAgeVerified = Boolean(
    cand.root_age_verified === true ||
    candMeta.root_age_verified === true ||
    (hasExplicitNotRepin && !isRepin && Boolean(cand.created_at_pinterest))
  );
  const canonicalPinId = resolveNonSelfRootPinId(cand.canonical_pin_id || candMeta.canonical_pin_id, pinIdStr);
  const rootPinId = resolveNonSelfRootPinId(cand.root_pin_id || candMeta.root_pin_id || canonicalPinId, pinIdStr);
  const uploadProvenance = cand.upload_provenance || candMeta.upload_provenance || 'UNKNOWN';
  const boardUrl = cand.board_url || cand.pin_board_url || cand.discovery_board_url || candMeta.board_url || null;
  const boardOrderModifiedAt = cand.board_order_modified_at || candMeta.board_order_modified_at || null;
  const pinnerUsername = cand.pinner_username || candMeta.pinner_username || candMeta.pinner?.username || null;
  const originCreatorUsername = cand.origin_creator_username || candMeta.origin_creator_username || candMeta.origin_pinner?.username || null;
  const seoNoindexReason = cand.seo_noindex_reason ?? candMeta.seo_noindex_reason ?? null;
  const isLinkless = Boolean(cand.is_linkless ?? cand.is_go_linkless ?? candMeta.is_linkless ?? candMeta.is_go_linkless ?? false);
  const isCarousel = Boolean(cand.is_carousel ?? candMeta.is_carousel ?? false);
  const hasAiDisclosure = Boolean(cand.has_ai_disclosure ?? candMeta.has_ai_disclosure ?? false);
  const deepDnaCheckedAt = cand.deep_dna_checked_at || candMeta.deep_dna_checked_at || null;
  const emptyAnnotationRetriedAt = cand.empty_annotation_retried_at || candMeta.empty_annotation_retried_at || null;
  const domainOfficialUser = extractDomainOfficialUser(cand);

  return {
    pin_id: pinIdStr,
    creator_username: cand.effective_creator_username || originCreatorUsername || pinnerUsername || null,
    pinner_username: pinnerUsername,
    origin_creator_username: originCreatorUsername,
    board_id: cand.board_id || null,
    board_name: cand.board_name || null,
    board_url: boardUrl,
    board_order_modified_at: boardOrderModifiedAt,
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
    is_repin: isRepin,
    has_explicit_repin_flag: hasExplicitRepinFlag,
    is_linkless: isLinkless,
    is_carousel: isCarousel,
    has_ai_disclosure: hasAiDisclosure,
    seo_noindex_reason: seoNoindexReason,
    canonical_pin_id: canonicalPinId,
    root_pin_id: rootPinId,
    root_age_verified: rootAgeVerified,
    upload_provenance: uploadProvenance,
    creation_method: cand.raw_creation_method || cand.upload_provenance?.toLowerCase() || 'pinterest_platform',
    image_signature: cand.image_signature || null,
    ...(domainOfficialUser ? { domain_official_user: domainOfficialUser } : {}),
    was_live_scraped: false,
    metadata: {
      newborn_promoted: true,
      newborn_golden_score: Number(cand.golden_score || 0),
      newborn_lifetime_save_per_day: cand.save_per_day != null ? Number(cand.save_per_day) : null,
      newborn_lifetime_repin_per_day: cand.repin_per_day != null ? Number(cand.repin_per_day) : null,
      upload_provenance: uploadProvenance,
      origin_creator_username: originCreatorUsername,
      pinner_username: pinnerUsername,
      root_age_verified: rootAgeVerified,
      ...(domainOfficialUser ? { domain_official_user: domainOfficialUser } : {}),
      ...(deepDnaCheckedAt ? { deep_dna_checked_at: deepDnaCheckedAt } : {}),
      ...(emptyAnnotationRetriedAt ? { empty_annotation_retried_at: emptyAnnotationRetriedAt } : {})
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
  const rawSource = toSafePrimitiveString(sourceType || 'newborn').trim().toLowerCase() || 'newborn';
  const cleanSource = VALID_TRACKING_SOURCES.includes(rawSource) ? rawSource : 'newborn';
  const cleanRef = toSafePrimitiveString(sourceRef).trim().slice(0, 255);
  const sortedIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : []).filter((id) => typeof id === 'string' || typeof id === 'number').map((id) => String(id).trim()).filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));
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
 * Partitions normalized candidate keyword terms into already-tracked rows vs untracked terms
 * for `(workspaceId, folderId)` so promotion/tracking endpoints route ONLY untracked keywords
 * through unified keyword intake without requiring `GITHUB_TOKEN` on pure pin-only actions.
 */
export async function findUntrackedCandidateKeywords(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  keywords = []
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  const normalizedTerms = Array.from(new Set(
    (Array.isArray(keywords) ? keywords : [keywords])
      .map((k) => normalizeFolderLinkKeyword(k))
      .filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));

  if (normalizedTerms.length === 0) {
    return { allTerms: [], alreadyTracked: [], untrackedTerms: [] };
  }

  const termEntries = normalizedTerms.map((term) => ({
    term,
    slug: term.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  }));
  const slugs = Array.from(new Set(termEntries.map((e) => e.slug).filter(Boolean)));

  const existingRows = fid !== null
    ? await sql`
        SELECT tk.id, tk.keyword, LOWER(tk.keyword) AS lower_keyword, LOWER(COALESCE(tk.canonical_keyword, '')) AS canonical_keyword
        FROM tracked_keywords tk
        JOIN keyword_folder_items kfi
          ON kfi.keyword_id = tk.id
         AND kfi.workspace_id = ${wid}
         AND kfi.folder_id = ${fid}
         AND kfi.is_active = TRUE
        WHERE LOWER(tk.keyword) = ANY(${normalizedTerms}::text[])
           OR (${slugs.length > 0}::boolean = TRUE AND tk.canonical_keyword = ANY(${slugs}::text[]));
      `
    : await sql`
        SELECT tk.id, tk.keyword, LOWER(tk.keyword) AS lower_keyword, LOWER(COALESCE(tk.canonical_keyword, '')) AS canonical_keyword
        FROM tracked_keywords tk
        JOIN workspace_keywords wk
          ON wk.keyword_id = tk.id
         AND wk.workspace_id = ${wid}
         AND wk.is_active = TRUE
        WHERE LOWER(tk.keyword) = ANY(${normalizedTerms}::text[])
           OR (${slugs.length > 0}::boolean = TRUE AND tk.canonical_keyword = ANY(${slugs}::text[]));
      `;

  const byLower = new Map();
  const bySlug = new Map();
  for (const row of (Array.isArray(existingRows) ? existingRows : [])) {
    const lk = String(row?.lower_keyword || row?.keyword || '').trim().toLowerCase();
    const cs = String(row?.canonical_keyword || '').trim().toLowerCase();
    if (lk && !byLower.has(lk)) byLower.set(lk, row);
    if (cs && !bySlug.has(cs)) bySlug.set(cs, row);
  }

  const alreadyTracked = [];
  const untrackedTerms = [];
  for (const entry of termEntries) {
    const hit = byLower.get(entry.term) || (entry.slug ? bySlug.get(entry.slug) : null);
    if (hit?.id) {
      alreadyTracked.push({ id: Number(hit.id), keyword: hit.keyword || entry.term });
    } else {
      untrackedTerms.push(entry.term);
    }
  }
  return { allTerms: normalizedTerms, alreadyTracked, untrackedTerms };
}

/**
 * Shared atomic helper: upserts normalized keywords into `tracked_keywords` (reusing existing
 * canonical_keyword/keyword rows cleanly) and links them to `keyword_folder_items` inside an
 * active transaction. Strictly NEVER fabricates `keyword_serp_positions` rows.
 */
export async function ensureFolderKeywordsLinkedTx(tx, {
  folderId = null,
  workspaceId = DEFAULT_WORKSPACE_ID,
  keywords = [],
  keywordIds = [],
  category = 'Newborn Breakout',
  notes = 'Auto-linked from Discover promotion'
} = {}) {
  const fid = (folderId === null || folderId === undefined || folderId === '')
    ? null
    : (Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : NaN);
  if (Number.isNaN(fid)) return [];
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanCategory = (typeof category === 'string' && category.trim()) ? category.trim().slice(0, 100) : 'Newborn Breakout';
  const cleanNotes = String(notes || 'Auto-linked from Discover promotion').slice(0, 255);

  const normalizedTerms = Array.from(new Set(
    (Array.isArray(keywords) ? keywords : [keywords])
      .map((k) => normalizeFolderLinkKeyword(k))
      .filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));

  const explicitIds = Array.from(new Set(
    (Array.isArray(keywordIds) ? keywordIds : [keywordIds])
      .map((id) => Number(id))
      .filter((n) => Number.isInteger(n) && n > 0)
  )).sort((a, b) => a - b);

  if (normalizedTerms.length === 0 && explicitIds.length === 0) return [];

  const byId = new Map();
  for (const id of explicitIds) byId.set(id, '');

  if (normalizedTerms.length > 0) {
    const termEntries = normalizedTerms.map((term) => ({
      term,
      slug: term.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    }));
    const slugList = Array.from(new Set(termEntries.map((e) => e.slug).filter(Boolean)));
    const existingRows = await tx`
      SELECT id, keyword
      FROM tracked_keywords
      WHERE LOWER(keyword) = ANY(${normalizedTerms}::text[])
         OR (${slugList.length > 0}::boolean = TRUE AND canonical_keyword = ANY(${slugList}::text[]))
      ORDER BY id ASC;
    `;
    const byLower = new Map();
    const bySlug = new Map();
    for (const row of (Array.isArray(existingRows) ? existingRows : [])) {
      const kid = Number(row?.id);
      if (!Number.isInteger(kid) || kid <= 0) continue;
      const kwText = String(row.keyword || '').trim();
      const lk = kwText.toLowerCase();
      const slug = String(row.canonical_keyword || lk.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).trim().toLowerCase();
      if (lk && !byLower.has(lk)) byLower.set(lk, { id: kid, keyword: kwText });
      if (slug && !bySlug.has(slug)) bySlug.set(slug, { id: kid, keyword: kwText });
    }

    const missingTerms = [];
    for (const entry of termEntries) {
      const hit = byLower.get(entry.term) || (entry.slug ? bySlug.get(entry.slug) : null);
      if (hit?.id) {
        byId.set(hit.id, hit.keyword || entry.term);
      } else {
        missingTerms.push(entry.term);
      }
    }

    if (missingTerms.length > 0) {
      const insertedRows = await tx`
        INSERT INTO tracked_keywords (keyword, canonical_keyword, category, created_at, updated_at)
        SELECT u.keyword, NULL, ${cleanCategory}, NOW(), NOW()
        FROM UNNEST(${missingTerms}::text[]) AS u(keyword)
        ORDER BY u.keyword ASC
        ON CONFLICT (keyword) DO UPDATE SET
          canonical_keyword = COALESCE(NULLIF(tracked_keywords.canonical_keyword, ''), NULL),
          updated_at = NOW()
        RETURNING id, keyword;
      `;
      for (const row of (Array.isArray(insertedRows) ? insertedRows : [])) {
        const kid = Number(row?.id);
        if (Number.isInteger(kid) && kid > 0) {
          byId.set(kid, String(row.keyword || '').trim());
        }
      }
    }
  }

  const sortedIds = Array.from(byId.keys())
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  if (sortedIds.length === 0) return [];

  await tx`
    INSERT INTO workspace_keywords (
      workspace_id, keyword_id, is_active, last_crawl_status, first_tracked_at, created_at, updated_at
    )
    SELECT ${wid}, u.keyword_id, TRUE, 'pending', NOW(), NOW(), NOW()
    FROM UNNEST(${sortedIds}::int[]) AS u(keyword_id)
    ORDER BY u.keyword_id ASC
    ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
      is_active = TRUE,
      updated_at = NOW()
    WHERE workspace_keywords.is_active IS DISTINCT FROM TRUE;
  `;

  if (fid !== null) {
    await tx`
      INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, is_active, notes, added_at)
      SELECT ${fid}, ${wid}, u.keyword_id, TRUE, n.notes, NOW()
      FROM UNNEST(${sortedIds}::int[]) AS u(keyword_id)
      CROSS JOIN (SELECT ${cleanNotes}::text AS notes) n
      ORDER BY u.keyword_id ASC
      ON CONFLICT (folder_id, keyword_id) DO UPDATE SET
        is_active = TRUE,
        notes = CASE
          WHEN COALESCE(BTRIM(keyword_folder_items.notes), '') = '' AND EXCLUDED.notes <> ''
            THEN EXCLUDED.notes
          ELSE keyword_folder_items.notes
        END
      WHERE keyword_folder_items.is_active IS DISTINCT FROM TRUE
        OR (COALESCE(BTRIM(keyword_folder_items.notes), '') = '' AND EXCLUDED.notes <> '');
    `;

    try {
      await runInSavepoint(tx, 'sp_enroll_kw_newborn_sched', (sp) =>
        initializeFolderKeywordNewbornScheduleTx(sp, {
          workspaceId: wid,
          folderId: fid,
          keywordIds: sortedIds
        })
      );
    } catch (schedErr) {
      console.warn('[campaign-enrollment] Newborn schedule init warning:', schedErr?.message || String(schedErr));
    }
  }

  return sortedIds.map((id) => ({ id, keyword: byId.get(id) || '' }));
}
