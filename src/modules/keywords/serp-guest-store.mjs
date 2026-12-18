/**
 * src/modules/keywords/serp-guest-store.mjs
 *
 * Transactional persistence for Guest (`_auth=0`) Page-1 Dual-SERP slots (`keyword_serp_positions`),
 * unmatched `e1_*` 32-hex signature holding pen (`keyword_serp_guest_unresolved`), once-per-UTC-day
 * `guest_seen_count` increments, and Dual-SERP Displaced Vault eviction (`< 210 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { isPinTombstoned, liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';

/**
 * Persists Guest Page-1 active slots into `keyword_serp_positions` (once-per-UTC-day `guest_seen_count`),
 * holds unresolved 32-hex signatures in `keyword_serp_guest_unresolved`, and enforces Dual-SERP
 * Displaced Vault invariants (`is_displaced = TRUE` ONLY when BOTH Auth & Guest slots are NULL).
 */
export async function persistGuestSerpAndUnresolvedTx(tx, {
  workspaceId = 1,
  keywordId,
  resolvedGuestPins = [],
  unresolvedGuestPins = [],
  minRequiredForEviction = 5,
  guestIncomplete = false
} = {}) {
  await tx`SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED;`;

  const dedupResolved = [];
  const seenPids = new Set();
  for (const p of resolvedGuestPins) {
    if (isPinTombstoned(p)) continue;
    const pid = String(p?.pin_id || '').trim();
    const gRank = Number(p?.guest_rank_position);
    if (!pid || !Number.isInteger(gRank) || gRank < 1 || seenPids.has(pid)) continue;
    seenPids.add(pid);
    dedupResolved.push({ pin_id: pid, guest_rank_position: gRank });
  }
  dedupResolved.sort((a, b) => a.pin_id.localeCompare(b.pin_id));

  if (dedupResolved.length > 0) {
    await tx`
      INSERT INTO keyword_serp_positions (
        workspace_id, keyword_id, pin_id,
        rank_position, guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
        best_guest_rank, best_guest_rank_at,
        guest_seen_count, guest_first_seen_at, guest_last_seen_at,
        is_displaced, displaced_date, crawled_at, updated_at
      )
      SELECT
        ${workspaceId}, ${keywordId}, u.pin_id,
        NULL, u.guest_rank_position, u.guest_rank_position, u.guest_rank_position,
        u.guest_rank_position, NOW(),
        1, NOW(), NOW(),
        FALSE, NULL, NOW(), NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, dedupResolved)}) AS u(
        pin_id text, guest_rank_position int
      )
      WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.pin_id = u.pin_id AND ${liveMasterPinPredicateSql(tx, 'ump')})
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${workspaceId}
            AND kip.keyword_id = ${keywordId}
            AND kip.pin_id = u.pin_id
        )
      ORDER BY u.pin_id ASC
      ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET
        prev_guest_rank_position = CASE
          WHEN keyword_serp_positions.guest_rank_position IS NOT NULL
            AND (
              keyword_serp_positions.guest_last_seen_at IS NULL
              OR (keyword_serp_positions.guest_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            )
          THEN keyword_serp_positions.guest_rank_position
          ELSE COALESCE(keyword_serp_positions.prev_guest_rank_position, EXCLUDED.prev_guest_rank_position)
        END,
        guest_rank_position = EXCLUDED.guest_rank_position,
        last_known_guest_rank = EXCLUDED.guest_rank_position,
        best_guest_rank = CASE
          WHEN keyword_serp_positions.best_guest_rank IS NULL THEN EXCLUDED.best_guest_rank
          ELSE LEAST(keyword_serp_positions.best_guest_rank, EXCLUDED.best_guest_rank)
        END,
        best_guest_rank_at = CASE
          WHEN keyword_serp_positions.best_guest_rank IS NULL OR EXCLUDED.best_guest_rank < keyword_serp_positions.best_guest_rank
          THEN NOW()
          ELSE keyword_serp_positions.best_guest_rank_at
        END,
        guest_seen_count = CASE
          WHEN keyword_serp_positions.guest_last_seen_at IS NULL
            OR (keyword_serp_positions.guest_last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN keyword_serp_positions.guest_seen_count + 1
          ELSE GREATEST(1, keyword_serp_positions.guest_seen_count)
        END,
        guest_first_seen_at = COALESCE(keyword_serp_positions.guest_first_seen_at, NOW()),
        guest_last_seen_at = NOW(),
        is_displaced = FALSE,
        displaced_date = NULL,
        crawled_at = NOW(),
        updated_at = NOW();
    `;
  }

  const dedupUnresolved = [];
  const seenSigs = new Set();
  for (const u of unresolvedGuestPins) {
    const sig = String(u?.image_signature || '').trim().toLowerCase();
    const gRank = Number(u?.guest_rank_position);
    if (!IMAGE_SIG_RE.test(sig) || !Number.isInteger(gRank) || gRank < 1 || seenSigs.has(sig)) continue;
    seenSigs.add(sig);
    dedupUnresolved.push({
      image_signature: sig,
      guest_rank_position: gRank,
      title: u.title || null,
      domain: u.domain || null,
      clean_domain: u.clean_domain || null,
      destination_url: u.destination_url || null,
      image_url: u.image_url || null,
      creator_username: u.creator_username || null,
      board_name: u.board_name || null,
      save_count: u.save_count ?? null,
      repin_count: u.repin_count ?? null,
      dominant_color: u.dominant_color || '#888888'
    });
  }
  dedupUnresolved.sort((a, b) => a.image_signature.localeCompare(b.image_signature));

  if (dedupUnresolved.length > 0) {
    await tx`
      INSERT INTO keyword_serp_guest_unresolved (
        workspace_id, keyword_id, image_signature,
        guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
        guest_seen_count, is_displaced, displaced_date,
        title, domain, clean_domain, destination_url, image_url,
        creator_username, board_name, save_count, repin_count, dominant_color,
        first_seen_at, last_seen_at, updated_at
      )
      SELECT
        ${workspaceId}, ${keywordId}, u.image_signature,
        u.guest_rank_position, u.guest_rank_position, u.guest_rank_position,
        1, FALSE, NULL,
        u.title, u.domain, u.clean_domain, u.destination_url, u.image_url,
        u.creator_username, u.board_name, u.save_count, u.repin_count, COALESCE(NULLIF(u.dominant_color, ''), '#888888'),
        NOW(), NOW(), NOW()
      FROM jsonb_to_recordset(${jsonbParam(tx, dedupUnresolved)}) AS u(
        image_signature text, guest_rank_position int, title text, domain text, clean_domain text,
        destination_url text, image_url text, creator_username text, board_name text,
        save_count bigint, repin_count bigint, dominant_color text
      )
      ORDER BY u.image_signature ASC
      ON CONFLICT (workspace_id, keyword_id, image_signature) DO UPDATE SET
        prev_guest_rank_position = CASE
          WHEN keyword_serp_guest_unresolved.guest_rank_position IS NOT NULL
            AND (keyword_serp_guest_unresolved.last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN keyword_serp_guest_unresolved.guest_rank_position
          ELSE COALESCE(keyword_serp_guest_unresolved.prev_guest_rank_position, EXCLUDED.prev_guest_rank_position)
        END,
        guest_rank_position = EXCLUDED.guest_rank_position,
        last_known_guest_rank = EXCLUDED.guest_rank_position,
        guest_seen_count = CASE
          WHEN (keyword_serp_guest_unresolved.last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          THEN keyword_serp_guest_unresolved.guest_seen_count + 1
          ELSE keyword_serp_guest_unresolved.guest_seen_count
        END,
        is_displaced = FALSE,
        displaced_date = NULL,
        title = COALESCE(NULLIF(EXCLUDED.title, ''), keyword_serp_guest_unresolved.title),
        domain = COALESCE(NULLIF(EXCLUDED.domain, ''), keyword_serp_guest_unresolved.domain),
        clean_domain = COALESCE(NULLIF(EXCLUDED.clean_domain, ''), keyword_serp_guest_unresolved.clean_domain),
        destination_url = COALESCE(NULLIF(EXCLUDED.destination_url, ''), keyword_serp_guest_unresolved.destination_url),
        image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), keyword_serp_guest_unresolved.image_url),
        creator_username = COALESCE(NULLIF(EXCLUDED.creator_username, ''), keyword_serp_guest_unresolved.creator_username),
        board_name = COALESCE(NULLIF(EXCLUDED.board_name, ''), keyword_serp_guest_unresolved.board_name),
        save_count = COALESCE(EXCLUDED.save_count, keyword_serp_guest_unresolved.save_count),
        repin_count = COALESCE(EXCLUDED.repin_count, keyword_serp_guest_unresolved.repin_count),
        last_seen_at = NOW(),
        updated_at = NOW();
    `;
  }

  const totalObserved = dedupResolved.length + dedupUnresolved.length;
  if (!guestIncomplete && totalObserved >= minRequiredForEviction) {
    const activeGuestPinIds = dedupResolved.map((r) => r.pin_id);
    const activeUnresolvedSigs = dedupUnresolved.map((u) => u.image_signature);

    await tx`
      WITH active_top10_stats AS (
        SELECT
          COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ump.save_count), 500)::numeric AS median_saves,
          COUNT(*) FILTER (WHERE ump.is_linkless = TRUE OR ump.clean_domain IS NULL)::int AS domainless_top10
        FROM keyword_serp_positions ksp
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE ksp.workspace_id = ${workspaceId}
          AND ksp.keyword_id = ${keywordId}
          AND ksp.is_displaced = FALSE
          AND (ksp.rank_position <= 10 OR ksp.guest_rank_position <= 10)
      )
      UPDATE keyword_serp_positions SET
        is_displaced = (keyword_serp_positions.rank_position IS NULL),
        last_known_guest_rank = COALESCE(keyword_serp_positions.guest_rank_position, keyword_serp_positions.last_known_guest_rank),
        guest_rank_position = NULL,
        displaced_date = CASE
          WHEN keyword_serp_positions.rank_position IS NULL
          THEN COALESCE(keyword_serp_positions.displaced_date, NOW())
          ELSE NULL
        END,
        vacuum_opportunity_score = CASE
          WHEN keyword_serp_positions.rank_position IS NULL THEN (
            SELECT
              LEAST(100, GREATEST(10, ROUND(
                (55.0 * EXP(-0.045 * GREATEST(0, COALESCE(keyword_serp_positions.last_known_rank, keyword_serp_positions.guest_rank_position, keyword_serp_positions.last_known_guest_rank, 30) - 1)))
                + LEAST(25, ast.domainless_top10 * 8)
                + LEAST(20, ROUND(15.0 * (COALESCE(ump.save_count, 0)::numeric / GREATEST(100, ast.median_saves))))
              )))::double precision
            FROM active_top10_stats ast
            LEFT JOIN universal_master_pins ump ON ump.pin_id = keyword_serp_positions.pin_id
          )
          ELSE keyword_serp_positions.vacuum_opportunity_score
        END,
        updated_at = NOW()
      WHERE workspace_id = ${workspaceId}
        AND keyword_id = ${keywordId}
        AND guest_rank_position IS NOT NULL
        AND NOT (pin_id = ANY(${activeGuestPinIds}::text[]));
    `;

    await tx`
      UPDATE keyword_serp_guest_unresolved SET
        is_displaced = TRUE,
        last_known_guest_rank = COALESCE(guest_rank_position, last_known_guest_rank),
        guest_rank_position = NULL,
        displaced_date = COALESCE(displaced_date, NOW()),
        updated_at = NOW()
      WHERE workspace_id = ${workspaceId}
        AND keyword_id = ${keywordId}
        AND is_displaced = FALSE
        AND NOT (image_signature = ANY(${activeUnresolvedSigs}::text[]));
    `;
  }

  await tx`
    UPDATE keyword_serp_positions ksp
    SET
      is_displaced = TRUE,
      last_known_rank = COALESCE(ksp.rank_position, ksp.last_known_rank),
      last_known_guest_rank = COALESCE(ksp.guest_rank_position, ksp.last_known_guest_rank),
      rank_position = NULL,
      guest_rank_position = NULL,
      displaced_date = COALESCE(ksp.displaced_date, NOW()),
      updated_at = NOW()
    WHERE ksp.workspace_id = ${workspaceId}
      AND ksp.keyword_id = ${keywordId}
      AND (ksp.is_displaced = FALSE OR ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL)
      AND EXISTS (
        SELECT 1 FROM universal_master_pins ump_d
        WHERE ump_d.pin_id = ksp.pin_id
          AND NOT ${liveMasterPinPredicateSql(tx, 'ump_d')}
      );
  `;
}
