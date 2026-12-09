/**
 * src/modules/newborn/promotions.mjs
 *
 * Multi-Destination Promotion Service for Newborn Candidates (`< 500 LOC`).
 * - Migrated 100% onto `workspace_newborn_pins JOIN universal_master_pins`.
 * - Uses `workspace_watchlist.sweep_mode = 'metrics_only'`.
 * - Auto-enrolls tracked creator pins via `autoEnrollCreatorTrackedPinsBatch(..., { enrollmentSource: 'auto_newborn' })`.
 * - Pins-only promotion flow (rookie subsystem retired).
 */

import { invalidateWorkspaceEdgeCache, isValidPinId } from '../../http/security-and-response.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { addKeyword } from '../keywords/settings.mjs';
import {
  normalizeCandidateForMasterIngest,
  enrollCampaignTrackedPinsTx,
  ensureFolderKeywordsLinkedTx,
  normalizeFolderLinkKeyword
} from '../keywords/campaign-enrollment.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import { bulkCreateClusterSeedsService } from '../related-pins/seed-writer.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';

/**
 * Shared atomic helper to enroll folder-less standalone Track Daily pins into
 * `workspace_watchlist (entity_type = 'pin', sweep_mode = 'metrics_only')` inside an active transaction.
 */
async function enrollStandaloneWatchlistPinsTx(tx, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  pinIds = [],
  notes = ''
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 500) : '';
  const sortedIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [])
      .filter((id) => typeof id === 'string' || typeof id === 'number')
      .map((id) => String(id).trim())
      .filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));
  if (sortedIds.length === 0) return 0;

  const rows = await tx`
    INSERT INTO workspace_watchlist (
      workspace_id, entity_type, entity_key, sweep_mode, notes, created_at, updated_at
    )
    SELECT
      ${wid},
      'pin',
      t.pin_id,
      'metrics_only',
      ${cleanNotes},
      NOW(),
      NOW()
    FROM UNNEST(${sortedIds}::text[]) AS t(pin_id)
    ORDER BY t.pin_id ASC
    ON CONFLICT (workspace_id, entity_type, entity_key) DO UPDATE SET
      notes = CASE WHEN EXCLUDED.notes <> '' THEN EXCLUDED.notes ELSE workspace_watchlist.notes END,
      updated_at = NOW()
    RETURNING entity_key;
  `;
  return Array.isArray(rows) && rows.length > 0 ? rows.length : sortedIds.length;
}

/**
 * Promotes staged Newborn candidate pins into selected SSOT destinations inside a single
 * atomic PostgreSQL transaction (`runInTx`):
 * - `universal_master_pins` + `pins_daily_metrics`
 * - Campaign Folder tracking (`campaign_tracked_pins` with `source_type = 'newborn'`, zero fake SERP rows)
 * - Standalone folder-less tracking (`workspace_watchlist` with `entity_type = 'pin'`, `sweep_mode = 'metrics_only'`)
 * - Tracked creator auto-enrollment (`workspace_creator_tracked_pins` with `enrollment_source = 'auto_newborn'`)
 * - Optional Tracked Keyword (`tracked_keywords` + `keyword_folder_items`)
 * - Optional Discovery Cluster Seeds (`cluster_seeds`)
 */
export async function promoteNewbornCandidates(sql, options = {}) {
  const {
    pinIds = [],
    destinations = {},
    source = 'manual',
    notes = '',
    workspaceId = null,
    verifiedFolder = null
  } = options;

  const cleanPinIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .filter((id) => typeof id === 'string' || typeof id === 'number')
      .map((id) => String(id).trim())
      .filter(isValidPinId)
  )).sort((a, b) => a.localeCompare(b));

  if (cleanPinIds.length === 0) {
    return {
      ok: true,
      promoted_count: 0,
      pin_ids: [],
      anchors_created: 0,
      campaign_tracked_count: 0,
      watchlist_tracked_count: 0,
      creator_tracked_count: 0,
      keywords_created: [],
      cluster_seeds_created: 0
    };
  }

  const promoteToDailySsot = destinations.promote_to_daily_ssot !== false;
  const folderId = destinations.promote_to_campaign_folder_id ?? destinations.folder_id ?? null;
  const numericFolderId = folderId !== null && folderId !== '' && Number(folderId) > 0 ? Number(folderId) : null;
  const promoteKeyword = Boolean(destinations.promote_top_annotation_as_keyword || destinations.keyword);
  const explicitKeyword = typeof destinations.keyword === 'string' ? destinations.keyword.trim().toLowerCase() : '';
  const promoteClusterSeeds = Boolean(destinations.promote_to_cluster_seeds);

  let resolvedWorkspaceId = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (numericFolderId !== null) {
    const folderMeta = await resolveVerifiedFolder(sql, numericFolderId, resolvedWorkspaceId, verifiedFolder);
    if (folderMeta?.workspace_id) resolvedWorkspaceId = Number(folderMeta.workspace_id);
  }

  const candidateRows = await sql`
    SELECT
      wnp.*,
      ump.title, ump.description, ump.alt_text, ump.image_url, ump.dominant_color,
      ump.destination_url, ump.domain, ump.clean_domain, ump.is_linkless,
      ump.is_product, ump.is_video, ump.is_carousel, ump.has_ai_disclosure, ump.is_repin,
      ump.upload_provenance, ump.creation_method AS raw_creation_method,
      ump.image_signature, ump.seo_noindex_reason, ump.canonical_pin_id, ump.root_pin_id,
      ump.root_age_verified, ump.is_hydrated, ump.created_at_pinterest,
      ump.save_count, ump.repin_count, ump.comment_count, ump.share_count, ump.reaction_count,
      ump.daily_save_velocity AS save_per_day, ump.daily_repin_velocity AS repin_per_day,
      ump.visual_annotations, ump.creator_username, ump.pinner_username, ump.origin_creator_username,
      COALESCE(NULLIF(wnp.metadata->>'effective_creator_username', ''), ump.origin_creator_username, ump.pinner_username, ump.creator_username) AS effective_creator_username,
      ump.board_id, COALESCE(ump.board_name, wnp.discovery_board_name) AS board_name,
      COALESCE(ump.board_url, wnp.discovery_board_url) AS board_url,
      ump.board_order_modified_at
    FROM workspace_newborn_pins wnp
    JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    WHERE wnp.workspace_id = ${resolvedWorkspaceId}
      AND wnp.pin_id = ANY(${cleanPinIds}::text[])
      AND wnp.stage <> 'discarded'
    ORDER BY wnp.pin_id ASC;
  `;

  if (!Array.isArray(candidateRows) || candidateRows.length === 0) {
    return {
      ok: false,
      status: 404,
      promoted_count: 0,
      pin_ids: [],
      message: 'No matching Newborn candidates found in staging.'
    };
  }

  const appliedDestinations = [];
  let anchorsCreated = 0;
  let campaignTrackedCreated = 0;
  let watchlistTrackedCreated = 0;
  let creatorTrackedCount = 0;
  const createdKeywords = [];
  let clusterSeedsCreated = 0;
  const promotedIds = candidateRows.map((c) => String(c.pin_id)).sort((a, b) => a.localeCompare(b));

  await runInTx(sql, async (tx) => {
    // 1. Ingest into universal_master_pins + pins_daily_metrics
    if (promoteToDailySsot || numericFolderId !== null || promoteKeyword) {
      const masterBatch = candidateRows.map(normalizeCandidateForMasterIngest);
      await ingestPinsBatch(tx, masterBatch, { pillar: 'newborn', inTransaction: true });
      appliedDestinations.push('daily_ssot');
    }

    // 2A. Auto-link source keywords whenever promoting into a Campaign Folder OR explicitly requested.
    const linkedKeywordIds = new Set();
    const unifiedKeywordsToLink = new Set();

    if (promoteKeyword) {
      for (const c of candidateRows) {
        const derivedKw = explicitKeyword ||
          c.crossover_blueprint?.primary_keyword ||
          (Array.isArray(c.visual_annotations) && c.visual_annotations[0]
            ? String(typeof c.visual_annotations[0] === 'string' ? c.visual_annotations[0] : (c.visual_annotations[0]?.name || '')).trim().toLowerCase()
            : '') ||
          String(c.seed_query || '').trim().toLowerCase();
        const normalized = normalizeFolderLinkKeyword(derivedKw);
        if (normalized) unifiedKeywordsToLink.add(normalized);
      }
    } else if (numericFolderId !== null) {
      const normalizedExplicit = normalizeFolderLinkKeyword(explicitKeyword);
      if (normalizedExplicit) unifiedKeywordsToLink.add(normalizedExplicit);
      for (const c of candidateRows) {
        const sq = normalizeFolderLinkKeyword(String(c.metadata?.root_seed_query || c.seed_query || c.crossover_blueprint?.primary_keyword || '').trim());
        if (sq) unifiedKeywordsToLink.add(sq);
      }
    }

    if (unifiedKeywordsToLink.size > 0) {
      if (numericFolderId !== null) {
        const linkedRows = await ensureFolderKeywordsLinkedTx(tx, {
          folderId: numericFolderId,
          workspaceId: resolvedWorkspaceId,
          keywords: Array.from(unifiedKeywordsToLink),
          category: 'Newborn Breakout',
          notes: 'Promoted from Newborn Studio'
        });
        for (const kw of linkedRows) {
          if (!linkedKeywordIds.has(kw.id)) {
            linkedKeywordIds.add(kw.id);
            createdKeywords.push(kw);
          }
        }
      } else {
        for (const kwTerm of unifiedKeywordsToLink) {
          const kwRow = await addKeyword(
            tx,
            { keyword: kwTerm, category: 'Newborn Breakout', workspaceId: resolvedWorkspaceId },
            {
              workspaceId: resolvedWorkspaceId,
              autoLinkDefaultFolder: true
            }
          );
          if (kwRow && kwRow.id && !linkedKeywordIds.has(Number(kwRow.id))) {
            linkedKeywordIds.add(Number(kwRow.id));
            createdKeywords.push({ id: Number(kwRow.id), keyword: kwRow.keyword || kwTerm });
          }
        }
      }
    }
    if (createdKeywords.length > 0) appliedDestinations.push('tracked_keywords');

    // 2B. Campaign Folder tracking (`campaign_tracked_pins`) OR standalone folder-less tracking (`workspace_watchlist`)
    if (numericFolderId !== null) {
      const seedQueryByPin = new Map();
      for (const c of candidateRows) {
        const sq = c.metadata?.root_seed_query || c.seed_query || c.crossover_blueprint?.primary_keyword || null;
        if (sq) seedQueryByPin.set(String(c.pin_id), sq);
      }
      campaignTrackedCreated = await enrollCampaignTrackedPinsTx(tx, {
        folderId: numericFolderId,
        workspaceId: resolvedWorkspaceId,
        pinIds: promotedIds,
        sourceType: 'newborn',
        sourceRef: (typeof source === 'string' && source.trim() ? source.trim() : 'discover_promote').slice(0, 255),
        seedQueryByPin
      });
      anchorsCreated = campaignTrackedCreated;
      appliedDestinations.push(`campaign_folder:${numericFolderId}`);
    } else if (promoteToDailySsot) {
      watchlistTrackedCreated = await enrollStandaloneWatchlistPinsTx(tx, {
        workspaceId: resolvedWorkspaceId,
        pinIds: promotedIds,
        notes: notes || `Promoted from Discover (${String(source || 'manual').slice(0, 32)})`
      });
      anchorsCreated = watchlistTrackedCreated;
      appliedDestinations.push('workspace_watchlist');
    }

    // 2C. Auto-enroll matching tracked creators into `workspace_creator_tracked_pins`
    const creatorEnrollRes = await autoEnrollCreatorTrackedPinsBatch(tx, {
      workspaceId: resolvedWorkspaceId,
      items: candidateRows.map((c) => ({
        pin_id: String(c.pin_id),
        creator_username: c.effective_creator_username || c.creator_username || null,
        origin_creator_username: c.origin_creator_username || null,
        pinner_username: c.pinner_username || null
      })),
      enrollmentSource: 'auto_newborn',
      sourceFolderId: numericFolderId
    });
    creatorTrackedCount = Number(creatorEnrollRes?.enrolled_count || 0);

    // 3. Optional /discovery Cluster Seeds promotion
    if (promoteClusterSeeds) {
      const seedsPayload = candidateRows.map((c) => ({
        pin_id: String(c.pin_id),
        label: String(c.title || c.crossover_blueprint?.primary_keyword || `Newborn ${c.pin_id}`).slice(0, 250),
        is_competitor: true
      }));
      const createdSeeds = await bulkCreateClusterSeedsService(tx, seedsPayload);
      clusterSeedsCreated = Array.isArray(createdSeeds) ? createdSeeds.length : seedsPayload.length;
      appliedDestinations.push('cluster_seeds');
    }

    // 4. Mark staging rows as promoted in `workspace_newborn_pins` (sorted pin_ids for deterministic lock order)
    await tx`
      UPDATE workspace_newborn_pins
      SET
        stage = 'promoted',
        folder_id = COALESCE(folder_id, ${numericFolderId}),
        promoted_at = COALESCE(promoted_at, NOW()),
        promoted_destinations = ${jsonbParam(tx, appliedDestinations)},
        updated_at = NOW()
      WHERE workspace_id = ${resolvedWorkspaceId}
        AND pin_id = ANY(${promotedIds}::text[]);
    `;
  });

  // 5. Real Cache Invalidations
  const edgePrefixes = ['newborn', 'pins', 'api:overview'];
  if (createdKeywords.length > 0) edgePrefixes.push('keywords');
  if (numericFolderId !== null) {
    edgePrefixes.push('folders');
    invalidateFolderCache(numericFolderId, resolvedWorkspaceId);
  }
  if (watchlistTrackedCreated > 0) edgePrefixes.push('watchlist');
  if (promoteClusterSeeds) edgePrefixes.push('api:seeds');
  await invalidateWorkspaceEdgeCache(resolvedWorkspaceId, ...edgePrefixes);
  await invalidateGlobalPulseCache(resolvedWorkspaceId, numericFolderId).catch(() => {});

  return {
    ok: true,
    promoted_count: promotedIds.length,
    pin_ids: promotedIds,
    destinations_applied: appliedDestinations,
    anchors_created: anchorsCreated,
    campaign_tracked_count: campaignTrackedCreated,
    watchlist_tracked_count: watchlistTrackedCreated,
    creator_tracked_count: creatorTrackedCount,
    keywords_created: createdKeywords,
    cluster_seeds_created: clusterSeedsCreated
  };
}
