/**
 * src/modules/newborn/queries-candidates.mjs
 *
 * Candidate Listing, Daily Catch Listing, Single Dossier, Stage Updates, Deletion,
 * and Crossover Report (`< 430 LOC`).
 * Migrated 100% onto `workspace_newborn_pins wnp JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id`
 * with strict workspace-anchored velocity (`null` on Day 1 within the workspace).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { runInTx } from '../../db/client.mjs';
import { invalidateEdgeCache, isValidPinId } from '../../http/security-and-response.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { assertFolderInWorkspace } from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { buildNewbornCrossoverMatrix } from './intelligence.mjs';
import { assertRunInWorkspace } from './queries-runs.mjs';
import {
  parseFiniteOrNull,
  normalizeLinkFilter,
  enrichCandidateRow,
  buildCandidateOrderBySql
} from './queries-candidates-helpers.mjs';

function buildWorkspaceAnchoredVelocityCols(sql) {
  return sql`
    CASE
      WHEN (
        SELECT COUNT(DISTINCT pdm.recorded_date)
        FROM pins_daily_metrics pdm
        WHERE pdm.pin_id = wnp.pin_id
          AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date
      ) >= 2 THEN ump.daily_save_velocity
      ELSE NULL
    END AS daily_save_velocity,
    CASE
      WHEN (
        SELECT COUNT(DISTINCT pdm.recorded_date)
        FROM pins_daily_metrics pdm
        WHERE pdm.pin_id = wnp.pin_id
          AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date
      ) >= 2 THEN ump.daily_repin_velocity
      ELSE NULL
    END AS daily_repin_velocity,
    CASE
      WHEN (
        SELECT COUNT(DISTINCT pdm.recorded_date)
        FROM pins_daily_metrics pdm
        WHERE pdm.pin_id = wnp.pin_id
          AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date
      ) >= 2 THEN ump.delta_saves_24h
      ELSE NULL
    END AS delta_saves_24h,
    CASE
      WHEN (
        SELECT COUNT(DISTINCT pdm.recorded_date)
        FROM pins_daily_metrics pdm
        WHERE pdm.pin_id = wnp.pin_id
          AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date
      ) >= 2 THEN ump.delta_repins_24h
      ELSE NULL
    END AS delta_repins_24h
  `;
}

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
  const surface = filters.surface ? String(filters.surface).trim().toLowerCase() : null;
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
  const cleanAnnotation = filters.annotation ? decodeHtmlEntities(String(filters.annotation)).trim().toLowerCase() || null : null;

  const rawSearch = String(filters.search || filters.q || '').trim().toLowerCase();
  const searchPattern = rawSearch ? `%${escapeSqlWildcards(rawSearch)}%` : null;

  const sort = String(filters.sort || 'repins').trim().toLowerCase();
  const limit = Math.min(500, Math.max(1, Number(filters.limit) || 50));
  const offset = Math.max(0, Number(filters.offset) || 0);

  if (folderId !== null) await assertFolderInWorkspace(sql, folderId, wid);
  if (runId !== null) await assertRunInWorkspace(sql, runId, wid);

  const runListQueries = async (useAnnotationGinFn = true) => {
    const surfaceCond = runId !== null
      ? sql`(${surface}::text IS NULL OR nrc.surface = ${surface} OR COALESCE(nrc.surfaces, '[]'::jsonb) ? ${surface || ''} OR wnp.first_surface = ${surface} OR wnp.discovered_surfaces ? ${surface || ''})`
      : sql`(${surface}::text IS NULL OR wnp.first_surface = ${surface} OR wnp.discovered_surfaces ? ${surface || ''})`;

    const annotationCond = cleanAnnotation === null
      ? sql`TRUE`
      : useAnnotationGinFn
        ? sql`public.pae_extract_annotation_tags(ump.visual_annotations) @> ARRAY[${cleanAnnotation}]::text[]`
        : sql`EXISTS (
            SELECT 1 FROM jsonb_array_elements(COALESCE(ump.visual_annotations, '[]'::jsonb)) AS elem
            WHERE (CASE WHEN jsonb_typeof(elem) = 'object' THEN LOWER(COALESCE(elem->>'name', '')) ELSE LOWER(elem #>> '{}') END) = ${cleanAnnotation}
          )`;

    const whereCond = sql`
      wnp.workspace_id = ${wid}
      AND (${stage}::text IS NULL OR wnp.stage = ${stage})
      AND (${stage !== null}::boolean = TRUE OR wnp.stage <> 'discarded')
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
        OR LOWER(COALESCE(ump.clean_domain, '')) LIKE ${searchPattern} ESCAPE '\\'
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
    const velCols = buildWorkspaceAnchoredVelocityCols(sql);

    return await Promise.all([
      sql`
        SELECT
          wnp.*,
          ump.title, ump.description, ump.alt_text, ump.image_url, ump.dominant_color,
          ump.destination_url, ump.domain, ump.clean_domain, ump.is_linkless,
          ump.is_product, ump.is_video, ump.is_carousel, ump.has_ai_disclosure, ump.is_repin,
          ump.upload_provenance, ump.creation_method AS raw_creation_method,
          ump.image_signature, ump.seo_noindex_reason, ump.canonical_pin_id, ump.root_pin_id,
          ump.root_age_verified, ump.is_hydrated, ump.created_at_pinterest,
          ump.save_count, ump.repin_count, ump.comment_count, ump.share_count, ump.reaction_count,
          ${velCols},
          ump.visual_annotations, ump.creator_username, ump.pinner_username, ump.origin_creator_username,
          COALESCE(NULLIF(wnp.metadata->>'effective_creator_username', ''), ump.origin_creator_username, ump.pinner_username, ump.creator_username) AS effective_creator_username,
          ump.board_id, COALESCE(wnp.discovery_board_name, ump.board_name) AS board_name,
          COALESCE(wnp.discovery_board_url, ump.board_url) AS board_url,
          ump.board_name AS pin_board_name, ump.board_url AS pin_board_url,
          CASE WHEN ump.created_at_pinterest IS NOT NULL
            THEN GREATEST(0.05, ROUND((EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0)::numeric, 1))::double precision
            ELSE NULL END AS age_days
          ${runCols}
        FROM workspace_newborn_pins wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        ${runJoin}
        WHERE ${whereCond}
        ${orderBy}
        LIMIT ${limit} OFFSET ${offset};
      `,
      sql`
        SELECT COUNT(*)::int AS total
        FROM workspace_newborn_pins wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        ${runJoin}
        WHERE ${whereCond};
      `
    ]);
  };

  let rows;
  let countRows;
  try {
    [rows, countRows] = await runListQueries(true);
  } catch (err) {
    if (String(err?.code || '') === '42883' && cleanAnnotation !== null) {
      [rows, countRows] = await runListQueries(false);
    } else {
      throw err;
    }
  }

  return {
    total: Number(countRows?.[0]?.total || 0),
    limit,
    offset,
    run_id: runId,
    candidates: (rows || []).map(enrichCandidateRow)
  };
}

/**
 * Lists Zero-Cost Daily Page-1 Newborn Catch entries (`serp_dual_capture`) for the active workspace.
 */
export async function listNewbornDailyCatch(sql, {
  workspaceId = 1,
  folderId = null,
  limit = 50,
  offset = 0
} = {}) {
  return await listNewbornCandidates(sql, {
    workspace_id: workspaceId,
    folder_id: folderId,
    surface: 'serp_dual_capture',
    sort: 'recent',
    limit,
    offset
  });
}

/**
 * Pure read-only dossier for a single Newborn candidate pin combining `workspace_newborn_pins`,
 * `universal_master_pins`, workspace-anchored SSOT `pins_daily_metrics`, and active tracking status.
 */
export async function getNewbornCandidateDossier(sql, pinId, { workspaceId = 1 } = {}) {
  const cleanId = String(pinId || '').trim();
  if (!isValidPinId(cleanId)) return null;
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  const velCols = buildWorkspaceAnchoredVelocityCols(sql);

  const [candRows, anchorRows] = await Promise.all([
    sql`
      SELECT
        wnp.*,
        ump.title, ump.description, ump.alt_text, ump.image_url, ump.dominant_color,
        ump.destination_url, ump.domain, ump.clean_domain, ump.is_linkless,
        ump.is_product, ump.is_video, ump.is_carousel, ump.has_ai_disclosure, ump.is_repin,
        ump.upload_provenance, ump.creation_method AS raw_creation_method,
        ump.image_signature, ump.seo_noindex_reason, ump.canonical_pin_id, ump.root_pin_id,
        ump.root_age_verified, ump.is_hydrated, ump.created_at_pinterest,
        ump.save_count, ump.repin_count, ump.comment_count, ump.share_count, ump.reaction_count,
        ${velCols},
        ump.visual_annotations, ump.creator_username, ump.pinner_username, ump.origin_creator_username,
        COALESCE(NULLIF(wnp.metadata->>'effective_creator_username', ''), ump.origin_creator_username, ump.pinner_username, ump.creator_username) AS effective_creator_username,
        ump.board_id, COALESCE(wnp.discovery_board_name, ump.board_name) AS board_name,
        COALESCE(wnp.discovery_board_url, ump.board_url) AS board_url,
        ump.board_name AS pin_board_name, ump.board_url AS pin_board_url,
        CASE WHEN ump.created_at_pinterest IS NOT NULL
          THEN GREATEST(0.05, ROUND((EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0)::numeric, 1))::double precision
          ELSE NULL END AS age_days
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.workspace_id = ${wid}
        AND wnp.pin_id = ${cleanId}
      LIMIT 1;
    `,
    sql`
      SELECT ctp.pin_id, ctp.source_type AS source, ctp.is_active, ctp.folder_id, ctp.seed_query,
             ''::text AS notes, ctp.added_at AS promoted_at
      FROM campaign_tracked_pins ctp
      WHERE ctp.workspace_id = ${wid} AND ctp.pin_id = ${cleanId} AND ctp.source_type = 'newborn' AND ctp.is_active = TRUE
      UNION ALL
      SELECT ww.entity_key AS pin_id, 'watchlist'::text AS source, TRUE AS is_active,
             ww.added_from_folder_id AS folder_id, NULL::text AS seed_query, ww.notes, ww.created_at AS promoted_at
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = ${cleanId}
      LIMIT 1;
    `
  ]);

  if (!candRows || candRows.length === 0) return null;
  const candRow = candRows[0];
  const anchorDateIso = candRow.first_seen_at ? new Date(candRow.first_seen_at).toISOString().slice(0, 10) : null;
  const ssotMetrics = await sql`
    SELECT recorded_date::text AS recorded_date, save_count, repin_count,
           CASE WHEN ${anchorDateIso}::date IS NOT NULL AND recorded_date <= ${anchorDateIso}::date THEN NULL ELSE daily_save_velocity END AS daily_save_velocity,
           CASE WHEN ${anchorDateIso}::date IS NOT NULL AND recorded_date <= ${anchorDateIso}::date THEN NULL ELSE daily_repin_velocity END AS daily_repin_velocity,
           is_hydrated
    FROM pins_daily_metrics
    WHERE pin_id = ${cleanId}
      AND (${anchorDateIso}::date IS NULL OR recorded_date >= ${anchorDateIso}::date)
    ORDER BY recorded_date ASC;
  `;

  const rawAnchor = anchorRows?.[0] || null;
  const dailyAnchor = rawAnchor
    ? { ...rawAnchor, ...(typeof rawAnchor.notes === 'string' ? { notes: decodeHtmlEntities(rawAnchor.notes) } : {}) }
    : null;
  return {
    candidate: enrichCandidateRow(candRow),
    staging_trajectory: [],
    daily_anchor: dailyAnchor,
    ssot_trajectory: ssotMetrics || []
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
  const cleanIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .filter((id) => typeof id === 'string' || typeof id === 'number')
      .map((id) => String(id).trim())
      .filter(isValidPinId)
  )).sort((a, b) => a.localeCompare(b));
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
      await tx`
        DELETE FROM workspace_watchlist
        WHERE workspace_id = ${wid} AND entity_type = 'pin' AND entity_key = ANY(${updatedIds}::text[]);
      `;
    }
    return rows || [];
  });

  await invalidateEdgeCache(`ws:${wid}:newborn`);
  return {
    updated: Array.isArray(updated) ? updated.length : 0,
    pin_ids: (updated || []).map((r) => r.pin_id),
    stage: cleanStage
  };
}

/**
 * Deletes candidate(s) from `workspace_newborn_pins`.
 */
export async function deleteNewbornCandidate(sql, pinIds, { workspaceId = 1 } = {}) {
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  const cleanIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds]).map((id) => String(id || '').trim()).filter(isValidPinId)
  )).sort((a, b) => a.localeCompare(b));
  if (cleanIds.length === 0) return { deleted: 0 };

  const res = await sql`
    DELETE FROM workspace_newborn_pins
    WHERE workspace_id = ${wid}
      AND pin_id = ANY(${cleanIds}::text[])
    RETURNING pin_id;
  `;
  await invalidateEdgeCache(`ws:${wid}:newborn`);
  return { deleted: Array.isArray(res) ? res.length : 0 };
}

/**
 * Builds the Annotation + Board-Title Crossover matrix across staged Newborn candidates.
 */
export async function getNewbornCrossoverReport(sql, {
  workspaceId = 1, runId = null, folderId = null, stage = null, goldenOnly = false,
  linkFilter = null, linklessOnly = false, surface = null, creationMethod = null,
  repinFilter = null, search = null, limit = 30
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  const cleanStage = stage && ['discovered', 'watchlist', 'promoted'].includes(String(stage).toLowerCase()) ? String(stage).toLowerCase() : null;
  const numericRunId = parseStrictPositiveInt(runId);
  const numericFolderId = parseStrictPositiveInt(folderId);
  if (numericFolderId !== null) await assertFolderInWorkspace(sql, numericFolderId, wid);
  if (numericRunId !== null) await assertRunInWorkspace(sql, numericRunId, wid);

  const resolvedLinkFilter = normalizeLinkFilter(linkFilter, linklessOnly);
  const cleanSurface = surface ? String(surface).trim().toLowerCase() : null;
  const cleanMethod = creationMethod ? String(creationMethod).trim().toLowerCase() : null;
  const rawRepin = repinFilter ? String(repinFilter).trim().toLowerCase() : '';
  const repinBool = rawRepin === 'original' ? false : (rawRepin === 'repin' ? true : null);
  const rawSearch = String(search || '').trim().toLowerCase();
  const searchPattern = rawSearch ? `%${escapeSqlWildcards(rawSearch)}%` : null;

  const runJoin = numericRunId !== null
    ? sql`JOIN newborn_run_candidates nrc ON nrc.workspace_id = wnp.workspace_id AND nrc.pin_id = wnp.pin_id AND nrc.run_id = ${numericRunId}
          JOIN newborn_runs nr ON nr.id = nrc.run_id AND nr.workspace_id = ${wid}`
    : sql``;

  const rows = await sql`
    SELECT wnp.pin_id, ump.title, COALESCE(wnp.discovery_board_name, ump.board_name) AS board_name,
           wnp.is_golden_pin, ump.is_linkless, wnp.golden_score,
           ump.repin_count, ump.save_count,
           CASE WHEN COALESCE(ws_pdm.has_ws_vel, FALSE) THEN ump.daily_repin_velocity ELSE NULL END AS repin_per_day,
           CASE WHEN COALESCE(ws_pdm.has_ws_vel, FALSE) THEN ump.daily_save_velocity ELSE NULL END AS save_per_day,
           ump.visual_annotations
    FROM workspace_newborn_pins wnp
    JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    LEFT JOIN LATERAL (
      SELECT (COUNT(DISTINCT pdm.recorded_date) >= 2) AS has_ws_vel
      FROM pins_daily_metrics pdm
      WHERE pdm.pin_id = wnp.pin_id
        AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date
    ) ws_pdm ON TRUE
    ${runJoin}
    WHERE wnp.workspace_id = ${wid}
      AND (${numericFolderId}::int IS NULL OR wnp.folder_id = ${numericFolderId})
      AND (${cleanStage}::text IS NULL OR wnp.stage = ${cleanStage})
      AND wnp.stage <> 'discarded'
      AND (${Boolean(goldenOnly)}::boolean = FALSE OR wnp.is_golden_pin = TRUE)
      AND (
        ${resolvedLinkFilter}::text = 'all'
        OR (${resolvedLinkFilter}::text = 'linkless' AND ump.is_linkless = TRUE)
        OR (${resolvedLinkFilter}::text = 'linked' AND ump.is_linkless = FALSE)
      )
      AND (${cleanSurface}::text IS NULL OR wnp.first_surface = ${cleanSurface} OR wnp.discovered_surfaces ? ${cleanSurface || ''})
      AND (${cleanMethod}::text IS NULL OR LOWER(COALESCE(ump.creation_method, '')) = ${cleanMethod})
      AND (${repinBool}::boolean IS NULL OR ump.is_repin = ${repinBool})
      AND (
        ${searchPattern}::text IS NULL
        OR LOWER(COALESCE(ump.title, '')) LIKE ${searchPattern} ESCAPE '\\'
        OR LOWER(COALESCE(ump.board_name, wnp.discovery_board_name, '')) LIKE ${searchPattern} ESCAPE '\\'
        OR LOWER(COALESCE(wnp.metadata->>'effective_creator_username', ump.origin_creator_username, ump.pinner_username, '')) LIKE ${searchPattern} ESCAPE '\\'
        OR LOWER(COALESCE(ump.clean_domain, '')) LIKE ${searchPattern} ESCAPE '\\'
        OR LOWER(COALESCE(wnp.seed_query, '')) LIKE ${searchPattern} ESCAPE '\\'
        OR wnp.pin_id LIKE ${searchPattern} ESCAPE '\\'
      )
    ORDER BY ump.repin_count DESC NULLS LAST, wnp.golden_score DESC
    LIMIT 1000;
  `;

  return {
    run_id: numericRunId,
    folder_id: numericFolderId,
    analyzed_pins: (rows || []).length,
    clusters: buildNewbornCrossoverMatrix(rows || [], { limit })
  };
}
