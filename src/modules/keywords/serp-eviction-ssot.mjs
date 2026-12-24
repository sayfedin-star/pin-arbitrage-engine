/**
 * src/modules/keywords/serp-eviction-ssot.mjs
 *
 * Canonical Dual-SERP Eviction & 2-Consecutive-UTC-Day Hysteresis SSOT (`<= 270 NL`, 0 SCCs):
 * - Single `buildVacuumScoreExprSql(...)` eliminating duplicate SQL vacuum formulas across
 *   Auth (`serp-crawler-post.mjs`) and Guest (`serp-guest-store.mjs`).
 * - Single parameterized `evictAbsentSerpSideTx(tx, ...)` enforcing:
 *   - Same-UTC-day protection: vacates slot to `NULL`, stamps `*_last_miss_date = D`, keeps
 *     `missed_*_days = 0` & `is_displaced = FALSE` (`serp_presence = 'grace'`).
 *   - Distinct UTC Day #1: vacates slot, increments `missed_*_days = 1`, `*_last_miss_date = D`,
 *     keeps `is_displaced = FALSE` (`grace`).
 *   - Distinct UTC Day #2+: increments `missed_*_days >= 2`, promotes to `is_displaced = TRUE`,
 *     `displaced_date = COALESCE(displaced_date, NOW())`, and computes `vacuum_opportunity_score`
 *     ONLY when opposite side is also absent/not holding (`opposite_rank IS NULL AND
 *     (opposite_last_seen_at IS NULL OR missed_opposite_days >= 2 OR
 *     (opposite_last_seen_at AT TIME ZONE 'UTC')::date <= (today_utc - 2))`).
 *   - Cutoff-aware non-eviction when max pages are exhausted (`cutoffTruncated && maxObservedRank > 0`).
 *   - Instant bypass for `keyword_ignored_pins` and confirmed 404/410 tombstones (`tombstoneDisplacedPinsTx`).
 * - Identical 2-distinct-UTC-day hysteresis for `keyword_serp_guest_unresolved` (`evictAbsentGuestUnresolvedTx`).
 */

import { assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { sqlFrag, execComposedSql, fragSqlAdapter } from '../../lib/sql-fragments.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { toSafePgDate } from '../../domain/pg-payload-guards.mjs';

const SIDE_COLUMNS = Object.freeze({
  auth: Object.freeze({
    rank: 'rank_position',
    lastKnown: 'last_known_rank',
    lastSeen: 'auth_last_seen_at',
    missed: 'missed_auth_days',
    lastMiss: 'auth_last_miss_date',
    oppRank: 'guest_rank_position',
    oppLastKnown: 'last_known_guest_rank',
    oppLastSeen: 'guest_last_seen_at',
    oppMissed: 'missed_guest_days',
    oppLastMiss: 'guest_last_miss_date'
  }),
  guest: Object.freeze({
    rank: 'guest_rank_position',
    lastKnown: 'last_known_guest_rank',
    lastSeen: 'guest_last_seen_at',
    missed: 'missed_guest_days',
    lastMiss: 'guest_last_miss_date',
    oppRank: 'rank_position',
    oppLastKnown: 'last_known_rank',
    oppLastSeen: 'auth_last_seen_at',
    oppMissed: 'missed_auth_days',
    oppLastMiss: 'auth_last_miss_date'
  })
});

/**
 * Emits the single canonical SQL scalar expression computing `vacuum_opportunity_score` (`10..100`)
 * against the `active_top10_stats` CTE and `universal_master_pins` for a displaced SERP position.
 */
export function buildVacuumScoreExprSql(sql, {
  side = 'auth',
  kspAlias = 'keyword_serp_positions',
  statsAlias = 'ast',
  umpAlias = 'ump'
} = {}) {
  const ksp = assertSafeTableAlias(kspAlias);
  const ast = assertSafeTableAlias(statsAlias);
  const ump = assertSafeTableAlias(umpAlias);
  const rankFallbackExpr = side === 'guest'
    ? `COALESCE(${ksp}.last_known_rank, ${ksp}.guest_rank_position, ${ksp}.last_known_guest_rank, 30)`
    : `COALESCE(${ksp}.rank_position, ${ksp}.last_known_rank, ${ksp}.last_known_guest_rank, 30)`;

  const rawSql = `(
    SELECT LEAST(100, GREATEST(10, ROUND(
      (55.0 * EXP(-0.045 * GREATEST(0, ${rankFallbackExpr} - 1)))
      + LEAST(25, ${ast}.domainless_top10 * 8)
      + LEAST(20, ROUND(15.0 * (COALESCE(${ump}.save_count, 0)::numeric / GREATEST(100, ${ast}.median_saves))))
    )))::double precision
    FROM active_top10_stats ${ast}
    LEFT JOIN universal_master_pins ${ump} ON ${ump}.pin_id = ${ksp}.pin_id
  )`;
  return makeRawSqlFragment(sql, rawSql);
}

const rawFrag = (expr) => sqlFrag([expr]);

function resolveTodayDateFrag(todayUtcIso) {
  const safeDate = toSafePgDate(todayUtcIso);
  return safeDate ? sqlFrag`${safeDate}::date` : sqlFrag`(NOW() AT TIME ZONE 'UTC')::date`;
}

function normalizePositiveCutoff(cutoffTruncated, maxObservedRank) {
  if (!cutoffTruncated) return null;
  const n = Number(maxObservedRank);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Executes parameterized 2-distinct-UTC-day hysteresis + instant-ignore eviction for ONE side
 * (`'auth' | 'guest'`) of `keyword_serp_positions` inside an active Dual-SERP transaction.
 */
export async function evictAbsentSerpSideTx(tx, {
  side = 'auth',
  workspaceId,
  keywordId,
  activePinIds = [],
  maxObservedRank = null,
  cutoffTruncated = false,
  todayUtcIso = null,
  vacuumScoreExprSql = null
} = {}) {
  const cleanSide = side === 'guest' ? 'guest' : 'auth';
  const c = SIDE_COLUMNS[cleanSide];
  const safeActiveIds = Array.isArray(activePinIds) ? activePinIds.map((id) => String(id || '').trim()).filter(Boolean) : [];
  const todayDateFrag = resolveTodayDateFrag(todayUtcIso);
  const cutoffRank = normalizePositiveCutoff(cutoffTruncated, maxObservedRank);
  const vacuumFrag = vacuumScoreExprSql || buildVacuumScoreExprSql(fragSqlAdapter, { side: cleanSide });

  const cutoffClause = cutoffRank !== null
    ? sqlFrag`AND COALESCE(${rawFrag(`ksp_ev.${c.rank}`)}, ${rawFrag(`ksp_ev.${c.lastKnown}`)}, 0) <= ${cutoffRank}`
    : sqlFrag``;
  const nextMissed = sqlFrag`(CASE
    WHEN ${rawFrag(`keyword_serp_positions.${c.lastSeen}`)} IS NOT NULL
      AND (${rawFrag(`keyword_serp_positions.${c.lastSeen}`)} AT TIME ZONE 'UTC')::date >= ${todayDateFrag}
      THEN 0::smallint
    WHEN ${rawFrag(`keyword_serp_positions.${c.lastMiss}`)} IS NOT NULL
      AND ${rawFrag(`keyword_serp_positions.${c.lastMiss}`)} >= ${todayDateFrag}
      THEN ${rawFrag(`keyword_serp_positions.${c.missed}`)}
    ELSE LEAST(32767, ${rawFrag(`keyword_serp_positions.${c.missed}`)} + 1)::smallint
  END)`;
  const oppositeCleared = sqlFrag`(
    ${rawFrag(`keyword_serp_positions.${c.oppRank}`)} IS NULL
    AND (
      ${rawFrag(`keyword_serp_positions.${c.oppLastSeen}`)} IS NULL
      OR ${rawFrag(`keyword_serp_positions.${c.oppMissed}`)} >= 2
      OR (${rawFrag(`keyword_serp_positions.${c.oppLastSeen}`)} AT TIME ZONE 'UTC')::date <= (${todayDateFrag} - 2)
    )
  )`;
  const willDisplace = sqlFrag`(locked_ksp.is_ignored OR (${nextMissed} >= 2 AND ${oppositeCleared}))`;

  const queryFrag = sqlFrag`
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
      ${rawFrag(c.lastKnown)} = COALESCE(${rawFrag(`keyword_serp_positions.${c.rank}`)}, ${rawFrag(`keyword_serp_positions.${c.lastKnown}`)}),
      ${rawFrag(c.oppLastKnown)} = CASE
        WHEN locked_ksp.is_ignored THEN COALESCE(${rawFrag(`keyword_serp_positions.${c.oppRank}`)}, ${rawFrag(`keyword_serp_positions.${c.oppLastKnown}`)})
        ELSE ${rawFrag(`keyword_serp_positions.${c.oppLastKnown}`)}
      END,
      ${rawFrag(c.rank)} = NULL,
      ${rawFrag(c.oppRank)} = CASE
        WHEN locked_ksp.is_ignored THEN NULL
        ELSE ${rawFrag(`keyword_serp_positions.${c.oppRank}`)}
      END,
      ${rawFrag(c.missed)} = CASE
        WHEN locked_ksp.is_ignored THEN ${rawFrag(`keyword_serp_positions.${c.missed}`)}
        ELSE ${nextMissed}
      END,
      ${rawFrag(c.lastMiss)} = CASE
        WHEN locked_ksp.is_ignored THEN ${rawFrag(`keyword_serp_positions.${c.lastMiss}`)}
        ELSE COALESCE(GREATEST(${rawFrag(`keyword_serp_positions.${c.lastMiss}`)}, ${todayDateFrag}), ${todayDateFrag})
      END,
      is_displaced = ${willDisplace},
      displaced_date = CASE
        WHEN ${willDisplace} THEN COALESCE(keyword_serp_positions.displaced_date, NOW())
        ELSE NULL
      END,
      vacuum_opportunity_score = CASE
        WHEN ${willDisplace} THEN ${vacuumFrag}
        ELSE keyword_serp_positions.vacuum_opportunity_score
      END,
      updated_at = NOW()
    FROM (
      SELECT
        ksp_ev.workspace_id,
        ksp_ev.keyword_id,
        ksp_ev.pin_id,
        EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${workspaceId}
            AND kip.keyword_id = ${keywordId}
            AND kip.pin_id = ksp_ev.pin_id
        ) AS is_ignored
      FROM keyword_serp_positions ksp_ev
      WHERE ksp_ev.workspace_id = ${workspaceId}
        AND ksp_ev.keyword_id = ${keywordId}
        AND (ksp_ev.is_displaced = FALSE OR ${rawFrag(`ksp_ev.${c.rank}`)} IS NOT NULL)
        AND (
          ${rawFrag(`ksp_ev.${c.rank}`)} IS NOT NULL
          OR (
            ksp_ev.is_displaced = FALSE
            AND (
              ${rawFrag(`ksp_ev.${c.lastMiss}`)} IS NOT NULL
              OR ${rawFrag(`ksp_ev.${c.missed}`)} > 0
              OR ${rawFrag(`ksp_ev.${c.lastSeen}`)} IS NOT NULL
              OR ${rawFrag(`ksp_ev.${c.lastKnown}`)} IS NOT NULL
            )
          )
        )
        AND (
          EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${workspaceId}
              AND kip.keyword_id = ${keywordId}
              AND kip.pin_id = ksp_ev.pin_id
          )
          OR (
            NOT (ksp_ev.pin_id = ANY(${safeActiveIds}::text[]))
            ${cutoffClause}
          )
        )
      ORDER BY ksp_ev.workspace_id ASC, ksp_ev.keyword_id ASC, ksp_ev.pin_id ASC
      FOR UPDATE OF ksp_ev
    ) locked_ksp
    WHERE keyword_serp_positions.workspace_id = locked_ksp.workspace_id
      AND keyword_serp_positions.keyword_id = locked_ksp.keyword_id
      AND keyword_serp_positions.pin_id = locked_ksp.pin_id;
  `;

  await execComposedSql(tx, ['', ''], queryFrag);
}

/**
 * Applies identical 2-distinct-UTC-day hysteresis + same-day protection + cutoff-aware
 * non-eviction to `keyword_serp_guest_unresolved` (immediately displacing signatures that
 * resolved onto `keyword_serp_positions`).
 */
export async function evictAbsentGuestUnresolvedTx(tx, {
  workspaceId,
  keywordId,
  activeUnresolvedSigs = [],
  resolvedSigs = [],
  maxObservedRank = null,
  cutoffTruncated = false,
  todayUtcIso = null
} = {}) {
  const safeActiveSigs = Array.isArray(activeUnresolvedSigs) ? activeUnresolvedSigs.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean) : [];
  const safeResolvedSigs = Array.isArray(resolvedSigs) ? resolvedSigs.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean) : [];
  const todayDateFrag = resolveTodayDateFrag(todayUtcIso);
  const cutoffRank = normalizePositiveCutoff(cutoffTruncated, maxObservedRank);
  const cutoffClause = cutoffRank !== null
    ? sqlFrag`AND COALESCE(guest_rank_position, last_known_guest_rank, 0) <= ${cutoffRank}`
    : sqlFrag``;
  const nextMissedGuest = sqlFrag`(CASE
    WHEN keyword_serp_guest_unresolved.last_seen_at IS NOT NULL
      AND (keyword_serp_guest_unresolved.last_seen_at AT TIME ZONE 'UTC')::date >= ${todayDateFrag}
      THEN 0::smallint
    WHEN keyword_serp_guest_unresolved.guest_last_miss_date IS NOT NULL
      AND keyword_serp_guest_unresolved.guest_last_miss_date >= ${todayDateFrag}
      THEN keyword_serp_guest_unresolved.missed_guest_days
    ELSE LEAST(32767, keyword_serp_guest_unresolved.missed_guest_days + 1)::smallint
  END)`;
  const willDisplace = sqlFrag`(locked_ksgu.is_resolved OR ${nextMissedGuest} >= 2)`;

  const queryFrag = sqlFrag`
    UPDATE keyword_serp_guest_unresolved SET
      last_known_guest_rank = COALESCE(keyword_serp_guest_unresolved.guest_rank_position, keyword_serp_guest_unresolved.last_known_guest_rank),
      guest_rank_position = NULL,
      missed_guest_days = CASE
        WHEN locked_ksgu.is_resolved THEN keyword_serp_guest_unresolved.missed_guest_days
        ELSE ${nextMissedGuest}
      END,
      guest_last_miss_date = CASE
        WHEN locked_ksgu.is_resolved THEN keyword_serp_guest_unresolved.guest_last_miss_date
        ELSE COALESCE(GREATEST(keyword_serp_guest_unresolved.guest_last_miss_date, ${todayDateFrag}), ${todayDateFrag})
      END,
      is_displaced = ${willDisplace},
      displaced_date = CASE
        WHEN ${willDisplace} THEN COALESCE(keyword_serp_guest_unresolved.displaced_date, NOW())
        ELSE NULL
      END,
      updated_at = NOW()
    FROM (
      SELECT
        workspace_id,
        keyword_id,
        image_signature,
        (image_signature = ANY(${safeResolvedSigs}::text[])) AS is_resolved
      FROM keyword_serp_guest_unresolved
      WHERE workspace_id = ${workspaceId}
        AND keyword_id = ${keywordId}
        AND (is_displaced = FALSE OR guest_rank_position IS NOT NULL)
        AND (
          image_signature = ANY(${safeResolvedSigs}::text[])
          OR (
            NOT (image_signature = ANY(${safeActiveSigs}::text[]))
            ${cutoffClause}
          )
        )
      ORDER BY workspace_id ASC, keyword_id ASC, image_signature ASC
      FOR UPDATE
    ) locked_ksgu
    WHERE keyword_serp_guest_unresolved.workspace_id = locked_ksgu.workspace_id
      AND keyword_serp_guest_unresolved.keyword_id = locked_ksgu.keyword_id
      AND keyword_serp_guest_unresolved.image_signature = locked_ksgu.image_signature;
  `;

  await execComposedSql(tx, ['', ''], queryFrag);
}

/**
 * Shared instant-bypass displacement for confirmed `archived_404` / `deleted_404` / `deleted_410`
 * tombstones on `(workspaceId, keywordId)`, moving active & `'grace'` rows immediately into the Vault.
 */
export async function tombstoneDisplacedPinsTx(tx, {
  workspaceId,
  keywordId,
  deletedPinIds = []
} = {}) {
  const safeDeleted = Array.isArray(deletedPinIds) ? deletedPinIds.map((id) => String(id || '').trim()).filter(Boolean) : [];
  const deletedClause = safeDeleted.length > 0
    ? sqlFrag`ksp_t.pin_id = ANY(${safeDeleted}::text[]) OR `
    : sqlFrag``;
  const livePinFrag = liveMasterPinPredicateSql(fragSqlAdapter, 'ump_d');

  const queryFrag = sqlFrag`
    UPDATE keyword_serp_positions ksp
    SET
      is_displaced = TRUE,
      last_known_rank = COALESCE(ksp.rank_position, ksp.last_known_rank),
      last_known_guest_rank = COALESCE(ksp.guest_rank_position, ksp.last_known_guest_rank),
      rank_position = NULL,
      guest_rank_position = NULL,
      displaced_date = COALESCE(ksp.displaced_date, NOW()),
      updated_at = NOW()
    FROM (
      SELECT ksp_t.workspace_id, ksp_t.keyword_id, ksp_t.pin_id
      FROM keyword_serp_positions ksp_t
      WHERE ksp_t.workspace_id = ${workspaceId}
        AND ksp_t.keyword_id = ${keywordId}
        AND (ksp_t.is_displaced = FALSE OR ksp_t.rank_position IS NOT NULL OR ksp_t.guest_rank_position IS NOT NULL)
        AND (
          ${deletedClause}EXISTS (
            SELECT 1 FROM universal_master_pins ump_d
            WHERE ump_d.pin_id = ksp_t.pin_id
              AND NOT ${livePinFrag}
          )
        )
      ORDER BY ksp_t.workspace_id ASC, ksp_t.keyword_id ASC, ksp_t.pin_id ASC
      FOR UPDATE OF ksp_t
    ) locked_t
    WHERE ksp.workspace_id = locked_t.workspace_id
      AND ksp.keyword_id = locked_t.keyword_id
      AND ksp.pin_id = locked_t.pin_id;
  `;

  await execComposedSql(tx, ['', ''], queryFrag);
}
