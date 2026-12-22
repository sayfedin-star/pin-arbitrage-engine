/**
 * src/routes/newborn-hunt-overrides.mjs
 *
 * Layer-5a pure Hunt Card override normalizer & pin-budget estimator extracted from
 * `src/routes/newborn-helpers.mjs` (`<= 160 NL`).
 *
 * Active 4-surface model (`search`, `idea_page`, `boards`, `home_feed`):
 * - Retires legacy `related_pin_snowball` / `snowball` overrides cleanly (Option B).
 * - Validates and forwards `capsule_mode` (`smart_compound` | `raw_capsule`) -> `discovery.capsule_mode`.
 * - Aligns `board_more_ideas.max_pages` with `+ 2` headroom (`Math.ceil(target / 25) + 2`).
 */

import { createHttpError } from '../http/security-and-response.mjs';
import {
  EXTRACTION_TARGET_BOUNDS,
  VALID_DEFAULT_CAPSULE_MODES,
  VALID_RELATED_PIN_ENGINE_MODES
} from '../modules/workspaces/context.mjs';
import { hasOwn, isPlainObj, safeNum } from './route-helpers.mjs';

const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_MERGE_DEPTH = 16;

const hasNonEmptyParam = (raw) => raw !== undefined && raw !== null && (typeof raw !== 'string' || raw.trim() !== '');
const toSurfaceObj = (v) => (typeof v === 'boolean' ? { enabled: v } : (v || {}));
const clampRound = (v, fb, lo, hi) => Math.max(lo, Math.min(hi, Math.round(safeNum(v, fb) || fb)));
const clampVal = (v, fb, lo, hi) => Math.max(lo, Math.min(hi, safeNum(v, fb) || fb));

function deepMergePlain(base, extra, depth = 0, maxDepth = MAX_MERGE_DEPTH, seen = new WeakSet()) {
  if (!isPlainObj(extra)) return base;
  if (depth >= maxDepth || seen.has(extra)) return isPlainObj(base) ? { ...base } : {};
  seen.add(extra);
  try {
    const out = {};
    if (isPlainObj(base)) {
      for (const k of Object.keys(base)) {
        if (!FORBIDDEN_MERGE_KEYS.has(k)) out[k] = base[k];
      }
    }
    for (const k of Object.keys(extra)) {
      if (FORBIDDEN_MERGE_KEYS.has(k)) continue;
      const v = extra[k];
      if (isPlainObj(v)) {
        if (depth + 1 >= maxDepth || seen.has(v)) continue;
        const existing = hasOwn(out, k) && isPlainObj(out[k]) ? out[k] : {};
        out[k] = deepMergePlain(existing, v, depth + 1, maxDepth, seen);
      } else if (v !== undefined) {
        out[k] = v;
      }
    }
    return out;
  } finally {
    seen.delete(extra);
  }
}

/**
 * Translates direct Hunt Card inputs (`filters`, `paths`, `capsule_mode`, `guest_only_discovery`)
 * into normalized `settings_overrides` merged with any explicit `settings_overrides` / `overrides`.
 */
export function buildHuntOverridesFromBody(body = {}) {
  const explicit = body?.settings_overrides ?? body?.overrides ?? null;
  const patch = {};
  const f = (body?.filters && typeof body.filters === 'object') ? body.filters : {};
  const maxAge = f.max_age_days ?? body?.max_age_days;
  const minRepins = f.min_repin_count ?? f.min_repins ?? body?.min_repin_count ?? body?.min_repins;
  const minSaves = f.min_save_count ?? f.min_saves ?? body?.min_save_count ?? body?.min_saves;
  const resolveRootPin = f.resolve_root_pin ?? body?.resolve_root_pin ?? f.strict_root_age ?? body?.strict_root_age;

  if (maxAge !== undefined || minRepins !== undefined || minSaves !== undefined || resolveRootPin !== undefined) {
    patch.qualification = {};
    if (hasNonEmptyParam(maxAge)) patch.qualification.max_age_days = clampVal(maxAge, 30, 1, 3650);
    if (hasNonEmptyParam(minRepins)) patch.qualification.min_repin_count = Math.max(0, Math.min(10_000_000, safeNum(minRepins, 0)));
    if (hasNonEmptyParam(minSaves)) patch.qualification.min_save_count = Math.max(0, Math.min(10_000_000, safeNum(minSaves, 0)));
    if (resolveRootPin !== undefined) patch.qualification.resolve_root_pin = Boolean(resolveRootPin);
  }

  const rawGuestOnly = body?.guest_only_discovery ?? f.guest_only_discovery;
  if (rawGuestOnly !== undefined && rawGuestOnly !== null) {
    if (typeof rawGuestOnly !== 'boolean') {
      throw createHttpError(400, 'guest_only_discovery must be a boolean.', { code: 'BAD_REQUEST' });
    }
    patch.discovery = { ...(patch.discovery || {}), guest_only_discovery: rawGuestOnly };
  }

  const rawCapsuleMode = body?.capsule_mode ?? body?.capsuleMode ?? f.capsule_mode ?? body?.paths?.search?.capsule_mode;
  if (hasNonEmptyParam(rawCapsuleMode)) {
    const cleanCapsuleMode = typeof rawCapsuleMode === 'string' ? rawCapsuleMode.trim().toLowerCase() : '';
    if (!VALID_DEFAULT_CAPSULE_MODES.includes(cleanCapsuleMode)) {
      throw createHttpError(400, `Invalid capsule_mode. Allowed values: ${VALID_DEFAULT_CAPSULE_MODES.join(', ')}`, { code: 'BAD_REQUEST' });
    }
    patch.discovery = { ...(patch.discovery || {}), capsule_mode: cleanCapsuleMode };
  }

  const rawEngineMode = body?.related_engine_mode ?? body?.engine_mode;
  if (hasNonEmptyParam(rawEngineMode)) {
    const cleanEngine = typeof rawEngineMode === 'string' ? rawEngineMode.trim().toLowerCase() : '';
    if (!VALID_RELATED_PIN_ENGINE_MODES.includes(cleanEngine)) {
      throw createHttpError(400, `Invalid related_engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`, { code: 'BAD_REQUEST' });
    }
    patch.discovery = { ...(patch.discovery || {}), related_engine_mode: cleanEngine };
  }

  const p = (body?.paths && typeof body.paths === 'object') ? body.paths : null;
  if (p) {
    const surfaces = {};
    if (p.search !== undefined) {
      const sObj = toSurfaceObj(p.search);
      const targetPins = clampRound(sObj.target_pins ?? sObj.limit, 500, EXTRACTION_TARGET_BOUNDS.search.min, EXTRACTION_TARGET_BOUNDS.search.max);
      surfaces.pin_serp_capsules = { enabled: sObj.enabled !== false, target_pins: targetPins, max_pages: Math.max(1, Math.min(50, Math.ceil(targetPins / 25))) };
    }
    if (p.boards !== undefined) {
      const bObj = toSurfaceObj(p.boards);
      const enabled = bObj.enabled !== false;
      const maxBoards = clampRound(bObj.max_boards_per_keyword, 5, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.min, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.max);
      const pinsPerBoard = clampRound(bObj.target_pins_per_board ?? bObj.pins_per_board, 100, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.min, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max);
      surfaces.fresh_boards = { enabled, max_boards_per_keyword: maxBoards, target_pins_per_board: pinsPerBoard };
      surfaces.board_feed = { enabled: false, page_size: 100, target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(20, Math.ceil(pinsPerBoard / 100))) };
      surfaces.board_more_ideas = { enabled: Boolean(enabled), page_size: 25, target_pins_per_board: pinsPerBoard, max_pages: Math.max(1, Math.min(40, Math.ceil(pinsPerBoard / 25) + 2)) };
    }
    if (p.idea_page !== undefined) {
      const iObj = toSurfaceObj(p.idea_page);
      const targetPins = clampRound(iObj.target_pins ?? iObj.limit, 250, EXTRACTION_TARGET_BOUNDS.idea_page.min, EXTRACTION_TARGET_BOUNDS.idea_page.max);
      surfaces.ideas_feeds = { enabled: iObj.enabled !== false, target_pins: targetPins, max_pages: Math.max(1, Math.min(50, Math.ceil(targetPins / 25) + 2)) };
    }
    if (p.home_feed !== undefined) {
      const hObj = toSurfaceObj(p.home_feed);
      const targetPins = clampRound(hObj.target_pins ?? hObj.limit, 250, EXTRACTION_TARGET_BOUNDS.home_feed.min, EXTRACTION_TARGET_BOUNDS.home_feed.max);
      surfaces.home_feed = { enabled: hObj.enabled === true, target_pins: targetPins, max_pages: Math.max(1, Math.min(50, Math.ceil(targetPins / 50))) };
    }
    surfaces.growing_trends = { enabled: p.growing_trends !== undefined && Boolean(toSurfaceObj(p.growing_trends).enabled) };
    surfaces.zero_query_popular = { enabled: p.zero_query_popular !== undefined && Boolean(toSurfaceObj(p.zero_query_popular).enabled) };
    if (Object.keys(surfaces).length > 0) patch.discovery = deepMergePlain(patch.discovery || {}, { surfaces });
  }

  if (Object.keys(patch).length === 0) {
    return isPlainObj(explicit) ? deepMergePlain({}, explicit) : explicit;
  }
  return explicit ? deepMergePlain(patch, explicit) : patch;
}

export function computeEstimatedPinBudget(body = {}, keywordsCount = 1, workspaceSettings = null) {
  const kwCount = Math.max(1, safeNum(keywordsCount, 1) || 1);
  const p = (body?.paths && typeof body.paths === 'object')
    ? body.paths
    : (workspaceSettings?.extraction_targets && typeof workspaceSettings.extraction_targets === 'object' ? workspaceSettings.extraction_targets : null);
  if (!p) return kwCount * 1250;

  let perKeyword = 0;
  if (p.search !== undefined && toSurfaceObj(p.search).enabled !== false) {
    perKeyword += clampVal(toSurfaceObj(p.search).target_pins ?? toSurfaceObj(p.search).limit, 500, EXTRACTION_TARGET_BOUNDS.search.min, EXTRACTION_TARGET_BOUNDS.search.max);
  }
  if (p.boards !== undefined && toSurfaceObj(p.boards).enabled !== false) {
    const b = toSurfaceObj(p.boards);
    perKeyword += clampVal(b.max_boards_per_keyword, 5, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.min, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.max)
      * clampVal(b.target_pins_per_board ?? b.pins_per_board, 100, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.min, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max);
  }
  if (p.idea_page !== undefined && toSurfaceObj(p.idea_page).enabled !== false) {
    perKeyword += clampVal(toSurfaceObj(p.idea_page).target_pins ?? toSurfaceObj(p.idea_page).limit, 250, EXTRACTION_TARGET_BOUNDS.idea_page.min, EXTRACTION_TARGET_BOUNDS.idea_page.max);
  }
  let homeFeedPins = 0;
  if (p.home_feed !== undefined && toSurfaceObj(p.home_feed).enabled === true) {
    homeFeedPins = clampVal(toSurfaceObj(p.home_feed).target_pins ?? toSurfaceObj(p.home_feed).limit, 250, EXTRACTION_TARGET_BOUNDS.home_feed.min, EXTRACTION_TARGET_BOUNDS.home_feed.max);
  }
  return (perKeyword * kwCount) + homeFeedPins;
}
