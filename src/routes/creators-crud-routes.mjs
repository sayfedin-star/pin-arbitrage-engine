/**
 * src/routes/creators-crud-routes.mjs
 * Native Fastify Route Plugin for Creator Hub CRUD & Snapshots.
 * Retired: `/api/creators/status`, `/api/creators/settings`, `/api/creators/rules`, `POST /api/creators/re-evaluate`.
 */

import { isTransientPgConnectionError } from '../db/client.mjs';
import {
  getCompetitorsOverview,
  listCompetitors,
  trackCompetitor,
  deleteCompetitorSnapshot,
  deleteCompetitor
} from '../modules/creators/competitors-crud.mjs';
import { buildCreatorsCsvFilename } from '../modules/creators/competitors-crud-helpers.mjs';
import {
  normalizeCreatorFilter,
  normalizeCreatorRoleFilter,
  normalizeCreatorSurfaceFilter
} from '../lib/validators.mjs';
import {
  enrollCreatorWorkspaceLink,
  sanitizeCreatorProfileWire
} from '../modules/creators/competitors-seeds-and-admin.mjs';
import { isValidCreatorHandle, normalizePinterestUsername } from '../domain/normalizers.mjs';
import { jsonResponse, clampLimit, buildCanonicalCacheKey, redactSecrets } from '../http/security-and-response.mjs';
import { enforceArrayWireBudget } from '../lib/wire-budget.mjs';
import {
  checkCreatorOwnership,
  getCreatorCachedOrFetch,
  invalidateCreatorsCache,
  resolveCreatorTarget,
  streamCreatorsCsvResponse,
  validateOptionalFolderParam
} from './creators-route-helpers.mjs';
import {
  hasOwn,
  isAuthenticatedRequest,
  isBypassCacheQuery,
  resolveEffectiveWorkspaceId,
  resolveExplicitStrictId,
  sendDbUnavailableDegraded
} from './route-helpers.mjs';
import { boundPageParam, boundOffsetParam } from './route-bounds-helpers.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { CREATORS_LIST_200_SCHEMA } from './schemas/creators-related-schemas.mjs';

export async function creatorsCrudRoutesPlugin(app) {
  // 1. DELETE /api/creators/snapshot
  app.delete('/api/creators/snapshot', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const snapRes = resolveExplicitStrictId(body, searchParams, ['snapshot_id', 'id'], 'snapshot_id');
    if (!snapRes.ok) return jsonResponse(snapRes.payload, snapRes.status);
    if (!snapRes.present) return jsonResponse({ error: 'snapshot_id is required' }, 400);
    try {
      await deleteCompetitorSnapshot(sql, snapRes.id, { workspaceId });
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
    return jsonResponse({ success: true, deleted_snapshot_id: snapRes.id });
  });

  // 4. GET /api/creators (100% Symmetric WS1 === WSN via 3 Canonical V6 Ownership Tables)
  app.get('/api/creators', buildOkResponseSchema(CREATORS_LIST_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawFormat = String(searchParams.get('format') || '').trim().toLowerCase();
    const isCsvExport = rawFormat === 'csv' || String(searchParams.get('export') || '').trim().toLowerCase() === 'csv';
    const rawQ = searchParams.get('q');
    const search = (rawQ !== null && rawQ !== '') ? rawQ : (searchParams.get('search') || '');
    const rawSort = String(searchParams.get('sort') || 'gain_24h_desc').trim().toLowerCase();
    const ALLOWED_SORTS = new Set([
      'gain_24h_desc', 'audience_desc', 'impressions_24h_desc', 'impressions_desc', 'pins_desc', 'boards_desc', 'last_pin_desc'
    ]);
    const sort = ALLOWED_SORTS.has(rawSort) ? rawSort : 'gain_24h_desc';
    const filter = normalizeCreatorFilter(searchParams.get('filter') || 'all');
    const surface = normalizeCreatorSurfaceFilter(searchParams.get('surface') || 'all');
    const role = normalizeCreatorRoleFilter(searchParams.get('role') || 'all');
    const limit = clampLimit(searchParams.get('limit'), 25, 200);
    const rawOffset = searchParams.get('offset');
    const hasOffset = rawOffset !== null && String(rawOffset).trim() !== '';
    const page = boundPageParam(searchParams.get('page'));
    const offset = hasOffset ? boundOffsetParam(rawOffset) : boundOffsetParam((page - 1) * limit);
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const folderCheck = await validateOptionalFolderParam(sql, null, searchParams, ['folder_id', 'folderId'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);

    try {
      if (isCsvExport) {
        return await streamCreatorsCsvResponse(request, reply, {
          filename: buildCreatorsCsvFilename({ folderId: folderCheck.folderId }),
          fetchChunk: async (chunkOffset, chunkLimit) => {
            const listRes = await listCompetitors(sql, {
              search, sort, filter, surface, role,
              limit: chunkLimit, offset: chunkOffset,
              workspaceId: numericWid, folderId: folderCheck.folderId, includeMeta: true
            });
            const rows = Array.isArray(listRes?.competitors) ? listRes.competitors : (Array.isArray(listRes) ? listRes : []);
            const hasSqlTotal = listRes && typeof listRes === 'object' && listRes.total !== null && listRes.total !== undefined && Number.isFinite(Number(listRes.total));
            const hasMore = rows.length >= chunkLimit && (!hasSqlTotal || (chunkOffset + rows.length) < Number(listRes.total));
            return { rows, hasMore };
          }
        });
      }

      const cacheKey = buildCanonicalCacheKey('creators', {
        workspaceId: numericWid,
        workspace_scope: 1,
        folder_id: folderCheck.folderId || 0,
        search,
        ...(sort !== 'gain_24h_desc' ? { sort } : {}),
        ...(filter !== 'all' ? { filter } : {}),
        ...(surface !== 'all' ? { surface } : {}),
        ...(role !== 'all' ? { role } : {}),
        limit,
        offset
      });
      const bypass = isBypassCacheQuery(searchParams, { includeTimestamp: true });
      const data = await getCreatorCachedOrFetch(cacheKey, async () => {
        const [overview, listRes] = await Promise.all([
          getCompetitorsOverview(sql, { workspaceId: numericWid, folderId: folderCheck.folderId }),
          listCompetitors(sql, { search, sort, filter, surface, role, limit, offset, workspaceId: numericWid, folderId: folderCheck.folderId, includeMeta: true })
        ]);
        const safeCompetitors = Array.isArray(listRes?.competitors)
          ? listRes.competitors
          : (Array.isArray(listRes) ? listRes : []);
        const hasSqlTotal = listRes && typeof listRes === 'object' && listRes.total !== null && listRes.total !== undefined && Number.isFinite(Number(listRes.total));
        const hasFilteredScope = Boolean(String(search || '').trim() || filter !== 'all' || surface !== 'all' || role !== 'all');
        const total = hasSqlTotal
          ? Math.max(safeCompetitors.length, Number(listRes.total))
          : hasFilteredScope
            ? (offset + safeCompetitors.length)
            : Math.max(
                safeCompetitors.length,
                Number(overview?.total_scoped_creators ?? overview?.tracked_profiles ?? safeCompetitors.length)
              );
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const effPage = Math.min(totalPages, Math.floor(offset / limit) + 1);
        const hasMore = (offset + safeCompetitors.length) < total;
        return {
          overview,
          competitors: safeCompetitors,
          total,
          limit,
          offset,
          page: effPage,
          total_pages: totalPages,
          has_more: hasMore,
          pagination: { page: effPage, limit, offset, total, total_pages: totalPages, has_more: hasMore },
          workspace_id: numericWid,
          workspace_scoped: true
        };
      }, { ttlMs: 8000, staleMs: 30000, forceRefresh: isAuthenticatedRequest(request) && bypass });

      let wirePayload = { success: true, ...data };
      if (limit <= 50) {
        wirePayload = enforceArrayWireBudget(wirePayload, {
          listPaths: ['competitors'],
          compactSteps: [(p, { truncateText }) => {
            if (Array.isArray(p?.competitors)) {
              p.competitors = p.competitors.map((c) => (c && typeof c === 'object'
                ? { ...c, display_name: truncateText(c.display_name, 80), custom_label: truncateText(c.custom_label, 60), campaigns: Array.isArray(c.campaigns) ? c.campaigns.slice(0, 3) : c.campaigns }
                : c));
            }
          }]
        });
        if (Array.isArray(wirePayload?.competitors)) {
          const hasMoreBudgeted = (Number(wirePayload.offset || 0) + wirePayload.competitors.length) < Number(wirePayload.total || 0);
          wirePayload.has_more = hasMoreBudgeted;
          if (wirePayload.pagination && typeof wirePayload.pagination === 'object') {
            wirePayload.pagination.has_more = hasMoreBudgeted;
          }
        }
      }

      return jsonResponse(wirePayload, 200, bypass ? 0 : 10);
    } catch (err) {
      if (isTransientPgConnectionError(err)) {
        console.error('[Creators Error]', redactSecrets(err?.message || String(err)));
        return sendDbUnavailableDegraded('Creators hub temporarily unavailable while database is waking up. Retry in 3 seconds.');
      }
      throw err;
    }
  });

  // 5. POST /api/creators (P0-1 + P1-1 Cross-Tenant ON CONFLICT Guard + P1-2 Atomic Workspace Enrollment + Zero-VPS-Egress)
  app.post('/api/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const targetRes = resolveCreatorTarget(body, searchParams);
    if (!targetRes.ok) return jsonResponse(targetRes.payload, targetRes.status);
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['folder_id', 'folderId'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);

    let cleanUser = targetRes.username;
    if (targetRes.competitorId) {
      const own = await checkCreatorOwnership(sql, targetRes, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      if (!cleanUser) cleanUser = normalizePinterestUsername(own.owned?.username);
    }
    if (!cleanUser || !isValidCreatorHandle(cleanUser)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid Pinterest creator username is required.' }, 400);
    }
    let addToWatchlist = false;
    if (hasOwn(body, 'add_to_watchlist') && body.add_to_watchlist !== undefined) {
      if (typeof body.add_to_watchlist !== 'boolean') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'add_to_watchlist must be a boolean.' }, 400);
      }
      addToWatchlist = body.add_to_watchlist === true;
    }
    if (folderCheck.folderId === null && addToWatchlist !== true) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Tracking a creator requires a valid campaign (folder_id) or explicit watchlist enrollment (add_to_watchlist: true).'
      }, 400);
    }
    const [existing] = await sql`
      SELECT id, username, display_name, avatar_url, website_url
      FROM competitor_profiles
      WHERE username = ${cleanUser}
      LIMIT 1;
    `;
    if (existing?.id) {
      const own = await checkCreatorOwnership(sql, existing.id, numericWid);
      if (!own.ok || Number(own.owned?.otherWorkspaceCount || 0) > 0) {
        const enrollRes = await enrollCreatorWorkspaceLink(sql, {
          workspaceId: numericWid,
          folderId: folderCheck.folderId,
          username: cleanUser,
          competitorId: Number(existing.id),
          sweepMode: body?.sweep_mode ?? body?.tracking_mode ?? null,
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
        folderId: folderCheck.folderId,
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
    if (hasOwn(body, 'remove_from_watchlist') && body.remove_from_watchlist !== undefined) {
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

    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['folder_id', 'folderId'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const canonicalId = own.owned?.id || resolved.competitorId || null;
    const canonicalUser = normalizePinterestUsername(own.owned?.username || resolved.username) || '';
    try {
      const res = await deleteCompetitor(sql, canonicalId !== null ? canonicalId : canonicalUser, {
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
