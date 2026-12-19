/**
 * src/modules/newborn/harvester-db-upsert-sql.mjs
 *
 * Transactional UMP-first -> `workspace_newborn_pins` -> `newborn_run_candidates`
 * batch persistence SQL extracted from `harvester-db.mjs` (`< 150 LOC`, 0 SCCs).
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { ingestPinsBatch } from '../pins/repository.mjs';

/**
 * Executes the strict UMP-first atomic transaction:
 * 1. `ingestPinsBatch` (`universal_master_pins` + `pins_daily_metrics`)
 * 2. `workspace_newborn_pins` upsert in deterministic `(workspace_id, pin_id)` lock order
 * 3. `newborn_run_candidates` upsert when `runCandidatesRecords.length > 0`
 */
export async function persistStagedCandidatesTx(sql, { masterBatch, wnpRecords, runCandidatesRecords = [] }) {
  await runInTx(sql, async (tx) => {
    // 1. MANDATORY ORDERING INVARIANT: ALWAYS call ingestPinsBatch BEFORE workspace_newborn_pins!
    await ingestPinsBatch(tx, masterBatch, { pillar: 'newborn', inTransaction: true });

    // 2. Upsert lean 30-column workspace overlay in deterministic (workspace_id, pin_id) lock order
    await tx`
      INSERT INTO workspace_newborn_pins (
        workspace_id, pin_id, stage, qualified, folder_id, source_keyword_id,
        first_run_id, last_run_id, first_surface, discovered_surfaces, seed_query,
        snowball_parent_pin_id, snowball_hop, discovery_board_name, discovery_board_url,
        golden_score, is_golden_pin, is_rookie_outlier, outlier_ratio,
        consecutive_qualifying_days, last_qualified_date, crossover_blueprint,
        promoted_destinations, watchlist_added_at, promoted_at, last_polled_at,
        first_seen_at, last_seen_at, updated_at, metadata
      )
      SELECT
        u.workspace_id, u.pin_id, u.stage, u.qualified, u.folder_id, u.source_keyword_id,
        u.first_run_id, u.last_run_id, u.first_surface, COALESCE(u.discovered_surfaces, '[]'::jsonb), u.seed_query,
        u.snowball_parent_pin_id, u.snowball_hop, u.discovery_board_name, u.discovery_board_url,
        u.golden_score, u.is_golden_pin, u.is_rookie_outlier, u.outlier_ratio,
        u.consecutive_qualifying_days, NULLIF(u.last_qualified_date, '')::date,
        COALESCE(u.crossover_blueprint, '{}'::jsonb), COALESCE(u.promoted_destinations, '[]'::jsonb),
        NULLIF(u.watchlist_added_at, '')::timestamptz, NULLIF(u.promoted_at, '')::timestamptz,
        NULLIF(u.last_polled_at, '')::timestamptz, NOW(), NOW(), NOW(), COALESCE(u.metadata, '{}'::jsonb)
      FROM jsonb_to_recordset(${jsonbParam(tx, wnpRecords)}) AS u(
        workspace_id int, pin_id text, stage text, qualified boolean, folder_id int, source_keyword_id int,
        first_run_id bigint, last_run_id bigint, first_surface text, discovered_surfaces jsonb, seed_query text,
        snowball_parent_pin_id text, snowball_hop int, discovery_board_name text, discovery_board_url text,
        golden_score double precision, is_golden_pin boolean, is_rookie_outlier boolean, outlier_ratio double precision,
        consecutive_qualifying_days int, last_qualified_date text, crossover_blueprint jsonb,
        promoted_destinations jsonb, watchlist_added_at text, promoted_at text, last_polled_at text, metadata jsonb
      )
      ORDER BY u.workspace_id ASC, u.pin_id ASC
      ON CONFLICT (workspace_id, pin_id) DO UPDATE SET
        stage = CASE WHEN workspace_newborn_pins.stage IN ('promoted', 'discarded') THEN workspace_newborn_pins.stage ELSE EXCLUDED.stage END,
        qualified = EXCLUDED.qualified,
        folder_id = COALESCE(EXCLUDED.folder_id, workspace_newborn_pins.folder_id),
        source_keyword_id = COALESCE(EXCLUDED.source_keyword_id, workspace_newborn_pins.source_keyword_id),
        first_run_id = COALESCE(workspace_newborn_pins.first_run_id, EXCLUDED.first_run_id),
        last_run_id = COALESCE(EXCLUDED.last_run_id, workspace_newborn_pins.last_run_id),
        discovered_surfaces = COALESCE((
          SELECT jsonb_agg(DISTINCT elem) FROM (
            SELECT jsonb_array_elements(COALESCE(workspace_newborn_pins.discovered_surfaces, '[]'::jsonb)) AS elem
            UNION SELECT jsonb_array_elements(COALESCE(EXCLUDED.discovered_surfaces, '[]'::jsonb)) AS elem
          ) ms WHERE elem #>> '{}' <> 'pin_resource'
        ), '[]'::jsonb),
        seed_query = COALESCE(EXCLUDED.seed_query, workspace_newborn_pins.seed_query),
        snowball_parent_pin_id = COALESCE(workspace_newborn_pins.snowball_parent_pin_id, EXCLUDED.snowball_parent_pin_id),
        discovery_board_name = COALESCE(workspace_newborn_pins.discovery_board_name, EXCLUDED.discovery_board_name),
        discovery_board_url = COALESCE(workspace_newborn_pins.discovery_board_url, EXCLUDED.discovery_board_url),
        golden_score = EXCLUDED.golden_score,
        is_golden_pin = EXCLUDED.is_golden_pin,
        is_rookie_outlier = EXCLUDED.is_rookie_outlier,
        outlier_ratio = COALESCE(EXCLUDED.outlier_ratio, workspace_newborn_pins.outlier_ratio),
        crossover_blueprint = CASE WHEN EXCLUDED.crossover_blueprint <> '{}'::jsonb THEN EXCLUDED.crossover_blueprint ELSE workspace_newborn_pins.crossover_blueprint END,
        consecutive_qualifying_days = CASE WHEN EXCLUDED.qualified = TRUE THEN GREATEST(workspace_newborn_pins.consecutive_qualifying_days, EXCLUDED.consecutive_qualifying_days) ELSE 0 END,
        last_qualified_date = COALESCE(EXCLUDED.last_qualified_date, workspace_newborn_pins.last_qualified_date),
        watchlist_added_at = COALESCE(workspace_newborn_pins.watchlist_added_at, EXCLUDED.watchlist_added_at),
        last_polled_at = COALESCE(EXCLUDED.last_polled_at, workspace_newborn_pins.last_polled_at),
        metadata = jsonb_set(
          COALESCE(workspace_newborn_pins.metadata, '{}'::jsonb) || jsonb_strip_nulls(COALESCE(EXCLUDED.metadata, '{}'::jsonb)),
          '{root_age_verified}',
          to_jsonb(COALESCE((workspace_newborn_pins.metadata->>'root_age_verified')::boolean, false) OR COALESCE((EXCLUDED.metadata->>'root_age_verified')::boolean, false)),
          true
        ),
        last_seen_at = NOW(),
        updated_at = NOW();
    `;

    // 3. Upsert run-scoped junction table AFTER workspace_newborn_pins
    if (runCandidatesRecords.length > 0) {
      await tx`
        INSERT INTO newborn_run_candidates (
          workspace_id, run_id, pin_id, seed_query, matched_queries, surface, surfaces, qualified_in_run, created_at
        )
        SELECT
          r.workspace_id, r.run_id, r.pin_id, r.seed_query, COALESCE(r.matched_queries, '[]'::jsonb),
          r.surface, COALESCE(r.surfaces, jsonb_build_array(r.surface)), r.qualified_in_run, NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, runCandidatesRecords)}) AS r(
          workspace_id int, run_id bigint, pin_id text, seed_query text, matched_queries jsonb,
          surface text, surfaces jsonb, qualified_in_run boolean
        )
        ORDER BY r.workspace_id ASC, r.pin_id ASC
        ON CONFLICT (run_id, pin_id) DO UPDATE SET
          seed_query = COALESCE(EXCLUDED.seed_query, newborn_run_candidates.seed_query),
          matched_queries = COALESCE((
            SELECT jsonb_agg(DISTINCT elem) FROM (
              SELECT jsonb_array_elements(COALESCE(newborn_run_candidates.matched_queries, '[]'::jsonb)) AS elem
              UNION SELECT jsonb_array_elements(COALESCE(EXCLUDED.matched_queries, '[]'::jsonb)) AS elem
            ) mq
          ), '[]'::jsonb),
          surfaces = COALESCE((
            SELECT jsonb_agg(DISTINCT elem) FROM (
              SELECT jsonb_array_elements(COALESCE(newborn_run_candidates.surfaces, '[]'::jsonb)) AS elem
              UNION SELECT jsonb_array_elements(COALESCE(EXCLUDED.surfaces, '[]'::jsonb)) AS elem
            ) mrs WHERE elem #>> '{}' <> 'pin_resource'
          ), '[]'::jsonb),
          surface = CASE
            WHEN newborn_run_candidates.surface IS NOT NULL AND newborn_run_candidates.surface <> ''
              AND newborn_run_candidates.surface <> 'related_pin_snowball' AND newborn_run_candidates.surface <> 'pin_resource'
            THEN newborn_run_candidates.surface
            ELSE COALESCE(NULLIF(EXCLUDED.surface, ''), newborn_run_candidates.surface)
          END,
          qualified_in_run = (newborn_run_candidates.qualified_in_run OR EXCLUDED.qualified_in_run);
      `;
    }
  });
}
