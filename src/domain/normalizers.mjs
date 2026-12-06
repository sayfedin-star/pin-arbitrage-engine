/**
 * Domain Pure Normalizers & Qualification Predicates (`src/domain/normalizers.mjs`)
 *
 * Layer-0 pure leaf (zero internal imports) housing cross-domain normalizers:
 * - Single-pass HTML entity decoder (`decodeHtmlEntities`)
 * - Canonical Pinterest creation method normalizer (`normalizeCanonicalCreationMethod`)
 * - Pinterest username & reserved path normalization (`normalizePinterestUsername`, `RESERVED_PINTEREST_PATHS`)
 * - Dead zero/one creator predicate (`isDeadZeroOrOneCreator`)
 * - 3-tier Pin Qualification Rules SSOT (`resolveQualificationRules`, `qualifyPin`, `isPinQualified`)
 */

const HTML_NAMED_ENTITIES = Object.freeze(Object.assign(Object.create(null), {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201D',
  ldquo: '\u201C',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122'
}));

/**
 * Safe primitive-to-string coercion that never throws TypeError on hostile objects
 * (`{ toString: 1, valueOf: 1 }`, throwing `Symbol.toPrimitive`) and never emits `"[object Object]"`.
 */
export function toSafePrimitiveString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}

/**
 * Single-pass, safe HTML entity decoder (never double-decodes `&amp;lt;`).
 * Supports decimal/hex numeric entities with strict Unicode scalar bounds and common named entities.
 */
export function decodeHtmlEntities(value) {
  const str = toSafePrimitiveString(value);
  if (!str || !str.includes('&')) return str;
  return str.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, named) => {
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }
    if (named !== undefined) {
      const mapped = HTML_NAMED_ENTITIES[named.toLowerCase()];
      if (mapped !== undefined) return mapped;
    }
    return match;
  });
}

/**
 * Normalizes Pinterest creation methods to canonical slugs, eliminating synthetic
 * `'organic_pin'` and decoupling hydration state (`is_hydrated`) from creation provenance.
 */
export function normalizeCanonicalCreationMethod(raw, { isHydrated = false } = {}) {
  const trimmed = toSafePrimitiveString(raw).trim();
  const lower = trimmed.toLowerCase();
  if (!lower || lower === 'organic_pin' || lower === 'unhydrated_stub') {
    return isHydrated ? 'pinterest_platform' : null;
  }
  if (lower === 'pinterest_platform') {
    return 'pinterest_platform';
  }
  return trimmed;
}

export const RESERVED_PINTEREST_PATHS = new Set([
  'pin', 'pins', 'search', 'ideas', 'today', 'settings', 'about',
  'business', 'blog', 'help', 'password', 'login', 'signup',
  'explore', 'categories', 'news', 'shop', 'topics', 'notifications',
  'messages', 'edit', 'following', 'followers', 'analytics',
  'board-idea', 'board-ideas', 'domains', 'folders', 'folder',
  'campaign-folders', 'discovery', 'board', 'boards', 'feed',
  'newborn'
]);

/**
 * Normalize Pinterest handle or full URL to clean lowercase username.
 */
export function normalizePinterestUsername(input) {
  let str = toSafePrimitiveString(input).trim();
  if (!str) return '';
  try {
    if (str.startsWith('http://') || str.startsWith('https://')) {
      const url = new URL(str);
      if (/(?:^|\.)pinterest\.[a-z.]+$/i.test(url.hostname)) {
        const parts = url.pathname.split('/').filter(Boolean);
        if (parts.length > 0) {
          const candidate = parts[0].replace(/^@+/, '').toLowerCase().trim();
          if (RESERVED_PINTEREST_PATHS.has(candidate)) return '';
          if (/^[a-z0-9_.-]{3,64}$/.test(candidate)) return candidate;
          return '';
        }
      }
    }
  } catch (_) {}

  str = str.replace(/^(?:https?:\/\/)?(?:[a-z0-9_-]+\.)?pinterest\.[a-z.]+\/+/i, '');
  const candidate = str.split('?')[0].split('#')[0].split('/')[0].replace(/^@+/, '').trim().toLowerCase();
  if (RESERVED_PINTEREST_PATHS.has(candidate)) return '';
  if (/^[a-z0-9_.-]{3,64}$/.test(candidate)) return candidate;
  return '';
}

/**
 * Pure canonical predicate identifying permanently dead creator accounts
 * whose Pinterest telemetry resolves to (Total Audience = 0, Impressions = 0)
 * OR (Total Audience = 1, Impressions = 1).
 *
 * Zero exemptions (`account_type` / `own` / `my_account` / `system` are retired).
 * Strictly preserves:
 *  - Explicitly unsynced profiles (`is_synced === false`)
 *  - Asymmetric profiles with real impressions or audience (e.g. 1/424208, 1/47, 1/0)
 */
export function isDeadZeroOrOneCreator({
  monthly_reach = 0,
  profile_views = 0,
  is_synced = true
} = {}) {
  if (is_synced === false) return false;

  const reach = Number(monthly_reach ?? 0);
  const views = Number(profile_views ?? 0);
  if (!Number.isFinite(reach) || !Number.isFinite(views)) return false;

  return (reach === 0 && views === 0) || (reach === 1 && views === 1);
}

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

const DEFAULT_QUALIFICATION_RULES = {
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

/**
 * Pure qualification filter function implementing the 3-Tier OR criteria.
 */
export function qualifyPin(pin, rules = DEFAULT_QUALIFICATION_RULES) {
  if (!rules || rules.master_ingest_enabled === false) {
    return { qualified: false, matchedTier: null };
  }

  const resolved = resolveQualificationRules(rules, {
    deriveTiersFromSaves: true,
    defaultArticlesOnly: false
  });

  if ((resolved.articles_only === true || resolved.exclude_product_pins === true) && Boolean(pin.is_product)) {
    return { qualified: false, matchedTier: null };
  }

  const saves = Number(pin.saves ?? pin.save_count ?? 0);
  const repins = Number(pin.repins ?? pin.repin_count ?? 0);
  let ageDays = (pin.age_days !== undefined && pin.age_days !== null) ? Number(pin.age_days) : NaN;
  if (isNaN(ageDays)) {
    const rawDate = pin.created_at_pinterest || pin.created_at;
    if (rawDate) {
      const ms = Date.now() - new Date(rawDate).getTime();
      if (Number.isFinite(ms) && ms >= 0) {
        ageDays = Math.max(0.1, ms / (1000 * 60 * 60 * 24));
      }
    }
  }

  const minSaves = resolved.tier1_min_saves;
  if (saves >= minSaves) {
    return { qualified: true, matchedTier: 'tier1' };
  }

  const minVelocity = resolved.tier2_min_velocity;
  const maxVelocityAge = resolved.tier2_max_age_days;
  const minRepins = resolved.tier2_min_repins;
  const explicitVel = pin.velocity != null && pin.velocity !== '' && Number.isFinite(Number(pin.velocity))
    ? Number(pin.velocity)
    : (pin.daily_save_velocity != null && pin.daily_save_velocity !== '' && Number.isFinite(Number(pin.daily_save_velocity))
      ? Number(pin.daily_save_velocity)
      : null);
  const pinVelocity = explicitVel !== null
    ? explicitVel
    : (!isNaN(ageDays) && ageDays > 0 ? (saves / ageDays) : 0);
  const allowVelocityFallback = Boolean(minSaves <= 100 && minVelocity <= 3.5);
  const matchesVelocity = pinVelocity >= minVelocity || (allowVelocityFallback && saves >= 50 && pinVelocity >= 2.0);
  if (
    repins >= minRepins ||
    (!isNaN(ageDays) && ageDays > 0 && ageDays <= maxVelocityAge && matchesVelocity)
  ) {
    return { qualified: true, matchedTier: 'tier2' };
  }

  const maxFreshDays = resolved.tier3_max_age_days;
  const freshMinSaves = resolved.tier3_min_saves;
  if (!isNaN(ageDays) && ageDays !== null && ageDays >= 0 && ageDays <= maxFreshDays && saves >= freshMinSaves) {
    return { qualified: true, matchedTier: 'tier3' };
  }

  return { qualified: false, matchedTier: null };
}

const ORGANIC_LINKLESS_DOMAIN_SET = new Set([
  'uploaded by user',
  'uploaded-by-user',
  'uploaded by pinner',
  'organic',
  'none',
  'null',
  'undefined',
  'unknown',
  'n/a',
  'localhost'
]);

const PINTEREST_INTERNAL_HOST_RE = /(?:^|\.)(?:pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$/i;
const IMAGE_SIG_HEX_RE = /^[0-9a-f]{32}$/i;
const IMAGE_SIG_FROM_URL_RE = /\/([0-9a-f]{32})(?:--[^/?#.]+)?(?:\.[a-z0-9]+)+(?:[?#]|$)/i;

/**
 * Returns true when `rawDomain` is empty, one of Pinterest's organic/linkless placeholders
 * (`Uploaded by user`, `uploaded-by-user`, `uploaded by pinner`, `organic`, etc.),
 * or a Pinterest internal host (`pinterest.*`, `pinimg.*`, `pin.it`).
 */
export function isOrganicLinklessDomain(rawDomain) {
  const raw = toSafePrimitiveString(rawDomain).trim().toLowerCase();
  if (!raw || ORGANIC_LINKLESS_DOMAIN_SET.has(raw)) return true;
  const host = raw
    .replace(/^https?:\/\//, '')
    .split(/[/?#:]/)[0]
    .replace(/\.+$/, '')
    .replace(/^www\./, '')
    .trim();
  if (!host || ORGANIC_LINKLESS_DOMAIN_SET.has(host)) return true;
  return PINTEREST_INTERNAL_HOST_RE.test(host);
}

/**
 * Authoritative JS-side mirror of `pae_sync_clean_domain()` for `is_linkless`.
 * A real non-empty external `destination_url` or non-organic external domain is NEVER linkless;
 * an absent/invalid/Pinterest-internal `destination_url` paired with an empty/organic/internal domain IS linkless.
 */
export function deriveIsLinkless({
  domain = '',
  destination_url = '',
  destinationUrl = ''
} = {}) {
  const dest = toSafePrimitiveString(destination_url || destinationUrl).trim();
  const destMatch = dest.match(/^https?:\/\/(?:www\.)?([^/?#:\s]+)/i);
  if (destMatch && destMatch[1] && !isOrganicLinklessDomain(destMatch[1])) {
    return false;
  }
  const cleanDom = toSafePrimitiveString(domain).trim();
  if (cleanDom && !isOrganicLinklessDomain(cleanDom)) {
    return false;
  }
  return true;
}

/**
 * Extracts a canonical lowercase 32-hex Pinterest `image_signature` from explicit fields first,
 * then falls back to parsing `i.pinimg.com/.../<32-hex>[--slug][.<frame>].<ext>` URLs so every pin
 * (images, video thumbnails, and SEO-slugged CDN paths) has a deterministic signature matching `chk_ksgu_image_sig`.
 */
export function extractImageSignature(rawPinOrUrl, fallbackImageUrl = '') {
  if (typeof rawPinOrUrl === 'string') {
    const trimmed = rawPinOrUrl.trim();
    if (IMAGE_SIG_HEX_RE.test(trimmed)) return trimmed.toLowerCase();
    const urlMatch = trimmed.match(IMAGE_SIG_FROM_URL_RE);
    if (urlMatch) return urlMatch[1].toLowerCase();
  } else if (rawPinOrUrl && typeof rawPinOrUrl === 'object') {
    const explicit = toSafePrimitiveString(rawPinOrUrl.image_signature || rawPinOrUrl.imageSignature).trim();
    if (IMAGE_SIG_HEX_RE.test(explicit)) return explicit.toLowerCase();
    const explicitUrlMatch = explicit ? explicit.match(IMAGE_SIG_FROM_URL_RE) : null;
    if (explicitUrlMatch) return explicitUrlMatch[1].toLowerCase();
    const urlCandidates = [
      fallbackImageUrl,
      rawPinOrUrl.image_url,
      rawPinOrUrl.imageUrl,
      rawPinOrUrl.images?.orig?.url,
      rawPinOrUrl.images_orig?.url,
      rawPinOrUrl.images?.['736x']?.url,
      rawPinOrUrl.images?.['564x']?.url,
      rawPinOrUrl.images?.['474x']?.url,
      rawPinOrUrl.images?.['236x']?.url,
      rawPinOrUrl.image_large_url,
      rawPinOrUrl.image
    ];
    for (const candidate of urlCandidates) {
      const s = toSafePrimitiveString(candidate).trim();
      if (!s) continue;
      if (IMAGE_SIG_HEX_RE.test(s)) return s.toLowerCase();
      const m = s.match(IMAGE_SIG_FROM_URL_RE);
      if (m) return m[1].toLowerCase();
    }
  }
  const fb = toSafePrimitiveString(fallbackImageUrl).trim();
  if (fb) {
    if (IMAGE_SIG_HEX_RE.test(fb)) return fb.toLowerCase();
    const m = fb.match(IMAGE_SIG_FROM_URL_RE);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

export function isPinQualified(pin, rules) {
  const res = qualifyPin(pin, rules);
  return typeof res === 'boolean' ? res : Boolean(res?.qualified);
}
