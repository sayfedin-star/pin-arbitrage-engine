/**
 * src/modules/pins/batch-writer-promotion-sql.mjs
 *
 * Extracted K7 4-table atomic image-signature promotion CTE builder (`< 200 LOC`, 0 SCCs):
 * - `keyword_serp_guest_unresolved` -> `keyword_serp_positions`
 * - `keyword_serp_daily_history` (promotes every `'sig:' || sig` row of `incoming_sigs`, incl. rows stranded
 *   after the 14d unresolved retention inside the 95d history window, + backfills missing `image_signature`)
 * - `keyword_popular_pins_history` (backfills `resolved_pin_id` via deterministic `best_ump`)
 * - `keyword_serp_promoted_pins` (backfills `pin_id` via deterministic `best_ump`)
 */

import { jsonbParam } from '../../db/client.mjs';

export function executeFourTableGuestPromotionSql(tx, { lockedKeys, deduped, imageSigs }) {
  return tx`
    WITH locked_unresolved AS (
      SELECT lk.workspace_id, lk.keyword_id, lk.image_signature
      FROM jsonb_to_recordset(${jsonbParam(tx, lockedKeys)}) AS lk(workspace_id int, keyword_id int, image_signature text)
      ORDER BY lk.workspace_id ASC, lk.keyword_id ASC, lk.image_signature ASC
    ),
    incoming_sigs AS (
      SELECT DISTINCT ON (s.image_signature, s.pin_id)
        s.image_signature, s.pin_id,
        LOWER(COALESCE(s.clean_domain, '')) AS clean_domain,
        LOWER(COALESCE(s.creator_username, '')) AS creator_username,
        COALESCE(s.destination_url, '') AS destination_url,
        COALESCE(s.save_count, -1) AS save_count,
        COALESCE(s.is_hydrated, FALSE) AS is_hydrated
      FROM jsonb_to_recordset(${jsonbParam(tx, deduped)}) AS s(
        image_signature text, pin_id text, clean_domain text, creator_username text, destination_url text, save_count bigint, is_hydrated boolean
      )
      WHERE s.image_signature ~ '^[0-9a-f]{32}$'
        AND EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = s.pin_id)
      ORDER BY s.image_signature ASC, s.pin_id ASC
    ),
    best_ump AS (
      SELECT DISTINCT ON (ump.image_signature)
        ump.image_signature, ump.pin_id
      FROM universal_master_pins ump
      WHERE ump.pin_status = 'live'
        AND ump.image_signature IS NOT NULL
        AND ump.image_signature = ANY(${imageSigs}::text[])
      ORDER BY ump.image_signature ASC, COALESCE(ump.save_count, -1) DESC, ump.is_hydrated DESC, ump.pin_id ASC
    ),
    matched_unresolved AS (
      SELECT DISTINCT ON (u.workspace_id, u.keyword_id, u.image_signature)
        u.workspace_id, u.keyword_id, u.image_signature, inc.pin_id,
        u.guest_rank_position, u.prev_guest_rank_position, u.last_known_guest_rank,
        u.guest_seen_count, u.missed_guest_days, u.guest_last_miss_date,
        u.is_displaced, u.displaced_date, u.first_seen_at, u.last_seen_at
      FROM keyword_serp_guest_unresolved u
      JOIN locked_unresolved lu ON lu.workspace_id = u.workspace_id AND lu.keyword_id = u.keyword_id AND lu.image_signature = u.image_signature
      JOIN incoming_sigs inc ON inc.image_signature = u.image_signature
      LEFT JOIN keyword_serp_positions ksp_cur ON ksp_cur.workspace_id = u.workspace_id AND ksp_cur.keyword_id = u.keyword_id AND ksp_cur.pin_id = inc.pin_id
      WHERE NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = u.workspace_id AND kip.keyword_id = u.keyword_id AND kip.pin_id = inc.pin_id)
      ORDER BY u.workspace_id ASC, u.keyword_id ASC, u.image_signature ASC,
        (ksp_cur.pin_id IS NOT NULL) DESC,
        (inc.clean_domain <> '' AND inc.clean_domain = LOWER(COALESCE(u.clean_domain, '')) AND inc.creator_username <> '' AND inc.creator_username = LOWER(COALESCE(u.creator_username, ''))) DESC,
        (inc.destination_url <> '' AND inc.destination_url = COALESCE(u.destination_url, '')) DESC,
        inc.save_count DESC, inc.is_hydrated DESC, inc.pin_id ASC
    ),
    deduped_promotions AS (
      SELECT DISTINCT ON (workspace_id, keyword_id, pin_id)
        workspace_id, keyword_id, pin_id, image_signature,
        guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
        guest_seen_count, missed_guest_days, guest_last_miss_date,
        is_displaced, displaced_date, first_seen_at, last_seen_at
      FROM matched_unresolved
      ORDER BY workspace_id ASC, keyword_id ASC, pin_id ASC, guest_rank_position ASC NULLS LAST, last_known_guest_rank ASC NULLS LAST
    ),
    ranked_promotions AS (
      SELECT
        dp.*,
        COALESCE(ksp_ex.guest_rank_position, CASE WHEN dp.is_displaced THEN NULL ELSE dp.guest_rank_position END) AS cand_target_guest_rank,
        ROW_NUMBER() OVER (
          PARTITION BY dp.workspace_id, dp.keyword_id,
            COALESCE(ksp_ex.guest_rank_position, CASE WHEN dp.is_displaced THEN NULL ELSE dp.guest_rank_position END)
          ORDER BY (ksp_ex.guest_rank_position IS NOT NULL) DESC, dp.pin_id ASC
        ) AS slot_rn
      FROM deduped_promotions dp
      LEFT JOIN keyword_serp_positions ksp_ex
        ON ksp_ex.workspace_id = dp.workspace_id
       AND ksp_ex.keyword_id = dp.keyword_id
       AND ksp_ex.pin_id = dp.pin_id
      WHERE dp.guest_rank_position >= 1 OR dp.last_known_guest_rank >= 1
    ),
    effective_promotions AS (
      SELECT
        rp.workspace_id, rp.keyword_id, rp.pin_id, rp.image_signature,
        rp.guest_rank_position, rp.prev_guest_rank_position, rp.last_known_guest_rank,
        rp.guest_seen_count, rp.missed_guest_days, rp.guest_last_miss_date,
        rp.is_displaced, rp.displaced_date, rp.first_seen_at, rp.last_seen_at,
        CASE WHEN rp.cand_target_guest_rank IS NOT NULL AND rp.slot_rn = 1 THEN rp.cand_target_guest_rank ELSE NULL END AS target_guest_rank
      FROM ranked_promotions rp
    ),
    displaced_slot_occupants AS (
      UPDATE keyword_serp_positions ksp_occ
      SET
        is_displaced = FALSE,
        last_known_guest_rank = COALESCE(ksp_occ.guest_rank_position, ksp_occ.last_known_guest_rank),
        guest_rank_position = NULL,
        guest_last_miss_date = COALESCE(GREATEST(ksp_occ.guest_last_miss_date, (NOW() AT TIME ZONE 'UTC')::date), (NOW() AT TIME ZONE 'UTC')::date),
        displaced_date = NULL,
        updated_at = NOW()
      FROM (
        SELECT ksp_occ.workspace_id, ksp_occ.keyword_id, ksp_occ.pin_id
        FROM keyword_serp_positions ksp_occ
        JOIN effective_promotions ep
          ON ep.target_guest_rank IS NOT NULL
         AND ksp_occ.workspace_id = ep.workspace_id
         AND ksp_occ.keyword_id = ep.keyword_id
         AND ksp_occ.guest_rank_position = ep.target_guest_rank
         AND ksp_occ.pin_id <> ep.pin_id
        WHERE NOT EXISTS (
          SELECT 1 FROM effective_promotions ep2
          WHERE ep2.workspace_id = ksp_occ.workspace_id
            AND ep2.keyword_id = ksp_occ.keyword_id
            AND ep2.pin_id = ksp_occ.pin_id
        )
        ORDER BY ksp_occ.workspace_id ASC, ksp_occ.keyword_id ASC, ksp_occ.pin_id ASC
        FOR UPDATE OF ksp_occ
      ) locked_occ
      WHERE ksp_occ.workspace_id = locked_occ.workspace_id
        AND ksp_occ.keyword_id = locked_occ.keyword_id
        AND ksp_occ.pin_id = locked_occ.pin_id
    ),
    upserted AS (
      INSERT INTO keyword_serp_positions (
        workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
        best_guest_rank, best_guest_rank_at, guest_seen_count, guest_first_seen_at, guest_last_seen_at,
        missed_guest_days, guest_last_miss_date,
        is_displaced, displaced_date, first_seen_at, crawled_at, updated_at
      )
      SELECT
        ep.workspace_id, ep.keyword_id, ep.pin_id, NULL,
        ep.target_guest_rank,
        ep.prev_guest_rank_position, COALESCE(ep.last_known_guest_rank, ep.guest_rank_position),
        LEAST(ep.guest_rank_position, ep.last_known_guest_rank),
        CASE WHEN LEAST(ep.guest_rank_position, ep.last_known_guest_rank) IS NOT NULL THEN ep.last_seen_at ELSE NULL END,
        GREATEST(1, COALESCE(ep.guest_seen_count, 1)), ep.first_seen_at, ep.last_seen_at,
        CASE WHEN ep.target_guest_rank IS NOT NULL THEN 0::smallint ELSE GREATEST(0, COALESCE(ep.missed_guest_days, 0))::smallint END,
        CASE
          WHEN ep.target_guest_rank IS NOT NULL THEN NULL::date
          WHEN ep.is_displaced = FALSE THEN COALESCE(ep.guest_last_miss_date, (NOW() AT TIME ZONE 'UTC')::date)
          ELSE ep.guest_last_miss_date
        END,
        (ep.target_guest_rank IS NULL AND ep.is_displaced = TRUE),
        CASE WHEN ep.target_guest_rank IS NULL AND ep.is_displaced = TRUE THEN COALESCE(ep.displaced_date, NOW()) ELSE NULL END,
        ep.first_seen_at, ep.last_seen_at, NOW()
      FROM effective_promotions ep
      ORDER BY ep.workspace_id ASC, ep.keyword_id ASC, ep.pin_id ASC
      ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
        guest_rank_position = COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position),
        prev_guest_rank_position = COALESCE(keyword_serp_positions.prev_guest_rank_position, EXCLUDED.prev_guest_rank_position),
        last_known_guest_rank = COALESCE(keyword_serp_positions.last_known_guest_rank, EXCLUDED.last_known_guest_rank),
        best_guest_rank = LEAST(keyword_serp_positions.best_guest_rank, EXCLUDED.best_guest_rank),
        best_guest_rank_at = CASE
          WHEN EXCLUDED.best_guest_rank IS NOT NULL AND (keyword_serp_positions.best_guest_rank IS NULL OR EXCLUDED.best_guest_rank < keyword_serp_positions.best_guest_rank)
          THEN COALESCE(EXCLUDED.best_guest_rank_at, NOW()) ELSE keyword_serp_positions.best_guest_rank_at
        END,
        guest_seen_count = CASE
          WHEN keyword_serp_positions.guest_last_seen_at IS NULL THEN GREATEST(keyword_serp_positions.guest_seen_count, EXCLUDED.guest_seen_count)
          WHEN (keyword_serp_positions.guest_last_seen_at AT TIME ZONE 'UTC')::date = (EXCLUDED.guest_last_seen_at AT TIME ZONE 'UTC')::date
            THEN GREATEST(keyword_serp_positions.guest_seen_count, EXCLUDED.guest_seen_count)
          ELSE keyword_serp_positions.guest_seen_count + EXCLUDED.guest_seen_count
        END,
        guest_first_seen_at = LEAST(COALESCE(keyword_serp_positions.guest_first_seen_at, EXCLUDED.guest_first_seen_at), EXCLUDED.guest_first_seen_at),
        guest_last_seen_at = GREATEST(COALESCE(keyword_serp_positions.guest_last_seen_at, EXCLUDED.guest_last_seen_at), EXCLUDED.guest_last_seen_at),
        missed_guest_days = CASE
          WHEN COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NOT NULL THEN 0::smallint
          ELSE GREATEST(keyword_serp_positions.missed_guest_days, EXCLUDED.missed_guest_days)
        END,
        guest_last_miss_date = CASE
          WHEN COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NOT NULL THEN NULL::date
          ELSE COALESCE(GREATEST(keyword_serp_positions.guest_last_miss_date, EXCLUDED.guest_last_miss_date), keyword_serp_positions.guest_last_miss_date, EXCLUDED.guest_last_miss_date)
        END,
        is_displaced = NOT (
          keyword_serp_positions.rank_position IS NOT NULL
          OR COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NOT NULL
          OR (keyword_serp_positions.is_displaced = FALSE AND (keyword_serp_positions.auth_last_miss_date IS NOT NULL OR keyword_serp_positions.guest_last_miss_date IS NOT NULL))
          OR (EXCLUDED.is_displaced = FALSE AND EXCLUDED.guest_last_miss_date IS NOT NULL)
        ),
        displaced_date = CASE
          WHEN keyword_serp_positions.rank_position IS NOT NULL
            OR COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NOT NULL
            OR (keyword_serp_positions.is_displaced = FALSE AND (keyword_serp_positions.auth_last_miss_date IS NOT NULL OR keyword_serp_positions.guest_last_miss_date IS NOT NULL))
            OR (EXCLUDED.is_displaced = FALSE AND EXCLUDED.guest_last_miss_date IS NOT NULL)
          THEN NULL
          ELSE COALESCE(keyword_serp_positions.displaced_date, EXCLUDED.displaced_date, NOW())
        END,
        first_seen_at = LEAST(keyword_serp_positions.first_seen_at, EXCLUDED.first_seen_at),
        updated_at = NOW()
      WHERE COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS DISTINCT FROM keyword_serp_positions.guest_rank_position
         OR COALESCE(keyword_serp_positions.prev_guest_rank_position, EXCLUDED.prev_guest_rank_position) IS DISTINCT FROM keyword_serp_positions.prev_guest_rank_position
         OR COALESCE(keyword_serp_positions.last_known_guest_rank, EXCLUDED.last_known_guest_rank) IS DISTINCT FROM keyword_serp_positions.last_known_guest_rank
         OR LEAST(keyword_serp_positions.best_guest_rank, EXCLUDED.best_guest_rank) IS DISTINCT FROM keyword_serp_positions.best_guest_rank
         OR (CASE
              WHEN keyword_serp_positions.guest_last_seen_at IS NULL THEN GREATEST(keyword_serp_positions.guest_seen_count, EXCLUDED.guest_seen_count)
              WHEN (keyword_serp_positions.guest_last_seen_at AT TIME ZONE 'UTC')::date = (EXCLUDED.guest_last_seen_at AT TIME ZONE 'UTC')::date
                THEN GREATEST(keyword_serp_positions.guest_seen_count, EXCLUDED.guest_seen_count)
              ELSE keyword_serp_positions.guest_seen_count + EXCLUDED.guest_seen_count
            END) IS DISTINCT FROM keyword_serp_positions.guest_seen_count
         OR LEAST(COALESCE(keyword_serp_positions.guest_first_seen_at, EXCLUDED.guest_first_seen_at), EXCLUDED.guest_first_seen_at) IS DISTINCT FROM keyword_serp_positions.guest_first_seen_at
         OR GREATEST(COALESCE(keyword_serp_positions.guest_last_seen_at, EXCLUDED.guest_last_seen_at), EXCLUDED.guest_last_seen_at) IS DISTINCT FROM keyword_serp_positions.guest_last_seen_at
         OR (CASE WHEN COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NOT NULL THEN 0::smallint ELSE GREATEST(keyword_serp_positions.missed_guest_days, EXCLUDED.missed_guest_days) END) IS DISTINCT FROM keyword_serp_positions.missed_guest_days
         OR (CASE WHEN COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NOT NULL THEN NULL::date ELSE COALESCE(GREATEST(keyword_serp_positions.guest_last_miss_date, EXCLUDED.guest_last_miss_date), keyword_serp_positions.guest_last_miss_date, EXCLUDED.guest_last_miss_date) END) IS DISTINCT FROM keyword_serp_positions.guest_last_miss_date
         OR (NOT (
              keyword_serp_positions.rank_position IS NOT NULL
              OR COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NOT NULL
              OR (keyword_serp_positions.is_displaced = FALSE AND (keyword_serp_positions.auth_last_miss_date IS NOT NULL OR keyword_serp_positions.guest_last_miss_date IS NOT NULL))
              OR (EXCLUDED.is_displaced = FALSE AND EXCLUDED.guest_last_miss_date IS NOT NULL)
            )) IS DISTINCT FROM keyword_serp_positions.is_displaced
         OR LEAST(keyword_serp_positions.first_seen_at, EXCLUDED.first_seen_at) IS DISTINCT FROM keyword_serp_positions.first_seen_at
      RETURNING workspace_id, keyword_id, pin_id
    ),
    stranded_sig_history AS (
      SELECT DISTINCT ON (h.workspace_id, h.keyword_id, inc.image_signature)
        h.workspace_id, h.keyword_id, inc.image_signature, inc.pin_id
      FROM keyword_serp_daily_history h
      JOIN incoming_sigs inc ON h.entity_key LIKE 'sig:%' AND h.entity_key = ('sig:' || inc.image_signature)
      LEFT JOIN keyword_serp_positions ksp_cur ON ksp_cur.workspace_id = h.workspace_id AND ksp_cur.keyword_id = h.keyword_id AND ksp_cur.pin_id = inc.pin_id
      WHERE NOT EXISTS (
          SELECT 1 FROM keyword_serp_guest_unresolved u_live
          WHERE u_live.workspace_id = h.workspace_id AND u_live.keyword_id = h.keyword_id AND u_live.image_signature = inc.image_signature
        )
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = h.workspace_id AND kip.keyword_id = h.keyword_id AND kip.pin_id = inc.pin_id)
      ORDER BY h.workspace_id ASC, h.keyword_id ASC, inc.image_signature ASC,
        (ksp_cur.pin_id IS NOT NULL) DESC, inc.save_count DESC, inc.is_hydrated DESC, inc.pin_id ASC
    ),
    sig_history_targets AS (
      SELECT mu.workspace_id, mu.keyword_id, mu.image_signature, mu.pin_id FROM matched_unresolved mu
      UNION ALL
      SELECT ssh.workspace_id, ssh.keyword_id, ssh.image_signature, ssh.pin_id FROM stranded_sig_history ssh
    ),
    deleted_sig_history AS (
      DELETE FROM keyword_serp_daily_history ksdh
      USING (
        SELECT h.workspace_id, h.keyword_id, h.recorded_date, h.entity_key, sht.pin_id, sht.image_signature
        FROM keyword_serp_daily_history h
        JOIN sig_history_targets sht
          ON h.workspace_id = sht.workspace_id
         AND h.keyword_id = sht.keyword_id
         AND h.entity_key LIKE 'sig:%'
         AND h.entity_key = ('sig:' || sht.image_signature)
        ORDER BY h.workspace_id ASC, h.keyword_id ASC, h.recorded_date ASC, h.entity_key ASC
        FOR UPDATE OF h SKIP LOCKED
      ) locked_sig
      WHERE ksdh.workspace_id = locked_sig.workspace_id
        AND ksdh.keyword_id = locked_sig.keyword_id
        AND ksdh.recorded_date = locked_sig.recorded_date
        AND ksdh.entity_key = locked_sig.entity_key
      RETURNING ksdh.workspace_id, ksdh.keyword_id, ksdh.recorded_date, locked_sig.pin_id,
        COALESCE(ksdh.image_signature, locked_sig.image_signature) AS image_signature, ksdh.auth_rank, ksdh.guest_rank, ksdh.recorded_at
    ),
    synthetic_promo_history AS (
      SELECT dp.workspace_id, dp.keyword_id,
        COALESCE((dp.last_seen_at AT TIME ZONE 'UTC')::date, (NOW() AT TIME ZONE 'UTC')::date) AS recorded_date,
        dp.pin_id, dp.image_signature, NULL::smallint AS auth_rank,
        COALESCE(CASE WHEN dp.is_displaced THEN NULL ELSE dp.guest_rank_position END, dp.last_known_guest_rank)::smallint AS guest_rank,
        COALESCE(dp.last_seen_at, NOW()) AS recorded_at
      FROM deduped_promotions dp
      WHERE COALESCE(CASE WHEN dp.is_displaced THEN NULL ELSE dp.guest_rank_position END, dp.last_known_guest_rank) >= 1
        AND COALESCE((dp.last_seen_at AT TIME ZONE 'UTC')::date, (NOW() AT TIME ZONE 'UTC')::date)
          BETWEEN ((NOW() AT TIME ZONE 'UTC')::date - 95) AND (NOW() AT TIME ZONE 'UTC')::date
        AND NOT EXISTS (
          SELECT 1 FROM deleted_sig_history dsh
          WHERE dsh.workspace_id = dp.workspace_id AND dsh.keyword_id = dp.keyword_id AND dsh.pin_id = dp.pin_id
            AND dsh.recorded_date = COALESCE((dp.last_seen_at AT TIME ZONE 'UTC')::date, (NOW() AT TIME ZONE 'UTC')::date)
        )
    ),
    promoted_history_rows AS (
      SELECT workspace_id, keyword_id, recorded_date, pin_id,
        MAX(image_signature) AS image_signature, MIN(auth_rank)::smallint AS auth_rank,
        MIN(guest_rank)::smallint AS guest_rank, MAX(recorded_at) AS recorded_at
      FROM (
        SELECT workspace_id, keyword_id, recorded_date, pin_id, image_signature, auth_rank, guest_rank, recorded_at FROM deleted_sig_history
        UNION ALL
        SELECT workspace_id, keyword_id, recorded_date, pin_id, image_signature, auth_rank, guest_rank, recorded_at FROM synthetic_promo_history
      ) raw_hist
      GROUP BY workspace_id, keyword_id, recorded_date, pin_id
    ),
    upserted_history AS (
      INSERT INTO keyword_serp_daily_history (
        workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank, guest_rank, recorded_at
      )
      SELECT ph.workspace_id, ph.keyword_id, ph.recorded_date, ph.pin_id, ph.pin_id,
        ph.image_signature, ph.auth_rank, ph.guest_rank, ph.recorded_at
      FROM promoted_history_rows ph
      ORDER BY ph.workspace_id ASC, ph.keyword_id ASC, ph.recorded_date ASC, ph.pin_id ASC
      ON CONFLICT (workspace_id, keyword_id, recorded_date, entity_key) DO UPDATE SET
        pin_id = COALESCE(keyword_serp_daily_history.pin_id, EXCLUDED.pin_id),
        image_signature = COALESCE(keyword_serp_daily_history.image_signature, EXCLUDED.image_signature),
        guest_rank = LEAST(keyword_serp_daily_history.guest_rank, EXCLUDED.guest_rank),
        auth_rank = LEAST(keyword_serp_daily_history.auth_rank, EXCLUDED.auth_rank),
        recorded_at = GREATEST(keyword_serp_daily_history.recorded_at, EXCLUDED.recorded_at)
      WHERE COALESCE(keyword_serp_daily_history.pin_id, EXCLUDED.pin_id) IS DISTINCT FROM keyword_serp_daily_history.pin_id
         OR COALESCE(keyword_serp_daily_history.image_signature, EXCLUDED.image_signature) IS DISTINCT FROM keyword_serp_daily_history.image_signature
         OR LEAST(keyword_serp_daily_history.guest_rank, EXCLUDED.guest_rank) IS DISTINCT FROM keyword_serp_daily_history.guest_rank
         OR LEAST(keyword_serp_daily_history.auth_rank, EXCLUDED.auth_rank) IS DISTINCT FROM keyword_serp_daily_history.auth_rank
    ),
    backfill_daily_history_sig AS (
      UPDATE keyword_serp_daily_history ksdh
      SET image_signature = targets.image_signature
      FROM (
        SELECT h.workspace_id, h.keyword_id, h.recorded_date, h.entity_key, inc.image_signature
        FROM keyword_serp_daily_history h
        JOIN (
          SELECT DISTINCT ON (pin_id) pin_id, image_signature
          FROM incoming_sigs
          ORDER BY pin_id ASC, image_signature ASC
        ) inc ON h.pin_id = inc.pin_id
        WHERE h.image_signature IS NULL
          AND h.pin_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM promoted_history_rows ph
            WHERE ph.workspace_id = h.workspace_id
              AND ph.keyword_id = h.keyword_id
              AND ph.recorded_date = h.recorded_date
              AND ph.pin_id = h.pin_id
          )
        ORDER BY h.workspace_id ASC, h.keyword_id ASC, h.recorded_date ASC, h.entity_key ASC
        FOR UPDATE OF h SKIP LOCKED
      ) targets
      WHERE ksdh.workspace_id = targets.workspace_id
        AND ksdh.keyword_id = targets.keyword_id
        AND ksdh.recorded_date = targets.recorded_date
        AND ksdh.entity_key = targets.entity_key
        AND ksdh.image_signature IS NULL
        AND ksdh.image_signature IS DISTINCT FROM targets.image_signature
    ),
    backfill_popular_pins AS (
      UPDATE keyword_popular_pins_history kpph
      SET resolved_pin_id = targets.pin_id
      FROM (
        SELECT p.keyword_id, p.country, p.recorded_date, p.slot_rank, b.pin_id
        FROM keyword_popular_pins_history p
        JOIN best_ump b ON p.image_signature = b.image_signature
        WHERE (
          p.resolved_pin_id IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM universal_master_pins ump_live
            WHERE ump_live.pin_id = p.resolved_pin_id
              AND ump_live.pin_status = 'live'
          )
        )
          AND p.resolved_pin_id IS DISTINCT FROM b.pin_id
        ORDER BY p.keyword_id ASC, p.country ASC, p.recorded_date ASC, p.slot_rank ASC
        FOR UPDATE OF p SKIP LOCKED
      ) targets
      WHERE kpph.keyword_id = targets.keyword_id
        AND kpph.country = targets.country
        AND kpph.recorded_date = targets.recorded_date
        AND kpph.slot_rank = targets.slot_rank
        AND (
          kpph.resolved_pin_id IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM universal_master_pins ump_live
            WHERE ump_live.pin_id = kpph.resolved_pin_id
              AND ump_live.pin_status = 'live'
          )
        )
        AND kpph.resolved_pin_id IS DISTINCT FROM targets.pin_id
    ),
    backfill_promoted_pins AS (
      UPDATE keyword_serp_promoted_pins kspp
      SET pin_id = targets.pin_id, updated_at = NOW()
      FROM (
        SELECT p.workspace_id, p.keyword_id, p.ad_identity_key, b.pin_id
        FROM keyword_serp_promoted_pins p
        JOIN workspace_settings ws_prom
          ON ws_prom.workspace_id = p.workspace_id
         AND ws_prom.capture_promoted_ads = TRUE
        JOIN best_ump b ON p.image_signature = b.image_signature
        WHERE (SELECT EXISTS (SELECT 1 FROM workspace_settings ws_any WHERE ws_any.capture_promoted_ads = TRUE))
          AND p.pin_id IS NULL
          AND p.image_signature IS NOT NULL
          AND p.pin_id IS DISTINCT FROM b.pin_id
        ORDER BY p.workspace_id ASC, p.keyword_id ASC, p.ad_identity_key ASC
        FOR UPDATE OF p SKIP LOCKED
      ) targets
      WHERE kspp.workspace_id = targets.workspace_id
        AND kspp.keyword_id = targets.keyword_id
        AND kspp.ad_identity_key = targets.ad_identity_key
        AND kspp.pin_id IS NULL
        AND kspp.pin_id IS DISTINCT FROM targets.pin_id
    )
    DELETE FROM keyword_serp_guest_unresolved u
    USING matched_unresolved mu
    WHERE u.workspace_id = mu.workspace_id AND u.keyword_id = mu.keyword_id AND u.image_signature = mu.image_signature
    RETURNING u.workspace_id, u.keyword_id, u.image_signature;
  `;
}
