/**
 * src/modules/newborn/queries-candidates.mjs
 *
 * Candidate Listing, Single Dossier, Stage Updates, Deletion, and Crossover Report (`< 500 LOC`).
 * Migrated 100% onto `workspace_newborn_pins wnp JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id`.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { runInTx } from '../../db/client.mjs';
import { invalidateEdgeCache, isValidPinId } from '../../http/security-and-response.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { assertFolderInWorkspace } from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import {
  formatPinterestBoardUrl,
  sanitizeNewbornOptionalUrl,
  sanitizeNewbornAnnotations,
  sanitizeNewbornWireMetadata,
  sanitizePromotedDestinationsWire
} from './surface-normalizers-helpers.mjs';
import { buildNewbornCrossoverMatrix } from './intelligence.mjs';
import { assertRunInWorkspace } from './queries-runs.mjs';

function parseFiniteOrNull(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function normalizeLinkFilter(linkFilter, linklessOnly) {
  const raw = String(linkFilter || '').trim().toLowerCase();
  if (raw === 'linkless' || raw === 'no_link' || raw === 'without_link') return 'linkless';
  if (raw === 'linked' || raw === 'has_link' || raw === 'with_link') return 'linked';
  if (raw === 'all') return 'all';
  if (linklessOnly === true || linklessOnly === 'true') return 'linkless';
  return 'all';
}

function enrichCandidateRow(row) {
  if (!row || typeof row !== 'object') return row;
  const cleanMeta = sanitizeNewbornWireMetadata(row.metadata);
  const meta = (cleanMeta && typeof cleanMeta === 'object') ? cleanMeta : {};
  const matchedQueries = Array.isArray(row.run_matched_queries) && row.run_matched_queries.length > 0
    ? row.run_matched_queries
    : (Array.isArray(row.matched_queries) && row.matched_queries.length > 0
        ? row.matched_queries
        : (row.seed_query ? [String(row.seed_query).trim().toLowerCase()] : []));

  const runSurface = row.run_surface && String(row.run_surface).toLowerCase() !== 'pin_resource' ? row.run_surface : null;
  const rawRunSurfaces = Array.isArray(row.run_surfaces) ? row.run_surfaces : [];
  const rawDiscoveredSurfaces = Array.isArray(row.discovered_surfaces) ? row.discovered_surfaces : [];
  const cleanSurfaces = Array.from(new Set([
    ...rawRunSurfaces,
    ...rawDiscoveredSurfaces,
    ...(runSurface ? [runSurface] : []),
    ...(row.first_surface ? [row.first_surface] : [])
  ].map((s) => String(s || '').trim()).filter((s) => s && s.toLowerCase() !== 'pin_resource')));

  const ageDays = row.age_days != null && Number.isFinite(Number(row.age_days)) ? Number(row.age_days) : null;
  const repinCount = row.repin_count != null ? Number(row.repin_count) : null;
  const saveCount = row.save_count != null ? Number(row.save_count) : null;
  const repinPerDay = row.repin_per_day != null && Number(row.repin_per_day) > 0
    ? Number(row.repin_per_day)
    : (repinCount != null && ageDays && ageDays > 0 ? Math.round((repinCount / Math.max(0.5, ageDays)) * 100) / 100 : null);
  const savePerDay = row.save_per_day != null && Number(row.save_per_day) > 0
    ? Number(row.save_per_day)
    : (saveCount != null && ageDays && ageDays > 0 ? Math.round((saveCount / Math.max(0.5, ageDays)) * 100) / 100 : null);

  return {
    ...row,
    title: row.title != null ? decodeHtmlEntities(row.title) : row.title,
    description: row.description != null ? decodeHtmlEntities(row.description) : row.description,
    alt_text: row.alt_text != null ? decodeHtmlEntities(row.alt_text) : row.alt_text,
    image_url: sanitizeNewbornOptionalUrl(row.image_url),
    destination_url: sanitizeNewbornOptionalUrl(row.destination_url),
    metadata: cleanMeta,
    crossover_blueprint: row.crossover_blueprint != null ? sanitizeWireMetadata(row.crossover_blueprint) : row.crossover_blueprint,
    ...(row.promoted_destinations !== undefined ? { promoted_destinations: sanitizePromotedDestinationsWire(row.promoted_destinations) } : {}),
    board_name: row.board_name != null ? decodeHtmlEntities(row.board_name) : row.board_name,
    discovery_board_name: row.discovery_board_name != null ? decodeHtmlEntities(row.discovery_board_name) : null,
    discovery_board_url: formatPinterestBoardUrl(row.discovery_board_url || ''),
    pin_board_name: row.pin_board_name != null ? decodeHtmlEntities(row.pin_board_name) : null,
    pin_board_url: formatPinterestBoardUrl(row.pin_board_url || ''),
    visual_annotations: Array.isArray(row.visual_annotations) ? sanitizeNewbornAnnotations(row.visual_annotations) : [],
    discovered_surfaces: cleanSurfaces,
    run_surfaces: rawRunSurfaces.filter((s) => s && String(s).toLowerCase() !== 'pin_resource'),
    run_surface: runSurface,
    effective_surface: runSurface || cleanSurfaces[0] || row.first_surface || null,
    matched_queries: matchedQueries,
    cluster_hit_count: matchedQueries.length,
    board_url: formatPinterestBoardUrl(row.board_url || ''),
    repin_per_day: repinPerDay,
    save_per_day: savePerDay,
    effective_creator_followers: row.effective_creator_followers ?? meta.effective_creator_followers ?? meta.pinner_followers ?? null,
    pinner_followers: row.pinner_followers ?? meta.pinner_followers ?? null,
    pinner_pin_count: row.pinner_pin_count ?? meta.pinner_pin_count ?? meta.creator_pin_count ?? null,
    creator_monthly_reach: row.creator_monthly_reach ?? meta.creator_monthly_reach ?? null,
    creator_profile_views: row.creator_profile_views ?? meta.creator_profile_views ?? null,
    creator_pin_count: row.creator_pin_count ?? meta.creator_pin_count ?? meta.pinner_pin_count ?? null,
    board_pin_count: row.board_pin_count ?? meta.board_pin_count ?? null,
    board_follower_count: row.board_follower_count ?? meta.board_follower_count ?? null
  };
}

function buildOrderBySql(sql, sort, hasRunId) {
  if (sort === 'cluster_hits' || sort === 'cluster_overlap') {
    return hasRunId
      ? sql`ORDER BY jsonb_array_length(COALESCE(nrc.matched_queries, '[]'::jsonb)) DESC, ump.repin_count DESC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, wnp.pin_id ASC`
      : sql`ORDER BY ump.repin_count DESC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, wnp.pin_id ASC`;
  }
  if (sort === 'repin_velocity' || sort === 'repin_per_day') return sql`ORDER BY ump.daily_repin_velocity DESC NULLS LAST, ump.daily_save_velocity DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  if (sort === 'save_velocity' || sort === 'save_per_day') return sql`ORDER BY ump.daily_save_velocity DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  if (sort === 'saves' || sort === 'save_count') return sql`ORDER BY ump.save_count DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  if (sort === 'repins_asc') return sql`ORDER BY ump.repin_count ASC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'fresh' || sort === 'age_days' || sort === 'age_asc') return sql`ORDER BY ump.created_at_pinterest DESC NULLS LAST, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'age_desc' || sort === 'oldest') return sql`ORDER BY ump.created_at_pinterest ASC NULLS LAST, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'recent') return sql`ORDER BY wnp.first_seen_at DESC, wnp.pin_id ASC`;
  if (sort === 'shares' || sort === 'share_count') return sql`ORDER BY ump.share_count DESC NULLS LAST, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
  if (sort === 'golden_score') return sql`ORDER BY wnp.golden_score DESC, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
  return sql`ORDER BY ump.repin_count DESC NULLS LAST, ump.daily_repin_velocity DESC NULLS LAST, ump.created_at_pinterest DESC NULLS LAST, wnp.pin_id ASC`;
}

/**
 * Queries staged `workspace_newborn_pins JOIN universal_master_pins` with strict optional `run_id`
 * isolation (`newborn_run_candidates`), wildcard-escaped search, multi-facet filters, and deterministic sorting.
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
  const minRepins = parseFiniteOrNull(filters.min_repins);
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
    const orderBy = buildOrderBySql(sql, sort, runId !== null);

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
          ump.daily_save_velocity AS save_per_day, ump.daily_repin_velocity AS repin_per_day,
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
 * Pure read-only dossier for a single Newborn candidate pin combining `workspace_newborn_pins`,
 * `universal_master_pins`, SSOT `pins_daily_metrics`, and active tracking status.
 */
export async function getNewbornCandidateDossier(sql, pinId, { workspaceId = 1 } = {}) {
  const cleanId = String(pinId || '').trim();
  if (!isValidPinId(cleanId)) return null;
  const wid = parseStrictPositiveInt(workspaceId) || 1;

  const [candRows, anchorRows, ssotMetrics] = await Promise.all([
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
        ump.daily_save_velocity AS save_per_day, ump.daily_repin_velocity AS repin_per_day,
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
    `,
    sql`
      SELECT recorded_date::text AS recorded_date, save_count, repin_count,
             daily_save_velocity, daily_repin_velocity, is_hydrated
      FROM pins_daily_metrics
      WHERE pin_id = ${cleanId}
      ORDER BY recorded_date ASC;
    `
  ]);

  if (!candRows || candRows.length === 0) return null;
  const rawAnchor = anchorRows?.[0] || null;
  const dailyAnchor = rawAnchor
    ? {
        ...rawAnchor,
        ...(typeof rawAnchor.notes === 'string' ? { notes: decodeHtmlEntities(rawAnchor.notes) } : {})
      }
    : null;
  return {
    candidate: enrichCandidateRow(candRows[0]),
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

  const updated = await runInTx(sql, async (tx) => {
    const rows = await tx`
      UPDATE workspace_newborn_pins
      SET stage = ${cleanStage},
          watchlist_added_at = CASE WHEN ${cleanStage} = 'watchlist' THEN COALESCE(watchlist_added_at, NOW()) ELSE watchlist_added_at END,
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

  await invalidateEdgeCache(`ws:${wid}:newborn`, 'newborn');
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
  await invalidateEdgeCache(`ws:${wid}:newborn`, 'newborn');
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
           ump.repin_count, ump.save_count, ump.daily_repin_velocity AS repin_per_day,
           ump.daily_save_velocity AS save_per_day, ump.visual_annotations
    FROM workspace_newborn_pins wnp
    JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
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
