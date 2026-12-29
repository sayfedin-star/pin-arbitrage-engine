/**
 * scripts/lib/phase1b-due-pins-sql.mjs
 *
 * Layer-6 Skinny Phase-1B Due-Pin Discovery SSOT (`<= 418 NL`, 0 SCCs).
 * Discovers deterministically ordered due velocity pins across all 3 execution modes
 * (`keyword_sweep`, `folder_pin_partition`, `pin_partition`) with zero heavy UMP columns,
 * zero `jsonb_agg`, zero `% 20` sharding, and strict tx-safe execution inside or outside `runInTx`.
 */

import { withDbRetry } from '../../src/db/client.mjs';
import { normalizePositiveIntList } from '../../src/lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { activeVelocityCampaignFilterSql, trackedCreatorPinWatchlistGuardSql } from '../../src/lib/sql-guards.mjs';
import {
  buildCampaignNotDismissedPinSql,
  buildNewbornNotDismissedPinSql
} from '../../src/modules/workspaces/campaign-dismissals-sql.mjs';
import {
  creatorNotPersonalStatusSql,
  creatorNotRemoved404StatusSql
} from '../../src/modules/workspaces/entity-status-sql.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { resolvePhase1BForceFlags, phase1bDuePinPredicateSql } from './keyword-velocity-hydrate.mjs';

const DISCOVERY_RETRY_OPTS = Object.freeze({
  maxRetries: 2,
  baseDelayMs: 1500,
  maxDelayMs: 6000,
  retryOnStatementTimeout: true
});

function resolveRowBestRank(row) {
  const candidates = [row?.best_rank, row?.rank_position, row?.guest_rank_position, row?.last_known_rank, row?.last_known_guest_rank];
  let best = 9999;
  for (const raw of candidates) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0 && n < best) best = Math.trunc(n);
  }
  return best;
}

function normalizeTargetTerms(targetTerms) {
  if (!Array.isArray(targetTerms) || targetTerms.length === 0) return [];
  return Array.from(new Set(targetTerms.map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean)));
}

async function queryKeywordSweepSerpPins(db, execQuery, { wid, hasScopedKwIds, kwIds, liveUmpSql, dueSql }) {
  if (hasScopedKwIds) {
    if (kwIds.length === 0) return [];
    return await execQuery(() => db`
      SELECT DISTINCT ON (ksp.pin_id)
        ksp.pin_id,
        ksp.is_displaced,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999))::int AS best_rank
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.keyword_id = ANY(${kwIds}::int[])
        AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
        AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
        AND ${liveUmpSql} ${dueSql}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      ORDER BY ksp.pin_id ASC, ksp.is_displaced ASC,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999)) ASC;`);
  }

  return await execQuery(() => db`
    WITH active_velocity_ws_keywords AS MATERIALIZED (
      SELECT DISTINCT kfi.workspace_id, kfi.keyword_id
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      WHERE kfi.is_active = TRUE AND (${wid}::int IS NULL OR kf.workspace_id = ${wid})
        AND ${activeVelocityCampaignFilterSql(db, 'kf')}
      UNION
      SELECT wk.workspace_id, wk.keyword_id
      FROM workspace_keywords wk
      WHERE wk.is_active = TRUE AND (${wid}::int IS NULL OR wk.workspace_id = ${wid})
        AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.workspace_id = wk.workspace_id AND kfi_any.keyword_id = wk.keyword_id)
    )
    SELECT DISTINCT ON (ksp.pin_id)
      ksp.pin_id,
      ksp.is_displaced,
      LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999))::int AS best_rank
    FROM keyword_serp_positions ksp
    JOIN active_velocity_ws_keywords awk ON awk.workspace_id = ksp.workspace_id AND awk.keyword_id = ksp.keyword_id
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
      AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
      AND ${liveUmpSql} ${dueSql}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    ORDER BY ksp.pin_id ASC, ksp.is_displaced ASC,
      LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999)) ASC;`);
}

async function queryGlobalStandalonePoolPins(db, execQuery, { wid, liveUmpSql, dueSql }) {
  const ctpNotDismissedSql = buildCampaignNotDismissedPinSql(db, {
    workspaceIdExpr: 'ctp.workspace_id', folderIdExpr: 'ctp.folder_id', pinIdExpr: 'ctp.pin_id'
  });
  const wnpNotDismissedSql = buildNewbornNotDismissedPinSql(db, { wnpAlias: 'wnp' });

  const ctpRows = await execQuery(() => db`
    SELECT DISTINCT ctp.pin_id FROM campaign_tracked_pins ctp
    JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
    JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
    WHERE ctp.is_active = TRUE AND ctp.pin_id ~ '^[0-9]{10,30}$'
      AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid}) AND ${activeVelocityCampaignFilterSql(db, 'kf')}
      AND ${ctpNotDismissedSql} AND ${liveUmpSql} ${dueSql};`);

  const wwRows = await execQuery(() => db`
    SELECT DISTINCT ww.entity_key AS pin_id FROM workspace_watchlist ww
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
    JOIN universal_master_pins ump ON ump.pin_id = ww.entity_key
    WHERE ww.entity_type = 'pin' AND ww.is_paused = FALSE
      AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      AND ww.entity_key ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
      AND ${liveUmpSql} ${dueSql};`);

  const wnpRows = await execQuery(() => db`
    SELECT DISTINCT wnp.pin_id FROM workspace_newborn_pins wnp
    JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
    WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted') AND wnp.pin_id ~ '^[0-9]{10,30}$'
      AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
      AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(db, 'kf')})
      AND ${wnpNotDismissedSql} AND ${liveUmpSql} ${dueSql};`);

  const wctpRows = await execQuery(() => db`
    SELECT DISTINCT wctp.pin_id FROM public.workspace_creator_tracked_pins wctp
    INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
    JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
    WHERE wctp.is_active = TRUE AND wctp.pin_id ~ '^[0-9]{10,30}$'
      AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid})
      AND ${creatorNotRemoved404StatusSql(db, 'cp')} AND ${creatorNotPersonalStatusSql(db, 'cp')}
      AND ${trackedCreatorPinWatchlistGuardSql(db, { wctpAlias: 'wctp', cpAlias: 'cp' })}
      AND ${liveUmpSql} ${dueSql};`);

  const cbpRows = await execQuery(() => db`
    SELECT DISTINCT cbp.pin_id FROM competitor_board_pins cbp
    JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
    JOIN workspace_watchlist ww ON ww.entity_type = 'creator' AND ww.entity_key = cp.username
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
    JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
    WHERE ww.is_paused = FALSE AND ww.sweep_mode = 'full_sweep'
      AND COALESCE(ws.watchlist_full_sweep_enabled, TRUE) = TRUE
      AND cbp.pin_id ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
      AND ${liveUmpSql} ${dueSql};`);

  return [
    ...(Array.isArray(ctpRows) ? ctpRows : []),
    ...(Array.isArray(wwRows) ? wwRows : []),
    ...(Array.isArray(wnpRows) ? wnpRows : []),
    ...(Array.isArray(wctpRows) ? wctpRows : []),
    ...(Array.isArray(cbpRows) ? cbpRows : [])
  ];
}

async function queryFolderSerpPins(db, execQuery, { wid, fid, kwIds, cleanTerms, liveUmpSql, dueSql }) {
  if (cleanTerms.length > 0 && kwIds.length > 0) {
    return await execQuery(() => db`
      SELECT DISTINCT ON (ksp.pin_id) ksp.pin_id, ksp.is_displaced,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999))::int AS best_rank
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.folder_id = ${fid} AND (${wid}::int IS NULL OR kfi.workspace_id = ${wid})
        AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(db, 'kf')}
        AND LOWER(tk.keyword) = ANY(${cleanTerms}) AND ksp.keyword_id = ANY(${kwIds}::int[])
        AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> '' AND ${liveUmpSql} ${dueSql}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      ORDER BY ksp.pin_id ASC, ksp.is_displaced ASC,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999)) ASC;`);
  }
  if (cleanTerms.length > 0) {
    return await execQuery(() => db`
      SELECT DISTINCT ON (ksp.pin_id) ksp.pin_id, ksp.is_displaced,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999))::int AS best_rank
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.folder_id = ${fid} AND (${wid}::int IS NULL OR kfi.workspace_id = ${wid})
        AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(db, 'kf')}
        AND LOWER(tk.keyword) = ANY(${cleanTerms})
        AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> '' AND ${liveUmpSql} ${dueSql}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      ORDER BY ksp.pin_id ASC, ksp.is_displaced ASC,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999)) ASC;`);
  }
  if (kwIds.length > 0) {
    return await execQuery(() => db`
      SELECT DISTINCT ON (ksp.pin_id) ksp.pin_id, ksp.is_displaced,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999))::int AS best_rank
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.folder_id = ${fid} AND (${wid}::int IS NULL OR kfi.workspace_id = ${wid})
        AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(db, 'kf')}
        AND ksp.keyword_id = ANY(${kwIds}::int[])
        AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> '' AND ${liveUmpSql} ${dueSql}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      ORDER BY ksp.pin_id ASC, ksp.is_displaced ASC,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999)) ASC;`);
  }
  return await execQuery(() => db`
    SELECT DISTINCT ON (ksp.pin_id) ksp.pin_id, ksp.is_displaced,
      LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999))::int AS best_rank
    FROM keyword_serp_positions ksp
    JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
    JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE kfi.folder_id = ${fid} AND (${wid}::int IS NULL OR kfi.workspace_id = ${wid})
      AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(db, 'kf')}
      AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> '' AND ${liveUmpSql} ${dueSql}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    ORDER BY ksp.pin_id ASC, ksp.is_displaced ASC,
      LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999)) ASC;`);
}

async function queryFolderPartitionPins(db, execQuery, {
  wid, fid, hasScopedKwIds, kwIds, cleanTerms, includeStandalonePools, liveUmpSql, dueSql
}) {
  const serpRows = (!hasScopedKwIds || kwIds.length > 0)
    ? await queryFolderSerpPins(db, execQuery, { wid, fid, kwIds, cleanTerms, liveUmpSql, dueSql })
    : [];
  let standaloneRows = [];
  if (includeStandalonePools !== false) {
    const ctpNotDismissedSql = buildCampaignNotDismissedPinSql(db, {
      workspaceIdExpr: 'ctp.workspace_id', folderIdExpr: 'ctp.folder_id', pinIdExpr: 'ctp.pin_id'
    });
    const wnpNotDismissedSql = buildNewbornNotDismissedPinSql(db, { wnpAlias: 'wnp', folderId: fid });
    const ctpRows = await execQuery(() => db`
      SELECT DISTINCT ctp.pin_id FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fid} AND ctp.is_active = TRUE AND ctp.pin_id ~ '^[0-9]{10,30}$'
        AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid}) AND ${activeVelocityCampaignFilterSql(db, 'kf')}
        AND ${ctpNotDismissedSql} AND ${liveUmpSql} ${dueSql};`);
    const wnpRows = await execQuery(() => db`
      SELECT DISTINCT wnp.pin_id FROM workspace_newborn_pins wnp
      JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.folder_id = ${fid} AND wnp.stage IN ('discovered', 'watchlist', 'promoted')
        AND wnp.pin_id ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
        AND ${activeVelocityCampaignFilterSql(db, 'kf')} AND ${wnpNotDismissedSql} AND ${liveUmpSql} ${dueSql};`);
    standaloneRows = [...(Array.isArray(ctpRows) ? ctpRows : []), ...(Array.isArray(wnpRows) ? wnpRows : [])];
  }
  return { serpRows: Array.isArray(serpRows) ? serpRows : [], standaloneRows };
}

async function querySingleKeywordPartitionPins(db, execQuery, { wid, kid, liveUmpSql, dueSql }) {
  const rows = wid !== null
    ? await execQuery(() => db`
        SELECT DISTINCT ON (ksp.pin_id) ksp.pin_id, ksp.is_displaced,
          LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999))::int AS best_rank
        FROM keyword_serp_positions ksp
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE ksp.keyword_id = ${kid} AND ksp.workspace_id = ${wid}
          AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> '' AND ${liveUmpSql} ${dueSql}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
        ORDER BY ksp.pin_id ASC, ksp.is_displaced ASC,
          LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999)) ASC;`)
    : await execQuery(() => db`
        SELECT DISTINCT ON (ksp.pin_id) ksp.pin_id, ksp.is_displaced,
          LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999))::int AS best_rank
        FROM keyword_serp_positions ksp
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE ksp.keyword_id = ${kid}
          AND (
            EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
              WHERE kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(db, 'kf')})
            OR (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
              AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.workspace_id = ksp.workspace_id AND kfi_any.keyword_id = ksp.keyword_id))
          )
          AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> '' AND ${liveUmpSql} ${dueSql}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
        ORDER BY ksp.pin_id ASC, ksp.is_displaced ASC,
          LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999)) ASC;`);
  return Array.isArray(rows) ? rows : [];
}

/**
 * Discovers deduplicated, priority-ordered due Phase-1B pins (`{ pin_id, priority_tier }`)
 * across `keyword_sweep`, `folder_pin_partition`, or `pin_partition` surfaces.
 */
export async function discoverOrderedDueVelocityPins(sql, options = {}) {
  if (typeof sql !== 'function') return [];
  const {
    mode = 'keyword_sweep', workspaceId = null, folderId = null, keywordId = null,
    scopedKeywordIds = null, targetTerms = null, targetUtcDate = null, includeStandalonePools = true,
    emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7, maxLimit = 0
  } = options || {};

  const isInsideTx = Boolean(sql && typeof sql.savepoint === 'function' && typeof sql.begin !== 'function');
  const db = isInsideTx ? sql : (sql?.noRetry || sql);
  const execQuery = (fn) => (isInsideTx ? fn() : withDbRetry(fn, DISCOVERY_RETRY_OPTS));

  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  const hasScopedKwIds = scopedKeywordIds !== null && scopedKeywordIds !== undefined;
  const kwIds = hasScopedKwIds ? normalizePositiveIntList(scopedKeywordIds) : [];
  const kid = toPositiveIntOrNull(keywordId) ?? (kwIds.length > 0 ? kwIds[0] : null);
  const cleanTerms = normalizeTargetTerms(targetTerms);

  const { bypassSameDaySkip } = resolvePhase1BForceFlags(options);
  const liveUmpSql = liveMasterPinPredicateSql(db, 'ump');
  const dueSql = phase1bDuePinPredicateSql(db, {
    alias: 'ump', bypassSameDaySkip, targetUtcDate, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays
  });

  let serpRows = [];
  let standaloneRows = [];
  if (mode === 'folder_pin_partition') {
    if (fid === null) return [];
    const res = await queryFolderPartitionPins(db, execQuery, {
      wid, fid, hasScopedKwIds, kwIds, cleanTerms, includeStandalonePools, liveUmpSql, dueSql
    });
    serpRows = res.serpRows;
    standaloneRows = res.standaloneRows;
  } else if (mode === 'pin_partition') {
    if (kid === null) return [];
    serpRows = await querySingleKeywordPartitionPins(db, execQuery, { wid, kid, liveUmpSql, dueSql });
  } else {
    const rawSerp = await queryKeywordSweepSerpPins(db, execQuery, {
      wid, hasScopedKwIds, kwIds, liveUmpSql, dueSql
    });
    serpRows = Array.isArray(rawSerp) ? rawSerp : [];
    if (includeStandalonePools !== false) {
      standaloneRows = await queryGlobalStandalonePoolPins(db, execQuery, { wid, liveUmpSql, dueSql });
    }
  }

  const byPinId = new Map();
  const upsertPin = (rawPinId, tier, rawBestRank = 9999) => {
    const pinId = String(rawPinId ?? '').trim();
    if (!pinId) return;
    const parsedRank = Number(rawBestRank);
    const bestRank = Number.isFinite(parsedRank) && parsedRank > 0 ? Math.trunc(parsedRank) : 9999;
    const existing = byPinId.get(pinId);
    if (!existing) {
      byPinId.set(pinId, { pin_id: pinId, priority_tier: tier, best_rank: bestRank });
      return;
    }
    if (tier < existing.priority_tier) existing.priority_tier = tier;
    if (bestRank < existing.best_rank) existing.best_rank = bestRank;
  };

  for (const row of serpRows) upsertPin(row?.pin_id, Boolean(row?.is_displaced) ? 3 : 2, resolveRowBestRank(row));
  for (const row of standaloneRows) upsertPin(row?.pin_id, 1, 9999);

  const ordered = Array.from(byPinId.values()).sort((a, b) => {
    if (a.priority_tier !== b.priority_tier) return a.priority_tier - b.priority_tier;
    if (a.best_rank !== b.best_rank) return a.best_rank - b.best_rank;
    return String(a.pin_id).localeCompare(String(b.pin_id));
  });

  const cap = Number.isFinite(Number(maxLimit)) && Number(maxLimit) > 0 ? Math.trunc(Number(maxLimit)) : 0;
  const limited = cap > 0 && ordered.length > cap ? ordered.slice(0, cap) : ordered;
  return limited.map(({ pin_id, priority_tier }) => ({ pin_id, priority_tier }));
}
