/**
 * src/lib/hydration-sql.mjs
 *
 * Layer L1 Shared PostgreSQL Anti-Hydration, Day-1 Anchor & Fast Velocity SQL SSOT (`<= 240 NL`, 0 upward imports).
 * Achieves 1:1 parity with `evaluateCanonicalHydrationRules` & `isRepinHydrationJump`
 * in `src/lib/math-hydration.mjs` across BOTH read paths (`allowNullPrev: true`) and
 * write paths (`allowNullPrev: false`), plus shared O(1) `ump` Day-1 & ceiling-clamped velocity SQL.
 */

export const PINTEREST_SAVE_CEILING_CAP = 25000;
export const PINTEREST_METRIC_CEILING = 10000001;
export const DAILY_VELOCITY_CAP = PINTEREST_SAVE_CEILING_CAP;
export const PINTEREST_CEILING_VALUE = PINTEREST_METRIC_CEILING;
export const MAX_24H_VELOCITY_STALENESS_DAYS = 2;
export const ROLLING_GAINS_3D_MIN_SPAN_DAYS = 3;
export const ROLLING_GAINS_7D_MIN_SPAN_DAYS = 7;
export const MAX_3D_GAINS_STALENESS_DAYS = 7;
export const MAX_7D_GAINS_STALENESS_DAYS = 3;
export const MAX_3D_BASELINE_GAP_DAYS = 14;
export const MAX_7D_BASELINE_GAP_DAYS = 10;

function buildAgeRefTsSql(curDate) {
  return curDate ? `COALESCE((${curDate})::timestamp AT TIME ZONE 'UTC', NOW())` : 'NOW()';
}

/**
 * Canonical PostgreSQL boolean predicate for save multi-stage hydration jumps (Rules 1-5).
 *
 * - `allowNullPrev = true` (read path): `${prevSaves} IS NULL` or `${prevIsHydrated} IS FALSE`
 *   triggers a hydration jump (`true`).
 * - `allowNullPrev = false` (write path): requires `${prevSaves} IS NOT NULL AND ${curSaves} IS NOT NULL AND ${curSaves} > ${prevSaves}`
 *   so brand-new Day-1 pins (`prev_save_count IS NULL`) evaluate `FALSE` and retain `NULL` velocity.
 */
export function buildSaveHydrationJumpPredSql({
  curSaves,
  prevSaves,
  curRepins,
  prevRepins,
  prevIsHydrated,
  curDate = null,
  prevDate = null,
  createdAt = null,
  allowNullPrev = true
}) {
  const ageRefTs = buildAgeRefTsSql(curDate);
  const elapsedOkSql = (curDate && prevDate) ? `(${curDate} - ${prevDate}) >= 1` : 'TRUE';
  const newbornAgeSql = createdAt
    ? `(${createdAt} IS NOT NULL
            AND EXTRACT(EPOCH FROM (${ageRefTs} - ${createdAt})) >= 0
            AND EXTRACT(EPOCH FROM (${ageRefTs} - ${createdAt})) / 86400.0 <= 14
            AND ${curSaves} < 50)`
    : 'FALSE';

  const growthRulesSql = `(${prevSaves} < 0
          OR (${prevSaves} = 0 AND COALESCE(${prevIsHydrated}, FALSE) = FALSE)
          OR (${prevSaves} = 0 AND ${curSaves} >= 100)
          OR (${prevSaves} = 0 AND COALESCE(${prevIsHydrated}, FALSE) = TRUE AND ${curSaves} > 0 AND NOT (
            ${elapsedOkSql}
            AND COALESCE(${curRepins}, 0) < 25
            AND (${curSaves} < 25 OR ${newbornAgeSql})
          ))
          OR (COALESCE(${prevRepins}, 0) > 0 AND ${prevSaves} = ${prevRepins}
              AND ${curSaves} > COALESCE(NULLIF(${curRepins}, 0), ${prevRepins}) * 1.35)
          OR (COALESCE(${prevRepins}, 0) = 0 AND COALESCE(${curRepins}, 0) >= 25
              AND ${curSaves} >= ${prevSaves} * 2.5)
          OR (${prevSaves} > 0 AND ${curSaves} >= ${prevSaves} * 4
              AND (${curSaves} - ${prevSaves}) >= 2500)
          OR (${prevSaves} < 500 AND (${curSaves} - ${prevSaves}) > 2000
              AND (${prevSaves} <= 0 OR (${curSaves}::numeric / GREATEST(1, ${prevSaves})) > 20)))`;

  if (allowNullPrev) {
    return `(${curSaves} IS NOT NULL AND (
          ${prevSaves} IS NULL
          OR (${prevIsHydrated} IS FALSE AND ${curSaves} >= 0)
          OR (${prevSaves} IS NOT NULL AND ${curSaves} > ${prevSaves} AND ${growthRulesSql})
        ))`;
  }

  return `(${prevSaves} IS NOT NULL AND ${curSaves} IS NOT NULL AND ${curSaves} > ${prevSaves} AND (
          ${prevIsHydrated} IS FALSE
          OR ${growthRulesSql}
        ))`;
}

/**
 * Canonical PostgreSQL boolean predicate for repin multi-stage hydration jumps.
 *
 * Includes full save-jump delegation when `curSaves`/`prevSaves` are non-null
 * (covering all 5 save rules when `curDate`/`prevDate`/`createdAt` are supplied,
 * with a safe 5-arg fallback when omitted).
 */
export function buildRepinHydrationJumpPredSql({
  curRepins,
  prevRepins,
  curSaves = null,
  prevSaves = null,
  prevIsHydrated,
  curDate = null,
  prevDate = null,
  createdAt = null,
  allowNullPrev = true
}) {
  const hasSaves = Boolean(curSaves && prevSaves);
  const saveDelegationSql = hasSaves
    ? buildSaveHydrationJumpPredSql({
        curSaves,
        prevSaves,
        curRepins,
        prevRepins,
        prevIsHydrated,
        curDate,
        prevDate,
        createdAt,
        allowNullPrev: false
      })
    : null;

  const repinGrowthRulesSql = `(${prevRepins} < 0
          OR (${prevRepins} = 0 AND COALESCE(${prevIsHydrated}, FALSE) = FALSE)
          OR (${prevRepins} = 0 AND ${curRepins} >= 25)
          OR (${prevRepins} > 0 AND ${prevRepins} < 100 AND ${curRepins} >= 500
              AND (${hasSaves
                ? `${curSaves} IS NULL OR ${prevSaves} IS NULL OR GREATEST(0, ${curSaves} - ${prevSaves}) < (${curRepins} - ${prevRepins}) * 0.25`
                : 'TRUE'}))
          OR (${prevRepins} > 0 AND ${curRepins} >= ${prevRepins} * 4
              AND (${curRepins} - ${prevRepins}) >= 200
              AND (${hasSaves
                ? `${curSaves} IS NULL OR ${prevSaves} IS NULL OR GREATEST(0, ${curSaves} - ${prevSaves}) < (${curRepins} - ${prevRepins}) * 0.15`
                : 'TRUE'})))`;

  if (allowNullPrev) {
    return `(${curRepins} IS NOT NULL AND (
          ${prevRepins} IS NULL
          OR ${prevRepins} < 0
          OR (${prevIsHydrated} IS FALSE AND ${curRepins} >= 0)
          OR (${prevRepins} = 0 AND COALESCE(${prevIsHydrated}, FALSE) = FALSE AND ${curRepins} >= 0)
          ${saveDelegationSql ? `OR (${prevSaves} IS NOT NULL AND ${curSaves} IS NOT NULL AND ${saveDelegationSql})` : ''}
          OR (${prevRepins} IS NOT NULL AND ${curRepins} > ${prevRepins} AND ${repinGrowthRulesSql})
        ))`;
  }

  return `(${prevRepins} IS NOT NULL AND ${curRepins} IS NOT NULL AND ${curRepins} > ${prevRepins} AND (
          ${prevIsHydrated} IS FALSE
          ${saveDelegationSql ? `OR (${prevSaves} IS NOT NULL AND ${curSaves} IS NOT NULL AND ${saveDelegationSql})` : ''}
          OR ${repinGrowthRulesSql}
        ))`;
}

/**
 * Canonical PostgreSQL boolean predicate for Day-1 / single-day anchor velocity blocking.
 *
 * - Default (`blockNullAnchor = true`, `blockTodayAnchor = false`): Two-Tier lateral callers
 *   (`workspace-velocity-lateral-sql.mjs`) that escalate NULL `last_scraped_at` or shared-earlier
 *   pins to `pins_daily_metrics`.
 * - Opt-in `blockTodayAnchor = true` (with `blockNullAnchor = false` or `true`): O(1) `ump`
 *   callers (`folders-crossover-page-sql.mjs`) where `last_scraped_at` may be NULL so an anchor
 *   date of today (UTC) must immediately block `fast_vel_24h` / `fast_repins_24h`.
 */
export function buildDay1AnchorBlockedSql({
  anchorDateExpr,
  lastScrapedAtExpr,
  firstDiscoveredAtExpr = null,
  blockNullAnchor = true,
  blockTodayAnchor = false
}) {
  const anchorDate = `(${anchorDateExpr})::date`;
  const clauses = [];
  if (blockNullAnchor) {
    clauses.push(`${anchorDate} IS NULL`);
  }
  if (blockTodayAnchor) {
    clauses.push(`(${anchorDate} IS NOT NULL AND ${anchorDate} >= (NOW() AT TIME ZONE 'UTC')::date)`);
  }
  clauses.push(
    blockNullAnchor
      ? `(${lastScrapedAtExpr} IS NOT NULL AND (${lastScrapedAtExpr} AT TIME ZONE 'UTC')::date <= ${anchorDate})`
      : `(${lastScrapedAtExpr} IS NOT NULL AND ${anchorDate} IS NOT NULL AND (${lastScrapedAtExpr} AT TIME ZONE 'UTC')::date <= ${anchorDate})`
  );
  if (firstDiscoveredAtExpr) {
    clauses.push(
      `(${firstDiscoveredAtExpr} IS NOT NULL AND ${lastScrapedAtExpr} IS NOT NULL AND (${lastScrapedAtExpr} AT TIME ZONE 'UTC')::date <= (${firstDiscoveredAtExpr} AT TIME ZONE 'UTC')::date)`
    );
  }
  return `(\n            ${clauses.join('\n            OR ')}\n          )`;
}

/**
 * Canonical O(1) `ump` ceiling-clamped velocity projection applying `PINTEREST_METRIC_CEILING`
 * both-endpoint suppression (`latest >= 10,000,001` OR `latest - delta >= 10,000,001` -> `0`)
 * and `LEAST(DAILY_VELOCITY_CAP, GREATEST(0, ...))` clamping for `double precision` or `bigint`.
 */
export function buildFastUmpVelocityExprSql({
  countExpr,
  velExpr = null,
  deltaExpr = null,
  blockedExpr = null,
  lastScrapedAtExpr = null,
  outputType = 'double precision'
}) {
  const isBigint = outputType === 'bigint';
  const castType = isBigint ? 'bigint' : 'double precision';
  const cap = DAILY_VELOCITY_CAP;
  const ceil = PINTEREST_METRIC_CEILING;
  const staleDays = MAX_24H_VELOCITY_STALENESS_DAYS;
  const blockedBranch = blockedExpr ? `\n            WHEN ${blockedExpr} THEN NULL::${castType}` : '';
  const staleBranch = lastScrapedAtExpr
    ? `\n            WHEN ${lastScrapedAtExpr} IS NOT NULL AND (${lastScrapedAtExpr} AT TIME ZONE 'UTC')::date < ((NOW() AT TIME ZONE 'UTC')::date - ${staleDays}) THEN NULL::${castType}`
    : '';

  if (isBigint) {
    const rawValExpr = (deltaExpr && velExpr)
      ? `COALESCE(${deltaExpr}, CASE WHEN ${velExpr} IS NOT NULL THEN ROUND((${velExpr})::numeric)::bigint ELSE NULL::bigint END)`
      : (deltaExpr
        ? `(${deltaExpr})::bigint`
        : `CASE WHEN ${velExpr} IS NOT NULL THEN ROUND((${velExpr})::numeric)::bigint ELSE NULL::bigint END`);
    const baselineDeltaExpr = (deltaExpr && velExpr)
      ? `COALESCE(${deltaExpr}, ROUND((${velExpr})::numeric)::bigint, 0)`
      : (deltaExpr
        ? `COALESCE((${deltaExpr})::bigint, 0)`
        : `COALESCE(ROUND((${velExpr})::numeric)::bigint, 0)`);
    return `CASE${blockedBranch}
            WHEN ${rawValExpr} IS NULL THEN NULL::bigint${staleBranch}
            WHEN ${countExpr} >= ${ceil}
              OR (${countExpr} IS NOT NULL
                AND (${countExpr} - ${baselineDeltaExpr}) >= ${ceil})
              THEN 0::bigint
            ELSE LEAST(${cap}::bigint, GREATEST(0::bigint, ${rawValExpr}))
          END`;
  }

  const effVelExpr = velExpr || deltaExpr;
  const baselineDeltaExpr = deltaExpr
    ? `COALESCE(${deltaExpr}, ROUND((${effVelExpr})::numeric)::bigint, 0)`
    : `COALESCE(ROUND((${effVelExpr})::numeric)::bigint, 0)`;
  return `CASE${blockedBranch}
            WHEN ${effVelExpr} IS NULL THEN NULL::double precision${staleBranch}
            WHEN ${countExpr} >= ${ceil}
              OR (${countExpr} IS NOT NULL
                AND (${countExpr} - ${baselineDeltaExpr}) >= ${ceil})
              THEN 0::double precision
            ELSE LEAST(${cap}::double precision, GREATEST(0::double precision, ${effVelExpr}))
          END`;
}
