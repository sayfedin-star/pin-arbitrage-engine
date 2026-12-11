/**
 * src/modules/keywords/folders-crossover-sql.mjs
 *
 * Extracted workspace-scoped SQL leaf for Campaign Crossover Matrix (Layer L4, < 340 LOC).
 * Uses Wave-1 `workspace-velocity-sql.mjs` SSOT for workspace-anchored daily velocity and
 * includes active non-discarded campaign Newborn pins directly (Inbox promotion gating retired).
 */

import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import {
  buildNewbornRunProvenanceExistsSql,
  buildNotDismissedInFolderSql
} from '../newborn/provenance-sql-helpers.mjs';

function buildCampaignNewbornMatchCteSql(sql, fid, wid) {
  const provSql = buildNewbornRunProvenanceExistsSql(sql, wid, {
    lowerKeywordSql: sql`LOWER(BTRIM(tk.keyword))`,
    keywordIdSql: sql`kfi.keyword_id`,
    useRunAliases: false
  });
  const notDismissedSql = buildNotDismissedInFolderSql(sql, fid, 'wnp');
  return sql`
    campaign_newborn_pins AS (
      SELECT DISTINCT ON (wnp.pin_id)
        wnp.pin_id,
        COALESCE(
          NULLIF(TRIM(wnp.seed_query), ''),
          NULLIF(TRIM(wnp.metadata->>'root_seed_query'), ''),
          NULLIF(TRIM(wnp.crossover_blueprint->>'primary_keyword'), '')
        ) AS seed_query,
        wnp.first_seen_at
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid}
        AND wnp.stage <> 'discarded'
        AND ${notDismissedSql}
        AND (
          wnp.folder_id = ${fid}
          OR (
            wnp.folder_id IS NULL
            AND EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
              WHERE kfi.folder_id = ${fid}
                AND kfi.workspace_id = ${wid}
                AND (
                  (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi.keyword_id)
                  OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(BTRIM(tk.keyword)))
                  OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(BTRIM(tk.keyword)))
                  OR ${provSql}
                )
            )
          )
        )
      ORDER BY wnp.pin_id, wnp.first_seen_at ASC NULLS LAST
    )
  `;
}

export async function queryAggregatedFolderPins(sql, fid, wid) {
  const newbornCteSql = buildCampaignNewbornMatchCteSql(sql, fid, wid);
  const notDismissedTrackedSql = buildNotDismissedInFolderSql(sql, fid, 'wnp');
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'combined_pins',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'cp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });

  return await sql`
    WITH folder_positions AS (
      SELECT
        c.pin_id,
        c.keyword_id,
        tk.keyword AS keyword_text,
        CASE
          WHEN c.is_displaced IS TRUE THEN COALESCE(c.last_known_rank, c.last_known_guest_rank, c.rank_position, c.guest_rank_position)
          ELSE COALESCE(c.rank_position, c.guest_rank_position)
        END AS rank_position,
        c.guest_rank_position,
        c.serp_presence,
        COALESCE(c.is_displaced, FALSE) AS is_displaced,
        c.crawled_at,
        c.updated_at AS snapshot_date,
        c.first_seen_at AS pin_first_seen_at,
        i.added_at AS folder_added_at
      FROM keyword_folder_items i
      JOIN tracked_keywords tk ON tk.id = i.keyword_id
      JOIN keyword_serp_positions c ON c.workspace_id = ${wid} AND c.keyword_id = i.keyword_id
      WHERE i.folder_id = ${fid}
        AND i.workspace_id = ${wid}
        AND (
          (c.is_displaced IS FALSE AND (
            (c.rank_position IS NOT NULL AND c.rank_position >= 1)
            OR (c.guest_rank_position IS NOT NULL AND c.guest_rank_position >= 1)
          ))
          OR c.is_displaced IS TRUE
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = c.keyword_id AND kip.pin_id = c.pin_id
        )
    ),
    pin_agg AS (
      SELECT
        fp.pin_id,
        BOOL_OR(NOT fp.is_displaced) AS has_active_rank,
        BOOL_OR(fp.is_displaced) AS has_vault_rank,
        MIN(fp.pin_first_seen_at) AS pin_first_seen_at,
        MIN(fp.folder_added_at) AS folder_added_at,
        MAX(fp.crawled_at) AS crawled_at,
        MAX(fp.snapshot_date) AS snapshot_date,
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'keyword_id', fp.keyword_id,
            'keyword', fp.keyword_text,
            'rank_position', fp.rank_position,
            'guest_rank_position', fp.guest_rank_position,
            'serp_presence', fp.serp_presence,
            'is_displaced', fp.is_displaced
          )
          ORDER BY fp.is_displaced ASC, fp.rank_position ASC NULLS LAST
        ) AS rankings
      FROM folder_positions fp
      GROUP BY fp.pin_id
    ),
    ${newbornCteSql},
    raw_tracked AS (
      SELECT
        ctp.pin_id,
        ctp.source_type,
        COALESCE(NULLIF(TRIM(ctp.seed_query), ''), NULLIF(TRIM(wnp.seed_query), '')) AS seed_query,
        NULLIF(TRIM(ctp.source_ref), '') AS source_ref,
        LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AS tracked_added_at
      FROM campaign_tracked_pins ctp
      LEFT JOIN workspace_newborn_pins wnp
        ON wnp.pin_id = ctp.pin_id
       AND wnp.workspace_id = ctp.workspace_id
      WHERE ctp.folder_id = ${fid}
        AND ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
        AND (wnp.pin_id IS NULL OR ${notDismissedTrackedSql})
      UNION ALL
      SELECT
        cnp.pin_id,
        'newborn'::text AS source_type,
        cnp.seed_query,
        NULL::text AS source_ref,
        cnp.first_seen_at AS tracked_added_at
      FROM campaign_newborn_pins cnp
    ),
    tracked_agg AS (
      SELECT
        rt.pin_id,
        ARRAY_AGG(DISTINCT rt.source_type ORDER BY rt.source_type) AS tracked_sources,
        BOOL_OR(rt.source_type = 'newborn') AS is_newborn_tracked,
        MAX(rt.seed_query) FILTER (WHERE rt.source_type = 'newborn') AS newborn_seed_query,
        NULL::text AS creator_source_ref,
        MAX(rt.source_ref) FILTER (WHERE rt.source_type = 'related') AS related_source_ref,
        MIN(rt.tracked_added_at) AS tracked_added_at
      FROM raw_tracked rt
      GROUP BY rt.pin_id
    ),
    combined_pins AS (
      SELECT
        COALESCE(pa.pin_id, ta.pin_id) AS pin_id,
        COALESCE(pa.has_active_rank, FALSE) AS has_active_rank,
        COALESCE(pa.has_vault_rank, FALSE) AS has_vault_rank,
        LEAST(pa.pin_first_seen_at, ta.tracked_added_at) AS pin_first_seen_at,
        (LEAST(pa.pin_first_seen_at, ta.tracked_added_at) AT TIME ZONE 'UTC')::date AS ws_anchor_date,
        COALESCE(pa.folder_added_at, ta.tracked_added_at) AS folder_added_at,
        COALESCE(pa.crawled_at, ta.tracked_added_at) AS crawled_at,
        COALESCE(pa.snapshot_date, ta.tracked_added_at) AS snapshot_date,
        COALESCE(pa.rankings, '[]'::jsonb) AS rankings,
        (ta.pin_id IS NOT NULL) AS is_tracked_pin,
        COALESCE(ta.tracked_sources, ARRAY[]::text[]) AS tracked_sources,
        COALESCE(ta.is_newborn_tracked, FALSE) AS is_newborn_tracked,
        ta.newborn_seed_query,
        ta.creator_source_ref,
        ta.related_source_ref
      FROM pin_agg pa
      FULL OUTER JOIN tracked_agg ta ON ta.pin_id = pa.pin_id
    ),
    ${anchorsCteSql}
    SELECT
      cp.pin_id, cp.has_active_rank, cp.has_vault_rank, cp.pin_first_seen_at,
      COALESCE(pa.anchor_date, cp.ws_anchor_date) AS ws_anchor_date,
      cp.folder_added_at, cp.crawled_at, cp.snapshot_date, cp.rankings,
      cp.is_tracked_pin, cp.tracked_sources, cp.is_newborn_tracked,
      cp.newborn_seed_query, cp.creator_source_ref, cp.related_source_ref,
      ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
      ump.creator_username, ump.board_name, ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.creation_method, ump.save_count, ump.repin_count, ump.comment_count,
      ump.first_discovered_at, ump.is_video, ump.is_carousel, ump.is_product, ump.is_linkless,
      ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity,
      ws_vel.delta_saves_24h, ws_vel.delta_repins_24h,
      ws_vel.is_day1_blocked,
      ump.gains_5d, ump.gains_7d, ump.gains_10d, ump.gains_15d,
      ump.created_at_pinterest,
      (ump.metadata->>'aspect_ratio') AS aspect_ratio,
      (ump.metadata->>'format') AS format,
      (ump.metadata->>'seo_title') AS seo_title
    FROM combined_pins cp
    JOIN universal_master_pins ump ON ump.pin_id = cp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = cp.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, cp.ws_anchor_date) AS anchor_date) resolved_anchor ON TRUE
    ${velLateralSql}
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST;
  `;
}

export async function queryFolderCapsules(sql, fid, wid, keywordIds = []) {
  const hasKeywords = Array.isArray(keywordIds) && keywordIds.length > 0;
  if (hasKeywords) {
    return await sql`
      SELECT
        ke.id,
        ke.seed_keyword_id AS keyword_id,
        ke.expanded_term AS term,
        COALESCE(NULLIF(ke.display_label, ''), ke.expanded_term) AS display_label,
        COALESCE(ke.expansion_score, 0) AS score,
        ke.dominant_color,
        COALESCE(NULLIF(ke.metadata->>'display_order', '')::int, 10) AS display_order,
        COALESCE(tk.keyword, ke.seed_term) AS keyword_text
      FROM keyword_expansions ke
      LEFT JOIN tracked_keywords tk ON tk.id = ke.seed_keyword_id
      WHERE ke.workspace_id = ${wid}
        AND ke.source_type IN ('serp_capsule', 'pin_graph_capsule')
        AND (ke.folder_id = ${fid} OR ke.seed_keyword_id = ANY(${keywordIds}))
      ORDER BY ke.expansion_score DESC, COALESCE(NULLIF(ke.metadata->>'display_order', '')::int, 10) ASC;
    `;
  }
  return await sql`
    SELECT
      ke.id,
      ke.seed_keyword_id AS keyword_id,
      ke.expanded_term AS term,
      COALESCE(NULLIF(ke.display_label, ''), ke.expanded_term) AS display_label,
      COALESCE(ke.expansion_score, 0) AS score,
      ke.dominant_color,
      COALESCE(NULLIF(ke.metadata->>'display_order', '')::int, 10) AS display_order,
      COALESCE(tk.keyword, ke.seed_term) AS keyword_text
    FROM keyword_expansions ke
    LEFT JOIN tracked_keywords tk ON tk.id = ke.seed_keyword_id
    WHERE ke.workspace_id = ${wid}
      AND ke.source_type IN ('serp_capsule', 'pin_graph_capsule')
      AND ke.folder_id = ${fid}
    ORDER BY ke.expansion_score DESC, COALESCE(NULLIF(ke.metadata->>'display_order', '')::int, 10) ASC;
  `;
}

export async function queryAnchoredPinWindowMetrics(sql, fid, wid) {
  const nbProvSql = buildNewbornRunProvenanceExistsSql(sql, wid, {
    lowerKeywordSql: sql`LOWER(BTRIM(tk_q.keyword))`,
    keywordIdSql: sql`kfi_q.keyword_id`,
    useRunAliases: false
  });
  const notDismissedSql = buildNotDismissedInFolderSql(sql, fid, 'wnp');
  return await sql`
    WITH folder_pins AS (
      SELECT pin_id, (MIN(anchor_ts) AT TIME ZONE 'UTC')::date AS ws_anchor_date
      FROM (
        SELECT c.pin_id, c.first_seen_at AS anchor_ts
        FROM keyword_folder_items i
        JOIN keyword_serp_positions c ON c.workspace_id = ${wid} AND c.keyword_id = i.keyword_id
        WHERE i.folder_id = ${fid}
          AND i.workspace_id = ${wid}
          AND (
            (c.is_displaced IS FALSE AND (
              (c.rank_position IS NOT NULL AND c.rank_position >= 1)
              OR (c.guest_rank_position IS NOT NULL AND c.guest_rank_position >= 1)
            ))
            OR c.is_displaced IS TRUE
          )
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = c.keyword_id AND kip.pin_id = c.pin_id
          )
        UNION ALL
        SELECT ctp.pin_id, LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AS anchor_ts
        FROM campaign_tracked_pins ctp
        LEFT JOIN workspace_newborn_pins wnp
          ON wnp.pin_id = ctp.pin_id
         AND wnp.workspace_id = ctp.workspace_id
        WHERE ctp.folder_id = ${fid}
          AND ctp.workspace_id = ${wid}
          AND ctp.is_active = TRUE
          AND (wnp.pin_id IS NULL OR ${notDismissedSql})
        UNION ALL
        SELECT wnp.pin_id, wnp.first_seen_at AS anchor_ts
        FROM workspace_newborn_pins wnp
        WHERE wnp.workspace_id = ${wid}
          AND wnp.stage <> 'discarded'
          AND ${notDismissedSql}
          AND (
            wnp.folder_id = ${fid}
            OR (
              wnp.folder_id IS NULL
              AND EXISTS (
                SELECT 1
                FROM keyword_folder_items kfi_q
                JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id
                WHERE kfi_q.folder_id = ${fid}
                  AND kfi_q.workspace_id = ${wid}
                  AND (
                    (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi_q.keyword_id)
                    OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(BTRIM(tk_q.keyword)))
                    OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(BTRIM(tk_q.keyword)))
                    OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(BTRIM(tk_q.keyword)))
                    OR ${nbProvSql}
                  )
              )
            )
          )
      ) raw_fp
      GROUP BY pin_id
    ),
    pin_metrics AS (
      SELECT
        pdm.pin_id,
        pdm.recorded_date,
        pdm.save_count,
        pdm.repin_count,
        MAX(pdm.recorded_date) OVER (PARTITION BY pdm.pin_id) AS latest_date
      FROM pins_daily_metrics pdm
      JOIN folder_pins fp ON fp.pin_id = pdm.pin_id
      WHERE pdm.recorded_date >= GREATEST(((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '45 days')::date, COALESCE(fp.ws_anchor_date, DATE '1970-01-01'))
    ),
    pin_baselines AS (
      SELECT
        pdm.pin_id,
        COUNT(DISTINCT pdm.recorded_date)::int AS distinct_post_anchor_days,
        COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS post_anchor_span_days,
        pdm.latest_date,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL))[1] AS latest_saves,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL))[1] AS latest_saves_date,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date < pdm.latest_date AND pdm.save_count IS NOT NULL))[1] AS prev_saves,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date < pdm.latest_date AND pdm.save_count IS NOT NULL))[1] AS prev_saves_date,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL))[1] AS latest_repins,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL))[1] AS latest_repins_date,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date < pdm.latest_date AND pdm.repin_count IS NOT NULL))[1] AS prev_repins,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date < pdm.latest_date AND pdm.repin_count IS NOT NULL))[1] AS prev_repins_date,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date <= pdm.latest_date - INTERVAL '5 days' AND pdm.repin_count IS NOT NULL))[1] AS base_repins_5d,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date <= pdm.latest_date - INTERVAL '5 days' AND pdm.save_count IS NOT NULL))[1] AS base_saves_5d,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date <= pdm.latest_date - INTERVAL '7 days' AND pdm.repin_count IS NOT NULL))[1] AS base_repins_7d,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date <= pdm.latest_date - INTERVAL '7 days' AND pdm.save_count IS NOT NULL))[1] AS base_saves_7d,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date <= pdm.latest_date - INTERVAL '10 days' AND pdm.repin_count IS NOT NULL))[1] AS base_repins_10d,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date <= pdm.latest_date - INTERVAL '10 days' AND pdm.save_count IS NOT NULL))[1] AS base_saves_10d,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date <= pdm.latest_date - INTERVAL '15 days' AND pdm.repin_count IS NOT NULL))[1] AS base_repins_15d,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.recorded_date <= pdm.latest_date - INTERVAL '15 days' AND pdm.save_count IS NOT NULL))[1] AS base_saves_15d
      FROM pin_metrics pdm
      GROUP BY pdm.pin_id, pdm.latest_date
    )
    SELECT
      pb.pin_id,
      pb.distinct_post_anchor_days,
      pb.post_anchor_span_days,
      CASE WHEN pb.distinct_post_anchor_days >= 2 AND pb.latest_saves IS NOT NULL AND pb.prev_saves IS NOT NULL AND pb.latest_saves_date > pb.prev_saves_date
        THEN GREATEST(0, pb.latest_saves - pb.prev_saves) ELSE NULL END AS ws_delta_saves_24h,
      CASE WHEN pb.distinct_post_anchor_days >= 2 AND pb.latest_saves IS NOT NULL AND pb.prev_saves IS NOT NULL AND pb.latest_saves_date > pb.prev_saves_date
        THEN ROUND((GREATEST(0, pb.latest_saves - pb.prev_saves)::numeric / GREATEST(1, (pb.latest_saves_date - pb.prev_saves_date))), 1)::double precision ELSE NULL END AS ws_daily_save_velocity,
      CASE WHEN pb.distinct_post_anchor_days >= 2 AND pb.latest_repins IS NOT NULL AND pb.prev_repins IS NOT NULL AND pb.latest_repins_date > pb.prev_repins_date
        THEN GREATEST(0, pb.latest_repins - pb.prev_repins) ELSE NULL END AS ws_delta_repins_24h,
      CASE WHEN pb.distinct_post_anchor_days >= 2 AND pb.latest_repins IS NOT NULL AND pb.prev_repins IS NOT NULL AND pb.latest_repins_date > pb.prev_repins_date
        THEN ROUND((GREATEST(0, pb.latest_repins - pb.prev_repins)::numeric / GREATEST(1, (pb.latest_repins_date - pb.prev_repins_date))), 1)::double precision ELSE NULL END AS ws_daily_repin_velocity,
      CASE WHEN pb.post_anchor_span_days >= 5 AND pb.latest_saves IS NOT NULL AND pb.base_saves_5d IS NOT NULL THEN GREATEST(0, pb.latest_saves - pb.base_saves_5d) ELSE NULL END AS ws_gains_5d,
      CASE WHEN pb.post_anchor_span_days >= 7 AND pb.latest_saves IS NOT NULL AND pb.base_saves_7d IS NOT NULL THEN GREATEST(0, pb.latest_saves - pb.base_saves_7d) ELSE NULL END AS ws_gains_7d,
      CASE WHEN pb.post_anchor_span_days >= 10 AND pb.latest_saves IS NOT NULL AND pb.base_saves_10d IS NOT NULL THEN GREATEST(0, pb.latest_saves - pb.base_saves_10d) ELSE NULL END AS ws_gains_10d,
      CASE WHEN pb.post_anchor_span_days >= 15 AND pb.latest_saves IS NOT NULL AND pb.base_saves_15d IS NOT NULL THEN GREATEST(0, pb.latest_saves - pb.base_saves_15d) ELSE NULL END AS ws_gains_15d,
      CASE
        WHEN pb.post_anchor_span_days < 5 OR pb.base_repins_5d IS NULL OR pb.latest_repins IS NULL THEN NULL
        WHEN pb.base_repins_5d <= 0 AND pb.latest_repins >= 10 THEN 0
        WHEN pb.base_repins_5d > 0 AND pb.base_repins_5d < 100 AND (pb.latest_repins - pb.base_repins_5d) >= 500 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_5d, 0)) < (pb.latest_repins - pb.base_repins_5d) * 0.25 THEN 0
        WHEN pb.base_repins_5d > 0 AND pb.latest_repins >= pb.base_repins_5d * 4 AND (pb.latest_repins - pb.base_repins_5d) >= 200 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_5d, 0)) < (pb.latest_repins - pb.base_repins_5d) * 0.15 THEN 0
        ELSE GREATEST(0, pb.latest_repins - pb.base_repins_5d)
      END AS repins_5d,
      CASE
        WHEN pb.post_anchor_span_days < 7 OR pb.base_repins_7d IS NULL OR pb.latest_repins IS NULL THEN NULL
        WHEN pb.base_repins_7d <= 0 AND pb.latest_repins >= 10 THEN 0
        WHEN pb.base_repins_7d > 0 AND pb.base_repins_7d < 100 AND (pb.latest_repins - pb.base_repins_7d) >= 500 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_7d, 0)) < (pb.latest_repins - pb.base_repins_7d) * 0.25 THEN 0
        WHEN pb.base_repins_7d > 0 AND pb.latest_repins >= pb.base_repins_7d * 4 AND (pb.latest_repins - pb.base_repins_7d) >= 200 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_7d, 0)) < (pb.latest_repins - pb.base_repins_7d) * 0.15 THEN 0
        ELSE GREATEST(0, pb.latest_repins - pb.base_repins_7d)
      END AS repins_7d,
      CASE
        WHEN pb.post_anchor_span_days < 10 OR pb.base_repins_10d IS NULL OR pb.latest_repins IS NULL THEN NULL
        WHEN pb.base_repins_10d <= 0 AND pb.latest_repins >= 10 THEN 0
        WHEN pb.base_repins_10d > 0 AND pb.base_repins_10d < 100 AND (pb.latest_repins - pb.base_repins_10d) >= 500 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_10d, 0)) < (pb.latest_repins - pb.base_repins_10d) * 0.25 THEN 0
        WHEN pb.base_repins_10d > 0 AND pb.latest_repins >= pb.base_repins_10d * 4 AND (pb.latest_repins - pb.base_repins_10d) >= 200 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_10d, 0)) < (pb.latest_repins - pb.base_repins_10d) * 0.15 THEN 0
        ELSE GREATEST(0, pb.latest_repins - pb.base_repins_10d)
      END AS repins_10d,
      CASE
        WHEN pb.post_anchor_span_days < 15 OR pb.base_repins_15d IS NULL OR pb.latest_repins IS NULL THEN NULL
        WHEN pb.base_repins_15d <= 0 AND pb.latest_repins >= 10 THEN 0
        WHEN pb.base_repins_15d > 0 AND pb.base_repins_15d < 100 AND (pb.latest_repins - pb.base_repins_15d) >= 500 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_15d, 0)) < (pb.latest_repins - pb.base_repins_15d) * 0.25 THEN 0
        WHEN pb.base_repins_15d > 0 AND pb.latest_repins >= pb.base_repins_15d * 4 AND (pb.latest_repins - pb.base_repins_15d) >= 200 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_15d, 0)) < (pb.latest_repins - pb.base_repins_15d) * 0.15 THEN 0
        ELSE GREATEST(0, pb.latest_repins - pb.base_repins_15d)
      END AS repins_15d
    FROM pin_baselines pb;
  `;
}
