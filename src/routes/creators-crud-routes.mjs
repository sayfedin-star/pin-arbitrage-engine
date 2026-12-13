/**
 * src/routes/creators-crud-routes.mjs
 * Native Fastify Route Plugin for Creator Hub CRUD & Snapshots.
 * Retired: `/api/creators/status`, `/api/creators/settings`, `/api/creators/rules`, `POST /api/creators/re-evaluate`.
 */

import {
  getCompetitorsOverview, listCompetitors, trackCompetitor, deleteCompetitorSnapshot,
  deleteCompetitor
} from '../modules/creators/competitors-crud.mjs';
import {
  enrollCreatorWorkspaceLink,
  sanitizeCreatorProfileWire
} from '../modules/creators/competitors-seeds-and-admin.mjs';
import {
  isValidCreatorHandle,
  normalizePinterestUsername
} from '../domain/normalizers.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
import { jsonResponse, clampLimit, buildCanonicalCacheKey, redactSecrets } from '../http/security-and-response.mjs';
import {
  checkCreatorOwnership,
  getCreatorCachedOrFetch,
  invalidateCreatorsCache,
  resolveCreatorTarget,
  resolveExplicitStrictId,
  validateOptionalFolderParam
} from './creators-route-helpers.mjs';

export async function creatorsCrudRoutesPlugin(app) {
  // 1. DELETE /api/creators/snapshot
  app.delete('/api/creators/snapshot', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const snapRes = resolveExplicitStrictId(body, searchParams, ['snapshot_id', 'id'], 'snapshot_id');
    if (!snapRes.ok) return jsonResponse(snapRes.payload, snapRes.status);
    if (!snapRes.present) return jsonResponse({ error: 'snapshot_id is required' }, 400);
    const snapshotId = snapRes.id;
    try {
      await deleteCompetitorSnapshot(sql, snapshotId, { workspaceId });
    } catch (err) {
      if (err?.status === 404 || err?.status === 400 || err?.status === 409) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 409 ? 'CREATOR_SNAPSHOT_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
          message: redactSecrets(err.message)
        }, err.status);
      }
      throw err;
    }
    await invalidateCreatorsCache(workspaceId);
    return jsonResponse({ success: true, deleted_snapshot_id: snapshotId });
  });

  // 4. GET /api/creators (100% Symmetric WS1 === WSN via 3 Canonical V6 Ownership Tables)
  app.get('/api/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const search = searchParams.get('search') || '';
    const limit = clampLimit(searchParams.get('limit'), 5000, 5000);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const folderCheck = await validateOptionalFolderParam(sql, null, searchParams, ['folder_id', 'folderId'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const folderIdNum = folderCheck.folderId;

    const cacheKey = buildCanonicalCacheKey('creators', {
      workspaceId: numericWid,
      workspace_scope: 1,
      folder_id: folderIdNum || 0,
      search,
      limit,
      offset
    });

    try {
      const canForceRefresh = Boolean(request.authMode === 'api_key' || request.authMode === 'session' || request.authMode === 'dev_bypass');
      const bypass = searchParams.get('bypass_cache') === '1' || searchParams.get('refresh') === 'true' || searchParams.has('_t');
      const data = await getCreatorCachedOrFetch(cacheKey, async () => {
        const [overview, competitors] = await Promise.all([
          getCompetitorsOverview(sql, { workspaceId: numericWid, folderId: folderIdNum }),
          listCompetitors(sql, { search, limit, offset, workspaceId: numericWid, folderId: folderIdNum })
        ]);
        return {
          overview,
          competitors,
          workspace_id: numericWid,
          workspace_scoped: true
        };
      }, {
        ttlMs: 8000,
        staleMs: 30000,
        forceRefresh: canForceRefresh && bypass
      });

      return jsonResponse({ success: true, ...data }, 200, bypass ? 0 : 10);
    } catch (err) {
      console.error('[Creators Error]', err.message);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Creators hub temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  // 5. POST /api/creators (P0-1 + P1-1 Cross-Tenant ON CONFLICT Guard + P1-2 Atomic Workspace Enrollment + Zero-VPS-Egress)
  app.post('/api/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const targetRes = resolveCreatorTarget(body, searchParams);
    if (!targetRes.ok) return jsonResponse(targetRes.payload, targetRes.status);
    const parsedCreatorId = targetRes.competitorId;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['folder_id', 'folderId'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const validatedFolderId = folderCheck.folderId;

    let cleanUser = targetRes.username;
    if (parsedCreatorId) {
      const own = await checkCreatorOwnership(sql, targetRes, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      if (!cleanUser) cleanUser = normalizePinterestUsername(own.owned?.username);
    }
    if (!cleanUser || !isValidCreatorHandle(cleanUser)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid Pinterest creator username is required.' }, 400);
    }
    let addToWatchlist = false;
    if (body && Object.prototype.hasOwnProperty.call(body, 'add_to_watchlist') && body.add_to_watchlist !== undefined) {
      if (typeof body.add_to_watchlist !== 'boolean') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'add_to_watchlist must be a boolean.' }, 400);
      }
      addToWatchlist = body.add_to_watchlist === true;
    }
    if (validatedFolderId === null && addToWatchlist !== true) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Tracking a creator requires a valid campaign (folder_id) or explicit watchlist enrollment (add_to_watchlist: true).'
      }, 400);
    }
    const [existing] = await sql`
      SELECT id, username, display_name, avatar_url, website_url
      FROM competitor_profiles
      WHERE LOWER(username) = ${cleanUser}
      LIMIT 1;
    `;
    const requestedSweepMode = body?.sweep_mode ?? body?.tracking_mode ?? null;
    if (existing?.id) {
      const own = await checkCreatorOwnership(sql, existing.id, numericWid);
      if (!own.ok || Number(own.owned?.otherWorkspaceCount || 0) > 0) {
        const enrollRes = await enrollCreatorWorkspaceLink(sql, {
          workspaceId: numericWid,
          folderId: validatedFolderId,
          username: cleanUser,
          competitorId: Number(existing.id),
          sweepMode: requestedSweepMode,
          addToWatchlist
        });
        await invalidateCreatorsCache(numericWid);
        const cleanExisting = sanitizeCreatorProfileWire(existing);
        return jsonResponse({
          success: true,
          competitor: {
            id: cleanExisting.id,
            username: cleanExisting.username,
            display_name: cleanExisting.display_name,
            avatar_url: cleanExisting.avatar_url,
            website_url: cleanExisting.website_url,
            handle: `@${cleanExisting.username}`,
            is_active: true,
            is_watchlisted: Boolean(enrollRes?.linkedWatchlist)
          }
        });
      }
    }
    let row;
    try {
      row = await trackCompetitor(sql, {
        username: cleanUser,
        display_name: body?.display_name,
        is_active: body?.is_active,
        auto_archive_winning: body?.auto_archive_winning,
        tracking_mode: body?.tracking_mode,
        sweep_mode: body?.sweep_mode,
        custom_label: body?.custom_label,
        notes: body?.notes,
        workspaceId: numericWid,
        folderId: validatedFolderId,
        addToWatchlist,
        add_to_watchlist: addToWatchlist,
        is_synced: false,
        fetchLive: false
      });
    } catch (err) {
      if (err?.status === 422 || err?.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE') {
        return jsonResponse({
          success: false,
          error: err.code || 'PERSONAL_ACCOUNT_NOT_ELIGIBLE',
          is_personal_account: true,
          message: redactSecrets(err.message)
        }, 422);
      }
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'),
          message: redactSecrets(err.message)
        }, err.status);
      }
      throw err;
    }
    await invalidateCreatorsCache(numericWid);
    return jsonResponse({ success: true, competitor: row });
  });

  // 6. DELETE /api/creators (supports optional campaign-scoped folder_id unlink)
  //    Preserves Personal Watchlist by default unless explicit `remove_from_watchlist === true` is passed.
  app.delete('/api/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    if (resolved.target === '') return jsonResponse({ error: 'id or username is required to delete competitor' }, 400);

    let removeFromWatchlist = false;
    const hasBodyFlag = Boolean(body && Object.prototype.hasOwnProperty.call(body, 'remove_from_watchlist') && body.remove_from_watchlist !== undefined);
    if (hasBodyFlag) {
      if (typeof body.remove_from_watchlist !== 'boolean') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'remove_from_watchlist must be a boolean.' }, 400);
      }
      removeFromWatchlist = body.remove_from_watchlist === true;
    } else {
      const qFlag = searchParams?.get('remove_from_watchlist');
      if (qFlag !== null && qFlag !== undefined && String(qFlag).trim() !== '') {
        const norm = String(qFlag).trim().toLowerCase();
        if (norm !== 'true' && norm !== 'false' && norm !== '1' && norm !== '0') {
          return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'remove_from_watchlist must be true or false.' }, 400);
        }
        removeFromWatchlist = norm === 'true' || norm === '1';
      }
    }

    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['folder_id', 'folderId'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const canonicalId = own.owned?.id || resolved.competitorId || null;
    const canonicalUser = normalizePinterestUsername(own.owned?.username || resolved.username) || '';
    try {
      const deleteArg = canonicalId !== null ? canonicalId : canonicalUser;
      const res = await deleteCompetitor(sql, deleteArg, {
        workspaceId: numericWid,
        removeFromWatchlist,
        ...(folderCheck.folderId !== null ? { folderId: folderCheck.folderId } : {})
      });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({
        success: true,
        ...(canonicalId !== null ? { deleted_id: canonicalId } : {}),
        ...(canonicalUser && (canonicalId === null || resolved.username) ? { deleted_username: canonicalUser } : {}),
        ...(folderCheck.folderId !== null ? { unlinked_folder_id: folderCheck.folderId } : {}),
        purged: Boolean(res?.purged),
        unlinked_only: Boolean(res?.unlinked_only),
        removed_from_watchlist: Boolean(res?.removed_from_watchlist)
      });
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }, err.status);
      }
      throw err;
    }
  });
}
