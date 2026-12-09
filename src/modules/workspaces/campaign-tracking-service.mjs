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
  resolveVerifiedFolder
} from './context.mjs';
import { assertPinAdmissibleInWorkspace } from './pin-admission-sql.mjs';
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
        (LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AT TIME ZONE 'UTC')::date AS anchor_date,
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
        ump.last_scraped_at,
        CASE
          WHEN ump.daily_save_velocity IS NOT NULL
            AND ump.daily_save_velocity <> 0
            AND (LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            AND EXISTS (
              SELECT 1
              FROM pins_daily_metrics pdm_chk
              WHERE pdm_chk.pin_id = ctp.pin_id
                AND pdm_chk.recorded_date >= (LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AT TIME ZONE 'UTC')::date
              OFFSET 1 LIMIT 1
            )
          THEN ump.daily_save_velocity
          ELSE 0
        END AS sort_velocity
      FROM campaign_tracked_pins ctp
      LEFT JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      LEFT JOIN workspace_newborn_pins wnp
        ON wnp.workspace_id = ctp.workspace_id
       AND wnp.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fid}
        AND ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
        AND (${cleanSource}::text IS NULL OR ctp.source_type = ${cleanSource})
      ORDER BY sort_velocity DESC, ctp.added_at DESC
      LIMIT ${lim} OFFSET ${off}
    )
    SELECT
      p.folder_id,
      p.workspace_id,
      p.pin_id,
      p.source_type,
      p.source_ref,
      p.seed_query,
      p.is_active,
      p.added_at,
      p.title,
      p.board_name,
      p.image_url,
      p.domain,
      p.destination_url,
      p.creator_username,
      p.save_count,
      p.repin_count,
      CASE WHEN COALESCE(pa.has_multi_day, FALSE) THEN p.daily_save_velocity ELSE NULL END AS daily_save_velocity,
      CASE WHEN COALESCE(pa.has_multi_day, FALSE) THEN p.daily_repin_velocity ELSE NULL END AS daily_repin_velocity,
      CASE WHEN COALESCE(pa.has_multi_day, FALSE) THEN p.delta_saves_24h ELSE NULL END AS delta_saves_24h,
      CASE WHEN COALESCE(pa.has_multi_day, FALSE) THEN p.delta_repins_24h ELSE NULL END AS delta_repins_24h,
      CASE WHEN COALESCE(pa.elapsed_days, 0) >= 5 THEN p.gains_5d ELSE NULL END AS gains_5d,
      CASE WHEN COALESCE(pa.elapsed_days, 0) >= 7 THEN p.gains_7d ELSE NULL END AS gains_7d,
      CASE WHEN COALESCE(pa.elapsed_days, 0) >= 10 THEN p.gains_10d ELSE NULL END AS gains_10d,
      CASE WHEN COALESCE(pa.elapsed_days, 0) >= 15 THEN p.gains_15d ELSE NULL END AS gains_15d,
      p.created_at_pinterest,
      p.last_scraped_at
    FROM paged_ctp p
    LEFT JOIN LATERAL (
      SELECT
        (COUNT(*) >= 2 AND MAX(pdm.recorded_date) > MIN(pdm.recorded_date)) AS has_multi_day,
        COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS elapsed_days
      FROM pins_daily_metrics pdm
      WHERE p.anchor_date < (NOW() AT TIME ZONE 'UTC')::date
        AND pdm.pin_id = p.pin_id
        AND pdm.recorded_date >= p.anchor_date
    ) pa ON TRUE
    ORDER BY p.sort_velocity DESC, p.added_at DESC;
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
 * Removes a tracked pin from a Campaign while strictly preserving `workspace_newborn_pins.folder_id`
 * so campaign ownership and velocity-tracking scoping are never orphaned.
 */
export async function removeCampaignTrackedPin(sql, { folderId, workspaceId, pinId, sourceType = null, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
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

  let revertedNewborn = 0;
  if (cleanSource === null || cleanSource === 'newborn') {
    const nbReverted = await sql`
      UPDATE workspace_newborn_pins
      SET stage = CASE WHEN stage = 'promoted' THEN 'discovered' ELSE stage END,
          updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND pin_id = ${cleanPinId}
        AND folder_id = ${fid}
        AND stage = 'promoted'
      RETURNING pin_id;
    `;
    revertedNewborn += Array.isArray(nbReverted) ? nbReverted.length : 0;
  }

  invalidateFolderCache(fid, wid);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});
  const removedCount = (Array.isArray(deleted) ? deleted.length : 0) + (revertedNewborn > 0 && (!Array.isArray(deleted) || deleted.length === 0) ? 1 : 0);
  return { removed: removedCount, pin_id: cleanPinId, preserved_folder_id: fid };
}
