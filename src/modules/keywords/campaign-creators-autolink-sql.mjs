/**
 * src/modules/keywords/campaign-creators-autolink-sql.mjs
 *
 * Layer-3 Acyclic Set-Based Forward 5-Surface x 3-Column Campaign Creator Auto-Linkers (`<= 240 NL`, 0 SCCs).
 * - Consumes `campaign-creators-surface-sql.mjs` to link alive, non-personal, non-404, non-dismissed
 *   creators across all 5 promoted campaign surfaces x all 3 pin creator columns (`creator_username`,
 *   `origin_creator_username`, `pinner_username`) into eligible `auto_track_serp_creators` folders.
 * - Zero `universal_master_pins` sequential scans, zero `domain_official_user` auto-linking,
 *   zero `candidate_graph_nodes` scans, and full `WS1 === WSN` symmetry.
 */

import { jsonbParam } from '../../db/client.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import {
  creatorIsNonBusinessCachedSql,
  creatorIsPersonalSql,
  creatorNotRemoved404StatusSql
} from '../workspaces/entity-status-sql.mjs';
import { buildValidCreatorHandleWhereSql } from '../fanout/creator-metrics-due-sql.mjs';
import {
  parseOptionalPositiveIntId,
  normalizePositiveIntIdArray,
  buildPinCreatorHandlesLateralSql,
  buildCampaignFiveSurfacePinsSql
} from './campaign-creators-surface-sql.mjs';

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
    SELECT kf.id AS folder_id, kf.workspace_id, kf.name AS folder_name,
           COALESCE(kf.metadata, '{}'::jsonb) AS folder_meta,
           COALESCE(ws.extraction_targets, '{}'::jsonb) AS ws_targets
    FROM keyword_folders kf
    LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
    WHERE (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
      AND (${cleanFid}::int IS NULL OR kf.id = ${cleanFid})
      AND COALESCE(kf.auto_track_serp_creators, ws.auto_track_serp_creators, TRUE) = TRUE
      AND COALESCE(kf.metadata->>'auto_discover_creators', 'true') <> 'false'
      AND COALESCE(kf.metadata->>'pause_competitors', 'false') <> 'true'
      AND COALESCE(kf.metadata->>'block_fleet', 'false') <> 'true'
      AND COALESCE(kf.metadata->>'block_gha_fleet', 'false') <> 'true'
      AND LOWER(COALESCE(kf.metadata->>'status', 'active')) NOT IN ('paused', 'archived')
      ${kwFolderPredSql}
  `;
}

function buildNotDismissedCreatorPredSql(sql, { folderMetaExpr = 'ef.folder_meta', wsTargetsExpr = 'ef.ws_targets', usernameExpr = 'mpc.username' } = {}) {
  const fm = makeRawSqlFragment(sql, folderMetaExpr);
  const wt = makeRawSqlFragment(sql, wsTargetsExpr);
  const u = makeRawSqlFragment(sql, usernameExpr);
  return sql`
    NOT COALESCE(
      jsonb_typeof(${fm}->'dismissed_creators') = 'array'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(${fm}->'dismissed_creators') AS fd(handle)
        WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(fd.handle, ''), '@', ''))) = ${u}
      ),
      FALSE
    )
    AND NOT COALESCE(
      jsonb_typeof(${wt}->'dismissed_creator_handles') = 'array'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(${wt}->'dismissed_creator_handles') AS wd(handle)
        WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(wd.handle, ''), '@', ''))) = ${u}
      ),
      FALSE
    )
  `;
}

/**
 * Set-based forward index-driven 5-surface x 3-col campaign creator auto-linker.
 * Links existing alive, non-personal, non-404, non-dismissed `competitor_profiles` into eligible
 * `auto_track_serp_creators` folders (`metrics_only`, `source = 'serp_auto'`). Ready for Wave 2
 * delegation in `folders-creators-discovery.mjs#linkEligibleSerpCreatorsToFoldersSql` and
 * consumed directly by the zero-crawl backfill CLI.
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

  const eligibleFoldersSql = buildEligibleFoldersCteSql(sql, { workspaceId, folderId, keywordIds: cleanKwIds });
  const surfacePinsSql = buildCampaignFiveSurfacePinsSql(sql, { foldersCteAlias: 'eligible_folders', keywordIds: cleanKwIds });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const pinHandlesSql = buildPinCreatorHandlesLateralSql(sql, { umpAlias: 'ump', lateralAlias: 'h', includeDomainOfficialUser: false });
  const validHandleSql = buildValidCreatorHandleWhereSql(sql, 'ph.username');
  const notRemoved404Sql = creatorNotRemoved404StatusSql(sql, 'cp');
  const isPersonalCpSql = creatorIsPersonalSql(sql, { cpAlias: 'cp' });
  const nonBusinessCachedSql = creatorIsNonBusinessCachedSql(sql, { handleExpr: 'cp.username' });
  const notDismissedSql = buildNotDismissedCreatorPredSql(sql);

  const ctesSql = sql`
    WITH eligible_folders AS MATERIALIZED (${eligibleFoldersSql}),
    surface_folder_pins AS MATERIALIZED (${surfacePinsSql}),
    distinct_surface_pins AS MATERIALIZED (
      SELECT DISTINCT sp.pin_id FROM surface_folder_pins sp
    ),
    pin_handles AS (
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
      WHERE ph.username <> ''
        AND ${validHandleSql}
        AND ${notRemoved404Sql}
        AND NOT COALESCE(${isPersonalCpSql}, FALSE)
        AND NOT COALESCE(${nonBusinessCachedSql}, FALSE)
    ),
    candidate_links AS (
      SELECT DISTINCT
        sfp.folder_id,
        sfp.workspace_id,
        mpc.competitor_id,
        'SERP Auto • ' || COALESCE(NULLIF(BTRIM(ef.folder_name), ''), 'Folder ' || sfp.folder_id::text) AS custom_label
      FROM matched_pin_creators mpc
      JOIN surface_folder_pins sfp ON sfp.pin_id = mpc.pin_id
      JOIN eligible_folders ef ON ef.folder_id = sfp.folder_id AND ef.workspace_id = sfp.workspace_id
      WHERE ${notDismissedSql}
    )
  `;

  if (isDry) {
    const previewRows = await sql`
      ${ctesSql}
      SELECT cl.folder_id, cl.workspace_id, cl.competitor_id
      FROM candidate_links cl
      WHERE NOT EXISTS (
        SELECT 1 FROM folder_competitor_items fci_ex
        WHERE fci_ex.folder_id = cl.folder_id AND fci_ex.competitor_id = cl.competitor_id
      )
      ORDER BY cl.folder_id ASC, cl.competitor_id ASC;
    `;
    const list = Array.isArray(previewRows) ? previewRows : [];
    const folderIds = Array.from(new Set(list.map((r) => Number(r?.folder_id)).filter((n) => Number.isInteger(n) && n > 0))).sort((a, b) => a - b);
    return { linked: 0, candidates: list.length, folder_ids: folderIds, dry_run: true };
  }

  const rows = await sql`
    ${ctesSql}
    INSERT INTO folder_competitor_items (
      folder_id, workspace_id, competitor_id, tracking_mode, custom_label, is_active, source, added_at
    )
    SELECT cl.folder_id, cl.workspace_id, cl.competitor_id, 'metrics_only', cl.custom_label, TRUE, 'serp_auto', NOW()
    FROM candidate_links cl
    ORDER BY cl.folder_id ASC, cl.competitor_id ASC
    ON CONFLICT (folder_id, competitor_id) DO NOTHING
    RETURNING folder_id, workspace_id, competitor_id;
  `;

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
 * Forward index-driven 5-surface x 3-col batch auto-linker for Stage 4 newly hydrated active
 * creators (`[{ competitor_id, username }]`). Zero `universal_master_pins` seq scans, zero
 * `domain_official_user`, zero `candidate_graph_nodes`, full `WS1 === WSN` symmetry.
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
  cleanRows.sort((a, b) => a.competitor_id - b.competitor_id);

  const eligibleFoldersSql = buildEligibleFoldersCteSql(sql, { workspaceId, folderId });
  const surfacePinsSql = buildCampaignFiveSurfacePinsSql(sql, { foldersCteAlias: 'eligible_folders' });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const pinHandlesSql = buildPinCreatorHandlesLateralSql(sql, { umpAlias: 'ump', lateralAlias: 'h', includeDomainOfficialUser: false });
  const notDismissedSql = buildNotDismissedCreatorPredSql(sql);

  const linked = await sql`
    WITH incoming AS MATERIALIZED (
      SELECT u.competitor_id, u.username
      FROM jsonb_to_recordset(${jsonbParam(sql, cleanRows)}) AS u(competitor_id int, username text)
    ),
    eligible_folders AS MATERIALIZED (${eligibleFoldersSql}),
    surface_folder_pins AS MATERIALIZED (${surfacePinsSql}),
    distinct_surface_pins AS MATERIALIZED (
      SELECT DISTINCT sp.pin_id FROM surface_folder_pins sp
    ),
    matched_pin_creators AS MATERIALIZED (
      SELECT DISTINCT dsp.pin_id, inc.competitor_id, inc.username
      FROM distinct_surface_pins dsp
      JOIN universal_master_pins ump ON ump.pin_id = dsp.pin_id
      ${pinHandlesSql}
      JOIN incoming inc
        ON inc.username = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', '')))
      WHERE ${livePinSql}
        AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> ''
    ),
    candidate_links AS (
      SELECT DISTINCT
        sfp.folder_id,
        sfp.workspace_id,
        ef.folder_name,
        mpc.competitor_id
      FROM matched_pin_creators mpc
      JOIN surface_folder_pins sfp ON sfp.pin_id = mpc.pin_id
      JOIN eligible_folders ef ON ef.folder_id = sfp.folder_id AND ef.workspace_id = sfp.workspace_id
      WHERE ${notDismissedSql}
    )
    INSERT INTO folder_competitor_items (
      folder_id, workspace_id, competitor_id, tracking_mode, custom_label, is_active, source, added_at
    )
    SELECT
      cl.folder_id,
      cl.workspace_id,
      cl.competitor_id,
      'metrics_only',
      'SERP Auto • ' || COALESCE(NULLIF(BTRIM(cl.folder_name), ''), 'Folder ' || cl.folder_id::text),
      TRUE,
      'serp_auto',
      NOW()
    FROM candidate_links cl
    ORDER BY cl.folder_id ASC, cl.competitor_id ASC
    ON CONFLICT (folder_id, competitor_id) DO NOTHING
    RETURNING id;
  `;
  return Array.isArray(linked) ? linked.length : 0;
}
