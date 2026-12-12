/**
 * src/modules/pins/batch-writer-joins.mjs
 *
 * Child FK join-table atomic upserts (`keyword_serp_positions` workspace-scoped Dual-SERP
 * and `competitor_board_pins`) invoked strictly AFTER `universal_master_pins` upsert inside `ingestPinsBatch`.
 * Extracted from src/modules/pins/repository.mjs.
 */

import { jsonbParam } from '../../db/client.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';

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
      auth_last_seen_at, guest_last_seen_at,
      crawled_at, updated_at
    )
    SELECT
      p.workspace_id, p.keyword_id, p.pin_id,
      p.eff_rank, p.eff_guest_rank,
      p.ins_is_displaced,
      CASE WHEN p.ins_is_displaced THEN NOW() ELSE NULL END,
      p.eff_last_known_rank, p.eff_last_known_guest_rank,
      p.vacuum_opportunity_score, NULL, NULL,
      CASE WHEN p.eff_rank IS NOT NULL THEN p.eff_crawled_at ELSE NULL END,
      CASE WHEN p.eff_guest_rank IS NOT NULL THEN p.eff_crawled_at ELSE NULL END,
      p.eff_crawled_at, NOW()
    FROM prepared p
    WHERE p.eff_rank >= 1
       OR p.eff_guest_rank >= 1
       OR p.eff_last_known_rank >= 1
       OR p.eff_last_known_guest_rank >= 1
    ORDER BY p.workspace_id ASC, p.keyword_id ASC, p.pin_id ASC
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
      prev_rank_position = CASE
        WHEN EXCLUDED.rank_position IS NOT NULL
          AND keyword_serp_positions.rank_position IS NOT NULL
          AND (
            keyword_serp_positions.auth_last_seen_at IS NULL
            OR (keyword_serp_positions.auth_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          )
        THEN keyword_serp_positions.rank_position
        ELSE keyword_serp_positions.prev_rank_position
      END,
      prev_guest_rank_position = CASE
        WHEN EXCLUDED.guest_rank_position IS NOT NULL
          AND keyword_serp_positions.guest_rank_position IS NOT NULL
          AND (
            keyword_serp_positions.guest_last_seen_at IS NULL
            OR (keyword_serp_positions.guest_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          )
        THEN keyword_serp_positions.guest_rank_position
        ELSE keyword_serp_positions.prev_guest_rank_position
      END,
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
      auth_last_seen_at = CASE
        WHEN EXCLUDED.rank_position IS NOT NULL THEN COALESCE(EXCLUDED.crawled_at, NOW())
        ELSE keyword_serp_positions.auth_last_seen_at
      END,
      guest_last_seen_at = CASE
        WHEN EXCLUDED.guest_rank_position IS NOT NULL THEN COALESCE(EXCLUDED.crawled_at, NOW())
        ELSE keyword_serp_positions.guest_last_seen_at
      END,
      crawled_at = COALESCE(EXCLUDED.crawled_at, keyword_serp_positions.crawled_at),
      updated_at = NOW()
    WHERE (EXCLUDED.rank_position IS NULL AND COALESCE(EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position) IS NULL) IS DISTINCT FROM keyword_serp_positions.is_displaced
      OR EXCLUDED.rank_position IS DISTINCT FROM keyword_serp_positions.rank_position
      OR COALESCE(EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position) IS DISTINCT FROM keyword_serp_positions.guest_rank_position
      OR (CASE
        WHEN EXCLUDED.rank_position IS NOT NULL OR COALESCE(EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position) IS NOT NULL THEN NULL
        ELSE COALESCE(keyword_serp_positions.displaced_date, EXCLUDED.displaced_date, NOW())
      END) IS DISTINCT FROM keyword_serp_positions.displaced_date
      OR COALESCE(EXCLUDED.last_known_rank, EXCLUDED.rank_position, keyword_serp_positions.rank_position, keyword_serp_positions.last_known_rank) IS DISTINCT FROM keyword_serp_positions.last_known_rank
      OR COALESCE(EXCLUDED.last_known_guest_rank, EXCLUDED.guest_rank_position, keyword_serp_positions.guest_rank_position, keyword_serp_positions.last_known_guest_rank) IS DISTINCT FROM keyword_serp_positions.last_known_guest_rank
      OR COALESCE(EXCLUDED.vacuum_opportunity_score, keyword_serp_positions.vacuum_opportunity_score) IS DISTINCT FROM keyword_serp_positions.vacuum_opportunity_score
      OR (CASE
        WHEN EXCLUDED.rank_position IS NOT NULL
          AND keyword_serp_positions.rank_position IS NOT NULL
          AND (
            keyword_serp_positions.auth_last_seen_at IS NULL
            OR (keyword_serp_positions.auth_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          )
        THEN keyword_serp_positions.rank_position
        ELSE keyword_serp_positions.prev_rank_position
      END) IS DISTINCT FROM keyword_serp_positions.prev_rank_position
      OR (CASE
        WHEN EXCLUDED.guest_rank_position IS NOT NULL
          AND keyword_serp_positions.guest_rank_position IS NOT NULL
          AND (
            keyword_serp_positions.guest_last_seen_at IS NULL
            OR (keyword_serp_positions.guest_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          )
        THEN keyword_serp_positions.guest_rank_position
        ELSE keyword_serp_positions.prev_guest_rank_position
      END) IS DISTINCT FROM keyword_serp_positions.prev_guest_rank_position
      OR (EXCLUDED.rank_position IS NOT NULL AND keyword_serp_positions.auth_last_seen_at IS NULL)
      OR (EXCLUDED.guest_rank_position IS NOT NULL AND keyword_serp_positions.guest_last_seen_at IS NULL)
      OR (
        EXCLUDED.crawled_at IS DISTINCT FROM keyword_serp_positions.crawled_at
        AND (
          keyword_serp_positions.crawled_at IS NULL
          OR keyword_serp_positions.crawled_at <= NOW() - INTERVAL '15 minutes'
        )
      );
  `;
}

/**
 * Upserts competitor board pin memberships (`competitor_board_pins`) inside an active batch transaction.
 */
export async function upsertCompetitorBoardPinsBatch(tx, competitorRows) {
  await tx`
    INSERT INTO competitor_board_pins (competitor_id, board_id, pin_id, discovered_at)
    SELECT DISTINCT ON (u.competitor_id, COALESCE(u.board_id, ''), u.pin_id)
      u.competitor_id, COALESCE(u.board_id, ''), u.pin_id, NOW()
    FROM jsonb_to_recordset(${jsonbParam(tx, competitorRows)}) AS u(
      pin_id text, competitor_id int, board_id text
    )
    WHERE u.competitor_id IS NOT NULL AND u.competitor_id > 0
      AND EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id)
    ORDER BY u.competitor_id ASC, COALESCE(u.board_id, '') ASC, u.pin_id ASC
    ON CONFLICT (competitor_id, board_id, pin_id) DO NOTHING;
  `;
}

/**
 * Automatically promotes matching `keyword_serp_guest_unresolved` rows into
 * `keyword_serp_positions` whenever numeric Snowflake pins with 32-hex `image_signature`
 * enter `universal_master_pins`. Uses deterministic multi-signal tie-breaking.
 */
export async function promoteUnresolvedGuestPinsBatch(tx, pins = []) {
  if (typeof tx !== 'function' || !Array.isArray(pins) || pins.length === 0) return [];
  const sigByPair = new Map();
  for (const p of pins) {
    const pid = String(p?.pin_id || '').trim();
    const sig = String(p?.image_signature || '').trim().toLowerCase();
    if (!pid || !IMAGE_SIG_RE.test(sig)) continue;
    const key = `${sig}:${pid}`;
    if (!sigByPair.has(key)) {
      sigByPair.set(key, {
        image_signature: sig,
        pin_id: pid,
        clean_domain: String(p?.clean_domain || p?.domain || '').trim().toLowerCase() || null,
        creator_username: String(p?.creator_username || p?.pinner_username || '').replace(/^@+/, '').trim().toLowerCase() || null,
        destination_url: String(p?.destination_url || '').trim() || null,
        save_count: Number.isFinite(Number(p?.save_count)) ? Math.round(Number(p.save_count)) : -1
      });
    }
  }
  const deduped = Array.from(sigByPair.values()).sort(
    (a, b) => a.image_signature.localeCompare(b.image_signature) || a.pin_id.localeCompare(b.pin_id)
  );
  if (deduped.length === 0) return [];

  const imageSigs = Array.from(new Set(deduped.map((d) => d.image_signature))).sort();
  const lockedRows = await tx`
    SELECT workspace_id, keyword_id, image_signature
    FROM keyword_serp_guest_unresolved
    WHERE image_signature = ANY(${imageSigs}::text[])
    ORDER BY workspace_id ASC, keyword_id ASC, image_signature ASC
    FOR UPDATE SKIP LOCKED;
  `;
  if (!Array.isArray(lockedRows) || lockedRows.length === 0) return [];

  const lockedKeys = lockedRows
    .map((r) => ({
      workspace_id: Number(r.workspace_id),
      keyword_id: Number(r.keyword_id),
      image_signature: String(r.image_signature || '').trim().toLowerCase()
    }))
    .filter((r) => Number.isInteger(r.workspace_id) && r.workspace_id > 0 && Number.isInteger(r.keyword_id) && r.keyword_id > 0 && IMAGE_SIG_RE.test(r.image_signature));
  if (lockedKeys.length === 0) return [];

  return await tx`
    WITH locked_unresolved AS (
      SELECT lk.workspace_id, lk.keyword_id, lk.image_signature
      FROM jsonb_to_recordset(${jsonbParam(tx, lockedKeys)}) AS lk(
        workspace_id int,
        keyword_id int,
        image_signature text
      )
      ORDER BY lk.workspace_id ASC, lk.keyword_id ASC, lk.image_signature ASC
    ),
    incoming_sigs AS (
      SELECT DISTINCT ON (s.image_signature, s.pin_id)
        s.image_signature,
        s.pin_id,
        LOWER(COALESCE(s.clean_domain, '')) AS clean_domain,
        LOWER(COALESCE(s.creator_username, '')) AS creator_username,
        COALESCE(s.destination_url, '') AS destination_url,
        COALESCE(s.save_count, -1) AS save_count
      FROM jsonb_to_recordset(${jsonbParam(tx, deduped)}) AS s(
        image_signature text,
        pin_id text,
        clean_domain text,
        creator_username text,
        destination_url text,
        save_count bigint
      )
      WHERE s.image_signature ~ '^[0-9a-f]{32}$'
        AND EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = s.pin_id)
      ORDER BY s.image_signature ASC, s.pin_id ASC
    ),
    matched_unresolved AS (
      SELECT DISTINCT ON (u.workspace_id, u.keyword_id, u.image_signature)
        u.workspace_id,
        u.keyword_id,
        u.image_signature,
        inc.pin_id,
        u.guest_rank_position,
        u.prev_guest_rank_position,
        u.last_known_guest_rank,
        u.guest_seen_count,
        u.is_displaced,
        u.displaced_date,
        u.first_seen_at,
        u.last_seen_at
      FROM keyword_serp_guest_unresolved u
      JOIN locked_unresolved lu
        ON lu.workspace_id = u.workspace_id
       AND lu.keyword_id = u.keyword_id
       AND lu.image_signature = u.image_signature
      JOIN incoming_sigs inc ON inc.image_signature = u.image_signature
      LEFT JOIN keyword_serp_positions ksp_cur
        ON ksp_cur.workspace_id = u.workspace_id
       AND ksp_cur.keyword_id = u.keyword_id
       AND ksp_cur.pin_id = inc.pin_id
      WHERE NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = u.workspace_id
          AND kip.keyword_id = u.keyword_id
          AND kip.pin_id = inc.pin_id
      )
      ORDER BY
        u.workspace_id ASC,
        u.keyword_id ASC,
        u.image_signature ASC,
        (ksp_cur.pin_id IS NOT NULL) DESC,
        (inc.clean_domain <> '' AND inc.clean_domain = LOWER(COALESCE(u.clean_domain, ''))
          AND inc.creator_username <> '' AND inc.creator_username = LOWER(COALESCE(u.creator_username, ''))) DESC,
        (inc.destination_url <> '' AND inc.destination_url = COALESCE(u.destination_url, '')) DESC,
        inc.save_count DESC,
        inc.pin_id ASC
    ),
    deduped_promotions AS (
      SELECT DISTINCT ON (workspace_id, keyword_id, pin_id)
        workspace_id, keyword_id, pin_id,
        guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
        guest_seen_count, is_displaced, displaced_date, first_seen_at, last_seen_at
      FROM matched_unresolved
      ORDER BY workspace_id ASC, keyword_id ASC, pin_id ASC,
        guest_rank_position ASC NULLS LAST, last_known_guest_rank ASC NULLS LAST
    ),
    upserted AS (
      INSERT INTO keyword_serp_positions (
        workspace_id, keyword_id, pin_id,
        rank_position, guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
        guest_seen_count, guest_first_seen_at, guest_last_seen_at,
        is_displaced, displaced_date, first_seen_at, crawled_at, updated_at
      )
      SELECT
        dp.workspace_id, dp.keyword_id, dp.pin_id,
        NULL,
        CASE WHEN dp.is_displaced THEN NULL ELSE dp.guest_rank_position END,
        dp.prev_guest_rank_position,
        COALESCE(dp.last_known_guest_rank, dp.guest_rank_position),
        GREATEST(1, COALESCE(dp.guest_seen_count, 1)),
        dp.first_seen_at,
        dp.last_seen_at,
        (dp.is_displaced OR dp.guest_rank_position IS NULL),
        CASE WHEN (dp.is_displaced OR dp.guest_rank_position IS NULL) THEN COALESCE(dp.displaced_date, NOW()) ELSE NULL END,
        dp.first_seen_at,
        dp.last_seen_at,
        NOW()
      FROM deduped_promotions dp
      WHERE dp.guest_rank_position >= 1 OR dp.last_known_guest_rank >= 1
      ORDER BY dp.workspace_id ASC, dp.keyword_id ASC, dp.pin_id ASC
      ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
        guest_rank_position = COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position),
        prev_guest_rank_position = COALESCE(keyword_serp_positions.prev_guest_rank_position, EXCLUDED.prev_guest_rank_position),
        last_known_guest_rank = COALESCE(keyword_serp_positions.last_known_guest_rank, EXCLUDED.last_known_guest_rank),
        guest_seen_count = CASE
          WHEN keyword_serp_positions.guest_last_seen_at IS NULL THEN GREATEST(keyword_serp_positions.guest_seen_count, EXCLUDED.guest_seen_count)
          WHEN (keyword_serp_positions.guest_last_seen_at AT TIME ZONE 'UTC')::date = (EXCLUDED.guest_last_seen_at AT TIME ZONE 'UTC')::date
            THEN GREATEST(keyword_serp_positions.guest_seen_count, EXCLUDED.guest_seen_count)
          ELSE keyword_serp_positions.guest_seen_count + EXCLUDED.guest_seen_count
        END,
        guest_first_seen_at = LEAST(COALESCE(keyword_serp_positions.guest_first_seen_at, EXCLUDED.guest_first_seen_at), EXCLUDED.guest_first_seen_at),
        guest_last_seen_at = GREATEST(COALESCE(keyword_serp_positions.guest_last_seen_at, EXCLUDED.guest_last_seen_at), EXCLUDED.guest_last_seen_at),
        is_displaced = (keyword_serp_positions.rank_position IS NULL AND COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NULL),
        displaced_date = CASE
          WHEN keyword_serp_positions.rank_position IS NOT NULL OR COALESCE(keyword_serp_positions.guest_rank_position, EXCLUDED.guest_rank_position) IS NOT NULL THEN NULL
          ELSE COALESCE(keyword_serp_positions.displaced_date, EXCLUDED.displaced_date, NOW())
        END,
        first_seen_at = LEAST(keyword_serp_positions.first_seen_at, EXCLUDED.first_seen_at),
        updated_at = NOW()
      RETURNING workspace_id, keyword_id, pin_id
    )
    DELETE FROM keyword_serp_guest_unresolved u
    USING matched_unresolved mu
    WHERE u.workspace_id = mu.workspace_id
      AND u.keyword_id = mu.keyword_id
      AND u.image_signature = mu.image_signature
    RETURNING u.workspace_id, u.keyword_id, u.image_signature;
  `;
}
