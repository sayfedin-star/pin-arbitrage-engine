/**
 * Campaign Tracked Pins & Pin Graph Seeds (`src/modules/workspaces/campaign-tracking-service.mjs`)
 *
 * Layer-4 orchestration split from `workspaces/tracking.mjs`:
 * - Unified 3-source `campaign_tracked_pins` (`search`, `newborn`, `related`)
 * - Campaign-scoped `campaign_pin_graph_seeds`
 * - Migrated 100% onto `workspace_newborn_pins` joined with `universal_master_pins`
 */

import { runInTx, jsonbParam } from '../../db/client.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_TRACKING_SOURCES,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder
} from './context.mjs';
import { assertPinAdmissibleInWorkspace } from './pin-admission-sql.mjs';
import { syncCampaignTopNSerpPins } from './campaign-serp-sync.mjs';
import {
  normalizeCandidateForMasterIngest,
  enrollCampaignTrackedPinsTx,
  findUntrackedCandidateKeywords,
  normalizeFolderLinkKeyword
} from '../keywords/campaign-enrollment.mjs';
import { runModularKeywordIntake } from '../keywords/intake-orchestrator.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';

export { syncCampaignTopNSerpPins };
export { removeCampaignTrackedPin } from './campaign-tracking-dismiss.mjs';
export {
  listCampaignTrackedPins,
  getCampaignTrackedPinsSummary
} from './campaign-tracking-queries.mjs';

/**
 * Adds one or more pins to a Campaign's unified 3-source daily tracking table (`campaign_tracked_pins`).
 * Supports source_type: 'search' | 'newborn' | 'related'.
 */
export async function addCampaignTrackedPins(sql, {
  folderId,
  workspaceId,
  pinIds = [],
  sourceType = 'newborn',
  sourceRef = '',
  verifiedFolder = null,
  executionMode = null,
  execution_mode = null,
  env = null,
  ctx = null
} = {}) {
  const rawExecMode = executionMode ?? execution_mode;
  if (rawExecMode !== undefined && rawExecMode !== null && typeof rawExecMode !== 'string') {
    const err = new Error('execution_mode must be a string.');
    err.status = 400;
    err.code = 'BAD_REQUEST';
    throw err;
  }
  const cleanExecutionMode = typeof rawExecMode === 'string' && rawExecMode.trim() ? rawExecMode.trim() : null;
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
  let intakeResult = null;
  const seedQueryByPin = new Map();

  const matchingNewbornRows = await sql`
    SELECT
      wnp.workspace_id, wnp.pin_id, wnp.stage, wnp.folder_id, wnp.seed_query,
      wnp.crossover_blueprint, wnp.golden_score, wnp.discovery_board_name, wnp.discovery_board_url,
      ump.title, ump.board_id, ump.board_name, ump.board_url, ump.board_order_modified_at,
      ump.creator_username, ump.pinner_username, ump.origin_creator_username,
      ump.clean_domain, ump.destination_url, ump.image_url, ump.description, ump.alt_text,
      ump.dominant_color, ump.visual_annotations, ump.created_at_pinterest,
      ump.save_count, ump.repin_count, ump.comment_count, ump.share_count, ump.reaction_count,
      ump.is_product, ump.is_video, ump.is_repin, ump.is_linkless, ump.is_carousel,
      ump.has_ai_disclosure, ump.seo_noindex_reason, ump.canonical_pin_id, ump.root_pin_id,
      ump.root_age_verified, ump.upload_provenance, ump.creation_method, ump.image_signature, ump.metadata,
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
  }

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
    const { untrackedTerms } = await findUntrackedCandidateKeywords(sql, {
      workspaceId: wid,
      folderId: fid,
      keywords: seedTermsToLink
    });
    if (untrackedTerms.length > 0) {
      intakeResult = await runModularKeywordIntake(sql, {
        keywords: untrackedTerms,
        workspaceId: wid,
        folderId: fid,
        folder_id: fid,
        category: 'Newborn Breakout',
        ...(cleanExecutionMode ? { execution_mode: cleanExecutionMode } : {}),
        env,
        ctx
      });
    }
  }

  await runInTx(sql, async (tx) => {
    if (Array.isArray(matchingNewbornRows) && matchingNewbornRows.length > 0) {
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

    await tx`
      UPDATE workspace_newborn_pins wnp
      SET metadata = jsonb_set(
            CASE WHEN jsonb_typeof(wnp.metadata) = 'object' THEN wnp.metadata ELSE '{}'::jsonb END,
            '{dismissed_folder_ids}',
            COALESCE(
              (
                SELECT jsonb_agg(elem)
                FROM jsonb_array_elements(wnp.metadata->'dismissed_folder_ids') AS elem
                WHERE elem <> ${jsonbParam(tx, fid)} AND elem <> ${jsonbParam(tx, String(fid))}
              ),
              '[]'::jsonb
            ),
            TRUE
          ),
          updated_at = NOW()
      WHERE wnp.workspace_id = ${wid}
        AND wnp.pin_id = ANY(${sortedPinIds}::text[])
        AND jsonb_typeof(wnp.metadata) = 'object'
        AND jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array'
        AND (
          (wnp.metadata->'dismissed_folder_ids') @> ${jsonbParam(tx, [fid])}
          OR (wnp.metadata->'dismissed_folder_ids') @> ${jsonbParam(tx, [String(fid)])}
        );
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
  });

  invalidateFolderCache(fid, wid);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});

  return {
    added: addedCount,
    added_count: addedCount,
    promoted_from_newborn: promotedFromNewbornCount,
    folder_id: fid,
    workspace_id: wid,
    source_type: cleanSource,
    ...(intakeResult ? { intake: intakeResult, keywords_created: intakeResult.keywords || [] } : {})
  };
}
