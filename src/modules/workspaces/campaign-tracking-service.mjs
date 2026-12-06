/**
 * Campaign Tracked Pins & Pin Graph Seeds (`src/modules/workspaces/campaign-tracking-service.mjs`)
 *
 * Layer-4 orchestration split from `workspaces/tracking.mjs`:
 * - Unified 3-source `campaign_tracked_pins` (`search`, `newborn`, `related`)
 * - Campaign-scoped `campaign_pin_graph_seeds`
 * - Migrated 100% onto `workspace_newborn_pins` joined with `universal_master_pins`
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';

const sanitizeCampaignWireUrl = (raw) => (raw ? (sanitizeHttpUrl(String(raw), { allowRelative: false }) || null) : null);
import { runInTx } from '../../db/client.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_TRACKING_SOURCES,
  parsePositiveWorkspaceId,
  assertFolderInWorkspace,
  getWorkspaceSettings
} from './context.mjs';
import {
  normalizeCandidateForMasterIngest,
  enrollCampaignTrackedPinsTx,
  ensureFolderKeywordsLinkedTx,
  normalizeFolderLinkKeyword
} from '../keywords/campaign-enrollment.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';

async function resolveEffectiveCampaignSerpTopN(sql, folder, workspaceId) {
  if (folder?.serp_top_n !== null && folder?.serp_top_n !== undefined && folder?.serp_top_n !== '') {
    const parsed = Math.round(Number(folder.serp_top_n));
    if (Number.isFinite(parsed) && parsed >= 5) {
      return Math.min(100, Math.max(5, parsed));
    }
  }
  const settings = await getWorkspaceSettings(sql, workspaceId);
  const wsDefault = Math.round(Number(settings?.default_serp_top_n ?? 25));
  return Number.isFinite(wsDefault) ? Math.min(100, Math.max(5, wsDefault)) : 25;
}

/**
 * Adds one or more pins to a Campaign's unified 3-source daily tracking table (`campaign_tracked_pins`).
 * Supports source_type: 'search' | 'newborn' | 'related'.
 */
export async function addCampaignTrackedPins(sql, { folderId, workspaceId, pinIds = [], sourceType = 'newborn', sourceRef = '' } = {}) {
  await assertFolderInWorkspace(sql, folderId, workspaceId);

  const cleanSource = String(sourceType || '').trim().toLowerCase();
  if (!VALID_TRACKING_SOURCES.includes(cleanSource)) {
    const err = new Error(`Invalid source_type. Allowed values: ${VALID_TRACKING_SOURCES.join(', ')}`);
    err.status = 400;
    throw err;
  }

  const cleanPinIds = Array.from(
    new Set(
      (Array.isArray(pinIds) ? pinIds : [pinIds])
        .map((id) => String(id || '').trim())
        .filter((id) => /^[0-9]{10,30}$/.test(id))
    )
  );

  if (cleanPinIds.length === 0) {
    return { added: 0, added_count: 0, folder_id: Number(folderId), source_type: cleanSource };
  }

  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number(folderId);
  const cleanRef = String(sourceRef || '').trim().slice(0, 255);
  const sortedPinIds = [...cleanPinIds].sort((a, b) => a.localeCompare(b));
  const stubPillar = cleanSource === 'newborn' ? 'newborn' : (cleanSource === 'related' ? 'related' : 'keyword');

  let addedCount = 0;
  let promotedFromNewbornCount = 0;
  const seedQueryByPin = new Map();

  await runInTx(sql, async (tx) => {
    const matchingNewbornRows = await tx`
      SELECT
        wnp.workspace_id,
        wnp.pin_id,
        wnp.stage,
        wnp.folder_id,
        wnp.seed_query,
        wnp.crossover_blueprint,
        wnp.golden_score,
        wnp.discovery_board_name,
        wnp.discovery_board_url,
        ump.title,
        ump.board_id,
        ump.board_name,
        ump.board_url,
        ump.board_order_modified_at,
        ump.creator_username,
        ump.pinner_username,
        ump.origin_creator_username,
        ump.clean_domain,
        ump.destination_url,
        ump.image_url,
        ump.description,
        ump.alt_text,
        ump.dominant_color,
        ump.visual_annotations,
        ump.created_at_pinterest,
        ump.save_count,
        ump.repin_count,
        ump.comment_count,
        ump.share_count,
        ump.reaction_count,
        ump.is_product,
        ump.is_video,
        ump.is_repin,
        ump.is_linkless,
        ump.is_carousel,
        ump.has_ai_disclosure,
        ump.seo_noindex_reason,
        ump.canonical_pin_id,
        ump.root_pin_id,
        ump.root_age_verified,
        ump.upload_provenance,
        ump.creation_method,
        ump.image_signature,
        ump.metadata,
        (ump.pin_id IS NULL) AS missing_in_master
      FROM workspace_newborn_pins wnp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.workspace_id = ${wid}
        AND wnp.pin_id = ANY(${sortedPinIds}::text[])
        AND (ump.pin_id IS NULL OR ${cleanSource} = 'newborn')
      ORDER BY wnp.pin_id ASC;
    `;

    if (Array.isArray(matchingNewbornRows) && matchingNewbornRows.length > 0) {
      for (const c of matchingNewbornRows) {
        const derivedSeed = String(c.seed_query || c.crossover_blueprint?.primary_keyword || '').trim();
        if (derivedSeed) seedQueryByPin.set(String(c.pin_id), derivedSeed);
      }

      const toHydrateMaster = matchingNewbornRows.filter((c) => c.missing_in_master === true);
      if (toHydrateMaster.length > 0) {
        const masterBatch = toHydrateMaster.map(normalizeCandidateForMasterIngest);
        await ingestPinsBatch(tx, masterBatch, { pillar: cleanSource === 'newborn' ? 'newborn' : 'campaign', inTransaction: true });
      }

      if (cleanSource === 'newborn') {
        promotedFromNewbornCount = matchingNewbornRows.length;
        const promotedPinIds = matchingNewbornRows.map((c) => String(c.pin_id)).sort((a, b) => a.localeCompare(b));
        await tx`
          UPDATE workspace_newborn_pins
          SET
            stage = CASE WHEN stage = 'discovered' OR stage = 'watchlist' THEN 'promoted' ELSE stage END,
            folder_id = COALESCE(folder_id, ${fid}),
            promoted_at = COALESCE(promoted_at, NOW()),
            updated_at = NOW()
          WHERE workspace_id = ${wid}
            AND pin_id = ANY(${promotedPinIds}::text[]);
        `;
      }
    }

    await tx`
      INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
      SELECT p_id, ${stubPillar}, NOW(), NOW()
      FROM UNNEST(${sortedPinIds}::text[]) AS p_id
      ORDER BY p_id ASC
      ON CONFLICT (pin_id) DO NOTHING;
    `;

    addedCount = await enrollCampaignTrackedPinsTx(tx, {
      folderId: fid,
      workspaceId: wid,
      pinIds: sortedPinIds,
      sourceType: cleanSource,
      sourceRef: cleanRef,
      seedQueryByPin,
      defaultSeedQuery: cleanSource === 'newborn' && cleanRef ? cleanRef : null
    });

    const seedTermsToLink = [];
    for (const sq of seedQueryByPin.values()) {
      const normalized = normalizeFolderLinkKeyword(sq);
      if (normalized) seedTermsToLink.push(normalized);
    }
    if (cleanSource === 'newborn' && cleanRef) {
      const normalizedRef = normalizeFolderLinkKeyword(cleanRef);
      if (normalizedRef) seedTermsToLink.push(normalizedRef);
    }
    if (seedTermsToLink.length > 0) {
      await ensureFolderKeywordsLinkedTx(tx, {
        folderId: fid,
        workspaceId: wid,
        keywords: seedTermsToLink,
        category: 'Newborn Breakout',
        notes: 'Auto-linked from Campaign promotion'
      });
    }
  });

  invalidateFolderCache(fid, wid);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});

  return {
    added: addedCount,
    added_count: addedCount,
    promoted_from_newborn: promotedFromNewbornCount,
    folder_id: fid,
    workspace_id: wid,
    source_type: cleanSource
  };
}

/**
 * Lists tracked pins for a Campaign, enriched with live `universal_master_pins` metrics and decoded HTML entities.
 */
export async function listCampaignTrackedPins(sql, { folderId, workspaceId, sourceType = null, limit = 250, offset = 0 } = {}) {
  await assertFolderInWorkspace(sql, folderId, workspaceId);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanSource = sourceType && VALID_TRACKING_SOURCES.includes(String(sourceType).toLowerCase())
    ? String(sourceType).toLowerCase()
    : null;
  const lim = Math.max(1, Math.min(500, Number(limit) || 250));
  const off = Math.max(0, Number(offset) || 0);

  const rows = await sql`
    SELECT
      ctp.folder_id,
      ctp.workspace_id,
      ctp.pin_id,
      ctp.source_type,
      ctp.source_ref,
      COALESCE(
        NULLIF(TRIM(ctp.seed_query), ''),
        NULLIF(TRIM(wnp.seed_query), '')
      ) AS seed_query,
      ctp.is_active,
      ctp.added_at,
      ump.title,
      ump.board_name,
      ump.image_url,
      COALESCE(ump.clean_domain, ump.domain, '') AS domain,
      ump.destination_url,
      ump.creator_username,
      ump.save_count,
      ump.repin_count,
      ump.daily_save_velocity,
      ump.daily_repin_velocity,
      ump.delta_saves_24h,
      ump.delta_repins_24h,
      ump.gains_5d,
      ump.gains_7d,
      ump.gains_10d,
      ump.gains_15d,
      ump.created_at_pinterest,
      ump.last_scraped_at
    FROM campaign_tracked_pins ctp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
    LEFT JOIN workspace_newborn_pins wnp
      ON wnp.workspace_id = ctp.workspace_id
     AND wnp.pin_id = ctp.pin_id
    WHERE ctp.folder_id = ${fid}
      AND ctp.workspace_id = ${wid}
      AND ctp.is_active = TRUE
      AND (${cleanSource}::text IS NULL OR ctp.source_type = ${cleanSource})
    ORDER BY COALESCE(ump.daily_save_velocity, 0) DESC, ctp.added_at DESC
    LIMIT ${lim} OFFSET ${off};
  `;

  return (Array.isArray(rows) ? rows : []).map((r) => ({
    ...r,
    title: decodeHtmlEntities(r.title || ''),
    board_name: decodeHtmlEntities(r.board_name || ''),
    image_url: sanitizeCampaignWireUrl(r.image_url),
    destination_url: sanitizeCampaignWireUrl(r.destination_url)
  }));
}

/**
 * Returns enriched tracked pins plus per-source counts (`all`, `search`, `newborn`, `related`).
 */
export async function getCampaignTrackedPinsSummary(sql, { folderId, workspaceId, sourceType = null, limit = 250, offset = 0 } = {}) {
  const folder = await assertFolderInWorkspace(sql, folderId, workspaceId);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const [items, countRows, effectiveSerpTopN] = await Promise.all([
    listCampaignTrackedPins(sql, { folderId: fid, workspaceId: wid, sourceType, limit, offset }),
    sql`
      SELECT source_type, COUNT(*)::int AS cnt
      FROM campaign_tracked_pins
      WHERE folder_id = ${fid}
        AND workspace_id = ${wid}
        AND is_active = TRUE
      GROUP BY source_type;
    `,
    resolveEffectiveCampaignSerpTopN(sql, folder, wid)
  ]);

  const sourceCounts = { all: 0, search: 0, newborn: 0, related: 0 };
  for (const row of (Array.isArray(countRows) ? countRows : [])) {
    const key = String(row.source_type || '').toLowerCase();
    const cnt = Number(row.cnt || 0);
    if (key in sourceCounts) {
      sourceCounts[key] = cnt;
      sourceCounts.all += cnt;
    }
  }
  if (sourceCounts.all === 0 && items.length > 0) {
    for (const item of items) {
      const key = String(item.source_type || '').toLowerCase();
      if (key in sourceCounts) {
        sourceCounts[key] += 1;
        sourceCounts.all += 1;
      }
    }
  }

  return {
    folder_id: fid,
    workspace_id: wid,
    serp_top_n: effectiveSerpTopN,
    items,
    total: sourceType && sourceCounts[String(sourceType).toLowerCase()] != null
      ? sourceCounts[String(sourceType).toLowerCase()]
      : sourceCounts.all,
    source_counts: sourceCounts
  };
}

/**
 * Syncs Top-N active SERP pins from all keywords in a Campaign into `campaign_tracked_pins` (`source_type = 'search'`).
 */
export async function syncCampaignTopNSerpPins(sql, { folderId, workspaceId, topN = null } = {}) {
  const folder = await assertFolderInWorkspace(sql, folderId, workspaceId);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanTopN = topN !== null && topN !== undefined && topN !== ''
    ? (() => {
        const parsed = Math.round(Number(topN));
        return Number.isFinite(parsed) ? Math.min(100, Math.max(5, parsed)) : 25;
      })()
    : await resolveEffectiveCampaignSerpTopN(sql, folder, wid);

  const topSerpRows = await sql`
    SELECT DISTINCT ksp.pin_id
    FROM keyword_folder_items kfi
    JOIN keyword_serp_positions ksp
      ON ksp.workspace_id = kfi.workspace_id
     AND ksp.keyword_id = kfi.keyword_id
    WHERE kfi.folder_id = ${fid}
      AND kfi.workspace_id = ${wid}
      AND kfi.is_active = TRUE
      AND ksp.is_displaced = FALSE
      AND ksp.rank_position IS NOT NULL
      AND ksp.rank_position >= 1
      AND ksp.rank_position <= ${cleanTopN}
      AND ksp.pin_id IS NOT NULL
      AND ksp.pin_id <> ''
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
      )
    ORDER BY ksp.pin_id ASC;
  `;

  const pinIds = (Array.isArray(topSerpRows) ? topSerpRows : [])
    .map((r) => String(r.pin_id || '').trim())
    .filter((id) => /^[0-9]{10,30}$/.test(id));

  if (pinIds.length === 0) {
    const staleRows = await sql`
      UPDATE campaign_tracked_pins
      SET is_active = FALSE
      WHERE folder_id = ${fid}
        AND workspace_id = ${wid}
        AND source_type = 'search'
        AND is_active = TRUE
      RETURNING pin_id;
    `;
    return {
      synced: 0,
      deactivated: Array.isArray(staleRows) ? staleRows.length : 0,
      top_n: cleanTopN,
      folder_id: fid,
      workspace_id: wid,
      source_type: 'search'
    };
  }

  const res = await addCampaignTrackedPins(sql, {
    folderId: fid,
    workspaceId: wid,
    pinIds,
    sourceType: 'search',
    sourceRef: `serp_top_${cleanTopN}`
  });

  const staleRows = await sql`
    UPDATE campaign_tracked_pins
    SET is_active = FALSE
    WHERE folder_id = ${fid}
      AND workspace_id = ${wid}
      AND source_type = 'search'
      AND is_active = TRUE
      AND NOT (pin_id = ANY(${pinIds}::text[]))
    RETURNING pin_id;
  `;

  return {
    synced: res.added,
    deactivated: Array.isArray(staleRows) ? staleRows.length : 0,
    top_n: cleanTopN,
    folder_id: fid,
    workspace_id: wid,
    source_type: 'search'
  };
}

/**
 * Removes a tracked pin from a Campaign (and detaches matching `workspace_newborn_pins.folder_id`).
 */
export async function removeCampaignTrackedPin(sql, { folderId, workspaceId, pinId, sourceType = null } = {}) {
  await assertFolderInWorkspace(sql, folderId, workspaceId);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanPinId = String(pinId || '').trim();
  const cleanSource = sourceType && VALID_TRACKING_SOURCES.includes(String(sourceType).toLowerCase())
    ? String(sourceType).toLowerCase()
    : null;

  const deleted = await sql`
    DELETE FROM campaign_tracked_pins
    WHERE folder_id = ${fid}
      AND workspace_id = ${wid}
      AND pin_id = ${cleanPinId}
      AND (${cleanSource}::text IS NULL OR source_type = ${cleanSource})
    RETURNING pin_id, source_type;
  `;

  let detachedNewborn = 0;
  if (cleanSource === null || cleanSource === 'newborn') {
    const nbDetached = await sql`
      UPDATE workspace_newborn_pins
      SET folder_id = NULL, updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND pin_id = ${cleanPinId}
        AND folder_id = ${fid}
      RETURNING pin_id;
    `;
    detachedNewborn += Array.isArray(nbDetached) ? nbDetached.length : 0;
  }

  invalidateFolderCache(fid, wid);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});
  const removedCount = (Array.isArray(deleted) ? deleted.length : 0) + (detachedNewborn > 0 && (!Array.isArray(deleted) || deleted.length === 0) ? 1 : 0);
  return { removed: removedCount, pin_id: cleanPinId };
}
