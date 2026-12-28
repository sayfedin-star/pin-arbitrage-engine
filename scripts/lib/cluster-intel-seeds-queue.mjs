/**
 * scripts/lib/cluster-intel-seeds-queue.mjs
 *
 * Extracted seed queue resolution, workspace settings cache, and failure marking
 * helpers for `scripts/lib/cluster-intel-runner.mjs` (`<= 418 NL`, 0 SCCs).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { normalizeManualShardsPerCookie, resolveEffectiveZoneAShardCap } from '../../src/lib/cookie-runtime-policy.mjs';
import { getWorkspaceSettingsBundle, normalizeRelatedPinEngineMode } from '../../src/modules/workspaces/context.mjs';
import { getWorkspaceCookiePoolSummary } from '../../src/modules/workspaces/cookie-pool.mjs';
import { toPositiveIntOrNull, clampInt, parseCliFlags } from './fleet-matrix.mjs';
import {
  mergePinGraphCrawlDepth,
  fetchDueOwnedClusterSeeds,
  fetchRecentlyCrawledOwnedSeeds,
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus
} from './cluster-intel-campaign.mjs';

const DEFAULT_SEED_QUEUE_LIMIT = 5000;
const MAX_SEED_QUEUE_LIMIT = 10000;
const RFC4122_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseDispatchLeaseToken(explicitToken = null, argv = process.argv, env = process.env) {
  let raw = explicitToken;
  if (raw === undefined || raw === null || raw === '') {
    const { flags } = parseCliFlags(Array.isArray(argv) ? argv : []);
    raw = flags['dispatch-lease-token'] ?? flags.dispatch_lease_token ?? env?.DISPATCH_LEASE_TOKEN ?? '';
  }
  const clean = String(raw || '').trim().toLowerCase();
  return RFC4122_UUID_RE.test(clean) ? clean : null;
}

export async function claimSeedCrawlLease(sql, { sqlWithRetry, pinId, callerLeaseToken = null }) {
  const cleanCallerToken = parseDispatchLeaseToken(callerLeaseToken, [], {});
  try {
    const [leaseRow] = await sqlWithRetry(() => (
      cleanCallerToken
        ? sql`
            UPDATE cluster_seeds
            SET crawl_lease_token = gen_random_uuid(), crawl_lease_until = NOW() + INTERVAL '15 minutes'
            WHERE pin_id = ${pinId}
              AND (crawl_lease_until IS NULL OR crawl_lease_until < NOW() OR crawl_lease_token = ${cleanCallerToken}::uuid)
            RETURNING crawl_lease_token;
          `
        : sql`
            UPDATE cluster_seeds
            SET crawl_lease_token = gen_random_uuid(), crawl_lease_until = NOW() + INTERVAL '15 minutes'
            WHERE pin_id = ${pinId} AND (crawl_lease_until IS NULL OR crawl_lease_until < NOW())
            RETURNING crawl_lease_token;
          `
    ));
    return leaseRow?.crawl_lease_token || null;
  } catch (lErr) {
    console.warn(`[RowLease] Warning acquiring lease for seed ${pinId}:`, redactSecrets(lErr?.message || String(lErr)));
    if (isFatalPgSqlError(lErr)) throw lErr;
    return null;
  }
}

export async function releaseSeedCrawlLeases(sql, { sqlWithRetry, pinIds, leaseToken, context = 'Release' }) {
  const cleanIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .map((id) => String(id || '').trim())
      .filter((id) => /^\d{10,30}$/.test(id))
  ));
  const cleanUuid = parseDispatchLeaseToken(leaseToken, [], {});
  if (cleanIds.length === 0 || !cleanUuid) return 0;
  const queryFn = cleanIds.length === 1
    ? () => sql`UPDATE cluster_seeds SET crawl_lease_token = NULL, crawl_lease_until = NULL WHERE pin_id = ${cleanIds[0]} AND crawl_lease_token = ${cleanUuid}::uuid;`
    : () => sql`UPDATE cluster_seeds SET crawl_lease_token = NULL, crawl_lease_until = NULL WHERE pin_id = ANY(${cleanIds}::text[]) AND crawl_lease_token = ${cleanUuid}::uuid;`;
  let released = false;
  await sqlWithRetry(queryFn).then(() => { released = true; }).catch((relErr) => {
    if (isFatalPgSqlError(relErr)) throw relErr;
    console.warn(`[RowLease] ${context} warning:`, redactSecrets(relErr?.message || String(relErr)));
  });
  return released ? cleanIds.length : 0;
}

export async function markSeedLinkFailed(dbSql, link) {
  try {
    await markCampaignPinGraphSeedStatus(dbSql, {
      folderId: link.folder_id, workspaceId: link.workspace_id, seedPinId: link.pin_id, status: 'failed'
    });
  } catch (markErr) {
    console.warn(`[!] Failed marking campaign seed failed (${link.folder_id}/${link.pin_id}): ${redactSecrets(markErr?.message || String(markErr))}`);
    if (isFatalPgSqlError(markErr)) throw markErr;
  }
}

function resolveSeedOwningWorkspaceId(seed, workspaceFilterId = null) {
  const fromFilter = toPositiveIntOrNull(workspaceFilterId);
  if (fromFilter !== null) return fromFilter;
  const direct = toPositiveIntOrNull(seed?.workspace_id);
  if (direct !== null) return direct;
  if (Array.isArray(seed?.campaign_links)) {
    for (const link of seed.campaign_links) {
      const lw = toPositiveIntOrNull(link?.workspace_id);
      if (lw !== null) return lw;
    }
  }
  return null;
}

function getExplicitSeedEngineMode(seed) {
  return seed?.pin_graph_rules?.engine_mode
    || seed?.campaign_links?.find((l) => l?.pin_graph_rules?.engine_mode)?.pin_graph_rules?.engine_mode
    || seed?.workspace_pin_graph_rules?.engine_mode
    || null;
}

function isSeedZeroCookieEngine(seed, wsSettings = null, env = process.env) {
  const rawMode = getExplicitSeedEngineMode(seed)
    || wsSettings?.pin_graph_rules?.engine_mode
    || env?.RELATED_ENGINE_MODE
    || 'seo_pure';
  return normalizeRelatedPinEngineMode(rawMode, 'seo_pure') === 'seo_pure';
}

function resolveSummaryMinTargetRps(summary) {
  const direct = Number(summary?.min_target_rps);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const rps = (Array.isArray(summary?.cookies) ? summary.cookies : [])
    .filter((c) => c?.is_enabled !== false && c?.cookie_health !== 'expired' && c?.cookie_health !== 'decrypt_failed' && !c?.is_cooling_down)
    .map((c) => Number(c?.aimd_target_rps))
    .filter((n) => Number.isFinite(n) && n > 0);
  return rps.length > 0 ? Math.min(...rps) : 2.0;
}

async function computeWorkspaceRelatedEffectiveCap(sql, wid, wsSeeds, plannedMax, wsSettingsCache, env = process.env) {
  const list = Array.isArray(wsSeeds) ? wsSeeds : [];
  const summary = await getWorkspaceCookiePoolSummary(sql, wid, { queueDepth: list.length });
  const needsWsSettings = list.some((seed) => !getExplicitSeedEngineMode(seed));
  const wsSettings = needsWsSettings ? await loadCachedWorkspaceSettings(sql, wid, wsSettingsCache) : null;
  const isZeroCookieOnly = list.length > 0 && list.every((seed) => isSeedZeroCookieEngine(seed, wsSettings, env));
  return resolveEffectiveZoneAShardCap({
    plannedShards: plannedMax,
    guestOnly: isZeroCookieOnly,
    healthyCookieCount: Number(summary?.healthy_count || 0),
    manualShardsPerCookie: normalizeManualShardsPerCookie(summary?.auth_max_concurrent_shards_per_cookie, null),
    queueDepth: list.length,
    minTargetRps: resolveSummaryMinTargetRps(summary),
    repoCap: plannedMax
  });
}

/**
 * Computes Related Pins `plan-crawl` Zone-A shard cap across one or more workspaces.
 * Ignores Newborn-only `guest_only_discovery`, honors `engine_mode === 'seo_pure'` (`ZERO_COOKIE`,
 * unlocking `20/20` GHA shards) and `K === 0` Pure Guest, and reads live `summary.min_target_rps`
 * for `'personalized'` AUTH_SESSION Auto Adaptive scaling.
 */
export async function resolveRelatedCrawlCookieCap(sql, { plannedMax, workspaceFilterId = null, seeds = [], env = process.env } = {}) {
  const base = Math.max(1, Math.floor(Number(plannedMax) || 1));
  if (base <= 1 || typeof sql !== 'function') return base;
  const seedsByWid = new Map();
  const seedList = Array.isArray(seeds) ? seeds : [];
  const cleanFilterWid = toPositiveIntOrNull(workspaceFilterId);
  if (cleanFilterWid !== null) {
    seedsByWid.set(cleanFilterWid, seedList);
  } else {
    for (const s of seedList) {
      const ownerWid = resolveSeedOwningWorkspaceId(s);
      if (ownerWid !== null) (seedsByWid.get(ownerWid) || seedsByWid.set(ownerWid, []).get(ownerWid)).push(s);
      for (const l of (Array.isArray(s?.campaign_links) ? s.campaign_links : [])) {
        const lw = toPositiveIntOrNull(l?.workspace_id);
        if (lw !== null && lw !== ownerWid) (seedsByWid.get(lw) || seedsByWid.set(lw, []).get(lw)).push(s);
      }
    }
  }
  if (seedsByWid.size === 0) return base;
  const wsSettingsCache = new Map();
  let sumCap = 0;
  for (const [wid, wsSeeds] of seedsByWid.entries()) {
    try {
      sumCap += await computeWorkspaceRelatedEffectiveCap(sql, wid, wsSeeds, base, wsSettingsCache, env);
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      sumCap += base;
    }
  }
  return Math.max(1, Math.min(base, sumCap));
}

/**
 * Deterministic multi-workspace Anti-IP-Churn worker affinity partitioning for Related Pins shards:
 * every seed owned by `wid` is routed strictly to `wid`'s `wsCap` eligible shard slots
 * `((offset + (k % slotCap)) % effectiveShardTot)` so a 20-shard multi-WS crawl never fans a
 * 1-cookie workspace across > `wsCap` runner IPs (0 dropped seeds, 0 duplicate assignments).
 */
async function filterRelatedSeedsByWorkspaceAffinity(sql, seeds, { shardIdx, shardTot, env = process.env } = {}) {
  const list = Array.isArray(seeds) ? seeds : [];
  const effectiveShardTot = (shardTot !== null && !Number.isNaN(shardTot) && shardTot > 0) ? Math.floor(Number(shardTot)) : 20;
  if (shardIdx === null || shardIdx === undefined || effectiveShardTot <= 1 || list.length === 0) return list;
  const effIdx = clampInt(shardIdx, 0, 0, effectiveShardTot - 1);

  const byWid = new Map();
  const unowned = [];
  for (const s of list) {
    const wid = resolveSeedOwningWorkspaceId(s);
    if (wid === null) unowned.push(s);
    else (byWid.get(wid) || byWid.set(wid, []).get(wid)).push(s);
  }

  const kept = [];
  for (let i = 0; i < unowned.length; i++) {
    if ((i % effectiveShardTot) === effIdx) kept.push(unowned[i]);
  }
  const wsSettingsCache = new Map();
  for (const [wid, wsSeeds] of byWid.entries()) {
    let wsCap = effectiveShardTot;
    if (typeof sql === 'function') {
      try {
        wsCap = await computeWorkspaceRelatedEffectiveCap(sql, wid, wsSeeds, effectiveShardTot, wsSettingsCache, env);
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        wsCap = effectiveShardTot;
      }
    }
    const slotCap = Math.max(1, Math.min(effectiveShardTot, wsCap));
    const offset = (Math.max(1, wid) - 1) % effectiveShardTot;
    for (let k = 0; k < wsSeeds.length; k++) {
      if (((offset + (k % slotCap)) % effectiveShardTot) === effIdx) kept.push(wsSeeds[k]);
    }
  }
  return kept;
}

async function upsertClusterSeedsBatch(sql, sqlWithRetry, seeds) {
  const seedLabelByPin = new Map();
  for (const s of (Array.isArray(seeds) ? seeds : [])) {
    const pid = String(s?.pin_id || '').trim();
    if (/^\d{10,30}$/.test(pid) && !seedLabelByPin.has(pid)) seedLabelByPin.set(pid, s?.label ?? 'Target Pin Override');
  }
  if (seedLabelByPin.size === 0) return;
  const sorted = [...seedLabelByPin.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const pinIds = sorted.map(([pid]) => pid);
  const labels = sorted.map(([, label]) => label);
  await sqlWithRetry(() => sql`
    INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
    SELECT u.pin_id, u.label, false, 0
    FROM UNNEST(${pinIds}::text[], ${labels}::text[]) AS u(pin_id, label)
    ORDER BY u.pin_id ASC
    ON CONFLICT (pin_id) DO NOTHING;
  `).catch((insErr) => { if (isFatalPgSqlError(insErr)) throw insErr; });
}

export async function resolveSeedsQueue({
  sql, sqlWithRetry, crawlMode = 'seed_deep', workspaceFilterId, folderFilterId,
  rawIdsAll = [], shardIdx, shardTot, buildTargetPinSeeds,
  applySeedSharding = true, runStartedAt = null, includeRecentlyCrawled = false,
  queueLimit = null, manifestWorkspaceByPin = null, dispatchLeaseToken = null
}) {
  const effectiveShardTot = (shardTot !== null && !Number.isNaN(shardTot) && shardTot > 0) ? shardTot : 20;
  const effShardIdx = applySeedSharding ? shardIdx : null;
  const useMultiWsAffinity = Boolean(effShardIdx !== null && effectiveShardTot > 1 && workspaceFilterId === null && folderFilterId === null);
  const effectiveQueueLimit = clampInt(
    queueLimit ?? process.env.RELATED_SEED_QUEUE_LIMIT,
    DEFAULT_SEED_QUEUE_LIMIT, 1, MAX_SEED_QUEUE_LIMIT
  );

  // Multi-seed lease pickup: when `dispatch_lease_token` is supplied in `seed_deep` mode,
  // union ALL 1..50 cluster_seeds stamped with that batch token with any explicit `rawIdsAll`
  // (fail-closed on DB errors after `sqlWithRetry` so batches never silently collapse to 1 pin).
  const cleanLeaseToken = parseDispatchLeaseToken(dispatchLeaseToken, [], {});
  let effectiveRawIdsAll = Array.isArray(rawIdsAll) ? rawIdsAll : [];
  if (cleanLeaseToken && crawlMode === 'seed_deep' && typeof sql === 'function') {
    const leasedRows = await sqlWithRetry(() => sql`
      SELECT pin_id
      FROM cluster_seeds
      WHERE crawl_lease_token = ${cleanLeaseToken}::uuid
      ORDER BY pin_id ASC
      LIMIT ${effectiveQueueLimit};
    `);
    const leasedPinIds = Array.from(new Set(
      (Array.isArray(leasedRows) ? leasedRows : [])
        .map((r) => String(r?.pin_id || '').trim())
        .filter((id) => /^\d{10,30}$/.test(id))
    ));
    if (leasedPinIds.length > 0) {
      const merged = new Set(leasedPinIds);
      for (const id of effectiveRawIdsAll) {
        const s = String(id || '').trim();
        if (/^\d{10,30}$/.test(s)) merged.add(s);
      }
      effectiveRawIdsAll = Array.from(merged).sort((a, b) => a.localeCompare(b));
    }
  }

  let rawIds = effectiveRawIdsAll;
  if (effectiveRawIdsAll.length > 0 && effShardIdx !== null && !useMultiWsAffinity) {
    rawIds = effectiveRawIdsAll.filter((_, idx) => (idx % effectiveShardTot) === effShardIdx);
    if (rawIds.length === 0) return { seeds: [], emptyForShard: true, effectiveShardTot };
  }

  const cleanRawIds = rawIds.filter((id) => /^\d{10,30}$/.test(String(id || '').trim()));
  if (cleanRawIds.length > 0) {
    if (!useMultiWsAffinity) {
      const uniqueSortedIds = [...new Set(cleanRawIds.map((id) => String(id).trim()))].sort();
      await sqlWithRetry(() => sql`
        INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
        SELECT u.pin_id, 'Target Pin Override', false, 0
        FROM UNNEST(${uniqueSortedIds}::text[]) AS u(pin_id)
        ORDER BY u.pin_id ASC
        ON CONFLICT (pin_id) DO NOTHING;
      `);
    }
    const existing = await sqlWithRetry(() => sql`
      SELECT pin_id, label, is_competitor, velocity, last_crawled_at
      FROM cluster_seeds WHERE pin_id = ANY(${cleanRawIds});
    `);
    const existingMap = new Map((existing || []).map((s) => [String(s.pin_id), s]));
    const matchedCampaignSeeds = await fetchQueuedCampaignPinGraphSeeds(sql, {
      pinIds: cleanRawIds, workspaceId: workspaceFilterId, folderId: folderFilterId,
      includeAllStatuses: true, limit: Math.min(MAX_SEED_QUEUE_LIMIT, Math.max(effectiveQueueLimit, cleanRawIds.length * 5))
    });
    const campaignLinksByPin = new Map();
    for (const cs of matchedCampaignSeeds) {
      const list = campaignLinksByPin.get(cs.pin_id) || [];
      list.push(cs);
      campaignLinksByPin.set(cs.pin_id, list);
    }
    let builtSeeds = buildTargetPinSeeds(cleanRawIds, { existingMap, campaignLinksByPin, workspaceFilterId, folderFilterId });
    if (manifestWorkspaceByPin && typeof manifestWorkspaceByPin === 'object') {
      builtSeeds = builtSeeds.map((seed) => {
        if (resolveSeedOwningWorkspaceId(seed) !== null) return seed;
        const mWid = toPositiveIntOrNull(manifestWorkspaceByPin[String(seed?.pin_id || '').trim()]);
        return mWid !== null ? { ...seed, workspace_id: mWid } : seed;
      });
    }
    if (useMultiWsAffinity) {
      builtSeeds = await filterRelatedSeedsByWorkspaceAffinity(sql, builtSeeds, { shardIdx: effShardIdx, shardTot: effectiveShardTot });
      if (builtSeeds.length === 0) return { seeds: [], emptyForShard: true, effectiveShardTot };
      await upsertClusterSeedsBatch(sql, sqlWithRetry, builtSeeds);
    }
    return { seeds: builtSeeds, emptyForShard: false, effectiveShardTot };
  }

  const dbShardIdx = useMultiWsAffinity ? null : effShardIdx;
  let seedsToProcess = [];
  if (workspaceFilterId === null && folderFilterId === null) {
    seedsToProcess = await sqlWithRetry(() => fetchDueOwnedClusterSeeds(sql, {
      shardIdx: dbShardIdx, shardTotal: effectiveShardTot, limit: effectiveQueueLimit
    }));
  }
  if (includeRecentlyCrawled && runStartedAt && folderFilterId === null) {
    const recent = await sqlWithRetry(() => fetchRecentlyCrawledOwnedSeeds(sql, {
      runStartedAt, workspaceFilterId, limit: effectiveQueueLimit
    }));
    const seen = new Set(seedsToProcess.map((s) => String(s.pin_id)));
    for (const r of recent) {
      if (r?.pin_id && !seen.has(String(r.pin_id))) {
        seen.add(String(r.pin_id));
        seedsToProcess.push(r);
      }
    }
  }

  const campaignSeeds = await fetchQueuedCampaignPinGraphSeeds(sql, {
    shardIdx: dbShardIdx, shardTotal: effectiveShardTot,
    workspaceId: workspaceFilterId, folderId: folderFilterId, limit: effectiveQueueLimit
  });
  if (campaignSeeds.length > 0) {
    const validCampaignSeeds = campaignSeeds.filter((cs) => /^\d{10,30}$/.test(String(cs.pin_id || '').trim()));
    if (validCampaignSeeds.length > 0) {
      if (!useMultiWsAffinity) await upsertClusterSeedsBatch(sql, sqlWithRetry, validCampaignSeeds);
      const existingByPin = new Map(seedsToProcess.map((s) => [String(s.pin_id), s]));
      for (const cs of validCampaignSeeds) {
        const existingSeed = existingByPin.get(cs.pin_id);
        if (existingSeed) {
          existingSeed.campaign_links = [...(existingSeed.campaign_links || []), cs];
          existingSeed.workspace_id = existingSeed.workspace_id || cs.workspace_id;
          existingSeed.pin_graph_rules = mergePinGraphCrawlDepth(existingSeed.pin_graph_rules, cs.pin_graph_rules);
        } else {
          const wrapped = { ...cs, campaign_links: [cs] };
          existingByPin.set(cs.pin_id, wrapped);
          seedsToProcess.push(wrapped);
        }
      }
    }
  }
  if (useMultiWsAffinity) {
    seedsToProcess = await filterRelatedSeedsByWorkspaceAffinity(sql, seedsToProcess, { shardIdx: effShardIdx, shardTot: effectiveShardTot });
    if (seedsToProcess.length > 0) await upsertClusterSeedsBatch(sql, sqlWithRetry, seedsToProcess);
  }
  return { seeds: seedsToProcess, emptyForShard: effShardIdx !== null && seedsToProcess.length === 0, effectiveShardTot };
}

export async function loadCachedWorkspaceSettings(sql, workspaceId, cache) {
  const wid = toPositiveIntOrNull(workspaceId);
  if (wid === null) return null;
  if (!cache.has(wid)) {
    const bundle = await getWorkspaceSettingsBundle(sql, wid, { includeCookieEnc: false }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return null;
    });
    cache.set(wid, bundle?.wsSettings || null);
  }
  return cache.get(wid);
}
