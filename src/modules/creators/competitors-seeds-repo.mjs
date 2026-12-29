/**
 * src/modules/creators/competitors-seeds-repo.mjs
 *
 * Layer-4 creator repository helpers:
 * - Non-destructive `Removed · 404` business competitor tombstones (`markCompetitorRemoved404`)
 * - 3-strike dead `(0,0)` / `(1,1)` shell creator pruning (`pruneDeadZeroOneCreators`)
 * - Natural-key shard ID resolver (`resolveLocalCompetitorId`)
 */

import { jsonbParam, runInRetryableTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactCreator, redactText } from '../../lib/ci-redaction.mjs';
import { executeDeadCreatorStrikesOrPurgeTx } from './competitors-dead-strikes-sql.mjs';
import { partitionAndStampNonDestructiveStrikesTx } from './competitors-strike-gate-sql.mjs';

/**
 * Non-destructive `Removed · 404` business competitor tombstone marker for confirmed HTTP `404` / `410`.
 * Routed through the unified 3-day 3-strike gate (`partitionAndStampNonDestructiveStrikesTx`):
 * - Strikes 1 & 2 stamp unindexed `(dead_strike_count, dead_strike_last_date, last_synced_at, updated_at)`
 *   only (100% HOT, 0 `metadata` write, profile stays `'active'`).
 * - Strike 3+ (and already-`removed_404` HTTP status refreshes) preserve 100% of `competitor_profiles`,
 *   `folder_competitor_items`, `competitor_history_snapshots`, and `workspace_creator_tracked_pins`,
 *   freeze 24h deltas to `0`, stamp `profile_status = 'removed_404'`, `metadata.http_status = 404 | 410`,
 *   and keep the first-seen `cp.deleted_at` timestamp immutable (`chk_cp_no_mirror_meta`).
 */
export async function markCompetitorRemoved404(sql, {
  competitorIds = null,
  entries = null,
  httpStatus = 404,
  nowIso = new Date().toISOString(),
  utcDateIso = null
} = {}) {
  const emptyRes = {
    tombstoned_count: 0, tombstoned_ids: [], tombstoned_rows: [],
    strike_recorded_count: 0, strike_recorded_ids: [], same_day_skipped_ids: []
  };
  if (typeof sql !== 'function') return emptyRes;

  const statusById = new Map();
  const addId = (rawId, rawStatus) => {
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) return;
    const st = Number(rawStatus) === 410 ? 410 : 404;
    if (!statusById.has(id) || st === 410) statusById.set(id, st);
  };
  if (Array.isArray(entries)) {
    for (const entry of entries) addId(entry?.id ?? entry?.competitorId, entry?.httpStatus ?? entry?.status ?? httpStatus);
  }
  if (Array.isArray(competitorIds)) {
    for (const id of competitorIds) addId(id, httpStatus);
  }
  if (statusById.size === 0) return emptyRes;

  const allIds = [...statusById.keys()].sort((a, b) => a - b);
  const stampIso = typeof nowIso === 'string' && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
  const targetDate = typeof utcDateIso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(utcDateIso.trim())
    ? utcDateIso.trim().slice(0, 10)
    : null;

  return runInRetryableTx(sql, async (tx) => {
    const gate = await partitionAndStampNonDestructiveStrikesTx(tx, {
      competitorIds: allIds,
      utcDateIso: targetDate,
      includeAlreadyRemoved404: true
    });
    const toTombstoneIds = [...new Set([...gate.strike3Ids, ...(gate.alreadyRemoved404Ids || [])])].sort((a, b) => a - b);
    const byStatus = new Map();
    for (const id of toTombstoneIds) {
      const st = statusById.get(id) === 410 ? 410 : 404;
      if (!byStatus.has(st)) byStatus.set(st, []);
      byStatus.get(st).push(id);
    }

    const tombstonedIds = [];
    const tombstonedRows = [];
    for (const [statusCode, sortedIds] of byStatus.entries()) {
      const basePatch = { http_status: statusCode };
      const updated = await tx`
        UPDATE competitor_profiles AS cp
        SET
          profile_status = 'removed_404',
          deleted_at = COALESCE(cp.deleted_at, ${stampIso}::timestamptz),
          dead_strike_count = 3::smallint,
          dead_strike_last_date = GREATEST(
            cp.dead_strike_last_date,
            COALESCE(${targetDate}::date, (NOW() AT TIME ZONE 'UTC')::date)
          ),
          delta_reach_24h = 0,
          delta_views_24h = 0,
          delta_pins_24h = 0,
          delta_boards_24h = 0,
          last_synced_at = NOW(),
          updated_at = NOW(),
          metadata = (
            CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END
          ) || ${jsonbParam(tx, basePatch)}
        WHERE cp.id = ANY(${sortedIds}::int[])
        RETURNING cp.id, cp.username, cp.deleted_at AS removed_at;
      `;
      const rows = Array.isArray(updated) && updated.length > 0
        ? updated
        : sortedIds.map((id) => ({ id, username: '', removed_at: stampIso }));
      for (const r of rows) {
        const rid = Number(r?.id);
        if (Number.isInteger(rid) && rid > 0) tombstonedIds.push(rid);
        tombstonedRows.push({
          id: rid,
          username: r?.username || '',
          http_status: statusCode,
          removed_at: r?.removed_at instanceof Date ? r.removed_at.toISOString() : (r?.removed_at || stampIso)
        });
      }
    }

    const dedupedIds = [...new Set(tombstonedIds)].sort((a, b) => a - b);
    return {
      tombstoned_count: dedupedIds.length,
      tombstoned_ids: dedupedIds,
      tombstoned_rows: tombstonedRows,
      strike_recorded_count: gate.strikeRecordedIds.length,
      strike_recorded_ids: gate.strikeRecordedIds,
      same_day_skipped_ids: gate.sameDaySkippedIds
    };
  });
}

/**
 * 3-Strike dead `(0,0)` / `(1,1)` shell creator pruning (`L11` SSOT).
 * - Confirmed `404` / `410` (`deadReason: 'not_found' | 'gone' | 'removed_404'`) NEVER deletes or unlinks enrolled
 *   business competitors: delegates to non-destructive `markCompetitorRemoved404`.
 * - Scoped live `(0,0)` / `(1,1)` calls record at most 1 strike per UTC day (Strikes 1 & 2 non-destructive),
 *   purge non-watchlisted Strike-3+ rows with 30d `dead_shell` caching, and protect watchlisted handles forever.
 * - Unscoped sweeps (`competitorIds == null`) never increment strikes and only reap `dead_strike_count >= 3`.
 */
export async function pruneDeadZeroOneCreators(sql, {
  competitorIds = null,
  includeUnsynced = false,
  confirmedDead = false,
  deadReason = 'inactive',
  httpStatus = 404,
  workspaceId = null
} = {}) {
  const emptyRes = {
    deleted_count: 0, deleted_ids: [], deleted_usernames: [],
    unlinked_count: 0, unlinked_ids: [],
    deleted_watchlist_count: 0, protected_ids: [],
    strike_recorded_ids: [],
    tombstoned_count: 0, tombstoned_ids: []
  };
  if (!sql) return emptyRes;

  const scopedIds = Array.isArray(competitorIds)
    ? [...new Set(competitorIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
    : null;
  if (Array.isArray(competitorIds) && scopedIds.length === 0) return emptyRes;
  const scopedWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const rawReason = String(deadReason || '').trim().toLowerCase();
  const isNotFoundReason = rawReason === 'not_found' || rawReason === 'gone' || rawReason === 'removed_404';
  if (isNotFoundReason) {
    if (!scopedIds || scopedIds.length === 0) return emptyRes;
    const tombRes = await markCompetitorRemoved404(sql, {
      competitorIds: scopedIds,
      httpStatus: (Number(httpStatus) === 410 || rawReason === 'gone') ? 410 : 404
    });
    return {
      ...emptyRes,
      protected_ids: tombRes.tombstoned_ids,
      strike_recorded_ids: tombRes.strike_recorded_ids || [],
      tombstoned_count: tombRes.tombstoned_count,
      tombstoned_ids: tombRes.tombstoned_ids,
      removed_404: tombRes.tombstoned_count > 0
    };
  }
  return executeDeadCreatorStrikesOrPurgeTx(sql, {
    scopedIds,
    scopedWid,
    includeUnsynced,
    confirmedDead,
    cleanDeadReason: 'inactive'
  });
}

/**
 * Hardened Natural-Key Shard ID Resolver
 */
export async function resolveLocalCompetitorId(sql, competitorIdentifier, { expectedUsername = '', throwOnError = false } = {}) {
  if (!competitorIdentifier || !sql) return null;
  if (typeof competitorIdentifier !== 'string' && typeof competitorIdentifier !== 'number') return null;
  if (expectedUsername && typeof expectedUsername !== 'string') return null;
  const raw = String(competitorIdentifier).trim();
  const isNumeric = /^\d+$/.test(raw);
  const cleanExpected = expectedUsername ? normalizePinterestUsername(expectedUsername) : null;

  if (isNumeric) {
    const numId = parseInt(raw, 10);
    if (!Number.isSafeInteger(numId) || numId <= 0) return null;
    try {
      const [verified] = cleanExpected
        ? await sql`SELECT id FROM competitor_profiles WHERE id = ${numId} AND username = ${cleanExpected} LIMIT 1;`
        : await sql`SELECT id FROM competitor_profiles WHERE id = ${numId} LIMIT 1;`;
      return verified?.id || null;
    } catch (err) {
      if (throwOnError || isFatalPgSqlError(err)) throw err;
      console.warn(`[resolveLocalCompetitorId] Numeric check failed for ID ${numId}:`, redactSecrets(redactText(err?.message || String(err))));
      return null;
    }
  }

  const cleanUser = cleanExpected || normalizePinterestUsername(raw);
  if (!cleanUser) return null;
  try {
    const [row] = await sql`SELECT id FROM competitor_profiles WHERE username = ${cleanUser} LIMIT 1;`;
    return row?.id || null;
  } catch (err) {
    if (throwOnError || isFatalPgSqlError(err)) throw err;
    console.warn(`[resolveLocalCompetitorId] Query error for ${redactCreator(cleanUser)}:`, redactSecrets(redactText(err?.message || String(err), { handles: [cleanUser] })));
    return null;
  }
}
