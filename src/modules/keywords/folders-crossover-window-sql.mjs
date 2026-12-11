/**
 * src/modules/keywords/folders-crossover-window-sql.mjs
 *
 * Extracted workspace-anchored rolling window SQL leaf from `folders-crossover-sql.mjs`
 * (`< 220 LOC`, 0 SCCs) computing 24h velocity & 5d..15d rolling-gain metrics with
 * workspace-wide admission anchoring and `>= 10,000,001` (`10M+`) ceiling suppression.
 */

import {
  buildNewbornRunProvenanceExistsSql,
  buildNotDismissedInFolderSql
} from '../newborn/provenance-sql-helpers.mjs';
import { buildWorkspacePinAdmissionAnchorsCteSql } from '../workspaces/workspace-velocity-sql.mjs';

export async function queryAnchoredPinWindowMetrics(sql, fid, wid) {
  const nbProvSql = buildNewbornRunProvenanceExistsSql(sql, wid, {
    lowerKeywordSql: sql`LOWER(BTRIM(tk_q.keyword))`,
    keywordIdSql: sql`kfi_q.keyword_id`,
    useRunAliases: false
  });
  const notDismissedSql = buildNotDismissedInFolderSql(sql, fid, 'wnp');
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'folder_pins',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  return await sql`
    WITH folder_pins AS (
      SELECT pin_id, (MIN(anchor_ts) AT TIME ZONE 'UTC')::date AS local_anchor_date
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
    ${anchorsCteSql},
    anchored_folder_pins AS (
      SELECT
        fp.pin_id,
        COALESCE(pa.anchor_date, fp.local_anchor_date) AS ws_anchor_date
      FROM folder_pins fp
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = fp.pin_id
    ),
    pin_metrics AS (
      SELECT
        pdm.pin_id,
        pdm.recorded_date,
        pdm.save_count,
        pdm.repin_count,
        MAX(pdm.recorded_date) OVER (PARTITION BY pdm.pin_id) AS latest_date
      FROM pins_daily_metrics pdm
      JOIN anchored_folder_pins fp ON fp.pin_id = pdm.pin_id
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
        THEN CASE WHEN pb.latest_saves >= 10000001 OR pb.prev_saves >= 10000001 THEN 0 ELSE GREATEST(0, pb.latest_saves - pb.prev_saves) END
        ELSE NULL END AS ws_delta_saves_24h,
      CASE WHEN pb.distinct_post_anchor_days >= 2 AND pb.latest_saves IS NOT NULL AND pb.prev_saves IS NOT NULL AND pb.latest_saves_date > pb.prev_saves_date
        THEN CASE WHEN pb.latest_saves >= 10000001 OR pb.prev_saves >= 10000001 THEN 0::double precision ELSE ROUND((GREATEST(0, pb.latest_saves - pb.prev_saves)::numeric / GREATEST(1, (pb.latest_saves_date - pb.prev_saves_date))), 1)::double precision END
        ELSE NULL END AS ws_daily_save_velocity,
      CASE WHEN pb.distinct_post_anchor_days >= 2 AND pb.latest_repins IS NOT NULL AND pb.prev_repins IS NOT NULL AND pb.latest_repins_date > pb.prev_repins_date
        THEN CASE WHEN pb.latest_repins >= 10000001 OR pb.prev_repins >= 10000001 THEN 0 ELSE GREATEST(0, pb.latest_repins - pb.prev_repins) END
        ELSE NULL END AS ws_delta_repins_24h,
      CASE WHEN pb.distinct_post_anchor_days >= 2 AND pb.latest_repins IS NOT NULL AND pb.prev_repins IS NOT NULL AND pb.latest_repins_date > pb.prev_repins_date
        THEN CASE WHEN pb.latest_repins >= 10000001 OR pb.prev_repins >= 10000001 THEN 0::double precision ELSE ROUND((GREATEST(0, pb.latest_repins - pb.prev_repins)::numeric / GREATEST(1, (pb.latest_repins_date - pb.prev_repins_date))), 1)::double precision END
        ELSE NULL END AS ws_daily_repin_velocity,
      CASE WHEN pb.post_anchor_span_days >= 5 AND pb.latest_saves IS NOT NULL AND pb.base_saves_5d IS NOT NULL
        THEN CASE WHEN pb.latest_saves >= 10000001 OR pb.base_saves_5d >= 10000001 THEN 0 ELSE GREATEST(0, pb.latest_saves - pb.base_saves_5d) END
        ELSE NULL END AS ws_gains_5d,
      CASE WHEN pb.post_anchor_span_days >= 7 AND pb.latest_saves IS NOT NULL AND pb.base_saves_7d IS NOT NULL
        THEN CASE WHEN pb.latest_saves >= 10000001 OR pb.base_saves_7d >= 10000001 THEN 0 ELSE GREATEST(0, pb.latest_saves - pb.base_saves_7d) END
        ELSE NULL END AS ws_gains_7d,
      CASE WHEN pb.post_anchor_span_days >= 10 AND pb.latest_saves IS NOT NULL AND pb.base_saves_10d IS NOT NULL
        THEN CASE WHEN pb.latest_saves >= 10000001 OR pb.base_saves_10d >= 10000001 THEN 0 ELSE GREATEST(0, pb.latest_saves - pb.base_saves_10d) END
        ELSE NULL END AS ws_gains_10d,
      CASE WHEN pb.post_anchor_span_days >= 15 AND pb.latest_saves IS NOT NULL AND pb.base_saves_15d IS NOT NULL
        THEN CASE WHEN pb.latest_saves >= 10000001 OR pb.base_saves_15d >= 10000001 THEN 0 ELSE GREATEST(0, pb.latest_saves - pb.base_saves_15d) END
        ELSE NULL END AS ws_gains_15d,
      CASE
        WHEN pb.post_anchor_span_days < 5 OR pb.base_repins_5d IS NULL OR pb.latest_repins IS NULL THEN NULL
        WHEN pb.latest_repins >= 10000001 OR pb.base_repins_5d >= 10000001 THEN 0
        WHEN pb.base_repins_5d <= 0 AND pb.latest_repins >= 10 THEN 0
        WHEN pb.base_repins_5d > 0 AND pb.base_repins_5d < 100 AND (pb.latest_repins - pb.base_repins_5d) >= 500 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_5d, 0)) < (pb.latest_repins - pb.base_repins_5d) * 0.25 THEN 0
        WHEN pb.base_repins_5d > 0 AND pb.latest_repins >= pb.base_repins_5d * 4 AND (pb.latest_repins - pb.base_repins_5d) >= 200 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_5d, 0)) < (pb.latest_repins - pb.base_repins_5d) * 0.15 THEN 0
        ELSE GREATEST(0, pb.latest_repins - pb.base_repins_5d)
      END AS repins_5d,
      CASE
        WHEN pb.post_anchor_span_days < 7 OR pb.base_repins_7d IS NULL OR pb.latest_repins IS NULL THEN NULL
        WHEN pb.latest_repins >= 10000001 OR pb.base_repins_7d >= 10000001 THEN 0
        WHEN pb.base_repins_7d <= 0 AND pb.latest_repins >= 10 THEN 0
        WHEN pb.base_repins_7d > 0 AND pb.base_repins_7d < 100 AND (pb.latest_repins - pb.base_repins_7d) >= 500 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_7d, 0)) < (pb.latest_repins - pb.base_repins_7d) * 0.25 THEN 0
        WHEN pb.base_repins_7d > 0 AND pb.latest_repins >= pb.base_repins_7d * 4 AND (pb.latest_repins - pb.base_repins_7d) >= 200 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_7d, 0)) < (pb.latest_repins - pb.base_repins_7d) * 0.15 THEN 0
        ELSE GREATEST(0, pb.latest_repins - pb.base_repins_7d)
      END AS repins_7d,
      CASE
        WHEN pb.post_anchor_span_days < 10 OR pb.base_repins_10d IS NULL OR pb.latest_repins IS NULL THEN NULL
        WHEN pb.latest_repins >= 10000001 OR pb.base_repins_10d >= 10000001 THEN 0
        WHEN pb.base_repins_10d <= 0 AND pb.latest_repins >= 10 THEN 0
        WHEN pb.base_repins_10d > 0 AND pb.base_repins_10d < 100 AND (pb.latest_repins - pb.base_repins_10d) >= 500 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_10d, 0)) < (pb.latest_repins - pb.base_repins_10d) * 0.25 THEN 0
        WHEN pb.base_repins_10d > 0 AND pb.latest_repins >= pb.base_repins_10d * 4 AND (pb.latest_repins - pb.base_repins_10d) >= 200 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_10d, 0)) < (pb.latest_repins - pb.base_repins_10d) * 0.15 THEN 0
        ELSE GREATEST(0, pb.latest_repins - pb.base_repins_10d)
      END AS repins_10d,
      CASE
        WHEN pb.post_anchor_span_days < 15 OR pb.base_repins_15d IS NULL OR pb.latest_repins IS NULL THEN NULL
        WHEN pb.latest_repins >= 10000001 OR pb.base_repins_15d >= 10000001 THEN 0
        WHEN pb.base_repins_15d <= 0 AND pb.latest_repins >= 10 THEN 0
        WHEN pb.base_repins_15d > 0 AND pb.base_repins_15d < 100 AND (pb.latest_repins - pb.base_repins_15d) >= 500 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_15d, 0)) < (pb.latest_repins - pb.base_repins_15d) * 0.25 THEN 0
        WHEN pb.base_repins_15d > 0 AND pb.latest_repins >= pb.base_repins_15d * 4 AND (pb.latest_repins - pb.base_repins_15d) >= 200 AND GREATEST(0, COALESCE(pb.latest_saves, 0) - COALESCE(pb.base_saves_15d, 0)) < (pb.latest_repins - pb.base_repins_15d) * 0.15 THEN 0
        ELSE GREATEST(0, pb.latest_repins - pb.base_repins_15d)
      END AS repins_15d
    FROM pin_baselines pb;
  `;
}
