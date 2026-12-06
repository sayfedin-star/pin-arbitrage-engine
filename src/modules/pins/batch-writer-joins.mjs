/**
 * src/modules/pins/batch-writer-joins.mjs
 *
 * Child FK join-table atomic upserts (`keyword_serp_positions` workspace-scoped Dual-SERP
 * and `competitor_board_pins`) invoked strictly AFTER `universal_master_pins` upsert inside `ingestPinsBatch`.
 * Extracted from src/modules/pins/batch-writer.mjs.
 */

import { jsonbParam } from '../../db/client.mjs';

/**
 * Upserts workspace-scoped SERP positions (`keyword_serp_positions (workspace_id, keyword_id, pin_id)`)
 * inside an active batch transaction while preserving Dual-SERP constraints.
 */
export async function upsertSerpPositionsBatch(tx, serpRows) {
  await tx`
    WITH incoming AS (
      SELECT DISTINCT ON (u.workspace_id, u.keyword_id, u.pin_id)
        u.workspace_id,
        u.keyword_id,
        u.pin_id,
        CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.rank_position END AS eff_rank,
        CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.guest_rank_position END AS eff_guest_rank,
        COALESCE(u.is_displaced, FALSE) AS raw_displaced,
        u.last_known_rank,
        u.last_known_guest_rank,
        u.vacuum_opportunity_score,
        COALESCE(u.was_live_scraped, FALSE) AS was_live_scraped,
        COALESCE(u.is_cached_carryover, FALSE) AS is_cached_carryover
      FROM jsonb_to_recordset(${jsonbParam(tx, serpRows)}) AS u(
        workspace_id int,
        pin_id text,
        keyword_id int,
        rank_position int,
        guest_rank_position int,
        is_displaced boolean,
        last_known_rank int,
        last_known_guest_rank int,
        vacuum_opportunity_score double precision,
        was_live_scraped boolean,
        is_cached_carryover boolean
      )
      WHERE u.workspace_id IS NOT NULL AND u.workspace_id > 0
        AND u.keyword_id IS NOT NULL AND u.keyword_id > 0
      ORDER BY u.workspace_id ASC, u.keyword_id ASC, u.pin_id ASC
    ),
    prepared AS (
      SELECT
        inc.workspace_id,
        inc.keyword_id,
        inc.pin_id,
        inc.eff_rank,
        inc.eff_guest_rank,
        (inc.eff_rank IS NULL AND inc.eff_guest_rank IS NULL) AS ins_is_displaced,
        COALESCE(
          inc.last_known_rank,
          inc.eff_rank,
          CASE WHEN inc.raw_displaced THEN COALESCE(k_ex.rank_position, k_ex.last_known_rank) ELSE NULL END
        ) AS eff_last_known_rank,
        COALESCE(
          inc.last_known_guest_rank,
          inc.eff_guest_rank,
          CASE WHEN inc.raw_displaced THEN COALESCE(k_ex.guest_rank_position, k_ex.last_known_guest_rank) ELSE NULL END
        ) AS eff_last_known_guest_rank,
        inc.vacuum_opportunity_score,
        CASE
          WHEN inc.is_cached_carryover = TRUE AND inc.was_live_scraped = FALSE
           AND k_ex.pin_id IS NOT NULL
           AND k_ex.is_displaced IS NOT DISTINCT FROM (inc.eff_rank IS NULL AND COALESCE(inc.eff_guest_rank, k_ex.guest_rank_position) IS NULL)
           AND k_ex.rank_position IS NOT DISTINCT FROM inc.eff_rank
           AND k_ex.guest_rank_position IS NOT DISTINCT FROM COALESCE(inc.eff_guest_rank, k_ex.guest_rank_position)
          THEN k_ex.crawled_at ELSE NOW()
        END AS eff_crawled_at
      FROM incoming inc
      LEFT JOIN keyword_serp_positions k_ex
        ON k_ex.workspace_id = inc.workspace_id
       AND k_ex.keyword_id = inc.keyword_id
       AND k_ex.pin_id = inc.pin_id
      WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = inc.pin_id)
    )
    INSERT INTO keyword_serp_positions (
      workspace_id, keyword_id, pin_id,
      rank_position, guest_rank_position,
      is_displaced, displaced_date,
      last_known_rank, last_known_guest_rank,
      vacuum_opportunity_score, prev_rank_position, prev_guest_rank_position,
      crawled_at, updated_at
    )
    SELECT
      p.workspace_id, p.keyword_id, p.pin_id,
      p.eff_rank, p.eff_guest_rank,
      p.ins_is_displaced,
      CASE WHEN p.ins_is_displaced THEN NOW() ELSE NULL END,
      p.eff_last_known_rank, p.eff_last_known_guest_rank,
      p.vacuum_opportunity_score, NULL, NULL,
      p.eff_crawled_at, NOW()
    FROM prepared p
    WHERE p.eff_rank >= 1
       OR p.eff_guest_rank >= 1
       OR p.eff_last_known_rank >= 1
       OR p.eff_last_known_guest_rank >= 1
    ORDER BY p.workspace_id ASC, p.keyword_id ASC, p.pin_id ASC
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
      prev_rank_position = CASE WHEN EXCLUDED.rank_position IS NOT NULL AND keyword_serp_positions.rank_position IS NOT NULL THEN keyword_serp_positions.rank_position ELSE keyword_serp_positions.prev_rank_position END,
      prev_guest_rank_position = CASE WHEN EXCLUDED.guest_rank_position IS NOT NULL AND keyword_serp_positions.guest_rank_position IS NOT NULL THEN keyword_serp_positions.guest_rank_position ELSE keyword_serp_positions.prev_guest_rank_position END,
      rank_position = EXCLUDED.rank_position,
      guest_rank_position = COALESCE(EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position),
      is_displaced = (EXCLUDED.rank_position IS NULL AND COALESCE(EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position) IS NULL),
      displaced_date = CASE
        WHEN EXCLUDED.rank_position IS NOT NULL OR COALESCE(EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position) IS NOT NULL THEN NULL
        ELSE COALESCE(keyword_serp_positions.displaced_date, EXCLUDED.displaced_date, NOW())
      END,
      last_known_rank = COALESCE(EXCLUDED.last_known_rank, EXCLUDED.rank_position, keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank),
      last_known_guest_rank = COALESCE(EXCLUDED.last_known_guest_rank, EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position, keyword_serp_positions.last_known_guest_rank),
      vacuum_opportunity_score = COALESCE(EXCLUDED.vacuum_opportunity_score, keyword_serp_positions.vacuum_opportunity_score),
      crawled_at = COALESCE(EXCLUDED.crawled_at, keyword_serp_positions.crawled_at),
      updated_at = NOW()
    WHERE EXCLUDED.crawled_at IS DISTINCT FROM keyword_serp_positions.crawled_at
      OR (EXCLUDED.rank_position IS NULL AND COALESCE(EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position) IS NULL) IS DISTINCT FROM keyword_serp_positions.is_displaced
      OR EXCLUDED.rank_position IS DISTINCT FROM keyword_serp_positions.rank_position
      OR COALESCE(EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position) IS DISTINCT FROM keyword_serp_positions.guest_rank_position
      OR COALESCE(EXCLUDED.last_known_rank, EXCLUDED.rank_position, keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank) IS DISTINCT FROM keyword_serp_positions.last_known_rank
      OR COALESCE(EXCLUDED.last_known_guest_rank, EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position, keyword_serp_positions.last_known_guest_rank) IS DISTINCT FROM keyword_serp_positions.last_known_guest_rank
      OR COALESCE(EXCLUDED.vacuum_opportunity_score, keyword_serp_positions.vacuum_opportunity_score) IS DISTINCT FROM keyword_serp_positions.vacuum_opportunity_score;
  `;
}

/**
 * Upserts competitor board pin memberships (`competitor_board_pins`) inside an active batch transaction.
 */
export async function upsertCompetitorBoardPinsBatch(tx, competitorRows) {
  await tx`
    INSERT INTO competitor_board_pins (competitor_id, board_id, pin_id, position, discovered_at)
    SELECT DISTINCT ON (u.competitor_id, COALESCE(u.board_id, ''), u.pin_id)
      u.competitor_id, COALESCE(u.board_id, ''), u.pin_id, u.rank_position, NOW()
    FROM jsonb_to_recordset(${jsonbParam(tx, competitorRows)}) AS u(
      pin_id text, competitor_id int, board_id text, rank_position int
    )
    WHERE u.competitor_id IS NOT NULL AND u.competitor_id > 0
      AND EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id)
    ORDER BY u.competitor_id ASC, COALESCE(u.board_id, '') ASC, u.pin_id ASC
    ON CONFLICT (competitor_id, board_id, pin_id) DO UPDATE SET
      position = COALESCE(EXCLUDED.position, competitor_board_pins.position);
  `;
}
