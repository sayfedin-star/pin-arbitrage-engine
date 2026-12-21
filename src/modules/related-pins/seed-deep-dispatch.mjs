/**
 * src/modules/related-pins/seed-deep-dispatch.mjs
 *
 * Unified Manual-Only Related Pins `seed_deep` Workflow Dispatcher (`< 175 LOC`).
 * Single SSOT powering ALL 4 manual entry points:
 *   1. Pin Dossier `POST /api/pins/:pin_id/related-pins/crawl` ("Launch Related Fleet")
 *   2. Campaign Pin Graph Seeds `POST /api/folders/:id/pin-graph-seeds/dispatch` (+ `dispatch_now`)
 *   3. Basket Snowball `POST /api/newborn/snowball`
 *   4. SERP Camera Lens `POST /api/keywords/visual-search/seed-deep`
 *
 * Ensures seeds are registered/re-queued in BOTH `cluster_seeds` and `campaign_pin_graph_seeds`
 * and immediately dispatches `related-pins-crawler.yml` (`mode: 'seed_deep'`) so rows never sit
 * orphaned in `'queued'` status.
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../../http/github-workflow.mjs';
import { createHttpError, isValidPinId, redactSecrets } from '../../http/security-and-response.mjs';
import { activeCampaignFolderFilterSql } from '../../lib/sql-guards.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId,
  evaluateOvernightTailCutoff
} from '../workspaces/context.mjs';
import { assertPinVisibleWithAnchor } from '../workspaces/ownership-sql.mjs';
import { bulkCreateClusterSeedsService } from './seed-writer.mjs';

const RELATED_CRAWLER_WORKFLOW = 'related-pins-crawler.yml';
const RELATED_DRAIN_CACHE_KIND = 'related_drain_count';
const MAX_RELATED_DRAIN_PER_DAY = 10;

function normalizeValidatedSeedPinIds(pinIds) {
  const rawList = Array.isArray(pinIds) ? pinIds : (pinIds === null || pinIds === undefined ? [] : [pinIds]);
  if (rawList.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !isValidPinId(String(id).trim()))) {
    throw createHttpError(400, 'Provide valid numeric pin_id values (10-30 digits).', { code: 'BAD_REQUEST' });
  }
  return Array.from(new Set(rawList.map((id) => String(id).trim())))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 50);
}

function preflightRelatedFleetAuth(env) {
  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat: true });
  if (githubToken && githubRepo) return null;
  return {
    ok: false,
    status: 503,
    missingToken: !githubToken,
    error: !githubToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_REPOSITORY_MISSING',
    message: !githubToken
      ? 'GITHUB_TOKEN or GITHUB_PAT is required to dispatch Related Pins Fleet (`related-pins-crawler.yml`).'
      : 'Missing GITHUB_REPOSITORY in environment.'
  };
}

async function buildSeedPayloadsWithTitles(sql, cleanPinIds, fallbackPrefix) {
  const labelRows = typeof sql === 'function'
    ? await sql`SELECT pin_id, title FROM universal_master_pins WHERE pin_id = ANY(${cleanPinIds}::text[]);`
    : [];
  const titleByPin = new Map((labelRows || []).map((r) => [String(r.pin_id), String(r.title || '').trim()]));
  return cleanPinIds.map((pid) => ({
    pin_id: pid,
    label: (titleByPin.get(pid) || `${fallbackPrefix} ${pid}`).slice(0, 250),
    is_competitor: false
  }));
}

function dispatchRelatedCrawlerWorkflow(env, {
  mode, pinIds, maxPages, workspaceId, folderId = null, forceRecrawl = false, triggerSource = 'manual'
}) {
  const cleanTrigger = ['manual', 'related_drain', 'fanout', 'overnight_tail'].includes(String(triggerSource || '').trim())
    ? String(triggerSource).trim()
    : 'manual';
  return dispatchGitHubWorkflow(env, {
    workflowFile: RELATED_CRAWLER_WORKFLOW,
    allowPat: true,
    timeoutMs: 10_000,
    inputs: {
      mode,
      seed_pin_id: pinIds.join(','),
      max_pages: String(maxPages),
      workspace_id: String(workspaceId),
      folder_id: folderId !== null ? String(folderId) : '',
      force_recrawl: forceRecrawl ? 'true' : 'false',
      trigger_source: cleanTrigger
    }
  });
}

function buildDispatchErrorResult(ghRes, fallbackMsg = 'Failed to dispatch related-pins-crawler.yml workflow.') {
  return {
    ok: false,
    status: ghRes.missingToken ? 503 : (ghRes.status || 502),
    missingToken: Boolean(ghRes.missingToken),
    error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED',
    message: redactSecrets(ghRes.error || fallbackMsg)
  };
}

/**
 * Registers/re-queues explicit pin seed(s) in `cluster_seeds` (+ `campaign_pin_graph_seeds` when
 * `folderId` is supplied) and immediately dispatches `related-pins-crawler.yml` in `seed_deep` mode.
 */
export async function launchManualRelatedSeedDeep(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  pinIds = [],
  maxPages = 20,
  forceRecrawl = false,
  sourceType = 'manual',
  env = null,
  verifiedFolder = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanPinIds = normalizeValidatedSeedPinIds(pinIds);
  if (cleanPinIds.length === 0) {
    throw createHttpError(400, 'Provide valid numeric pin_id values (10-30 digits).', { code: 'BAD_REQUEST' });
  }

  const fid = folderId !== null && folderId !== undefined && folderId !== '' ? Number(folderId) : null;
  if (fid !== null) {
    if (!Number.isInteger(fid) || fid <= 0) {
      throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
    }
    await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  }

  for (const pid of cleanPinIds) {
    await assertPinVisibleWithAnchor(sql, pid, wid);
  }

  const clampedPages = Math.max(1, Math.min(200, Math.round(Number(maxPages) || 20)));
  // Pre-flight GitHub token validation strictly before mutating DB seed state
  const authErr = preflightRelatedFleetAuth(env);
  if (authErr) return authErr;

  const seedPayloads = await buildSeedPayloadsWithTitles(sql, cleanPinIds, 'Pin');

  if (typeof sql === 'function') {
    await runInTx(sql, async (tx) => {
      await bulkCreateClusterSeedsService(tx, seedPayloads, { workspaceId: wid, folderId: fid, sourceType, status: 'queued' });
      if (fid !== null) {
        await tx`
          UPDATE campaign_pin_graph_seeds
          SET status = 'queued'
          WHERE folder_id = ${fid}
            AND workspace_id = ${wid}
            AND seed_pin_id = ANY(${cleanPinIds}::text[])
            AND (${Boolean(forceRecrawl)}::boolean = TRUE OR status IN ('failed', 'queued'));
        `;
      }
    });
  }

  const ghRes = await dispatchRelatedCrawlerWorkflow(env, {
    mode: 'seed_deep', pinIds: cleanPinIds, maxPages: clampedPages, workspaceId: wid, folderId: fid, forceRecrawl
  });

  if (!ghRes.ok) {
    if (typeof sql === 'function' && fid !== null) {
      try {
        await sql`
          UPDATE campaign_pin_graph_seeds
          SET status = 'failed'
          WHERE workspace_id = ${wid}
            AND folder_id = ${fid}
            AND seed_pin_id = ANY(${cleanPinIds}::text[])
            AND status = 'queued';
        `;
      } catch (dbErr) {
        if (isFatalPgSqlError(dbErr)) throw dbErr;
        console.error(
          `[related-pins/seed-deep-dispatch] Failed rolling back queued campaign_pin_graph_seeds (ws=${wid}):`,
          redactSecrets(dbErr?.message || String(dbErr))
        );
      }
    }
    return buildDispatchErrorResult(ghRes);
  }

  return {
    ok: true, dispatched: true, mode: 'seed_deep', workflow: RELATED_CRAWLER_WORKFLOW,
    repo: ghRes.githubRepo, workspace_id: wid, folder_id: fid,
    seed_pin_ids: cleanPinIds, seed_count: cleanPinIds.length,
    max_pages: clampedPages, force_recrawl: Boolean(forceRecrawl)
  };
}

/**
 * Registers Watchlist Pin seed(s) in `cluster_seeds` and dispatches `related-pins-crawler.yml`
 * in `mode: 'watchlist_pins'`. Pre-flights GitHub credentials strictly before mutating DB state.
 */
export async function launchWatchlistPinsRelatedFleet(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  pinIds = [],
  maxPages = 20,
  forceRecrawl = false,
  env = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanPinIds = normalizeValidatedSeedPinIds(pinIds);
  if (cleanPinIds.length === 0) {
    return {
      ok: true, dispatched: false, mode: 'watchlist_pins', workflow: RELATED_CRAWLER_WORKFLOW,
      workspace_id: wid, seed_pin_ids: [], seed_count: 0
    };
  }

  const clampedPages = Math.max(1, Math.min(200, Math.round(Number(maxPages) || 20)));
  const authErr = preflightRelatedFleetAuth(env);
  if (authErr) return authErr;

  const seedPayloads = await buildSeedPayloadsWithTitles(sql, cleanPinIds, 'Watchlist Pin');

  if (typeof sql === 'function') {
    await runInTx(sql, async (tx) => {
      await bulkCreateClusterSeedsService(tx, seedPayloads, { workspaceId: wid, folderId: null, sourceType: 'manual', status: 'queued' });
    });
  }

  const ghRes = await dispatchRelatedCrawlerWorkflow(env, {
    mode: 'watchlist_pins', pinIds: cleanPinIds, maxPages: clampedPages, workspaceId: wid, forceRecrawl
  });
  if (!ghRes.ok) return buildDispatchErrorResult(ghRes);

  return {
    ok: true, dispatched: true, mode: 'watchlist_pins', workflow: RELATED_CRAWLER_WORKFLOW,
    repo: ghRes.githubRepo, workspace_id: wid,
    seed_pin_ids: cleanPinIds, seed_count: cleanPinIds.length,
    max_pages: clampedPages, force_recrawl: Boolean(forceRecrawl)
  };
}

/**
 * Scans active campaigns for stranded `campaign_pin_graph_seeds` rows left in `status = 'queued'`
 * past `staleMinutes` (with no active `cluster_seeds` lease) and dispatches `related-pins-crawler.yml`
 * (`mode: 'seed_deep'`) per workspace so orphaned queued rows self-heal without adding any workflow cron.
 */
export async function drainStrandedCampaignGraphSeeds(sql, {
  workspaceId = null, dryRun = false, staleMinutes = 15, limitPerWorkspace = 25,
  source = 'scheduled', triggerSource = null, enforceCutoff = undefined,
  maxDailyDrains = MAX_RELATED_DRAIN_PER_DAY, nowMs = Date.now(), env = null
} = {}) {
  const cleanSource = String(source || 'scheduled').trim() || 'scheduled';
  const lowerSource = cleanSource.toLowerCase();
  const effectiveTrigger = ['manual', 'related_drain', 'fanout', 'overnight_tail'].includes(String(triggerSource || '').trim())
    ? String(triggerSource).trim()
    : (lowerSource === 'overnight_tail' ? 'overnight_tail' : 'related_drain');
  const isChainDrain = lowerSource === 'related_drain' || lowerSource === 'overnight_tail' || effectiveTrigger === 'overnight_tail';
  const shouldEnforceCutoff = enforceCutoff !== undefined
    ? Boolean(enforceCutoff)
    : (lowerSource === 'overnight_tail' || effectiveTrigger === 'overnight_tail');
  if (shouldEnforceCutoff) {
    const cutoff = evaluateOvernightTailCutoff({ env: env || process.env, nowMs });
    if (cutoff.past_cutoff) {
      return {
        source: cleanSource, trigger_source: effectiveTrigger, cutoff_reached: true,
        cutoff_utc: cutoff.cutoff_utc, current_utc: cutoff.current_utc, reason: 'morning_cutoff_reached',
        scanned_workspaces: 0, dispatched_count: 0, skipped_count: 0, error_count: 0, dispatched: [], skipped: [], errors: []
      };
    }
  }
  const safeMaxDrains = Math.max(1, Math.min(50, Math.floor(Number(maxDailyDrains) || MAX_RELATED_DRAIN_PER_DAY)));
  if (!sql || typeof sql !== 'function') {
    return { source: cleanSource, trigger_source: effectiveTrigger, cutoff_reached: false, scanned_workspaces: 0, dispatched_count: 0, skipped_count: 0, error_count: 0, dispatched: [], skipped: [], errors: [] };
  }
  const filterWid = parsePositiveWorkspaceId(workspaceId);
  const rawStale = Number(staleMinutes);
  const safeStaleMin = Number.isFinite(rawStale) ? Math.max(0, Math.min(10_080, Math.round(rawStale))) : 15;
  const safeLimit = Math.max(1, Math.min(50, Math.round(Number(limitPerWorkspace) || 25)));
  const todayUtcIso = new Date(nowMs).toISOString().slice(0, 10);

  const rows = await sql`
    SELECT
      cpgs.workspace_id::int AS workspace_id,
      cpgs.seed_pin_id AS pin_id,
      ws.pin_graph_rules AS workspace_pin_graph_rules
    FROM campaign_pin_graph_seeds cpgs
    JOIN keyword_folders kf
      ON kf.id = cpgs.folder_id
     AND kf.workspace_id = cpgs.workspace_id
    LEFT JOIN cluster_seeds cs ON cs.pin_id = cpgs.seed_pin_id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = cpgs.workspace_id
    WHERE cpgs.status = 'queued'
      AND ${activeCampaignFolderFilterSql(sql, 'kf')}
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
    ORDER BY cpgs.workspace_id ASC, cpgs.created_at ASC, cpgs.seed_pin_id ASC
    LIMIT 250;
  `;

  const byWorkspace = new Map();
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const wid = parsePositiveWorkspaceId(row?.workspace_id);
    const pid = String(row?.pin_id || '').trim();
    if (!wid || !isValidPinId(pid)) continue;
    let bucket = byWorkspace.get(wid);
    if (!bucket) {
      const rules = row?.workspace_pin_graph_rules && typeof row.workspace_pin_graph_rules === 'object' ? row.workspace_pin_graph_rules : {};
      bucket = { pinIds: [], seen: new Set(), maxPages: Math.max(1, Math.min(200, Math.round(Number(rules.max_pages) || 20))) };
      byWorkspace.set(wid, bucket);
    }
    if (!bucket.seen.has(pid) && bucket.pinIds.length < safeLimit) {
      bucket.seen.add(pid);
      bucket.pinIds.push(pid);
    }
  }

  const drainCountByWid = new Map();
  if (isChainDrain && byWorkspace.size > 0) {
    const counterKeys = Array.from(byWorkspace.keys()).map((w) => `related_drain_count:${w}:${todayUtcIso}`);
    const counterRows = await sql`
      SELECT filter_key, payload
      FROM trends_cache
      WHERE cache_kind = ${RELATED_DRAIN_CACHE_KIND}
        AND country = 'GL'
        AND filter_key = ANY(${counterKeys}::text[])
        AND expires_at > NOW();
    `;
    for (const cr of (Array.isArray(counterRows) ? counterRows : [])) {
      const m = /^related_drain_count:(\d+):/.exec(String(cr?.filter_key || ''));
      const cw = m ? parsePositiveWorkspaceId(m[1]) : null;
      const rawPay = cr?.payload;
      let pay = rawPay && typeof rawPay === 'object' && !Array.isArray(rawPay) ? rawPay : {};
      if (typeof rawPay === 'string') {
        try { pay = JSON.parse(rawPay) || {}; } catch (_) { pay = {}; }
      }
      if (cw) drainCountByWid.set(cw, Math.max(0, Math.trunc(Number(pay.drain_count || 0))));
    }
  }

  const dispatched = [];
  const skipped = [];
  const errors = [];
  for (const [wid, bucket] of byWorkspace.entries()) {
    const cleanPinIds = bucket.pinIds.slice().sort((a, b) => a.localeCompare(b));
    if (cleanPinIds.length === 0) continue;
    const currentDrains = isChainDrain ? (drainCountByWid.get(wid) || 0) : 0;
    if (isChainDrain && currentDrains >= safeMaxDrains) {
      skipped.push({
        workspace_id: wid,
        reason: 'related_drain_daily_cap_reached',
        drain_count: currentDrains,
        max_daily_drains: safeMaxDrains,
        seed_count: cleanPinIds.length
      });
      continue;
    }
    if (dryRun) {
      dispatched.push({
        workspace_id: wid, dry_run: true, mode: 'seed_deep', trigger_source: effectiveTrigger,
        seed_count: cleanPinIds.length, seed_pin_ids: cleanPinIds,
        ...(isChainDrain ? { drain_count: currentDrains + 1, max_daily_drains: safeMaxDrains } : {})
      });
      continue;
    }
    const ghRes = await dispatchRelatedCrawlerWorkflow(env, {
      mode: 'seed_deep', pinIds: cleanPinIds, maxPages: bucket.maxPages, workspaceId: wid, triggerSource: effectiveTrigger
    });
    if (ghRes.ok) {
      let nextCount = currentDrains;
      if (isChainDrain) {
        nextCount = currentDrains + 1;
        const counterKey = `related_drain_count:${wid}:${todayUtcIso}`;
        const nextPayload = {
          workspace_id: wid,
          drain_count: nextCount,
          max_daily_drains: safeMaxDrains,
          today_utc: todayUtcIso,
          seed_count: cleanPinIds.length,
          updated_at: new Date(nowMs).toISOString()
        };
        await sql`
          INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
          VALUES (${RELATED_DRAIN_CACHE_KIND}, 'GL', ${counterKey}, ${jsonbParam(sql, nextPayload)}, NOW() + INTERVAL '24 hours', NOW())
          ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
            payload = EXCLUDED.payload,
            expires_at = EXCLUDED.expires_at,
            updated_at = NOW();
        `;
        drainCountByWid.set(wid, nextCount);
      }
      dispatched.push({
        workspace_id: wid, mode: 'seed_deep', trigger_source: effectiveTrigger,
        seed_count: cleanPinIds.length, seed_pin_ids: cleanPinIds, workflow: RELATED_CRAWLER_WORKFLOW,
        ...(isChainDrain ? { drain_count: nextCount, max_daily_drains: safeMaxDrains } : {})
      });
    } else {
      const errRes = buildDispatchErrorResult(ghRes, 'Failed to dispatch stranded campaign_pin_graph_seeds workflow.');
      errors.push({ workspace_id: wid, status: errRes.status, error: errRes.error, message: errRes.message });
    }
  }

  return {
    source: cleanSource, trigger_source: effectiveTrigger, cutoff_reached: false, scanned_workspaces: byWorkspace.size,
    dispatched_count: dispatched.length, skipped_count: skipped.length, error_count: errors.length,
    dispatched, skipped, errors
  };
}
