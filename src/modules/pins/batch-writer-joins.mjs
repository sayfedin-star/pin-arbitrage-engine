/**
 * src/modules/pins/batch-writer-joins.mjs
 *
 * Child FK join-table atomic upserts (`keyword_serp_positions` and `competitor_board_pins`)
 * invoked strictly AFTER `universal_master_pins` upsert inside `ingestPinsBatch`.
 * Extracted from src/modules/pins/batch-writer.mjs.
 */

import { jsonbParam } from '../../db/client.mjs';

/**
 * Upserts SERP positions (`keyword_serp_positions`) inside an active batch transaction.
 */
export async function upsertSerpPositionsBatch(tx, serpRows) {
  await tx`
    INSERT INTO keyword_serp_positions (
      keyword_id, pin_id, rank_position, is_displaced, displaced_date,
      last_known_rank, vacuum_opportunity_score, prev_rank_position, crawled_at, updated_at
    )
    SELECT DISTINCT ON (u.keyword_id, u.pin_id)
      u.keyword_id, u.pin_id,
      CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.rank_position END,
      COALESCE(u.is_displaced, FALSE),
      CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NOW() ELSE NULL END,
      COALESCE(u.last_known_rank, CASE WHEN COALESCE(u.is_displaced, FALSE) THEN COALESCE(k_ex.rank_position, k_ex.last_known_rank) ELSE NULL END),
      u.vacuum_opportunity_score, NULL,
      CASE
        WHEN COALESCE(u.is_cached_carryover, FALSE) = TRUE AND COALESCE(u.was_live_scraped, FALSE) = FALSE
         AND k_ex.pin_id IS NOT NULL AND k_ex.is_displaced IS NOT DISTINCT FROM COALESCE(u.is_displaced, FALSE)
         AND k_ex.rank_position IS NOT DISTINCT FROM (CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.rank_position END)
        THEN k_ex.crawled_at ELSE NOW()
      END, NOW()
    FROM jsonb_to_recordset(${jsonbParam(tx, serpRows)}) AS u(
      pin_id text, keyword_id int, rank_position int, is_displaced boolean, last_known_rank int, vacuum_opportunity_score double precision,
      was_live_scraped boolean, is_cached_carryover boolean
    )
    LEFT JOIN keyword_serp_positions k_ex ON k_ex.keyword_id = u.keyword_id AND k_ex.pin_id = u.pin_id
    WHERE u.keyword_id IS NOT NULL AND u.keyword_id > 0
      AND ((CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.rank_position END) >= 1
           OR COALESCE(u.last_known_rank, k_ex.rank_position, k_ex.last_known_rank) >= 1)
      AND EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id)
    ORDER BY u.keyword_id ASC, u.pin_id ASC
    ON CONFLICT (keyword_id, pin_id) DO UPDATE SET
      prev_rank_position = CASE WHEN EXCLUDED.is_displaced = FALSE AND keyword_serp_positions.rank_position IS NOT NULL THEN keyword_serp_positions.rank_position ELSE keyword_serp_positions.prev_rank_position END,
      rank_position = CASE WHEN EXCLUDED.is_displaced = TRUE THEN NULL ELSE EXCLUDED.rank_position END,
      is_displaced = EXCLUDED.is_displaced,
      displaced_date = CASE WHEN EXCLUDED.is_displaced = FALSE THEN NULL ELSE COALESCE(keyword_serp_positions.displaced_date, EXCLUDED.displaced_date, NOW()) END,
      last_known_rank = COALESCE(EXCLUDED.last_known_rank, keyword_serp_positions.last_known_rank),
      vacuum_opportunity_score = COALESCE(EXCLUDED.vacuum_opportunity_score, keyword_serp_positions.vacuum_opportunity_score),
      crawled_at = COALESCE(EXCLUDED.crawled_at, keyword_serp_positions.crawled_at),
      updated_at = NOW()
    WHERE EXCLUDED.crawled_at IS DISTINCT FROM keyword_serp_positions.crawled_at
      OR EXCLUDED.is_displaced IS DISTINCT FROM keyword_serp_positions.is_displaced
      OR (CASE WHEN EXCLUDED.is_displaced = TRUE THEN NULL ELSE EXCLUDED.rank_position END) IS DISTINCT FROM keyword_serp_positions.rank_position
      OR COALESCE(EXCLUDED.last_known_rank, keyword_serp_positions.last_known_rank) IS DISTINCT FROM keyword_serp_positions.last_known_rank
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
