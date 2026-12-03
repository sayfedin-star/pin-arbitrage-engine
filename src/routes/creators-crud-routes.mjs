/**
 * src/routes/creators-crud-routes.mjs
 * Native Fastify Route Plugin for Creator Hub CRUD, Status, Snapshots & thin SSOT `/api/creators/rules`.
 * Retired: `/api/creators/settings`, `POST /api/creators/rules`, `POST /api/creators/re-evaluate`.
 */

import {
  getCompetitorsOverview, listCompetitors, trackCompetitor, deleteCompetitorSnapshot,
  updateCompetitorStatus, deleteCompetitor, sanitizeStoredCeilingDelta, formatMetric
} from '../modules/creators/competitors-crud.mjs';
import {
  enrollCreatorWorkspaceLink,
  preserveUnownedWs1CreatorIfNeeded,
  sanitizeCreatorProfileWire
} from '../modules/creators/competitors-seeds-and-admin.mjs';
import { escapeSqlWildcards } from '../utils.mjs';
import {
  normalizePinterestUsername,
  RESERVED_PINTEREST_PATHS,
  resolveQualificationRules
} from '../domain/normalizers.mjs';
import { DEFAULT_WORKSPACE_ID, getWorkspaceSettings } from '../modules/workspaces/context.mjs';
import { jsonResponse, clampLimit, buildCanonicalCacheKey, getCachedOrFetch } from '../http/security-and-response.mjs';
import {
  checkCreatorOwnership,
  invalidateCreatorsCache,
  resolveCreatorTarget,
  resolveExplicitStrictId,
  validateOptionalFolderParam
} from './creators-route-helpers.mjs';

function buildScopedCreatorsOverview(overviewRow, pagedCompetitors) {
  if (overviewRow && overviewRow.total_scoped_creators !== undefined) {
    const total = Number(overviewRow.total_scoped_creators || 0);
    const audience = Number(overviewRow.total_audience || 0);
    const impressions = Number(overviewRow.total_impressions || 0);
    const topUser = overviewRow.top_username ? String(overviewRow.top_username).trim() : '';
    const topReach = Number(overviewRow.top_monthly_reach || 0);
    return {
      tracked_profiles: total,
      total_scoped_creators: total,
      active_count: Number(overviewRow.active_count || 0),
      paused_count: Number(overviewRow.paused_count || 0),
      total_audience: audience,
      total_impressions: impressions,
      avg_monthly_views: total > 0 ? Math.round(impressions / total) : 0,
      combined_reach: audience,
      pins_tracked: Number(overviewRow.pins_tracked || 0),
      top_competitor: topUser && topReach > 0 ? { handle: `@${topUser}`, reach: formatMetric(topReach, true) } : null
    };
  }
  const total = pagedCompetitors.length;
  const audience = pagedCompetitors.reduce((sum, c) => sum + Number(c?.monthly_reach || 0), 0);
  const impressions = pagedCompetitors.reduce((sum, c) => sum + Number(c?.profile_views || 0), 0);
  const topCreator = [...pagedCompetitors].filter((c) => Number(c?.monthly_reach || 0) > 0)
    .sort((a, b) => Number(b.monthly_reach || 0) - Number(a.monthly_reach || 0))[0] || null;
  return {
    tracked_profiles: total,
    total_scoped_creators: total,
    active_count: pagedCompetitors.filter((c) => c?.is_active !== false).length,
    paused_count: pagedCompetitors.filter((c) => c?.is_active === false).length,
    total_audience: audience,
    total_impressions: impressions,
    avg_monthly_views: total > 0 ? Math.round(impressions / total) : 0,
    combined_reach: audience,
    pins_tracked: pagedCompetitors.reduce((sum, c) => sum + Number(c?.total_pins || 0), 0),
    top_competitor: topCreator ? { handle: `@${topCreator.username}`, reach: formatMetric(topCreator.monthly_reach, true) } : null
  };
}

export async function creatorsCrudRoutesPlugin(app) {
  // 1. GET /api/creators/rules (thin <= 15 LOC SSOT compatibility delegate reading workspace_settings)
  app.get('/api/creators/rules', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    try {
      const settings = await getWorkspaceSettings(sql, workspaceId);
      const rules = { ...resolveQualificationRules(settings), ...settings };
      return jsonResponse({ success: true, workspace_id: settings.workspace_id, rules });
    } catch (err) {
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true, message: err?.message || 'Workspace settings unavailable'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  // 2. POST /api/creators/status
  app.post('/api/creators/status', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    if (resolved.target === '') return jsonResponse({ error: 'id or username is required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const canonicalTarget = own.owned?.id || own.owned?.username || resolved.target;
    let row;
    try {
      row = await updateCompetitorStatus(sql, canonicalTarget, body.is_active, { workspaceId: numericWid });
    } catch (err) {
      if (err?.status === 404 || err?.status === 400 || err?.status === 409) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 409 ? 'CREATOR_SHARED' : (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
          message: err.message
        }, err.status);
      }
      throw err;
    }
    await invalidateCreatorsCache(numericWid);
    return jsonResponse({ success: true, competitor: row });
  });

  // 3. DELETE /api/creators/snapshot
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
          message: err.message
        }, err.status);
      }
      throw err;
    }
    await invalidateCreatorsCache(workspaceId);
    return jsonResponse({ success: true, deleted_snapshot_id: snapshotId });
  });

  // 4. GET /api/creators
  app.get('/api/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const search = searchParams.get('search') || '';
    const limit = clampLimit(searchParams.get('limit'), 5000, 5000);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const folderCheck = await validateOptionalFolderParam(sql, null, searchParams, ['folder_id', 'folderId'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const folderIdNum = folderCheck.folderId;
    const enforceWorkspaceScope = numericWid > 1 || folderIdNum !== null;

    const cacheKey = buildCanonicalCacheKey('creators', {
      workspaceId: numericWid,
      workspace_scope: enforceWorkspaceScope ? 1 : 0,
      folder_id: folderIdNum || 0,
      search,
      limit,
      offset
    });

    try {
      const canForceRefresh = Boolean(request.authMode === 'api_key' || request.authMode === 'session' || request.authMode === 'dev_bypass');
      const data = await getCachedOrFetch(cacheKey, async () => {
        if (!enforceWorkspaceScope) {
          let ws1ScopeDegraded = false;
          const onWs1Err = () => { ws1ScopeDegraded = true; return []; };
          const [overview, competitors, watchLinks, fciLinks, sourceLinks, trackedLinks] = await Promise.all([
            getCompetitorsOverview(sql, { workspaceId: 1 }),
            listCompetitors(sql, { search, limit, offset, workspaceId: 1 }),
            sql`SELECT workspace_id, LOWER(LTRIM(BTRIM(entity_key), '@')) AS handle FROM workspace_watchlist WHERE entity_type = 'creator' AND entity_key IS NOT NULL;`.catch(onWs1Err),
            sql`SELECT kf.workspace_id, fci.competitor_id, LOWER(LTRIM(BTRIM(cp.username), '@')) AS handle FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id JOIN competitor_profiles cp ON cp.id = fci.competitor_id;`.catch(onWs1Err),
            sql`SELECT kf.workspace_id, cp.id AS competitor_id, LOWER(LTRIM(BTRIM(cp.username), '@')) AS handle FROM keyword_folders kf JOIN competitor_profiles cp ON cp.source_folder_id = kf.id;`.catch(onWs1Err),
            sql`SELECT wctp.workspace_id, wctp.competitor_id, LOWER(LTRIM(BTRIM(cp.username), '@')) AS handle FROM workspace_creator_tracked_pins wctp LEFT JOIN competitor_profiles cp ON cp.id = wctp.competitor_id;`.catch(onWs1Err)
          ]);
          if (overview?._degraded || competitors?._degraded || ws1ScopeDegraded) {
            const degradedErr = new Error('Creators overview, list, or workspace scope query degraded due to transient DB failure');
            degradedErr.status = 503;
            throw degradedErr;
          }
          const ws1Ids = new Set();
          const ws1Handles = new Set();
          const otherIds = new Set();
          const otherHandles = new Set();
          for (const r of [...(watchLinks || []), ...(fciLinks || []), ...(sourceLinks || []), ...(trackedLinks || [])]) {
            const rWid = Number(r?.workspace_id);
            if (!Number.isInteger(rWid) || rWid <= 0) continue;
            const cid = Number(r?.competitor_id);
            const h = String(r?.handle || '').replace(/^@+/, '').trim().toLowerCase();
            if (rWid === 1) {
              if (Number.isFinite(cid) && cid > 0) ws1Ids.add(cid);
              if (h) ws1Handles.add(h);
            } else {
              if (Number.isFinite(cid) && cid > 0) otherIds.add(cid);
              if (h) otherHandles.add(h);
            }
          }
          const filteredCompetitors = (otherIds.size > 0 || otherHandles.size > 0)
            ? competitors.filter((c) => {
                const cid = Number(c?.id);
                const h = String(c?.username || '').replace(/^@+/, '').trim().toLowerCase();
                const inOther = (Number.isFinite(cid) && otherIds.has(cid)) || (h && otherHandles.has(h));
                const inWs1 = (Number.isFinite(cid) && ws1Ids.has(cid)) || (h && ws1Handles.has(h));
                return !inOther || inWs1;
              })
            : competitors;
          const finalOverview = filteredCompetitors.length !== competitors.length
            ? buildScopedCreatorsOverview(null, filteredCompetitors)
            : overview;
          return { overview: finalOverview, competitors: filteredCompetitors, workspace_id: numericWid };
        }

        let wsScopeDegraded = false;
        const onErr = () => { wsScopeDegraded = true; return []; };
        let watchRows = [];
        let folderRows = [];
        if (folderIdNum !== null) {
          const [linkedRows, sourceRows] = await Promise.all([
            sql`
              SELECT DISTINCT fci.competitor_id, LOWER(TRIM(cp.username)) AS handle
              FROM folder_competitor_items fci
              JOIN keyword_folders kf ON kf.id = fci.folder_id
              JOIN competitor_profiles cp ON cp.id = fci.competitor_id
              WHERE fci.folder_id = ${folderIdNum} AND kf.workspace_id = ${numericWid};
            `.catch(onErr),
            sql`
              SELECT DISTINCT cp.id AS competitor_id, LOWER(TRIM(cp.username)) AS handle
              FROM competitor_profiles cp
              JOIN keyword_folders kf ON kf.id = cp.source_folder_id
              WHERE cp.source_folder_id = ${folderIdNum} AND kf.workspace_id = ${numericWid};
            `.catch(onErr)
          ]);
          folderRows = [...(linkedRows || []), ...(sourceRows || [])];
        } else {
          let sourceRows = [];
          let trackedRows = [];
          [watchRows, folderRows, sourceRows, trackedRows] = await Promise.all([
            sql`SELECT LOWER(TRIM(entity_key)) AS handle FROM workspace_watchlist WHERE workspace_id = ${numericWid} AND entity_type = 'creator' AND entity_key IS NOT NULL;`.catch(onErr),
            sql`SELECT DISTINCT fci.competitor_id, LOWER(TRIM(cp.username)) AS handle FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id JOIN competitor_profiles cp ON cp.id = fci.competitor_id WHERE kf.workspace_id = ${numericWid};`.catch(onErr),
            sql`SELECT DISTINCT cp.id AS competitor_id, LOWER(TRIM(cp.username)) AS handle FROM keyword_folders kf JOIN competitor_profiles cp ON cp.source_folder_id = kf.id WHERE kf.workspace_id = ${numericWid};`.catch(onErr),
            sql`SELECT DISTINCT wctp.competitor_id, LOWER(TRIM(cp.username)) AS handle FROM workspace_creator_tracked_pins wctp LEFT JOIN competitor_profiles cp ON cp.id = wctp.competitor_id WHERE wctp.workspace_id = ${numericWid};`.catch(onErr)
          ]);
          folderRows = [...(folderRows || []), ...(sourceRows || []), ...(trackedRows || [])];
        }

        const allowedHandles = new Set();
        const allowedIds = new Set();
        for (const r of (watchRows || [])) {
          const h = String(r?.handle || '').replace(/^@/, '').trim().toLowerCase();
          if (h) allowedHandles.add(h);
        }
        for (const r of (folderRows || [])) {
          if (r?.competitor_id) allowedIds.add(Number(r.competitor_id));
          const h = String(r?.handle || '').replace(/^@/, '').trim().toLowerCase();
          if (h) allowedHandles.add(h);
        }

        if (wsScopeDegraded && (numericWid > 1 || folderIdNum !== null)) {
          const scopeErr = new Error('Workspace creator scope query failed; failing closed to protect tenant isolation.');
          scopeErr.status = 503;
          throw scopeErr;
        }
        if (allowedIds.size === 0 && allowedHandles.size === 0) {
          return {
            overview: buildScopedCreatorsOverview(null, []),
            competitors: [],
            workspace_id: numericWid,
            workspace_scoped: true
          };
        }

        const allowedIdsArr = Array.from(allowedIds).filter((n) => Number.isFinite(n) && n > 0);
        const allowedHandlesArr = Array.from(allowedHandles);
        const cleanSearch = (search && typeof search === 'string' && search.trim())
          ? escapeSqlWildcards(search.toLowerCase().replace('@', '').trim())
          : null;
        const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;

        const [scopedOverviewRows, scopedCompetitorRows] = await Promise.all([
          sql`
            WITH ws_profiles AS (
              SELECT id, username, is_active, monthly_reach, profile_views, total_pins
              FROM competitor_profiles
              WHERE (id = ANY(${allowedIdsArr}::int[]) OR LOWER(TRIM(username)) = ANY(${allowedHandlesArr}::text[]))
            ),
            top_ws AS (
              SELECT username, monthly_reach FROM ws_profiles WHERE monthly_reach > 0 ORDER BY monthly_reach DESC LIMIT 1
            )
            SELECT
              COUNT(*)::int AS total_scoped_creators,
              COUNT(CASE WHEN is_active = TRUE THEN 1 END)::int AS active_count,
              COUNT(CASE WHEN is_active = FALSE THEN 1 END)::int AS paused_count,
              COALESCE(SUM(monthly_reach), 0)::bigint AS total_audience,
              COALESCE(SUM(profile_views), 0)::bigint AS total_impressions,
              COALESCE(SUM(total_pins), 0)::bigint AS pins_tracked,
              (SELECT username FROM top_ws) AS top_username,
              (SELECT monthly_reach FROM top_ws) AS top_monthly_reach
            FROM ws_profiles;
          `,
          sql`
            SELECT
              id, username, display_name, avatar_url, website_url,
              is_active, tracking_mode, source_folder_id, custom_label,
              monthly_reach, delta_reach_24h, reach_delta_7d,
              profile_views, delta_views_24h, views_delta_7d,
              total_pins, delta_pins_24h, pins_delta_7d,
              total_boards, delta_boards_24h, boards_delta_7d,
              follower_count, activity_status, last_synced_at, updated_at, created_at
            FROM competitor_profiles
            WHERE (id = ANY(${allowedIdsArr}::int[]) OR LOWER(TRIM(username)) = ANY(${allowedHandlesArr}::text[]))
              AND (${searchPattern}::text IS NULL OR LOWER(username) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(display_name, '')) LIKE ${searchPattern} ESCAPE '\\')
            ORDER BY monthly_reach DESC
            LIMIT ${limit} OFFSET ${offset};
          `
        ]);

        const pagedCompetitors = (Array.isArray(scopedCompetitorRows) ? scopedCompetitorRows : [])
          .filter((c) => {
            const handle = String(c?.username || '').replace(/^@/, '').trim().toLowerCase();
            return allowedIds.has(Number(c?.id)) || (handle && allowedHandles.has(handle));
          })
          .map((p) => {
            const mReach = Number(p.monthly_reach || 0);
            const pViews = Number(p.profile_views || 0);
            const clean = sanitizeCreatorProfileWire(p);
            return {
              ...clean,
              handle: `@${p.username}`,
              monthly_reach: mReach,
              delta_reach_24h: sanitizeStoredCeilingDelta(mReach, p.delta_reach_24h),
              reach_delta_7d: sanitizeStoredCeilingDelta(mReach, p.reach_delta_7d),
              profile_views: pViews,
              delta_views_24h: sanitizeStoredCeilingDelta(pViews, p.delta_views_24h),
              views_delta_7d: sanitizeStoredCeilingDelta(pViews, p.views_delta_7d),
              total_pins: Number(p.total_pins || 0),
              delta_pins_24h: Number(p.delta_pins_24h || 0),
              pins_delta_7d: Number(p.pins_delta_7d || 0),
              total_boards: Number(p.total_boards || 0),
              delta_boards_24h: Number(p.delta_boards_24h || 0),
              boards_delta_7d: Number(p.boards_delta_7d || 0),
              follower_count: Number(p.follower_count || 0)
            };
          });

        const overviewRow = Array.isArray(scopedOverviewRows) ? scopedOverviewRows[0] : null;
        return {
          overview: buildScopedCreatorsOverview(overviewRow, pagedCompetitors),
          competitors: pagedCompetitors,
          workspace_id: numericWid,
          workspace_scoped: true
        };
      }, 8000, 30000, {
        forceRefresh: canForceRefresh && (searchParams.get('refresh') === 'true' || searchParams.has('_t'))
      });

      return jsonResponse({ success: true, ...data }, 200, 0);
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
    if (!cleanUser || cleanUser.startsWith('__system_') || RESERVED_PINTEREST_PATHS.has(cleanUser)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid Pinterest creator username is required.' }, 400);
    }
    const [existing] = await sql`
      SELECT id, username, display_name, is_active, avatar_url, website_url
      FROM competitor_profiles
      WHERE LOWER(username) = ${cleanUser}
      LIMIT 1;
    `;
    if (existing?.id) {
      const own = await checkCreatorOwnership(sql, existing.id, numericWid);
      if (!own.ok || Number(own.owned?.otherWorkspaceCount || 0) > 0) {
        if (numericWid > DEFAULT_WORKSPACE_ID) {
          const preserved = await preserveUnownedWs1CreatorIfNeeded(sql, { workspaceId: numericWid, username: cleanUser, competitorId: Number(existing.id) });
          if (preserved.preservedWs1) await invalidateCreatorsCache(DEFAULT_WORKSPACE_ID);
        }
        await enrollCreatorWorkspaceLink(sql, { workspaceId: numericWid, folderId: validatedFolderId, username: cleanUser, competitorId: Number(existing.id) });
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
            is_active: cleanExisting.is_active
          }
        });
      }
    }
    const row = await trackCompetitor(sql, {
      username: cleanUser,
      display_name: body?.display_name,
      is_active: body?.is_active,
      auto_archive_winning: body?.auto_archive_winning,
      tracking_mode: body?.tracking_mode,
      custom_label: body?.custom_label,
      notes: body?.notes,
      workspaceId: numericWid,
      folderId: validatedFolderId,
      is_synced: false,
      fetchLive: false
    });
    await invalidateCreatorsCache(numericWid);
    return jsonResponse({ success: true, competitor: row });
  });

  // 6. DELETE /api/creators
  app.delete('/api/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    if (resolved.target === '') return jsonResponse({ error: 'id or username is required to delete competitor' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const canonicalId = own.owned?.id || resolved.competitorId || null;
    const canonicalUser = normalizePinterestUsername(own.owned?.username || resolved.username) || '';
    try {
      const deleteArg = canonicalId !== null ? canonicalId : canonicalUser;
      const res = await deleteCompetitor(sql, deleteArg, { workspaceId: numericWid });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({
        success: true,
        ...(canonicalId !== null ? { deleted_id: canonicalId } : {}),
        ...(canonicalUser && (canonicalId === null || resolved.username) ? { deleted_username: canonicalUser } : {}),
        purged: Boolean(res?.purged),
        unlinked_only: Boolean(res?.unlinked_only)
      });
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }
  });
}
