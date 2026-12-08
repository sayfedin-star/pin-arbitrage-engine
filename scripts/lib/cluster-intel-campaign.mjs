/**
 * scripts/lib/cluster-intel-campaign.mjs
 *
 * Campaign Pin Graph Seed Queue, 14-Day Seed Deduplication & Reuse Planner,
 * and Smart Rule-Evaluated Campaign Related Pin Tracking.
 *
 * Delegates all rule merging, candidate evaluation, and 14-day dedup reuse to
 * canonical `src/modules/related-pins/rule-evaluator.mjs`.
 */

import { parseStrictPositiveInt as parsePositiveWorkspaceId } from '../../src/lib/validators.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { activeCampaignFolderFilterSql, shardModSql } from '../../src/lib/sql-guards.mjs';
import {
  mergeCampaignPinGraphRules,
  evaluatePinGraphCandidateRules,
  planSeedDedupAndReuse
} from '../../src/modules/related-pins/rule-evaluator.mjs';
import { stageRelatedCandidatesToNewbornInbox } from '../../src/modules/related-pins/inbox-writer.mjs';
import { normalizeRelatedPinEngineMode } from '../../src/modules/workspaces/settings-helpers.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';

export function parseShardConfig(env = process.env) {
  const shardNumberRaw = env.SHARD_NUMBER;
  const shardIndexRaw = env.SHARD_INDEX;
  const shardTotalRaw = env.SHARD_TOTAL;
  let shardIdx = null;
  let shardTot = null;

  if (shardNumberRaw !== undefined && shardNumberRaw !== '') {
    const parsedNum = parseInt(shardNumberRaw, 10);
    if (!isNaN(parsedNum) && parsedNum > 0) shardIdx = parsedNum - 1;
  } else if (shardIndexRaw !== undefined && shardIndexRaw !== '') {
    const parsedIdx = parseInt(shardIndexRaw, 10);
    if (!isNaN(parsedIdx) && parsedIdx >= 0) shardIdx = parsedIdx;
  } else if (env.WORKER_INDEX !== undefined && env.WORKER_INDEX !== '') {
    const parsedWorker = parseInt(env.WORKER_INDEX, 10);
    if (!isNaN(parsedWorker) && parsedWorker >= 0) shardIdx = parsedWorker;
  }

  if (shardTotalRaw !== undefined && shardTotalRaw !== '') {
    shardTot = parseInt(shardTotalRaw, 10);
  } else if (env.WORKER_TOTAL !== undefined && env.WORKER_TOTAL !== '') {
    shardTot = parseInt(env.WORKER_TOTAL, 10);
  }
  return { shardIdx, shardTot };
}

export function parseTargetPinIdsInput(argv = process.argv, env = process.env) {
  let targetPinArg = null;
  const seedIdx = argv.indexOf('--seed');
  if (seedIdx !== -1 && argv[seedIdx + 1]) {
    targetPinArg = argv[seedIdx + 1];
  } else if (argv[2] && !argv[2].startsWith('--')) {
    targetPinArg = argv[2];
  } else {
    targetPinArg = env.TARGET_PIN_ID;
  }
  if (!targetPinArg || targetPinArg === 'undefined') return [];
  return [...new Set(
    String(targetPinArg)
      .split(',')
      .map((s) => {
        const m = String(s).match(/\d{10,30}/);
        return m ? m[0] : s.trim();
      })
      .filter((id) => /^\d{10,30}$/.test(id))
  )];
}

export function resolveSeedCrawlMaxPages(seed, rawEnvMaxPages = process.env.MAX_PAGES) {
  const rawMaxPages = parseInt(rawEnvMaxPages, 10);
  const seedRuleMaxPages = Number(seed?.pin_graph_rules?.max_pages);
  return Number.isFinite(seedRuleMaxPages) && seedRuleMaxPages > 0
    ? Math.min(Math.max(1, Math.round(seedRuleMaxPages)), 200)
    : ((!isNaN(rawMaxPages) && rawMaxPages > 0) ? Math.min(Math.max(1, rawMaxPages), 200) : 60);
}

export function mergePinGraphCrawlDepth(existingRules, incomingRules) {
  if (!existingRules) return incomingRules || undefined;
  if (!incomingRules) return existingRules;
  const maxPagesA = Number(existingRules.max_pages);
  const maxPagesB = Number(incomingRules.max_pages);
  const bestMaxPages = Math.max(
    Number.isFinite(maxPagesA) && maxPagesA > 0 ? maxPagesA : 0,
    Number.isFinite(maxPagesB) && maxPagesB > 0 ? maxPagesB : 0
  );
  const modeA = existingRules.engine_mode ? normalizeRelatedPinEngineMode(existingRules.engine_mode, 'seo_pure') : null;
  const modeB = incomingRules.engine_mode ? normalizeRelatedPinEngineMode(incomingRules.engine_mode, 'seo_pure') : null;
  let mergedEngineMode = modeA || modeB;
  if (modeA && modeB && modeA !== modeB) {
    mergedEngineMode = 'both';
  }
  return {
    ...existingRules,
    ...(bestMaxPages > 0 ? { max_pages: bestMaxPages } : {}),
    ...(mergedEngineMode ? { engine_mode: mergedEngineMode } : {})
  };
}

export function parseOptionalWorkspaceIdEnv(raw = process.env.WORKSPACE_ID) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'all') return null;
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function pruneClusterArbitrageMetrics(dbSql, seedPinId, keepLimit = 90) {
  const limit = Math.max(1, Number(keepLimit) || 90);
  const cleanSeedId = String(seedPinId || '').trim();
  if (!cleanSeedId) return;

  await dbSql`
    DELETE FROM cluster_arbitrage_metrics
    WHERE seed_pin_id = ${cleanSeedId}
      AND id NOT IN (
        SELECT id
        FROM cluster_arbitrage_metrics
        WHERE seed_pin_id = ${cleanSeedId}
        ORDER BY analyzed_at DESC NULLS LAST, id DESC
        LIMIT ${limit}
      );
  `;
}

/**
 * Fetches due `cluster_seeds` (`last_crawled_at IS NULL` or older than 14 days) that still have
 * an active owning workspace via crawled `campaign_pin_graph_seeds` or `competitor_seed_pins`,
 * attaching `workspace_id` so global `WORKSPACE_ID=all` sweeps never lease unowned rows.
 */
export async function fetchDueOwnedClusterSeeds(
  dbSql,
  { shardIdx = null, shardTotal = 20, limit = 100 } = {}
) {
  if (!dbSql || typeof dbSql !== 'function') return [];
  const effectiveShardTot = Math.max(1, Number(shardTotal) || 20);
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const rows = await dbSql`
    SELECT
      cs.pin_id,
      cs.label,
      cs.is_competitor,
      cs.velocity,
      cs.last_crawled_at,
      owner_ws.workspace_id::int AS workspace_id
    FROM cluster_seeds cs
    INNER JOIN LATERAL (
      SELECT workspace_id
      FROM (
        SELECT cpgs.workspace_id, 1 AS pri, cpgs.created_at
        FROM campaign_pin_graph_seeds cpgs
        JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = cpgs.workspace_id
        WHERE cpgs.seed_pin_id = cs.pin_id
          AND cpgs.status = 'crawled'
          AND ${activeCampaignFolderFilterSql(dbSql, 'kf')}
        UNION ALL
        SELECT csp.workspace_id, 2 AS pri, csp.created_at
        FROM competitor_seed_pins csp
        WHERE csp.pin_id = cs.pin_id
      ) ws_links
      ORDER BY pri ASC, created_at ASC, workspace_id ASC
      LIMIT 1
    ) owner_ws ON TRUE
    WHERE (cs.last_crawled_at IS NULL OR cs.last_crawled_at < NOW() - INTERVAL '14 DAYS')
      AND (cs.crawl_lease_until IS NULL OR cs.crawl_lease_until < NOW())
      AND (${shardIdx}::int IS NULL OR ${shardModSql(dbSql, 'cs.pin_id', shardIdx ?? 0, effectiveShardTot)})
    ORDER BY cs.last_crawled_at ASC NULLS FIRST, cs.pin_id ASC
    LIMIT ${safeLimit};
  `;
  return (Array.isArray(rows) ? rows : [])
    .map((r) => ({ ...r, workspace_id: parsePositiveWorkspaceId(r?.workspace_id) }))
    .filter((r) => r.workspace_id !== null);
}

/**
 * Fetches queued `campaign_pin_graph_seeds` merged with workspace & campaign `pin_graph_rules`
 * (via `mergeCampaignPinGraphRules`), shard-partitioned across the 20-runner matrix.
 */
export async function fetchQueuedCampaignPinGraphSeeds(
  dbSql,
  { shardIdx = null, shardTotal = 20, limit = 100, pinIds = null, workspaceId = null, folderId = null, includeAllStatuses = false } = {}
) {
  if (!dbSql || typeof dbSql !== 'function') return [];
  const effectiveShardTot = Math.max(1, Number(shardTotal) || 20);
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const cleanPinIds = Array.isArray(pinIds) && pinIds.length > 0
    ? pinIds.map((id) => String(id || '').trim()).filter(Boolean)
    : null;
  const cleanWorkspaceId = (workspaceId !== null && workspaceId !== undefined && Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0)
    ? Number(workspaceId)
    : null;
  const cleanFolderId = (folderId !== null && folderId !== undefined && Number.isInteger(Number(folderId)) && Number(folderId) > 0)
    ? Number(folderId)
    : null;
  const rows = await dbSql`
    SELECT
      cpgs.folder_id,
      cpgs.workspace_id::int AS workspace_id,
      cpgs.seed_pin_id AS pin_id,
      cpgs.source_type,
      cpgs.status,
      cpgs.last_crawled_at,
      kf.name AS folder_name,
      kf.pin_graph_rules AS folder_pin_graph_rules,
      ws.pin_graph_rules AS workspace_pin_graph_rules
    FROM campaign_pin_graph_seeds cpgs
    JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = cpgs.workspace_id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = cpgs.workspace_id
    WHERE (${Boolean(includeAllStatuses)}::boolean = TRUE OR cpgs.status = 'queued')
      AND ${activeCampaignFolderFilterSql(dbSql, 'kf')}
      AND (${cleanWorkspaceId}::int IS NULL OR cpgs.workspace_id = ${cleanWorkspaceId}::int)
      AND (${cleanFolderId}::int IS NULL OR cpgs.folder_id = ${cleanFolderId}::int)
      AND (${cleanPinIds}::text[] IS NULL OR cpgs.seed_pin_id = ANY(${cleanPinIds}::text[]))
      AND (${shardIdx}::int IS NULL OR ${shardModSql(dbSql, 'cpgs.seed_pin_id', shardIdx ?? 0, effectiveShardTot)})
    ORDER BY cpgs.created_at ASC, cpgs.seed_pin_id ASC
    LIMIT ${safeLimit};
  `;
  return (rows || []).map((r) => ({
    folder_id: Number(r.folder_id),
    workspace_id: parsePositiveWorkspaceId(r.workspace_id),
    pin_id: String(r.pin_id),
    label: r.folder_name ? `Campaign: ${r.folder_name}` : 'Campaign Pin Graph Seed',
    source_type: String(r.source_type || 'manual'),
    status: String(r.status || 'queued'),
    last_crawled_at: r.last_crawled_at || null,
    is_campaign_seed: true,
    workspace_pin_graph_rules: r.workspace_pin_graph_rules || {},
    folder_pin_graph_rules: r.folder_pin_graph_rules || {},
    pin_graph_rules: mergeCampaignPinGraphRules(r.workspace_pin_graph_rules, r.folder_pin_graph_rules)
  }));
}

/**
 * Updates `campaign_pin_graph_seeds.status` strictly within `'queued' | 'crawled' | 'failed'`.
 * When `lastCrawledAt` or `preserveExistingTimestamp` is supplied (e.g., `< 14d` cache reuse),
 * preserves the original crawl timestamp rather than resetting `last_crawled_at = NOW()`.
 */
export async function markCampaignPinGraphSeedStatus(dbSql, {
  folderId,
  workspaceId = null,
  seedPinId,
  status = 'crawled',
  lastCrawledAt = null,
  preserveExistingTimestamp = false
} = {}) {
  const fid = Number(folderId);
  const wid = (workspaceId !== null && workspaceId !== undefined && Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0)
    ? Number(workspaceId)
    : null;
  const pid = String(seedPinId || '').trim();
  const safeStatus = ['queued', 'crawled', 'failed'].includes(String(status)) ? String(status) : 'failed';
  if (!dbSql || typeof dbSql !== 'function' || !fid || !pid) return false;
  const crawledAt = lastCrawledAt ? new Date(lastCrawledAt).toISOString() : null;
  if (preserveExistingTimestamp || crawledAt) {
    await dbSql`
      UPDATE campaign_pin_graph_seeds cpgs
      SET status = ${safeStatus},
          last_crawled_at = CASE
            WHEN ${safeStatus} = 'crawled' THEN COALESCE(${crawledAt}::timestamptz, cpgs.last_crawled_at, NOW())
            ELSE cpgs.last_crawled_at
          END
      WHERE cpgs.folder_id = ${fid}
        AND cpgs.seed_pin_id = ${pid}
        AND (${wid}::int IS NULL OR cpgs.workspace_id = ${wid}::int);
    `;
    return true;
  }
  await dbSql`
    UPDATE campaign_pin_graph_seeds cpgs
    SET status = ${safeStatus},
        last_crawled_at = CASE WHEN ${safeStatus} = 'crawled' THEN NOW() ELSE cpgs.last_crawled_at END
    WHERE cpgs.folder_id = ${fid}
      AND cpgs.seed_pin_id = ${pid}
      AND (${wid}::int IS NULL OR cpgs.workspace_id = ${wid}::int);
  `;
  return true;
}

/**
 * Conditionally records qualifying Related Pins into `campaign_tracked_pins` (`source_type = 'related'`)
 * ONLY when `rules.auto_trigger_enabled === true`, using canonical `mergeCampaignPinGraphRules`
 * and `evaluatePinGraphCandidateRules` from `rule-evaluator.mjs`.
 */
export async function recordCampaignRelatedPins(dbSql, {
  folderId,
  workspaceId = null,
  seedPinId,
  candidates = [],
  rules = {},
  workspaceRules = undefined
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId);
  const seedId = String(seedPinId || '').trim();
  if (!dbSql || typeof dbSql !== 'function' || !fid || wid === null || !seedId) {
    return { tracked: 0, skippedReason: 'invalid_args' };
  }
  const merged = mergeCampaignPinGraphRules(workspaceRules || {}, rules);
  if (merged.auto_trigger_enabled !== true) {
    return { tracked: 0, skippedReason: 'auto_trigger_disabled' };
  }
  const hasAgeRule = workspaceRules !== undefined || (rules && rules.max_pin_age_days !== undefined);
  const evalRules = hasAgeRule ? merged : { ...merged, max_pin_age_days: 0 };

  const matchingIds = Array.from(new Set(
    (Array.isArray(candidates) ? candidates : [])
      .filter((c) => evaluatePinGraphCandidateRules(c, evalRules))
      .map((c) => String(c.candidate_pin_id || c.pin_id || '').trim())
      .filter((id) => /^\d{10,30}$/.test(id) && id !== seedId)
  )).sort((a, b) => a.localeCompare(b));

  if (matchingIds.length === 0) {
    return { tracked: 0, skippedReason: 'no_matching_candidates' };
  }

  await dbSql`
    INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
    SELECT p.pin_id, 'related', NOW(), NOW()
    FROM UNNEST(${matchingIds}::text[]) AS p(pin_id)
    ORDER BY p.pin_id ASC
    ON CONFLICT (pin_id) DO NOTHING;
  `;

  const sourceRef = `seed:${seedId}`;
  const inserted = await dbSql`
    INSERT INTO campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, source_ref, is_active, added_at)
    SELECT ${fid}, ${wid}, p.pin_id, 'related', ${sourceRef}, TRUE, NOW()
    FROM UNNEST(${matchingIds}::varchar[]) AS p(pin_id)
    ORDER BY p.pin_id ASC
    ON CONFLICT (folder_id, pin_id, source_type) DO UPDATE SET
      is_active = TRUE,
      source_ref = EXCLUDED.source_ref
    RETURNING pin_id;
  `;
  return { tracked: Array.isArray(inserted) ? inserted.length : 0, skippedReason: null };
}

/**
 * 14-Day Seed Deduplication & Cached Graph Edge Reuse Gate:
 * Calls `planSeedDedupAndReuse` before issuing any Pinterest HTTP calls for `seed`.
 * Fresh seeds crawled within `seed_dedup_days` skip redundant HTTP calls and immediately
 * evaluate/link cached `candidate_graph_nodes` into qualifying campaigns.
 */
export async function evaluateSeedDedupBeforeCrawl(dbSql, seed, { forceRecrawl = false, nowMs = Date.now() } = {}) {
  const campaignLinks = Array.isArray(seed?.campaign_links) ? seed.campaign_links : [];
  if (forceRecrawl || !dbSql || typeof dbSql !== 'function') {
    return {
      skipHttpCrawl: false,
      linksNeedingCrawl: campaignLinks,
      reusedLinksCount: 0,
      linkedCampaignPinsCount: 0
    };
  }

  if (campaignLinks.length > 0) {
    const linksNeedingCrawl = [];
    let reusedLinksCount = 0;
    let linkedCampaignPinsCount = 0;

    for (const link of campaignLinks) {
      const linkWid = parsePositiveWorkspaceId(link.workspace_id)
        ?? (campaignLinks.length === 1 ? parsePositiveWorkspaceId(seed.workspace_id) : null);
      if (linkWid === null) {
        linksNeedingCrawl.push(link);
        continue;
      }
      const mergedRules = mergeCampaignPinGraphRules(
        link.workspace_pin_graph_rules || {},
        link.folder_pin_graph_rules || link.pin_graph_rules || {}
      );
      let plan = null;
      try {
        plan = await planSeedDedupAndReuse(dbSql, {
          workspaceId: linkWid,
          folderId: link.folder_id,
          seedPins: [{ pin_id: String(seed.pin_id), label: seed.label || link.label || `Pin ${seed.pin_id}`, is_competitor: Boolean(seed.is_competitor) }],
          rules: mergedRules,
          linkReusedToCampaign: Boolean(mergedRules.auto_trigger_enabled),
          nowMs
        });
      } catch (dedupErr) {
        if (isFatalPgSqlError(dedupErr)) throw dedupErr;
        console.warn(`[Dedup] Warning evaluating dedup for seed ${seed.pin_id} / folder ${link.folder_id}: ${redactSecrets(dedupErr?.message || String(dedupErr))}`);
        linksNeedingCrawl.push(link);
        continue;
      }
      if (plan.fresh_seeds_to_reuse.length > 0) {
        if (Array.isArray(plan.reused_edges) && plan.reused_edges.length > 0) {
          await stageRelatedCandidatesToNewbornInbox(dbSql, {
            workspaceId: linkWid,
            folderId: link.folder_id,
            seedPinId: String(link.pin_id || seed.pin_id),
            seedQuery: link.label || seed.label || null,
            candidates: plan.reused_edges,
            rules: link.folder_pin_graph_rules || link.pin_graph_rules || {},
            workspaceRules: link.workspace_pin_graph_rules || {},
            nowMs
          });
        }
        reusedLinksCount++;
        linkedCampaignPinsCount += Number(plan.linked_campaign_count || 0);
        if (!mergedRules.auto_trigger_enabled) {
          await markCampaignPinGraphSeedStatus(dbSql, {
            folderId: link.folder_id,
            workspaceId: linkWid,
            seedPinId: link.pin_id || seed.pin_id,
            status: 'crawled'
          });
        }
        console.log(
          `[Dedup] Seed ${seed.pin_id} (Campaign #${link.folder_id}) crawled within ${plan.dedup_days}d window -> reused ${plan.reused_edges_count} cached edge(s) (${plan.linked_campaign_count} linked).`
        );
      } else {
        linksNeedingCrawl.push(link);
      }
    }

    return {
      skipHttpCrawl: linksNeedingCrawl.length === 0,
      linksNeedingCrawl,
      reusedLinksCount,
      linkedCampaignPinsCount
    };
  }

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
    const mergedRules = mergeCampaignPinGraphRules({}, seed.pin_graph_rules || {});
    const plan = await planSeedDedupAndReuse(dbSql, {
      workspaceId: standaloneWid,
      folderId: null,
      seedPins: [{ pin_id: String(seed.pin_id), label: seed.label || `Pin ${seed.pin_id}`, is_competitor: Boolean(seed.is_competitor) }],
      rules: mergedRules,
      linkReusedToCampaign: false,
      nowMs
    });
    if (plan.fresh_seeds_to_reuse.length > 0) {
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
