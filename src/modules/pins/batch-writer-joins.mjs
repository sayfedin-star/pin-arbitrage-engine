/**
 * src/modules/pins/batch-writer-joins.mjs
 *
 * Child FK join-table atomic upserts (`keyword_serp_positions` workspace-scoped Dual-SERP,
 * `keyword_serp_daily_history`, `competitor_board_pins`, and Atomic Same-Day Guest Promotion)
 * (`Layer 3`, `< 420 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { clampPgVarchar, clampPgSmallInt, clampPgInt4, clampPgBigInt, toSafePgDate, isValidNumericPinId } from '../../domain/pg-payload-guards.mjs';
import { executeFourTableGuestPromotionSql } from './batch-writer-promotion-sql.mjs';

const toPosRank = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isInteger(Number(v)) && Number(v) >= 1 ? clampPgSmallInt(Number(v), { fallback: null, min: 1 }) : null);

/**
 * Upserts workspace-scoped SERP positions (`keyword_serp_positions (workspace_id, keyword_id, pin_id)`)
 * maintaining Dual-SERP constraints and monotonic `best_auth_rank`/`best_guest_rank`.
 */
export async function upsertSerpPositionsBatch(tx, serpRows) {
  const safeSerpRows = (Array.isArray(serpRows) ? serpRows : []).map((r) => ({
    ...r, rank_position: toPosRank(r?.rank_position), guest_rank_position: toPosRank(r?.guest_rank_position),
    last_known_rank: toPosRank(r?.last_known_rank), last_known_guest_rank: toPosRank(r?.last_known_guest_rank)
  }));
  const hasGuestClaims = safeSerpRows.some((r) => !r?.is_displaced && r.guest_rank_position !== null && r.guest_rank_position >= 1);
  await tx`SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED;`;
  await tx`
    WITH incoming AS (
      SELECT DISTINCT ON (u.workspace_id, u.keyword_id, u.pin_id)
        u.workspace_id, u.keyword_id, u.pin_id,
        CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.rank_position END AS eff_rank,
        CASE WHEN COALESCE(u.is_displaced, FALSE) THEN NULL ELSE u.guest_rank_position END AS eff_guest_rank,
        COALESCE(u.is_displaced, FALSE) AS raw_displaced,
        u.last_known_rank, u.last_known_guest_rank, u.vacuum_opportunity_score,
        COALESCE(u.was_live_scraped, FALSE) AS was_live_scraped,
        COALESCE(u.is_cached_carryover, FALSE) AS is_cached_carryover
      FROM jsonb_to_recordset(${jsonbParam(tx, safeSerpRows)}) AS u(
        workspace_id int, pin_id text, keyword_id int, rank_position int, guest_rank_position int,
        is_displaced boolean, last_known_rank int, last_known_guest_rank int,
        vacuum_opportunity_score double precision, was_live_scraped boolean, is_cached_carryover boolean
      )
      WHERE u.workspace_id IS NOT NULL AND u.workspace_id > 0 AND u.keyword_id IS NOT NULL AND u.keyword_id > 0
      ORDER BY u.workspace_id ASC, u.keyword_id ASC, u.pin_id ASC
    ),
    raw_prepared AS (
      SELECT
        inc.workspace_id, inc.keyword_id, inc.pin_id,
        CASE WHEN inc.eff_rank >= 1 THEN inc.eff_rank ELSE NULL END AS cand_auth_rank,
        CASE WHEN inc.eff_guest_rank >= 1 THEN inc.eff_guest_rank ELSE NULL END AS cand_guest_rank,
        COALESCE(
          CASE WHEN inc.eff_guest_rank >= 1 THEN inc.eff_guest_rank ELSE NULL END,
          CASE WHEN inc.raw_displaced THEN NULL ELSE k_ex.guest_rank_position END
        ) AS final_guest_slot,
        k_ex.pin_id AS existing_pin_id,
        k_ex.is_displaced AS existing_is_displaced,
        k_ex.rank_position AS existing_rank,
        k_ex.guest_rank_position AS existing_guest_rank,
        k_ex.crawled_at AS existing_crawled_at,
        COALESCE(inc.last_known_rank, inc.eff_rank, CASE WHEN inc.raw_displaced THEN COALESCE(k_ex.rank_position, k_ex.last_known_rank) ELSE NULL END) AS eff_last_known_rank,
        COALESCE(inc.last_known_guest_rank, inc.eff_guest_rank, CASE WHEN inc.raw_displaced THEN COALESCE(k_ex.guest_rank_position, k_ex.last_known_guest_rank) ELSE NULL END) AS eff_last_known_guest_rank,
        inc.vacuum_opportunity_score, inc.was_live_scraped, inc.is_cached_carryover,
        ROW_NUMBER() OVER (
          PARTITION BY inc.workspace_id, inc.keyword_id, CASE WHEN inc.eff_rank >= 1 THEN inc.eff_rank ELSE NULL END
          ORDER BY inc.pin_id ASC
        ) AS auth_rn,
        ROW_NUMBER() OVER (
          PARTITION BY inc.workspace_id, inc.keyword_id,
            COALESCE(CASE WHEN inc.eff_guest_rank >= 1 THEN inc.eff_guest_rank ELSE NULL END, CASE WHEN inc.raw_displaced THEN NULL ELSE k_ex.guest_rank_position END)
          ORDER BY (inc.eff_guest_rank IS NULL AND k_ex.guest_rank_position IS NOT NULL) DESC, inc.pin_id ASC
        ) AS guest_rn
      FROM incoming inc
      LEFT JOIN keyword_serp_positions k_ex ON k_ex.workspace_id = inc.workspace_id AND k_ex.keyword_id = inc.keyword_id AND k_ex.pin_id = inc.pin_id
      WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = inc.pin_id)
    ),
    prepared AS (
      SELECT
        rp.workspace_id, rp.keyword_id, rp.pin_id,
        CASE WHEN rp.cand_auth_rank IS NOT NULL AND rp.auth_rn = 1 THEN rp.cand_auth_rank ELSE NULL END AS eff_rank,
        CASE WHEN rp.cand_guest_rank IS NOT NULL AND rp.guest_rn = 1 THEN rp.cand_guest_rank ELSE NULL END AS eff_guest_rank,
        (
          (CASE WHEN rp.cand_auth_rank IS NOT NULL AND rp.auth_rn = 1 THEN rp.cand_auth_rank ELSE NULL END) IS NULL
          AND (CASE WHEN rp.cand_guest_rank IS NOT NULL AND rp.guest_rn = 1 THEN rp.cand_guest_rank ELSE NULL END) IS NULL
        ) AS ins_is_displaced,
        rp.eff_last_known_rank, rp.eff_last_known_guest_rank, rp.vacuum_opportunity_score,
        CASE
          WHEN rp.is_cached_carryover = TRUE AND rp.was_live_scraped = FALSE AND rp.existing_pin_id IS NOT NULL
           AND rp.existing_is_displaced IS NOT DISTINCT FROM (
             (CASE WHEN rp.cand_auth_rank IS NOT NULL AND rp.auth_rn = 1 THEN rp.cand_auth_rank ELSE NULL END) IS NULL
             AND COALESCE(CASE WHEN rp.cand_guest_rank IS NOT NULL AND rp.guest_rn = 1 THEN rp.cand_guest_rank ELSE NULL END, rp.existing_guest_rank) IS NULL
           )
           AND rp.existing_rank IS NOT DISTINCT FROM (CASE WHEN rp.cand_auth_rank IS NOT NULL AND rp.auth_rn = 1 THEN rp.cand_auth_rank ELSE NULL END)
           AND rp.existing_guest_rank IS NOT DISTINCT FROM COALESCE(CASE WHEN rp.cand_guest_rank IS NOT NULL AND rp.guest_rn = 1 THEN rp.cand_guest_rank ELSE NULL END, rp.existing_guest_rank)
          THEN rp.existing_crawled_at ELSE NOW()
        END AS eff_crawled_at
      FROM raw_prepared rp
      WHERE (CASE WHEN rp.cand_auth_rank IS NOT NULL AND rp.auth_rn = 1 THEN rp.cand_auth_rank ELSE NULL END) >= 1
         OR (CASE WHEN rp.cand_guest_rank IS NOT NULL AND rp.guest_rn = 1 THEN rp.cand_guest_rank ELSE NULL END) >= 1
         OR rp.eff_last_known_rank >= 1
         OR rp.eff_last_known_guest_rank >= 1
    ),
    claimed_auth AS MATERIALIZED (
      SELECT workspace_id, keyword_id, eff_rank AS slot_rank FROM prepared WHERE eff_rank IS NOT NULL
    ),
    claimed_guest AS MATERIALIZED (
      SELECT workspace_id, keyword_id, eff_guest_rank AS slot_rank FROM prepared WHERE eff_guest_rank IS NOT NULL
    ),
    displaced_ksgu_occupants AS (
      UPDATE keyword_serp_guest_unresolved ksgu_occ
      SET is_displaced = FALSE,
        last_known_guest_rank = COALESCE(ksgu_occ.guest_rank_position, ksgu_occ.last_known_guest_rank),
        guest_rank_position = NULL,
        guest_last_miss_date = COALESCE(GREATEST(ksgu_occ.guest_last_miss_date, (NOW() AT TIME ZONE 'UTC')::date), (NOW() AT TIME ZONE 'UTC')::date),
        displaced_date = NULL, updated_at = NOW()
      FROM (
        SELECT ksgu_occ.workspace_id, ksgu_occ.keyword_id, ksgu_occ.image_signature
        FROM keyword_serp_guest_unresolved ksgu_occ
        WHERE ${hasGuestClaims}::boolean
          AND (SELECT EXISTS (SELECT 1 FROM claimed_guest))
          AND ksgu_occ.guest_rank_position IS NOT NULL
          AND EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = ksgu_occ.workspace_id AND cg.keyword_id = ksgu_occ.keyword_id AND cg.slot_rank = ksgu_occ.guest_rank_position)
        ORDER BY ksgu_occ.workspace_id ASC, ksgu_occ.keyword_id ASC, ksgu_occ.image_signature ASC
        FOR UPDATE OF ksgu_occ
      ) locked_ksgu
      WHERE ksgu_occ.workspace_id = locked_ksgu.workspace_id AND ksgu_occ.keyword_id = locked_ksgu.keyword_id AND ksgu_occ.image_signature = locked_ksgu.image_signature
      RETURNING 1
    ),
    displaced_ksp_occupants AS (
      UPDATE keyword_serp_positions ksp_occ
      SET
        last_known_rank = CASE WHEN locked_ksp.auth_collided THEN COALESCE(ksp_occ.rank_position, ksp_occ.last_known_rank) ELSE ksp_occ.last_known_rank END,
        rank_position = CASE WHEN locked_ksp.auth_collided THEN NULL ELSE ksp_occ.rank_position END,
        auth_last_miss_date = CASE WHEN locked_ksp.auth_collided THEN COALESCE(GREATEST(ksp_occ.auth_last_miss_date, (NOW() AT TIME ZONE 'UTC')::date), (NOW() AT TIME ZONE 'UTC')::date) ELSE ksp_occ.auth_last_miss_date END,
        last_known_guest_rank = CASE WHEN locked_ksp.guest_collided THEN COALESCE(ksp_occ.guest_rank_position, ksp_occ.last_known_guest_rank) ELSE ksp_occ.last_known_guest_rank END,
        guest_rank_position = CASE WHEN locked_ksp.guest_collided THEN NULL ELSE ksp_occ.guest_rank_position END,
        guest_last_miss_date = CASE WHEN locked_ksp.guest_collided THEN COALESCE(GREATEST(ksp_occ.guest_last_miss_date, (NOW() AT TIME ZONE 'UTC')::date), (NOW() AT TIME ZONE 'UTC')::date) ELSE ksp_occ.guest_last_miss_date END,
        is_displaced = FALSE,
        displaced_date = NULL,
        updated_at = NOW()
      FROM (
        SELECT
          ksp_occ.workspace_id, ksp_occ.keyword_id, ksp_occ.pin_id,
          (ksp_occ.rank_position IS NOT NULL AND EXISTS (SELECT 1 FROM claimed_auth ca WHERE ca.workspace_id = ksp_occ.workspace_id AND ca.keyword_id = ksp_occ.keyword_id AND ca.slot_rank = ksp_occ.rank_position)) AS auth_collided,
          (${hasGuestClaims}::boolean AND ksp_occ.guest_rank_position IS NOT NULL AND EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = ksp_occ.workspace_id AND cg.keyword_id = ksp_occ.keyword_id AND cg.slot_rank = ksp_occ.guest_rank_position)) AS guest_collided
        FROM keyword_serp_positions ksp_occ
        WHERE (SELECT COUNT(*) FROM displaced_ksgu_occupants) >= 0
          AND NOT EXISTS (SELECT 1 FROM prepared p_in WHERE p_in.workspace_id = ksp_occ.workspace_id AND p_in.keyword_id = ksp_occ.keyword_id AND p_in.pin_id = ksp_occ.pin_id)
          AND (
            (ksp_occ.rank_position IS NOT NULL AND EXISTS (SELECT 1 FROM claimed_auth ca WHERE ca.workspace_id = ksp_occ.workspace_id AND ca.keyword_id = ksp_occ.keyword_id AND ca.slot_rank = ksp_occ.rank_position))
            OR (${hasGuestClaims}::boolean AND ksp_occ.guest_rank_position IS NOT NULL AND EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = ksp_occ.workspace_id AND cg.keyword_id = ksp_occ.keyword_id AND cg.slot_rank = ksp_occ.guest_rank_position))
          )
        ORDER BY ksp_occ.workspace_id ASC, ksp_occ.keyword_id ASC, ksp_occ.pin_id ASC
        FOR UPDATE OF ksp_occ
      ) locked_ksp
      WHERE ksp_occ.workspace_id = locked_ksp.workspace_id AND ksp_occ.keyword_id = locked_ksp.keyword_id AND ksp_occ.pin_id = locked_ksp.pin_id
      RETURNING 1
    )
    INSERT INTO keyword_serp_positions (
      workspace_id, keyword_id, pin_id, rank_position, guest_rank_position,
      best_auth_rank, best_auth_rank_at, best_guest_rank, best_guest_rank_at,
      is_displaced, displaced_date, last_known_rank, last_known_guest_rank,
      vacuum_opportunity_score, prev_rank_position, prev_guest_rank_position,
      auth_last_seen_at, guest_last_seen_at, crawled_at, updated_at
    )
    SELECT
      p.workspace_id, p.keyword_id, p.pin_id, p.eff_rank, p.eff_guest_rank,
      LEAST(p.eff_rank, p.eff_last_known_rank),
      CASE WHEN LEAST(p.eff_rank, p.eff_last_known_rank) IS NOT NULL THEN p.eff_crawled_at ELSE NULL END,
      LEAST(p.eff_guest_rank, p.eff_last_known_guest_rank),
      CASE WHEN LEAST(p.eff_guest_rank, p.eff_last_known_guest_rank) IS NOT NULL THEN p.eff_crawled_at ELSE NULL END,
      p.ins_is_displaced, CASE WHEN p.ins_is_displaced THEN NOW() ELSE NULL END,
      p.eff_last_known_rank, p.eff_last_known_guest_rank, p.vacuum_opportunity_score, NULL, NULL,
      CASE WHEN p.eff_rank IS NOT NULL THEN p.eff_crawled_at ELSE NULL END,
      CASE WHEN p.eff_guest_rank IS NOT NULL THEN p.eff_crawled_at ELSE NULL END,
      p.eff_crawled_at, NOW()
    FROM prepared p
    WHERE (SELECT COUNT(*) FROM displaced_ksp_occupants) >= 0
      AND (p.eff_rank >= 1 OR p.eff_guest_rank >= 1 OR p.eff_last_known_rank >= 1 OR p.eff_last_known_guest_rank >= 1)
    ORDER BY p.workspace_id ASC, p.keyword_id ASC, p.pin_id ASC
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
      prev_rank_position = CASE
        WHEN EXCLUDED.rank_position IS NOT NULL AND keyword_serp_positions.rank_position IS NOT NULL
          AND (keyword_serp_positions.auth_last_seen_at IS NULL OR (keyword_serp_positions.auth_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date)
        THEN keyword_serp_positions.rank_position ELSE keyword_serp_positions.prev_rank_position
      END,
      prev_guest_rank_position = CASE
        WHEN EXCLUDED.guest_rank_position IS NOT NULL AND keyword_serp_positions.guest_rank_position IS NOT NULL
          AND (keyword_serp_positions.guest_last_seen_at IS NULL OR (keyword_serp_positions.guest_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date)
        THEN keyword_serp_positions.guest_rank_position ELSE keyword_serp_positions.prev_guest_rank_position
      END,
      rank_position = EXCLUDED.rank_position,
      guest_rank_position = CASE
        WHEN EXCLUDED.guest_rank_position IS NOT NULL THEN EXCLUDED.guest_rank_position
        WHEN keyword_serp_positions.guest_rank_position IS NOT NULL
          AND EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = keyword_serp_positions.workspace_id AND cg.keyword_id = keyword_serp_positions.keyword_id AND cg.slot_rank = keyword_serp_positions.guest_rank_position)
        THEN NULL
        ELSE keyword_serp_positions.guest_rank_position
      END,
      is_displaced = (
        EXCLUDED.rank_position IS NULL
        AND EXCLUDED.guest_rank_position IS NULL
        AND (keyword_serp_positions.guest_rank_position IS NULL OR EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = keyword_serp_positions.workspace_id AND cg.keyword_id = keyword_serp_positions.keyword_id AND cg.slot_rank = keyword_serp_positions.guest_rank_position))
      ),
      displaced_date = CASE
        WHEN EXCLUDED.rank_position IS NOT NULL
          OR EXCLUDED.guest_rank_position IS NOT NULL
          OR (keyword_serp_positions.guest_rank_position IS NOT NULL AND NOT EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = keyword_serp_positions.workspace_id AND cg.keyword_id = keyword_serp_positions.keyword_id AND cg.slot_rank = keyword_serp_positions.guest_rank_position))
        THEN NULL
        ELSE COALESCE(keyword_serp_positions.displaced_date, EXCLUDED.displaced_date, NOW())
      END,
      last_known_rank = COALESCE(EXCLUDED.last_known_rank, EXCLUDED.rank_position, keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank),
      last_known_guest_rank = CASE
        WHEN EXCLUDED.guest_rank_position IS NULL AND keyword_serp_positions.guest_rank_position IS NOT NULL
          AND EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = keyword_serp_positions.workspace_id AND cg.keyword_id = keyword_serp_positions.keyword_id AND cg.slot_rank = keyword_serp_positions.guest_rank_position)
        THEN keyword_serp_positions.guest_rank_position
        ELSE COALESCE(EXCLUDED.last_known_guest_rank, EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position, keyword_serp_positions.last_known_guest_rank)
      END,
      best_auth_rank = LEAST(keyword_serp_positions.best_auth_rank, EXCLUDED.best_auth_rank),
      best_auth_rank_at = CASE
        WHEN EXCLUDED.best_auth_rank IS NOT NULL AND (keyword_serp_positions.best_auth_rank IS NULL OR EXCLUDED.best_auth_rank < keyword_serp_positions.best_auth_rank)
        THEN COALESCE(EXCLUDED.best_auth_rank_at, NOW()) ELSE keyword_serp_positions.best_auth_rank_at
      END,
      best_guest_rank = LEAST(keyword_serp_positions.best_guest_rank, EXCLUDED.best_guest_rank),
      best_guest_rank_at = CASE
        WHEN EXCLUDED.best_guest_rank IS NOT NULL AND (keyword_serp_positions.best_guest_rank IS NULL OR EXCLUDED.best_guest_rank < keyword_serp_positions.best_guest_rank)
        THEN COALESCE(EXCLUDED.best_guest_rank_at, NOW()) ELSE keyword_serp_positions.best_guest_rank_at
      END,
      vacuum_opportunity_score = COALESCE(EXCLUDED.vacuum_opportunity_score, keyword_serp_positions.vacuum_opportunity_score),
      missed_auth_days = CASE WHEN EXCLUDED.rank_position IS NOT NULL THEN 0::smallint ELSE keyword_serp_positions.missed_auth_days END,
      auth_last_miss_date = CASE WHEN EXCLUDED.rank_position IS NOT NULL THEN NULL ELSE keyword_serp_positions.auth_last_miss_date END,
      missed_guest_days = CASE WHEN EXCLUDED.guest_rank_position IS NOT NULL THEN 0::smallint ELSE keyword_serp_positions.missed_guest_days END,
      guest_last_miss_date = CASE WHEN EXCLUDED.guest_rank_position IS NOT NULL THEN NULL ELSE keyword_serp_positions.guest_last_miss_date END,
      auth_last_seen_at = CASE WHEN EXCLUDED.rank_position IS NOT NULL THEN COALESCE(EXCLUDED.crawled_at, NOW()) ELSE keyword_serp_positions.auth_last_seen_at END,
      guest_last_seen_at = CASE WHEN EXCLUDED.guest_rank_position IS NOT NULL THEN COALESCE(EXCLUDED.crawled_at, NOW()) ELSE keyword_serp_positions.guest_last_seen_at END,
      crawled_at = COALESCE(EXCLUDED.crawled_at, keyword_serp_positions.crawled_at),
      updated_at = NOW()
    WHERE (
        EXCLUDED.rank_position IS NULL
        AND EXCLUDED.guest_rank_position IS NULL
        AND (keyword_serp_positions.guest_rank_position IS NULL OR EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = keyword_serp_positions.workspace_id AND cg.keyword_id = keyword_serp_positions.keyword_id AND cg.slot_rank = keyword_serp_positions.guest_rank_position))
      ) IS DISTINCT FROM keyword_serp_positions.is_displaced
      OR EXCLUDED.rank_position IS DISTINCT FROM keyword_serp_positions.rank_position
      OR (CASE
        WHEN EXCLUDED.guest_rank_position IS NOT NULL THEN EXCLUDED.guest_rank_position
        WHEN keyword_serp_positions.guest_rank_position IS NOT NULL
          AND EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = keyword_serp_positions.workspace_id AND cg.keyword_id = keyword_serp_positions.keyword_id AND cg.slot_rank = keyword_serp_positions.guest_rank_position)
        THEN NULL
        ELSE keyword_serp_positions.guest_rank_position
      END) IS DISTINCT FROM keyword_serp_positions.guest_rank_position
      OR (CASE
        WHEN EXCLUDED.rank_position IS NOT NULL
          OR EXCLUDED.guest_rank_position IS NOT NULL
          OR (keyword_serp_positions.guest_rank_position IS NOT NULL AND NOT EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = keyword_serp_positions.workspace_id AND cg.keyword_id = keyword_serp_positions.keyword_id AND cg.slot_rank = keyword_serp_positions.guest_rank_position))
        THEN NULL
        ELSE COALESCE(keyword_serp_positions.displaced_date, EXCLUDED.displaced_date, NOW())
      END) IS DISTINCT FROM keyword_serp_positions.displaced_date
      OR COALESCE(EXCLUDED.last_known_rank, EXCLUDED.rank_position, keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank) IS DISTINCT FROM keyword_serp_positions.last_known_rank
      OR (CASE
        WHEN EXCLUDED.guest_rank_position IS NULL AND keyword_serp_positions.guest_rank_position IS NOT NULL
          AND EXISTS (SELECT 1 FROM claimed_guest cg WHERE cg.workspace_id = keyword_serp_positions.workspace_id AND cg.keyword_id = keyword_serp_positions.keyword_id AND cg.slot_rank = keyword_serp_positions.guest_rank_position)
        THEN keyword_serp_positions.guest_rank_position
        ELSE COALESCE(EXCLUDED.last_known_guest_rank, EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position, keyword_serp_positions.last_known_guest_rank)
      END) IS DISTINCT FROM keyword_serp_positions.last_known_guest_rank
      OR COALESCE(EXCLUDED.vacuum_opportunity_score, keyword_serp_positions.vacuum_opportunity_score) IS DISTINCT FROM keyword_serp_positions.vacuum_opportunity_score
      OR (CASE WHEN EXCLUDED.rank_position IS NOT NULL AND keyword_serp_positions.rank_position IS NOT NULL AND (keyword_serp_positions.auth_last_seen_at IS NULL OR (keyword_serp_positions.auth_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date) THEN keyword_serp_positions.rank_position ELSE keyword_serp_positions.prev_rank_position END) IS DISTINCT FROM keyword_serp_positions.prev_rank_position
      OR (CASE WHEN EXCLUDED.guest_rank_position IS NOT NULL AND keyword_serp_positions.guest_rank_position IS NOT NULL AND (keyword_serp_positions.guest_last_seen_at IS NULL OR (keyword_serp_positions.guest_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date) THEN keyword_serp_positions.guest_rank_position ELSE keyword_serp_positions.prev_guest_rank_position END) IS DISTINCT FROM keyword_serp_positions.prev_guest_rank_position
      OR (EXCLUDED.rank_position IS NOT NULL AND (keyword_serp_positions.auth_last_seen_at IS NULL OR keyword_serp_positions.missed_auth_days <> 0 OR keyword_serp_positions.auth_last_miss_date IS NOT NULL))
      OR (EXCLUDED.guest_rank_position IS NOT NULL AND (keyword_serp_positions.guest_last_seen_at IS NULL OR keyword_serp_positions.missed_guest_days <> 0 OR keyword_serp_positions.guest_last_miss_date IS NOT NULL))
      OR (EXCLUDED.best_auth_rank IS NOT NULL AND (keyword_serp_positions.best_auth_rank IS NULL OR EXCLUDED.best_auth_rank < keyword_serp_positions.best_auth_rank))
      OR (EXCLUDED.best_guest_rank IS NOT NULL AND (keyword_serp_positions.best_guest_rank IS NULL OR EXCLUDED.best_guest_rank < keyword_serp_positions.best_guest_rank))
      OR (EXCLUDED.crawled_at IS DISTINCT FROM keyword_serp_positions.crawled_at AND (keyword_serp_positions.crawled_at IS NULL OR keyword_serp_positions.crawled_at <= NOW() - INTERVAL '15 minutes'));
  `;
}

/** Upserts competitor board pin memberships (`competitor_board_pins`) inside an active batch transaction. */
export async function upsertCompetitorBoardPinsBatch(tx, competitorRows) {
  const safeRows = (Array.isArray(competitorRows) ? competitorRows : []).map((r) => ({
    ...r, pin_id: String(r?.pin_id || '').trim(),
    competitor_id: Number.isInteger(Number(r?.competitor_id)) && Number(r.competitor_id) > 0 ? clampPgInt4(Number(r.competitor_id), { fallback: null, min: 1 }) : null,
    board_id: clampPgVarchar(r?.board_id, 64, { trim: true }),
    ...(r?.board_slug != null ? { board_slug: clampPgVarchar(r.board_slug, 256, { trim: true }) } : {}),
    ...(r?.dominant_color != null ? { dominant_color: clampPgVarchar(r.dominant_color, 32, { trim: true }) } : {})
  })).filter((r) => isValidNumericPinId(r.pin_id) && r.competitor_id !== null);
  if (safeRows.length === 0) return;
  await tx`
    INSERT INTO competitor_board_pins (competitor_id, board_id, pin_id, discovered_at)
    SELECT DISTINCT ON (cp.username, COALESCE(u.board_id, ''), u.pin_id)
      cp.id, LEFT(COALESCE(u.board_id, ''), 64), u.pin_id, NOW()
    FROM jsonb_to_recordset(${jsonbParam(tx, safeRows)}) AS u(pin_id text, competitor_id int, board_id text)
    JOIN competitor_profiles cp ON cp.id = u.competitor_id
    WHERE u.competitor_id IS NOT NULL AND u.competitor_id > 0 AND EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id)
    ORDER BY cp.username ASC, COALESCE(u.board_id, '') ASC, u.pin_id ASC
    ON CONFLICT (competitor_id, board_id, pin_id) DO NOTHING;
  `;
}

/** K7 Unified 4-Table Atomic Signature Promotion CTE (unresolved -> positions, daily_history, popular_pins, promoted_pins). */
export async function promoteUnresolvedGuestPinsBatch(tx, pins = [], options = {}) {
  if (typeof tx !== 'function' || !Array.isArray(pins) || pins.length === 0) return [];
  const sigByPair = new Map();
  for (const p of pins) {
    const pid = String(p?.pin_id || '').trim();
    const sig = String(p?.image_signature || '').trim().toLowerCase();
    if (!isValidNumericPinId(pid) || !IMAGE_SIG_RE.test(sig)) continue;
    const key = `${sig}:${pid}`;
    if (!sigByPair.has(key)) {
      sigByPair.set(key, {
        image_signature: sig, pin_id: pid,
        clean_domain: clampPgVarchar(p?.clean_domain || p?.domain, 256, { trim: true }).toLowerCase() || null,
        creator_username: clampPgVarchar(String(p?.creator_username || p?.pinner_username || '').replace(/^@+/, ''), 128, { trim: true }).toLowerCase() || null,
        destination_url: String(p?.destination_url || '').trim() || null,
        save_count: clampPgBigInt(p?.save_count, { fallback: -1, min: 0 }), is_hydrated: Boolean(p?.is_hydrated)
      });
    }
  }
  const deduped = Array.from(sigByPair.values()).sort(
    (a, b) => a.image_signature.localeCompare(b.image_signature) || a.pin_id.localeCompare(b.pin_id)
  );
  if (deduped.length === 0) return [];

  if (!options?.constraintsAlreadyDeferred) {
    await tx`SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED;`;
  }

  const imageSigs = Array.from(new Set(deduped.map((d) => d.image_signature))).sort();
  const sigEntityKeys = imageSigs.map((s) => `sig:${s}`);
  const pinIds = Array.from(new Set(deduped.map((d) => d.pin_id))).sort();
  const lockedRows = await tx`
    WITH locked AS (
      SELECT workspace_id, keyword_id, image_signature
      FROM keyword_serp_guest_unresolved
      WHERE image_signature = ANY(${imageSigs}::text[])
      ORDER BY workspace_id ASC, keyword_id ASC, image_signature ASC
      FOR UPDATE SKIP LOCKED
    )
    SELECT workspace_id, keyword_id, image_signature, TRUE AS has_work FROM locked
    UNION ALL
    SELECT NULL::int, NULL::int, NULL::text, (
      EXISTS (SELECT 1 FROM keyword_serp_daily_history h WHERE h.entity_key LIKE 'sig:%' AND h.entity_key = ANY(${sigEntityKeys}::text[]))
      OR EXISTS (SELECT 1 FROM keyword_serp_daily_history h WHERE h.image_signature IS NULL AND h.pin_id = ANY(${pinIds}::text[]))
      OR EXISTS (SELECT 1 FROM keyword_popular_pins_history kpph WHERE kpph.image_signature = ANY(${imageSigs}::text[]) AND (kpph.resolved_pin_id IS NULL OR NOT EXISTS (SELECT 1 FROM universal_master_pins ul WHERE ul.pin_id = kpph.resolved_pin_id AND ul.pin_status = 'live')))
      OR (EXISTS (SELECT 1 FROM workspace_settings ws_prom WHERE ws_prom.capture_promoted_ads = TRUE)
          AND EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp JOIN workspace_settings ws_prom ON ws_prom.workspace_id = kspp.workspace_id AND ws_prom.capture_promoted_ads = TRUE WHERE kspp.pin_id IS NULL AND kspp.image_signature = ANY(${imageSigs}::text[])))
    ) AS has_work
    WHERE NOT EXISTS (SELECT 1 FROM locked);
  `;

  const rowsArr = Array.isArray(lockedRows) ? lockedRows : [];
  const lockedKeys = rowsArr
    .map((r) => ({ workspace_id: Number(r.workspace_id), keyword_id: Number(r.keyword_id), image_signature: String(r.image_signature || '').trim().toLowerCase() }))
    .filter((r) => Number.isInteger(r.workspace_id) && r.workspace_id > 0 && Number.isInteger(r.keyword_id) && r.keyword_id > 0 && IMAGE_SIG_RE.test(r.image_signature));
  if (lockedKeys.length === 0 && rowsArr.length > 0 && rowsArr.every((r) => r?.has_work === false)) return [];

  return await executeFourTableGuestPromotionSql(tx, { lockedKeys, deduped, imageSigs });
}

/**
 * Upserts Dual-SERP daily snapshots into `keyword_serp_daily_history`
 * using bare numeric `pin_id` (or `'sig:' || image_signature` for unresolved Guest).
 */
export async function upsertSerpDailyHistoryBatch(tx, rows = []) {
  if (typeof tx !== 'function' || !Array.isArray(rows) || rows.length === 0) return 0;
  const byKey = new Map();
  for (const r of rows) {
    const wid = Number(r?.workspace_id);
    const kid = Number(r?.keyword_id);
    if (!Number.isInteger(wid) || wid <= 0 || !Number.isInteger(kid) || kid <= 0) continue;
    const rawPin = String(r?.pin_id || '').trim();
    const pinId = isValidNumericPinId(rawPin) ? rawPin : null;
    const rawSig = String(r?.image_signature || '').trim().toLowerCase();
    const sig = IMAGE_SIG_RE.test(rawSig) ? rawSig : null;
    const entityKey = pinId || (sig ? `sig:${sig}` : null);
    if (!entityKey) continue;
    const recDate = toSafePgDate(r?.recorded_date);
    const aRank = toPosRank(r?.auth_rank);
    const gRank = toPosRank(r?.guest_rank);
    if (aRank === null && gRank === null) continue;
    const mapKey = `${wid}:${kid}:${recDate || ''}:${entityKey}`;
    const prev = byKey.get(mapKey);
    if (!prev) {
      byKey.set(mapKey, { workspace_id: wid, keyword_id: kid, recorded_date: recDate, entity_key: entityKey, pin_id: pinId, image_signature: sig, auth_rank: aRank, guest_rank: gRank });
    } else {
      if (aRank !== null) prev.auth_rank = prev.auth_rank === null ? aRank : Math.min(prev.auth_rank, aRank);
      if (gRank !== null) prev.guest_rank = prev.guest_rank === null ? gRank : Math.min(prev.guest_rank, gRank);
      prev.pin_id = prev.pin_id || pinId;
      prev.image_signature = prev.image_signature || sig;
    }
  }
  const deduped = Array.from(byKey.values()).sort(
    (a, b) => (a.workspace_id - b.workspace_id) || (a.keyword_id - b.keyword_id) || String(a.recorded_date || '').localeCompare(String(b.recorded_date || '')) || a.entity_key.localeCompare(b.entity_key)
  );
  if (deduped.length === 0) return 0;
  await tx`
    INSERT INTO keyword_serp_daily_history (
      workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank, guest_rank, recorded_at
    )
    SELECT u.workspace_id, u.keyword_id,
      COALESCE(NULLIF(BTRIM(u.recorded_date), '')::date, (NOW() AT TIME ZONE 'UTC')::date),
      u.entity_key, u.pin_id, u.image_signature, u.auth_rank, u.guest_rank, NOW()
    FROM jsonb_to_recordset(${jsonbParam(tx, deduped)}) AS u(
      workspace_id int, keyword_id int, recorded_date text, entity_key text, pin_id text, image_signature text, auth_rank int, guest_rank int
    )
    ORDER BY u.workspace_id ASC, u.keyword_id ASC, u.recorded_date ASC NULLS LAST, u.entity_key ASC
    ON CONFLICT (workspace_id, keyword_id, recorded_date, entity_key) DO UPDATE SET
      pin_id = COALESCE(keyword_serp_daily_history.pin_id, EXCLUDED.pin_id),
      image_signature = COALESCE(keyword_serp_daily_history.image_signature, EXCLUDED.image_signature),
      auth_rank = LEAST(keyword_serp_daily_history.auth_rank, EXCLUDED.auth_rank),
      guest_rank = LEAST(keyword_serp_daily_history.guest_rank, EXCLUDED.guest_rank),
      recorded_at = NOW()
    WHERE COALESCE(keyword_serp_daily_history.pin_id, EXCLUDED.pin_id) IS DISTINCT FROM keyword_serp_daily_history.pin_id
       OR COALESCE(keyword_serp_daily_history.image_signature, EXCLUDED.image_signature) IS DISTINCT FROM keyword_serp_daily_history.image_signature
       OR LEAST(keyword_serp_daily_history.auth_rank, EXCLUDED.auth_rank) IS DISTINCT FROM keyword_serp_daily_history.auth_rank
       OR LEAST(keyword_serp_daily_history.guest_rank, EXCLUDED.guest_rank) IS DISTINCT FROM keyword_serp_daily_history.guest_rank;
  `;
  return deduped.length;
}
