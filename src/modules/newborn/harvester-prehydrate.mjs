/**
 * src/modules/newborn/harvester-prehydrate.mjs
 *
 * Pre-Hydration Dismiss/Known Skip, DB-Backed Pre-Hydration, Workspace Extraction
 * Target Sync & Candidate Streak/Outlier Helpers (`< 340 LOC`).
 * Re-exported by `src/modules/newborn/harvester-db.mjs`.
 */

import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  EXTRACTION_TARGET_BOUNDS,
  normalizeRelatedPinEngineMode
} from '../workspaces/context.mjs';
import { isStage1AnnotationCheckSatisfied } from '../workspaces/settings-helpers.mjs';

const SQL_BATCH_CHUNK_SIZE = 500;

function parseOptionalFolderId(folderId) {
  if (folderId === null || folderId === undefined || folderId === '') return null;
  const n = Number(folderId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Drops permanently dismissed (`stage = 'discarded'`) pins, folder-dismissed pins
 * (`campaign_dismissed_pins` for `(workspaceId, folderId)`), and optionally already-known
 * workspace Newborn pins during periodic re-hunts — BEFORE expensive Pidgets/PinResource hydration.
 */
export async function filterKnownAndDiscardedCandidates(sql, {
  pinIds = [],
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  candidateMap,
  skipAlreadyKnown = false
} = {}) {
  const uniqueIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : []).filter((id) => id && candidateMap?.has(id))
  ));
  if (!sql || typeof sql !== 'function' || uniqueIds.length === 0) {
    return {
      remainingIds: uniqueIds,
      dismissedSkippedCount: 0,
      alreadyKnownSkippedCount: 0
    };
  }

  const fid = parseOptionalFolderId(folderId);
  const rows = [];
  const dismissedRows = [];
  try {
    for (let offset = 0; offset < uniqueIds.length; offset += SQL_BATCH_CHUNK_SIZE) {
      const batchIds = uniqueIds.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
      const [batchRows, batchDismissed] = await Promise.all([
        sql`
          SELECT pin_id, stage
          FROM workspace_newborn_pins
          WHERE workspace_id = ${workspaceId}
            AND pin_id = ANY(${batchIds}::text[]);
        `,
        fid !== null
          ? sql`
              SELECT pin_id
              FROM campaign_dismissed_pins
              WHERE workspace_id = ${workspaceId}
                AND folder_id = ${fid}
                AND pin_id = ANY(${batchIds}::text[]);
            `
          : Promise.resolve([])
      ]);
      if (Array.isArray(batchRows) && batchRows.length > 0) rows.push(...batchRows);
      if (Array.isArray(batchDismissed) && batchDismissed.length > 0) dismissedRows.push(...batchDismissed);
    }
  } catch (dbErr) {
    console.error('[newborn/harvester] filterKnownAndDiscardedCandidates DB error:', redactSecrets(dbErr?.message || String(dbErr)));
    throw dbErr;
  }

  const stageByPin = new Map(
    (rows || []).filter((r) => r?.pin_id).map((r) => [String(r.pin_id), String(r.stage || '').toLowerCase()])
  );
  const folderDismissedSet = new Set(
    (dismissedRows || []).map((r) => String(r?.pin_id || '').trim()).filter(Boolean)
  );

  const remainingIds = [];
  let dismissedSkippedCount = 0;
  let alreadyKnownSkippedCount = 0;

  for (const pid of uniqueIds) {
    const existingStage = stageByPin.get(pid);
    if (existingStage === 'discarded' || folderDismissedSet.has(pid)) {
      candidateMap.delete(pid);
      dismissedSkippedCount++;
      continue;
    }
    if (skipAlreadyKnown && existingStage) {
      candidateMap.delete(pid);
      alreadyKnownSkippedCount++;
      continue;
    }
    remainingIds.push(pid);
  }

  return {
    remainingIds,
    dismissedSkippedCount,
    alreadyKnownSkippedCount
  };
}

/**
 * Reuses already-verified pin metadata from `universal_master_pins` & `workspace_newborn_pins`
 * before hitting Pinterest `PinResource/get`, while permanently dropping any `stage = 'discarded'`
 * or folder-dismissed (`campaign_dismissed_pins`) pin.
 */
export async function preHydrateCandidatesFromDb(sql, {
  pinIds = [], workspaceId = DEFAULT_WORKSPACE_ID, folderId = null, candidateMap, ingestCandidate, resolveRootPin = false,
  emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7, nowMs = Date.now()
} = {}) {
  if (!sql || typeof sql !== 'function' || !Array.isArray(pinIds) || pinIds.length === 0) return 0;
  const cleanIds = Array.from(new Set(pinIds.filter((id) => candidateMap.has(id))));
  if (cleanIds.length === 0) return 0;

  const fid = parseOptionalFolderId(folderId);
  let reused = 0;
  try {
    const umpRows = [];
    const wnpRows = [];
    const dismissedRows = [];
    for (let offset = 0; offset < cleanIds.length; offset += SQL_BATCH_CHUNK_SIZE) {
      const batchIds = cleanIds.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
      const [batchUmp, batchWnp, batchDismissed] = await Promise.all([
        sql`
          SELECT pin_id, pin_status, deleted_at, created_at_pinterest, visual_annotations, creation_method, upload_provenance,
                 save_count, repin_count, share_count, comment_count, reaction_count, is_hydrated, is_repin,
                 board_id, board_name, board_url, root_pin_id, root_age_verified,
                 pinner_username, origin_creator_username, metadata
          FROM universal_master_pins
          WHERE pin_id = ANY(${batchIds}::text[]) AND created_at_pinterest IS NOT NULL;
        `,
        sql`
          SELECT pin_id, stage, metadata FROM workspace_newborn_pins
          WHERE workspace_id = ${workspaceId} AND pin_id = ANY(${batchIds}::text[]);
        `,
        fid !== null
          ? sql`
              SELECT pin_id
              FROM campaign_dismissed_pins
              WHERE workspace_id = ${workspaceId}
                AND folder_id = ${fid}
                AND pin_id = ANY(${batchIds}::text[]);
            `
          : Promise.resolve([])
      ]);
      if (Array.isArray(batchUmp) && batchUmp.length > 0) umpRows.push(...batchUmp);
      if (Array.isArray(batchWnp) && batchWnp.length > 0) wnpRows.push(...batchWnp);
      if (Array.isArray(batchDismissed) && batchDismissed.length > 0) dismissedRows.push(...batchDismissed);
    }

    const discardedSet = new Set();
    for (const r of (dismissedRows || [])) {
      const pid = String(r?.pin_id || '').trim();
      if (pid) {
        discardedSet.add(pid);
        candidateMap.delete(pid);
      }
    }
    const wnpMetaByPin = new Map();
    for (const r of (wnpRows || [])) {
      if (!r?.pin_id) continue;
      const pid = String(r.pin_id);
      if (String(r.stage || '').toLowerCase() === 'discarded') {
        discardedSet.add(pid);
        candidateMap.delete(pid);
        continue;
      }
      if (r.metadata && typeof r.metadata === 'object') {
        wnpMetaByPin.set(pid, r.metadata);
      }
    }

    for (const r of (umpRows || [])) {
      if (!r?.pin_id || !r.created_at_pinterest) continue;
      const pid = String(r.pin_id);
      if (discardedSet.has(pid)) continue;
      const cur = candidateMap.get(pid);
      if (!cur) continue;
      const umpMeta = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
      if (isPinTombstoned({ pin_status: r.pin_status, deleted_at: r.deleted_at, metadata: umpMeta })) {
        candidateMap.delete(pid);
        continue;
      }
      const wnpMeta = wnpMetaByPin.get(pid) || {};
      const deepDnaCheckedAt = wnpMeta.deep_dna_checked_at || umpMeta.deep_dna_checked_at || null;
      const emptyAnnotationRetriedAt = wnpMeta.empty_annotation_retried_at || umpMeta.empty_annotation_retried_at || null;
      const rootVerified = Boolean(r.root_age_verified === true || wnpMeta.root_age_verified === true);
      if (resolveRootPin && !rootVerified) continue;

      const anns = Array.isArray(r.visual_annotations) ? r.visual_annotations : [];
      const dnaSatisfied = isStage1AnnotationCheckSatisfied({
        visualAnnotations: anns,
        deepDnaCheckedAt,
        emptyAnnotationRetriedAt,
        retryEnabled: emptyAnnotationRetryEnabled,
        retryDays: emptyAnnotationRetryDays,
        nowMs
      });
      const dbRepins = r.repin_count != null && Number.isFinite(Number(r.repin_count)) ? Math.max(0, Math.round(Number(r.repin_count))) : null;
      const dbSaves = r.save_count != null && Number.isFinite(Number(r.save_count)) ? Math.max(0, Math.round(Number(r.save_count))) : null;
      const hasConfirmedRepins = dbRepins !== null || Boolean(cur.has_pidgets_repins) || (cur.repin_count != null && Number(cur.repin_count) > 0);
      const fullyPreHydrated = Boolean(dnaSatisfied && hasConfirmedRepins && r.is_hydrated !== false);
      const createdIso = new Date(r.created_at_pinterest).toISOString();
      const createdMs = Date.parse(createdIso);
      const ageDays = Number.isFinite(createdMs) ? Math.max(0.05, Math.round(((nowMs - createdMs) / 86_400_000) * 10) / 10) : null;

      ingestCandidate({
        pin_id: pid,
        first_surface: null,
        discovered_surfaces: [],
        created_at_pinterest: createdIso,
        age_days: ageDays,
        ...(dbRepins !== null ? { repin_count: dbRepins, has_explicit_repins: true } : {}),
        ...(dbSaves !== null ? { save_count: dbSaves, has_explicit_saves: true } : {}),
        root_pin_id: resolveNonSelfRootPinId(r.root_pin_id || wnpMeta.root_pin_id, pid) || undefined,
        root_age_verified: resolveRootPin ? rootVerified : true,
        visual_annotations: anns,
        raw_creation_method: r.creation_method || null,
        upload_provenance: r.upload_provenance || null,
        share_count: r.share_count != null ? Number(r.share_count) : null,
        comment_count: r.comment_count != null ? Number(r.comment_count) : null,
        reaction_count: r.reaction_count != null ? Number(r.reaction_count) : null,
        is_repin: Boolean(r.is_repin),
        board_id: r.board_id || undefined,
        pin_board_name: r.board_name || null,
        pin_board_url: r.board_url || undefined,
        pinner_username: r.pinner_username || undefined,
        origin_creator_username: r.origin_creator_username || undefined,
        deep_dna_checked_at: deepDnaCheckedAt || undefined,
        empty_annotation_retried_at: emptyAnnotationRetriedAt || undefined,
        metadata: {
          ...(cur.metadata && typeof cur.metadata === 'object' ? cur.metadata : {}),
          ...(deepDnaCheckedAt ? { deep_dna_checked_at: deepDnaCheckedAt } : {}),
          ...(emptyAnnotationRetriedAt ? { empty_annotation_retried_at: emptyAnnotationRetriedAt } : {})
        },
        is_hydrated: fullyPreHydrated
      });
      if (fullyPreHydrated) reused++;
    }
  } catch (dbErr) {
    console.error('[newborn/harvester] preHydrateCandidatesFromDb DB error:', redactSecrets(dbErr?.message || String(dbErr)));
    throw dbErr;
  }
  return reused;
}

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
 * across the active 4-surface discovery model (Option B retires `related_pin_snowball`).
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
    const minRp = ovQual.min_repin_count === undefined ? clamp(workspaceSettings.min_repin_count, 0, 10_000_000) : null;
    const minSv = ovQual.min_save_count === undefined ? clamp(workspaceSettings.min_save_count, 0, 10_000_000) : null;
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
    const maxB = clamp(targets.boards.max_boards_per_keyword, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.min, EXTRACTION_TARGET_BOUNDS.boards_max_boards_per_keyword.max);
    const perB = clamp(targets.boards.target_pins_per_board, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.min, EXTRACTION_TARGET_BOUNDS.boards_pins_per_board.max);
    const boardsAliasOv = asOvObj(ovSurfaces.boards);
    for (const key of ['fresh_boards', 'board_more_ideas']) {
      if (!surfaces[key]) continue;
      const cOv = asOvObj(ovSurfaces[key]);
      if (typeof targets.boards.enabled === 'boolean' && !ovEnabledList && !hasExplicitBool(cOv, boardsAliasOv)) surfaces[key].enabled = targets.boards.enabled;
      if (perB !== null && !hasExplicitProp(cOv, boardsAliasOv, 'target_pins_per_board')) {
        surfaces[key].target_pins_per_board = perB;
        if (key === 'board_more_ideas' && !hasExplicitProp(cOv, boardsAliasOv, 'max_pages')) {
          surfaces[key].max_pages = Math.max(1, Math.min(40, Math.ceil(perB / 25) + 2));
        }
      }
      if (key === 'fresh_boards' && maxB !== null && !hasExplicitProp(cOv, boardsAliasOv, 'max_boards_per_keyword')) {
        surfaces[key].max_boards_per_keyword = maxB;
      }
    }
    const bfOv = asOvObj(ovSurfaces.board_feed);
    if (surfaces.board_feed && perB !== null && !hasExplicitProp(bfOv, boardsAliasOv, 'target_pins_per_board')) {
      surfaces.board_feed.target_pins_per_board = perB;
    }
  }

  return settings;
}
