/**
 * src/routes/creators-crud-routes.mjs
 * Native Fastify Route Plugin for Creator Hub CRUD, Settings, Rules, Re-Evaluation & Snapshots.
 */

import {
  getCompetitorsOverview, listCompetitors, trackCompetitor, deleteCompetitorSnapshot,
  updateCompetitorStatus, getCompetitorRules, saveCompetitorRules, getQualificationRules,
  updateQualificationRules, deleteCompetitor, sanitizeStoredCeilingDelta, formatMetric
} from '../modules/creators/competitors-crud.mjs';
import { escapeSqlWildcards } from '../utils.mjs';
import { reEvaluateArchivedPins, reEvaluateCompetitorPins } from '../modules/creators/creator-ingest.mjs';
import { getCreatorHubSettings, updateCreatorHubSettings } from '../modules/creators/creator-analytics.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { jsonResponse, clampLimit, buildCanonicalCacheKey, getCachedOrFetch, invalidateEdgeCache } from '../http/security-and-response.mjs';

async function invalidateCreatorsCache(workspaceId) {
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  invalidateFolderCache(null, numericWid);
  await Promise.all([
    'creators', 'folders', 'pinarchive', 'topics', 'settings',
    'domains:leaderboard', 'domains:dossier', `ws:${numericWid}:search:autocomplete`
  ].map((k) => Promise.resolve(invalidateEdgeCache(k)).catch(() => {})));
  await Promise.resolve(invalidateGlobalPulseCache(numericWid)).catch(() => {});
}

function hasRuleFields(body) {
  return Boolean(body && (
    body.tier1_min_saves !== undefined || body.tier2_min_repins !== undefined ||
    body.tier3_max_age_days !== undefined || body.tier3_min_saves !== undefined ||
    body.master_ingest_enabled !== undefined || body.cron_enabled !== undefined
  ));
}

function buildScopedCreatorsOverview(overviewRow, pagedCompetitors) {
  if (overviewRow && overviewRow.total_scoped_creators !== undefined) {
    const total = Number(overviewRow.total_scoped_creators || 0);
    const audience = Number(overviewRow.total_audience || 0);
    const impressions = Number(overviewRow.total_impressions || 0);
    const topUser = overviewRow.top_username ? String(overviewRow.top_username).trim() : '';
    const topReach = Number(overviewRow.top_monthly_reach || 0);
    return {
      tracked_profiles: total, total_scoped_creators: total,
      active_count: Number(overviewRow.active_count || 0), paused_count: Number(overviewRow.paused_count || 0),
      competitor_count: Number(overviewRow.competitor_count || 0), own_count: Number(overviewRow.own_count || 0),
      total_audience: audience, total_impressions: impressions,
      avg_monthly_views: total > 0 ? Math.round(impressions / total) : 0,
      combined_reach: audience, pins_tracked: Number(overviewRow.pins_tracked || 0),
      top_competitor: topUser && topReach > 0 ? { handle: `@${topUser}`, reach: formatMetric(topReach, true) } : null
    };
  }
  const total = pagedCompetitors.length;
  const audience = pagedCompetitors.reduce((sum, c) => sum + Number(c?.monthly_reach || 0), 0);
  const impressions = pagedCompetitors.reduce((sum, c) => sum + Number(c?.profile_views || 0), 0);
  const topCreator = [...pagedCompetitors].filter((c) => Number(c?.monthly_reach || 0) > 0)
    .sort((a, b) => Number(b.monthly_reach || 0) - Number(a.monthly_reach || 0))[0] || null;
  return {
    tracked_profiles: total, total_scoped_creators: total,
    active_count: pagedCompetitors.filter((c) => c?.is_active !== false).length,
    paused_count: pagedCompetitors.filter((c) => c?.is_active === false).length,
    competitor_count: pagedCompetitors.filter((c) => (c?.account_type || 'competitor') === 'competitor').length,
    own_count: pagedCompetitors.filter((c) => c?.account_type === 'own').length,
    total_audience: audience, total_impressions: impressions,
    avg_monthly_views: total > 0 ? Math.round(impressions / total) : 0,
    combined_reach: audience, pins_tracked: pagedCompetitors.reduce((sum, c) => sum + Number(c?.total_pins || 0), 0),
    top_competitor: topCreator ? { handle: `@${topCreator.username}`, reach: formatMetric(topCreator.monthly_reach, true) } : null
  };
}

export async function creatorsCrudRoutesPlugin(app) {
  // 1. GET & POST /api/creators/settings
  app.get('/api/creators/settings', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const settings = await getCreatorHubSettings(sql, { workspaceId: numericWid });
    return jsonResponse({ success: true, settings }, 200, -1);
  });

  app.post('/api/creators/settings', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const body = await request.json().catch(() => ({}));
    const updated = await updateCreatorHubSettings(sql, body, { workspaceId: numericWid });
    await invalidateCreatorsCache(numericWid);
    return jsonResponse({ success: true, settings: updated }, 200, -1);
  });

  // 2. GET & POST /api/creators/rules
  app.get('/api/creators/rules', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const id = searchParams.get('id') || searchParams.get('competitor_id') || searchParams.get('username') || searchParams.get('account');
    try {
      if (id) {
        const result = await getCompetitorRules(sql, id, { workspaceId, requireWorkspaceMembership: true });
        return jsonResponse({ success: true, ...result });
      }
      const rules = await getQualificationRules(sql, { workspaceId, throwOnError: true });
      return jsonResponse({ success: true, rules });
    } catch (err) {
      if (!id) {
        console.error('[Creator Rules Error]', err.message);
        return jsonResponse({
          success: false, error: 'DB_UNAVAILABLE', degraded: true,
          message: 'Creator qualification rules temporarily unavailable while database is waking up. Retry in 3 seconds.'
        }, 503, 0, { 'Retry-After': '3' });
      }
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
    }
  });

  app.post('/api/creators/rules', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const isGlobalPayload = body.scope === 'global' || (!body.competitor_id && (hasRuleFields(body) || body.paused_policy !== undefined));
    const id = body.competitor_id || (!isGlobalPayload ? body.id : null);
    try {
      if (id) {
        const result = await saveCompetitorRules(sql, id, body.rules || body, { workspaceId, requireWorkspaceMembership: true });
        await invalidateCreatorsCache(workspaceId);
        return jsonResponse({ success: true, ...result });
      }
      const rules = await updateQualificationRules(sql, body, { workspaceId });
      await invalidateCreatorsCache(workspaceId);
      return jsonResponse({ success: true, rules });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
    }
  });

  // 3. POST /api/creators/re-evaluate
  app.post('/api/creators/re-evaluate', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const hasOverride = hasRuleFields(body) || Boolean(body?.rules && typeof body.rules === 'object');
    const isGlobalPayload = body.scope === 'global' || (!body.competitor_id && hasOverride);
    const id = body.competitor_id || (!isGlobalPayload ? body.id : null);
    try {
      if (id) {
        const result = await reEvaluateCompetitorPins(sql, id, { workspaceId });
        await invalidateCreatorsCache(workspaceId);
        return jsonResponse({ success: true, ...result });
      }
      const account = searchParams.get('account') || searchParams.get('username') || body.account_username || null;
      const audit = await reEvaluateArchivedPins(sql, hasOverride ? (body.rules || body) : null, account, { workspaceId });
      await invalidateCreatorsCache(workspaceId);
      return jsonResponse({ success: true, ...audit });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
    }
  });

  // 4. POST /api/creators/status
  app.post('/api/creators/status', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json();
    const idOrUser = body.username || body.id || body.competitor_id;
    if (!idOrUser) return jsonResponse({ error: 'id or username is required' }, 400);
    let row;
    try {
      row = await updateCompetitorStatus(sql, idOrUser, body.is_active, { workspaceId });
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }
    await invalidateCreatorsCache(workspaceId);
    return jsonResponse({ success: true, competitor: row });
  });

  // 5. DELETE /api/creators/snapshot
  app.delete('/api/creators/snapshot', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    let snapshotId = searchParams.get('id') || searchParams.get('snapshot_id');
    if (!snapshotId) {
      try {
        const body = await request.json();
        snapshotId = body.snapshot_id || body.id;
      } catch (_) {}
    }
    if (!snapshotId) return jsonResponse({ error: 'snapshot_id is required' }, 400);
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

  // 6. GET /api/creators
  app.get('/api/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const account_type = searchParams.get('account_type') || 'all';
    const search = searchParams.get('search') || '';
    const limit = clampLimit(searchParams.get('limit'), 5000, 5000);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const rawFolderId = searchParams.get('folder_id');
    const folderIdNum = rawFolderId && /^\d+$/.test(rawFolderId.trim()) ? parseInt(rawFolderId.trim(), 10) : null;
    const numericWid = Number(workspaceId) || 1;
    const enforceWorkspaceScope = numericWid > 1 || folderIdNum !== null;

    const cacheKey = buildCanonicalCacheKey('creators', {
      workspaceId: numericWid,
      workspace_scope: enforceWorkspaceScope ? 1 : 0,
      folder_id: folderIdNum || 0,
      account_type, search, limit, offset
    });

    try {
      const canForceRefresh = Boolean(request.authMode === 'api_key' || request.authMode === 'session' || request.authMode === 'dev_bypass');
      const data = await getCachedOrFetch(cacheKey, async () => {
        if (!enforceWorkspaceScope) {
          const [overview, competitors] = await Promise.all([
            getCompetitorsOverview(sql),
            listCompetitors(sql, { account_type, search, limit, offset })
          ]);
          if (overview?._degraded || competitors?._degraded) {
            const degradedErr = new Error('Creators overview or list query degraded due to transient DB failure');
            degradedErr.status = 503;
            throw degradedErr;
          }
          return { overview, competitors, workspace_id: numericWid };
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
          [watchRows, folderRows] = await Promise.all([
            sql`
              SELECT LOWER(TRIM(entity_key)) AS handle
              FROM workspace_watchlist
              WHERE workspace_id = ${numericWid} AND entity_type = 'creator' AND entity_key IS NOT NULL;
            `.catch(onErr),
            sql`
              SELECT DISTINCT fci.competitor_id, LOWER(TRIM(cp.username)) AS handle
              FROM folder_competitor_items fci
              JOIN keyword_folders kf ON kf.id = fci.folder_id
              JOIN competitor_profiles cp ON cp.id = fci.competitor_id
              WHERE kf.workspace_id = ${numericWid};
            `.catch(onErr)
          ]);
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
        const filterAccountType = (account_type && account_type !== 'all') ? account_type : null;

        const [scopedOverviewRows, scopedCompetitorRows] = await Promise.all([
          sql`
            WITH ws_profiles AS (
              SELECT id, username, account_type, is_active, monthly_reach, profile_views, total_pins
              FROM competitor_profiles
              WHERE COALESCE(account_type, 'competitor') <> 'system'
                AND (id = ANY(${allowedIdsArr}::int[]) OR LOWER(TRIM(username)) = ANY(${allowedHandlesArr}::text[]))
            ),
            top_ws AS (
              SELECT username, monthly_reach FROM ws_profiles WHERE monthly_reach > 0 ORDER BY monthly_reach DESC LIMIT 1
            )
            SELECT
              COUNT(*)::int AS total_scoped_creators,
              COUNT(CASE WHEN is_active = TRUE THEN 1 END)::int AS active_count,
              COUNT(CASE WHEN is_active = FALSE THEN 1 END)::int AS paused_count,
              COUNT(CASE WHEN account_type = 'competitor' THEN 1 END)::int AS competitor_count,
              COUNT(CASE WHEN account_type = 'own' THEN 1 END)::int AS own_count,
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
              account_type, is_active, tracking_mode, source_folder_id, custom_label,
              monthly_reach, delta_reach_24h, reach_delta_7d,
              profile_views, delta_views_24h, views_delta_7d,
              total_pins, delta_pins_24h, pins_delta_7d,
              total_boards, delta_boards_24h, boards_delta_7d,
              follower_count, activity_status, last_synced_at, updated_at, created_at
            FROM competitor_profiles
            WHERE COALESCE(account_type, 'competitor') <> 'system'
              AND (id = ANY(${allowedIdsArr}::int[]) OR LOWER(TRIM(username)) = ANY(${allowedHandlesArr}::text[]))
              AND (${filterAccountType}::text IS NULL OR account_type = ${filterAccountType})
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
            return {
              ...p,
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

  // 7. POST /api/creators
  app.post('/api/creators', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const row = await trackCompetitor(sql, body);
    await invalidateCreatorsCache(workspaceId);
    return jsonResponse({ success: true, competitor: row });
  });

  // 8. DELETE /api/creators
  app.delete('/api/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    let id = searchParams.get('id');
    let username = searchParams.get('username');
    if (!id && !username) {
      try {
        const body = await request.json();
        id = body.id || body.competitor_id;
        username = body.username;
      } catch (_) {}
    }
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    try {
      if (username) {
        const cleanUser = String(username).replace(/^@/, '').trim().toLowerCase();
        const res = await deleteCompetitor(sql, cleanUser, { workspaceId: numericWid });
        await invalidateCreatorsCache(numericWid);
        return jsonResponse({ success: true, deleted_username: cleanUser, purged: Boolean(res?.purged), unlinked_only: Boolean(res?.unlinked_only) });
      }
      if (id && !isNaN(Number(id))) {
        const res = await deleteCompetitor(sql, Number(id), { workspaceId: numericWid });
        await invalidateCreatorsCache(numericWid);
        return jsonResponse({ success: true, deleted_id: Number(id), purged: Boolean(res?.purged), unlinked_only: Boolean(res?.unlinked_only) });
      }
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }
    return jsonResponse({ error: 'id or username is required to delete competitor' }, 400);
  });
}
