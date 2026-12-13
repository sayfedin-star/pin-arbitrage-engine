/**
 * src/modules/domains/domain-velocity-sentinel.mjs
 *
 * Layer-3 pure leaf helper (`< 120 LOC`, 0 SCCs) centralizing:
 * - Zero-DDL negative sentinel (`-1`) <-> `null` normalization for `domain_intelligence_rollup` velocity columns
 * - Independent cumulative Saves (`saves_filter`) + Daily Velocity (`velocity_filter`) normalization
 *   with transparent backward compatibility for legacy `saves_filter=vel_5|vel_20` tokens
 * - Authentic resolved-to-resolved `Ex-<Network>` monetization transition sanitization
 */

const VALID_SAVES_FILTERS = new Set([
  'all',
  'ge_500',
  'ge_1k',
  'ge_5k',
  'ge_10k',
  'ge_50k',
  'ge_100k',
  'ge_500k'
]);

const VELOCITY_FILTER_ALIAS_MAP = Object.freeze({
  all: 'all',
  vel_5: 'vel_5',
  ge_5: 'vel_5',
  '5': 'vel_5',
  vel_20: 'vel_20',
  ge_20: 'vel_20',
  '20': 'vel_20',
  vel_50: 'vel_50',
  ge_50: 'vel_50',
  '50': 'vel_50',
  vel_100: 'vel_100',
  ge_100: 'vel_100',
  '100': 'vel_100'
});

const LEGACY_SAVES_VELOCITY_TOKENS = Object.freeze({
  vel_5: 'vel_5',
  vel_20: 'vel_20',
  vel_50: 'vel_50',
  vel_100: 'vel_100'
});

const NON_RESOLVED_AD_STATUSES = new Set([
  '',
  'unchecked',
  'pending',
  'failed',
  'protected',
  'organic_unlinked',
  'unmonetized',
  'affiliate_only',
  'unknown',
  'none',
  'error'
]);

function isResolvedAdNetwork(rawNetwork) {
  const clean = String(rawNetwork || '').trim().toLowerCase();
  return Boolean(clean && !NON_RESOLVED_AD_STATUSES.has(clean));
}

/**
 * Normalizes a persisted rollup or live domain velocity value:
 * - Any `null`, `undefined`, `''`, `NaN`, or negative sentinel (`< 0`, e.g. `-1`) -> `null`
 * - Measured `0` or positive finite number -> numeric value
 */
export function normalizeRollupVelocity(rawValue) {
  if (rawValue === null || rawValue === undefined || rawValue === '' || typeof rawValue === 'boolean') {
    return null;
  }
  const n = Number(rawValue);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * Normalizes independent cumulative `savesFilter` and `velocityFilter` tokens.
 * Legacy tokens (`vel_5`, `vel_20`) passed via `savesFilter` normalize transparently to
 * `savesFilter = 'all'` + matching `velocityFilter`, UNLESS an explicit non-`'all'`
 * `velocityFilter` overrides it.
 */
export function normalizeSavesAndVelocityFilters(rawSavesFilter = 'all', rawVelocityFilter = 'all') {
  const cleanRawSaves = String(rawSavesFilter || 'all').trim().toLowerCase();
  const cleanRawVel = String(rawVelocityFilter || 'all').trim().toLowerCase();
  const explicitVelocity = VELOCITY_FILTER_ALIAS_MAP[cleanRawVel] || 'all';

  if (Object.hasOwn(LEGACY_SAVES_VELOCITY_TOKENS, cleanRawSaves)) {
    return {
      savesFilter: 'all',
      velocityFilter: explicitVelocity !== 'all' ? explicitVelocity : LEGACY_SAVES_VELOCITY_TOKENS[cleanRawSaves]
    };
  }

  return {
    savesFilter: VALID_SAVES_FILTERS.has(cleanRawSaves) ? cleanRawSaves : 'all',
    velocityFilter: explicitVelocity
  };
}

/**
 * Enforces authentic `Ex-<Network>` transition semantics:
 * returns `{ previous_ad_network, ad_switched_at }` ONLY when BOTH current and previous
 * networks are distinct resolved ad networks; otherwise nullifies both fields cleanly.
 */
export function sanitizeAuthenticAdSwitch(currentNetwork, previousNetwork, switchedAt = null) {
  const cur = String(currentNetwork || '').trim().toLowerCase();
  const prev = String(previousNetwork || '').trim().toLowerCase();
  if (!isResolvedAdNetwork(cur) || !isResolvedAdNetwork(prev) || cur === prev) {
    return { previous_ad_network: null, ad_switched_at: null };
  }
  return {
    previous_ad_network: prev,
    ad_switched_at: switchedAt || null
  };
}
