/**
 * scripts/lib/cluster-intel-seeds-queue.mjs
 *
 * Extracted seed queue resolution, workspace settings cache, and failure marking
 * helpers for `scripts/lib/cluster-intel-runner.mjs` (`<= 418 NL`, 0 SCCs).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import {
  mergePinGraphCrawlDepth,
  fetchDueOwnedClusterSeeds,
  fetchRecentlyCrawledOwnedSeeds,
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus
} from './cluster-intel-campaign.mjs';
import { fetchDueWatchlistPinSeeds } from './cluster-intel-staging.mjs';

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
  applySeedSharding = true, runStartedAt = null, includeRecentlyCrawled = false
}) {
  const effectiveShardTot = (shardTot !== null && !Number.isNaN(shardTot) && shardTot > 0) ? shardTot : 20;
  const effShardIdx = applySeedSharding ? shardIdx : null;

  let rawIds = rawIdsAll;
  if (rawIdsAll.length > 0 && effShardIdx !== null) {
    rawIds = rawIdsAll.filter((_, idx) => (idx % effectiveShardTot) === effShardIdx);
    if (rawIds.length === 0) return { seeds: [], emptyForShard: true, effectiveShardTot };
  }

  const cleanRawIds = rawIds.filter((id) => /^\d{10,30}$/.test(String(id || '').trim()));
  if (cleanRawIds.length > 0) {
    for (let i = 0; i < cleanRawIds.length; i += 25) {
      await Promise.all(cleanRawIds.slice(i, i + 25).map((cleanId) => sqlWithRetry(() => sql`
        INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
        VALUES (${cleanId}, 'Target Pin Override', false, 0)
        ON CONFLICT (pin_id) DO NOTHING;
      `)));
    }
    const existing = await sqlWithRetry(() => sql`
      SELECT pin_id, label, is_competitor, velocity, last_crawled_at
      FROM cluster_seeds WHERE pin_id = ANY(${cleanRawIds});
    `);
    const existingMap = new Map((existing || []).map((s) => [String(s.pin_id), s]));
    const matchedCampaignSeeds = crawlMode === 'watchlist_pins'
      ? []
      : await fetchQueuedCampaignPinGraphSeeds(sql, {
          pinIds: cleanRawIds, workspaceId: workspaceFilterId, folderId: folderFilterId,
          includeAllStatuses: true, limit: Math.min(500, Math.max(20, cleanRawIds.length * 5))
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
      workspaceId: workspaceFilterId, shardIdx: effShardIdx, shardTotal: effectiveShardTot, limit: 200
    }));
    return { seeds, emptyForShard: effShardIdx !== null && seeds.length === 0, effectiveShardTot };
  }

  let seedsToProcess = [];
  if (workspaceFilterId === null && folderFilterId === null) {
    seedsToProcess = await sqlWithRetry(() => fetchDueOwnedClusterSeeds(sql, {
      shardIdx: effShardIdx, shardTotal: effectiveShardTot, limit: 200
    }));
    if (includeRecentlyCrawled && runStartedAt) {
      const recent = await sqlWithRetry(() => fetchRecentlyCrawledOwnedSeeds(sql, { runStartedAt, limit: 200 }));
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
    workspaceId: workspaceFilterId, folderId: folderFilterId, limit: 200
  });
  if (campaignSeeds.length > 0) {
    const existingByPin = new Map(seedsToProcess.map((s) => [String(s.pin_id), s]));
    for (const cs of campaignSeeds) {
      if (!/^\d{10,30}$/.test(String(cs.pin_id || '').trim())) continue;
      await sqlWithRetry(() => sql`
        INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
        VALUES (${cs.pin_id}, ${cs.label}, false, 0)
        ON CONFLICT (pin_id) DO NOTHING;
      `).catch((insErr) => { if (isFatalPgSqlError(insErr)) throw insErr; });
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
