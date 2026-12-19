/**
 * src/domain/pin-qualification-rules.mjs
 *
 * Layer-0 pure leaf (zero internal imports) housing the 3-tier Pin Qualification Rules
 * defaults and canonical SSOT rule normalizer used by `src/domain/normalizers.mjs`.
 */

/**
 * Pure numeric rule parser that preserves valid 0 values and guards against NaN.
 */
function parseRuleNumber(val, fallback, min = 0) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

const STANDARD_QUALIFICATION_DEFAULTS = {
  tier1_min_saves: 100,
  tier2_min_repins: 100,
  tier2_min_velocity: 3.5,
  tier2_max_age_days: 60,
  tier2_min_shares: 15,
  tier3_fresh_days: 14,
  tier3_max_age_days: 14,
  tier3_min_saves: 25,
  articles_only: true,
  auto_pipeline: true,
  max_pages: 500,
  early_stop_pages: 3
};

export const DEFAULT_QUALIFICATION_RULES = {
  id: 1,
  tier1_min_saves: 100,
  tier2_min_repins: 100,
  tier2_min_velocity: 3.5,
  tier2_max_age_days: 60,
  tier3_max_age_days: 14,
  tier3_min_saves: 25,
  master_ingest_enabled: true,
  early_stop_pages: 3,
  max_batch_pins: 500,
  discovery_max_pages: 500,
  refresh_max_pins: 0,
  paused_policy: 'reject'
};

/**
 * Canonical Single Source of Truth (SSOT) for parsing and normalizing Pin Qualification Rules
 * across global settings, per-competitor overrides, pin qualification, and fleet auto-promotion.
 */
export function resolveQualificationRules(rawRules = {}, options = {}) {
  const input = (rawRules && typeof rawRules === 'object') ? rawRules : {};
  const base = (options.base && typeof options.base === 'object') ? options.base : {};
  const deriveTiersFromSaves = Boolean(options.deriveTiersFromSaves);
  const minVelocityFloor = Number.isFinite(Number(options.minVelocityFloor)) ? Number(options.minVelocityFloor) : 0;

  const minSaves = parseRuleNumber(
    input.tier1_min_saves ?? input.min_saves ?? base.tier1_min_saves ?? base.min_saves,
    STANDARD_QUALIFICATION_DEFAULTS.tier1_min_saves,
    0
  );

  const defaultTier2Repins = deriveTiersFromSaves
    ? Math.max(STANDARD_QUALIFICATION_DEFAULTS.tier2_min_repins, minSaves)
    : (base.tier2_min_repins ?? STANDARD_QUALIFICATION_DEFAULTS.tier2_min_repins);
  const tier2Repins = parseRuleNumber(
    input.tier2_min_repins ?? input.min_repins ?? (deriveTiersFromSaves ? undefined : base.tier2_min_repins),
    defaultTier2Repins,
    0
  );

  const tier2Velocity = parseRuleNumber(
    input.tier2_min_velocity ?? input.min_velocity ?? base.tier2_min_velocity ?? base.min_velocity,
    STANDARD_QUALIFICATION_DEFAULTS.tier2_min_velocity,
    minVelocityFloor
  );

  const tier2MaxAgeDays = parseRuleNumber(
    input.tier2_max_age_days ?? base.tier2_max_age_days,
    STANDARD_QUALIFICATION_DEFAULTS.tier2_max_age_days,
    1
  );

  const tier2MinShares = parseRuleNumber(
    input.tier2_min_shares ?? base.tier2_min_shares,
    STANDARD_QUALIFICATION_DEFAULTS.tier2_min_shares,
    0
  );

  const tier3FreshDays = parseRuleNumber(
    input.tier3_fresh_days ?? input.tier3_max_age_days ?? base.tier3_fresh_days ?? base.tier3_max_age_days,
    STANDARD_QUALIFICATION_DEFAULTS.tier3_max_age_days,
    1
  );

  const defaultTier3Saves = deriveTiersFromSaves
    ? Math.min(minSaves, Math.max(25, Math.floor(minSaves / 2)))
    : (base.tier3_min_saves ?? STANDARD_QUALIFICATION_DEFAULTS.tier3_min_saves);
  const tier3MinSaves = parseRuleNumber(
    input.tier3_min_saves ?? input.fresh_min_saves ?? (deriveTiersFromSaves ? undefined : base.tier3_min_saves),
    defaultTier3Saves,
    0
  );

  const rawMasterEnabled = input.master_ingest_enabled !== undefined
    ? input.master_ingest_enabled
    : (input.cron_enabled !== undefined
      ? input.cron_enabled
      : (base.master_ingest_enabled !== undefined ? base.master_ingest_enabled : true));
  const masterIngestEnabled = Boolean(rawMasterEnabled);

  const articlesOnly = input.articles_only !== undefined
    ? Boolean(input.articles_only)
    : (base.articles_only !== undefined ? Boolean(base.articles_only) : Boolean(options.defaultArticlesOnly));
  const excludeProductPins = Boolean(input.exclude_product_pins ?? base.exclude_product_pins ?? false);

  const autoPipeline = input.auto_pipeline !== undefined
    ? Boolean(input.auto_pipeline)
    : (base.auto_pipeline !== undefined ? Boolean(base.auto_pipeline) : STANDARD_QUALIFICATION_DEFAULTS.auto_pipeline);

  const earlyStopPages = parseRuleNumber(
    input.early_stop_pages ?? base.early_stop_pages,
    STANDARD_QUALIFICATION_DEFAULTS.early_stop_pages,
    1
  );
  const maxPages = parseRuleNumber(
    input.max_pages ?? base.max_pages,
    STANDARD_QUALIFICATION_DEFAULTS.max_pages,
    1
  );
  const maxBatchPins = parseRuleNumber(
    input.max_batch_pins ?? base.max_batch_pins,
    500,
    10
  );
  const discoveryMaxPages = parseRuleNumber(
    input.discovery_max_pages ?? base.discovery_max_pages,
    500,
    1
  );
  const refreshMaxPins = parseRuleNumber(
    input.refresh_max_pins ?? base.refresh_max_pins,
    0,
    0
  );
  const pausedPolicy = String(input.paused_policy ?? base.paused_policy ?? 'reject');

  return {
    tier1_min_saves: minSaves,
    tier2_min_repins: tier2Repins,
    tier2_min_velocity: tier2Velocity,
    tier2_max_age_days: tier2MaxAgeDays,
    tier2_min_shares: tier2MinShares,
    tier3_fresh_days: tier3FreshDays,
    tier3_max_age_days: tier3FreshDays,
    tier3_min_saves: tier3MinSaves,
    articles_only: articlesOnly,
    exclude_product_pins: excludeProductPins,
    auto_pipeline: autoPipeline,
    master_ingest_enabled: masterIngestEnabled,
    cron_enabled: masterIngestEnabled,
    max_pages: maxPages,
    early_stop_pages: earlyStopPages,
    max_batch_pins: maxBatchPins,
    discovery_max_pages: discoveryMaxPages,
    refresh_max_pins: refreshMaxPins,
    paused_policy: pausedPolicy
  };
}
