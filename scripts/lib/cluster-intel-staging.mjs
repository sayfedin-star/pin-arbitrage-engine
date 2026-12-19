/**
 * scripts/lib/cluster-intel-staging.mjs
 *
 * Extracted Related Pins Post-Crawl Staging & Standalone Dedup Reuse Orchestrator (`< 160 LOC`).
 * Ensures BOTH campaign-linked and standalone (`folder_id = null`) `seed_deep` runs strictly
 * honor saved `workspace_settings.pin_graph_rules`, while keeping `scripts/cluster-intelligence.mjs`
 * and `scripts/lib/cluster-intel-campaign.mjs` comfortably well below `< 430 LOC`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isValidPinId, redactSecrets } from '../../src/http/security-and-response.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import { getWorkspaceSettings, parsePositiveWorkspaceId } from '../../src/modules/workspaces/context.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import {
  mergeCampaignPinGraphRules,
  evaluatePinGraphCandidateRules,
  planSeedDedupAndReuse,
  buildMasterRecordFromRelatedCandidate
} from '../../src/modules/related-pins/rule-evaluator.mjs';

export async function stampWatchlistPinLastSwept(dbSql, workspaceId, pinId) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const cleanPinId = String(pinId || '').trim();
  if (!wid || !cleanPinId || typeof dbSql !== 'function') return;
  try {
    await dbSql`
      UPDATE workspace_watchlist
      SET last_swept_at = NOW(),
          updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND entity_type = 'pin'
        AND entity_key = ${cleanPinId};
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[cluster-intel-staging] Failed stamping workspace_watchlist.last_swept_at (ws=${wid}, pin=${cleanPinId}): ${redactSecrets(err?.message || String(err))}`);
  }
}

async function stampCompletedSeedOwnership(dbSql, workspaceId, pinId, label = '') {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const cleanPinId = String(pinId || '').trim();
  if (!wid || !/^\d{10,30}$/.test(cleanPinId) || typeof dbSql !== 'function') return;
  const cleanLabel = String(label || `Pin ${cleanPinId}`).slice(0, 250);
  try {
    await dbSql`
      INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity, last_crawled_at, created_at)
      VALUES (${cleanPinId}, ${cleanLabel}, FALSE, 0, NOW(), NOW())
      ON CONFLICT (pin_id) DO UPDATE SET
        last_crawled_at = NOW();
    `;
    await dbSql`
      UPDATE competitor_seed_pins
      SET last_crawled_at = NOW()
      WHERE workspace_id = ${wid}
        AND pin_id = ${cleanPinId};
    `;
    await stampWatchlistPinLastSwept(dbSql, wid, cleanPinId);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[cluster-intel-staging] Failed stamping completed seed ownership (ws=${wid}, pin=${cleanPinId}): ${redactSecrets(err?.message || String(err))}`);
  }
}

export async function fetchDueWatchlistPinSeeds(dbSql, {
  workspaceId = null, shardIdx = null, shardTotal = 20, limit = 100
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const effShardTot = Number.isInteger(Number(shardTotal)) && Number(shardTotal) > 0 ? Number(shardTotal) : 20;
  const lim = Math.max(1, Math.min(200, Number(limit) || 100));
  const rows = await dbSql`
    WITH ranked_due AS (
      SELECT
        w.workspace_id, w.entity_key AS pin_id,
        COALESCE(NULLIF(BTRIM(ump.title), ''), 'Watchlist Pin ' || w.entity_key) AS label,
        cs.last_crawled_at, ws.pin_graph_rules, w.last_swept_at, w.created_at,
        COALESCE(ws.watchlist_pins_related_limit, 30) AS ws_pin_limit,
        ROW_NUMBER() OVER (
          PARTITION BY w.workspace_id
          ORDER BY w.last_swept_at ASC NULLS FIRST, w.created_at ASC, w.entity_key ASC
        ) AS ws_rn
      FROM workspace_watchlist w
      LEFT JOIN workspace_settings ws ON ws.workspace_id = w.workspace_id
      LEFT JOIN universal_master_pins ump ON ump.pin_id = w.entity_key
      LEFT JOIN cluster_seeds cs ON cs.pin_id = w.entity_key
      WHERE w.entity_type = 'pin' AND w.is_paused = FALSE
        AND ((${wid}::int IS NOT NULL AND w.workspace_id = ${wid}::int)
          OR (${wid}::int IS NULL AND COALESCE(ws.watchlist_pins_auto_related_enabled, FALSE) = TRUE))
        AND (w.last_swept_at IS NULL OR w.last_swept_at < NOW() - MAKE_INTERVAL(
          days => CASE WHEN (ws.pin_graph_rules->>'seed_dedup_days') ~ '^[0-9]+$'
            THEN GREATEST(1, LEAST(365, COALESCE(NULLIF((ws.pin_graph_rules->>'seed_dedup_days')::int, 0), 14)))
            ELSE 14 END
        ))
        AND (cs.crawl_lease_until IS NULL OR cs.crawl_lease_until < NOW())
    )
    SELECT r.workspace_id, r.pin_id, r.label, r.last_crawled_at, r.pin_graph_rules
    FROM ranked_due r
    WHERE r.ws_rn <= r.ws_pin_limit
      AND (${shardIdx}::int IS NULL OR ${shardModSql(dbSql, 'r.pin_id', shardIdx ?? 0, effShardTot)})
    ORDER BY r.last_swept_at ASC NULLS FIRST, r.created_at ASC, r.pin_id ASC
    LIMIT ${lim};
  `;
  const list = Array.isArray(rows) ? rows : [];
  for (const r of list) {
    const pid = String(r.pin_id || '').trim();
    if (!/^\d{10,30}$/.test(pid)) continue;
    await dbSql`
      INSERT INTO cluster_seeds (pin_id, label, is_competitor, velocity)
      VALUES (${pid}, ${String(r.label || `Watchlist Pin ${pid}`).slice(0, 250)}, false, 0)
      ON CONFLICT (pin_id) DO NOTHING;
    `.catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
    });
  }
  return list.map((r) => ({
    pin_id: String(r.pin_id),
    label: String(r.label || `Watchlist Pin ${r.pin_id}`).slice(0, 250),
    is_competitor: false,
    velocity: 0,
    last_crawled_at: r.last_crawled_at || null,
    workspace_id: Number(r.workspace_id),
    workspace_pin_graph_rules: r.pin_graph_rules && typeof r.pin_graph_rules === 'object' ? r.pin_graph_rules : {},
    is_watchlist_pin: true
  }));
}

async function resolveWorkspacePinGraphRules(dbSql, workspaceId, preloadedRules = null) {
  if (preloadedRules && typeof preloadedRules === 'object' && Object.keys(preloadedRules).length > 0) {
    return preloadedRules;
  }
  const wid = parsePositiveWorkspaceId(workspaceId);
  if (!wid || typeof dbSql !== 'function') return {};
  try {
    const ws = await getWorkspaceSettings(dbSql, wid);
    return (ws?.pin_graph_rules && typeof ws.pin_graph_rules === 'object') ? ws.pin_graph_rules : {};
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[cluster-intel-staging] Failed loading workspace ${wid} pin_graph_rules: ${redactSecrets(err?.message || String(err))}`);
    return {};
  }
}

/**
 * Qualifies standalone (`folder_id = null`) Related Pins candidates against
 * `workspace_settings.pin_graph_rules` and non-destructively upserts them into
 * `universal_master_pins` (`pillar: 'related'`, zero retired Newborn Inbox writes).
 */
async function persistQualifiedStandaloneRelatedCatalog(dbSql, {
  seedPinId,
  candidates = [],
  rules = {},
  workspaceRules = {},
  nowMs = Date.now()
} = {}) {
  if (!dbSql || typeof dbSql !== 'function' || !Array.isArray(candidates) || candidates.length === 0) {
    return 0;
  }
  const cleanSeedId = String(seedPinId || '').trim();
  if (!isValidPinId(cleanSeedId)) return 0;
  const mergedRules = mergeCampaignPinGraphRules(workspaceRules || {}, rules || {});
  const qualByPin = new Map();
  for (const cand of candidates) {
    const pid = String(cand?.candidate_pin_id || cand?.pin_id || '').trim();
    if (!isValidPinId(pid) || pid === cleanSeedId || qualByPin.has(pid)) continue;
    if (!evaluatePinGraphCandidateRules({ ...cand, candidate_pin_id: pid }, mergedRules, { nowMs })) continue;
    qualByPin.set(pid, cand);
  }
  const sortedEntries = Array.from(qualByPin.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  if (sortedEntries.length === 0) return 0;
  const masterBatch = sortedEntries.map(([, cand]) => buildMasterRecordFromRelatedCandidate(cand));
  await ingestPinsBatch(dbSql, masterBatch, { pillar: 'related' });
  return masterBatch.length;
}

/**
 * Evaluates 14-day (or workspace-configured `seed_dedup_days`) seed deduplication for a standalone
 * seed (`activeLinks.length === 0`) honoring `workspace_settings.pin_graph_rules`, and enriches
 * `universal_master_pins` with qualifying cached `candidate_graph_nodes` (zero Inbox staging).
 */
export async function evaluateStandaloneSeedDedup(dbSql, seed, { nowMs = Date.now() } = {}) {
  const standaloneWid = parsePositiveWorkspaceId(seed?.workspace_id);
  if (standaloneWid === null) {
    return {
      skipHttpCrawl: false,
      linksNeedingCrawl: [],
      reusedLinksCount: 0,
      linkedCampaignPinsCount: 0
    };
  }

  try {
    const wsRules = await resolveWorkspacePinGraphRules(dbSql, standaloneWid, seed?.workspace_pin_graph_rules);
    const mergedRules = mergeCampaignPinGraphRules(wsRules, seed?.pin_graph_rules || {});
    const plan = await planSeedDedupAndReuse(dbSql, {
      workspaceId: standaloneWid,
      folderId: null,
      seedPins: [{ pin_id: String(seed.pin_id), label: seed.label || `Pin ${seed.pin_id}`, is_competitor: Boolean(seed.is_competitor) }],
      rules: mergedRules,
      linkReusedToCampaign: false,
      nowMs
    });
    if (plan.fresh_seeds_to_reuse.length > 0) {
      if (Array.isArray(plan.reused_edges) && plan.reused_edges.length > 0) {
        await persistQualifiedStandaloneRelatedCatalog(dbSql, {
          seedPinId: String(seed.pin_id),
          candidates: plan.reused_edges,
          rules: seed.pin_graph_rules || {},
          workspaceRules: wsRules,
          nowMs
        });
      }
      await stampCompletedSeedOwnership(dbSql, standaloneWid, seed.pin_id, seed.label);
      console.log(
        `[Dedup] Standalone seed ${seed.pin_id} crawled within ${plan.dedup_days}d window (${plan.reused_edges_count} cached edges); skipping redundant Pinterest HTTP crawl.`
      );
      return {
        skipHttpCrawl: true,
        linksNeedingCrawl: [],
        reusedLinksCount: 1,
        linkedCampaignPinsCount: 0
      };
    }
  } catch (dedupErr) {
    if (isFatalPgSqlError(dedupErr)) throw dedupErr;
    console.warn(`[Dedup] Standalone seed dedup warning for ${seed.pin_id}: ${redactSecrets(dedupErr?.message || String(dedupErr))}`);
  }

  return {
    skipHttpCrawl: false,
    linksNeedingCrawl: [],
    reusedLinksCount: 0,
    linkedCampaignPinsCount: 0
  };
}

/**
 * Persists post-crawl staging & campaign tracking for both standalone (`activeLinks.length === 0`)
 * and campaign-linked seeds. Returns the count of non-fatal staging failures.
 */
export async function finalizeCrawledSeedStaging(dbSql, {
  seed,
  crawlRes,
  activeLinks = [],
  workspaceFilterId = null,
  folderFilterId = null,
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins,
  markSeedLinkFailed,
  deferStatusMutation = false
} = {}) {
  let stagingFailureCount = 0;

  const standaloneWid = workspaceFilterId
    ?? (Number.isSafeInteger(Number(seed.workspace_id)) && Number(seed.workspace_id) > 0 ? Number(seed.workspace_id) : null);
  const isCleanCrawl = Boolean(
    crawlRes &&
    !crawlRes.aborted &&
    !crawlRes.authFailed &&
    !crawlRes.rateLimited &&
    !crawlRes.failed
  );
  const stampedWatchlistWids = new Set();
  if (!deferStatusMutation && isCleanCrawl && standaloneWid !== null) {
    stampedWatchlistWids.add(standaloneWid);
    await stampCompletedSeedOwnership(dbSql, standaloneWid, seed.pin_id, seed.label);
  }
  if (crawlRes && crawlRes.totalCandidates > 0 && activeLinks.length === 0 && standaloneWid !== null) {
    try {
      const wsRules = await resolveWorkspacePinGraphRules(
        dbSql,
        standaloneWid,
        crawlRes.workspacePinGraphRules || seed.workspace_pin_graph_rules
      );
      const targetFolderId = parsePositiveWorkspaceId(folderFilterId ?? seed.folder_id);
      if (targetFolderId !== null && typeof recordCampaignRelatedPins === 'function') {
        await recordCampaignRelatedPins(dbSql, {
          folderId: targetFolderId,
          workspaceId: standaloneWid,
          seedPinId: seed.pin_id,
          candidates: crawlRes.candidates || [],
          rules: seed.pin_graph_rules || {},
          workspaceRules: wsRules
        });
      } else {
        await persistQualifiedStandaloneRelatedCatalog(dbSql, {
          seedPinId: seed.pin_id,
          candidates: crawlRes.candidates || [],
          rules: seed.pin_graph_rules || {},
          workspaceRules: wsRules
        });
      }
    } catch (nbErr) {
      stagingFailureCount++;
      console.error(`[-] Failed finalizing standalone seed ${seed.pin_id} related catalog: ${redactSecrets(nbErr?.message || String(nbErr))}`);
      if (isFatalPgSqlError(nbErr)) throw nbErr;
    }
  }

  for (const link of activeLinks) {
    const nextStatus = (crawlRes && crawlRes.totalCandidates > 0) ? 'crawled' : 'failed';
    let linkStagingFailed = false;
    if (nextStatus === 'crawled') {
      try {
        // Enroll qualifying campaign related pins directly into `campaign_tracked_pins (source_type='related', is_active=TRUE)`
        // without duplicating them into Newborn Inbox staging.
        const trackRes = await recordCampaignRelatedPins(dbSql, {
          folderId: link.folder_id,
          workspaceId: link.workspace_id,
          seedPinId: link.pin_id,
          candidates: crawlRes.candidates || [],
          rules: link.folder_pin_graph_rules || link.pin_graph_rules || {},
          workspaceRules: link.workspace_pin_graph_rules
        });
        if (trackRes.tracked > 0) {
          console.log(`[+] Enrolled ${trackRes.tracked} related pin(s) into Campaign #${link.folder_id} (source_type=related).`);
        }
      } catch (err) {
        linkStagingFailed = true;
        stagingFailureCount++;
        console.error(`[-] Failed recording campaign related pins (${link.folder_id}/${link.pin_id}): ${redactSecrets(err?.message || String(err))}`);
        if (!deferStatusMutation) await markSeedLinkFailed(dbSql, link);
        if (isFatalPgSqlError(err)) throw err;
      }
    }
    if (!deferStatusMutation && !linkStagingFailed) {
      await markCampaignPinGraphSeedStatus(dbSql, {
        folderId: link.folder_id,
        workspaceId: link.workspace_id,
        seedPinId: link.pin_id,
        status: nextStatus
      });
      if (nextStatus === 'crawled' && !stampedWatchlistWids.has(Number(link.workspace_id))) {
        stampedWatchlistWids.add(Number(link.workspace_id));
        await stampCompletedSeedOwnership(dbSql, link.workspace_id, link.pin_id, link.label || seed.label);
      }
    }
  }

  return stagingFailureCount;
}

/**
 * Stage-2 finalizer invoked after all parallel Job-2 enrichment workers complete:
 * stamps `campaign_pin_graph_seeds.status = 'crawled'` and owning workspace timestamps
 * strictly for seeds verified as crawled in Job 1 (never overwriting `'failed'` or un-crawled seeds).
 */
export async function finalizeRelatedSeedStatuses(dbSql, {
  seeds = [],
  workspaceFilterId = null,
  runStartedAt = null,
  markCampaignPinGraphSeedStatus
} = {}) {
  const seedList = Array.isArray(seeds) ? seeds : [];
  if (seedList.length === 0 || typeof dbSql !== 'function') return;
  const pinIds = Array.from(new Set(seedList.map((s) => String(s?.pin_id || '').trim()).filter((id) => /^\d{10,30}$/.test(id))));
  if (pinIds.length === 0) return;

  const crawledRows = await dbSql`
    SELECT cs.pin_id FROM cluster_seeds cs
    WHERE cs.pin_id = ANY(${pinIds}::text[])
      AND cs.last_crawled_at IS NOT NULL
      AND (${runStartedAt}::timestamptz IS NULL OR cs.last_crawled_at >= ${runStartedAt}::timestamptz);
  `;
  const crawledPinSet = new Set((Array.isArray(crawledRows) ? crawledRows : []).map((r) => String(r?.pin_id || '').trim()).filter(Boolean));
  if (crawledPinSet.size === 0) return;

  const failedRows = await dbSql`
    SELECT cpgs.folder_id, cpgs.workspace_id, cpgs.seed_pin_id FROM campaign_pin_graph_seeds cpgs
    WHERE cpgs.seed_pin_id = ANY(${Array.from(crawledPinSet)}::text[]) AND cpgs.status = 'failed';
  `;
  const failedLinkKeys = new Set(
    (Array.isArray(failedRows) ? failedRows : []).map((r) => `${Number(r.workspace_id)}:${Number(r.folder_id)}:${String(r.seed_pin_id).trim()}`)
  );

  for (const seed of seedList) {
    const pid = String(seed?.pin_id || '').trim();
    if (!crawledPinSet.has(pid)) continue;
    const links = Array.isArray(seed?.campaign_links) ? seed.campaign_links : [];
    const runnableLinks = links.filter((l) => {
      const lpid = String(l?.pin_id || pid).trim();
      return crawledPinSet.has(lpid) && String(l?.status || '') !== 'failed' && !failedLinkKeys.has(`${Number(l.workspace_id)}:${Number(l.folder_id)}:${lpid}`);
    });
    if (links.length > 0 && runnableLinks.length === 0) continue;

    const stampedWids = new Set();
    const standaloneWid = workspaceFilterId
      ?? (Number.isSafeInteger(Number(seed?.workspace_id)) && Number(seed.workspace_id) > 0 ? Number(seed.workspace_id) : null);
    if (standaloneWid !== null) {
      stampedWids.add(standaloneWid);
      await stampCompletedSeedOwnership(dbSql, standaloneWid, pid, seed.label);
    }
    for (const link of runnableLinks) {
      const linkPid = String(link.pin_id || pid).trim();
      await markCampaignPinGraphSeedStatus(dbSql, {
        folderId: link.folder_id, workspaceId: link.workspace_id, seedPinId: linkPid, status: 'crawled', skipFailed: true
      });
      const linkWid = Number(link.workspace_id);
      if (Number.isInteger(linkWid) && linkWid > 0 && !stampedWids.has(linkWid)) {
        stampedWids.add(linkWid);
        await stampCompletedSeedOwnership(dbSql, linkWid, linkPid, link.label || seed.label);
      }
    }
  }
}
