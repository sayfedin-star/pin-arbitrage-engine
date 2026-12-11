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
import {
  parseStrictPositiveInt,
  parseStrictPositiveIntList,
  reapOrphanedKeywordsAfterUnlink
} from '../modules/workspaces/entity-lifecycle.mjs';
import { launchManualRelatedSeedDeep } from '../modules/related-pins/seed-deep-dispatch.mjs';
import { jsonResponse, isValidPinId, invalidateWorkspaceEdgeCache, redactSecrets } from '../http/security-and-response.mjs';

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
    await invalidateWorkspaceEdgeCache(workspaceId, 'keywords', 'keywords:hub', 'keywords:pins', 'keywords:serp-compare', 'folders');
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
      const ids = [...parsedIds.ids].sort((a, b) => a - b);
      for (const kid of ids) {
        try {
          await assertKeywordInWorkspace(sql, kid, numericWid);
        } catch (err) {
          return handleKeywordScopedErr(err);
        }
      }
      const updatedRows = await runInTx(sql, async (tx) => {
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
      });
      await invalidateWorkspaceEdgeCache(numericWid, 'keywords', 'folders', 'search:autocomplete');
      invalidateFolderCache(null, numericWid);
      invalidateGlobalPulseCache(numericWid).catch(() => {});
      return jsonResponse({ success: true, updated_ids: (updatedRows || []).map((r) => Number(r.id)), is_active: isActive });
    }

    const rawId = body.id !== undefined ? body.id : body.keyword_id;
    const id = parseStrictPositiveInt(rawId);
    if (!id) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer id, keyword_id, or ids array is required' }, 400);
    try {
      await assertKeywordInWorkspace(sql, id, numericWid);
    } catch (err) {
      return handleKeywordScopedErr(err);
    }

    const row = await runInTx(sql, async (tx) => {
      const [wkRow] = isActive !== undefined
        ? await tx`
            INSERT INTO workspace_keywords (workspace_id, keyword_id, is_active, created_at, updated_at)
            VALUES (${numericWid}, ${id}, ${isActive}, NOW(), NOW())
            ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
              is_active = EXCLUDED.is_active,
              updated_at = NOW()
            RETURNING keyword_id, is_active;
          `
        : await tx`
            WITH target_state AS (
              SELECT NOT COALESCE(
                (SELECT BOOL_OR(kfi_c.is_active) FROM keyword_folder_items kfi_c WHERE kfi_c.workspace_id = ${numericWid} AND kfi_c.keyword_id = ${id}),
                (SELECT wk_c.is_active FROM workspace_keywords wk_c WHERE wk_c.workspace_id = ${numericWid} AND wk_c.keyword_id = ${id}),
                TRUE
              ) AS next_active
            )
            INSERT INTO workspace_keywords (workspace_id, keyword_id, is_active, created_at, updated_at)
            SELECT ${numericWid}, ${id}, ts.next_active, NOW(), NOW()
            FROM target_state ts
            ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
              is_active = EXCLUDED.is_active,
              updated_at = NOW()
            RETURNING keyword_id, is_active;
          `;
      const nextActive = wkRow ? Boolean(wkRow.is_active) : Boolean(isActive);
      await tx`
        UPDATE keyword_folder_items
        SET is_active = ${nextActive}
        WHERE workspace_id = ${numericWid} AND keyword_id = ${id};
      `;
      const [tkRow] = await tx`
        SELECT id, keyword, canonical_keyword, category, created_at, updated_at
        FROM tracked_keywords
        WHERE id = ${id}
        LIMIT 1;
      `;
      return tkRow ? { ...tkRow, is_active: nextActive } : null;
    });
    if (!row) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Keyword not found in current workspace' }, 404);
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
        await tx`
          DELETE FROM keyword_folder_items
          WHERE workspace_id = ${numericWid} AND keyword_id = ANY(${ownedIds}::int[]);
        `;
        await tx`
          DELETE FROM workspace_keywords
          WHERE workspace_id = ${numericWid} AND keyword_id = ANY(${ownedIds}::int[]);
        `;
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
        return jsonResponse({ success: false, error: err?.code || 'SERP_TOMBSTONE_SHARED', message: redactSecrets(err.message) }, 409);
      }
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }

    await invalidateKeywordMutationCaches(workspaceId, ['keywords:pin-dossier']);
    return jsonResponse({
      success: true, deleted: deletedCount > 0, keyword_id: keywordId, pin_id: pinId,
      message: `Pin ${pinId} manually removed and tombstoned for keyword #${keywordId}.`
    }, 200);
  });

  // 8. POST /api/keywords/:keywordId/related-pins/crawl (Keyword Studio Bulk Toolbar -> Wave-1 SSOT)
  app.post('/api/keywords/:keywordId/related-pins/crawl', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const keywordId = parseStrictPositiveInt(request.params?.keywordId);
    if (!keywordId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required.' }, 400, -1);
    }
    const body = await request.json().catch(() => ({}));
    const rawList = Array.isArray(body?.pin_ids) ? body.pin_ids : (body?.pin_id ? [body.pin_id] : []);
    if (rawList.length === 0 || rawList.length > 250 || rawList.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !isValidPinId(String(id).trim()))) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Provide pin_ids (1 to 250 valid numeric Snowflake identifiers).'
      }, 400, -1);
    }
    const cleanPinIds = Array.from(new Set(rawList.map((id) => String(id).trim()))).sort((a, b) => a.localeCompare(b));
    const rawFolderId = body?.folder_id ?? body?.folderId ?? null;
    const folderId = rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '' ? parseStrictPositiveInt(rawFolderId) : null;
    if (rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '' && !folderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required.' }, 400, -1);
    }
    try {
      await assertKeywordInWorkspace(sql, keywordId, workspaceId);
      const result = await launchManualRelatedSeedDeep(sql, {
        workspaceId,
        folderId,
        pinIds: cleanPinIds,
        maxPages: body?.max_pages ?? body?.maxPages ?? 20,
        forceRecrawl: Boolean(body?.force_recrawl ?? body?.forceRecrawl ?? body?.force),
        sourceType: 'manual',
        env
      });
      if (!result?.ok) {
        return jsonResponse({
          success: false,
          error: result?.error || 'DISPATCH_FAILED',
          message: redactSecrets(result?.message || 'Failed to dispatch Related Pins Fleet.')
        }, result?.status || 502, -1);
      }
      return jsonResponse({ success: true, keyword_id: keywordId, ...result }, 202, -1);
    } catch (err) {
      return handleKeywordScopedErr(err);
    }
  });
}
