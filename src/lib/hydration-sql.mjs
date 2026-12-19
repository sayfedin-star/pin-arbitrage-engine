/**
 * src/lib/hydration-sql.mjs
 *
 * Layer L1 Shared PostgreSQL Anti-Hydration Jump Predicate SSOT (`<= 160 NL`, 0 upward imports).
 * Achieves 1:1 parity with `evaluateCanonicalHydrationRules` & `isRepinHydrationJump`
 * in `src/lib/math-hydration.mjs` across BOTH read paths (`allowNullPrev: true`) and
 * write paths (`allowNullPrev: false`).
 */

export const PINTEREST_SAVE_CEILING_CAP = 25000;
export const PINTEREST_METRIC_CEILING = 10000001;
export const DAILY_VELOCITY_CAP = PINTEREST_SAVE_CEILING_CAP;
export const PINTEREST_CEILING_VALUE = PINTEREST_METRIC_CEILING;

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
