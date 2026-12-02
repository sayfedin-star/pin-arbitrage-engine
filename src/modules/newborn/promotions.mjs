/**
 * src/modules/newborn/promotions.mjs
 *
 * Multi-Destination Promotion Services for Newborn Candidates & Rookie Creators:
 * - `normalizeCandidateForMasterIngest`
 * - `promoteNewbornCandidates` (universal_master_pins + pins_daily_metrics + campaign_tracked_pins / workspace_watchlist + optional keyword/seeds)
 * - `promoteNewbornRookies` (competitor_profiles + competitor_history_snapshots + optional folder link)
 */

import {
  invalidateEdgeCache,
  isValidPinId
} from '../../http/security-and-response.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';
import { addKeyword } from '../keywords/settings.mjs';
import {
  normalizeCandidateForMasterIngest,
  enrollCampaignTrackedPinsTx,
  ensureFolderKeywordsLinkedTx,
  normalizeFolderLinkKeyword
} from '../keywords/campaign-enrollment.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import { bulkCreateClusterSeedsService } from '../related-pins/seed-writer.mjs';
import { normalizePinterestUsername, isDeadZeroOrOneCreator } from '../../domain/normalizers.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';

/**
 * Shared atomic helper to enroll folder-less standalone Track Daily pins into
 * `workspace_watchlist (entity_type = 'pin')` inside an active transaction.
 */
async function enrollStandaloneWatchlistPinsTx(tx, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  pinIds = [],
  notes = ''
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanNotes = String(notes || '').trim().slice(0, 500);
  const sortedIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : []).map((id) => String(id || '').trim()).filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));
  if (sortedIds.length === 0) return 0;

  const rows = await tx`
    INSERT INTO workspace_watchlist (
      workspace_id, entity_type, entity_key, creator_tracking_mode, notes, created_at, updated_at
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
 * atomic PostgreSQL transaction (`sql.begin()`):
 * - `universal_master_pins` + `pins_daily_metrics`
 * - Campaign Folder tracking (`campaign_tracked_pins` with `source_type = 'newborn'`, zero fake SERP rows)
 * - Standalone folder-less tracking (`workspace_watchlist` with `entity_type = 'pin'`)
 * - Optional Tracked Keyword (`tracked_keywords` + `keyword_folder_items` only when explicitly requested)
 * - Optional Discovery Cluster Seeds (`cluster_seeds`)
 *
 * Invalidates ONLY real existing caches (`invalidateEdgeCache`, `invalidateGlobalPulseCache`, `invalidateFolderCache`).
 */
export async function promoteNewbornCandidates(sql, options = {}) {
  const {
    pinIds = [],
    destinations = {},
    source = 'manual',
    notes = '',
    workspaceId = null
  } = options;

  const cleanPinIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .map((id) => String(id || '').trim())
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
    const folderMeta = await assertFolderInWorkspace(sql, numericFolderId, resolvedWorkspaceId);
    if (folderMeta?.workspace_id) resolvedWorkspaceId = Number(folderMeta.workspace_id);
  }

  const candidateRows = await sql`
    SELECT *
    FROM newborn_candidates
    WHERE workspace_id = ${resolvedWorkspaceId}
      AND pin_id = ANY(${cleanPinIds}::text[])
    ORDER BY pin_id ASC;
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
  const createdKeywords = [];
  let clusterSeedsCreated = 0;
  const promotedIds = candidateRows.map((c) => String(c.pin_id)).sort((a, b) => a.localeCompare(b));

  const runInTx = async (fn) => (typeof sql.begin === 'function' ? sql.begin(fn) : fn(sql));

  await runInTx(async (tx) => {
    // 1. Ingest into universal_master_pins + pins_daily_metrics
    if (promoteToDailySsot || numericFolderId !== null || promoteKeyword) {
      const masterBatch = candidateRows.map(normalizeCandidateForMasterIngest);
      await ingestPinsBatch(tx, masterBatch, { pillar: 'newborn', inTransaction: true });
      appliedDestinations.push('daily_ssot');
    }

    // 2A. Auto-link source keywords whenever promoting into a Campaign Folder OR explicitly requested.
    // Strictly NEVER fabricate fake `keyword_serp_positions` rows — only authentic `tracked_keywords` + `keyword_folder_items`.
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
        const sq = normalizeFolderLinkKeyword(String(c.seed_query || c.crossover_blueprint?.primary_keyword || '').trim());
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
          const kwRow = await addKeyword(tx, { keyword: kwTerm, category: 'Newborn Breakout', workspaceId: resolvedWorkspaceId });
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
        const sq = c.seed_query || c.crossover_blueprint?.primary_keyword || null;
        if (sq) seedQueryByPin.set(String(c.pin_id), sq);
      }
      campaignTrackedCreated = await enrollCampaignTrackedPinsTx(tx, {
        folderId: numericFolderId,
        workspaceId: resolvedWorkspaceId,
        pinIds: promotedIds,
        sourceType: 'newborn',
        sourceRef: String(source || 'discover_promote').slice(0, 255),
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

    // 4. Mark staging rows as promoted (sorted pin_ids for deterministic lock order)
    await tx`
      UPDATE newborn_candidates
      SET
        stage = 'promoted',
        folder_id = COALESCE(${numericFolderId}, folder_id),
        promoted_at = COALESCE(promoted_at, NOW()),
        promoted_destinations = ${jsonbParam(tx, appliedDestinations)},
        updated_at = NOW()
      WHERE workspace_id = ${resolvedWorkspaceId}
        AND pin_id = ANY(${promotedIds}::text[]);
    `;
  });

  // 5. Real Cache Invalidations
  const edgePrefixes = [`ws:${resolvedWorkspaceId}:newborn`, 'newborn', 'pins', 'api:overview'];
  if (createdKeywords.length > 0) edgePrefixes.push('keywords');
  if (numericFolderId !== null) {
    edgePrefixes.push('folders');
    invalidateFolderCache(numericFolderId, resolvedWorkspaceId);
  }
  if (watchlistTrackedCreated > 0) {
    edgePrefixes.push(`ws:${resolvedWorkspaceId}:watchlist`);
  }
  if (promoteClusterSeeds) {
    edgePrefixes.push('api:seeds');
  }
  await invalidateEdgeCache(...edgePrefixes);
  await invalidateGlobalPulseCache(resolvedWorkspaceId, numericFolderId).catch(() => {});

  return {
    ok: true,
    promoted_count: promotedIds.length,
    pin_ids: promotedIds,
    destinations_applied: appliedDestinations,
    anchors_created: anchorsCreated,
    campaign_tracked_count: campaignTrackedCreated,
    watchlist_tracked_count: watchlistTrackedCreated,
    keywords_created: createdKeywords,
    cluster_seeds_created: clusterSeedsCreated
  };
}

/**
 * Promotes staged Rookie Creators from `newborn_rookie_accounts` into `/accounts` (`competitor_profiles`)
 * inside a single atomic transaction (`sql.begin()`), recording an opening `competitor_history_snapshots`
 * row and optionally linking to a Campaign Folder.
 */
export async function promoteNewbornRookies(sql, options = {}) {
  const {
    usernames = [],
    trackingMode = 'pulse_only',
    folderId = null,
    workspaceId = DEFAULT_WORKSPACE_ID,
    source = 'manual'
  } = options;

  const cleanUsernames = Array.from(new Set(
    (Array.isArray(usernames) ? usernames : [usernames])
      .map((u) => normalizePinterestUsername(u))
      .filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));

  if (cleanUsernames.length === 0) {
    return { ok: true, promoted_count: 0, competitors: [] };
  }

  let resolvedWorkspaceId = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const numericFolderId = folderId !== null && folderId !== '' && Number(folderId) > 0 ? Number(folderId) : null;
  if (numericFolderId !== null) {
    const folderMeta = await assertFolderInWorkspace(sql, numericFolderId, resolvedWorkspaceId);
    if (folderMeta?.workspace_id) resolvedWorkspaceId = Number(folderMeta.workspace_id);
  }

  const rookieRows = await sql`
    SELECT *
    FROM newborn_rookie_accounts
    WHERE workspace_id = ${resolvedWorkspaceId}
      AND username = ANY(${cleanUsernames}::text[])
    ORDER BY username ASC;
  `;

  if (!Array.isArray(rookieRows) || rookieRows.length === 0) {
    return { ok: false, status: 404, promoted_count: 0, competitors: [], message: 'No matching rookie accounts found in staging.' };
  }

  const aliveRookieRows = rookieRows.filter((r) => !isDeadZeroOrOneCreator({
    monthly_reach: r.monthly_reach ?? 0,
    profile_views: r.profile_views ?? 0,
    is_synced: true
  }));
  const skippedDeadCount = rookieRows.length - aliveRookieRows.length;

  if (aliveRookieRows.length === 0) {
    return {
      ok: true,
      promoted_count: 0,
      skipped_dead_count: skippedDeadCount,
      competitors: [],
      message: 'All selected rookie accounts had (0,0) or (1,1) dead metrics and were excluded.'
    };
  }

  const mode = trackingMode === 'full' ? 'full' : 'pulse_only';
  const promotedCompetitors = [];
  const runInTx = async (fn) => (typeof sql.begin === 'function' ? sql.begin(fn) : fn(sql));

  await runInTx(async (tx) => {
    for (const r of aliveRookieRows) {
      const [comp] = await tx`
        INSERT INTO competitor_profiles (
          username, display_name, avatar_url, website_url,
          monthly_reach, profile_views, total_pins, total_boards, follower_count,
          tracking_mode, source_folder_id, tags, is_active, last_synced_at, created_at, updated_at
        )
        VALUES (
          ${r.username},
          ${r.display_name || r.username},
          ${r.avatar_url || null},
          ${r.website_url || null},
          ${Number(r.monthly_reach ?? 0)},
          ${Number(r.profile_views ?? 0)},
          ${Number(r.pin_count ?? 0)},
          ${Number(r.board_count ?? 0)},
          ${Number(r.follower_count ?? 0)},
          ${mode},
          ${numericFolderId},
          ARRAY['newborn_rookie']::text[],
          TRUE,
          NOW(),
          NOW(),
          NOW()
        )
        ON CONFLICT (username) DO UPDATE SET
          display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), competitor_profiles.display_name),
          avatar_url = COALESCE(EXCLUDED.avatar_url, competitor_profiles.avatar_url),
          website_url = COALESCE(EXCLUDED.website_url, competitor_profiles.website_url),
          monthly_reach = GREATEST(COALESCE(competitor_profiles.monthly_reach, 0), EXCLUDED.monthly_reach),
          profile_views = GREATEST(COALESCE(competitor_profiles.profile_views, 0), EXCLUDED.profile_views),
          follower_count = GREATEST(COALESCE(competitor_profiles.follower_count, 0), EXCLUDED.follower_count),
          is_active = TRUE,
          updated_at = NOW()
        RETURNING id, username, tracking_mode;
      `;

      if (comp?.id) {
        promotedCompetitors.push({
          competitor_id: Number(comp.id),
          username: comp.username,
          tracking_mode: comp.tracking_mode
        });

        await tx`
          INSERT INTO competitor_history_snapshots (
            competitor_id, monthly_reach, profile_views, follower_count, total_pins, total_boards, recorded_date
          )
          VALUES (
            ${Number(comp.id)},
            ${Number(r.monthly_reach ?? 0)},
            ${Number(r.profile_views ?? 0)},
            ${Number(r.follower_count ?? 0)},
            ${Number(r.pin_count ?? 0)},
            ${Number(r.board_count ?? 0)},
            (NOW() AT TIME ZONE 'UTC')::date
          )
          ON CONFLICT (competitor_id, recorded_date) DO UPDATE SET
            monthly_reach = GREATEST(competitor_history_snapshots.monthly_reach, EXCLUDED.monthly_reach),
            profile_views = GREATEST(competitor_history_snapshots.profile_views, EXCLUDED.profile_views),
            follower_count = GREATEST(competitor_history_snapshots.follower_count, EXCLUDED.follower_count);
        `;

        if (numericFolderId !== null) {
          await tx`
            INSERT INTO folder_competitor_items (folder_id, competitor_id, source, added_at)
            VALUES (${numericFolderId}, ${Number(comp.id)}, ${String(source || 'newborn').slice(0, 32)}, NOW())
            ON CONFLICT (folder_id, competitor_id) DO NOTHING;
          `;
        }

        await tx`
          UPDATE newborn_rookie_accounts
          SET
            stage = 'promoted',
            promoted_competitor_id = ${Number(comp.id)},
            promoted_at = COALESCE(promoted_at, NOW()),
            updated_at = NOW()
          WHERE workspace_id = ${resolvedWorkspaceId}
            AND username = ${r.username};
        `;
      }
    }
  });

  const edgePrefixes = [`ws:${resolvedWorkspaceId}:newborn`, 'newborn', 'creators'];
  if (numericFolderId !== null) {
    edgePrefixes.push('folders');
    invalidateFolderCache(numericFolderId, resolvedWorkspaceId);
  }
  await invalidateEdgeCache(...edgePrefixes);
  await invalidateGlobalPulseCache(resolvedWorkspaceId, numericFolderId).catch(() => {});

  return {
    ok: true,
    promoted_count: promotedCompetitors.length,
    competitors: promotedCompetitors
  };
}
