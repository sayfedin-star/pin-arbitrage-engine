/**
 * scripts/lib/cluster-intel-seeds-queue.mjs
 *
 * Extracted seed queue resolution, workspace settings cache, and failure marking
 * helpers for `scripts/lib/cluster-intel-runner.mjs` (`<= 418 NL`, 0 SCCs).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import { toPositiveIntOrNull, clampInt, parseCliFlags } from './fleet-matrix.mjs';
import {
  mergePinGraphCrawlDepth,
  fetchDueOwnedClusterSeeds,
  fetchRecentlyCrawledOwnedSeeds,
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus
} from './cluster-intel-campaign.mjs';
import { fetchDueWatchlistPinSeeds } from './cluster-intel-staging.mjs';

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

export async function resolveSeedsQueue({
  sql, sqlWithRetry, crawlMode, workspaceFilterId, folderFilterId,
  rawIdsAll, shardIdx, shardTot, buildTargetPinSeeds,
  applySeedSharding = true, runStartedAt = null, includeRecentlyCrawled = false,
  queueLimit = null
}) {
  const effectiveShardTot = (shardTot !== null && !Number.isNaN(shardTot) && shardTot > 0) ? shardTot : 20;
  const effShardIdx = applySeedSharding ? shardIdx : null;
  const effectiveQueueLimit = clampInt(
    queueLimit ?? process.env.RELATED_SEED_QUEUE_LIMIT,
    DEFAULT_SEED_QUEUE_LIMIT, 1, MAX_SEED_QUEUE_LIMIT
  );

  let rawIds = rawIdsAll;
  if (rawIdsAll.length > 0 && effShardIdx !== null) {
    rawIds = rawIdsAll.filter((_, idx) => (idx % effectiveShardTot) === effShardIdx);
    if (rawIds.length === 0) return { seeds: [], emptyForShard: true, effectiveShardTot };
  }

  const cleanRawIds = rawIds.filter((id) => /^\d{10,30}$/.test(String(id || '').trim()));
  if (cleanRawIds.length > 0) {
    const uniqueSortedIds = [...new Set(cleanRawIds.map((id) => String(id).trim()))].sort();
    await sqlWithRetry(() => sql`
      INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
      SELECT u.pin_id, 'Target Pin Override', false, 0
      FROM UNNEST(${uniqueSortedIds}::text[]) AS u(pin_id)
      ORDER BY u.pin_id ASC
      ON CONFLICT (pin_id) DO NOTHING;
    `);
    const existing = await sqlWithRetry(() => sql`
      SELECT pin_id, label, is_competitor, velocity, last_crawled_at
      FROM cluster_seeds WHERE pin_id = ANY(${cleanRawIds});
    `);
    const existingMap = new Map((existing || []).map((s) => [String(s.pin_id), s]));
    const matchedCampaignSeeds = crawlMode === 'watchlist_pins'
      ? []
      : await fetchQueuedCampaignPinGraphSeeds(sql, {
          pinIds: cleanRawIds, workspaceId: workspaceFilterId, folderId: folderFilterId,
          includeAllStatuses: true, limit: Math.min(MAX_SEED_QUEUE_LIMIT, Math.max(effectiveQueueLimit, cleanRawIds.length * 5))
        });
    const campaignLinksByPin = new Map();
    for (const cs of matchedCampaignSeeds) {
      const list = campaignLinksByPin.get(cs.pin_id) || [];
      list.push(cs);
      campaignLinksByPin.set(cs.pin_id, list);
    }
    return {
      seeds: buildTargetPinSeeds(cleanRawIds, { existingMap, campaignLinksByPin, workspaceFilterId, folderFilterId }),
      emptyForShard: false,
      effectiveShardTot
    };
  }

  if (crawlMode === 'watchlist_pins') {
    const seeds = await sqlWithRetry(() => fetchDueWatchlistPinSeeds(sql, {
      workspaceId: workspaceFilterId, shardIdx: effShardIdx, shardTotal: effectiveShardTot, limit: effectiveQueueLimit
    }));
    return { seeds, emptyForShard: effShardIdx !== null && seeds.length === 0, effectiveShardTot };
  }

  let seedsToProcess = [];
  if (workspaceFilterId === null && folderFilterId === null) {
    seedsToProcess = await sqlWithRetry(() => fetchDueOwnedClusterSeeds(sql, {
      shardIdx: effShardIdx, shardTotal: effectiveShardTot, limit: effectiveQueueLimit
    }));
    if (includeRecentlyCrawled && runStartedAt) {
      const recent = await sqlWithRetry(() => fetchRecentlyCrawledOwnedSeeds(sql, { runStartedAt, limit: effectiveQueueLimit }));
      const seen = new Set(seedsToProcess.map((s) => String(s.pin_id)));
      for (const r of recent) {
        if (r?.pin_id && !seen.has(String(r.pin_id))) {
          seen.add(String(r.pin_id));
          seedsToProcess.push(r);
        }
      }
    }
  }

  const campaignSeeds = await fetchQueuedCampaignPinGraphSeeds(sql, {
    shardIdx: effShardIdx, shardTotal: effectiveShardTot,
    workspaceId: workspaceFilterId, folderId: folderFilterId, limit: effectiveQueueLimit
  });
  if (campaignSeeds.length > 0) {
    const validCampaignSeeds = campaignSeeds.filter((cs) => /^\d{10,30}$/.test(String(cs.pin_id || '').trim()));
    if (validCampaignSeeds.length > 0) {
      const seedLabelByPin = new Map();
      for (const cs of validCampaignSeeds) {
        const pid = String(cs.pin_id).trim();
        if (!seedLabelByPin.has(pid)) seedLabelByPin.set(pid, cs.label ?? null);
      }
      const sortedEntries = [...seedLabelByPin.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      const batchPinIds = sortedEntries.map(([pid]) => pid);
      const batchLabels = sortedEntries.map(([, label]) => label);
      await sqlWithRetry(() => sql`
        INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
        SELECT u.pin_id, u.label, false, 0
        FROM UNNEST(${batchPinIds}::text[], ${batchLabels}::text[]) AS u(pin_id, label)
        ORDER BY u.pin_id ASC
        ON CONFLICT (pin_id) DO NOTHING;
      `).catch((insErr) => { if (isFatalPgSqlError(insErr)) throw insErr; });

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
