/**
 * src/modules/newborn/harvester-settings-sync.mjs
 *
 * Workspace Extraction Target Sync & Candidate Streak/Outlier Helpers (`< 170 LOC`).
 * Pure leaf module imported and re-exported by `src/modules/newborn/harvester-db.mjs`.
 */

import {
  EXTRACTION_TARGET_BOUNDS,
  normalizeRelatedPinEngineMode
} from '../workspaces/context.mjs';

export function computeNextConsecutiveDays(prevDays, prevDateVal, todayDateStr, qualified) {
  if (!qualified) {
    return { consecutive_qualifying_days: 0, last_qualified_date: prevDateVal ? String(prevDateVal).slice(0, 10) : null };
  }
  const prevStr = prevDateVal
    ? (prevDateVal instanceof Date ? prevDateVal.toISOString().slice(0, 10) : String(prevDateVal).slice(0, 10))
    : null;
  if (prevStr === todayDateStr) {
    return { consecutive_qualifying_days: Math.max(1, Number(prevDays || 0)), last_qualified_date: todayDateStr };
  }
  if (prevStr) {
    const diffDays = Math.round((Date.parse(`${todayDateStr}T00:00:00Z`) - Date.parse(`${prevStr}T00:00:00Z`)) / 86_400_000);
    if (diffDays === 1) {
      return { consecutive_qualifying_days: Math.max(0, Number(prevDays || 0)) + 1, last_qualified_date: todayDateStr };
    }
  }
  return { consecutive_qualifying_days: 1, last_qualified_date: todayDateStr };
}

export function resolveCandidateOutlierRatio(c) {
  if (c.outlier_ratio !== null && c.outlier_ratio !== undefined && Number.isFinite(Number(c.outlier_ratio))) {
    return Math.round(Number(c.outlier_ratio) * 100) / 100;
  }
  const savesVal = c.save_count != null ? Number(c.save_count) : (c.repin_count != null ? Number(c.repin_count) : null);
  const followersVal = c.effective_creator_followers ?? c.pinner_followers ?? c.origin_creator_followers ?? null;
  if (savesVal === null || !Number.isFinite(savesVal) || followersVal === null || !Number.isFinite(Number(followersVal))) {
    return null;
  }
  return Math.round((savesVal / Math.max(50, Number(followersVal))) * 100) / 100;
}

/**
 * Maps `workspace_settings.extraction_targets` onto normalized Newborn `settings.discovery.surfaces`
 * while keeping `related_pin_snowball.enabled` and `snowball.enabled` synchronized (zero deadlock).
 */
export function applyWorkspaceExtractionTargetsToSettings(
  settings,
  workspaceSettings = null,
  explicitOverrides = null,
  { hasCustomProfile = false } = {}
) {
  if (!settings || typeof settings !== 'object' || !workspaceSettings || typeof workspaceSettings !== 'object') return settings;

  const clamp = (val, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : null;
  };

  const qual = settings?.qualification;
  const ovQual = explicitOverrides?.qualification || {};
  if (qual && typeof qual === 'object' && !hasCustomProfile) {
    const maxAge = ovQual.max_age_days === undefined && ovQual.max_pin_age_days === undefined ? clamp(workspaceSettings.max_pin_age_days, 1, 3650) : null;
    const minRp = ovQual.min_repin_count === undefined ? clamp(workspaceSettings.min_repin_count, 0, 1000000) : null;
    const minSv = ovQual.min_save_count === undefined ? clamp(workspaceSettings.min_save_count, 0, 1000000) : null;
    if (maxAge !== null) qual.max_age_days = maxAge;
    if (minRp !== null) qual.min_repin_count = minRp;
    if (minSv !== null) qual.min_save_count = minSv;
  }

  if (settings.discovery && typeof settings.discovery === 'object' && !hasCustomProfile) {
    if (explicitOverrides?.discovery?.guest_only_discovery === undefined && typeof workspaceSettings.guest_only_discovery === 'boolean') {
      settings.discovery.guest_only_discovery = workspaceSettings.guest_only_discovery;
    }
    if (explicitOverrides?.discovery?.related_engine_mode === undefined && explicitOverrides?.discovery?.engine_mode === undefined && workspaceSettings.pin_graph_rules?.engine_mode) {
      settings.discovery.related_engine_mode = normalizeRelatedPinEngineMode(workspaceSettings.pin_graph_rules.engine_mode);
    }
  }

  const targets = workspaceSettings?.extraction_targets;
  const surfaces = settings?.discovery?.surfaces;
  if (!targets || typeof targets !== 'object' || !surfaces || typeof surfaces !== 'object' || hasCustomProfile) return settings;

  const ovSurfaces = explicitOverrides?.discovery?.surfaces || {};
  const ovEnabledList = Array.isArray(explicitOverrides?.discovery?.enabled_surfaces) ? new Set(explicitOverrides.discovery.enabled_surfaces) : null;
  const asOvObj = (v) => (typeof v === 'boolean' ? { enabled: v } : (v && typeof v === 'object' ? v : null));
  const hasExplicitBool = (c, a) => typeof c?.enabled === 'boolean' || typeof a?.enabled === 'boolean';
  const hasExplicitProp = (c, a, prop) => c?.[prop] !== undefined || a?.[prop] !== undefined;

  const syncSimple = (surfaceKey, targetKey, aliasKey, bounds) => {
    const t = targets[targetKey];
    const s = surfaces[surfaceKey];
    if (!t || typeof t !== 'object' || !s) return;
    const cOv = asOvObj(ovSurfaces[surfaceKey]);
    const aOv = aliasKey ? asOvObj(ovSurfaces[aliasKey]) : null;
    if (typeof t.enabled === 'boolean' && !ovEnabledList && !hasExplicitBool(cOv, aOv)) s.enabled = t.enabled;
    const tp = clamp(t.target_pins, bounds.min, bounds.max);
    if (tp !== null && !hasExplicitProp(cOv, aOv, 'target_pins')) s.target_pins = tp;
  };

  syncSimple('pin_serp_capsules', 'search', 'search', EXTRACTION_TARGET_BOUNDS.search);
  syncSimple('ideas_feeds', 'idea_page', 'idea_page', EXTRACTION_TARGET_BOUNDS.idea_page);
  syncSimple('home_feed', 'home_feed', null, EXTRACTION_TARGET_BOUNDS.home_feed);

  if (targets.boards && typeof targets.boards === 'object') {
    const maxB = clamp(targets.boards.max_boards, EXTRACTION_TARGET_BOUNDS.boards_max_boards.min, EXTRACTION_TARGET_BOUNDS.boards_max_boards.max);
    const perB = clamp(targets.boards.target_pins_per_board, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.min, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max);
    const boardsAliasOv = asOvObj(ovSurfaces.boards);
    for (const key of ['fresh_boards', 'board_more_ideas']) {
      if (!surfaces[key]) continue;
      const cOv = asOvObj(ovSurfaces[key]);
      if (typeof targets.boards.enabled === 'boolean' && !ovEnabledList && !hasExplicitBool(cOv, boardsAliasOv)) surfaces[key].enabled = targets.boards.enabled;
      if (perB !== null && !hasExplicitProp(cOv, boardsAliasOv, 'target_pins_per_board')) surfaces[key].target_pins_per_board = perB;
      if (key === 'fresh_boards' && maxB !== null && !hasExplicitProp(cOv, boardsAliasOv, 'max_boards_to_expand') && !hasExplicitProp(cOv, boardsAliasOv, 'max_boards')) {
        surfaces[key].max_boards_to_expand = maxB;
      }
    }
    const bfOv = asOvObj(ovSurfaces.board_feed);
    if (surfaces.board_feed && perB !== null && !hasExplicitProp(bfOv, boardsAliasOv, 'target_pins_per_board')) {
      surfaces.board_feed.target_pins_per_board = perB;
    }
  }

  if (targets.related_pins && typeof targets.related_pins === 'object' && surfaces.related_pin_snowball) {
    const cOv = asOvObj(ovSurfaces.related_pin_snowball);
    const aOv = asOvObj(ovSurfaces.related_pins);
    // [F-48] Manual-Only Related Pins: never auto-enable snowball from workspace defaults during general runs.
    if (!hasExplicitBool(cOv, aOv) && explicitOverrides?.discovery?.snowball?.enabled === undefined) {
      surfaces.related_pin_snowball.enabled = false;
      if (settings.discovery?.snowball) {
        settings.discovery.snowball.enabled = false;
        settings.discovery.snowball.max_hops = 0;
      }
    }
    const tp = clamp(targets.related_pins.target_pins, EXTRACTION_TARGET_BOUNDS.related_pins.min, EXTRACTION_TARGET_BOUNDS.related_pins.max);
    if (tp !== null && !hasExplicitProp(cOv, aOv, 'target_pins')) surfaces.related_pin_snowball.target_pins = tp;
  }

  return settings;
}
