/**
 * src/modules/newborn/harvester-prehydrate.mjs
 *
 * DB-backed pre-hydration for Newborn candidates (`< 115 LOC`).
 * Re-exported by `src/modules/newborn/harvester-db.mjs`.
 */

import { redactSecrets } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID } from '../workspaces/context.mjs';

const DEEP_DNA_COOLDOWN_MS = 14 * 86_400_000;

/**
 * Reuses already-verified pin metadata from `universal_master_pins` & `workspace_newborn_pins`
 * before hitting Pinterest `PinResource/get`.
 */
export async function preHydrateCandidatesFromDb(sql, {
  pinIds = [], workspaceId = DEFAULT_WORKSPACE_ID, candidateMap, ingestCandidate, resolveRootPin = false, nowMs = Date.now()
} = {}) {
  if (!sql || typeof sql !== 'function' || !Array.isArray(pinIds) || pinIds.length === 0) return 0;
  const cleanIds = Array.from(new Set(pinIds.filter((id) => candidateMap.has(id))));
  if (cleanIds.length === 0) return 0;

  const hasFreshDeepDnaCheck = (rawTs) => {
    const ts = rawTs ? Date.parse(String(rawTs)) : NaN;
    return Number.isFinite(ts) && ts > 0 && (nowMs - ts) >= 0 && (nowMs - ts) < DEEP_DNA_COOLDOWN_MS;
  };

  let reused = 0;
  try {
    const [umpRows, wnpRows] = await Promise.all([
      sql`
        SELECT pin_id, created_at_pinterest, visual_annotations, creation_method, upload_provenance,
               share_count, comment_count, reaction_count, is_hydrated, is_repin, board_id, board_name, board_url,
               root_pin_id, root_age_verified, pinner_username, origin_creator_username, metadata
        FROM universal_master_pins
        WHERE pin_id = ANY(${cleanIds}::text[]) AND created_at_pinterest IS NOT NULL;
      `,
      sql`
        SELECT pin_id, metadata FROM workspace_newborn_pins
        WHERE workspace_id = ${workspaceId} AND pin_id = ANY(${cleanIds}::text[]);
      `
    ]);

    const wnpMetaByPin = new Map(
      (wnpRows || []).filter((r) => r?.pin_id && r.metadata && typeof r.metadata === 'object').map((r) => [String(r.pin_id), r.metadata])
    );

    for (const r of (umpRows || [])) {
      if (!r?.pin_id || !r.created_at_pinterest) continue;
      const pid = String(r.pin_id);
      const cur = candidateMap.get(pid);
      if (!cur) continue;
      const umpMeta = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
      const wnpMeta = wnpMetaByPin.get(pid) || {};
      const deepDnaCheckedAt = wnpMeta.deep_dna_checked_at || umpMeta.deep_dna_checked_at || null;
      const rootVerified = Boolean(r.root_age_verified === true || wnpMeta.root_age_verified === true);
      if (resolveRootPin && !rootVerified) continue;

      const anns = Array.isArray(r.visual_annotations) ? r.visual_annotations : [];
      const dnaSatisfied = anns.length > 0 || hasFreshDeepDnaCheck(deepDnaCheckedAt);
      const createdIso = new Date(r.created_at_pinterest).toISOString();
      const createdMs = Date.parse(createdIso);
      const ageDays = Number.isFinite(createdMs) ? Math.max(0.05, Math.round(((nowMs - createdMs) / 86_400_000) * 10) / 10) : null;

      ingestCandidate({
        pin_id: pid,
        first_surface: null,
        discovered_surfaces: [],
        created_at_pinterest: createdIso,
        age_days: ageDays,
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
        metadata: { ...(cur.metadata && typeof cur.metadata === 'object' ? cur.metadata : {}), ...(deepDnaCheckedAt ? { deep_dna_checked_at: deepDnaCheckedAt } : {}) },
        is_hydrated: dnaSatisfied
      });
      if (dnaSatisfied) reused++;
    }
  } catch (dbErr) {
    console.error('[newborn/harvester] preHydrateCandidatesFromDb DB error:', redactSecrets(dbErr?.message || String(dbErr)));
    throw dbErr;
  }
  return reused;
}
