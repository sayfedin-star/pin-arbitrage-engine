/**
 * src/routes/keywords-crud-routes.mjs
 *
 * Native Fastify Route Plugin for Keywords CRUD, Sync, Settings, Status & Pin Deletion:
 * - GET / POST / DELETE /api/keywords
 * - POST /api/keywords/sync, /settings, /status
 * - DELETE /api/keywords/:keywordId/pins/:pinId
 */

import {
  assertKeywordInWorkspace,
  listKeywords,
  addKeyword,
  resolveKeywordBySlug,
  crawlKeywordSERP,
  updateKeywordSettings,
  ignoreAndRemoveSerpPin
} from '../modules/keywords/service.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  resolveActivePinterestCookie
} from '../modules/workspaces/context.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../http/github-workflow.mjs';
import {
  jsonResponse,
  clampLimit,
  isValidPinId,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  safeWaitUntil,
  tripPinterestCircuitBreaker,
  redactSecrets
} from '../http/security-and-response.mjs';

async function invalidateKeywordMutationCaches(workspaceId, extraKeys = []) {
  await Promise.all([
    'keywords', 'folders', 'domains:leaderboard', 'domains:dossier', 'creators',
    `ws:${workspaceId}:search:autocomplete`, ...extraKeys
  ].map((k) => Promise.resolve(invalidateEdgeCache(k)).catch(() => {})));
  invalidateFolderCache(null, workspaceId);
  invalidateGlobalPulseCache(workspaceId).catch(() => {});
}

function handleKeywordScopedErr(err) {
  if (err?.status === 404 || err?.status === 400 || err?.status === 409) {
    return jsonResponse({
      success: false,
      error: err.code || (err.status === 409 ? 'KEYWORD_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
      message: err.message
    }, err.status);
  }
  throw err;
}

export async function keywordsCrudRoutesPlugin(app) {
  // 1. GET /api/keywords
  app.get('/api/keywords', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const search = searchParams.get('search') || '';
    const limit = clampLimit(searchParams.get('limit'), 1000, 1000);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const forceRefresh = searchParams.get('refresh') === 'true';
    const rawFolderId = searchParams.get('folder_id') ?? searchParams.get('folder');

    let folderId = null;
    if (rawFolderId !== null && String(rawFolderId).trim() !== '') {
      const trimmedFolder = String(rawFolderId).trim();
      const parsedFolder = Number(trimmedFolder);
      if (!/^\d+$/.test(trimmedFolder) || !Number.isSafeInteger(parsedFolder) || parsedFolder <= 0) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
      }
      folderId = parsedFolder;
      try {
        await assertFolderInWorkspace(sql, folderId, workspaceId);
      } catch (err) {
        if (err?.status === 404 || err?.statusCode === 404) {
          return jsonResponse({ success: false, error: 'NOT_FOUND', message: err.message || 'Folder not found in current workspace' }, 404);
        }
        throw err;
      }
    }

    const cacheKey = buildCanonicalCacheKey('keywords:hub', { workspace_id: workspaceId, search, limit, offset, folder_id: folderId });
    if (forceRefresh) {
      await invalidateEdgeCache('keywords');
      await invalidateEdgeCache(cacheKey);
    }

    try {
      const keywords = await getCachedOrFetch(
        cacheKey,
        () => listKeywords(sql, { search, limit, offset, folderId, workspaceId }),
        21600000,
        3600000,
        { forceRefresh }
      );
      return jsonResponse({ success: true, keywords: Array.isArray(keywords) ? keywords : [], source: 'unified_postgres' }, 200, 8);
    } catch (err) {
      console.error('[Keywords Error]', err.message);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Keywords hub temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  // 2. POST /api/keywords
  app.post('/api/keywords', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const row = await addKeyword(sql, body, { workspaceId });
    await invalidateKeywordMutationCaches(workspaceId);
    return jsonResponse({ success: true, keyword: row });
  });

  // 3. POST /api/keywords/sync
  app.post('/api/keywords/sync', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'cookie')) {
      return jsonResponse({
        success: false, error: 'CLIENT_COOKIE_FORBIDDEN',
        message: 'Raw cookies cannot be passed in request payloads. Configure cookies in Workspace Settings.'
      }, 400);
    }
    let keywordId = Number(body.keyword_id || body.id);
    const slug = body.slug || body.keyword;
    let resolvedKw = null;
    try {
      if (!keywordId && slug) {
        resolvedKw = await resolveKeywordBySlug(sql, slug, true, { workspaceId, folderId: body.folder_id || null });
        if (resolvedKw) keywordId = Number(resolvedKw.id);
      }
      if (!keywordId) return jsonResponse({ error: 'keyword_id or slug is required' }, 400);
      await assertKeywordInWorkspace(sql, keywordId, workspaceId);
    } catch (err) {
      return handleKeywordScopedErr(err);
    }

    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const activeCookie = await resolveActivePinterestCookie(sql, { workspaceId: numericWid, env }).catch(() => ({ rawCookie: '' }));
    const hasExplicitPages = body.crawl_pages !== undefined || body.max_pages !== undefined;
    const crawlPages = hasExplicitPages ? Math.max(1, Math.min(40, Number(body.crawl_pages || body.max_pages) || 2)) : undefined;
    const maxPins = body.max_pins ?? body.max_serp_pins;

    const res = await crawlKeywordSERP(sql, keywordId, {
      cookie: activeCookie?.rawCookie || null,
      workspaceId: numericWid,
      disableGlobalCookieFallback: numericWid !== DEFAULT_WORKSPACE_ID,
      force: Boolean(body.force),
      ...(crawlPages !== undefined ? { crawl_pages: crawlPages } : {}),
      ...(maxPins !== undefined && maxPins !== null && maxPins !== '' ? { max_pins: maxPins } : {}),
      skip_top_enrich: true,
      env
    });

    if (res?.success) await invalidateKeywordMutationCaches(workspaceId);

    const { token } = resolveGitHubAuth(env);
    if (body.dispatch_workflow === true && token && res?.success) {
      const targetKw = res.keyword || body.target_keyword || body.keyword || resolvedKw?.keyword || '';
      const rawDispatchMax = body.max_serp_pins || body.max_pins || resolvedKw?.target_pin_count || '';
      safeWaitUntil(ctx, () => dispatchGitHubWorkflow(env, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        timeoutMs: 10000,
        inputs: {
          target_keyword: targetKw,
          crawl_scope: String(body.crawl_scope || 'all_pins'),
          max_pins: rawDispatchMax ? String(rawDispatchMax) : '',
          enable_serp_harvest: body.enable_serp_harvest !== undefined ? String(body.enable_serp_harvest) : 'false'
        }
      }), 'github_workflow_dispatch');
    }

    if (res?.status === 429 || res?.status === 403 || (typeof res?.error === 'string' && (res.error.includes('429') || res.error.includes('403')))) {
      safeWaitUntil(ctx, () => tripPinterestCircuitBreaker(env, `HTTP ${res?.status || 429} Rate Limit/Block in /api/keywords/sync`, 900), 'tripPinterestCircuitBreaker');
    }

    const syncSucceeded = Boolean(res?.success);
    return jsonResponse({
      success: syncSucceeded,
      status: syncSucceeded ? 'success' : 'failed',
      keyword_id: keywordId,
      result: {
        ...res,
        success: syncSucceeded,
        status: syncSucceeded ? 'completed' : 'failed',
        crawled_pins: Number(res?.crawled_pins ?? res?.pins_collected ?? 0),
        message: res?.message || (syncSucceeded ? 'Synchronized successfully' : (res?.error || 'SERP synchronization failed'))
      }
    });
  });

  // 4. POST /api/keywords/settings
  app.post('/api/keywords/settings', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const keywordId = Number(body.keyword_id);
    if (!keywordId) return jsonResponse({ error: 'keyword_id is required' }, 400);
    let updated;
    try {
      updated = await updateKeywordSettings(sql, keywordId, body, { workspaceId });
    } catch (err) {
      return handleKeywordScopedErr(err);
    }
    await Promise.all(['keywords', 'keywords:hub', 'keywords:pins', 'keywords:serp-compare', 'folders'].map((k) => Promise.resolve(invalidateEdgeCache(k)).catch(() => {})));
    invalidateFolderCache(null, workspaceId);
    return jsonResponse({ success: true, keyword: updated });
  });

  // 5. POST /api/keywords/status
  app.post('/api/keywords/status', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const id = Number(body.id || body.keyword_id);
    const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Boolean) : [];
    const isActive = body.is_active !== undefined ? Boolean(body.is_active) : undefined;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;

    if (ids.length > 0) {
      const updatedRows = isActive !== undefined
        ? await sql`
            UPDATE tracked_keywords tk SET is_active = ${isActive}, updated_at = NOW()
            WHERE tk.id = ANY(${ids})
              AND EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid})
              AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id WHERE kfi2.keyword_id = tk.id AND kf2.workspace_id <> ${numericWid})
            RETURNING tk.id;
          `
        : await sql`
            UPDATE tracked_keywords tk SET is_active = NOT COALESCE(tk.is_active, TRUE), updated_at = NOW()
            WHERE tk.id = ANY(${ids})
              AND EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid})
              AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id WHERE kfi2.keyword_id = tk.id AND kf2.workspace_id <> ${numericWid})
            RETURNING tk.id;
          `;
      await Promise.all(['keywords', 'folders', `ws:${numericWid}:search:autocomplete`].map((k) => Promise.resolve(invalidateEdgeCache(k)).catch(() => {})));
      invalidateFolderCache(null, numericWid);
      invalidateGlobalPulseCache(numericWid).catch(() => {});
      return jsonResponse({ success: true, updated_ids: (updatedRows || []).map((r) => Number(r.id)), is_active: isActive });
    }

    if (!id) return jsonResponse({ error: 'id, keyword_id, or ids array is required' }, 400);
    let kwOwnership;
    try {
      kwOwnership = await assertKeywordInWorkspace(sql, id, numericWid);
    } catch (err) {
      return handleKeywordScopedErr(err);
    }
    if (Number(kwOwnership?.otherWorkspaceCount || 0) > 0) {
      return jsonResponse({ success: false, error: 'KEYWORD_SHARED', message: 'Keyword is shared across multiple workspaces and cannot be toggled globally.' }, 409);
    }

    const [row] = isActive !== undefined
      ? await sql`
          UPDATE tracked_keywords tk SET is_active = ${isActive}, updated_at = NOW()
          WHERE tk.id = ${id}
            AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id WHERE kfi2.keyword_id = tk.id AND kf2.workspace_id <> ${numericWid})
          RETURNING tk.*;
        `
      : await sql`
          UPDATE tracked_keywords tk SET is_active = NOT COALESCE(tk.is_active, TRUE), updated_at = NOW()
          WHERE tk.id = ${id}
            AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id WHERE kfi2.keyword_id = tk.id AND kf2.workspace_id <> ${numericWid})
          RETURNING tk.*;
        `;
    if (!row) {
      return jsonResponse({ success: false, error: 'KEYWORD_SHARED', message: 'Keyword is shared across multiple workspaces and cannot be toggled globally.' }, 409);
    }
    await invalidateKeywordMutationCaches(numericWid);
    return jsonResponse({ success: true, keyword: row });
  });

  // 6. DELETE /api/keywords
  app.delete('/api/keywords', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    let id = searchParams.get('id');
    let keyword = searchParams.get('keyword');
    let body = {};
    try {
      body = await request.json();
      id = id || body.id || body.keyword_id;
      keyword = keyword || body.keyword;
    } catch (_) {}

    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const ids = Array.isArray(body?.ids) ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    let targetIds = [];
    if (ids.length > 0) {
      targetIds = [...new Set(ids)];
    } else if (id && Number.isInteger(Number(id)) && Number(id) > 0) {
      targetIds = [Number(id)];
    } else if (keyword) {
      const cleanKeyword = keyword.toLowerCase().trim();
      const rows = await sql`
        SELECT tk.id FROM tracked_keywords tk
        WHERE LOWER(tk.keyword) = ${cleanKeyword}
          AND EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid});
      `;
      targetIds = [...new Set(rows.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0))];
    }

    if (targetIds.length === 0) {
      return jsonResponse({ error: 'id, keyword, or ids array is required to delete tracked keyword' }, 400);
    }

    const ownedRows = await sql`
      SELECT DISTINCT kfi.keyword_id AS id
      FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kfi.keyword_id = ANY(${targetIds}) AND kf.workspace_id = ${numericWid};
    `;
    const ownedIds = [...new Set((ownedRows || []).map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0))];
    if (ownedIds.length === 0) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Keyword not found in current workspace' }, 404);
    }

    const runInTx = async (fn) => (typeof sql?.begin === 'function' ? sql.begin(fn) : fn(sql));
    let purgedIds = [];
    try {
      await runInTx(async (tx) => {
        await tx`
          DELETE FROM keyword_folder_items kfi USING keyword_folders kf
          WHERE kfi.folder_id = kf.id AND kf.workspace_id = ${numericWid} AND kfi.keyword_id = ANY(${ownedIds});
        `;
        const remainingRows = await tx`SELECT DISTINCT keyword_id FROM keyword_folder_items WHERE keyword_id = ANY(${ownedIds});`;
        const sharedSet = new Set((remainingRows || []).map((r) => Number(r.keyword_id)));
        purgedIds = ownedIds.filter((kid) => !sharedSet.has(kid));
        if (purgedIds.length > 0) {
          await tx`DELETE FROM keyword_serp_positions WHERE keyword_id = ANY(${purgedIds});`;
          await tx`DELETE FROM keyword_ignored_pins WHERE keyword_id = ANY(${purgedIds});`;
          await tx`DELETE FROM keyword_guided_capsules WHERE keyword_id = ANY(${purgedIds});`;
          await tx`DELETE FROM tracked_keywords WHERE id = ANY(${purgedIds});`;
        }
      });
    } catch (err) {
      console.error('[KeywordsRoute.DELETE] atomic keyword delete failed:', err?.message || err);
      return jsonResponse({ success: false, error: 'KEYWORD_DELETE_FAILED', message: redactSecrets(err?.message || String(err)) }, 500);
    }

    await invalidateKeywordMutationCaches(numericWid, ['keywords:pin-dossier']);
    return jsonResponse({ success: true, deleted_ids: ownedIds, purged_ids: purgedIds, unlinked_only: purgedIds.length === 0 });
  });

  // 7. DELETE /api/keywords/:keywordId/pins/:pinId
  app.delete('/api/keywords/:keywordId/pins/:pinId', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const keywordId = Number(request.params?.keywordId);
    const pinId = String(request.params?.pinId || '');
    if (!keywordId || isNaN(keywordId)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric keywordId is required' }, 400);
    }
    if (!pinId || !isValidPinId(pinId)) {
      return jsonResponse({ success: false, error: 'INVALID_PIN_ID', message: 'Valid pinId is required (numeric Snowflake, 10-30 digits)' }, 400);
    }

    let deletedCount = 0;
    try {
      const res = await ignoreAndRemoveSerpPin(sql, { keywordId, pinId, reason: 'manual_user_deletion', workspaceId });
      deletedCount = Number(res?.deletedCount || 0);
    } catch (err) {
      if (err?.status === 409 || err?.code === 'SERP_TOMBSTONE_SHARED') {
        return jsonResponse({ success: false, error: err?.code || 'SERP_TOMBSTONE_SHARED', message: err.message }, 409);
      }
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }

    await invalidateKeywordMutationCaches(workspaceId, [
      `pin:dossier?pin_id=${pinId}`,
      buildCanonicalCacheKey('pin:dossier', { pin_id: pinId, workspace_id: workspaceId }),
      'keywords:pin-dossier'
    ]);
    return jsonResponse({
      success: true, deleted: deletedCount > 0, keyword_id: keywordId, pin_id: pinId,
      message: `Pin ${pinId} manually removed and tombstoned for keyword #${keywordId}.`
    }, 200);
  });
}
