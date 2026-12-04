/**
 * src/routes/keywords-mutation-routes.mjs
 *
 * Extracted Keyword Mutation Subroutes (`< 230 LOC`):
 * - POST /api/keywords/settings, POST /api/keywords/status
 * - DELETE /api/keywords, DELETE /api/keywords/:keywordId/pins/:pinId
 */

import { assertKeywordInWorkspace, updateKeywordSettings, ignoreAndRemoveSerpPin } from '../modules/keywords/service.mjs';
import { sanitizeKeywordRowWire } from '../modules/keywords/keyword-registration.mjs';
import { runInTx } from '../db/client.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse, isValidPinId, buildCanonicalCacheKey, invalidateEdgeCache, redactSecrets } from '../http/security-and-response.mjs';

export function registerKeywordMutationSubroutes(app, { invalidateKeywordMutationCaches, handleKeywordScopedErr }) {
  // 4. POST /api/keywords/settings
  app.post('/api/keywords/settings', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const keywordId = parseStrictPositiveInt(body.keyword_id);
    if (!keywordId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    let updated;
    try {
      updated = await updateKeywordSettings(sql, keywordId, body, { workspaceId });
    } catch (err) {
      return handleKeywordScopedErr(err);
    }
    await Promise.all(['keywords', 'keywords:hub', 'keywords:pins', 'keywords:serp-compare', 'folders'].map((k) => Promise.resolve(invalidateEdgeCache(k)).catch(() => {})));
    invalidateFolderCache(null, workspaceId);
    return jsonResponse({ success: true, keyword: sanitizeKeywordRowWire(updated) });
  });

  // 5. POST /api/keywords/status
  app.post('/api/keywords/status', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const isActive = body.is_active !== undefined ? Boolean(body.is_active) : undefined;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;

    if (body.ids !== undefined) {
      const parsedIds = parseStrictPositiveIntList(body.ids);
      if (!parsedIds.ok) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer keyword ids is required' }, 400);
      }
      const ids = parsedIds.ids;
      for (const kid of ids) {
        let own;
        try {
          own = await assertKeywordInWorkspace(sql, kid, numericWid);
        } catch (err) {
          return handleKeywordScopedErr(err);
        }
        if (Number(own?.otherWorkspaceCount || 0) > 0) {
          return jsonResponse({ success: false, error: 'KEYWORD_SHARED', message: 'Keyword is shared across multiple workspaces and cannot be toggled globally.' }, 409);
        }
      }
      const updatedRows = isActive !== undefined
        ? await sql`
            UPDATE tracked_keywords tk SET is_active = ${isActive}, updated_at = NOW()
            WHERE tk.id = ANY(${ids})
              AND (
                EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid})
                OR (${numericWid}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = tk.id))
              )
              AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id WHERE kfi2.keyword_id = tk.id AND kf2.workspace_id <> ${numericWid})
            RETURNING tk.id;
          `
        : await sql`
            UPDATE tracked_keywords tk SET is_active = NOT COALESCE(tk.is_active, TRUE), updated_at = NOW()
            WHERE tk.id = ANY(${ids})
              AND (
                EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid})
                OR (${numericWid}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = tk.id))
              )
              AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id WHERE kfi2.keyword_id = tk.id AND kf2.workspace_id <> ${numericWid})
            RETURNING tk.id;
          `;
      await Promise.all(['keywords', 'folders', `ws:${numericWid}:search:autocomplete`].map((k) => Promise.resolve(invalidateEdgeCache(k)).catch(() => {})));
      invalidateFolderCache(null, numericWid);
      invalidateGlobalPulseCache(numericWid).catch(() => {});
      return jsonResponse({ success: true, updated_ids: (updatedRows || []).map((r) => Number(r.id)), is_active: isActive });
    }

    const rawId = body.id !== undefined ? body.id : body.keyword_id;
    const id = parseStrictPositiveInt(rawId);
    if (!id) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer id, keyword_id, or ids array is required' }, 400);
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
    return jsonResponse({ success: true, keyword: sanitizeKeywordRowWire(row) });
  });

  // 6. DELETE /api/keywords
  app.delete('/api/keywords', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawQueryId = searchParams.get('id');
    let keyword = searchParams.get('keyword');
    let body = {};
    try {
      body = await request.json();
      keyword = keyword || body.keyword;
    } catch (_) {}
    const rawBodyId = body?.id !== undefined ? body.id : body?.keyword_id;
    const id = (rawQueryId !== null && rawQueryId !== '') ? rawQueryId : rawBodyId;

    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    let targetIds = [];
    let hasExplicitIds = false;
    if (body?.ids !== undefined) {
      const parsedIds = parseStrictPositiveIntList(body.ids);
      if (!parsedIds.ok) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer ids is required' }, 400);
      }
      targetIds = parsedIds.ids;
      hasExplicitIds = true;
    } else if (id !== undefined && id !== null && id !== '') {
      const parsedId = parseStrictPositiveInt(id);
      if (!parsedId) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword id is required' }, 400);
      }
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
            OR (${numericWid}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = tk.id))
          );
      `;
      targetIds = [...new Set(rows.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0))];
    }
    if (targetIds.length === 0) return jsonResponse({ error: 'id, keyword, or ids array is required to delete tracked keyword' }, 400);

    const ownedRows = await sql`
      SELECT DISTINCT tk.id FROM tracked_keywords tk
      WHERE tk.id = ANY(${targetIds})
        AND (
          EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid})
          OR (${numericWid}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = tk.id))
        );
    `;
    const ownedIds = [...new Set((ownedRows || []).map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0))];
    if (hasExplicitIds ? ownedIds.length !== targetIds.length : ownedIds.length === 0) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Keyword not found in current workspace' }, 404);
    }

    let purgedIds = [];
    try {
      await runInTx(sql, async (tx) => {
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
          await tx`DELETE FROM keyword_expansions WHERE seed_keyword_id = ANY(${purgedIds}) AND workspace_id = ${numericWid};`;
          await tx`UPDATE keyword_expansions SET seed_keyword_id = NULL WHERE seed_keyword_id = ANY(${purgedIds}) AND workspace_id <> ${numericWid};`;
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
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    const pinId = String(request.params?.pinId || '');
    if (!keywordId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required' }, 400);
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
