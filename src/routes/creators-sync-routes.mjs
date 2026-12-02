/**
 * src/routes/creators-sync-routes.mjs
 *
 * Native Fastify Route Plugin for Creator Live Sync, Harvest & Workflow Dispatch:
 * - POST /api/creators/quick-pulse, /deep-harvest, /sync, /sync-boards, /sync-pins
 * - POST /api/creators/fast-refresh, /audit-sweep, /dispatch-crawl
 * - POST /api/creators/related-pins/harvest-live, /related-pins/dispatch-workflow
 */

import { syncCompetitorProfile, assertCompetitorInWorkspace } from '../modules/creators/competitors-crud.mjs';
import { syncCompetitorPins, fastRefreshCompetitorArchivedPins } from '../modules/creators/creator-ingest.mjs';
import { syncCompetitorBoards } from '../modules/creators/boards-service.mjs';
import {
  harvestSinglePinRelatedLive,
  auditSweepCompetitor,
  quickPulseCreator,
  deepHarvestCreator
} from '../modules/creators/creator-analytics.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../http/github-workflow.mjs';
import { DEFAULT_WORKSPACE_ID, resolveActivePinterestCookie, assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import {
  jsonResponse,
  invalidateEdgeCache,
  safeWaitUntil,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';

const CLIENT_COOKIE_FORBIDDEN_PAYLOAD = {
  ok: false,
  error: 'CLIENT_COOKIE_FORBIDDEN',
  message: 'Client-supplied cookies are rejected; workspace cookies are resolved server-side.'
};

function hasForbiddenClientCookie(body) {
  return Boolean(body && body.cookie !== undefined && String(body.cookie).trim() !== '');
}

async function resolveWorkspaceCookieForCreators(sql, workspaceId, env) {
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  const resolved = await resolveActivePinterestCookie(sql, { workspaceId: numericWid, env })
    .catch(() => ({ rawCookie: '' }));
  return resolved?.rawCookie || '';
}

async function invalidateCreatorsCache(workspaceId) {
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  invalidateFolderCache(null, numericWid);
  await Promise.all([
    'creators', 'folders', 'pinarchive', 'topics', 'settings',
    'domains:leaderboard', 'domains:dossier', `ws:${numericWid}:search:autocomplete`
  ].map((k) => Promise.resolve(invalidateEdgeCache(k)).catch(() => {})));
  await Promise.resolve(invalidateGlobalPulseCache(numericWid)).catch(() => {});
}

async function checkCreatorOwnership(sql, targetId, numericWid) {
  try {
    await assertCompetitorInWorkspace(sql, targetId, numericWid);
    return { ok: true };
  } catch (err) {
    if (err?.status === 404 || err?.status === 400) {
      return {
        ok: false,
        status: err.status,
        payload: { success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }
      };
    }
    throw err;
  }
}

function isFolderPausedForCreators(meta = {}) {
  return Boolean(
    meta.pause_competitors || meta.pause_crawlers || meta.is_crawler_paused ||
    meta.crawler_paused || meta.block_fleet || meta.block_gha_fleet ||
    ['paused', 'archived'].includes(String(meta.status || '').toLowerCase())
  );
}

export async function creatorsSyncRoutesPlugin(app) {
  // 1. POST /api/creators/quick-pulse
  app.post('/api/creators/quick-pulse', async (request) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const targetId = body.id || body.username || searchParams.get('id') || searchParams.get('username');
    if (!targetId) return jsonResponse({ error: 'Creator ID or username is required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, targetId, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
    try {
      const result = await quickPulseCreator(sql, targetId, cookie, { disableGlobalCookieFallback: true, workspaceId: numericWid });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      if (err.message && (err.message.includes('429') || err.message.includes('403'))) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, `Rate limit in quick-pulse: ${err.message}`, 900), 'tripPinterestCircuitBreaker');
      }
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 2. POST /api/creators/deep-harvest
  app.post('/api/creators/deep-harvest', async (request) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const targetId = body.id || body.username || searchParams.get('id') || searchParams.get('username');
    if (!targetId) return jsonResponse({ error: 'Creator ID or username is required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, targetId, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
    try {
      const result = await deepHarvestCreator(sql, targetId, {
        cookie,
        disableGlobalCookieFallback: true,
        workspaceId: numericWid,
        env,
        maxBoards: Math.max(1, Math.min(Number(body.max_boards || 12), 25)),
        maxPagesPerBoard: Math.max(1, Math.min(Number(body.max_pages_per_board || 10), 25)),
        maxPages: Math.max(1, Math.min(Number(body.max_pages || 30), 60)),
        maxDurationMs: Math.max(5_000, Math.min(Number(body.max_duration_ms || 45_000), 90_000))
      });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      if (err.message && (err.message.includes('429') || err.message.includes('403'))) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, `Rate limit in deep-harvest: ${err.message}`, 900), 'tripPinterestCircuitBreaker');
      }
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 3. POST /api/creators/sync
  app.post('/api/creators/sync', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const username = body.username;
    if (!username) return jsonResponse({ error: 'username is required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, username, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
    try {
      const updated = await syncCompetitorProfile(sql, username, cookie, { disableGlobalCookieFallback: true, workspaceId: numericWid });
      await invalidateCreatorsCache(numericWid);
      if (updated?.pruned) {
        return jsonResponse({
          success: true, pruned: true, deleted: true, profile: updated,
          message: `Creator @${updated.username} had ${updated.monthly_reach} audience and ${updated.profile_views} impressions and was permanently removed.`
        });
      }
      return jsonResponse({ success: true, profile: updated });
    } catch (err) {
      if (err.message && (err.message.includes('429') || err.message.includes('rate limit'))) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, 'HTTP 429 Rate Limit in /api/creators/sync', 900), 'tripPinterestCircuitBreaker');
        return jsonResponse({ error: 'PINTEREST_RATE_LIMITED', message: err.message }, 429);
      }
      if (err.message && (err.message.includes('403') || err.message.includes('access denied'))) {
        safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, 'HTTP 403 Forbidden in /api/creators/sync', 900), 'tripPinterestCircuitBreaker');
        return jsonResponse({ error: 'PINTEREST_ACCESS_DENIED', message: err.message }, 403);
      }
      throw err;
    }
  });

  // 4. POST /api/creators/sync-boards
  app.post('/api/creators/sync-boards', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    try {
      const body = await request.json().catch(() => ({}));
      if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
      const { competitor_id, username } = body;
      if (!competitor_id && !username) return jsonResponse({ error: 'competitor_id or username is required' }, 400);
      const cookie = await resolveWorkspaceCookieForCreators(sql, workspaceId, env);
      const result = await syncCompetitorBoards(sql, competitor_id, username, cookie);
      if (!result.ok) return jsonResponse({ success: false, ...result }, 400);
      await invalidateCreatorsCache(workspaceId);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 5. POST /api/creators/sync-pins
  app.post('/api/creators/sync-pins', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    try {
      const body = await request.json().catch(() => ({}));
      if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
      const { competitor_id, username, mode, max_pages } = body;
      if (!username && !competitor_id) return jsonResponse({ error: 'username or competitor_id is required' }, 400);
      const cookie = await resolveWorkspaceCookieForCreators(sql, workspaceId, env);
      const result = await syncCompetitorPins(sql, competitor_id, username, { mode, maxPages: max_pages, cookie, workspaceId });
      if (!result.ok) return jsonResponse({ success: false, ...result }, 400);
      await invalidateCreatorsCache(workspaceId);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 6. POST /api/creators/fast-refresh
  app.post('/api/creators/fast-refresh', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const { competitor_id, username, competitor_ids } = body;
    const fastRefreshOpts = {
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
      ...(body.requireDeepFields !== undefined ? { requireDeepFields: Boolean(body.requireDeepFields) } : {}),
      env
    };
    try {
      if (Array.isArray(competitor_ids) && competitor_ids.length > 0) {
        const results = [];
        let totalRefreshed = 0;
        for (const cId of competitor_ids) {
          try {
            const r = await fastRefreshCompetitorArchivedPins(sql, cId, fastRefreshOpts);
            totalRefreshed += (r.refreshed_count || 0);
            results.push({ id: cId, ...r });
          } catch (itemErr) {
            results.push({ id: cId, ok: false, error: itemErr.message });
          }
        }
        if (results.some((r) => r.ok)) await invalidateCreatorsCache(workspaceId);
        return jsonResponse({ success: true, creators_refreshed: results.filter((r) => r.ok).length, total_refreshed: totalRefreshed, results });
      }
      if (!username && !competitor_id) return jsonResponse({ error: 'username or competitor_id is required' }, 400);
      const result = await fastRefreshCompetitorArchivedPins(sql, competitor_id || username, fastRefreshOpts);
      if (!result.ok) return jsonResponse({ success: false, ...result }, 400);
      await invalidateCreatorsCache(workspaceId);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 7. POST /api/creators/audit-sweep
  app.post('/api/creators/audit-sweep', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const { competitor_id, username, competitor_ids } = body;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const cookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
    const sweepOpts = { cookie, disableGlobalCookieFallback: true, workspaceId: numericWid };
    try {
      if (Array.isArray(competitor_ids) && competitor_ids.length > 0) {
        const results = [];
        let totalPinsAudited = 0;
        let totalBoardsSynced = 0;
        for (const cId of competitor_ids) {
          try {
            await assertCompetitorInWorkspace(sql, cId, numericWid);
            const r = await auditSweepCompetitor(sql, cId, sweepOpts);
            totalPinsAudited += (r.total_pins_inventory || 0);
            totalBoardsSynced += (r.boards_synced || 0);
            results.push({ id: cId, ...r });
          } catch (itemErr) {
            results.push({ id: cId, ok: false, status: itemErr?.status || 500, error: itemErr.message });
          }
        }
        if (results.length > 0 && results.every((r) => !r.ok && (r.status === 404 || r.status === 400))) {
          const allBadReq = results.every((r) => r.status === 400);
          return jsonResponse({ success: false, error: allBadReq ? 'BAD_REQUEST' : 'NOT_FOUND', creators_audited: 0, results }, allBadReq ? 400 : 404);
        }
        if (results.some((r) => r.ok)) await invalidateCreatorsCache(numericWid);
        return jsonResponse({
          success: true,
          creators_audited: results.filter((r) => r.ok).length,
          total_pins_audited: totalPinsAudited,
          total_boards_synced: totalBoardsSynced,
          results
        });
      }
      if (!username && !competitor_id) return jsonResponse({ error: 'username or competitor_id is required' }, 400);
      const own = await checkCreatorOwnership(sql, competitor_id || username, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      const result = await auditSweepCompetitor(sql, competitor_id || username, sweepOpts);
      if (!result.ok) return jsonResponse({ success: false, ...result }, 400);
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 8. POST /api/creators/dispatch-crawl
  app.post('/api/creators/dispatch-crawl', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const scopedFolderId = body.folder_id ?? searchParams?.get?.('folder_id') ?? null;
    if (scopedFolderId !== null && scopedFolderId !== undefined && String(scopedFolderId).trim() !== '') {
      const folderRow = await assertFolderInWorkspace(sql, scopedFolderId, workspaceId);
      const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
      if (folderMeta.pause_competitors || folderMeta.block_fleet || folderMeta.block_gha_fleet || ['paused', 'archived'].includes(String(folderMeta.status || '').toLowerCase())) {
        return jsonResponse({ success: false, error: 'FOLDER_COMPETITORS_PAUSED', message: 'Competitor crawling is paused or fleet ingestion is blocked for this campaign.' }, 409);
      }
    }
    const rawUsernames = Array.isArray(body.usernames) ? body.usernames : [body.username || body.target_account || ''];
    const usernames = rawUsernames.map((u) => String(u || '').replace(/^@+/, '').trim()).filter(Boolean);
    if (!usernames.length) return jsonResponse({ error: 'username or target_account is required' }, 400);
    const { token: ghToken } = resolveGitHubAuth(env);
    if (!ghToken) {
      return jsonResponse({ success: false, error: 'GITHUB_TOKEN secret is not configured in server environment. Please configure GITHUB_TOKEN to enable automatic GitHub Actions dispatching.' }, 400);
    }

    const dispatchMode = body.crawl_mode || 'discovery';
    const defaultMaxPages = dispatchMode === 'refresh' ? 10 : dispatchMode === 'discovery' ? 3 : 500;
    const rawMaxPages = Number(body.max_pages);
    const maxPages = String(Number.isFinite(rawMaxPages) && rawMaxPages > 0 ? Math.min(Math.floor(rawMaxPages), 500) : defaultMaxPages);
    const personalOnly = String(body.personal_boards_only !== false);

    const results = [];
    for (const targetUser of usernames) {
      const dRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'crawler-pipeline.yml',
        inputs: {
          target_account: targetUser,
          folder_id: scopedFolderId !== null && scopedFolderId !== undefined ? String(scopedFolderId).trim() : '',
          target_boards: String(body.target_boards || body.boards || '').trim(),
          crawl_mode: dispatchMode,
          max_pages: maxPages,
          personal_boards_only: personalOnly
        }
      });
      results.push(dRes.ok ? { username: targetUser, ok: true } : { username: targetUser, ok: false, error: dRes.error });
    }
    const successCount = results.filter((r) => r.ok).length;
    const modeLabel = dispatchMode === 'refresh'
      ? 'Winning Pins Refresh'
      : dispatchMode === 'discovery' ? `Recent Pins Discovery (${maxPages} pages)` : `Full Catalog & Boards (${maxPages} pages)`;
    return jsonResponse({
      success: successCount > 0, dispatched_count: successCount, total: usernames.length,
      crawl_mode: dispatchMode, max_pages: maxPages,
      message: `${modeLabel} dispatched successfully on GitHub Actions for ${successCount} creator(s)!`,
      results
    }, successCount > 0 ? 200 : 500);
  });

  // 9. POST /api/creators/related-pins/harvest-live
  app.post('/api/creators/related-pins/harvest-live', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const id = body.competitor_id || body.id;
    const pinId = body.pin_id;
    if (!id || !pinId) return jsonResponse({ error: 'competitor_id and pin_id are required' }, 400);
    const cookie = await resolveWorkspaceCookieForCreators(sql, workspaceId, env);
    try {
      const result = await harvestSinglePinRelatedLive(sql, id, pinId, { env, rawCookie: cookie, workspaceId });
      await invalidateCreatorsCache(workspaceId);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 10. POST /api/creators/related-pins/dispatch-workflow
  app.post('/api/creators/related-pins/dispatch-workflow', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const scopedFolderId = body.folder_id ?? searchParams?.get?.('folder_id') ?? null;
    if (scopedFolderId !== null && scopedFolderId !== undefined && String(scopedFolderId).trim() !== '') {
      const folderRow = await assertFolderInWorkspace(sql, scopedFolderId, workspaceId);
      if (isFolderPausedForCreators(normalizeFolderMetadata(folderRow?.metadata))) {
        return jsonResponse({ success: false, error: 'FOLDER_COMPETITORS_PAUSED', message: 'Competitor crawling is paused or fleet ingestion is blocked for this campaign.' }, 409);
      }
    }
    const username = (body.username || body.target_account || '').replace(/^@+/, '').trim();
    if (!username) return jsonResponse({ error: 'username is required' }, 400);
    if (scopedFolderId === null || scopedFolderId === undefined || String(scopedFolderId).trim() === '') {
      const cleanLower = username.toLowerCase();
      const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
      const [wwRow] = await sql`
        SELECT 1 FROM workspace_watchlist
        WHERE workspace_id = ${numericWid} AND entity_type = 'creator'
          AND LOWER(LTRIM(BTRIM(entity_key), '@')) = ${cleanLower}
        LIMIT 1;
      `;
      if (!wwRow) {
        const linkedFolders = await sql`
          SELECT kf.metadata FROM folder_competitor_items fci
          JOIN competitor_profiles cp ON cp.id = fci.competitor_id
          JOIN keyword_folders kf ON kf.id = fci.folder_id
          WHERE kf.workspace_id = ${numericWid} AND LOWER(LTRIM(BTRIM(cp.username), '@')) = ${cleanLower};
        `;
        if (Array.isArray(linkedFolders) && linkedFolders.length > 0 && linkedFolders.every((row) => isFolderPausedForCreators(normalizeFolderMetadata(row?.metadata)))) {
          return jsonResponse({
            success: false, error: 'FOLDER_COMPETITORS_PAUSED',
            message: 'Competitor crawling is paused or fleet ingestion is blocked across all campaigns linked to this creator.'
          }, 409);
        }
      }
    }
    const rawQuickPages = Number(body.max_pages ?? body.max_pages_per_seed);
    const maxPages = String(Number.isFinite(rawQuickPages) && rawQuickPages > 0 ? Math.min(Math.floor(rawQuickPages), 20) : 2);
    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'related-pins-crawler.yml',
      inputs: {
        mode: 'account_quick',
        target_account: username,
        pin_ids: String(body.pin_ids || body.pins || '').trim(),
        max_pages: maxPages
      }
    });
    if (dRes.ok) {
      return jsonResponse({
        success: true, workflow: 'related-pins-crawler.yml', mode: 'account_quick',
        target_account: username, max_pages: maxPages,
        message: `Related Pins Crawler (account_quick) dispatched successfully on GitHub Actions for @${username}!`
      });
    }
    return jsonResponse({ success: false, error: dRes.error }, dRes.status);
  });
}
