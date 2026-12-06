/**
 * src/routes/folders-items-routes.mjs
 *
 * Extracted Campaign Folder keyword-item link routes (`< 210 LOC`):
 * - GET /api/folders/by-keyword
 * - POST / DELETE /api/folders/items
 * - POST / DELETE /api/folders/:id/items
 * - DELETE /api/folders/:id/items/:keywordId
 * Guarantees consistent `{ added_count, added }` folder-item response semantics across all branches.
 */

import {
  addKeywordToFolder,
  batchAddKeywordsToFolder,
  removeKeywordFromFolder,
  batchRemoveKeywordsFromFolder,
  getFoldersForKeyword
} from '../modules/keywords/folders-crud.mjs';
import { addKeyword } from '../modules/keywords/settings.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/service.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import {
  parseStrictPositiveInt,
  parseStrictPositiveIntList
} from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';

export function registerFolderItemsRoutes(app, {
  invalidateFolderCrossCaches,
  parseNumericFolderId,
  handleFolderScopedErr
}) {
  async function assertKeywordsOwnedInWorkspace(sql, rawIds, workspaceId) {
    const parsed = parseStrictPositiveIntList(rawIds);
    if (!parsed.ok) {
      return {
        ok: false,
        response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400)
      };
    }
    for (const kid of parsed.ids) {
      try {
        await assertKeywordInWorkspace(sql, kid, workspaceId);
      } catch (err) {
        if (err?.status === 404 || err?.status === 400) {
          return { ok: false, response: handleFolderScopedErr(err) };
        }
        throw err;
      }
    }
    return { ok: true, ids: parsed.ids };
  }

  app.get('/api/folders/by-keyword', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const kwId = parseStrictPositiveInt(searchParams.get('keyword_id'));
    if (!kwId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }
    try {
      await assertKeywordInWorkspace(sql, kwId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    const folders = await getFoldersForKeyword(sql, kwId, { workspaceId });
    return jsonResponse({ success: true, folders });
  });

  app.post('/api/folders/items', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const rawFolderId = body.folder_id !== undefined ? body.folder_id : searchParams.get('folder_id');
    const itemFolderId = parseStrictPositiveInt(rawFolderId);
    if (!itemFolderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    }
    try {
      await assertFolderInWorkspace(sql, itemFolderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    if (body.keyword_ids !== undefined) {
      const check = await assertKeywordsOwnedInWorkspace(sql, body.keyword_ids, workspaceId);
      if (!check.ok) return check.response;
      const result = await batchAddKeywordsToFolder(sql, itemFolderId, check.ids, { workspaceId });
      const count = Number(result?.added_count ?? result?.added ?? 0);
      await invalidateFolderCrossCaches(workspaceId, itemFolderId);
      return jsonResponse({ success: true, ...result, added: count, added_count: count });
    }
    const keywordId = body.keyword_id !== undefined ? body.keyword_id : searchParams.get('keyword_id');
    if (keywordId === undefined || keywordId === null || keywordId === '') {
      return jsonResponse({ error: 'keyword_id or keyword_ids is required' }, 400);
    }
    const check = await assertKeywordsOwnedInWorkspace(sql, [keywordId], workspaceId);
    if (!check.ok) return check.response;
    const item = await addKeywordToFolder(sql, itemFolderId, check.ids[0], typeof body.notes === 'string' ? body.notes : '', { workspaceId });
    const count = item ? 1 : 0;
    await invalidateFolderCrossCaches(workspaceId, itemFolderId);
    return jsonResponse({ success: true, item, added: count, added_count: count });
  });

  async function handleRemoveFolderKeywords(request, { fromPath = false } = {}) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const rawFolderId = fromPath
      ? request.params?.id
      : (searchParams.get('folder_id') ?? body?.folder_id);
    const folderId = parseStrictPositiveInt(rawFolderId);
    if (!folderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    try {
      await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }

    if (request.params?.keywordId !== undefined) {
      const kwId = parseStrictPositiveInt(request.params.keywordId);
      if (!kwId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required' }, 400);
      const deleted = await removeKeywordFromFolder(sql, folderId, kwId, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, deleted });
    }

    const rawQueryIds = typeof searchParams.getAll === 'function'
      ? [...searchParams.getAll('keyword_ids'), ...searchParams.getAll('keyword_ids[]')]
      : [];
    const singleQueryIds = rawQueryIds.length === 0 ? searchParams.get('keyword_ids') : null;
    const combinedQueryIds = rawQueryIds.length > 0 ? rawQueryIds : (singleQueryIds !== null ? [singleQueryIds] : []);
    const hasQueryIds = combinedQueryIds.length > 0;
    const hasBodyIds = body && typeof body === 'object' && body.keyword_ids !== undefined;

    if (hasBodyIds || hasQueryIds) {
      const rawList = hasBodyIds
        ? body.keyword_ids
        : combinedQueryIds.flatMap((v) => String(v ?? '').split(',')).map((s) => s.trim());
      const kwCheck = await assertKeywordsOwnedInWorkspace(sql, rawList, workspaceId);
      if (!kwCheck.ok) return kwCheck.response;
      const result = await batchRemoveKeywordsFromFolder(sql, folderId, kwCheck.ids, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, ...result });
    }

    const rawKeywordId = searchParams.get('keyword_id') ?? body?.keyword_id;
    const kwId = parseStrictPositiveInt(rawKeywordId);
    if (!kwId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id or keyword_ids is required' }, 400);
    const deleted = await removeKeywordFromFolder(sql, folderId, kwId, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, deleted });
  }

  app.delete('/api/folders/items', (request) => handleRemoveFolderKeywords(request, { fromPath: false }));

  app.post('/api/folders/:id/items', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    try {
      await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    const body = await request.json().catch(() => ({}));
    if (Array.isArray(body.keywords) && body.keywords.length > 0) {
      const cleanTerms = Array.from(new Set(
        body.keywords.map((k) => (typeof k === 'string' ? k : (typeof k?.keyword === 'string' ? k.keyword : (typeof k?.expanded_term === 'string' ? k.expanded_term : ''))).trim()).filter(Boolean)
      ));
      if (cleanTerms.length === 0) {
        return jsonResponse({ success: false, error: 'keywords must contain at least one non-empty keyword' }, 400);
      }
      const createdIds = [];
      for (const term of cleanTerms) {
        const row = await addKeyword(sql, { keyword: term, workspaceId }, { workspaceId, folderId: null, autoLinkDefaultFolder: false });
        if (row?.id) createdIds.push(Number(row.id));
      }
      const result = createdIds.length > 0
        ? await batchAddKeywordsToFolder(sql, folderId, createdIds, { workspaceId })
        : { added: 0 };
      const count = Number(result?.added_count ?? result?.added ?? 0);
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, keyword_ids: createdIds, ...result, added: count, added_count: count });
    }
    if (body.keyword_ids !== undefined) {
      const check = await assertKeywordsOwnedInWorkspace(sql, body.keyword_ids, workspaceId);
      if (!check.ok) return check.response;
      const result = await batchAddKeywordsToFolder(sql, folderId, check.ids, { workspaceId });
      const count = Number(result?.added_count ?? result?.added ?? 0);
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, ...result, added: count, added_count: count });
    }
    const keywordId = body.keyword_id !== undefined ? body.keyword_id : searchParams.get('keyword_id');
    if (keywordId === undefined || keywordId === null || keywordId === '') {
      return jsonResponse({ error: 'keyword_id, keyword_ids, or keywords is required' }, 400);
    }
    const check = await assertKeywordsOwnedInWorkspace(sql, [keywordId], workspaceId);
    if (!check.ok) return check.response;
    const item = await addKeywordToFolder(sql, folderId, check.ids[0], typeof body.notes === 'string' ? body.notes : '', { workspaceId });
    const count = item ? 1 : 0;
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, item, added: count, added_count: count });
  });

  app.delete('/api/folders/:id/items', (request) => handleRemoveFolderKeywords(request, { fromPath: true }));
  app.delete('/api/folders/:id/items/:keywordId', (request) => handleRemoveFolderKeywords(request, { fromPath: true }));
}
