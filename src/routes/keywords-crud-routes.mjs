/**
 * src/routes/keywords-crud-routes.mjs
 *
 * Native Fastify Route Plugin for Keywords Read, Intake, Sync, Status,
 * Delete & Related-Pin Crawl Dispatch.
 */

import { runInTx } from '../db/client.mjs';
import { listKeywords } from '../modules/keywords/serp-dossier-service.mjs';
import { assertKeywordInWorkspace, assertKeywordsInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { sanitizeKeywordRowWire } from '../modules/keywords/keyword-registration.mjs';
import { enforceArrayWireBudget } from '../lib/wire-budget.mjs';
import { assertFolderInWorkspace, invalidateWorkspaceCache } from '../modules/workspaces/context.mjs';
import { invalidateWorkspaceMutation } from '../modules/workspaces/workspace-invalidation.mjs';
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
  pickPartialDispatchFields,
  redactSecrets
} from '../http/security-and-response.mjs';
import { createIdempotencyStore, runWithIdempotency } from '../http/idempotency.mjs';
import {
  parsePaginationParams,
  parseStrictPinIdList,
  rejectForbiddenClientCookie,
  resolveEffectiveWorkspaceId,
  resolveOptionalScopedId
} from './route-helpers.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { registerKeywordSyncRoute } from './keywords-sync-route.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { KEYWORDS_LIST_200_SCHEMA } from './schemas/keywords-taxonomy-schemas.mjs';

async function invalidateKeywordMutationCaches(
  workspaceId,
  { includeWorkspaces = false, extraScopes = [], keywordId = null, keywordIds = null, folderId = null } = {}
) {
  invalidateWorkspaceMutation(workspaceId, {
    keywordId,
    keywordIds,
    folderId,
    scopes: ['keywords', 'folders', 'domains', 'creators', 'pins', 'taxonomy', 'pulse', 'newborn', ...extraScopes],
    edgePrefixes: includeWorkspaces ? ['workspaces'] : null
  });
  if (includeWorkspaces) {
    invalidateWorkspaceCache();
  }
}

function handleKeywordScopedErr(err, reply = null) {
  const status = err?.status ?? err?.statusCode;
  if (status === 429 && err?.code === 'PINTEREST_RATE_LIMITED') {
    return sendPinterestCircuitBreakerResponse({ remaining_seconds: err.retryAfter, reason: err.reason }, reply);
  }
  if (status === 429) {
    const partial = pickPartialDispatchFields(err);
    const ra = Number(err?.retryAfter ?? err?.retry_after_seconds);
    const retryAfter = Number.isInteger(ra) && ra > 0 ? ra : null;
    return jsonResponse({
      success: false,
      error: err?.code || 'RATE_LIMITED',
      ...(err?.code ? { code: err.code } : {}),
      message: redactSecrets(err?.message || 'Rate limit or active run cap reached.'),
      ...(retryAfter ? { retry_after_seconds: retryAfter } : {}),
      ...(partial || {}),
      ...(err?.rollback_incomplete === true ? { rollback_incomplete: true } : {})
    }, 429, -1, retryAfter ? { 'Retry-After': String(retryAfter) } : null, reply);
  }
  if (status === 502 || status === 503) {
    const partial = pickPartialDispatchFields(err);
    return jsonResponse({
      success: false,
      error: err.code || (status === 503 ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_DISPATCH_FAILED'),
      message: redactSecrets(err.message),
      ...(partial || {}),
      ...(err?.rollback_incomplete === true ? { rollback_incomplete: true } : {})
    }, status);
  }
  if (status === 404 || status === 400 || status === 409) {
    const existingFolder = (err?.existing_folder && typeof err.existing_folder === 'object' && !Array.isArray(err.existing_folder))
      ? { id: Number(err.existing_folder.id), name: String(err.existing_folder.name || '') }
      : null;
    const existingFolderId = Number.isInteger(Number(err?.existing_folder_id)) && Number(err.existing_folder_id) > 0
      ? Number(err.existing_folder_id)
      : (existingFolder && Number.isInteger(existingFolder.id) && existingFolder.id > 0 ? existingFolder.id : null);
    return jsonResponse({
      success: false,
      error: err.code || (status === 409 ? 'KEYWORD_SHARED' : (status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
      ...(err?.code ? { code: err.code } : {}),
      message: redactSecrets(err.message),
      ...(existingFolder && Number.isInteger(existingFolder.id) && existingFolder.id > 0 ? { existing_folder: existingFolder } : {}),
      ...(existingFolderId ? { existing_folder_id: existingFolderId } : {}),
      ...(Array.isArray(err?.guest_dead_surfaces) && err.guest_dead_surfaces.length > 0 ? { guest_dead_surfaces: err.guest_dead_surfaces } : {}),
      ...(err?.rollback_incomplete === true ? { rollback_incomplete: true } : {})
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

const intakeIdempotencyStore = createIdempotencyStore({ maxEntries: 500, ttlMs: 10 * 60 * 1000 });

export async function keywordsCrudRoutesPlugin(app) {
  // 1. GET /api/keywords
  app.get('/api/keywords', buildOkResponseSchema(KEYWORDS_LIST_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const search = String(searchParams.get('search') || searchParams.get('q') || '').trim();
    const status = String(searchParams.get('status') || 'ALL').trim().toUpperCase();
    const sort = String(searchParams.get('sort') || 'created_desc').trim().toLowerCase();
    const fields = String(searchParams.get('fields') || '').trim().toLowerCase();
    const { limit, offset, page } = parsePaginationParams(searchParams, { defaultLimit: 50, maxLimit: 50 });
    const forceRefresh = searchParams.get('refresh') === 'true';
    const fRes = await resolveOptionalScopedId(
      searchParams.get('folder_id') ?? searchParams.get('folder'),
      'folder_id', assertFolderInWorkspace, sql, workspaceId
    );
    if (!fRes.ok) return fRes.response;

    const cacheKey = buildCanonicalCacheKey('keywords:hub', {
      workspace_id: workspaceId, search, status, sort, fields, limit, offset, folder_id: fRes.id
    });

    try {
      const result = await getCachedOrFetch(
        cacheKey,
        () => listKeywords(sql, { search, status, sort, fields, limit, offset, folderId: fRes.id, workspaceId, includeMeta: true, bypassCache: forceRefresh }),
        21600000,
        3600000,
        { forceRefresh }
      );
      const safeKeywords = Array.isArray(result) ? result : (Array.isArray(result?.keywords) ? result.keywords : []);
      const total = Array.isArray(result) ? safeKeywords.length : Math.max(safeKeywords.length, Number(result?.total ?? safeKeywords.length));
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const hasMore = (offset + safeKeywords.length) < total;
      const payload = enforceArrayWireBudget({
        success: true,
        keywords: safeKeywords,
        total,
        ...(result && !Array.isArray(result) && result.active_count != null ? { active_count: Number(result.active_count) } : {}),
        ...(result && !Array.isArray(result) && result.paused_count != null ? { paused_count: Number(result.paused_count) } : {}),
        ...(result && !Array.isArray(result) && result.total_monitored_pins != null ? { total_monitored_pins: Number(result.total_monitored_pins) } : {}),
        ...(result && !Array.isArray(result) && result.total_active_pins != null ? { total_active_pins: Number(result.total_active_pins) } : {}),
        ...(result && !Array.isArray(result) && result.total_displaced_pins != null ? { total_displaced_pins: Number(result.total_displaced_pins) } : {}),
        limit,
        offset,
        page,
        total_pages: totalPages,
        has_more: hasMore,
        source: 'unified_postgres'
      }, {
        listPaths: ['keywords'],
        compactSteps: [(p, { truncateText }) => {
          if (Array.isArray(p?.keywords)) {
            p.keywords = p.keywords.map((kw) => (kw && typeof kw === 'object' ? {
              ...kw,
              top_pin_title: truncateText(kw.top_pin_title, 90),
              seo_breadcrumbs: Array.isArray(kw.seo_breadcrumbs) ? kw.seo_breadcrumbs.slice(0, 4) : kw.seo_breadcrumbs,
              folders: Array.isArray(kw.folders) ? kw.folders.slice(0, 5) : kw.folders,
              metadata: {}
            } : kw));
          }
        }]
      });
      return jsonResponse(payload, 200, 8);
    } catch (err) {
      console.error('[Keywords Error]', err.message);
      return await handleRouteContractError(err, {
        env,
        reply,
        degradedMessage: 'Keywords hub temporarily unavailable while database is waking up. Retry in 3 seconds.'
      });
    }
  });

  // 2. POST /api/keywords/intake (Modular Keyword Intake SSOT + Idempotency-Key guard)
  app.post('/api/keywords/intake', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const cookieErr = rejectForbiddenClientCookie(body);
    if (cookieErr) return cookieErr;
    try {
      const idem = await runWithIdempotency(
        request,
        { workspaceId, scope: 'POST:/api/keywords/intake', body, store: intakeIdempotencyStore },
        async () => {
          const result = await runModularKeywordIntake(sql, {
            ...body,
            workspaceId,
            folder_id: body?.folder_id ?? body?.folderId ?? null,
            new_folder_name: body?.new_folder_name ?? body?.newFolderName ?? null,
            env,
            ctx
          });
          const createdNewFolder = Boolean(result?.folder_created || body?.new_folder_name || body?.newFolderName || body?.create_folder || body?.createFolder);
          await invalidateKeywordMutationCaches(workspaceId, { includeWorkspaces: createdNewFolder });
          return { status: 200, body: result };
        }
      );
      return jsonResponse(idem.body, idem.status, 0, idem.headers);
    } catch (err) {
      if (err?.partial_dispatch === true) {
        await invalidateKeywordMutationCaches(workspaceId, {
          includeWorkspaces: Boolean(body?.new_folder_name || body?.newFolderName || body?.create_folder || body?.createFolder)
        });
      }
      return handleKeywordScopedErr(err, reply);
    }
  });

  // 3. POST /api/keywords/sync (single + batch keyword_ids CSV fleet dispatch)
  registerKeywordSyncRoute(app, { invalidateKeywordMutationCaches, handleKeywordScopedErr });

  // 4. POST /api/keywords/status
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
      try {
        await assertKeywordsInWorkspace(sql, ids, numericWid);
      } catch (err) {
        return handleKeywordScopedErr(err);
      }
      const updatedRows = await runInTx(sql, (tx) => upsertWorkspaceKeywordStatusBatch(tx, numericWid, ids, isActive));
      await invalidateKeywordMutationCaches(numericWid, { keywordIds: ids });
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
    await invalidateKeywordMutationCaches(numericWid, { keywordId: id });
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

    await invalidateKeywordMutationCaches(numericWid, { keywordIds: ownedIds });
    return jsonResponse({ success: true, deleted_ids: ownedIds, purged_ids: purgedIds, unlinked_only: purgedIds.length === 0 });
  });

  // 6. POST /api/keywords/:keywordId/related-pins/crawl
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
      await invalidateKeywordMutationCaches(workspaceId, { keywordId, folderId });
      return jsonResponse({ success: true, keyword_id: keywordId, ...result }, 202, -1);
    } catch (err) {
      return handleKeywordScopedErr(err);
    }
  });
}
