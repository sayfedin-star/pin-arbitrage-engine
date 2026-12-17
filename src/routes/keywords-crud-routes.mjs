/**
 * src/routes/keywords-crud-routes.mjs
 *
 * Native Fastify Route Plugin for Keywords CRUD, Intake, Sync, Settings, Status,
 * Pin Deletion & Related-Pin Crawl Dispatch.
 */

import { runInTx } from '../db/client.mjs';
import { listKeywords } from '../modules/keywords/serp-dossier-service.mjs';
import {
  assertKeywordInWorkspace,
  ignoreAndRemoveSerpPin
} from '../modules/keywords/displaced-and-tombstones.mjs';
import { updateKeywordSettings } from '../modules/keywords/settings.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { sanitizeKeywordRowWire } from '../modules/keywords/keyword-registration.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import {
  parseStrictPositiveInt,
  parseStrictPositiveIntList,
  reapOrphanedKeywordsAfterUnlink
} from '../modules/workspaces/entity-lifecycle.mjs';
import { launchManualRelatedSeedDeep } from '../modules/related-pins/seed-deep-dispatch.mjs';
import {
  jsonResponse,
  sendPinterestCircuitBreakerResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache,
  pickPartialDispatchFields,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  parsePaginationParams,
  parseStrictPinIdList,
  rejectForbiddenClientCookie,
  resolveEffectiveWorkspaceId,
  resolveOptionalScopedId,
  sendDbUnavailableDegraded,
  validatePinIdParam
} from './route-helpers.mjs';
import { registerKeywordSyncRoute } from './keywords-sync-route.mjs';

async function invalidateKeywordMutationCaches(workspaceId, extraKeys = []) {
  await invalidateWorkspaceEdgeCache(
    workspaceId,
    'keywords', 'folders', 'domains:leaderboard', 'domains:dossier', 'creators', 'search:autocomplete',
    ...extraKeys
  );
  invalidateFolderCache(null, workspaceId);
  invalidateGlobalPulseCache(workspaceId).catch(() => {});
}

function handleKeywordScopedErr(err, reply = null) {
  const status = err?.status ?? err?.statusCode;
  if (status === 429 && err?.code === 'PINTEREST_RATE_LIMITED') {
    return sendPinterestCircuitBreakerResponse({ remaining_seconds: err.retryAfter, reason: err.reason }, reply);
  }
  if (status === 502 || status === 503) {
    const partial = pickPartialDispatchFields(err);
    return jsonResponse({
      success: false,
      error: err.code || (status === 503 ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_DISPATCH_FAILED'),
      message: redactSecrets(err.message),
      ...(partial || {})
    }, status);
  }
  if (status === 404 || status === 400 || status === 409) {
    return jsonResponse({
      success: false,
      error: err.code || (status === 409 ? 'KEYWORD_SHARED' : (status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
      ...(err?.code ? { code: err.code } : {}),
      message: redactSecrets(err.message)
    }, status);
  }
  throw err;
}

async function upsertWorkspaceKeywordStatusBatch(tx, numericWid, ids, isActive) {
  const wkRows = isActive !== undefined
    ? await tx`
        INSERT INTO workspace_keywords (workspace_id, keyword_id, is_active, created_at, updated_at)
        SELECT ${numericWid}, kid, ${isActive}, NOW(), NOW()
        FROM UNNEST(${ids}::int[]) AS kid
        ORDER BY kid ASC
        ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
          is_active = EXCLUDED.is_active,
          updated_at = NOW()
        RETURNING keyword_id AS id, is_active;
      `
    : await tx`
        WITH target_states AS (
          SELECT
            kid,
            NOT COALESCE(
              (SELECT BOOL_OR(kfi_c.is_active) FROM keyword_folder_items kfi_c WHERE kfi_c.workspace_id = ${numericWid} AND kfi_c.keyword_id = kid),
              (SELECT wk_c.is_active FROM workspace_keywords wk_c WHERE wk_c.workspace_id = ${numericWid} AND wk_c.keyword_id = kid),
              TRUE
            ) AS next_active
          FROM UNNEST(${ids}::int[]) AS kid
        )
        INSERT INTO workspace_keywords (workspace_id, keyword_id, is_active, created_at, updated_at)
        SELECT ${numericWid}, ts.kid, ts.next_active, NOW(), NOW()
        FROM target_states ts
        ORDER BY ts.kid ASC
        ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
          is_active = EXCLUDED.is_active,
          updated_at = NOW()
        RETURNING keyword_id AS id, is_active;
      `;
  await tx`
    UPDATE keyword_folder_items kfi
    SET is_active = wk.is_active
    FROM workspace_keywords wk
    WHERE kfi.workspace_id = ${numericWid}
      AND wk.workspace_id = ${numericWid}
      AND kfi.keyword_id = wk.keyword_id
      AND kfi.keyword_id = ANY(${ids}::int[]);
  `;
  return wkRows;
}

export async function keywordsCrudRoutesPlugin(app) {
  // 1. GET /api/keywords
  app.get('/api/keywords', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const search = searchParams.get('search') || '';
    const { limit, offset } = parsePaginationParams(searchParams, { defaultLimit: 1000, maxLimit: 1000 });
    const forceRefresh = searchParams.get('refresh') === 'true';
    const fRes = await resolveOptionalScopedId(
      searchParams.get('folder_id') ?? searchParams.get('folder'),
      'folder_id', assertFolderInWorkspace, sql, workspaceId
    );
    if (!fRes.ok) return fRes.response;

    const cacheKey = buildCanonicalCacheKey('keywords:hub', { workspace_id: workspaceId, search, limit, offset, folder_id: fRes.id });
    if (forceRefresh) {
      await invalidateWorkspaceEdgeCache(workspaceId, 'keywords');
      await invalidateEdgeCache(cacheKey);
    }

    try {
      const keywords = await getCachedOrFetch(
        cacheKey,
        () => listKeywords(sql, { search, limit, offset, folderId: fRes.id, workspaceId }),
        21600000,
        3600000,
        { forceRefresh }
      );
      return jsonResponse({ success: true, keywords: Array.isArray(keywords) ? keywords : [], source: 'unified_postgres' }, 200, 8);
    } catch (err) {
      console.error('[Keywords Error]', err.message);
      return sendDbUnavailableDegraded('Keywords hub temporarily unavailable while database is waking up. Retry in 3 seconds.');
    }
  });

  // 2 & 2B. POST /api/keywords & POST /api/keywords/intake (Modular Keyword Intake SSOT)
  const handleKeywordIntakeRoute = ({ includePrimaryKeyword = false } = {}) => async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const cookieErr = rejectForbiddenClientCookie(body);
    if (cookieErr) return cookieErr;
    const numericWid = includePrimaryKeyword ? resolveEffectiveWorkspaceId(workspaceId) : workspaceId;
    try {
      const result = await runModularKeywordIntake(sql, {
        ...body,
        workspaceId: numericWid,
        folder_id: body?.folder_id ?? body?.folderId ?? null,
        new_folder_name: body?.new_folder_name ?? body?.newFolderName ?? null,
        env,
        ctx
      });
      await invalidateKeywordMutationCaches(numericWid);
      if (includePrimaryKeyword) {
        const primaryKeyword = Array.isArray(result?.keywords) ? (result.keywords[0] || null) : null;
        return jsonResponse({ ...result, success: true, keyword: primaryKeyword });
      }
      return jsonResponse(result);
    } catch (err) {
      if (err?.partial_dispatch === true) await invalidateKeywordMutationCaches(numericWid);
      return handleKeywordScopedErr(err, reply);
    }
  };

  app.post('/api/keywords', handleKeywordIntakeRoute({ includePrimaryKeyword: true }));
  app.post('/api/keywords/intake', handleKeywordIntakeRoute());

  // 3. POST /api/keywords/sync (single + batch keyword_ids CSV fleet dispatch)
  registerKeywordSyncRoute(app, { invalidateKeywordMutationCaches, handleKeywordScopedErr });

  // 4. POST /api/keywords/settings
  app.post('/api/keywords/settings', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const keywordId = parseStrictPositiveInt(body.keyword_id);
    if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    try {
      const updated = await updateKeywordSettings(sql, keywordId, body, { workspaceId });
      await invalidateWorkspaceEdgeCache(workspaceId, 'keywords', 'keywords:hub', 'keywords:pins', 'keywords:serp-compare', 'folders');
      invalidateFolderCache(null, workspaceId);
      return jsonResponse({ success: true, keyword: sanitizeKeywordRowWire(updated) });
    } catch (err) {
      return handleKeywordScopedErr(err);
    }
  });

  // 5. POST /api/keywords/status
  app.post('/api/keywords/status', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const isActive = body.is_active !== undefined ? Boolean(body.is_active) : undefined;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);

    if (body.ids !== undefined) {
      const parsedIds = parseStrictPositiveIntList(body.ids);
      if (!parsedIds.ok) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer keyword ids is required' }, 400);
      }
      const ids = [...parsedIds.ids].sort((a, b) => a - b);
      for (const kid of ids) {
        try {
          await assertKeywordInWorkspace(sql, kid, numericWid);
        } catch (err) {
          return handleKeywordScopedErr(err);
        }
      }
      const updatedRows = await runInTx(sql, (tx) => upsertWorkspaceKeywordStatusBatch(tx, numericWid, ids, isActive));
      await invalidateWorkspaceEdgeCache(numericWid, 'keywords', 'folders', 'search:autocomplete');
      invalidateFolderCache(null, numericWid);
      invalidateGlobalPulseCache(numericWid).catch(() => {});
      return jsonResponse({ success: true, updated_ids: (updatedRows || []).map((r) => Number(r.id)), is_active: isActive });
    }

    const id = parseStrictPositiveInt(body.id !== undefined ? body.id : body.keyword_id);
    if (!id) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer id, keyword_id, or ids array is required' }, 400);
    try {
      await assertKeywordInWorkspace(sql, id, numericWid);
    } catch (err) {
      return handleKeywordScopedErr(err);
    }

    const row = await runInTx(sql, async (tx) => {
      const [wkRow] = await upsertWorkspaceKeywordStatusBatch(tx, numericWid, [id], isActive);
      const nextActive = wkRow ? Boolean(wkRow.is_active) : Boolean(isActive);
      const [tkRow] = await tx`
        SELECT id, keyword, canonical_keyword, category, created_at, updated_at
        FROM tracked_keywords
        WHERE id = ${id}
        LIMIT 1;
      `;
      return tkRow ? { ...tkRow, is_active: nextActive } : null;
    });
    if (!row) return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Keyword not found in current workspace' }, 404);
    await invalidateKeywordMutationCaches(numericWid);
    return jsonResponse({ success: true, keyword: sanitizeKeywordRowWire(row) });
  });

  // 6. DELETE /api/keywords
  app.delete('/api/keywords', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawQueryId = searchParams.get('id');
    const body = await request.json().catch(() => ({}));
    const keyword = searchParams.get('keyword') || body?.keyword;
    const id = (rawQueryId !== null && rawQueryId !== '') ? rawQueryId : (body?.id !== undefined ? body.id : body?.keyword_id);
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);

    let targetIds = [];
    let hasExplicitIds = false;
    if (body?.ids !== undefined) {
      const parsedIds = parseStrictPositiveIntList(body.ids);
      if (!parsedIds.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer ids is required' }, 400);
      targetIds = parsedIds.ids;
      hasExplicitIds = true;
    } else if (id !== undefined && id !== null && id !== '') {
      const parsedId = parseStrictPositiveInt(id);
      if (!parsedId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword id is required' }, 400);
      targetIds = [parsedId];
      hasExplicitIds = true;
    } else if (keyword !== undefined && keyword !== null && keyword !== '') {
      if (typeof keyword !== 'string' || !keyword.trim()) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid keyword string is required' }, 400);
      }
      const cleanKeyword = keyword.toLowerCase().trim();
      const rows = await sql`
        SELECT tk.id FROM tracked_keywords tk
        WHERE LOWER(tk.keyword) = ${cleanKeyword}
          AND (
            EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid})
            OR EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.keyword_id = tk.id AND wk.workspace_id = ${numericWid})
          );
      `;
      targetIds = [...new Set(rows.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0))];
    }
    if (targetIds.length === 0) return jsonResponse({ error: 'id, keyword, or ids array is required to delete tracked keyword' }, 400);

    const ownedRows = await sql`
      SELECT DISTINCT tk.id FROM tracked_keywords tk
      WHERE tk.id = ANY(${targetIds}::int[])
        AND (
          EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid})
          OR EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.keyword_id = tk.id AND wk.workspace_id = ${numericWid})
        );
    `;
    const ownedIds = [...new Set((ownedRows || []).map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0))];
    if (hasExplicitIds ? ownedIds.length !== targetIds.length : ownedIds.length === 0) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Keyword not found in current workspace' }, 404);
    }

    let purgedIds = [];
    try {
      await runInTx(sql, async (tx) => {
        await tx`DELETE FROM keyword_folder_items WHERE workspace_id = ${numericWid} AND keyword_id = ANY(${ownedIds}::int[]);`;
        await tx`DELETE FROM workspace_keywords WHERE workspace_id = ${numericWid} AND keyword_id = ANY(${ownedIds}::int[]);`;
        purgedIds = await reapOrphanedKeywordsAfterUnlink(tx, ownedIds, numericWid);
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
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required' }, 400);
    const pinCheck = validatePinIdParam(request.params?.pinId, { message: 'Valid pinId is required (numeric Snowflake, 10-30 digits)' });
    if (!pinCheck.ok) return pinCheck.response;

    let deletedCount = 0;
    try {
      const res = await ignoreAndRemoveSerpPin(sql, { keywordId, pinId: pinCheck.pinId, reason: 'manual_user_deletion', workspaceId });
      deletedCount = Number(res?.deletedCount || 0);
    } catch (err) {
      if (err?.status === 409 || err?.code === 'SERP_TOMBSTONE_SHARED') {
        return jsonResponse({ success: false, error: err?.code || 'SERP_TOMBSTONE_SHARED', message: redactSecrets(err.message) }, 409);
      }
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }

    await invalidateKeywordMutationCaches(workspaceId, ['keywords:pin-dossier']);
    return jsonResponse({
      success: true, deleted: deletedCount > 0, keyword_id: keywordId, pin_id: pinCheck.pinId,
      message: `Pin ${pinCheck.pinId} manually removed and tombstoned for keyword #${keywordId}.`
    }, 200);
  });

  // 8. POST /api/keywords/:keywordId/related-pins/crawl
  app.post('/api/keywords/:keywordId/related-pins/crawl', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    const body = await request.json().catch(() => ({}));
    const rawList = Array.isArray(body?.pin_ids) ? body.pin_ids : (body?.pin_id ? [body.pin_id] : []);
    const pinList = parseStrictPinIdList(rawList, { max: 250 });
    if (!pinList.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Provide pin_ids (1 to 250 valid numeric Snowflake identifiers).' }, 400, -1);
    }
    const rawFolderId = body?.folder_id ?? body?.folderId ?? null;
    const folderId = rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '' ? parseStrictPositiveInt(rawFolderId) : null;
    if (rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '' && !folderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required.' }, 400, -1);
    }
    try {
      await assertKeywordInWorkspace(sql, keywordId, workspaceId);
      const result = await launchManualRelatedSeedDeep(sql, {
        workspaceId, folderId, pinIds: pinList.pinIds,
        maxPages: body?.max_pages ?? body?.maxPages ?? 20,
        forceRecrawl: Boolean(body?.force_recrawl ?? body?.forceRecrawl ?? body?.force),
        sourceType: 'manual', env
      });
      if (!result?.ok) {
        return jsonResponse({
          success: false, error: result?.error || 'DISPATCH_FAILED',
          message: redactSecrets(result?.message || 'Failed to dispatch Related Pins Fleet.')
        }, result?.status || 502, -1);
      }
      return jsonResponse({ success: true, keyword_id: keywordId, ...result }, 202, -1);
    } catch (err) {
      return handleKeywordScopedErr(err);
    }
  });
}
