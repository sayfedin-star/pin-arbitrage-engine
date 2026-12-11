/**
 * src/modules/newborn/settings-catalogs.mjs
 *
 * Static Catalogs, Surface Aliases, and Validation Constants for Newborn Studio (`< 500 LOC`).
 */

export const SURFACES_CATALOG = Object.freeze([
  {
    id: 'growing_trends',
    label: 'Growing Trends (90d Forecast)',
    endpoint: 'trends.pinterest.com/top_trends_filtered/ + /metrics/?predicted_days=90',
    cookie_zone: 'zero_cookie',
    guest_fallback_supported: true,
    default_enabled: true,
    default_max_pages: 1
  },
  {
    id: 'zero_query_popular',
    label: 'Zero-Query Popular / Ideas for You',
    endpoint: 'SearchTabResource/get',
    cookie_zone: 'auth_session',
    guest_fallback_supported: true,
    default_enabled: true,
    default_max_pages: 1
  },
  {
    id: 'pin_serp_capsules',
    label: 'Pin SERP + Guided Capsules',
    endpoint: 'BaseSearchResource/get (scope: "pins")',
    cookie_zone: 'auth_session',
    guest_fallback_supported: true,
    default_enabled: true,
    default_max_pages: 2
  },
  {
    id: 'fresh_boards',
    label: 'Fresh Boards Search',
    endpoint: 'BaseSearchResource/get (scope: "boards")',
    cookie_zone: 'zero_cookie',
    guest_fallback_supported: true,
    default_enabled: true,
    default_max_pages: 1
  },
  {
    id: 'board_feed',
    label: 'Fresh Board Pin Feeds',
    endpoint: 'BoardFeedResource/get + widgets.pinterest.com/v3/pidgets/boards/',
    cookie_zone: 'zero_cookie',
    guest_fallback_supported: true,
    default_enabled: false,
    default_max_pages: 2
  },
  {
    id: 'board_more_ideas',
    label: 'Board "Find more ideas"',
    endpoint: 'BoardContentRecommendationResource/get (with page-1 BoardFeedResource fallback)',
    cookie_zone: 'auth_session',
    guest_fallback_supported: false,
    default_enabled: true,
    default_max_pages: 4
  },
  {
    id: 'ideas_feeds',
    label: 'Idea Page Feed (/ideas/)',
    endpoint: 'InterestResource/get -> BaseSearchResource/get (rs: "ipsf") + Sub-Niche Auto-Pivots + BestPinsFeedAltResource fallback',
    cookie_zone: 'auth_session',
    guest_fallback_supported: true,
    default_enabled: true,
    default_max_pages: 12
  },
  {
    id: 'home_feed',
    label: 'Authenticated Home Feed',
    endpoint: 'UserHomefeedResource/get',
    cookie_zone: 'auth_session',
    guest_fallback_supported: false,
    default_enabled: false,
    default_max_pages: 5
  },
  {
    id: 'related_pin_snowball',
    label: 'Related Pins Deep Scroll',
    endpoint: 'RelatedPinFeedResource/get (SEO Pure) / RelatedModulesResource/get',
    cookie_zone: 'auth_session',
    guest_fallback_supported: false,
    default_enabled: false,
    default_max_pages: 10
  }
]);

export const CANONICAL_SURFACE_IDS = new Set(SURFACES_CATALOG.map((s) => s.id));

const SURFACE_KEY_ALIASES = new Map([
  ['growing_trends', 'growing_trends'],
  ['trends', 'growing_trends'],
  ['zero_query_popular', 'zero_query_popular'],
  ['pin_serp_capsules', 'pin_serp_capsules'],
  ['search', 'pin_serp_capsules'],
  ['fresh_boards', 'fresh_boards'],
  ['boards', 'fresh_boards'],
  ['board_feed', 'board_feed'],
  ['board_more_ideas', 'board_more_ideas'],
  ['ideas_feeds', 'ideas_feeds'],
  ['ideas', 'ideas_feeds'],
  ['idea_page', 'ideas_feeds'],
  ['home_feed', 'home_feed'],
  ['home', 'home_feed'],
  ['related_pin_snowball', 'related_pin_snowball'],
  ['related_pins', 'related_pin_snowball'],
  ['related', 'related_pin_snowball'],
  ['snowball', 'related_pin_snowball']
]);

/**
 * Canonical SSOT normalizer for Newborn surface keys & aliases (handles whitespace,
 * hyphens, case, and all official aliases such as `home` -> `home_feed`, `ideas` -> `ideas_feeds`).
 */
export function normalizeSurfaceKey(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') return null;
  const clean = rawKey.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return SURFACE_KEY_ALIASES.get(clean) || (CANONICAL_SURFACE_IDS.has(clean) ? clean : null);
}

export const VALID_UPLOAD_PROVENANCE = Object.freeze([
  'SHARE_EXTENSION_IOS',
  'SHARE_EXTENSION_ANDROID',
  'UPLOADED',
  'PINTEREST_PLATFORM',
  'CAROUSEL',
  'VIDEO',
  'IDEA_PIN',
  'BOOKMARKLET',
  'UNKNOWN'
]);

export const OFFICIAL_L1_INTERESTS = Object.freeze([
  { id: 'animals', slug: 'animals', label: 'Animals' },
  { id: 'architecture', slug: 'architecture', label: 'Architecture' },
  { id: 'art', slug: 'art', label: 'Art' },
  { id: 'beauty', slug: 'beauty', label: 'Beauty' },
  { id: 'design', slug: 'design', label: 'Design' },
  { id: 'diy-and-crafts', slug: 'diy-and-crafts', label: 'DIY & Crafts' },
  { id: 'education', slug: 'education', label: 'Education' },
  { id: 'entertainment', slug: 'entertainment', label: 'Entertainment' },
  { id: 'event-planning', slug: 'event-planning', label: 'Event Planning' },
  { id: 'finance', slug: 'finance', label: 'Finance' },
  { id: 'food-and-drink', slug: 'food-and-drink', label: 'Food & Drink' },
  { id: 'gardening', slug: 'gardening', label: 'Gardening' },
  { id: 'health', slug: 'health', label: 'Health' },
  { id: 'home-decor', slug: 'home-decor', label: 'Home Decor' },
  { id: 'mens-fashion', slug: 'mens-fashion', label: "Men's Fashion" },
  { id: 'parenting', slug: 'parenting', label: 'Parenting' },
  { id: 'quotes', slug: 'quotes', label: 'Quotes' },
  { id: 'sport', slug: 'sport', label: 'Sports' },
  { id: 'travel', slug: 'travel', label: 'Travel' },
  { id: 'vehicles', slug: 'vehicles', label: 'Vehicles' },
  { id: 'weddings', slug: 'weddings', label: 'Weddings' },
  { id: 'womens-fashion', slug: 'womens-fashion', label: "Women's Fashion" }
]);

export const SUPPORTED_TREND_TYPES = Object.freeze(['growing', 'seasonal', 'monthly', 'yearly']);

export const SUPPORTED_TREND_COUNTRIES = Object.freeze([
  { code: 'US', label: 'United States (US)' },
  { code: 'GB', label: 'United Kingdom (GB)' },
  { code: 'CA', label: 'Canada (CA)' },
  { code: 'AU', label: 'Australia (AU)' },
  { code: 'DE', label: 'Germany (DE)' },
  { code: 'FR', label: 'France (FR)' },
  { code: 'ES', label: 'Spain (ES)' },
  { code: 'IT', label: 'Italy (IT)' },
  { code: 'BR', label: 'Brazil (BR)' },
  { code: 'MX', label: 'Mexico (MX)' },
  { code: 'JP', label: 'Japan (JP)' },
  { code: 'IN', label: 'India (IN)' }
]);

export const VALID_L1_INTEREST_SLUGS = new Set(OFFICIAL_L1_INTERESTS.map((i) => i.slug));
export const VALID_PROVENANCE_SET = new Set(VALID_UPLOAD_PROVENANCE);
export const AGE_PRESET_TO_DAYS = Object.freeze({ '7d': 7, '14d': 14, '30d': 30, '60d': 60, '90d': 90 });
export const CADENCE_TO_MINUTES = Object.freeze({
  once: 0,
  hourly: 60,
  every_3h: 180,
  every_6h: 360,
  every_12h: 720,
  daily: 1440,
  every_7d: 10080,
  every_10d: 14400,
  every_14d: 20160,
  every_30d: 43200
});
export const VALID_AI_POLICIES = new Set(['exclude', 'include', 'only']);
export const VALID_LINKLESS_MODES = new Set(['off', 'boost', 'only']);
export const SURFACE_TARGET_PIN_CAPS = Object.freeze({
  pin_serp_capsules: { min: 10, max: 1000 },
  ideas_feeds: { min: 10, max: 1000 },
  home_feed: { min: 10, max: 2000 },
  related_pin_snowball: { min: 10, max: 2000 }
});

export const DEFAULT_NEWBORN_SETTINGS = Object.freeze({
  schema_version: 2,
  discovery: {
    country: 'US',
    default_l1_interest: 'all',
    max_board_age_days: 90,
    max_queries_per_run: 25,
    guest_only_discovery: false,
    related_engine_mode: 'seo_pure',
    surfaces: {
      growing_trends: { enabled: true, max_pages: 1, limit: 50 },
      zero_query_popular: { enabled: true, max_pages: 1 },
      pin_serp_capsules: { enabled: true, max_pages: 20, page_size: 25, target_pins: 500 },
      fresh_boards: { enabled: true, max_pages: 2, max_boards_to_expand: 10, max_boards: 10, target_pins_per_board: 100 },
      board_feed: { enabled: false, max_pages: 2, page_size: 250, target_pins_per_board: 100 },
      board_more_ideas: { enabled: true, max_pages: 4, page_size: 25, target_pins_per_board: 100 },
      ideas_feeds: { enabled: true, max_pages: 12, page_size: 25, target_pins: 250, max_interests_per_run: 3 },
      home_feed: { enabled: false, max_pages: 5, page_size: 50, target_pins: 250 },
      related_pin_snowball: { enabled: false, max_pages: 10, page_size: 25, target_pins: 300 }
    },
    snowball: { enabled: false, max_hops: 1, seed_cap: 10, min_seed_golden_score: 50 },
    hydration: {
      enable_pidgets_pretriage: true,
      max_pin_hydrations_per_run: 500,
      auto_fetch_accounts: false,
      max_user_hydrations_per_run: 50
    }
  },
  qualification: {
    age_window_preset: '30d',
    min_age_days: 0,
    max_age_days: 30,
    min_repin_count: 1500,
    min_save_count: 0,
    min_repin_per_day: 0,
    min_save_per_day: 0,
    min_shares: 0,
    min_comments: 0,
    min_reactions: 0,
    resolve_root_pin: false,
    max_creator_followers: 25000,
    enforce_max_followers_filter: false,
    provenance: {
      allowed_sources: [...VALID_UPLOAD_PROVENANCE],
      excluded_sources: [],
      ai_disclosure_policy: 'include',
      exclude_products: false,
      exclude_videos: false
    },
    linkless_vacuum: { mode: 'boost', linkless_vacuum_only: false, score_boost: 12 }
  },
  automation: {
    auto_track_enabled: false,
    schedule: {
      cadence: 'every_10d',
      interval_minutes: 14400,
      watchlist_poll_interval_minutes: 1440,
      target_window_utc: { start_hour: 0, end_hour: 23 },
      cooldown_minutes: 60,
      last_discovery_run_at: null,
      last_watchlist_poll_at: null
    },
    pin_promotion_rules: {
      watchlist_thresholds: {
        min_repins: 20, min_saves: 0, min_repin_per_day: 0, min_save_per_day: 0, max_age_days: 30, min_golden_score: 50
      },
      promote_thresholds: {
        min_repins: 50, min_saves: 0, min_repin_per_day: 0, min_save_per_day: 0, max_age_days: 30, min_golden_score: 65, min_consecutive_days: 2
      },
      destinations: {
        stage_to_watchlist: true,
        promote_to_daily_ssot: true,
        promote_to_campaign_folder_id: null,
        promote_top_annotation_as_keyword: false,
        promote_to_cluster_seeds: false
      }
    }
  }
});
