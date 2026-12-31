/**
 * scripts/lib/phase1b-due-pins-sql.mjs
 *
 * Layer-6 Skinny Phase-1B Due-Pin Discovery SSOT (`<= 418 NL`, 0 SCCs).
 * Thin priority-ordered discovery projection over the unified 6-surface SQL kernel
 * in `keyword-velocity-due-sql.mjs` across all 3 execution modes (`keyword_sweep`,
 * `folder_pin_partition`, `pin_partition`) with zero heavy UMP columns, zero `jsonb_agg`,
 * zero `% 20` sharding, Priority Tier-1 cap protection, and strict tx-safe execution.
 */

import { withDbRetry } from '../../src/db/client.mjs';
import { normalizePositiveIntList } from '../../src/lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import {
  normalizeDueTargetTerms,
  buildSerpDueSurfaceSql,
  buildCampaignTrackedDueSurfaceSql,
  buildWatchlistPinDueSurfaceSql,
  buildNewbornDueSurfaceSql,
  buildCreatorTrackedDueSurfaceSql,
  buildCreatorBoardDueSurfaceSql
} from './keyword-velocity-due-sql.mjs';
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

async function queryGlobalStandalonePoolPins(db, execQuery, { wid, liveUmpSql, dueSql }) {
  const ctpRows = await execQuery(() => buildCampaignTrackedDueSurfaceSql(db, { wid, includeUmpJoin: true, liveUmpSql, dueSql }));
  const wwRows = await execQuery(() => buildWatchlistPinDueSurfaceSql(db, { wid, includeUmpJoin: true, liveUmpSql, dueSql }));
  const wnpRows = await execQuery(() => buildNewbornDueSurfaceSql(db, { wid, includeUmpJoin: true, liveUmpSql, dueSql }));
  const wctpRows = await execQuery(() => buildCreatorTrackedDueSurfaceSql(db, { wid, includeUmpJoin: true, liveUmpSql, dueSql }));
  const cbpRows = await execQuery(() => buildCreatorBoardDueSurfaceSql(db, { wid, includeUmpJoin: true, liveUmpSql, dueSql }));

  return [
    ...(Array.isArray(ctpRows) ? ctpRows : []),
    ...(Array.isArray(wwRows) ? wwRows : []),
    ...(Array.isArray(wnpRows) ? wnpRows : []),
    ...(Array.isArray(wctpRows) ? wctpRows : []),
    ...(Array.isArray(cbpRows) ? cbpRows : [])
  ];
}

async function queryFolderPartitionPins(db, execQuery, {
  wid, fid, hasScopedKwIds, kwIds, cleanTerms, includeStandalonePools, liveUmpSql, dueSql
}) {
  const skipSerp = hasScopedKwIds && kwIds.length === 0 && cleanTerms.length === 0;
  const serpRows = skipSerp
    ? []
    : await execQuery(() => buildSerpDueSurfaceSql(db, {
      wid, fid, kwIds, cleanTerms, includeCte: false, includeRankMeta: true, liveUmpSql, dueSql
    }));

  let standaloneRows = [];
  if (includeStandalonePools !== false) {
    const ctpRows = await execQuery(() => buildCampaignTrackedDueSurfaceSql(db, { wid, fid, includeUmpJoin: true, liveUmpSql, dueSql }));
    const wnpRows = await execQuery(() => buildNewbornDueSurfaceSql(db, {
      wid, fid, bindDismissFolderId: true, includeUmpJoin: true, liveUmpSql, dueSql
    }));
    standaloneRows = [...(Array.isArray(ctpRows) ? ctpRows : []), ...(Array.isArray(wnpRows) ? wnpRows : [])];
  }
  return { serpRows: Array.isArray(serpRows) ? serpRows : [], standaloneRows };
}

/**
 * Discovers deduplicated, priority-ordered due Phase-1B pins (`{ pin_id, priority_tier }`)
 * across `keyword_sweep`, `folder_pin_partition`, or `pin_partition` surfaces.
 * Protects 100% of Priority Tier-1 pins from `maxLimit` truncation.
 */
export async function discoverOrderedDueVelocityPins(sql, options = {}) {
  if (typeof sql !== 'function') return [];
  const {
    mode = 'keyword_sweep', workspaceId = null, folderId = null, keywordId = null,
    scopedKeywordIds = null, targetTerms = null, targetUtcDate = null, includeStandalonePools = true,
    enforceDailyFreshnessCap = false, runStartedAt = null,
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
  const cleanTerms = normalizeDueTargetTerms(targetTerms);

  const { bypassSameDaySkip } = resolvePhase1BForceFlags(options);
  const liveUmpSql = liveMasterPinPredicateSql(db, 'ump');
  const dueSql = phase1bDuePinPredicateSql(db, {
    alias: 'ump', bypassSameDaySkip, targetUtcDate, enforceDailyFreshnessCap, runStartedAt, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays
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
    const rawSingle = await execQuery(() => buildSerpDueSurfaceSql(db, {
      wid, kid, cleanTerms, includeCte: true, includeRankMeta: true, liveUmpSql, dueSql
    }));
    serpRows = Array.isArray(rawSingle) ? rawSingle : [];
  } else {
    const skipSweepSerp = hasScopedKwIds && kwIds.length === 0 && cleanTerms.length === 0;
    const rawSerp = skipSweepSerp
      ? []
      : await execQuery(() => buildSerpDueSurfaceSql(db, {
        wid, kwIds, cleanTerms, includeCte: true, includeRankMeta: true, liveUmpSql, dueSql
      }));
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
  const tier1Count = ordered.reduce((n, p) => n + (p.priority_tier === 1 ? 1 : 0), 0);
  const effectiveCap = cap > 0 ? Math.max(tier1Count, cap) : 0;
  const limited = effectiveCap > 0 && ordered.length > effectiveCap ? ordered.slice(0, effectiveCap) : ordered;
  return limited.map(({ pin_id, priority_tier }) => ({ pin_id, priority_tier }));
}
