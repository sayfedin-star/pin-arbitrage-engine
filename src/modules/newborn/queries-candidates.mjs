/**
 * src/modules/newborn/queries-candidates.mjs
 *
 * Candidate Listing, Daily Catch Listing, Stage Updates, and Deletion (`< 430 LOC`).
 * Migrated 100% onto `workspace_newborn_pins wnp JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id`
 * with strict workspace-anchored velocity (`null` on Day 1 within the workspace).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { parseStrictFiniteNumber as parseFiniteOrNull } from '../../lib/validators.mjs';
import { runInTx } from '../../db/client.mjs';
import {
  liveMasterPinPredicateSql,
  normalizeAnnotationTagForGin,
  visualAnnotationHasTagGinSql
} from '../../lib/live-pin-sql.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import { invalidateWorkspaceMutation } from '../workspaces/workspace-invalidation.mjs';
import { assertFolderInWorkspace } from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { creatorAttributionFlagsSql } from '../workspaces/entity-status-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { buildNewbornNotDismissedPinSql } from '../workspaces/campaign-dismissals-sql.mjs';
import { assertRunInWorkspace } from './queries-runs.mjs';
import {
  normalizeLinkFilter,
  buildNewbornSurfaceWhereSql,
  enrichCandidateRow,
  buildCandidateOrderBySql
} from './queries-candidates-helpers.mjs';

const MAX_STAGE_PIN_IDS = 500;
const MAX_CANDIDATES_OFFSET = 50_000;
const compareAscii = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

/**
 * Queries staged `workspace_newborn_pins JOIN universal_master_pins` with strict optional `run_id`
 * isolation (`newborn_run_candidates`), wildcard-escaped search, full filter symmetry (`min_saves`,
 * `min_repins`, `link_filter`, `surface`, etc.), and workspace-anchored velocity.
 */
export async function listNewbornCandidates(sql, filters = {}) {
  const stage = filters.stage && ['discovered', 'watchlist', 'promoted', 'discarded'].includes(String(filters.stage).toLowerCase())
    ? String(filters.stage).toLowerCase()
    : null;
  const wid = parseStrictPositiveInt(filters.workspace_id ?? filters.workspaceId) || 1;
  const runId = parseStrictPositiveInt(filters.run_id);
  const folderId = parseStrictPositiveInt(filters.folder_id);
  const surface = (typeof filters.surface === 'string' || typeof filters.surface === 'number')
    ? String(filters.surface).trim().toLowerCase()
    : null;
  const provenance = filters.provenance ? String(filters.provenance).trim().toUpperCase() : null;
  const creationMethod = filters.creation_method ? String(filters.creation_method).trim().toLowerCase() : null;
  const rawRepinFilter = filters.repin_filter ? String(filters.repin_filter).trim().toLowerCase() : '';
  const repinFilter = rawRepinFilter === 'original' ? false : (rawRepinFilter === 'repin' ? true : null);
  const goldenOnly = filters.golden_only === true || filters.golden_only === 'true';
  const linkFilter = normalizeLinkFilter(filters.link_filter ?? filters.linkFilter, filters.linkless_only ?? filters.linkless);
  const qualifiedOnly = filters.qualified_only === true || filters.qualified_only === 'true';
  const minGoldenScore = parseFiniteOrNull(filters.min_golden_score);
  const minSaves = parseFiniteOrNull(filters.min_saves ?? filters.min_save_count);
  const minRepins = parseFiniteOrNull(filters.min_repins ?? filters.min_repin_count);
  const maxAgeDays = parseFiniteOrNull(filters.max_age_days);
  const rawAnnotation = (typeof filters.annotation === 'string' || typeof filters.annotation === 'number')
    ? String(filters.annotation)
    : '';
  const cleanAnnotationTag = (normalizeAnnotationTagForGin(rawAnnotation) !== '' || rawAnnotation.trim() !== '')
    ? rawAnnotation
    : null;

  const rawSearch = String(filters.search || filters.q || '').trim().toLowerCase();
  const searchPattern = rawSearch ? `%${escapeSqlWildcards(rawSearch)}%` : null;

  const sort = String(filters.sort || 'repins').trim().toLowerCase();
  const rawLim = Number(filters.limit);
  const limit = Number.isFinite(rawLim) && rawLim >= 1 ? Math.min(500, Math.trunc(rawLim)) : 10;
  const rawOff = Number(filters.offset);
  const offset = Number.isFinite(rawOff) && rawOff >= 0
    ? (Number.isSafeInteger(Math.trunc(rawOff)) ? Math.min(MAX_CANDIDATES_OFFSET, Math.trunc(rawOff)) : MAX_CANDIDATES_OFFSET)
    : 0;

  if (!filters.skip_ownership_check) {
    if (folderId !== null && runId !== null) {
      await Promise.all([
        assertFolderInWorkspace(sql, folderId, wid),
        assertRunInWorkspace(sql, runId, wid)
      ]);
    } else if (folderId !== null) {
      await assertFolderInWorkspace(sql, folderId, wid);
    } else if (runId !== null) {
      await assertRunInWorkspace(sql, runId, wid);
    }
  }

  const surfaceCond = buildNewbornSurfaceWhereSql(sql, surface, { includeRunAlias: runId !== null });
  const annotationCond = cleanAnnotationTag === null
    ? sql`TRUE`
    : visualAnnotationHasTagGinSql(sql, cleanAnnotationTag, 'ump.visual_annotations');

  const notDismissedInFolderSql = folderId !== null
    ? buildNewbornNotDismissedPinSql(sql, { workspaceId: wid, folderId, wnpAlias: 'wnp' })
    : sql`TRUE`;
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const whereCond = sql`
    wnp.workspace_id = ${wid}
    AND ${liveUmpSql}
    AND (${stage}::text IS NULL OR wnp.stage = ${stage} OR (${stage} = 'discarded' AND ${folderId}::int IS NOT NULL AND NOT (${notDismissedInFolderSql})))
    AND (${stage !== null}::boolean = TRUE OR (wnp.stage <> 'discarded' AND ${notDismissedInFolderSql}))
    AND (${stage === null || stage === 'discarded'}::boolean = TRUE OR ${notDismissedInFolderSql})
    AND (${folderId}::int IS NULL OR wnp.folder_id = ${folderId})
    AND (${qualifiedOnly}::boolean = FALSE OR wnp.qualified = TRUE)
    AND ${surfaceCond}
    AND (${provenance}::text IS NULL OR ump.upload_provenance = ${provenance})
    AND (${creationMethod}::text IS NULL OR LOWER(COALESCE(ump.creation_method, '')) = ${creationMethod})
    AND (${repinFilter}::boolean IS NULL OR ump.is_repin = ${repinFilter})
    AND (${goldenOnly}::boolean = FALSE OR wnp.is_golden_pin = TRUE)
    AND (
      ${linkFilter}::text = 'all'
      OR (${linkFilter}::text = 'linkless' AND ump.is_linkless = TRUE)
      OR (${linkFilter}::text = 'linked' AND ump.is_linkless = FALSE)
    )
    AND (${minGoldenScore}::double precision IS NULL OR wnp.golden_score >= ${minGoldenScore})
    AND (${minSaves}::double precision IS NULL OR ump.save_count >= ${minSaves})
    AND (${minRepins}::double precision IS NULL OR ump.repin_count >= ${minRepins})
    AND (${maxAgeDays}::double precision IS NULL OR (ump.created_at_pinterest IS NOT NULL AND EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0 <= ${maxAgeDays}))
    AND ${annotationCond}
    AND (
      ${searchPattern}::text IS NULL
      OR LOWER(COALESCE(ump.title, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(ump.board_name, wnp.discovery_board_name, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(wnp.metadata->>'effective_creator_username', ump.origin_creator_username, ump.pinner_username, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR ump.clean_domain LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(wnp.seed_query, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR wnp.pin_id LIKE ${searchPattern} ESCAPE '\\'
    )
  `;

  const runJoin = runId !== null
    ? sql`JOIN newborn_run_candidates nrc ON nrc.workspace_id = wnp.workspace_id AND nrc.pin_id = wnp.pin_id AND nrc.run_id = ${runId}`
    : sql``;
  const runCols = runId !== null
    ? sql`, COALESCE(nrc.matched_queries, '[]'::jsonb) AS run_matched_queries, nrc.surface AS run_surface, COALESCE(nrc.surfaces, '[]'::jsonb) AS run_surfaces`
    : sql``;
  const orderBy = buildCandidateOrderBySql(sql, sort, runId !== null);
  const isVelocitySort = sort === 'save_velocity' || sort === 'save_per_day' || sort === 'repin_velocity' || sort === 'repin_per_day';
  const isRepinVelSort = sort === 'repin_velocity' || sort === 'repin_per_day';
  const velCandidateWindow = Math.min(2000, Math.max(250, (offset + limit) * 6));
  const velPreOrderBy = isRepinVelSort
    ? sql`ORDER BY CASE WHEN ump.is_hydrated = TRUE AND COALESCE(ump.repin_count, 0) < 10000001 THEN ump.daily_repin_velocity ELSE NULL END DESC NULLS LAST, CASE WHEN ump.is_hydrated = TRUE AND COALESCE(ump.save_count, 0) < 10000001 THEN ump.daily_save_velocity ELSE NULL END DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`
    : sql`ORDER BY CASE WHEN ump.is_hydrated = TRUE AND COALESCE(ump.save_count, 0) < 10000001 THEN ump.daily_save_velocity ELSE NULL END DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  const velOrderBy = isRepinVelSort
    ? sql`ORDER BY ws_vel.daily_repin_velocity DESC NULLS LAST, ws_vel.daily_save_velocity DESC NULLS LAST, cs.golden_score DESC, cs.pin_id ASC`
    : sql`ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, cs.golden_score DESC, cs.pin_id ASC`;
  const candidateSelectColsSql = sql`
    wnp.*,
    ump.title, ump.description, ump.alt_text, ump.image_url, ump.dominant_color,
    ump.destination_url, ump.domain, ump.clean_domain, ump.is_linkless,
    ump.is_product, ump.is_video, ump.is_carousel, ump.has_ai_disclosure, ump.is_repin,
    ump.upload_provenance, ump.creation_method AS raw_creation_method,
    ump.image_signature, ump.seo_noindex_reason, ump.canonical_pin_id, ump.root_pin_id,
    ump.root_age_verified, ump.is_hydrated, ump.created_at_pinterest,
    ump.save_count, ump.repin_count, ump.comment_count, ump.share_count, ump.reaction_count,
    ump.visual_annotations, ump.creator_username, ump.pinner_username, ump.origin_creator_username,
    COALESCE(NULLIF(wnp.metadata->>'effective_creator_username', ''), ump.origin_creator_username, ump.pinner_username, ump.creator_username) AS effective_creator_username,
    ump.board_id, COALESCE(wnp.discovery_board_name, ump.board_name) AS board_name,
    COALESCE(wnp.discovery_board_url, ump.board_url) AS board_url,
    ump.board_name AS pin_board_name, ump.board_url AS pin_board_url,
    CASE WHEN ump.created_at_pinterest IS NOT NULL
      THEN GREATEST(0.05, ROUND((EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0)::numeric, 1))::double precision
      ELSE NULL END AS age_days,
    CASE WHEN wnp.first_seen_at IS NOT NULL AND ump.created_at_pinterest IS NOT NULL
      THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (wnp.first_seen_at - ump.created_at_pinterest)) / 86400.0))::int
      ELSE NULL END AS caught_age_days
  `;

  const creatorAttrVelSql = creatorAttributionFlagsSql(sql, {
    workspaceId: wid,
    folderId,
    cpAlias: 'cp',
    usernameExpr: 'eff_cr.handle'
  });
  const creatorAttrPagedSql = creatorAttributionFlagsSql(sql, {
    workspaceId: wid,
    folderId,
    cpAlias: 'cp',
    usernameExpr: 'pc.effective_creator_username'
  });
  const listQueryPromise = isVelocitySort
    ? sql`
        WITH candidate_scope AS MATERIALIZED (
          SELECT
            wnp.pin_id,
            wnp.golden_score,
            ump.save_count,
            ump.repin_count,
            ump.delta_saves_24h,
            ump.delta_repins_24h,
            ump.daily_save_velocity,
            ump.daily_repin_velocity,
            ump.created_at_pinterest,
            ump.first_discovered_at,
            ump.last_scraped_at
          FROM workspace_newborn_pins wnp
          JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
          ${runJoin}
          WHERE ${whereCond}
          ${velPreOrderBy}
          LIMIT ${velCandidateWindow}
        ),
        ${buildWorkspacePinAdmissionAnchorsCteSql(sql, {
          wid,
          pinIdsCteName: 'candidate_scope',
          pinIdColumn: 'pin_id',
          anchorCteName: 'ws_nb_anchors',
          includeCrawledGraphSeeds: true,
          pinIdsAlreadyDistinct: true,
          smallTargetSet: velCandidateWindow <= 500
        })},
        paged_nb AS MATERIALIZED (
          SELECT
            cs.pin_id,
            ws_vel.daily_save_velocity,
            ws_vel.daily_repin_velocity,
            ws_vel.delta_saves_24h,
            ws_vel.delta_repins_24h,
            ROW_NUMBER() OVER (${velOrderBy})::int AS _sort_ord
          FROM candidate_scope cs
          LEFT JOIN ws_nb_anchors pa ON pa.pin_id = cs.pin_id
          ${buildWorkspaceDailyVelocityLateralSql(sql, {
            pinIdExpr: 'cs.pin_id',
            umpAlias: 'cs',
            anchorDateCol: 'pa.anchor_date',
            lateralAlias: 'ws_vel',
            knownLive: true
          })}
          ${velOrderBy}
          LIMIT ${limit} OFFSET ${offset}
        )
        SELECT
          ${candidateSelectColsSql},
          pn.daily_save_velocity,
          pn.daily_repin_velocity,
          pn.delta_saves_24h,
          pn.delta_repins_24h,
          pn._sort_ord,
          cr_attr.flags AS creator_attribution,
          COALESCE((cr_attr.flags->>'has_creator_studio')::boolean, FALSE) AS creator_has_studio,
          CASE WHEN eff_cr.handle IS NOT NULL THEN cr_attr.flags->>'profile_status' ELSE NULL END AS creator_profile_status,
          (
            COALESCE(cp.metadata->>'domain_verified', '') = 'true'
            OR COALESCE(ump.metadata->>'domain_verified', '') = 'true'
            OR COALESCE(ump.metadata->>'creator_domain_verified', '') = 'true'
          ) AS creator_domain_verified
          ${runCols}
        FROM paged_nb pn
        JOIN workspace_newborn_pins wnp ON wnp.workspace_id = ${wid} AND wnp.pin_id = pn.pin_id
        JOIN universal_master_pins ump ON ump.pin_id = pn.pin_id
        ${runJoin}
        CROSS JOIN LATERAL (
          SELECT NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(NULLIF(wnp.metadata->>'effective_creator_username', ''), ump.origin_creator_username, ump.pinner_username, ump.creator_username, ''), '@', ''))), '') AS handle
        ) eff_cr
        LEFT JOIN competitor_profiles cp ON eff_cr.handle IS NOT NULL AND cp.username = eff_cr.handle
        CROSS JOIN LATERAL (SELECT ${creatorAttrVelSql} AS flags) cr_attr
        ORDER BY pn._sort_ord ASC;
      `
    : sql`
        WITH paged_candidates AS (
          SELECT
            ${candidateSelectColsSql},
            ROW_NUMBER() OVER (${orderBy})::int AS _sort_ord
            ${runCols}
          FROM workspace_newborn_pins wnp
          JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
          ${runJoin}
          WHERE ${whereCond}
          ${orderBy}
          LIMIT ${limit} OFFSET ${offset}
        ),
        paged_pin_ids AS (
          SELECT pin_id FROM paged_candidates
        ),
        ${buildWorkspacePinAdmissionAnchorsCteSql(sql, {
          wid,
          pinIdsCteName: 'paged_pin_ids',
          pinIdColumn: 'pin_id',
          anchorCteName: 'ws_nb_anchors',
          includeCrawledGraphSeeds: true,
          pinIdsAlreadyDistinct: true,
          smallTargetSet: limit <= 100
        })}
        SELECT
          pc.*,
          ws_vel.daily_save_velocity,
          ws_vel.daily_repin_velocity,
          ws_vel.delta_saves_24h,
          ws_vel.delta_repins_24h,
          cr_attr.flags AS creator_attribution,
          COALESCE((cr_attr.flags->>'has_creator_studio')::boolean, FALSE) AS creator_has_studio,
          CASE WHEN NULLIF(BTRIM(COALESCE(pc.effective_creator_username, '')), '') IS NOT NULL THEN cr_attr.flags->>'profile_status' ELSE NULL END AS creator_profile_status,
          (
            COALESCE(cp.metadata->>'domain_verified', '') = 'true'
            OR COALESCE(ump_v.metadata->>'domain_verified', '') = 'true'
            OR COALESCE(ump_v.metadata->>'creator_domain_verified', '') = 'true'
          ) AS creator_domain_verified
        FROM paged_candidates pc
        JOIN universal_master_pins ump_v ON ump_v.pin_id = pc.pin_id
        LEFT JOIN competitor_profiles cp ON cp.username = LOWER(LTRIM(BTRIM(pc.effective_creator_username), '@'))
        CROSS JOIN LATERAL (SELECT ${creatorAttrPagedSql} AS flags) cr_attr
        LEFT JOIN ws_nb_anchors pa ON pa.pin_id = pc.pin_id
        ${buildWorkspaceDailyVelocityLateralSql(sql, {
          pinIdExpr: 'pc.pin_id',
          umpAlias: 'ump_v',
          anchorDateCol: 'pa.anchor_date',
          lateralAlias: 'ws_vel',
          knownLive: true
        })}
        ORDER BY pc._sort_ord ASC;
      `;

  const [rows, countRows] = await Promise.all([
    listQueryPromise,
    sql`
      SELECT COUNT(*)::int AS total
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      ${runJoin}
      WHERE ${whereCond};
    `
  ]);

  return {
    total: Number(countRows?.[0]?.total || 0),
    limit,
    offset,
    run_id: runId,
    candidates: (rows || []).map(({ _sort_ord: _dropOrd, ...row }) => enrichCandidateRow(row))
  };
}

/**
 * Updates the staging lifecycle stage (`discovered`, `watchlist`, `discarded`) in `workspace_newborn_pins`.
 */
export async function updateNewbornCandidateStage(sql, pinIds, nextStage, { workspaceId = 1 } = {}) {
  const cleanStage = typeof nextStage === 'string' ? nextStage.trim().toLowerCase() : '';
  if (!['discovered', 'watchlist', 'discarded'].includes(cleanStage)) {
    const err = new Error('Invalid stage. Expected discovered, watchlist, or discarded.');
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  const rawPinList = Array.isArray(pinIds) ? pinIds : [pinIds];
  if (rawPinList.length > MAX_STAGE_PIN_IDS) {
    const err = new Error(`Maximum ${MAX_STAGE_PIN_IDS} pin_ids allowed per stage update (received ${rawPinList.length}).`);
    err.status = 400;
    err.statusCode = 400;
    err.code = 'BAD_REQUEST';
    throw err;
  }
  const cleanIds = Array.from(new Set(
    rawPinList
      .filter((id) => typeof id === 'string' || typeof id === 'number')
      .map((id) => String(id).trim())
      .filter(isValidPinId)
  )).sort(compareAscii);
  if (cleanIds.length === 0) return { updated: 0, pin_ids: [] };

  const dismissedIso = new Date().toISOString();
  const updated = await runInTx(sql, async (tx) => {
    const rows = await tx`
      UPDATE workspace_newborn_pins
      SET stage = ${cleanStage},
          watchlist_added_at = CASE WHEN ${cleanStage} = 'watchlist' THEN COALESCE(watchlist_added_at, NOW()) ELSE watchlist_added_at END,
          metadata = CASE
            WHEN ${cleanStage} = 'discarded'
              THEN COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('dismissed_at', ${dismissedIso}::text)
            ELSE COALESCE(metadata, '{}'::jsonb) - 'dismissed_at'
          END,
          updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND pin_id = ANY(${cleanIds}::text[])
      RETURNING pin_id, stage;
    `;
    const updatedIds = (rows || []).map((r) => String(r.pin_id || '')).filter(Boolean);
    if (cleanStage === 'discarded' && updatedIds.length > 0) {
      await tx`
        UPDATE campaign_tracked_pins SET is_active = FALSE
        WHERE pin_id = ANY(${updatedIds}::text[]) AND source_type = 'newborn' AND workspace_id = ${wid} AND is_active = TRUE;
      `;
    }
    return rows || [];
  });

  invalidateWorkspaceMutation(wid, { scopes: ['folders', 'newborn'] });
  return {
    updated: Array.isArray(updated) ? updated.length : 0,
    pin_ids: (updated || []).map((r) => r.pin_id),
    stage: cleanStage
  };
}
