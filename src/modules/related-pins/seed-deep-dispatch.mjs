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

import { runInTx } from '../../db/client.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../../http/github-workflow.mjs';
import { createHttpError, isValidPinId, redactSecrets } from '../../http/security-and-response.mjs';
import { activeCampaignFolderFilterSql } from '../../lib/sql-guards.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { assertPinVisibleWithAnchor } from '../workspaces/ownership-sql.mjs';
import {
  bulkCreateClusterSeedsService,
  linkOwningWorkspaceCampaignSeedsTx
} from './seed-writer.mjs';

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
  const rawPinList = Array.isArray(pinIds) ? pinIds : (pinIds === null || pinIds === undefined ? [] : [pinIds]);
  if (rawPinList.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !isValidPinId(String(id).trim()))) {
    throw createHttpError(400, 'Provide valid numeric pin_id values (10-30 digits).', { code: 'BAD_REQUEST' });
  }
  const normalizedPinIds = Array.from(new Set(rawPinList.map((id) => String(id).trim())));
  if (normalizedPinIds.length === 0) {
    throw createHttpError(400, 'Provide valid numeric pin_id values (10-30 digits).', { code: 'BAD_REQUEST' });
  }
  const cleanPinIds = normalizedPinIds.sort((a, b) => a.localeCompare(b)).slice(0, 50);

  const fid = folderId !== null && folderId !== undefined && folderId !== ''
    ? Number(folderId)
    : null;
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
  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat: true });
  if (!githubToken || !githubRepo) {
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

  const labelRows = typeof sql === 'function'
    ? await sql`
        SELECT pin_id, title
        FROM universal_master_pins
        WHERE pin_id = ANY(${cleanPinIds}::text[]);
      `
    : [];
  const titleByPin = new Map((labelRows || []).map((r) => [String(r.pin_id), String(r.title || '').trim()]));

  const seedPayloads = cleanPinIds.map((pid) => ({
    pin_id: pid,
    label: (titleByPin.get(pid) || `Pin ${pid}`).slice(0, 250),
    is_competitor: false
  }));

  if (typeof sql === 'function') {
    await runInTx(sql, async (tx) => {
      await bulkCreateClusterSeedsService(tx, seedPayloads, {
        workspaceId: wid,
        folderId: fid,
        sourceType,
        status: 'queued'
      });
      if (fid !== null) {
        await tx`
          UPDATE campaign_pin_graph_seeds
          SET status = 'queued'
          WHERE folder_id = ${fid}
            AND workspace_id = ${wid}
            AND seed_pin_id = ANY(${cleanPinIds}::text[])
            AND (${Boolean(forceRecrawl)}::boolean = TRUE OR status IN ('failed', 'queued'));
        `;
      } else {
        await linkOwningWorkspaceCampaignSeedsTx(tx, {
          workspaceId: wid,
          pinIds: cleanPinIds,
          sourceType,
          status: 'queued'
        });
      }
    });
  }

  const ghRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'related-pins-crawler.yml',
    allowPat: true,
    timeoutMs: 10_000,
    inputs: {
      mode: 'seed_deep',
      seed_pin_id: cleanPinIds.join(','),
      pin_ids: '',
      max_pages: String(clampedPages),
      workspace_id: String(wid),
      folder_id: fid !== null ? String(fid) : '',
      force_recrawl: forceRecrawl ? 'true' : 'false'
    }
  });

  if (!ghRes.ok) {
    if (typeof sql === 'function') {
      await sql`
        UPDATE campaign_pin_graph_seeds
        SET status = 'failed'
        WHERE workspace_id = ${wid}
          AND (${fid}::int IS NULL OR folder_id = ${fid}::int)
          AND seed_pin_id = ANY(${cleanPinIds}::text[])
          AND status = 'queued';
      `.catch((dbErr) => {
        console.error(
          `[related-pins/seed-deep-dispatch] Failed rolling back queued campaign_pin_graph_seeds (ws=${wid}):`,
          redactSecrets(dbErr?.message || String(dbErr))
        );
      });
    }
    return {
      ok: false,
      status: ghRes.missingToken ? 503 : (ghRes.status || 502),
      missingToken: Boolean(ghRes.missingToken),
      error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED',
      message: redactSecrets(ghRes.error || 'Failed to dispatch related-pins-crawler.yml workflow.')
    };
  }

  return {
    ok: true,
    dispatched: true,
    mode: 'seed_deep',
    workflow: 'related-pins-crawler.yml',
    repo: ghRes.githubRepo,
    workspace_id: wid,
    folder_id: fid,
    seed_pin_ids: cleanPinIds,
    seed_count: cleanPinIds.length,
    max_pages: clampedPages,
    force_recrawl: Boolean(forceRecrawl)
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
  const rawPinList = Array.isArray(pinIds) ? pinIds : (pinIds === null || pinIds === undefined ? [] : [pinIds]);
  if (rawPinList.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !isValidPinId(String(id).trim()))) {
    throw createHttpError(400, 'Provide valid numeric pin_id values (10-30 digits).', { code: 'BAD_REQUEST' });
  }
  const cleanPinIds = Array.from(new Set(rawPinList.map((id) => String(id).trim())))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 50);
  if (cleanPinIds.length === 0) {
    return {
      ok: true,
      dispatched: false,
      mode: 'watchlist_pins',
      workflow: 'related-pins-crawler.yml',
      workspace_id: wid,
      seed_pin_ids: [],
      seed_count: 0
    };
  }

  const clampedPages = Math.max(1, Math.min(200, Math.round(Number(maxPages) || 20)));
  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat: true });
  if (!githubToken || !githubRepo) {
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

  const labelRows = typeof sql === 'function'
    ? await sql`
        SELECT pin_id, title
        FROM universal_master_pins
        WHERE pin_id = ANY(${cleanPinIds}::text[]);
      `
    : [];
  const titleByPin = new Map((labelRows || []).map((r) => [String(r.pin_id), String(r.title || '').trim()]));
  const seedPayloads = cleanPinIds.map((pid) => ({
    pin_id: pid,
    label: (titleByPin.get(pid) || `Watchlist Pin ${pid}`).slice(0, 250),
    is_competitor: false
  }));

  if (typeof sql === 'function') {
    await runInTx(sql, async (tx) => {
      await bulkCreateClusterSeedsService(tx, seedPayloads, {
        workspaceId: wid,
        folderId: null,
        sourceType: 'manual',
        status: 'queued'
      });
      await linkOwningWorkspaceCampaignSeedsTx(tx, {
        workspaceId: wid,
        pinIds: cleanPinIds,
        sourceType: 'manual',
        status: 'queued'
      });
    });
  }

  const ghRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'related-pins-crawler.yml',
    allowPat: true,
    timeoutMs: 10_000,
    inputs: {
      mode: 'watchlist_pins',
      seed_pin_id: cleanPinIds.join(','),
      pin_ids: '',
      max_pages: String(clampedPages),
      workspace_id: String(wid),
      folder_id: '',
      force_recrawl: forceRecrawl ? 'true' : 'false'
    }
  });

  if (!ghRes.ok) {
    return {
      ok: false,
      status: ghRes.missingToken ? 503 : (ghRes.status || 502),
      missingToken: Boolean(ghRes.missingToken),
      error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED',
      message: redactSecrets(ghRes.error || 'Failed to dispatch related-pins-crawler.yml workflow.')
    };
  }

  return {
    ok: true,
    dispatched: true,
    mode: 'watchlist_pins',
    workflow: 'related-pins-crawler.yml',
    repo: ghRes.githubRepo,
    workspace_id: wid,
    seed_pin_ids: cleanPinIds,
    seed_count: cleanPinIds.length,
    max_pages: clampedPages,
    force_recrawl: Boolean(forceRecrawl)
  };
}

/**
 * Scans active campaigns for stranded `campaign_pin_graph_seeds` rows left in `status = 'queued'`
 * past `staleMinutes` (with no active `cluster_seeds` lease) and dispatches `related-pins-crawler.yml`
 * (`mode: 'seed_deep'`) per workspace so orphaned queued rows self-heal without adding any workflow cron.
 */
export async function drainStrandedCampaignGraphSeeds(sql, {
  workspaceId = null,
  dryRun = false,
  staleMinutes = 15,
  limitPerWorkspace = 25,
  env = null
} = {}) {
  if (!sql || typeof sql !== 'function') {
    return { scanned_workspaces: 0, dispatched_count: 0, error_count: 0, dispatched: [], errors: [] };
  }
  const filterWid = parsePositiveWorkspaceId(workspaceId);
  const rawStale = Number(staleMinutes);
  const safeStaleMin = Number.isFinite(rawStale) ? Math.max(0, Math.min(10_080, Math.round(rawStale))) : 15;
  const safeLimit = Math.max(1, Math.min(50, Math.round(Number(limitPerWorkspace) || 25)));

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

  const dispatched = [];
  const errors = [];
  for (const [wid, bucket] of byWorkspace.entries()) {
    const cleanPinIds = bucket.pinIds.slice().sort((a, b) => a.localeCompare(b));
    if (cleanPinIds.length === 0) continue;
    if (dryRun) {
      dispatched.push({
        workspace_id: wid,
        dry_run: true,
        mode: 'seed_deep',
        seed_count: cleanPinIds.length,
        seed_pin_ids: cleanPinIds
      });
      continue;
    }
    const ghRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'related-pins-crawler.yml',
      allowPat: true,
      timeoutMs: 10_000,
      inputs: {
        mode: 'seed_deep',
        seed_pin_id: cleanPinIds.join(','),
        pin_ids: '',
        max_pages: String(bucket.maxPages),
        workspace_id: String(wid),
        folder_id: '',
        force_recrawl: 'false'
      }
    });
    if (ghRes.ok) {
      dispatched.push({
        workspace_id: wid,
        mode: 'seed_deep',
        seed_count: cleanPinIds.length,
        seed_pin_ids: cleanPinIds,
        workflow: 'related-pins-crawler.yml'
      });
    } else {
      errors.push({
        workspace_id: wid,
        status: ghRes.missingToken ? 503 : (ghRes.status || 502),
        error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED',
        message: redactSecrets(ghRes.error || 'Failed to dispatch stranded campaign_pin_graph_seeds workflow.')
      });
    }
  }

  return {
    scanned_workspaces: byWorkspace.size,
    dispatched_count: dispatched.length,
    error_count: errors.length,
    dispatched,
    errors
  };
}
