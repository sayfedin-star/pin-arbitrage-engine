/**
 * src/modules/related-pins/seed-drain-lease.mjs
 *
 * Atomic `cluster_seeds` pre-dispatch lease helpers, zero-starvation per-workspace
 * candidate queries, and persistent round-robin 1-workspace-per-hop selection for
 * `src/modules/related-pins/seed-deep-dispatch.mjs` (`<= 418 NL`, 0 SCCs).
 */

import crypto from 'node:crypto';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { isValidPinId, redactSecrets } from '../../http/security-and-response.mjs';
import { activeCampaignFolderFilterSql } from '../../lib/sql-guards.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';

const RELATED_DRAIN_CACHE_KIND = 'related_drain_count';
const RELATED_DRAIN_RR_CURSOR_KEY = 'related_drain_rr_cursor';
export const MAX_RELATED_DRAIN_PER_DAY = 10;
const DISPATCH_LEASE_TTL_MINUTES = 5;

const RFC4122_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseOptionalLeaseUuid(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return RFC4122_UUID_RE.test(clean) ? clean : null;
}

function orderWorkspacesRoundRobin(workspaceIds, lastWorkspaceId = null) {
  const sorted = Array.from(new Set(
    (Array.isArray(workspaceIds) ? workspaceIds : [])
      .map((w) => parsePositiveWorkspaceId(w))
      .filter((w) => w !== null)
  )).sort((a, b) => a - b);
  if (sorted.length <= 1) return sorted;
  const cursor = parsePositiveWorkspaceId(lastWorkspaceId);
  if (cursor === null) return sorted;
  const startIdx = sorted.findIndex((w) => w > cursor);
  if (startIdx <= 0) return sorted;
  return [...sorted.slice(startIdx), ...sorted.slice(0, startIdx)];
}

async function fetchFairStrandedCampaignSeedRows(tx, { filterWid, safeStaleMin, safeLimit }) {
  const rows = await tx`
    WITH dedup_ws_seeds AS (
      SELECT
        cpgs.workspace_id::int AS workspace_id,
        cpgs.seed_pin_id AS pin_id,
        MIN(cpgs.created_at) AS earliest_created_at
      FROM campaign_pin_graph_seeds cpgs
      JOIN keyword_folders kf
        ON kf.id = cpgs.folder_id
       AND kf.workspace_id = cpgs.workspace_id
      LEFT JOIN cluster_seeds cs ON cs.pin_id = cpgs.seed_pin_id
      WHERE cpgs.status = 'queued'
        AND ${activeCampaignFolderFilterSql(tx, 'kf')}
        AND (${filterWid}::int IS NULL OR cpgs.workspace_id = ${filterWid}::int)
        AND cpgs.created_at <= NOW() - MAKE_INTERVAL(mins => ${safeStaleMin})
        AND (cs.crawl_lease_until IS NULL OR cs.crawl_lease_until < NOW())
        AND NOT EXISTS (
          SELECT 1
          FROM campaign_pin_graph_seeds active_s
          JOIN cluster_seeds active_cs ON active_cs.pin_id = active_s.seed_pin_id
          WHERE active_s.workspace_id = cpgs.workspace_id
            AND active_s.status IN ('queued', 'crawling', 'running')
            AND active_cs.crawl_lease_until > NOW()
        )
      GROUP BY cpgs.workspace_id, cpgs.seed_pin_id
    ),
    ranked_ws_seeds AS (
      SELECT
        d.workspace_id,
        d.pin_id,
        d.earliest_created_at,
        ROW_NUMBER() OVER (
          PARTITION BY d.workspace_id
          ORDER BY d.earliest_created_at ASC, d.pin_id ASC
        ) AS ws_seed_rank
      FROM dedup_ws_seeds d
    )
    SELECT
      r.workspace_id,
      r.pin_id,
      ws.pin_graph_rules AS workspace_pin_graph_rules
    FROM ranked_ws_seeds r
    LEFT JOIN workspace_settings ws ON ws.workspace_id = r.workspace_id
    WHERE r.ws_seed_rank <= ${safeLimit}
    ORDER BY r.ws_seed_rank ASC, r.workspace_id ASC;
  `;
  return Array.isArray(rows) ? rows : [];
}

function groupStrandedSeedRowsByWorkspace(rows, safeLimit) {
  const byWorkspace = new Map();
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const wid = parsePositiveWorkspaceId(row?.workspace_id);
    const pid = String(row?.pin_id || '').trim();
    if (!wid || !isValidPinId(pid)) continue;
    let bucket = byWorkspace.get(wid);
    if (!bucket) {
      const rules = row?.workspace_pin_graph_rules && typeof row.workspace_pin_graph_rules === 'object'
        ? row.workspace_pin_graph_rules
        : {};
      bucket = {
        pinIds: [],
        seen: new Set(),
        maxPages: Math.max(1, Math.min(200, Math.round(Number(rules.max_pages) || 20)))
      };
      byWorkspace.set(wid, bucket);
    }
    if (!bucket.seen.has(pid) && bucket.pinIds.length < safeLimit) {
      bucket.seen.add(pid);
      bucket.pinIds.push(pid);
    }
  }
  return byWorkspace;
}

async function loadDrainCacheState(tx, {
  workspaceIds, todayUtcIso, includeDailyCounts = false, includeRrCursor = false
}) {
  const keys = [];
  if (includeDailyCounts) {
    for (const w of workspaceIds) keys.push(`related_drain_count:${w}:${todayUtcIso}`);
  }
  if (includeRrCursor) keys.push(RELATED_DRAIN_RR_CURSOR_KEY);

  const drainCountByWid = new Map();
  let lastWorkspaceId = null;
  if (keys.length === 0) return { drainCountByWid, lastWorkspaceId };

  const cacheRows = await tx`
    SELECT filter_key, payload
    FROM trends_cache
    WHERE cache_kind = ${RELATED_DRAIN_CACHE_KIND}
      AND country = 'GL'
      AND filter_key = ANY(${keys}::text[])
      AND expires_at > NOW();
  `;
  for (const cr of (Array.isArray(cacheRows) ? cacheRows : [])) {
    const fkey = String(cr?.filter_key || '');
    const rawPay = cr?.payload;
    let pay = rawPay && typeof rawPay === 'object' && !Array.isArray(rawPay) ? rawPay : {};
    if (typeof rawPay === 'string') {
      try { pay = JSON.parse(rawPay) || {}; } catch (_) { pay = {}; }
    }
    if (fkey === RELATED_DRAIN_RR_CURSOR_KEY) {
      lastWorkspaceId = parsePositiveWorkspaceId(pay.last_workspace_id);
      continue;
    }
    const m = /^related_drain_count:(\d+):/.exec(fkey);
    const cw = m ? parsePositiveWorkspaceId(m[1]) : null;
    if (cw) drainCountByWid.set(cw, Math.max(0, Math.trunc(Number(pay.drain_count || 0))));
  }
  return { drainCountByWid, lastWorkspaceId };
}

async function claimClusterSeedDispatchLeasesTx(tx, {
  pinIds, dispatchLeaseToken, fallbackPrefix = 'Pin', ttlMinutes = DISPATCH_LEASE_TTL_MINUTES
}) {
  const cleanToken = parseOptionalLeaseUuid(dispatchLeaseToken);
  if (!cleanToken) throw new TypeError('Valid RFC-4122 UUID dispatchLeaseToken is required to pre-lease cluster_seeds.');
  const sortedPinIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : []).map((id) => String(id || '').trim()).filter((id) => isValidPinId(id))
  )).sort((a, b) => a.localeCompare(b));
  if (sortedPinIds.length === 0) return [];
  const allowedSet = new Set(sortedPinIds);
  const safeTtl = Math.max(1, Math.min(60, Math.round(Number(ttlMinutes) || DISPATCH_LEASE_TTL_MINUTES)));

  const claimedRows = await tx`
    INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity, created_at, crawl_lease_token, crawl_lease_until)
    SELECT
      u.pin_id,
      LEFT(COALESCE(NULLIF(BTRIM(ump.title), ''), ${fallbackPrefix} || ' ' || u.pin_id), 250),
      FALSE,
      0,
      NOW(),
      ${cleanToken}::uuid,
      NOW() + MAKE_INTERVAL(mins => ${safeTtl})
    FROM UNNEST(${sortedPinIds}::text[]) AS u(pin_id)
    LEFT JOIN universal_master_pins ump ON ump.pin_id = u.pin_id
    ORDER BY u.pin_id ASC
    ON CONFLICT (pin_id) DO UPDATE SET
      crawl_lease_token = EXCLUDED.crawl_lease_token,
      crawl_lease_until = EXCLUDED.crawl_lease_until
    WHERE cluster_seeds.crawl_lease_until IS NULL
       OR cluster_seeds.crawl_lease_until < NOW()
    RETURNING pin_id;
  `;
  return Array.from(new Set(
    (Array.isArray(claimedRows) ? claimedRows : [])
      .map((r) => String(r?.pin_id || '').trim())
      .filter((pid) => allowedSet.has(pid))
  )).sort((a, b) => a.localeCompare(b));
}

export async function selectAndClaimNextDrainWorkspace(sql, {
  filterWid, safeStaleMin, safeLimit, todayUtcIso, isChainDrain, safeMaxDrains,
  effectiveTrigger, dryRun, preflightAuthFn
}) {
  const isGlobalScope = filterWid === null;
  const dispatched = [];
  const skipped = [];
  const errors = [];
  let scannedWorkspaces = 0;
  let selectedClaim = null;

  const runSelectionPhase = async (tx) => {
    if (!dryRun) {
      const topLockKey = isGlobalScope ? 'related_drain_global' : `related_drain_ws:${filterWid}`;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${topLockKey}));`;
    }
    const rows = await fetchFairStrandedCampaignSeedRows(tx, { filterWid, safeStaleMin, safeLimit });
    const byWorkspace = groupStrandedSeedRowsByWorkspace(rows, safeLimit);
    scannedWorkspaces = byWorkspace.size;
    if (byWorkspace.size === 0) return;

    const allWids = Array.from(byWorkspace.keys());
    const { drainCountByWid, lastWorkspaceId } = await loadDrainCacheState(tx, {
      workspaceIds: allWids, todayUtcIso, includeDailyCounts: isChainDrain, includeRrCursor: isGlobalScope
    });
    const orderedWids = isGlobalScope
      ? orderWorkspacesRoundRobin(allWids, lastWorkspaceId)
      : allWids.slice().sort((a, b) => a - b);

    for (const wid of orderedWids) {
      const bucket = byWorkspace.get(wid);
      const cleanPinIds = bucket ? bucket.pinIds.slice().sort((a, b) => a.localeCompare(b)) : [];
      if (cleanPinIds.length === 0) continue;

      const currentDrains = isChainDrain ? (drainCountByWid.get(wid) || 0) : 0;
      if (isChainDrain && currentDrains >= safeMaxDrains) {
        skipped.push({
          workspace_id: wid, reason: 'related_drain_daily_cap_reached',
          drain_count: currentDrains, max_daily_drains: safeMaxDrains, seed_count: cleanPinIds.length
        });
        continue;
      }
      if (selectedClaim || (dryRun && dispatched.length > 0)) {
        skipped.push({ workspace_id: wid, reason: 'round_robin_deferred', seed_count: cleanPinIds.length });
        continue;
      }
      if (dryRun) {
        dispatched.push({
          workspace_id: wid, dry_run: true, mode: 'seed_deep', trigger_source: effectiveTrigger,
          chain_scope_all: isGlobalScope, seed_count: cleanPinIds.length, seed_pin_ids: cleanPinIds,
          ...(isChainDrain ? { drain_count: currentDrains + 1, max_daily_drains: safeMaxDrains } : {})
        });
        continue;
      }
      const authErr = preflightAuthFn();
      if (authErr) {
        errors.push({ workspace_id: wid, status: authErr.status, error: authErr.error, message: authErr.message });
        break;
      }
      if (isGlobalScope) {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`related_drain_ws:${wid}`}));`;
      }
      const dispatchLeaseToken = crypto.randomUUID();
      const claimedPinIds = await claimClusterSeedDispatchLeasesTx(tx, {
        pinIds: cleanPinIds, dispatchLeaseToken, ttlMinutes: DISPATCH_LEASE_TTL_MINUTES
      });
      if (claimedPinIds.length === 0) {
        skipped.push({ workspace_id: wid, reason: 'seeds_actively_leased', seed_count: cleanPinIds.length });
        continue;
      }
      selectedClaim = { wid, claimedPinIds, dispatchLeaseToken, maxPages: bucket.maxPages, currentDrains };
    }
  };

  if (dryRun) await runSelectionPhase(sql);
  else await runInTx(sql, runSelectionPhase);

  return { scannedWorkspaces, selectedClaim, dispatched, skipped, errors };
}

export async function rollbackClaimedDispatchLease(sql, { wid, claimedPinIds, dispatchLeaseToken }) {
  const cleanToken = parseOptionalLeaseUuid(dispatchLeaseToken);
  const cleanIds = Array.from(new Set(
    (Array.isArray(claimedPinIds) ? claimedPinIds : []).map((id) => String(id || '').trim()).filter((id) => isValidPinId(id))
  )).sort((a, b) => a.localeCompare(b));
  if (!cleanToken || cleanIds.length === 0 || typeof sql !== 'function') return 0;

  try {
    const releasedRows = await sql`
      UPDATE cluster_seeds
      SET crawl_lease_token = NULL,
          crawl_lease_until = NULL
      WHERE pin_id = ANY(${cleanIds}::text[])
        AND crawl_lease_token = ${cleanToken}::uuid
      RETURNING pin_id;
    `;
    return Array.isArray(releasedRows) ? releasedRows.length : 0;
  } catch (rbErr) {
    if (isFatalPgSqlError(rbErr)) throw rbErr;
    console.error(
      `[related-pins/seed-deep-dispatch] Failed rolling back cluster_seeds dispatch lease (ws=${wid}):`,
      redactSecrets(rbErr?.message || String(rbErr))
    );
    return 0;
  }
}

export async function persistDrainSuccessState(sql, {
  wid, isChainDrain, updateRrCursor, nextCount, safeMaxDrains, todayUtcIso, seedCount, nowMs
}) {
  if (!isChainDrain && !updateRrCursor) return;
  const updatedAtIso = new Date(nowMs).toISOString();
  await runInTx(sql, async (tx) => {
    if (isChainDrain) {
      const counterKey = `related_drain_count:${wid}:${todayUtcIso}`;
      const nextPayload = {
        workspace_id: wid,
        drain_count: nextCount,
        max_daily_drains: safeMaxDrains,
        today_utc: todayUtcIso,
        seed_count: seedCount,
        updated_at: updatedAtIso
      };
      await tx`
        INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        VALUES (${RELATED_DRAIN_CACHE_KIND}, 'GL', ${counterKey}, ${jsonbParam(tx, nextPayload)}, NOW() + INTERVAL '24 hours', NOW())
        ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
          payload = EXCLUDED.payload,
          expires_at = EXCLUDED.expires_at,
          updated_at = NOW();
      `;
    }
    if (updateRrCursor) {
      const rrPayload = {
        last_workspace_id: wid,
        today_utc: todayUtcIso,
        updated_at: updatedAtIso
      };
      await tx`
        INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        VALUES (${RELATED_DRAIN_CACHE_KIND}, 'GL', ${RELATED_DRAIN_RR_CURSOR_KEY}, ${jsonbParam(tx, rrPayload)}, NOW() + INTERVAL '24 hours', NOW())
        ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
          payload = EXCLUDED.payload,
          expires_at = EXCLUDED.expires_at,
          updated_at = NOW();
      `;
    }
  });
}
