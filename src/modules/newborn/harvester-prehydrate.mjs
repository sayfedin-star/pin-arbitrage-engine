/**
 * src/modules/newborn/harvester-prehydrate.mjs
 *
 * Pre-Hydration Dismiss/Known Skip & DB-Backed Pre-Hydration for Newborn Candidates (`< 160 LOC`).
 * Re-exported by `src/modules/newborn/harvester-db.mjs`.
 */

import { redactSecrets } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID } from '../workspaces/context.mjs';
import { isStage1AnnotationCheckSatisfied } from '../workspaces/settings-helpers.mjs';

/**
 * Drops permanently dismissed (`stage = 'discarded'`) pins — and optionally already-known
 * workspace Newborn pins during periodic re-hunts — BEFORE expensive Pidgets/PinResource hydration.
 */
export async function filterKnownAndDiscardedCandidates(sql, {
  pinIds = [],
  workspaceId = DEFAULT_WORKSPACE_ID,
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

  let rows = [];
  try {
    rows = await sql`
      SELECT pin_id, stage
      FROM workspace_newborn_pins
      WHERE workspace_id = ${workspaceId}
        AND pin_id = ANY(${uniqueIds}::text[]);
    `;
  } catch (dbErr) {
    console.error('[newborn/harvester] filterKnownAndDiscardedCandidates DB error:', redactSecrets(dbErr?.message || String(dbErr)));
    throw dbErr;
  }

  const stageByPin = new Map(
    (rows || []).filter((r) => r?.pin_id).map((r) => [String(r.pin_id), String(r.stage || '').toLowerCase()])
  );

  const remainingIds = [];
  let dismissedSkippedCount = 0;
  let alreadyKnownSkippedCount = 0;

  for (const pid of uniqueIds) {
    const existingStage = stageByPin.get(pid);
    if (existingStage === 'discarded') {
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
 * before hitting Pinterest `PinResource/get`, while permanently dropping any `stage = 'discarded'` pin.
 */
export async function preHydrateCandidatesFromDb(sql, {
  pinIds = [], workspaceId = DEFAULT_WORKSPACE_ID, candidateMap, ingestCandidate, resolveRootPin = false,
  emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7, nowMs = Date.now()
} = {}) {
  if (!sql || typeof sql !== 'function' || !Array.isArray(pinIds) || pinIds.length === 0) return 0;
  const cleanIds = Array.from(new Set(pinIds.filter((id) => candidateMap.has(id))));
  if (cleanIds.length === 0) return 0;

  let reused = 0;
  try {
    const [umpRows, wnpRows] = await Promise.all([
      sql`
        SELECT pin_id, created_at_pinterest, visual_annotations, creation_method, upload_provenance,
               save_count, repin_count, share_count, comment_count, reaction_count, is_hydrated, is_repin,
               board_id, board_name, board_url, root_pin_id, root_age_verified,
               pinner_username, origin_creator_username, metadata
        FROM universal_master_pins
        WHERE pin_id = ANY(${cleanIds}::text[]) AND created_at_pinterest IS NOT NULL;
      `,
      sql`
        SELECT pin_id, stage, metadata FROM workspace_newborn_pins
        WHERE workspace_id = ${workspaceId} AND pin_id = ANY(${cleanIds}::text[]);
      `
    ]);

    const discardedSet = new Set();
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
      if (umpMeta.is_deleted === true) {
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
        root_pin_id: r.root_pin_id || wnpMeta.root_pin_id || undefined,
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
