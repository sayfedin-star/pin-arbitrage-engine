/**
 * src/modules/newborn/settings-defaults.mjs
 *
 * Layer-4a Newborn Settings Defaults, Pure Normalizers & Automation Schedule Evaluator (`< 500 LOC`).
 * Enforces Search, Idea Page, Boards, and Related Pins enabled by default; Home Feed disabled by default;
 * synchronizes `surfaces.related_pin_snowball.enabled` <-> `snowball.enabled` to prevent surface deadlock.
 */

import {
  SURFACES_CATALOG,
  CANONICAL_SURFACE_IDS,
  SURFACE_KEY_ALIASES,
  VALID_UPLOAD_PROVENANCE,
  OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES,
  SUPPORTED_TREND_COUNTRIES,
  VALID_L1_INTEREST_SLUGS,
  VALID_PROVENANCE_SET,
  AGE_PRESET_TO_DAYS,
  CADENCE_TO_MINUTES,
  VALID_AI_POLICIES,
  VALID_LINKLESS_MODES,
  SURFACE_TARGET_PIN_CAPS
} from './settings-catalogs.mjs';

export {
  SURFACES_CATALOG,
  VALID_UPLOAD_PROVENANCE,
  OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES,
  SUPPORTED_TREND_COUNTRIES
};

export const DEFAULT_NEWBORN_SETTINGS = Object.freeze({
  schema_version: 2,
  discovery: {
    country: 'US',
    default_l1_interest: 'all',
    max_board_age_days: 90,
    max_queries_per_run: 25,
    surfaces: {
      growing_trends: { enabled: true, max_pages: 1, limit: 50 },
      zero_query_popular: { enabled: true, max_pages: 1 },
      pin_serp_capsules: { enabled: true, max_pages: 10, page_size: 50, target_pins: 500 },
      fresh_boards: { enabled: true, max_pages: 2, max_boards_to_expand: 10, max_boards: 10, target_pins_per_board: 100 },
      board_feed: { enabled: false, max_pages: 2, page_size: 100, target_pins_per_board: 100 },
      board_more_ideas: { enabled: true, max_pages: 4, page_size: 25, target_pins_per_board: 100 },
      ideas_feeds: { enabled: true, max_pages: 5, page_size: 50, target_pins: 250, max_interests_per_run: 3 },
      home_feed: { enabled: false, max_pages: 5, page_size: 50, target_pins: 250 },
      related_pin_snowball: { enabled: true, max_pages: 10, page_size: 30, target_pins: 300 }
    },
    snowball: { enabled: true, max_hops: 1, seed_cap: 10, min_seed_golden_score: 50 },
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
    min_repin_count: 20,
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
      cadence: 'every_6h',
      interval_minutes: 360,
      watchlist_poll_interval_minutes: 720,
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

function clampNum(val, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function clampInt(val, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Math.round(clampNum(val, fallback, min, max));
}

export function cleanBool(val, fallback) {
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  if (typeof val === 'number') return val !== 0;
  return fallback;
}

export function cleanNullablePositiveInt(val, fallback = null) {
  if (val === undefined) return fallback;
  if (val === null || val === '' || val === 0 || val === '0' || val === 'null') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

export function cleanIsoOrNull(val, fallback = null) {
  if (val === undefined) return fallback;
  if (val === null || val === '') return null;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
}

function normalizeSurfaceKey(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') return null;
  const clean = rawKey.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return SURFACE_KEY_ALIASES.get(clean) || (CANONICAL_SURFACE_IDS.has(clean) ? clean : null);
}

function normalizeProvenanceArray(rawList, fallbackList) {
  if (!Array.isArray(rawList)) return [...fallbackList];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const clean = String(item || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (VALID_PROVENANCE_SET.has(clean) && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Deep-merges and normalizes any partial settings patch onto base settings.
 * Synchronizes `surfaces.related_pin_snowball.enabled` with `snowball.enabled` so neither can deadlock the other.
 */
export function normalizeNewbornSettings(patch = {}, base = DEFAULT_NEWBORN_SETTINGS) {
  const safeBase = base && typeof base === 'object' ? base : DEFAULT_NEWBORN_SETTINGS;
  const safePatch = patch && typeof patch === 'object' ? patch : {};

  const baseDisc = safeBase.discovery || DEFAULT_NEWBORN_SETTINGS.discovery;
  const patchDisc = safePatch.discovery && typeof safePatch.discovery === 'object' ? safePatch.discovery : {};
  const baseSurfaces = baseDisc.surfaces || DEFAULT_NEWBORN_SETTINGS.discovery.surfaces;
  const rawPatchSurfaces = patchDisc.surfaces && typeof patchDisc.surfaces === 'object' ? patchDisc.surfaces : {};
  const mappedPatchSurfaces = {};

  for (const [k, v] of Object.entries(rawPatchSurfaces)) {
    const canon = normalizeSurfaceKey(k);
    if (canon) {
      mappedPatchSurfaces[canon] = typeof v === 'boolean' ? { enabled: v } : (v && typeof v === 'object' ? v : {});
    }
  }
  if (Array.isArray(patchDisc.enabled_surfaces)) {
    const enabledSet = new Set(patchDisc.enabled_surfaces.map(normalizeSurfaceKey).filter(Boolean));
    for (const id of CANONICAL_SURFACE_IDS) {
      mappedPatchSurfaces[id] = { ...(mappedPatchSurfaces[id] || {}), enabled: enabledSet.has(id) };
    }
  }

  const normalizedSurfaces = {};
  for (const cat of SURFACES_CATALOG) {
    const id = cat.id;
    const defSurf = DEFAULT_NEWBORN_SETTINGS.discovery.surfaces[id];
    const curSurf = baseSurfaces[id] || defSurf;
    const pSurf = mappedPatchSurfaces[id] || {};
    const entry = {
      enabled: cleanBool(pSurf.enabled, cleanBool(curSurf.enabled, defSurf.enabled)),
      max_pages: clampInt(pSurf.max_pages ?? pSurf.pages ?? pSurf.depth, curSurf.max_pages ?? defSurf.max_pages, 1, 200)
    };
    if (defSurf.limit !== undefined) entry.limit = clampInt(pSurf.limit, curSurf.limit ?? defSurf.limit, 5, 200);
    if (defSurf.page_size !== undefined) entry.page_size = clampInt(pSurf.page_size, curSurf.page_size ?? defSurf.page_size, 10, 100);
    if (defSurf.target_pins !== undefined) {
      const cap = SURFACE_TARGET_PIN_CAPS[id] || { min: 25, max: 5000 };
      entry.target_pins = clampInt(pSurf.target_pins ?? pSurf.scroll_target ?? pSurf.max_pins, curSurf.target_pins ?? defSurf.target_pins, cap.min, cap.max);
    }
    if (defSurf.target_pins_per_board !== undefined) {
      entry.target_pins_per_board = clampInt(pSurf.target_pins_per_board ?? pSurf.pins_per_board ?? pSurf.target_pins, curSurf.target_pins_per_board ?? defSurf.target_pins_per_board, 25, 1000);
    }
    if (defSurf.max_boards_to_expand !== undefined) {
      const clampedBoards = clampInt(pSurf.max_boards_to_expand ?? pSurf.max_boards, curSurf.max_boards_to_expand ?? curSurf.max_boards ?? defSurf.max_boards_to_expand, 1, 50);
      entry.max_boards_to_expand = clampedBoards;
      entry.max_boards = clampedBoards;
    }
    if (defSurf.max_interests_per_run !== undefined) {
      entry.max_interests_per_run = clampInt(pSurf.max_interests_per_run, curSurf.max_interests_per_run ?? defSurf.max_interests_per_run, 1, 30);
    }
    normalizedSurfaces[id] = entry;
  }

  if (mappedPatchSurfaces.fresh_boards?.target_pins_per_board !== undefined && mappedPatchSurfaces.board_more_ideas?.target_pins_per_board === undefined) {
    normalizedSurfaces.board_more_ideas.target_pins_per_board = normalizedSurfaces.fresh_boards.target_pins_per_board;
    normalizedSurfaces.board_more_ideas.max_pages = Math.max(1, Math.min(40, Math.ceil(normalizedSurfaces.fresh_boards.target_pins_per_board / 25)));
  } else if (mappedPatchSurfaces.board_more_ideas?.target_pins_per_board !== undefined && mappedPatchSurfaces.fresh_boards?.target_pins_per_board === undefined) {
    normalizedSurfaces.fresh_boards.target_pins_per_board = normalizedSurfaces.board_more_ideas.target_pins_per_board;
  }
  if (mappedPatchSurfaces.board_more_ideas?.max_pages === undefined && (mappedPatchSurfaces.board_more_ideas?.target_pins_per_board !== undefined || mappedPatchSurfaces.fresh_boards?.target_pins_per_board !== undefined)) {
    normalizedSurfaces.board_more_ideas.max_pages = Math.max(1, Math.min(40, Math.ceil((normalizedSurfaces.board_more_ideas.target_pins_per_board || 100) / 25)));
  }
  if (mappedPatchSurfaces.fresh_boards?.target_pins_per_board !== undefined && mappedPatchSurfaces.board_feed?.target_pins_per_board === undefined) {
    normalizedSurfaces.board_feed.target_pins_per_board = normalizedSurfaces.fresh_boards.target_pins_per_board;
    normalizedSurfaces.board_feed.max_pages = Math.max(normalizedSurfaces.board_feed.max_pages, Math.min(20, Math.ceil(normalizedSurfaces.fresh_boards.target_pins_per_board / 100)));
  }

  const baseSnow = baseDisc.snowball || DEFAULT_NEWBORN_SETTINGS.discovery.snowball;
  const patchSnow = patchDisc.snowball && typeof patchDisc.snowball === 'object' ? patchDisc.snowball : {};
  const explicitSnowBool = patchSnow.enabled !== undefined ? cleanBool(patchSnow.enabled, true) : undefined;
  const explicitRelBool = mappedPatchSurfaces.related_pin_snowball?.enabled !== undefined
    ? cleanBool(mappedPatchSurfaces.related_pin_snowball.enabled, true)
    : undefined;

  let syncedRelatedEnabled;
  if (explicitRelBool !== undefined && explicitSnowBool !== undefined) syncedRelatedEnabled = explicitRelBool && explicitSnowBool;
  else if (explicitRelBool !== undefined) syncedRelatedEnabled = explicitRelBool;
  else if (explicitSnowBool !== undefined) syncedRelatedEnabled = explicitSnowBool;
  else syncedRelatedEnabled = cleanBool(normalizedSurfaces.related_pin_snowball.enabled, cleanBool(baseSnow.enabled, true));
  normalizedSurfaces.related_pin_snowball.enabled = syncedRelatedEnabled;

  let snowballMaxHops = clampInt(patchSnow.max_hops ?? patchSnow.hops, baseSnow.max_hops ?? 1, 0, 5);
  if (syncedRelatedEnabled && snowballMaxHops === 0 && patchSnow.max_hops === undefined && patchSnow.hops === undefined) {
    snowballMaxHops = 1;
  }

  const baseHyd = baseDisc.hydration || DEFAULT_NEWBORN_SETTINGS.discovery.hydration;
  const patchHyd = patchDisc.hydration && typeof patchDisc.hydration === 'object' ? patchDisc.hydration : {};
  const countryRaw = String(patchDisc.country ?? baseDisc.country ?? 'US').trim().toUpperCase();
  const country = /^[A-Z]{2}$/.test(countryRaw) ? countryRaw : 'US';
  const rawL1Interest = String(patchDisc.default_l1_interest ?? patchDisc.l1_interest ?? baseDisc.default_l1_interest ?? 'all').trim().toLowerCase().replace(/_/g, '-');
  const defaultL1Interest = VALID_L1_INTEREST_SLUGS.has(rawL1Interest) ? rawL1Interest : 'all';

  const baseQual = safeBase.qualification || DEFAULT_NEWBORN_SETTINGS.qualification;
  const patchQual = safePatch.qualification && typeof safePatch.qualification === 'object' ? safePatch.qualification : {};
  let agePreset = String(patchQual.age_window_preset ?? baseQual.age_window_preset ?? '30d').trim().toLowerCase();
  if (!AGE_PRESET_TO_DAYS[agePreset] && agePreset !== 'custom') agePreset = '30d';

  const rawPatchMaxAge = patchQual.max_age_days !== undefined ? patchQual.max_age_days : patchQual.max_pin_age_days;
  let maxAgeDays;
  if (patchQual.age_window_preset !== undefined && AGE_PRESET_TO_DAYS[agePreset] && rawPatchMaxAge === undefined) {
    maxAgeDays = AGE_PRESET_TO_DAYS[agePreset];
  } else if (rawPatchMaxAge !== undefined) {
    maxAgeDays = clampNum(rawPatchMaxAge, baseQual.max_age_days ?? 30, 0.5, 3650);
    if (patchQual.age_window_preset === undefined) {
      const matchedPreset = Object.entries(AGE_PRESET_TO_DAYS).find(([, days]) => days === maxAgeDays);
      agePreset = matchedPreset ? matchedPreset[0] : 'custom';
    }
  } else {
    maxAgeDays = AGE_PRESET_TO_DAYS[agePreset] ?? clampNum(baseQual.max_age_days, 30, 0.5, 3650);
  }
  const minAgeDays = Math.min(maxAgeDays, clampNum(patchQual.min_age_days, baseQual.min_age_days ?? 0, 0, 3650));

  const baseProv = baseQual.provenance || DEFAULT_NEWBORN_SETTINGS.qualification.provenance;
  const patchProv = patchQual.provenance && typeof patchQual.provenance === 'object' ? patchQual.provenance : {};
  const allowedSources = patchProv.allowed_sources !== undefined
    ? normalizeProvenanceArray(patchProv.allowed_sources, baseProv.allowed_sources || VALID_UPLOAD_PROVENANCE)
    : normalizeProvenanceArray(baseProv.allowed_sources, VALID_UPLOAD_PROVENANCE);
  const excludedSources = patchProv.excluded_sources !== undefined
    ? normalizeProvenanceArray(patchProv.excluded_sources, [])
    : normalizeProvenanceArray(baseProv.excluded_sources || [], []);
  const rawAiPolicy = String(patchProv.ai_disclosure_policy ?? baseProv.ai_disclosure_policy ?? 'include').trim().toLowerCase();
  const aiDisclosurePolicy = VALID_AI_POLICIES.has(rawAiPolicy) ? rawAiPolicy : 'include';

  const baseVacuum = baseQual.linkless_vacuum || DEFAULT_NEWBORN_SETTINGS.qualification.linkless_vacuum;
  const patchVacuum = patchQual.linkless_vacuum && typeof patchQual.linkless_vacuum === 'object' ? patchQual.linkless_vacuum : {};
  let vacuumMode = String(patchVacuum.mode ?? baseVacuum.mode ?? 'boost').trim().toLowerCase();
  if (!VALID_LINKLESS_MODES.has(vacuumMode)) vacuumMode = 'boost';
  const explicitLinklessOnly = patchVacuum.linkless_vacuum_only ?? patchQual.linkless_vacuum_only;
  if (explicitLinklessOnly !== undefined && patchVacuum.mode === undefined) {
    vacuumMode = cleanBool(explicitLinklessOnly, false) ? 'only' : (vacuumMode === 'only' ? 'boost' : vacuumMode);
  }

  const baseAuto = safeBase.automation || DEFAULT_NEWBORN_SETTINGS.automation;
  const patchAuto = safePatch.automation && typeof safePatch.automation === 'object' ? safePatch.automation : {};
  const baseSched = baseAuto.schedule || DEFAULT_NEWBORN_SETTINGS.automation.schedule;
  const patchSched = patchAuto.schedule && typeof patchAuto.schedule === 'object' ? patchAuto.schedule : {};
  let cadence = String(patchSched.cadence ?? baseSched.cadence ?? 'every_6h').trim().toLowerCase();
  if (!CADENCE_TO_MINUTES[cadence] && cadence !== 'custom') cadence = 'every_6h';

  let intervalMinutes;
  if (patchSched.cadence !== undefined && CADENCE_TO_MINUTES[cadence] && patchSched.interval_minutes === undefined) {
    intervalMinutes = CADENCE_TO_MINUTES[cadence];
  } else if (patchSched.interval_minutes !== undefined) {
    intervalMinutes = clampInt(patchSched.interval_minutes, baseSched.interval_minutes ?? 360, 15, 10080);
    if (patchSched.cadence === undefined) {
      const matchedCadence = Object.entries(CADENCE_TO_MINUTES).find(([, mins]) => mins === intervalMinutes);
      cadence = matchedCadence ? matchedCadence[0] : 'custom';
    }
  } else {
    intervalMinutes = CADENCE_TO_MINUTES[cadence] ?? clampInt(baseSched.interval_minutes, 360, 15, 10080);
  }

  const baseWin = baseSched.target_window_utc || { start_hour: 0, end_hour: 23 };
  const patchWin = patchSched.target_window_utc && typeof patchSched.target_window_utc === 'object' ? patchSched.target_window_utc : {};
  const basePinPromo = baseAuto.pin_promotion_rules || DEFAULT_NEWBORN_SETTINGS.automation.pin_promotion_rules;
  const patchPinPromo = patchAuto.pin_promotion_rules && typeof patchAuto.pin_promotion_rules === 'object' ? patchAuto.pin_promotion_rules : {};
  const baseWatchThresh = basePinPromo.watchlist_thresholds || DEFAULT_NEWBORN_SETTINGS.automation.pin_promotion_rules.watchlist_thresholds;
  const patchWatchThresh = patchPinPromo.watchlist_thresholds && typeof patchPinPromo.watchlist_thresholds === 'object' ? patchPinPromo.watchlist_thresholds : {};
  const basePromoThresh = basePinPromo.promote_thresholds || DEFAULT_NEWBORN_SETTINGS.automation.pin_promotion_rules.promote_thresholds;
  const patchPromoThresh = patchPinPromo.promote_thresholds && typeof patchPinPromo.promote_thresholds === 'object' ? patchPinPromo.promote_thresholds : {};
  const baseDest = basePinPromo.destinations || DEFAULT_NEWBORN_SETTINGS.automation.pin_promotion_rules.destinations;
  const patchDest = patchPinPromo.destinations && typeof patchPinPromo.destinations === 'object' ? patchPinPromo.destinations : {};

  return {
    schema_version: 2,
    discovery: {
      country,
      default_l1_interest: defaultL1Interest,
      max_board_age_days: clampInt(patchDisc.max_board_age_days, baseDisc.max_board_age_days ?? 90, 1, 365),
      max_queries_per_run: clampInt(patchDisc.max_queries_per_run, baseDisc.max_queries_per_run ?? 25, 1, 100),
      surfaces: normalizedSurfaces,
      snowball: {
        enabled: syncedRelatedEnabled,
        max_hops: snowballMaxHops,
        seed_cap: clampInt(patchSnow.seed_cap, baseSnow.seed_cap ?? 10, 1, 100),
        min_seed_golden_score: clampNum(patchSnow.min_seed_golden_score, baseSnow.min_seed_golden_score ?? 50, 0, 100)
      },
      hydration: {
        enable_pidgets_pretriage: cleanBool(patchHyd.enable_pidgets_pretriage, cleanBool(baseHyd.enable_pidgets_pretriage, true)),
        max_pin_hydrations_per_run: clampInt(patchHyd.max_pin_hydrations_per_run, baseHyd.max_pin_hydrations_per_run ?? 500, 5, 5000),
        auto_fetch_accounts: cleanBool(patchHyd.auto_fetch_accounts, cleanBool(baseHyd.auto_fetch_accounts, false)),
        max_user_hydrations_per_run: clampInt(patchHyd.max_user_hydrations_per_run, baseHyd.max_user_hydrations_per_run ?? 50, 0, 100)
      }
    },
    qualification: {
      age_window_preset: agePreset,
      min_age_days: minAgeDays,
      max_age_days: maxAgeDays,
      min_repin_count: clampInt(patchQual.min_repin_count, baseQual.min_repin_count ?? 20, 0, 10000000),
      min_save_count: clampInt(patchQual.min_save_count, baseQual.min_save_count ?? 0, 0, 10000000),
      min_repin_per_day: clampNum(patchQual.min_repin_per_day, baseQual.min_repin_per_day ?? 0, 0, 100000),
      min_save_per_day: clampNum(patchQual.min_save_per_day, baseQual.min_save_per_day ?? 0, 0, 100000),
      min_shares: clampInt(patchQual.min_shares, baseQual.min_shares ?? 0, 0, 1000000),
      min_comments: clampInt(patchQual.min_comments, baseQual.min_comments ?? 0, 0, 1000000),
      min_reactions: clampInt(patchQual.min_reactions, baseQual.min_reactions ?? 0, 0, 1000000),
      resolve_root_pin: cleanBool(patchQual.resolve_root_pin ?? patchQual.strict_root_age, cleanBool(baseQual.resolve_root_pin ?? baseQual.strict_root_age, false)),
      max_creator_followers: clampInt(patchQual.max_creator_followers, baseQual.max_creator_followers ?? 25000, 0, 10000000),
      enforce_max_followers_filter: cleanBool(patchQual.enforce_max_followers_filter, cleanBool(baseQual.enforce_max_followers_filter, false)),
      provenance: {
        allowed_sources: allowedSources,
        excluded_sources: excludedSources,
        ai_disclosure_policy: aiDisclosurePolicy,
        exclude_products: cleanBool(patchProv.exclude_products, cleanBool(baseProv.exclude_products, false)),
        exclude_videos: cleanBool(patchProv.exclude_videos, cleanBool(baseProv.exclude_videos, false))
      },
      linkless_vacuum: {
        mode: vacuumMode,
        linkless_vacuum_only: vacuumMode === 'only',
        score_boost: clampNum(patchVacuum.score_boost, baseVacuum.score_boost ?? 12, 0, 50)
      }
    },
    automation: {
      auto_track_enabled: cleanBool(patchAuto.auto_track_enabled ?? safePatch.auto_track_enabled, cleanBool(baseAuto.auto_track_enabled, false)),
      schedule: {
        cadence,
        interval_minutes: intervalMinutes,
        watchlist_poll_interval_minutes: clampInt(patchSched.watchlist_poll_interval_minutes, baseSched.watchlist_poll_interval_minutes ?? 720, 15, 10080),
        target_window_utc: {
          start_hour: clampInt(patchWin.start_hour, baseWin.start_hour ?? 0, 0, 23),
          end_hour: clampInt(patchWin.end_hour, baseWin.end_hour ?? 23, 0, 23)
        },
        cooldown_minutes: clampInt(patchSched.cooldown_minutes, baseSched.cooldown_minutes ?? 60, 0, 1440),
        last_discovery_run_at: cleanIsoOrNull(patchSched.last_discovery_run_at, baseSched.last_discovery_run_at ?? null),
        last_watchlist_poll_at: cleanIsoOrNull(patchSched.last_watchlist_poll_at, baseSched.last_watchlist_poll_at ?? null)
      },
      pin_promotion_rules: {
        watchlist_thresholds: {
          min_repins: clampInt(patchWatchThresh.min_repins, baseWatchThresh.min_repins ?? 20, 0, 10000000),
          min_saves: clampInt(patchWatchThresh.min_saves, baseWatchThresh.min_saves ?? 0, 0, 10000000),
          min_repin_per_day: clampNum(patchWatchThresh.min_repin_per_day, baseWatchThresh.min_repin_per_day ?? 0, 0, 100000),
          min_save_per_day: clampNum(patchWatchThresh.min_save_per_day, baseWatchThresh.min_save_per_day ?? 0, 0, 100000),
          max_age_days: clampNum(patchWatchThresh.max_age_days, baseWatchThresh.max_age_days ?? 30, 0.5, 3650),
          min_golden_score: clampNum(patchWatchThresh.min_golden_score, baseWatchThresh.min_golden_score ?? 50, 0, 100)
        },
        promote_thresholds: {
          min_repins: clampInt(patchPromoThresh.min_repins, basePromoThresh.min_repins ?? 50, 0, 10000000),
          min_saves: clampInt(patchPromoThresh.min_saves, basePromoThresh.min_saves ?? 0, 0, 10000000),
          min_repin_per_day: clampNum(patchPromoThresh.min_repin_per_day, basePromoThresh.min_repin_per_day ?? 0, 0, 100000),
          min_save_per_day: clampNum(patchPromoThresh.min_save_per_day, basePromoThresh.min_save_per_day ?? 0, 0, 100000),
          max_age_days: clampNum(patchPromoThresh.max_age_days, basePromoThresh.max_age_days ?? 30, 0.5, 3650),
          min_golden_score: clampNum(patchPromoThresh.min_golden_score, basePromoThresh.min_golden_score ?? 65, 0, 100),
          min_consecutive_days: clampInt(patchPromoThresh.min_consecutive_days, basePromoThresh.min_consecutive_days ?? 2, 1, 30)
        },
        destinations: {
          stage_to_watchlist: cleanBool(patchDest.stage_to_watchlist, cleanBool(baseDest.stage_to_watchlist, true)),
          promote_to_daily_ssot: cleanBool(patchDest.promote_to_daily_ssot, cleanBool(baseDest.promote_to_daily_ssot, true)),
          promote_to_campaign_folder_id: cleanNullablePositiveInt(patchDest.promote_to_campaign_folder_id, baseDest.promote_to_campaign_folder_id ?? null),
          promote_top_annotation_as_keyword: cleanBool(patchDest.promote_top_annotation_as_keyword, cleanBool(baseDest.promote_top_annotation_as_keyword, false)),
          promote_to_cluster_seeds: cleanBool(patchDest.promote_to_cluster_seeds, cleanBool(baseDest.promote_to_cluster_seeds, false))
        }
      }
    }
  };
}

/**
 * Evaluates whether automatic discovery and watchlist polling are due right now.
 */
export function evaluateAutomationSchedule(settings = DEFAULT_NEWBORN_SETTINGS, nowInput = new Date()) {
  const normalized = normalizeNewbornSettings(settings);
  const auto = normalized.automation;
  const sched = auto.schedule;
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const nowMs = Number.isNaN(now.getTime()) ? Date.now() : now.getTime();
  const currentUtcHour = new Date(nowMs).getUTCHours();

  const startHour = sched.target_window_utc.start_hour;
  const endHour = sched.target_window_utc.end_hour;
  const inTargetWindow = startHour <= endHour
    ? (currentUtcHour >= startHour && currentUtcHour <= endHour)
    : (currentUtcHour >= startHour || currentUtcHour <= endHour);

  const lastDiscMs = sched.last_discovery_run_at ? Date.parse(sched.last_discovery_run_at) : NaN;
  const lastPollMs = sched.last_watchlist_poll_at ? Date.parse(sched.last_watchlist_poll_at) : NaN;
  const mostRecentRunMs = Math.max(Number.isFinite(lastDiscMs) ? lastDiscMs : 0, Number.isFinite(lastPollMs) ? lastPollMs : 0);
  const cooldownMs = sched.cooldown_minutes * 60_000;
  const cooldownRemainingMs = mostRecentRunMs > 0 ? Math.max(0, (mostRecentRunMs + cooldownMs) - nowMs) : 0;
  const cooldownActive = cooldownRemainingMs > 0;

  const discIntervalMs = sched.interval_minutes * 60_000;
  const pollIntervalMs = sched.watchlist_poll_interval_minutes * 60_000;
  const discoveryIntervalElapsed = !Number.isFinite(lastDiscMs) || (nowMs - lastDiscMs) >= discIntervalMs;
  const watchlistIntervalElapsed = !Number.isFinite(lastPollMs) || (nowMs - lastPollMs) >= pollIntervalMs;

  const nextDiscoveryMs = Number.isFinite(lastDiscMs) ? Math.max(nowMs, lastDiscMs + discIntervalMs) : nowMs;
  const nextPollMs = Number.isFinite(lastPollMs) ? Math.max(nowMs, lastPollMs + pollIntervalMs) : nowMs;

  return {
    auto_track_enabled: auto.auto_track_enabled,
    cadence: sched.cadence,
    interval_minutes: sched.interval_minutes,
    watchlist_poll_interval_minutes: sched.watchlist_poll_interval_minutes,
    in_target_window: inTargetWindow,
    current_utc_hour: currentUtcHour,
    target_window_utc: sched.target_window_utc,
    cooldown_active: cooldownActive,
    cooldown_remaining_seconds: Math.ceil(cooldownRemainingMs / 1000),
    discovery_due: Boolean(auto.auto_track_enabled && inTargetWindow && !cooldownActive && discoveryIntervalElapsed),
    watchlist_poll_due: Boolean(auto.auto_track_enabled && inTargetWindow && !cooldownActive && watchlistIntervalElapsed),
    last_discovery_run_at: sched.last_discovery_run_at,
    last_watchlist_poll_at: sched.last_watchlist_poll_at,
    next_discovery_at: new Date(Math.max(nextDiscoveryMs, nowMs + cooldownRemainingMs)).toISOString(),
    next_watchlist_poll_at: new Date(Math.max(nextPollMs, nowMs + cooldownRemainingMs)).toISOString()
  };
}
