/**
 * src/modules/keywords/campaign-creators-autolink-sql.mjs
 *
 * Layer-3 Acyclic Set-Based Forward 5-Surface x 4-Column Campaign Creator Auto-Linkers (`<= 418 NL`, 0 SCCs).
 * - Consumes `campaign-creators-surface-sql.mjs` to link alive, non-personal, non-404, non-dismissed
 *   creators across all 5 promoted campaign surfaces x all 4 pin creator attributions (`creator_username`,
 *   `origin_creator_username`, `pinner_username`, `domain_official_username`) into eligible
 *   `auto_track_serp_creators` folders using relational `workspace_dismissed_creators` anti-joins.
 * - Zero `universal_master_pins` sequential scans, zero `candidate_graph_nodes` scans,
 *   and full `WS1 === WSN` symmetry.
 * - PR-16D (`Migration 019`) handoff: `idx_ump_all4_creator_handles_gin` partial 4-column functional GIN
 *   index will enable inverted handle-first lookup on `universal_master_pins` while preserving 4-col parity.
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { activeCreatorFolderFilterSql } from '../../lib/sql-guards.mjs';
import {
  buildFolderNotDismissedCreatorSql,
  lockCreatorDismissalTx
} from '../workspaces/creator-dismissals-sql.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import { buildCampaignFiveSurfacePinsSql } from '../workspaces/campaign-scope-sql.mjs';
import {
  CREATOR_NON_BUSINESS_CACHE_KIND,
  buildValidCreatorHandleWhereSql
} from '../workspaces/creator-metrics-due-sql.mjs';
import {
  parseOptionalPositiveIntId,
  normalizePositiveIntIdArray,
  buildPinCreatorRawHandlesLateralSql
} from '../workspaces/campaign-creators-surface-sql.mjs';

const CREATOR_NON_BUSINESS_CACHE_COUNTRY = 'GL';

function buildEligibleFoldersCteSql(sql, { workspaceId = null, folderId = null, keywordIds = null } = {}) {
  const cleanWid = parseOptionalPositiveIntId(workspaceId);
  const cleanFid = parseOptionalPositiveIntId(folderId);
  const cleanKwIds = normalizePositiveIntIdArray(keywordIds);
  const kwFolderPredSql = cleanKwIds && cleanKwIds.length > 0
    ? sql`AND EXISTS (
        SELECT 1 FROM keyword_folder_items kfi_scope
        WHERE kfi_scope.folder_id = kf.id
          AND kfi_scope.workspace_id = kf.workspace_id
          AND kfi_scope.is_active = TRUE
          AND kfi_scope.keyword_id = ANY(${cleanKwIds}::int[])
      )`
    : sql``;
  return sql`
    SELECT kf.id AS folder_id, kf.workspace_id, kf.name AS folder_name
    FROM keyword_folders kf
    LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
    WHERE (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
      AND (${cleanFid}::int IS NULL OR kf.id = ${cleanFid})
      AND COALESCE(kf.auto_track_serp_creators, ws.auto_track_serp_creators, TRUE) = TRUE
      AND ${activeCreatorFolderFilterSql(sql, 'kf')}
      ${kwFolderPredSql}
  `;
}

async function lockWorkspaceUsernamesMapTx(tx, byWorkspace) {
  const sortedWids = Array.from(byWorkspace.keys()).sort((a, b) => a - b);
  for (const wid of sortedWids) {
    await lockCreatorDismissalTx(tx, wid, Array.from(byWorkspace.get(wid)));
  }
}

function buildEligibleAutolinkCtesSql(db, { workspaceId = null, folderId = null, cleanKwIds = null } = {}) {
  const eligibleFoldersSql = buildEligibleFoldersCteSql(db, { workspaceId, folderId, keywordIds: cleanKwIds });
  const surfacePinsSql = buildCampaignFiveSurfacePinsSql(db, { foldersCteAlias: 'eligible_folders', keywordIds: cleanKwIds });
  const livePinSql = liveMasterPinPredicateSql(db, 'ump');
  const pinHandlesSql = buildPinCreatorRawHandlesLateralSql(db, { umpAlias: 'ump', lateralAlias: 'h' });
  const validHandleMpcSql = buildValidCreatorHandleWhereSql(db, 'mpc.username');
  const notDismissedSql = buildFolderNotDismissedCreatorSql(db, {
    workspaceIdExpr: 'sfp.workspace_id',
    folderIdExpr: 'sfp.folder_id',
    usernameExpr: 'mpc.username',
    alias: 'wdc'
  });

  return db`
    WITH eligible_folders AS MATERIALIZED (${eligibleFoldersSql}),
    surface_folder_pins AS MATERIALIZED (
      SELECT DISTINCT raw_sp.folder_id, raw_sp.workspace_id, raw_sp.pin_id
      FROM (${surfacePinsSql}) raw_sp
    ),
    distinct_surface_pins AS MATERIALIZED (
      SELECT DISTINCT sp.pin_id FROM surface_folder_pins sp
    ),
    non_biz_handles AS MATERIALIZED (
      SELECT tc_nb.filter_key AS username
      FROM trends_cache tc_nb
      WHERE tc_nb.cache_kind = ${CREATOR_NON_BUSINESS_CACHE_KIND}
        AND tc_nb.country = ${CREATOR_NON_BUSINESS_CACHE_COUNTRY}
        AND tc_nb.expires_at > NOW()
    ),
    pin_handles AS MATERIALIZED (
      SELECT DISTINCT dsp.pin_id, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', ''))) AS username
      FROM distinct_surface_pins dsp
      JOIN universal_master_pins ump ON ump.pin_id = dsp.pin_id
      ${pinHandlesSql}
      WHERE ${livePinSql}
        AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> ''
    ),
    matched_pin_creators AS MATERIALIZED (
      SELECT ph.pin_id, cp.id AS competitor_id, cp.username
      FROM pin_handles ph
      JOIN competitor_profiles cp ON cp.username = ph.username
      LEFT JOIN non_biz_handles nbh ON nbh.username = cp.username
      WHERE ph.username <> ''
        AND COALESCE(cp.profile_status, 'active') NOT IN ('removed_404', 'personal')
        AND cp.deleted_at IS NULL
        AND nbh.username IS NULL
    ),
    candidate_links AS (
      SELECT DISTINCT
        sfp.folder_id,
        sfp.workspace_id,
        mpc.competitor_id,
        mpc.username,
        'SERP Auto • ' || COALESCE(NULLIF(BTRIM(ef.folder_name), ''), 'Folder ' || sfp.folder_id::text) AS custom_label
      FROM matched_pin_creators mpc
      JOIN surface_folder_pins sfp ON sfp.pin_id = mpc.pin_id
      JOIN eligible_folders ef ON ef.folder_id = sfp.folder_id AND ef.workspace_id = sfp.workspace_id
      WHERE ${validHandleMpcSql}
        AND ${notDismissedSql}
    )
  `;
}

export { buildEligibleAutolinkCtesSql as buildEligibleAutolinkCtesSqlForTest };

/**
 * Set-based forward index-driven 5-surface x 4-col campaign creator auto-linker.
 * Links existing alive, non-personal, non-404, non-dismissed `competitor_profiles` into eligible
 * `auto_track_serp_creators` folders (`metrics_only`, `source = 'serp_auto'`).
 */
export async function linkEligibleCampaignCreatorsToFoldersSql(sql, {
  workspaceId = null,
  folderId = null,
  keywordIds = null,
  dryRun = false
} = {}) {
  const isDry = Boolean(dryRun);
  if (!sql || typeof sql !== 'function') {
    return isDry ? { linked: 0, candidates: 0, folder_ids: [], dry_run: true } : { linked: 0, folder_ids: [] };
  }
  const hasKwArr = Array.isArray(keywordIds);
  const cleanKwIds = normalizePositiveIntIdArray(keywordIds);
  if (hasKwArr && (!cleanKwIds || cleanKwIds.length === 0)) {
    return isDry ? { linked: 0, candidates: 0, folder_ids: [], dry_run: true } : { linked: 0, folder_ids: [] };
  }

  if (isDry) {
    const ctesSql = buildEligibleAutolinkCtesSql(sql, { workspaceId, folderId, cleanKwIds });
    const previewRows = await sql`
      ${ctesSql}
      SELECT cl.folder_id, cl.workspace_id, cl.competitor_id
      FROM candidate_links cl
      WHERE NOT EXISTS (
        SELECT 1 FROM folder_competitor_items fci_ex
        WHERE fci_ex.folder_id = cl.folder_id AND fci_ex.competitor_id = cl.competitor_id
      )
      ORDER BY cl.username ASC, cl.folder_id ASC;
    `;
    const list = Array.isArray(previewRows) ? previewRows : [];
    const folderIds = Array.from(new Set(list.map((r) => Number(r?.folder_id)).filter((n) => Number.isInteger(n) && n > 0))).sort((a, b) => a - b);
    return { linked: 0, candidates: list.length, folder_ids: folderIds, dry_run: true };
  }

  const rows = await runInTx(sql, async (tx) => {
    const pendingRows = await tx`
      ${buildEligibleAutolinkCtesSql(tx, { workspaceId, folderId, cleanKwIds })}
      SELECT DISTINCT cl.folder_id, cl.workspace_id, cl.competitor_id, cl.username, cl.custom_label
      FROM candidate_links cl
      WHERE NOT EXISTS (
        SELECT 1 FROM folder_competitor_items fci_ex
        WHERE fci_ex.folder_id = cl.folder_id AND fci_ex.competitor_id = cl.competitor_id
      )
      ORDER BY cl.workspace_id ASC, cl.username ASC, cl.folder_id ASC;
    `;
    if (!Array.isArray(pendingRows) || pendingRows.length === 0) return [];

    const byWorkspace = new Map();
    const pendingCandidates = [];
    const seenLinks = new Set();
    for (const r of pendingRows) {
      const wid = parseOptionalPositiveIntId(r?.workspace_id);
      const fid = parseOptionalPositiveIntId(r?.folder_id);
      const cid = parseOptionalPositiveIntId(r?.competitor_id);
      const uname = normalizePinterestUsername(r?.username);
      if (!wid || !uname) continue;
      if (!byWorkspace.has(wid)) byWorkspace.set(wid, new Set());
      byWorkspace.get(wid).add(uname);
      if (!fid || !cid) continue;
      const key = `${fid}:${cid}`;
      if (!seenLinks.has(key)) {
        seenLinks.add(key);
        pendingCandidates.push({
          folder_id: fid,
          workspace_id: wid,
          competitor_id: cid,
          username: uname,
          custom_label: typeof r?.custom_label === 'string' && r.custom_label.trim()
            ? r.custom_label.trim()
            : `SERP Auto • Folder ${fid}`
        });
      }
    }
    if (pendingCandidates.length === 0) return [];
    if (byWorkspace.size > 0) {
      await lockWorkspaceUsernamesMapTx(tx, byWorkspace);
    }

    const notDismissedSql = buildFolderNotDismissedCreatorSql(tx, {
      workspaceIdExpr: 'p.workspace_id',
      folderIdExpr: 'p.folder_id',
      usernameExpr: 'cp.username',
      alias: 'wdc'
    });

    return await tx`
      WITH candidate_links AS (
        SELECT p.folder_id, p.workspace_id, cp.id AS competitor_id, cp.username, p.custom_label
        FROM jsonb_to_recordset(${jsonbParam(tx, pendingCandidates)}) AS p(
          folder_id int, workspace_id int, competitor_id int, username text, custom_label text
        )
        JOIN competitor_profiles cp ON cp.id = p.competitor_id AND cp.username = p.username
        JOIN keyword_folders kf ON kf.id = p.folder_id AND kf.workspace_id = p.workspace_id
        LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
        WHERE COALESCE(cp.profile_status, 'active') NOT IN ('removed_404', 'personal')
          AND cp.deleted_at IS NULL
          AND COALESCE(kf.auto_track_serp_creators, ws.auto_track_serp_creators, TRUE) = TRUE
          AND ${activeCreatorFolderFilterSql(tx, 'kf')}
          AND ${notDismissedSql}
      )
      INSERT INTO folder_competitor_items (
        folder_id, workspace_id, competitor_id, tracking_mode, custom_label, is_active, source, added_at
      )
      SELECT cl.folder_id, cl.workspace_id, cl.competitor_id, 'metrics_only', cl.custom_label, TRUE, 'serp_auto', NOW()
      FROM candidate_links cl
      ORDER BY cl.username ASC, cl.folder_id ASC
      ON CONFLICT (folder_id, competitor_id) DO NOTHING
      RETURNING folder_id, workspace_id, competitor_id;
    `;
  });

  const linkedRows = Array.isArray(rows) ? rows : [];
  const seenFolders = new Map();
  for (const r of linkedRows) {
    const fid = Number(r?.folder_id);
    const wid = parsePositiveWorkspaceId(r?.workspace_id) || DEFAULT_WORKSPACE_ID;
    if (Number.isInteger(fid) && fid > 0 && !seenFolders.has(fid)) {
      seenFolders.set(fid, wid);
      invalidateFolderCache(fid, wid);
    }
  }
  return { linked: linkedRows.length, folder_ids: Array.from(seenFolders.keys()).sort((a, b) => a - b) };
}

/**
 * Forward index-driven 5-surface x 4-col batch auto-linker for Stage 4 newly hydrated active
 * creators (`[{ competitor_id, username }]`). Zero `universal_master_pins` seq scans, zero
 * `candidate_graph_nodes`, relational `workspace_dismissed_creators` anti-join, full `WS1 === WSN` symmetry.
 */
export async function linkSpecificCreatorsToEligibleFoldersSql(sql, activeRows = [], {
  workspaceId = null,
  folderId = null
} = {}) {
  const cleanRows = [];
  const seen = new Set();
  for (const r of (Array.isArray(activeRows) ? activeRows : [])) {
    const cid = parseOptionalPositiveIntId(r?.competitor_id ?? r?.id);
    const username = normalizePinterestUsername(r?.username);
    if (!cid || !username || seen.has(cid)) continue;
    seen.add(cid);
    cleanRows.push({ competitor_id: cid, username });
  }
  if (!sql || typeof sql !== 'function' || cleanRows.length === 0) return 0;
  cleanRows.sort((a, b) => (a.username < b.username ? -1 : (a.username > b.username ? 1 : 0)));
  const cleanUsernames = cleanRows.map((r) => r.username);
  const cleanWid = parseOptionalPositiveIntId(workspaceId);

  const linked = await runInTx(sql, async (tx) => {
    let lockedWids = [];
    if (cleanWid !== null) {
      await lockCreatorDismissalTx(tx, cleanWid, cleanUsernames);
      lockedWids = [cleanWid];
    } else {
      const wsRows = await tx`
        SELECT DISTINCT ef.workspace_id
        FROM (${buildEligibleFoldersCteSql(tx, { workspaceId: null, folderId })}) ef
        ORDER BY ef.workspace_id ASC;
      `;
      if (!Array.isArray(wsRows) || wsRows.length === 0) return [];
      lockedWids = Array.from(new Set(
        wsRows.map((r) => parseOptionalPositiveIntId(r?.workspace_id)).filter((n) => n !== null)
      )).sort((a, b) => a - b);
      for (const wid of lockedWids) {
        await lockCreatorDismissalTx(tx, wid, cleanUsernames);
      }
    }

    const eligibleFoldersSql = buildEligibleFoldersCteSql(tx, { workspaceId, folderId });
    const surfacePinsSql = buildCampaignFiveSurfacePinsSql(tx, { foldersCteAlias: 'eligible_folders' });
    const livePinSql = liveMasterPinPredicateSql(tx, 'ump');
    const notDismissedSql = buildFolderNotDismissedCreatorSql(tx, {
      workspaceIdExpr: 'sfp.workspace_id',
      folderIdExpr: 'sfp.folder_id',
      usernameExpr: 'mpc.username',
      alias: 'wdc'
    });
    const wsLockGuardSql = (cleanWid === null && lockedWids.length > 0)
      ? tx`AND sfp.workspace_id = ANY(${lockedWids}::int[])`
      : tx``;
    const rawFolderWsGuardSql = (cleanWid === null && lockedWids.length > 0)
      ? tx`AND ef.workspace_id = ANY(${lockedWids}::int[])`
      : tx``;

    return await tx`
      WITH incoming AS MATERIALIZED (
        SELECT cp.id AS competitor_id, cp.username
        FROM jsonb_to_recordset(${jsonbParam(tx, cleanRows)}) AS u(competitor_id int, username text)
        JOIN competitor_profiles cp ON cp.id = u.competitor_id AND cp.username = u.username
        WHERE COALESCE(cp.profile_status, 'active') NOT IN ('removed_404', 'personal')
          AND cp.deleted_at IS NULL
      ),
      non_biz_handles AS MATERIALIZED (
        SELECT tc_nb.filter_key AS username
        FROM trends_cache tc_nb
        WHERE tc_nb.cache_kind = ${CREATOR_NON_BUSINESS_CACHE_KIND}
          AND tc_nb.country = ${CREATOR_NON_BUSINESS_CACHE_COUNTRY}
          AND tc_nb.filter_key = ANY(${cleanUsernames}::text[])
          AND tc_nb.expires_at > NOW()
      ),
      eligible_incoming AS MATERIALIZED (
        SELECT cp.competitor_id, cp.username
        FROM incoming cp
        LEFT JOIN non_biz_handles nbh ON nbh.username = cp.username
        WHERE nbh.username IS NULL
      ),
      raw_eligible_folders AS MATERIALIZED (${eligibleFoldersSql}),
      unlinked_targets AS MATERIALIZED (
        SELECT ef.folder_id, ef.workspace_id, ef.folder_name, inc.competitor_id, inc.username
        FROM raw_eligible_folders ef
        CROSS JOIN eligible_incoming inc
        LEFT JOIN folder_competitor_items fci_ex
          ON fci_ex.folder_id = ef.folder_id AND fci_ex.competitor_id = inc.competitor_id
        WHERE fci_ex.id IS NULL ${rawFolderWsGuardSql}
      ),
      eligible_folders AS MATERIALIZED (
        SELECT DISTINCT folder_id, workspace_id, folder_name FROM unlinked_targets
      ),
      surface_folder_pins AS MATERIALIZED (
        SELECT DISTINCT raw_sp.folder_id, raw_sp.workspace_id, raw_sp.pin_id
        FROM (${surfacePinsSql}) raw_sp
      ),
      distinct_surface_pins AS MATERIALIZED (
        SELECT DISTINCT sp.pin_id FROM surface_folder_pins sp ORDER BY sp.pin_id ASC
      ),
      pin_handles AS MATERIALIZED (
        SELECT DISTINCT dsp.pin_id, h_norm.username
        FROM distinct_surface_pins dsp
        JOIN universal_master_pins ump ON ump.pin_id = dsp.pin_id
        CROSS JOIN LATERAL (
          VALUES
            (ump.creator_username),
            (NULLIF(ump.origin_creator_username, COALESCE(ump.creator_username, ''))),
            (NULLIF(NULLIF(ump.pinner_username, COALESCE(ump.creator_username, '')), COALESCE(ump.origin_creator_username, ''))),
            (NULLIF(ump.domain_official_username, COALESCE(ump.creator_username, '')))
        ) AS h(raw_username)
        CROSS JOIN LATERAL (
          SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', ''))) AS username
        ) h_norm
        WHERE ${livePinSql}
          AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> ''
          AND h_norm.username <> ''
          AND h_norm.username = ANY(${cleanUsernames}::text[])
      ),
      matched_pin_creators AS MATERIALIZED (
        SELECT DISTINCT ph.pin_id, inc.competitor_id, inc.username
        FROM pin_handles ph
        JOIN eligible_incoming inc ON inc.username = ph.username
      ),
      candidate_links AS (
        SELECT DISTINCT
          sfp.folder_id, sfp.workspace_id, ut.folder_name, mpc.competitor_id, mpc.username
        FROM matched_pin_creators mpc
        JOIN surface_folder_pins sfp ON sfp.pin_id = mpc.pin_id
        JOIN unlinked_targets ut
          ON ut.folder_id = sfp.folder_id AND ut.workspace_id = sfp.workspace_id AND ut.competitor_id = mpc.competitor_id
        WHERE ${notDismissedSql} ${wsLockGuardSql}
      )
      INSERT INTO folder_competitor_items (
        folder_id, workspace_id, competitor_id, tracking_mode, custom_label, is_active, source, added_at
      )
      SELECT
        cl.folder_id, cl.workspace_id, cl.competitor_id, 'metrics_only',
        'SERP Auto • ' || COALESCE(NULLIF(BTRIM(cl.folder_name), ''), 'Folder ' || cl.folder_id::text),
        TRUE, 'serp_auto', NOW()
      FROM candidate_links cl
      ORDER BY cl.username ASC, cl.folder_id ASC
      ON CONFLICT (folder_id, competitor_id) DO NOTHING
      RETURNING id;
    `;
  });
  return Array.isArray(linked) ? linked.length : 0;
}
