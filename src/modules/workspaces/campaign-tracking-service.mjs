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
import { runInTx, jsonbParam } from '../../db/client.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache, invalidateWorkspaceCaches } from '../../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_TRACKING_SOURCES,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder
} from './context.mjs';
import { assertPinAdmissibleInWorkspace } from './pin-admission-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from './workspace-velocity-sql.mjs';
import { buildFolderNewbornOwnershipSql } from '../newborn/provenance-sql-helpers.mjs';
import {
  resolveEffectiveCampaignSerpTopN,
  syncCampaignTopNSerpPins
} from './campaign-serp-sync.mjs';
import {
  normalizeCandidateForMasterIngest,
  enrollCampaignTrackedPinsTx,
  ensureFolderKeywordsLinkedTx,
  normalizeFolderLinkKeyword
} from '../keywords/campaign-enrollment.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';

export { syncCampaignTopNSerpPins };

/**
 * Adds one or more pins to a Campaign's unified 3-source daily tracking table (`campaign_tracked_pins`).
 * Supports source_type: 'search' | 'newborn' | 'related'.
 */
export async function addCampaignTrackedPins(sql, { folderId, workspaceId, pinIds = [], sourceType = 'newborn', sourceRef = '', verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);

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
  await assertPinAdmissibleInWorkspace(sql, sortedPinIds, wid, { throwOnMissing: true });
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
export async function listCampaignTrackedPins(sql, { folderId, workspaceId, sourceType = null, limit = 250, offset = 0, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanSource = sourceType && VALID_TRACKING_SOURCES.includes(String(sourceType).toLowerCase())
    ? String(sourceType).toLowerCase()
    : null;
  const lim = Math.max(1, Math.min(500, Number(limit) || 250));
  const off = Math.max(0, Number(offset) || 0);

  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'paged_ctp',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'p.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });

  const rows = await sql`
    WITH paged_ctp AS (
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
        (LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM campaign_tracked_pins ctp
      LEFT JOIN workspace_newborn_pins wnp
        ON wnp.workspace_id = ctp.workspace_id
       AND wnp.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fid}
        AND ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
        AND (${cleanSource}::text IS NULL OR ctp.source_type = ${cleanSource})
      ORDER BY ctp.added_at DESC
      LIMIT ${lim} OFFSET ${off}
    ),
    ${anchorsCteSql}
    SELECT
      p.folder_id,
      p.workspace_id,
      p.pin_id,
      p.source_type,
      p.source_ref,
      p.seed_query,
      p.is_active,
      p.added_at,
      ump.title,
      ump.board_name,
      ump.image_url,
      COALESCE(ump.clean_domain, ump.domain, '') AS domain,
      ump.destination_url,
      ump.creator_username,
      ump.save_count,
      ump.repin_count,
      ws_vel.daily_save_velocity,
      ws_vel.daily_repin_velocity,
      ws_vel.delta_saves_24h,
      ws_vel.delta_repins_24h,
      CASE WHEN COALESCE(ws_span.elapsed_days, 0) >= 5 THEN ump.gains_5d ELSE NULL END AS gains_5d,
      CASE WHEN COALESCE(ws_span.elapsed_days, 0) >= 7 THEN ump.gains_7d ELSE NULL END AS gains_7d,
      CASE WHEN COALESCE(ws_span.elapsed_days, 0) >= 10 THEN ump.gains_10d ELSE NULL END AS gains_10d,
      CASE WHEN COALESCE(ws_span.elapsed_days, 0) >= 15 THEN ump.gains_15d ELSE NULL END AS gains_15d,
      ump.created_at_pinterest,
      ump.last_scraped_at
    FROM paged_ctp p
    LEFT JOIN universal_master_pins ump ON ump.pin_id = p.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = p.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, p.anchor_date) AS anchor_date) resolved_anchor ON TRUE
    ${velLateralSql}
    LEFT JOIN LATERAL (
      SELECT COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS elapsed_days
      FROM pins_daily_metrics pdm
      WHERE resolved_anchor.anchor_date < (NOW() AT TIME ZONE 'UTC')::date
        AND pdm.pin_id = p.pin_id
        AND pdm.recorded_date >= resolved_anchor.anchor_date
    ) ws_span ON TRUE
    ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, p.added_at DESC;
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
export async function getCampaignTrackedPinsSummary(sql, { folderId, workspaceId, sourceType = null, limit = 250, offset = 0, verifiedFolder = null } = {}) {
  const folder = await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const [items, countRows, effectiveSerpTopN] = await Promise.all([
    listCampaignTrackedPins(sql, { folderId: fid, workspaceId: wid, sourceType, limit, offset, verifiedFolder: folder }),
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
 * Atomically removes / dismisses a non-SERP tracked pin from a Campaign:
 * - Deactivates matching `campaign_tracked_pins` rows (`is_active = FALSE`) across matching campaign sources
 * - Persists permanent workspace-wide Dismiss Memory (`workspace_newborn_pins.stage = 'discarded'`)
 *   while strictly preserving `folder_id` and NEVER inserting into `workspace_watchlist`.
 */
export async function removeCampaignTrackedPin(sql, { folderId, workspaceId, pinId, sourceType = null, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanPinId = String(pinId || '').trim();
  const cleanSource = sourceType && VALID_TRACKING_SOURCES.includes(String(sourceType).toLowerCase())
    ? String(sourceType).toLowerCase()
    : null;
  const dismissedIso = new Date().toISOString();

  let deactivated = [];
  let discardedNewborn = 0;

  await runInTx(sql, async (tx) => {
    deactivated = await tx`
      UPDATE campaign_tracked_pins
      SET is_active = FALSE
      WHERE folder_id = ${fid}
        AND workspace_id = ${wid}
        AND pin_id = ${cleanPinId}
        AND is_active = TRUE
        AND (${cleanSource}::text IS NULL OR source_type = ${cleanSource})
      RETURNING pin_id, source_type;
    `;

    const dismissMeta = { dismissed_at: dismissedIso, dismissed_from_folder_id: fid };
    if (Array.isArray(deactivated) && deactivated.length > 0) {
      const nbDiscarded = await tx`
        INSERT INTO workspace_newborn_pins (
          workspace_id, pin_id, folder_id, stage, first_seen_at, last_seen_at, metadata, updated_at
        )
        SELECT ${wid}, ump.pin_id, ${fid}, 'discarded', NOW(), NOW(), ${jsonbParam(tx, dismissMeta)}, NOW()
        FROM universal_master_pins ump
        WHERE ump.pin_id = ${cleanPinId}
        ON CONFLICT (workspace_id, pin_id) DO UPDATE
          SET stage = 'discarded',
              folder_id = COALESCE(workspace_newborn_pins.folder_id, EXCLUDED.folder_id),
              metadata = COALESCE(workspace_newborn_pins.metadata, '{}'::jsonb) || EXCLUDED.metadata,
              updated_at = NOW()
        RETURNING pin_id;
      `;
      discardedNewborn += Array.isArray(nbDiscarded) ? nbDiscarded.length : 0;
    } else {
      const nbOwnSql = buildFolderNewbornOwnershipSql(tx, wid, fid);
      const nbUpdated = await tx`
        UPDATE workspace_newborn_pins wnp
        SET stage = 'discarded',
            folder_id = COALESCE(wnp.folder_id, ${fid}),
            metadata = COALESCE(wnp.metadata, '{}'::jsonb) || ${jsonbParam(tx, dismissMeta)},
            updated_at = NOW()
        WHERE wnp.workspace_id = ${wid}
          AND wnp.pin_id = ${cleanPinId}
          AND wnp.stage <> 'discarded'
          AND (${nbOwnSql})
        RETURNING wnp.pin_id;
      `;
      discardedNewborn += Array.isArray(nbUpdated) ? nbUpdated.length : 0;
    }
  });

  invalidateFolderCache(fid, wid);
  invalidateWorkspaceCaches(wid);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});
  const deactivatedRows = Array.isArray(deactivated) ? deactivated : [];
  const removedCount = deactivatedRows.length > 0 ? deactivatedRows.length : (discardedNewborn > 0 ? 1 : 0);
  return {
    removed: removedCount,
    deactivated_sources: deactivatedRows.map((r) => r.source_type).filter(Boolean),
    discarded_newborn: discardedNewborn > 0,
    pin_id: cleanPinId,
    preserved_folder_id: fid
  };
}
