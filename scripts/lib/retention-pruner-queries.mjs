/**
 * scripts/lib/retention-pruner-queries.mjs
 *
 * Layer-6a Pure-SQL Batched Retention Pruner Query Helpers (`<= 418 NL`, 0 SCCs).
 * Called exclusively by `scripts/lib/retention-pruner.mjs`.
 */

export function deletePinsDailyMetricsBatch(sql, { pdmDays, lim }) {
  return sql`
    WITH candidate_pdm AS MATERIALIZED (
      SELECT pdm.pin_id, pdm.recorded_date
      FROM pins_daily_metrics pdm
      WHERE pdm.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${pdmDays}::int)
        AND pdm.recorded_date > (
          SELECT MIN(p2.recorded_date)
          FROM pins_daily_metrics p2
          WHERE p2.pin_id = pdm.pin_id
        )
      ORDER BY pdm.recorded_date DESC, pdm.pin_id ASC
      LIMIT (${lim}::int + 500)
    ),
    candidate_pins AS MATERIALIZED (
      SELECT DISTINCT pin_id FROM candidate_pdm
    ),
    ws_anchors AS MATERIALIZED (
      SELECT ws_adm.workspace_id, ws_adm.pin_id, (MIN(ws_adm.adm_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM (
        SELECT ksp.workspace_id, ksp.first_seen_at AS adm_ts, ksp.pin_id::text AS pin_id FROM keyword_serp_positions ksp WHERE ksp.pin_id IN (SELECT pin_id FROM candidate_pins)
        UNION ALL
        SELECT wnp.workspace_id, wnp.first_seen_at AS adm_ts, wnp.pin_id::text AS pin_id FROM workspace_newborn_pins wnp WHERE wnp.pin_id IN (SELECT pin_id FROM candidate_pins)
        UNION ALL
        SELECT ctp.workspace_id, ctp.added_at AS adm_ts, ctp.pin_id::text AS pin_id FROM campaign_tracked_pins ctp WHERE ctp.pin_id IN (SELECT pin_id FROM candidate_pins)
        UNION ALL
        SELECT ww.workspace_id, ww.created_at AS adm_ts, ww.entity_key::text AS pin_id FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND ww.entity_key IN (SELECT pin_id FROM candidate_pins)
        UNION ALL
        SELECT wctp.workspace_id, wctp.enrolled_at AS adm_ts, wctp.pin_id::text AS pin_id FROM workspace_creator_tracked_pins wctp WHERE wctp.pin_id IN (SELECT pin_id FROM candidate_pins)
        UNION ALL
        SELECT kspp.workspace_id, kspp.first_seen_at AS adm_ts, kspp.pin_id::text AS pin_id FROM keyword_serp_promoted_pins kspp WHERE kspp.pin_id IS NOT NULL AND kspp.pin_id IN (SELECT pin_id FROM candidate_pins)
        UNION ALL
        SELECT cpgs.workspace_id, cpgs.created_at AS adm_ts, cpgs.seed_pin_id::text AS pin_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id IN (SELECT pin_id FROM candidate_pins)
        UNION ALL
        SELECT csp.workspace_id, csp.created_at AS adm_ts, csp.pin_id::text AS pin_id FROM competitor_seed_pins csp WHERE csp.pin_id IN (SELECT pin_id FROM candidate_pins)
        UNION ALL
        SELECT fci.workspace_id, GREATEST(fci.added_at, COALESCE(cbp_f.discovered_at, fci.added_at)) AS adm_ts, cbp_f.pin_id::text AS pin_id
        FROM competitor_board_pins cbp_f JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id
        WHERE cbp_f.pin_id IN (SELECT pin_id FROM candidate_pins)
        UNION ALL
        SELECT ww_c.workspace_id, GREATEST(ww_c.created_at, COALESCE(cbp_w.discovered_at, ww_c.created_at)) AS adm_ts, cbp_w.pin_id::text AS pin_id
        FROM competitor_board_pins cbp_w JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
        JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND ww_c.entity_key = cp_w.username
        WHERE cbp_w.pin_id IN (SELECT pin_id FROM candidate_pins)
      ) ws_adm
      GROUP BY ws_adm.workspace_id, ws_adm.pin_id
    ),
    protected_rows AS (
      SELECT DISTINCT wa.pin_id, p_anchor.recorded_date
      FROM ws_anchors wa
      JOIN LATERAL (
        SELECT p3.recorded_date FROM pins_daily_metrics p3
        WHERE p3.pin_id = wa.pin_id AND p3.recorded_date >= wa.anchor_date
        ORDER BY p3.recorded_date ASC LIMIT 1
      ) p_anchor ON TRUE
    ),
    doomed AS (
      SELECT c.pin_id, c.recorded_date FROM candidate_pdm c
      WHERE NOT EXISTS (SELECT 1 FROM protected_rows pr WHERE pr.pin_id = c.pin_id AND pr.recorded_date = c.recorded_date)
      LIMIT ${lim}
    )
    DELETE FROM pins_daily_metrics target
    USING doomed d
    WHERE target.pin_id = d.pin_id AND target.recorded_date = d.recorded_date
    RETURNING target.pin_id;
  `;
}

export function deleteKeywordSerpDailyHistoryBatch(sql, { serpHistoryDays, lim }) {
  return sql`
    WITH doomed AS (
      SELECT ksdh.ctid
      FROM keyword_serp_daily_history ksdh
      WHERE ksdh.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${serpHistoryDays}::int)
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_daily_history target
    USING doomed d
    WHERE target.ctid = d.ctid
    RETURNING target.keyword_id;
  `;
}

export function deleteKeywordPopularPinsHistoryBatch(sql, { popularPinsHistoryDays, lim }) {
  return sql`
    WITH doomed AS (
      SELECT kpph.ctid
      FROM keyword_popular_pins_history kpph
      WHERE kpph.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${popularPinsHistoryDays}::int)
        AND kpph.recorded_date < (
          SELECT MAX(k2.recorded_date)
          FROM keyword_popular_pins_history k2
          WHERE k2.keyword_id = kpph.keyword_id
            AND k2.country = kpph.country
        )
      LIMIT ${lim}
    )
    DELETE FROM keyword_popular_pins_history target
    USING doomed d
    WHERE target.ctid = d.ctid
    RETURNING target.keyword_id;
  `;
}

export function deleteStaleKeywordExpansionsBatch(sql, { keywordExpansionsDays, lim }) {
  return sql`
    WITH doomed AS (
      SELECT ke.id
      FROM keyword_expansions ke
      WHERE ke.routing_status IN ('suggested', 'dismissed')
        AND COALESCE(ke.updated_at, ke.discovered_at) < NOW() - (${keywordExpansionsDays}::int * INTERVAL '1 day')
      LIMIT ${lim}
    )
    DELETE FROM keyword_expansions target
    USING doomed d
    WHERE target.id = d.id
      AND target.routing_status IN ('suggested', 'dismissed')
    RETURNING target.id;
  `;
}

export function deleteDisplacedSerpPositionsBatch(sql, { serpDisplacedDays, lim }) {
  return sql`
    WITH doomed AS (
      SELECT ksp.workspace_id, ksp.keyword_id, ksp.pin_id
      FROM keyword_serp_positions ksp
      WHERE ksp.is_displaced = TRUE
        AND COALESCE(ksp.displaced_date, ksp.updated_at) < NOW() - (${serpDisplacedDays}::int * INTERVAL '1 day')
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_positions target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.pin_id = d.pin_id
    RETURNING target.pin_id;
  `;
}

export function deleteDisplacedGuestUnresolvedBatch(sql, { guestUnresolvedDays, lim }) {
  return sql`
    WITH doomed AS (
      SELECT ksgu.workspace_id, ksgu.keyword_id, ksgu.image_signature
      FROM keyword_serp_guest_unresolved ksgu
      WHERE ksgu.is_displaced = TRUE
        AND COALESCE(ksgu.displaced_date, ksgu.last_seen_at) < NOW() - (${guestUnresolvedDays}::int * INTERVAL '1 day')
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_guest_unresolved target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.image_signature = d.image_signature
    RETURNING target.image_signature;
  `;
}

export function deleteInactivePromotedPinsBatch(sql, { promotedDays, lim }) {
  return sql`
    WITH doomed AS (
      SELECT kspp.workspace_id, kspp.keyword_id, kspp.ad_identity_key
      FROM keyword_serp_promoted_pins kspp
      WHERE kspp.is_active_latest = FALSE
        AND kspp.last_seen_at < NOW() - (${promotedDays}::int * INTERVAL '1 day')
      LIMIT ${lim}
    )
    DELETE FROM keyword_serp_promoted_pins target
    USING doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.keyword_id = d.keyword_id
      AND target.ad_identity_key = d.ad_identity_key
    RETURNING target.ad_identity_key;
  `;
}

export function nullifyPrunableNewbornPinLastRunBatch(sql, { newbornRunsDays, lim }) {
  return sql`
    WITH doomed AS (
      SELECT wnp.workspace_id, wnp.pin_id
      FROM workspace_newborn_pins wnp
      LEFT JOIN newborn_runs nr
        ON nr.id = wnp.last_run_id
       AND nr.workspace_id = wnp.workspace_id
      WHERE wnp.last_run_id IS NOT NULL
        AND (
          nr.id IS NULL
          OR (
            nr.status IN ('completed', 'partial', 'partial_rate_limited', 'failed', 'cancelled')
            AND nr.started_at < NOW() - (${newbornRunsDays}::int * INTERVAL '1 day')
          )
        )
      LIMIT ${lim}
    )
    UPDATE workspace_newborn_pins target
    SET last_run_id = NULL,
        updated_at = NOW()
    FROM doomed d
    WHERE target.workspace_id = d.workspace_id
      AND target.pin_id = d.pin_id
      AND target.last_run_id IS NOT NULL
    RETURNING target.pin_id;
  `;
}

export function deleteTerminalNewbornRunsBatch(sql, { newbornRunsDays, lim }) {
  return sql`
    WITH doomed AS (
      SELECT nr.id
      FROM newborn_runs nr
      WHERE nr.status IN ('completed', 'partial', 'partial_rate_limited', 'failed', 'cancelled')
        AND nr.started_at < NOW() - (${newbornRunsDays}::int * INTERVAL '1 day')
      LIMIT ${lim}
    )
    DELETE FROM newborn_runs target
    USING doomed d
    WHERE target.id = d.id
    RETURNING target.id;
  `;
}

export function deleteCompetitorHistorySnapshotsBatch(sql, { compSnapsDays, lim }) {
  return sql`
    WITH doomed AS (
      SELECT chs.id
      FROM competitor_history_snapshots chs
      WHERE chs.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${compSnapsDays}::int)
      LIMIT ${lim}
    )
    DELETE FROM competitor_history_snapshots target
    USING doomed d
    WHERE target.id = d.id
    RETURNING target.id;
  `;
}

export function pruneWorkspaceKeywordIntakeBatches(sql, { intakeBatchDays, maxIntakeBatches, lim }) {
  return sql`
    WITH candidates AS (
      SELECT wk.workspace_id, wk.keyword_id, wk.metadata
      FROM workspace_keywords wk
      WHERE jsonb_typeof(wk.metadata) = 'object'
        AND (
          (
            jsonb_typeof(wk.metadata->'intake_batches') = 'object'
            AND (
              (SELECT COUNT(*) FROM jsonb_object_keys(wk.metadata->'intake_batches')) > ${maxIntakeBatches}::int
              OR EXISTS (
                SELECT 1
                FROM jsonb_each(wk.metadata->'intake_batches') AS e(k, v)
                WHERE jsonb_typeof(e.v) <> 'object'
                   OR CASE
                     WHEN (e.v->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                     THEN (e.v->>'created_at')::timestamptz < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                     ELSE TRUE
                   END
              )
            )
          )
          OR (
            wk.metadata ? 'intake_batch_id'
            AND (
              jsonb_typeof(wk.metadata->'intake_batches') <> 'object'
              OR NOT ((wk.metadata->'intake_batches') ? (wk.metadata->>'intake_batch_id'))
            )
            AND wk.updated_at < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
          )
        )
      LIMIT ${lim}
    ),
    recomputed AS (
      SELECT
        c.workspace_id, c.keyword_id, c.metadata,
        COALESCE(
          (
            SELECT jsonb_object_agg(p.k, p.v)
            FROM (
              SELECT e.key AS k, e.value AS v
              FROM jsonb_each(
                CASE WHEN jsonb_typeof(c.metadata->'intake_batches') = 'object' THEN c.metadata->'intake_batches' ELSE '{}'::jsonb END
              ) AS e(key, value)
              WHERE jsonb_typeof(e.value) = 'object'
                AND CASE
                  WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                  THEN (e.value->>'created_at')::timestamptz >= NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                  ELSE FALSE
                END
              ORDER BY (
                CASE
                  WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                  THEN (e.value->>'created_at')::timestamptz
                  ELSE NULL
                END
              ) DESC NULLS LAST, e.key DESC
              LIMIT ${maxIntakeBatches}
            ) AS p
          ),
          '{}'::jsonb
        ) AS kept_batches
      FROM candidates c
    )
    UPDATE workspace_keywords target
    SET metadata = CASE
          WHEN r.kept_batches = '{}'::jsonb THEN
            (r.metadata - 'intake_batches') - 'intake_batch_id'
          WHEN (r.metadata ? 'intake_batch_id') AND NOT (r.kept_batches ? (r.metadata->>'intake_batch_id')) THEN
            jsonb_set(r.metadata - 'intake_batch_id', '{intake_batches}', r.kept_batches, true)
          ELSE
            jsonb_set(r.metadata, '{intake_batches}', r.kept_batches, true)
        END,
        updated_at = NOW()
    FROM recomputed r
    WHERE target.workspace_id = r.workspace_id
      AND target.keyword_id = r.keyword_id
    RETURNING target.keyword_id;
  `;
}

export function pruneTrackedKeywordIntakeMetaBatch(sql, { intakeBatchDays, lim }) {
  return sql`
    WITH candidates AS (
      SELECT tk.id, tk.metadata, tk.updated_at
      FROM tracked_keywords tk
      WHERE jsonb_typeof(tk.metadata) = 'object'
        AND EXISTS (
          SELECT 1
          FROM jsonb_each(tk.metadata) AS e(k, v)
          WHERE e.k ~ '^intake_ws_[1-9][0-9]*$'
            AND (
              CASE
                WHEN jsonb_typeof(e.v) = 'object'
                  AND (e.v->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                THEN (e.v->>'created_at')::timestamptz < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                ELSE tk.updated_at < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
              END
            )
        )
      LIMIT ${lim}
    ),
    cleaned AS (
      SELECT
        c.id,
        COALESCE(
          (
            SELECT jsonb_object_agg(e.key, e.value)
            FROM jsonb_each(c.metadata) AS e(key, value)
            WHERE NOT (
              e.key ~ '^intake_ws_[1-9][0-9]*$'
              AND CASE
                WHEN jsonb_typeof(e.value) = 'object'
                  AND (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                THEN (e.value->>'created_at')::timestamptz < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
                ELSE c.updated_at < NOW() - (${intakeBatchDays}::int * INTERVAL '1 day')
              END
            )
          ),
          '{}'::jsonb
        ) AS next_meta
      FROM candidates c
    )
    UPDATE tracked_keywords target
    SET metadata = cl.next_meta,
        updated_at = NOW()
    FROM cleaned cl
    WHERE target.id = cl.id
    RETURNING target.id;
  `;
}

export function deleteExpiredUnmappedTaxonomyBatch(sql, { lim }) {
  return sql`
    WITH doomed AS (
      SELECT pit.ctid
      FROM pinterest_interest_taxonomy pit
      WHERE pit.mapped = FALSE
        AND pit.expires_at <= NOW()
      LIMIT ${lim}
    )
    DELETE FROM pinterest_interest_taxonomy target
    USING doomed d
    WHERE target.ctid = d.ctid
      AND target.mapped = FALSE
    RETURNING target.slug;
  `;
}
