/**
 * src/modules/creators/creator-related-and-sweep.mjs
 *
 * Layer 4 helper for Creator Related-Pin Intersections.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { resolveLocalCompetitorId } from './competitors-crud.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';

const decodeSafeUrl = (raw) => (raw ? sanitizeHttpUrl(String(raw), { allowRelative: false }) : '');

/**
 * Calculate Multi-Seed Intersections, Account Retention Rate, and Traffic Leakage.
 */
export async function getCompetitorRelatedIntersections(sql, competitorId, options = {}) {
  const wid = parsePositiveWorkspaceId(options.workspaceId ?? options.workspace_id) || DEFAULT_WORKSPACE_ID;
  const numericId = await resolveLocalCompetitorId(sql, competitorId, { throwOnError: true });
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');

  const rawMin = options.min_overlap ?? options.min_seed_overlap;
  const minOverlap = (rawMin !== undefined && rawMin !== null) ? Math.max(1, Number(rawMin)) : 2;
  const page = Math.max(1, Number(options.page) || 1);
  const limit = Math.min(Math.max(1, Number(options.limit) || 50), 200);
  const offset = (page - 1) * limit;
  const filter = options.filter || options.ownership_filter || 'all';
  const cleanSearch = (options.search && typeof options.search === 'string' && options.search.trim())
    ? escapeSqlWildcards(options.search.toLowerCase().trim())
    : null;
  const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;

  const [[statsRow], rows, [countRow]] = await Promise.all([
    sql`
      SELECT
        (SELECT COUNT(*)::int FROM competitor_seed_pins WHERE workspace_id = ${wid} AND competitor_id = ${numericId}) AS total_seeds,
        COUNT(*)::int AS total_nodes,
        COUNT(DISTINCT cgn.candidate_pin_id)::int AS unique_candidates,
        COUNT(*) FILTER (
          WHERE BTRIM(COALESCE(cgn.creator_username, '')) <> ''
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
        )::int AS self_nodes,
        COUNT(*) FILTER (
          WHERE NOT (
            BTRIM(COALESCE(cgn.creator_username, '')) <> ''
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
          )
        )::int AS rival_nodes
      FROM competitor_seed_pins csp
      INNER JOIN competitor_profiles cp ON cp.id = csp.competitor_id
      INNER JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = csp.pin_id
      WHERE csp.workspace_id = ${wid}
        AND csp.competitor_id = ${numericId}
        AND (csp.last_crawled_at IS NOT NULL OR cgn.extracted_at >= csp.created_at);
    `,
    sql`
      WITH scoped_edges AS (
        SELECT
          cgn.candidate_pin_id, cgn.seed_pin_id, cgn.title, cgn.image_url, cgn.dominant_color,
          cgn.saves, cgn.repins, cgn.domain, cgn.destination_url, cgn.creator_username, cgn.creator_name,
          cgn.provenance_engine,
          (
            BTRIM(COALESCE(cgn.creator_username, '')) <> ''
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
          ) AS is_same_account
        FROM competitor_seed_pins csp
        INNER JOIN competitor_profiles cp ON cp.id = csp.competitor_id
        INNER JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = csp.pin_id
        WHERE csp.workspace_id = ${wid}
          AND csp.competitor_id = ${numericId}
          AND (csp.last_crawled_at IS NOT NULL OR cgn.extracted_at >= csp.created_at)
      )
      SELECT
        se.candidate_pin_id,
        MAX(se.title) AS title,
        MAX(se.image_url) AS image_url,
        MAX(se.dominant_color) AS dominant_color,
        MAX(se.saves)::bigint AS saves,
        MAX(se.repins)::bigint AS repins,
        MAX(se.domain) AS domain,
        MAX(se.destination_url) AS destination_url,
        BOOL_OR(se.is_same_account) AS is_same_account,
        MAX(se.creator_username) AS creator_username,
        MAX(se.creator_name) AS creator_name,
        MAX(se.provenance_engine) AS provenance_engine,
        COUNT(DISTINCT se.seed_pin_id)::int AS seed_overlap_count,
        ARRAY_AGG(DISTINCT se.seed_pin_id) AS originating_seeds
      FROM scoped_edges se
      WHERE (${searchPattern}::text IS NULL OR LOWER(COALESCE(se.title, '')) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(se.creator_username, '')) LIKE ${searchPattern} ESCAPE '\\')
        AND (
          ${filter} = 'all' OR
          (${filter} = 'self_only' AND se.is_same_account = TRUE) OR
          (${filter} = 'rivals_only' AND se.is_same_account = FALSE)
        )
      GROUP BY se.candidate_pin_id
      HAVING COUNT(DISTINCT se.seed_pin_id) >= ${minOverlap}
      ORDER BY seed_overlap_count DESC, saves DESC NULLS LAST
      LIMIT ${limit} OFFSET ${offset};
    `,
    sql`
      WITH scoped_edges AS (
        SELECT
          cgn.candidate_pin_id, cgn.seed_pin_id, cgn.title, cgn.creator_username,
          (
            BTRIM(COALESCE(cgn.creator_username, '')) <> ''
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cgn.creator_username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', '')))
          ) AS is_same_account
        FROM competitor_seed_pins csp
        INNER JOIN competitor_profiles cp ON cp.id = csp.competitor_id
        INNER JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = csp.pin_id
        WHERE csp.workspace_id = ${wid}
          AND csp.competitor_id = ${numericId}
          AND (csp.last_crawled_at IS NOT NULL OR cgn.extracted_at >= csp.created_at)
      )
      SELECT COUNT(*)::int AS total
      FROM (
        SELECT se.candidate_pin_id
        FROM scoped_edges se
        WHERE (${searchPattern}::text IS NULL OR LOWER(COALESCE(se.title, '')) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(se.creator_username, '')) LIKE ${searchPattern} ESCAPE '\\')
          AND (
            ${filter} = 'all' OR
            (${filter} = 'self_only' AND se.is_same_account = TRUE) OR
            (${filter} = 'rivals_only' AND se.is_same_account = FALSE)
          )
        GROUP BY se.candidate_pin_id
        HAVING COUNT(DISTINCT se.seed_pin_id) >= ${minOverlap}
      ) sub;
    `
  ]);

  const totalNodes = Number(statsRow?.total_nodes || 0);
  const selfNodes = Number(statsRow?.self_nodes || 0);
  const rivalNodes = Number(statsRow?.rival_nodes || 0);
  const retentionRate = totalNodes > 0 ? Number(((selfNodes / totalNodes) * 100).toFixed(1)) : 0;
  const leakageRate = totalNodes > 0 ? Number((100 - retentionRate).toFixed(1)) : 0;
  const total = Number(countRow?.total || 0);

  return {
    intersections: rows.map((r) => ({
      ...r,
      title: decodeHtmlEntities(r.title || ''),
      creator_name: r.creator_name ? decodeHtmlEntities(r.creator_name) : null,
      image_url: decodeSafeUrl(r.image_url),
      destination_url: decodeSafeUrl(r.destination_url),
      saves: Number(r.saves || 0),
      repins: Number(r.repins || 0),
      seed_overlap_count: Number(r.seed_overlap_count || 1)
    })),
    stats: {
      total_seeds: Number(statsRow?.total_seeds || 0),
      total_nodes: totalNodes,
      unique_candidates: Number(statsRow?.unique_candidates || 0),
      self_retention_nodes: selfNodes,
      rival_leakage_nodes: rivalNodes,
      retention_rate_pct: retentionRate,
      leakage_rate_pct: leakageRate,
      total_intersections: total
    },
    total,
    page,
    limit,
    total_pages: Math.max(1, Math.ceil(total / limit))
  };
}
