/**
 * Cluster Intelligence & Graph Discovery Sub-Router
 * 
 * Handles endpoints for:
 * - /api/overview
 * - /api/seeds, /api/seeds/bulk, /api/seeds/bulk-delete, /api/seeds/import-raw-json
 * - /api/candidates, /api/candidates/delete
 * - /api/workflow/runs, /api/workflow/trigger
 * - /api/recgpt-playbook
 * - /api/cluster-telemetry
 * - /api/guided-search
 * - /api/intersections
 * - /api/crawl, /api/crawl-status
 * - /api/settings/cookie
 * - /api/discovery/typeahead
 */

import {
  getClusterOverviewService,
  getClusterSeedsService,
  createClusterSeedService,
  bulkCreateClusterSeedsService,
  bulkDeleteClusterSeedsService,
  deleteClusterSeedService,
  deleteCandidatesService,
  getCandidatesService,
  getRecgptPlaybookService,
  getClusterTelemetryService,
  getGuidedSearchService,
  getIntersectionsService,
  importRawJsonClusterDataService,
  getDiscoveryTypeaheadService,
  getCrossPillarArbitrageTargets,
  assertClusterSeedInWorkspace
} from '../modules/cluster/service.mjs';

import { getGlobal24hPulseService, synthesizePinBlueprint } from '../modules/pulse/service.mjs';
import { DEFAULT_WORKSPACE_ID, assertFolderInWorkspace } from '../modules/workspaces/service.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../http/github-workflow.mjs';

/**
 * Fast URI discriminator for Cluster & Discovery routes
 */
export function isClusterRoute(pathname) {
  return pathname === '/api/pulse/24h' ||
    pathname === '/api/pulse/blueprint' ||
    pathname === '/api/cluster/arbitrage-convergence' ||
    pathname === '/api/overview' ||
    pathname === '/api/seeds' ||
    pathname.startsWith('/api/seeds/') ||
    pathname === '/api/candidates' ||
    pathname === '/api/candidates/delete' ||
    pathname.startsWith('/api/workflow/') ||
    pathname === '/api/recgpt-playbook' ||
    pathname === '/api/cluster-telemetry' ||
    pathname === '/api/guided-search' ||
    pathname === '/api/intersections' ||
    pathname === '/api/crawl' ||
    pathname === '/api/crawl-status' ||
    pathname === '/api/settings/cookie' ||
    pathname === '/api/discovery/typeahead';
}

/**
 * Main cluster routes handler
 */
export async function handleClusterRoutes({
  pathname,
  method,
  request,
  searchParams,
  env,
  ctx,
  sql,
  workspaceId = DEFAULT_WORKSPACE_ID,
  jsonResponse,
  methodNotAllowedResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  redactSecrets
}) {
  // 0. /api/pulse/24h (Global 24-Hour Algorithmic Pulse & Crossover Matrix)
  if (pathname === '/api/pulse/24h') {
    if (method !== 'GET') {
      return methodNotAllowedResponse('GET, OPTIONS');
    }
    const folderId = searchParams.get('folder_id') || searchParams.get('folderId') || '';
    const windowParam = searchParams.get('window') || '24h';
    const forceRefresh = searchParams.get('force_refresh') === 'true' || searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const minAudience = Number(searchParams.get('min_audience') || searchParams.get('minAudience') || 0);

    try {
      if (folderId && folderId !== 'all') {
        if (!/^\d+$/.test(String(folderId)) || Number(folderId) <= 0) {
          return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
        }
        await assertFolderInWorkspace(sql, Number(folderId), workspaceId);
      }
      const payload = await getGlobal24hPulseService(sql, env, {
        folderId,
        workspaceId,
        window: windowParam,
        forceRefresh,
        minAudience,
        ctx
      });
      return jsonResponse(payload, 200, 10);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      console.error('[Pulse 24h Route Error]', err.message);
      return jsonResponse({
        success: false,
        error: 'PULSE_SERVICE_ERROR',
        message: redactSecrets ? redactSecrets(err.message) : err.message
      }, 500);
    }
  }

  // 0B. /api/pulse/blueprint (One-Click 5-Source Scientific Pin Blueprint)
  if (pathname === '/api/pulse/blueprint') {
    if (method !== 'GET') {
      return methodNotAllowedResponse('GET, OPTIONS');
    }
    const pinId = searchParams.get('pin_id') || searchParams.get('id') || '';
    if (!pinId) {
      return jsonResponse({ success: false, error: 'pin_id query parameter is required' }, 400);
    }
    const folderId = searchParams.get('folder_id') || searchParams.get('folderId') || '';
    const windowParam = searchParams.get('window') || '24h';

    try {
      if (folderId && folderId !== 'all') {
        if (!/^\d+$/.test(String(folderId)) || Number(folderId) <= 0) {
          return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
        }
        await assertFolderInWorkspace(sql, Number(folderId), workspaceId);
      }
      const pulseData = await getGlobal24hPulseService(sql, env, {
        folderId,
        workspaceId,
        window: windowParam,
        ctx
      });
      const blueprint = synthesizePinBlueprint(pinId, pulseData);
      if (!blueprint) {
        return jsonResponse({ success: false, error: 'Blueprint could not be synthesized for this pin' }, 404);
      }
      return jsonResponse({ success: true, blueprint }, 200, 10);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      console.error('[Pulse Blueprint Route Error]', err.message);
      return jsonResponse({
        success: false,
        error: 'PULSE_SERVICE_ERROR',
        message: redactSecrets ? redactSecrets(err.message) : err.message
      }, 500);
    }
  }

  // 0C. /api/cluster/arbitrage-convergence (Cross-Pillar P2P-to-SERP Convergence Engine)
  if (pathname === '/api/cluster/arbitrage-convergence') {
    if (method !== 'GET') {
      return methodNotAllowedResponse('GET, OPTIONS');
    }
    const limit = clampLimit(searchParams.get('limit'), 50, 200);
    const rawOffset = Number(searchParams.get('offset') ?? 0);
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
    const rawMinScore = Number(searchParams.get('min_score') ?? searchParams.get('minScore') ?? 0);
    const minScore = Number.isFinite(rawMinScore) && rawMinScore >= 0 ? rawMinScore : 0;
    const rawMinVel = Number(searchParams.get('min_velocity') ?? searchParams.get('minVelocity') ?? 0);
    const minVelocity = Number.isFinite(rawMinVel) && rawMinVel >= 0 ? rawMinVel : 0;
    const rawMaxAgeStr = searchParams.get('max_domain_age_days') ?? searchParams.get('maxDomainAgeDays');
    const rawMaxAge = rawMaxAgeStr !== null && rawMaxAgeStr !== '' ? Number(rawMaxAgeStr) : null;
    const maxDomainAgeDays = rawMaxAge !== null && Number.isFinite(rawMaxAge) && rawMaxAge >= 0 ? Math.floor(rawMaxAge) : null;
    const seedPinId = searchParams.get('seed_pin_id') ?? searchParams.get('seedPinId') ?? null;

    const options = { limit, offset, minScore, minVelocity, maxDomainAgeDays, seedPinId, searchParams, workspaceId };
    try {
      if (typeof getCrossPillarArbitrageTargets !== 'function') {
        return jsonResponse({ success: true, total: 0, count: 0, limit, offset, targets: [], items: [] }, 200, 30);
      }
      const result = await getCrossPillarArbitrageTargets(sql, options);
      if (!result || result.success === false) {
        return jsonResponse({
          success: false,
          error: 'ARBITRAGE_CONVERGENCE_ERROR',
          message: redactSecrets ? redactSecrets(result?.error || 'Failed to compute arbitrage convergence') : String(result?.error || 'Failed to compute arbitrage convergence')
        }, 500);
      }
      return jsonResponse(result, 200, 30);
    } catch (err) {
      console.error('[Cluster Arbitrage Convergence Route Error]', err?.message || err);
      return jsonResponse({
        success: false,
        error: 'ARBITRAGE_CONVERGENCE_ERROR',
        message: redactSecrets ? redactSecrets(err?.message || String(err)) : String(err)
      }, 500);
    }
  }

  // 1. GET /api/overview
  if (method === 'GET' && pathname === '/api/overview') {
    const cacheKey = buildCanonicalCacheKey('api:overview', { workspace_id: workspaceId });
    const payload = await getCachedOrFetch(cacheKey, async () => {
      return await getClusterOverviewService(sql, { workspaceId });
    }, 30000, 120000);

    return jsonResponse(payload);
  }

  // 2A. POST /api/seeds/bulk [LITERAL MATCH BEFORE BASE]
  if (method === 'POST' && pathname === '/api/seeds/bulk') {
    const body = await request.json().catch(() => ({}));
    const folderId = Number(body.folder_id);
    if (!Number.isInteger(folderId) || folderId <= 0) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric folder_id is required to register cluster seeds.' }, 400);
    }
    try {
      await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }

    const rawSeeds = [];
    if (Array.isArray(body.seeds)) {
      for (const s of body.seeds) {
        const pid = String(s.pin_id || '').trim();
        if (pid && /^\d+$/.test(pid)) {
          rawSeeds.push({
            pin_id: pid,
            label: String(s.label || `Tracked Seed ${pid}`).trim(),
            is_competitor: Boolean(s.is_competitor ?? true)
          });
        }
      }
    } else if (Array.isArray(body.pin_ids)) {
      const isComp = Boolean(body.is_competitor ?? true);
      const prefix = String(body.label_prefix || 'Tracked Seed').trim();
      for (const raw of body.pin_ids) {
        const pid = String(raw || '').trim();
        if (pid && /^\d+$/.test(pid)) {
          rawSeeds.push({
            pin_id: pid,
            label: `${prefix} ${pid}`,
            is_competitor: isComp
          });
        }
      }
    }

    if (rawSeeds.length === 0) {
      return jsonResponse({ error: 'No valid numeric pin IDs provided in payload' }, 400);
    }

    const dedupSeedsMap = new Map();
    for (const s of rawSeeds) {
      if (s?.pin_id) dedupSeedsMap.set(String(s.pin_id), s);
    }
    const uniqueSeeds = Array.from(dedupSeedsMap.values());
    const inserted = await bulkCreateClusterSeedsService(sql, uniqueSeeds, { workspaceId, folderId });

    await invalidateEdgeCache('api:overview');
    await invalidateEdgeCache('api:seeds');
    await invalidateEdgeCache('candidates');
    await invalidateEdgeCache('intersections');
    await invalidateEdgeCache('api:recgpt-playbook');
    await invalidateEdgeCache('api:cluster-telemetry');
    await invalidateEdgeCache('api:guided-search');
    return jsonResponse({ success: true, count: inserted.length, seeds: inserted }, 201);
  }

  // 2B. POST /api/seeds/bulk-delete [LITERAL MATCH BEFORE BASE]
  if (method === 'POST' && pathname === '/api/seeds/bulk-delete') {
    const body = await request.json().catch(() => ({}));
    const pinIds = Array.isArray(body.pin_ids) ? body.pin_ids.map(p => String(p).trim()).filter(Boolean) : [];
    const purgeDatabase = Boolean(body.purge_database ?? true);

    if (pinIds.length === 0) {
      return jsonResponse({ error: 'pin_ids array is required' }, 400);
    }

    try {
      await bulkDeleteClusterSeedsService(sql, { pinIds, purgeDatabase, workspaceId });
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }

    await invalidateEdgeCache('api:overview');
    await invalidateEdgeCache('api:seeds');
    await invalidateEdgeCache('candidates');
    await invalidateEdgeCache('intersections');
    await invalidateEdgeCache('api:recgpt-playbook');
    await invalidateEdgeCache('api:cluster-telemetry');
    await invalidateEdgeCache('api:guided-search');

    return jsonResponse({
      success: true,
      deleted_count: pinIds.length,
      purged_database: purgeDatabase,
      deleted_pin_ids: pinIds
    });
  }

  // 2C. POST /api/seeds/import-raw-json [LITERAL MATCH BEFORE BASE]
  if (method === 'POST' && pathname === '/api/seeds/import-raw-json') {
    const body = await request.json().catch(() => ({}));
    const seedPinId = String(body.seed_pin_id || '').trim();
    let rawJson = body.raw_json;

    if (!seedPinId) {
      return jsonResponse({ error: 'seed_pin_id is required' }, 400);
    }

    try {
      await assertClusterSeedInWorkspace(sql, seedPinId, workspaceId);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }

    let parsedBlocks = [];
    if (typeof rawJson === 'string') {
      try {
        parsedBlocks = [JSON.parse(rawJson)];
      } catch (err) {
        return jsonResponse({ error: 'Invalid JSON payload: ' + err.message }, 400);
      }
    } else if (Array.isArray(rawJson)) {
      parsedBlocks = rawJson;
    } else if (rawJson && typeof rawJson === 'object') {
      parsedBlocks = [rawJson];
    }

    try {
      const res = await importRawJsonClusterDataService(sql, { seedPinId, parsedBlocks });
      await invalidateEdgeCache('api:overview');
      await invalidateEdgeCache('api:seeds');
      await invalidateEdgeCache('candidates');
      await invalidateEdgeCache('intersections');
      await invalidateEdgeCache('api:recgpt-playbook');
      await invalidateEdgeCache('api:cluster-telemetry');
      await invalidateEdgeCache('api:guided-search');
      return jsonResponse({
        success: true,
        candidates_imported: res.candidates_imported,
        capsules_imported: res.capsules_imported,
        authoritative_counts: res.authoritative_counts
      });
    } catch (err) {
      return jsonResponse({ error: err.message }, 400);
    }
  }

  // 2D. Base /api/seeds operations (GET, POST, DELETE)
  if (pathname === '/api/seeds') {
    if (method === 'GET') {
      const cacheKey = buildCanonicalCacheKey('api:seeds', { workspace_id: workspaceId });
      const seeds = await getCachedOrFetch(cacheKey, async () => {
        return await getClusterSeedsService(sql, { workspaceId });
      }, 30000, 120000);

      return jsonResponse(seeds);
    }

    if (method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const pinId = String(body.pin_id || '').trim();
      const label = String(body.label || 'Manual Tracked Seed').trim();
      const isCompetitor = Boolean(body.is_competitor ?? true);
      const folderId = Number(body.folder_id);

      if (!pinId) {
        return jsonResponse({ error: 'pin_id is required' }, 400);
      }
      if (!Number.isInteger(folderId) || folderId <= 0) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric folder_id is required to register a cluster seed.' }, 400);
      }
      try {
        await assertFolderInWorkspace(sql, folderId, workspaceId);
      } catch (err) {
        if (err?.status === 404 || err?.status === 400) {
          return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
        }
        throw err;
      }

      const seed = await createClusterSeedService(sql, { pinId, label, isCompetitor, workspaceId, folderId });
      await invalidateEdgeCache('api:overview');
      await invalidateEdgeCache('api:seeds');
      await invalidateEdgeCache('candidates');
      await invalidateEdgeCache('intersections');
      await invalidateEdgeCache('api:recgpt-playbook');
      await invalidateEdgeCache('api:cluster-telemetry');
      await invalidateEdgeCache('api:guided-search');
      return jsonResponse({ success: true, seed }, 201);
    }

    if (method === 'DELETE') {
      const pinId = searchParams.get('pin_id');
      const purgeData = searchParams.get('purge_data') === 'true' || searchParams.get('purge_database') === 'true';
      if (!pinId) {
        return jsonResponse({ error: 'pin_id query parameter is required' }, 400);
      }
      try {
        await deleteClusterSeedService(sql, { pinId, purgeData, workspaceId });
      } catch (err) {
        if (err?.status === 404 || err?.status === 400) {
          return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
        }
        throw err;
      }
      await invalidateEdgeCache('api:overview');
      await invalidateEdgeCache('api:seeds');
      await invalidateEdgeCache('candidates');
      await invalidateEdgeCache('intersections');
      await invalidateEdgeCache('api:recgpt-playbook');
      await invalidateEdgeCache('api:cluster-telemetry');
      await invalidateEdgeCache('api:guided-search');

      return jsonResponse({ success: true, deleted_pin_id: pinId, purged_database: purgeData });
    }
  }

  // 3A. POST /api/candidates/delete [LITERAL MATCH BEFORE BASE]
  if (method === 'POST' && pathname === '/api/candidates/delete') {
    const body = await request.json().catch(() => ({}));
    const candIds = Array.isArray(body.candidate_pin_ids) ? body.candidate_pin_ids.map(c => String(c).trim()).filter(Boolean) : [];
    const seedPinId = body.seed_pin_id ? String(body.seed_pin_id).trim() : '';

    if (candIds.length === 0) {
      return jsonResponse({ error: 'candidate_pin_ids array is required' }, 400);
    }
    if (!seedPinId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'seed_pin_id is required to delete candidate graph nodes' }, 400);
    }

    try {
      await deleteCandidatesService(sql, { candIds, seedPinId, workspaceId });
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }

    await invalidateEdgeCache('api:overview');
    await invalidateEdgeCache('api:seeds');
    await invalidateEdgeCache('candidates');
    await invalidateEdgeCache('intersections');
    await invalidateEdgeCache('api:recgpt-playbook');
    await invalidateEdgeCache('api:cluster-telemetry');
    await invalidateEdgeCache('api:guided-search');
    return jsonResponse({ success: true, deleted_count: candIds.length });
  }

  // 3B. GET /api/candidates
  if (method === 'GET' && pathname === '/api/candidates') {
    const seedPinId = searchParams.get('seed_pin_id');
    const limit = clampLimit(searchParams.get('limit'), 1000, 1000);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const query = (searchParams.get('q') || '').trim();
    const sort = (searchParams.get('sort') || 'saves').toLowerCase();
    const scope = (searchParams.get('scope') || 'cluster').toLowerCase() === 'all' ? 'all' : 'cluster';

    const cacheKey = buildCanonicalCacheKey('candidates', {
      workspace_id: workspaceId,
      seed_pin_id: seedPinId,
      limit,
      offset,
      q: query,
      sort,
      scope
    });

    try {
      const enriched = await getCachedOrFetch(cacheKey, async () => {
        return await getCandidatesService(sql, { seedPinId, limit, offset, query, sort, scope, workspaceId });
      }, 8000, 30000);

      return jsonResponse(enriched, 200, 8);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }
  }

  // 4. GET /api/workflow/runs (Node.js GitHub API integration)
  if (method === 'GET' && pathname === '/api/workflow/runs') {
    const { authHeader, repo } = resolveGitHubAuth(env);
    const modeFilterRaw = String(searchParams.get('mode') || '').trim().toLowerCase();
    const modeFilter = (modeFilterRaw === 'seed_deep' || modeFilterRaw === 'account_quick') ? modeFilterRaw : '';
    const limit = clampLimit(searchParams.get('limit'), 15, 30);
    const perPage = modeFilter ? 30 : limit;
    try {
      const headers = {
        'User-Agent': 'PAE-Fastify-Engine',
        'Accept': 'application/vnd.github.v3+json'
      };
      if (authHeader) {
        headers['Authorization'] = authHeader;
      }
      const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/related-pins-crawler.yml/runs?per_page=${perPage}`, {
        headers,
        signal: AbortSignal.timeout(10000)
      });
      if (res.ok) {
        const data = await res.json();
        const formatted = (data.workflow_runs || []).map(r => {
          const displayTitle = r.display_title || r.name || 'Related Pins Crawler';
          const inferredMode = /\[account_quick\]/i.test(displayTitle)
            ? 'account_quick'
            : (/\[seed_deep\]/i.test(displayTitle) || r.event === 'schedule' ? 'seed_deep' : 'seed_deep');
          return {
            databaseId: r.id,
            status: r.status,
            conclusion: r.conclusion,
            createdAt: r.created_at,
            url: r.html_url,
            event: r.event,
            mode: inferredMode,
            displayTitle,
            headBranch: r.head_branch
          };
        });
        const filtered = modeFilter ? formatted.filter(r => r.mode === modeFilter) : formatted;
        return jsonResponse(filtered.slice(0, limit));
      }
      if (res?.body) await res.body.cancel().catch(() => {});
      return jsonResponse([]);
    } catch (e) {
      return jsonResponse([]);
    }
  }

  // 5. POST /api/workflow/trigger (Node.js GitHub API dispatch)
  if (method === 'POST' && pathname === '/api/workflow/trigger') {
    const body = await request.json().catch(() => ({}));
    let targetIds = [];
    if (Array.isArray(body.seed_pin_ids) && body.seed_pin_ids.length > 0) {
      targetIds = body.seed_pin_ids.map(s => {
        const m = String(s).match(/\d{10,25}/);
        return m ? m[0] : String(s).trim();
      }).filter(Boolean);
    } else if (body.seed_pin_id) {
      targetIds = String(body.seed_pin_id).split(',').map(s => {
        const m = String(s).match(/\d{10,25}/);
        return m ? m[0] : String(s).trim();
      }).filter(Boolean);
    }
    targetIds = Array.from(new Set(targetIds));
    if (targetIds.length === 0) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'At least one seed_pin_id is required to trigger the related-pins workflow.'
      }, 400);
    }
    try {
      for (const sid of targetIds) {
        await assertClusterSeedInWorkspace(sql, sid, workspaceId);
      }
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }
    const target = targetIds.join(',');
    const maxPages = body.max_pages ? String(body.max_pages).trim() : '60';

    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'related-pins-crawler.yml',
      inputs: {
        mode: 'seed_deep',
        seed_pin_id: target,
        max_pages: maxPages
      }
    });

    if (dRes.ok) {
      return jsonResponse({
        success: true,
        workflow: 'related-pins-crawler.yml',
        mode: 'seed_deep',
        seed_pin_id: target || 'all_queued',
        max_pages: maxPages,
        message: 'Related Pins Crawler (seed_deep) dispatched successfully to GitHub Actions.'
      });
    }
    return jsonResponse({ success: false, error: dRes.error }, dRes.status);
  }

  // 6. GET /api/recgpt-playbook
  if (method === 'GET' && pathname === '/api/recgpt-playbook') {
    const seedPinId = searchParams.get('seed_pin_id');
    const cacheKey = buildCanonicalCacheKey('api:recgpt-playbook', {
      workspace_id: workspaceId,
      seed_pin_id: seedPinId || 'all'
    });

    try {
      const playbookData = await getCachedOrFetch(cacheKey, async () => {
        return await getRecgptPlaybookService(sql, { seedPinId, workspaceId });
      }, 20000, 60000);

      return jsonResponse(playbookData, 200, 20);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }
  }

  // 7. GET /api/cluster-telemetry
  if (method === 'GET' && pathname === '/api/cluster-telemetry') {
    const seedPinIdParam = searchParams.get('seed_pin_id') || '';
    const cacheKey = buildCanonicalCacheKey('api:cluster-telemetry', {
      workspace_id: workspaceId,
      seed_pin_id: seedPinIdParam
    });

    try {
      const telemetryData = await getCachedOrFetch(cacheKey, async () => {
        return await getClusterTelemetryService(sql, { seedPinIdParam, workspaceId });
      }, 20000, 60000);

      return jsonResponse(telemetryData, 200, 20);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }
  }

  // 8. GET /api/guided-search
  if (method === 'GET' && pathname === '/api/guided-search') {
    const seedPinId = searchParams.get('seed_pin_id');
    const cacheKey = buildCanonicalCacheKey('api:guided-search', {
      workspace_id: workspaceId,
      seed_pin_id: seedPinId || 'all'
    });

    try {
      const rows = await getCachedOrFetch(cacheKey, async () => {
        return await getGuidedSearchService(sql, { seedPinId, workspaceId });
      }, 20000, 60000);

      return jsonResponse(rows, 200, 20);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }
  }

  // 9. GET /api/intersections
  if (method === 'GET' && pathname === '/api/intersections') {
    const minOverlap = Number(searchParams.get('min_overlap')) || 2;
    const limit = clampLimit(searchParams.get('limit'), 1000, 1000);

    const cacheKey = buildCanonicalCacheKey('intersections', {
      workspace_id: workspaceId,
      min_overlap: minOverlap,
      limit
    });

    try {
      const enrichedRows = await getCachedOrFetch(cacheKey, async () => {
        return await getIntersectionsService(sql, { minOverlap, limit, workspaceId });
      }, 8000, 30000);

      return jsonResponse(Array.isArray(enrichedRows) ? enrichedRows : [], 200, 8);
    } catch (err) {
      console.error('[Intersections Error]', err.message);
      return jsonResponse([], 200);
    }
  }

  // 10. POST /api/crawl (Serverless trigger info)
  if (method === 'POST' && pathname === '/api/crawl') {
    return jsonResponse({
      status: 'info',
      message: 'Background crawls are executed serverlessly via GitHub Actions. Please trigger the GitHub Actions workflow related-pins-crawler.yml (mode: seed_deep) or run locally with npm run crawl.',
      action_url: 'https://github.com/sayfedin-star/pin-arbitrage-engine/actions'
    });
  }

  // 11. GET /api/crawl-status
  if (method === 'GET' && pathname === '/api/crawl-status') {
    return jsonResponse({
      is_crawling: false,
      mode: 'github_actions_pipeline',
      message: 'Managed in GitHub Actions'
    });
  }

  // 12. GET /api/settings/cookie (Workspace-scoped SSOT; never returns raw cookies)
  if (method === 'GET' && pathname === '/api/settings/cookie') {
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const { resolveActivePinterestCookie } = await import('../modules/workspaces/service.mjs');
    const resolved = await resolveActivePinterestCookie(sql, { workspaceId: numericWid, env })
      .catch(() => ({ hasCookie: false, source: 'none' }));
    const hasCookie = Boolean(resolved?.hasCookie);
    return jsonResponse({
      workspace_id: numericWid,
      has_cookie: hasCookie,
      is_configured: hasCookie,
      preview: hasCookie ? '[CONFIGURED]' : '',
      source: hasCookie ? (resolved.source || 'workspace_settings') : 'none'
    }, 200, -1);
  }

  // 13. POST /api/settings/cookie (Workspace-scoped SSOT; persists exclusively to workspace_settings)
  if (method === 'POST' && pathname === '/api/settings/cookie') {
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const { saveWorkspaceCookie } = await import('../modules/workspaces/service.mjs');
    const body = await request.json().catch(() => ({}));
    if (body?.cookie !== undefined && body?.cookie !== null && typeof body.cookie !== 'string') {
      return jsonResponse({
        success: false,
        error: 'INVALID_COOKIE_TYPE',
        message: 'A valid Pinterest session cookie string (> 10 characters) is required.'
      }, 400, -1);
    }
    const rawCookie = typeof body?.cookie === 'string' ? body.cookie.trim() : '';
    const wsStatus = await saveWorkspaceCookie(sql, numericWid, rawCookie);
    if (typeof invalidateEdgeCache === 'function') {
      await Promise.all([
        'settings',
        'workspaces',
        'keywords',
        'creators',
        ...(numericWid === DEFAULT_WORKSPACE_ID ? ['newborn'] : [])
      ].map((scope) => Promise.resolve(invalidateEdgeCache(scope)).catch(() => {})));
    }
    return jsonResponse({
      success: true,
      workspace_id: numericWid,
      has_cookie: Boolean(wsStatus?.has_cookie),
      is_configured: Boolean(wsStatus?.is_configured),
      preview: wsStatus?.has_cookie ? '[CONFIGURED]' : '',
      source: 'workspace_settings',
      note: `Cookie persisted to workspace ${numericWid} settings.`
    }, 200, -1);
  }

  // 14. GET /api/discovery/typeahead
  if (pathname === '/api/discovery/typeahead') {
    if (method !== 'GET') {
      return methodNotAllowedResponse('GET, OPTIONS');
    }
    const q = searchParams.get('q') || searchParams.get('term') || searchParams.get('query') || '';
    const cleanQ = String(q || '').trim();
    try {
      const result = await getDiscoveryTypeaheadService({ cleanQ });
      return jsonResponse(result);
    } catch (err) {
      return jsonResponse({
        success: false,
        error: 'INTERNAL_ERROR',
        message: redactSecrets ? redactSecrets(err.message) : err.message
      }, 500);
    }
  }

  return null;
}
