/**
 * Destructive Sole-Owner & Zero-Oracle Admission Guards (`src/modules/workspaces/pin-admission-sql.mjs`)
 *
 * Layer-3 sibling leaf to `ownership-sql.mjs` (`< 300 LOC`, 0 SCCs).
 *   1. `assertPinSoleOwnerForDestructiveOp(tx, pinId, wid)` — closes `W6` (`FOR UPDATE` + unfiltered `other_ws_links`).
 *   2. `assertPinAdmissibleInWorkspace(sql, pinIds, wid, opts)` — strict `allowBrandNew: false` zero-oracle admission.
 *   3. `assertDomainAdmissibleInWorkspace(sql, cleanDomain, wid)` — zero-oracle domain watchlist admission.
 */

import { assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import {
  workspaceOwnsCreatorSql,
  workspaceHasFullSweepCreatorSql,
  assertPinVisibleWithAnchor,
  queryWorkspaceOwnedPinIds
} from './ownership-sql.mjs';

function makeHttpError(status, message, code = null) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  if (code) err.code = code;
  return err;
}

/**
 * Serialized sole-owner guard for destructive pin operations inside canonical `runInTx`.
 * Acquires `SELECT pin_id FROM universal_master_pins WHERE pin_id = $1 FOR UPDATE` first,
 * then counts `other_ws_links` WITHOUT `is_paused = FALSE` or `is_active = TRUE` filters (`W6`).
 */
export async function assertPinSoleOwnerForDestructiveOp(tx, pinId, workspaceId) {
  const cleanPinId = String(pinId || '').trim();
  const wid = Number(workspaceId);
  if (!cleanPinId || !Number.isInteger(wid) || wid <= 0) {
    throw makeHttpError(400, 'Valid pin_id and workspace_id are required.', 'BAD_REQUEST');
  }
  if (!tx || typeof tx !== 'function') {
    return { owned: true, otherWorkspaceCount: 0, isSoleOwner: true };
  }

  await tx`SELECT pin_id FROM universal_master_pins WHERE pin_id = ${cleanPinId} FOR UPDATE;`;

  const rows = await tx`
    WITH caller_links AS (
      SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.pin_id = ${cleanPinId} AND ctp.is_active = TRUE
      UNION ALL
      SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND LOWER(ww.entity_key) = LOWER(${cleanPinId})
      UNION ALL
      SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ${cleanPinId}
      UNION ALL
      SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${wid} AND wctp.pin_id = ${cleanPinId} AND wctp.is_active = TRUE
      UNION ALL
      SELECT 1 FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid} AND ksp.pin_id = ${cleanPinId}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
        AND (
          EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id)
          OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid})
        )
      UNION ALL
      SELECT 1 FROM keyword_serp_promoted_pins kspp WHERE kspp.workspace_id = ${wid} AND kspp.pin_id = ${cleanPinId}
      UNION ALL
      SELECT 1 FROM competitor_board_pins cbp_w
      JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
      JOIN workspace_watchlist ww_c
        ON ww_c.workspace_id = ${wid} AND ww_c.entity_type = 'creator' AND ww_c.sweep_mode = 'full_sweep'
       AND ww_c.is_paused = FALSE AND LOWER(ww_c.entity_key) = LOWER(cp_w.username)
      WHERE cbp_w.pin_id = ${cleanPinId}
      UNION ALL
      SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ${cleanPinId} AND cpgs.status = 'crawled'
      UNION ALL
      SELECT 1 FROM candidate_graph_nodes cgn
      JOIN campaign_pin_graph_seeds cpgs ON cpgs.seed_pin_id = cgn.seed_pin_id
      WHERE cpgs.workspace_id = ${wid} AND cgn.candidate_pin_id = ${cleanPinId}
        AND cpgs.status = 'crawled'
      UNION ALL
      SELECT 1 FROM competitor_seed_pins csp WHERE csp.workspace_id = ${wid} AND csp.pin_id = ${cleanPinId}
      UNION ALL
      SELECT 1 FROM candidate_graph_nodes cgn_c
      JOIN competitor_seed_pins csp ON csp.pin_id = cgn_c.seed_pin_id
      WHERE csp.workspace_id = ${wid} AND cgn_c.candidate_pin_id = ${cleanPinId}
        AND (csp.last_crawled_at IS NOT NULL OR cgn_c.extracted_at >= csp.created_at)
    ),
    other_ws_links(wid) AS (
      SELECT ctp.workspace_id FROM campaign_tracked_pins ctp WHERE ctp.pin_id = ${cleanPinId} AND ctp.workspace_id <> ${wid}
      UNION
      SELECT ww.workspace_id FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND LOWER(ww.entity_key) = LOWER(${cleanPinId}) AND ww.workspace_id <> ${wid}
      UNION
      SELECT wnp.workspace_id FROM workspace_newborn_pins wnp WHERE wnp.pin_id = ${cleanPinId} AND wnp.workspace_id <> ${wid}
      UNION
      SELECT wctp.workspace_id FROM workspace_creator_tracked_pins wctp WHERE wctp.pin_id = ${cleanPinId} AND wctp.workspace_id <> ${wid}
      UNION
      SELECT ksp.workspace_id FROM keyword_serp_positions ksp
      WHERE ksp.pin_id = ${cleanPinId} AND ksp.workspace_id <> ${wid}
        AND (
          EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id)
          OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ksp.workspace_id AND kf.workspace_id = ksp.workspace_id)
        )
      UNION
      SELECT kspp.workspace_id FROM keyword_serp_promoted_pins kspp WHERE kspp.pin_id = ${cleanPinId} AND kspp.workspace_id <> ${wid}
      UNION
      SELECT ww_o.workspace_id FROM competitor_board_pins cbp_o
      JOIN competitor_profiles cp_o ON cp_o.id = cbp_o.competitor_id
      JOIN workspace_watchlist ww_o
        ON ww_o.entity_type = 'creator' AND ww_o.sweep_mode = 'full_sweep'
       AND LOWER(ww_o.entity_key) = LOWER(cp_o.username) AND ww_o.workspace_id <> ${wid}
      WHERE cbp_o.pin_id = ${cleanPinId}
      UNION
      SELECT cpgs.workspace_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = ${cleanPinId} AND cpgs.workspace_id <> ${wid} AND cpgs.status = 'crawled'
      UNION
      SELECT cpgs.workspace_id FROM candidate_graph_nodes cgn
      JOIN campaign_pin_graph_seeds cpgs ON cpgs.seed_pin_id = cgn.seed_pin_id
      WHERE cgn.candidate_pin_id = ${cleanPinId} AND cpgs.workspace_id <> ${wid} AND cpgs.status = 'crawled'
      UNION
      SELECT csp.workspace_id FROM competitor_seed_pins csp WHERE csp.pin_id = ${cleanPinId} AND csp.workspace_id <> ${wid}
      UNION
      SELECT csp.workspace_id FROM candidate_graph_nodes cgn_c
      JOIN competitor_seed_pins csp ON csp.pin_id = cgn_c.seed_pin_id
      WHERE cgn_c.candidate_pin_id = ${cleanPinId} AND csp.workspace_id <> ${wid}
    )
    SELECT EXISTS (SELECT 1 FROM caller_links) AS owned,
      (SELECT COUNT(DISTINCT wid)::int FROM other_ws_links) AS other_workspace_count;
  `;

  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  if (!row?.owned) throw makeHttpError(404, `Pin ${cleanPinId} not found in current workspace`, 'NOT_FOUND');
  const otherWorkspaceCount = Number(row.other_workspace_count || 0);
  return { owned: true, otherWorkspaceCount, isSoleOwner: otherWorkspaceCount === 0 };
}

/**
 * Zero-Oracle strict (`allowBrandNew: false`) pin admission guard for internal pin-link routes.
 * Never inspects other workspaces — returns uniform `404` when `throwOnMissing` is true.
 */
export async function assertPinAdmissibleInWorkspace(
  sql,
  pinIds,
  workspaceId,
  { competitorId = null, requireCreatorLink = false, throwOnMissing = false } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const cleanIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds]).map((id) => String(id || '').trim()).filter(Boolean)
  ));
  if (!wid || cleanIds.length === 0) {
    if (throwOnMissing) throw makeHttpError(400, 'Valid pin_id and workspace_id are required.', 'BAD_REQUEST');
    return { admissiblePinIds: [], rejectedPinIds: cleanIds };
  }
  if (!sql || typeof sql !== 'function') return { admissiblePinIds: cleanIds, rejectedPinIds: [] };

  const cid = competitorId !== null && competitorId !== undefined ? Number(competitorId) : null;
  const needCreatorMatch = Boolean(requireCreatorLink || (Number.isInteger(cid) && cid > 0));

  if (!needCreatorMatch && cleanIds.length === 1 && throwOnMissing) {
    await assertPinVisibleWithAnchor(sql, cleanIds[0], wid);
    return { admissiblePinIds: [cleanIds[0]], rejectedPinIds: [] };
  }

  const ownedSet = await queryWorkspaceOwnedPinIds(sql, cleanIds, wid);
  let admissibleSet = new Set(cleanIds.filter((id) => ownedSet.has(id)));

  if (needCreatorMatch && admissibleSet.size > 0) {
    if (!Number.isInteger(cid) || cid <= 0) {
      admissibleSet = new Set();
    } else {
      const candidateIds = Array.from(admissibleSet);
      const matchedRows = await sql`
        SELECT DISTINCT ump.pin_id
        FROM universal_master_pins ump
        JOIN competitor_profiles cp ON cp.id = ${cid}
        WHERE ump.pin_id = ANY(${candidateIds}::text[])
          AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
          AND (
            (${workspaceHasFullSweepCreatorSql(sql, wid, 'cp')}
              AND EXISTS (SELECT 1 FROM competitor_board_pins cbp WHERE cbp.competitor_id = cp.id AND cbp.pin_id = ump.pin_id))
            OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = LOWER(cp.username)
          );
      `;
      admissibleSet = new Set((Array.isArray(matchedRows) ? matchedRows : []).map((r) => String(r?.pin_id || '').trim()).filter(Boolean));
    }
  }

  const admissiblePinIds = cleanIds.filter((id) => admissibleSet.has(id));
  const rejectedPinIds = cleanIds.filter((id) => !admissibleSet.has(id));
  if (throwOnMissing && rejectedPinIds.length > 0) {
    throw makeHttpError(404, `Pin ${rejectedPinIds[0]} not found in current workspace`, 'NOT_FOUND');
  }
  return { admissiblePinIds, rejectedPinIds };
}

/**
 * Zero-Oracle domain admission guard for `POST /api/watchlist` (`entity_type = 'domain'`).
 * Admits `cleanDomain` iff caller `wid` owns >= 1 non-repin pin on `cleanDomain`, has it in
 * `folder_pinned_domains`, OR owns a creator (`metrics_only` or `full_sweep`) whose normalized
 * `website_url` host matches `cleanDomain`. Throws uniform `404` otherwise.
 */
export async function assertDomainAdmissibleInWorkspace(sql, cleanDomain, workspaceId) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const normDomain = String(cleanDomain || '')
    .trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#:].*$/, '').replace(/\.+$/, '').replace(/^www\./, '');
  if (!wid || !normDomain) throw makeHttpError(400, 'Valid domain and workspace_id are required.', 'BAD_REQUEST');
  if (!sql || typeof sql !== 'function') return { admissible: true, domain: normDomain };

  const rows = await sql`
    SELECT (
      EXISTS (
        SELECT 1 FROM folder_pinned_domains fpd
        WHERE fpd.workspace_id = ${wid} AND REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') = ${normDomain}
      )
      OR EXISTS (
        SELECT 1 FROM competitor_profiles cp
        WHERE ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
          AND cp.website_url IS NOT NULL AND BTRIM(cp.website_url) <> ''
          AND NULLIF(REGEXP_REPLACE(REGEXP_REPLACE(COALESCE(SUBSTRING(LOWER(BTRIM(cp.website_url)) FROM '^(?:https?://)?(?:www\\.)?([^/?#:\\s]+)'), ''), '\\.+$', ''), '^www\\.', ''), '') = ${normDomain}
      )
      OR EXISTS (
        SELECT 1 FROM universal_master_pins ump
        WHERE ump.is_repin = FALSE AND LOWER(ump.clean_domain) = ${normDomain}
          AND (
            EXISTS (
              SELECT 1 FROM keyword_serp_positions ksp
              WHERE ksp.workspace_id = ${wid} AND ksp.pin_id = ump.pin_id
                AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
                AND (
                  EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id)
                  OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid})
                )
            )
            OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.pin_id = ump.pin_id AND ctp.is_active = TRUE)
            OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ump.pin_id)
            OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${wid} AND wctp.pin_id = ump.pin_id AND wctp.is_active = TRUE)
            OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND LOWER(ww.entity_key) = LOWER(ump.pin_id))
            OR EXISTS (
              SELECT 1 FROM competitor_board_pins cbp
              JOIN competitor_profiles cp_d ON cp_d.id = cbp.competitor_id
              WHERE cbp.pin_id = ump.pin_id AND ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp_d')}
            )
          )
      )
    ) AS admissible;
  `;

  if (!rows?.[0]?.admissible) throw makeHttpError(404, `Domain ${normDomain} not found in current workspace`, 'NOT_FOUND');
  return { admissible: true, domain: normDomain };
}

/**
 * Parameterized SQL boolean fragment evaluating TRUE iff `workspaceId` visibly owns the pin
 * aliased by `umpAlias` via caller's SERP, tracked pins, Newborn, watchlist, or active `full_sweep`
 * creator catalog (`W5` / `ecosystem` / `curators` isolation).
 */
export function workspaceOwnsVisiblePinSql(sql, workspaceId, umpAlias = 'ump') {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const a = assertSafeTableAlias(umpAlias);
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    const pinCol = sql.unsafe(`${a}.pin_id`);
    return sql`(
      EXISTS (SELECT 1 FROM keyword_serp_positions ksp_v WHERE ksp_v.workspace_id = ${wid} AND ksp_v.pin_id = ${pinCol} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_v WHERE kip_v.workspace_id = ${wid} AND kip_v.keyword_id = ksp_v.keyword_id AND kip_v.pin_id = ksp_v.pin_id) AND (EXISTS (SELECT 1 FROM workspace_keywords wk_v WHERE wk_v.workspace_id = ${wid} AND wk_v.keyword_id = ksp_v.keyword_id) OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_v JOIN keyword_folders kf_v ON kf_v.id = kfi_v.folder_id WHERE kfi_v.keyword_id = ksp_v.keyword_id AND kfi_v.workspace_id = ${wid} AND kf_v.workspace_id = ${wid})))
      OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_v WHERE ctp_v.workspace_id = ${wid} AND ctp_v.pin_id = ${pinCol} AND ctp_v.is_active = TRUE)
      OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_v WHERE wnp_v.workspace_id = ${wid} AND wnp_v.pin_id = ${pinCol})
      OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_v WHERE wctp_v.workspace_id = ${wid} AND wctp_v.pin_id = ${pinCol} AND wctp_v.is_active = TRUE)
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww_v WHERE ww_v.workspace_id = ${wid} AND ww_v.entity_type = 'pin' AND LOWER(ww_v.entity_key) = LOWER(${pinCol}))
      OR EXISTS (SELECT 1 FROM competitor_board_pins cbp_v JOIN competitor_profiles cp_v ON cp_v.id = cbp_v.competitor_id JOIN workspace_watchlist ww_cv ON ww_cv.workspace_id = ${wid} AND ww_cv.entity_type = 'creator' AND ww_cv.sweep_mode = 'full_sweep' AND ww_cv.is_paused = FALSE AND LOWER(ww_cv.entity_key) = LOWER(cp_v.username) WHERE cbp_v.pin_id = ${pinCol})
    )`;
  }
  const s = [
    `(EXISTS (SELECT 1 FROM keyword_serp_positions ksp_v WHERE ksp_v.workspace_id = `,
    ` AND ksp_v.pin_id = ${a}.pin_id AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_v WHERE kip_v.workspace_id = `,
    ` AND kip_v.keyword_id = ksp_v.keyword_id AND kip_v.pin_id = ksp_v.pin_id) AND (EXISTS (SELECT 1 FROM workspace_keywords wk_v WHERE wk_v.workspace_id = `,
    ` AND wk_v.keyword_id = ksp_v.keyword_id) OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_v JOIN keyword_folders kf_v ON kf_v.id = kfi_v.folder_id WHERE kfi_v.keyword_id = ksp_v.keyword_id AND kfi_v.workspace_id = `,
    ` AND kf_v.workspace_id = `,
    `))) OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_v WHERE ctp_v.workspace_id = `,
    ` AND ctp_v.pin_id = ${a}.pin_id AND ctp_v.is_active = TRUE) OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_v WHERE wnp_v.workspace_id = `,
    ` AND wnp_v.pin_id = ${a}.pin_id) OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_v WHERE wctp_v.workspace_id = `,
    ` AND wctp_v.pin_id = ${a}.pin_id AND wctp_v.is_active = TRUE) OR EXISTS (SELECT 1 FROM workspace_watchlist ww_v WHERE ww_v.workspace_id = `,
    ` AND ww_v.entity_type = 'pin' AND LOWER(ww_v.entity_key) = LOWER(${a}.pin_id)) OR EXISTS (SELECT 1 FROM competitor_board_pins cbp_v JOIN competitor_profiles cp_v ON cp_v.id = cbp_v.competitor_id JOIN workspace_watchlist ww_cv ON ww_cv.workspace_id = `,
    ` AND ww_cv.entity_type = 'creator' AND ww_cv.sweep_mode = 'full_sweep' AND ww_cv.is_paused = FALSE AND LOWER(ww_cv.entity_key) = LOWER(cp_v.username) WHERE cbp_v.pin_id = ${a}.pin_id))`
  ];
  const args = [wid, wid, wid, wid, wid, wid, wid, wid, wid, wid];
  return { __sqlFrag: true, strings: s, raw: s, args, toString: () => s.reduce((acc, p, i) => acc + p + (i < args.length ? args[i] : ''), '') };
}
