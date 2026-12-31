/**
 * src/routes/newborn-cluster-routes.mjs
 *
 * Unified Newborn Trends Launchpad, Idea Intelligence & 4-Source Keyword Cluster routes:
 * - `GET / POST /api/newborn/launchpad`
 * - `GET /api/newborn/idea-intelligence`
 * - `POST /api/newborn/cluster/build`
 * - `POST /api/newborn/cluster/enrich` (Zero-VPS-Egress SSOT: Fleet 202 in production)
 * - `POST /api/newborn/cluster/hunt`
 */

import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { enforceIdeaIntelligenceWireBudget, enforceLaunchpadWireBudget } from '../lib/wire-budget-compactors.mjs';
import { dispatchGitHubWorkflow } from '../http/github-workflow.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';
import { normalizeTrendCountry } from '../modules/keywords/trends-service.mjs';
import { resolveEffectiveExecutionMode } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  getNewbornLaunchpadFeed,
  refreshNewbornLaunchpadFeed,
  getNewbornIdeaPageIntelligence
} from '../modules/newborn/launchpad.mjs';
import { buildNewbornKeywordCluster, enrichClusterRemainingVolumes } from '../modules/newborn/cluster-builder.mjs';
import { projectWireNewbornRun } from '../modules/newborn/run-queue-wire.mjs';
import {
  enforceClusterWireBudget,
  getClusterKeywordCounts,
  listClusterKeywordsForWork
} from '../modules/newborn/cluster-keywords-repo.mjs';
import { hasForceRefreshQuery } from '../http/conditional-cache.mjs';
import {
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  checkPinterestCircuitBreaker,
  redactSecrets
} from '../http/security-and-response.mjs';
import { createIdempotencyStore, runWithIdempotency } from '../http/idempotency.mjs';
import {
  bustNewbornMutationCaches,
  buildHuntOverridesFromBody,
  computeEstimatedPinBudget,
  resolveNewbornFolderInput,
  resolveNewbornClusterInput,
  sendDirectModeCircuitBreaker,
  handleNewbornRouteError,
  validateNewbornQueryOwnership
} from './newborn-helpers.mjs';
import {
  validateClusterBuildInputs,
  createClusterBuildRateLimiter
} from './newborn-cluster-guards.mjs';

const MAX_CLUSTER_HUNT_KEYWORDS = 500;
const VALID_CAPSULE_MODES = new Set(['smart_compound', 'raw_capsule']);
const INVALID_COUNTRY_MSG = 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).';
const buildRouterOpts = (env) => ({ env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) });
const strOr = (v, fb = '') => (typeof v === 'string' ? v : fb);
const clusterHuntIdempotencyStore = createIdempotencyStore({ maxEntries: 500, ttlMs: 10 * 60 * 1000 });

async function checkClusterCircuitBreakers(env) {
  const [cbWww, cbTrends] = await Promise.all([
    checkPinterestCircuitBreaker(env, 'www'),
    checkPinterestCircuitBreaker(env, 'trends')
  ]);
  return cbWww?.active ? cbWww : (cbTrends?.active ? cbTrends : null);
}

export function registerNewbornClusterRoutes(app, { dispatchHuntExecution }) {
  const clusterBuildLimiter = createClusterBuildRateLimiter();
  // 1A. GET /api/newborn/launchpad
  app.get('/api/newborn/launchpad', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);

    const rawCountry = searchParams.get('country');
    const country = rawCountry ? normalizeTrendCountry(rawCountry, { defaultCountry: null }) : null;
    if (rawCountry && !country) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: INVALID_COUNTRY_MSG }, 400, -1);

    const cacheKey = buildCanonicalCacheKey(`ws:${workspaceId}:newborn:launchpad`, searchParams);
    const feed = await getCachedOrFetch(
      cacheKey,
      () => getNewbornLaunchpadFeed(sql, {
        country,
        trendType: searchParams.get('trend_type') || searchParams.get('type') || 'growing',
        l1Interest: searchParams.get('l1_interest') || searchParams.get('interest') || 'all',
        moments: searchParams.get('moments') || '',
        age: searchParams.get('age') || '',
        gender: searchParams.get('gender') || '',
        includeTerms: searchParams.get('include_terms') || searchParams.get('includeTerms') || '',
        excludeTerms: searchParams.get('exclude_terms') || searchParams.get('excludeTerms') || '',
        limit: clampLimit(searchParams.get('limit'), 50, 100),
        workspaceId
      }),
      15_000
    );
    return jsonResponse(enforceLaunchpadWireBudget({ success: true, ...feed }), 200, 15);
  });

  // 1B. POST /api/newborn/launchpad
  app.post('/api/newborn/launchpad', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId);
      const rawBodyCountry = body?.country;
      const hasBodyCountry = rawBodyCountry !== undefined && rawBodyCountry !== null && rawBodyCountry !== '';
      const launchpadCountry = hasBodyCountry ? normalizeTrendCountry(rawBodyCountry, { defaultCountry: null }) : null;
      if (hasBodyCountry && !launchpadCountry) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: INVALID_COUNTRY_MSG }, 400, -1);

      const cb = await checkPinterestCircuitBreaker(env, 'trends');
      if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
      const result = await refreshNewbornLaunchpadFeed(sql, {
        country: launchpadCountry,
        trendType: strOr(body?.trend_type ?? body?.type, 'growing') || 'growing',
        l1Interest: strOr(body?.l1_interest ?? body?.interest, 'all') || 'all',
        moments: strOr(body?.moments, ''),
        age: strOr(body?.age, ''),
        gender: strOr(body?.gender, ''),
        includeTerms: strOr(body?.include_terms ?? body?.includeTerms, ''),
        excludeTerms: strOr(body?.exclude_terms ?? body?.excludeTerms, ''),
        limit: Math.max(5, Math.min(100, ((typeof body?.limit === 'number' || typeof body?.limit === 'string') && Number(body.limit)) || 50)),
        workspaceId,
        folderId: folderRow ? folderRow.id : null,
        routerOptions: buildRouterOpts(env),
        env
      });
      await bustNewbornMutationCaches(workspaceId, {
        folderId: folderRow ? folderRow.id : null,
        scopes: ['newborn', 'trends', 'folders'],
        edgePrefixes: ['newborn', 'trends', 'folders']
      });
      return jsonResponse(enforceLaunchpadWireBudget({ success: true, ...result }), 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 2. GET /api/newborn/idea-intelligence
  app.get('/api/newborn/idea-intelligence', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    const q = String(searchParams.get('q') || searchParams.get('term') || searchParams.get('keyword') || '').trim();
    if (q.length > 120 || /https?:\/\//i.test(q) || /[\r\n]/.test(q) || q.split(/\s+/).filter(Boolean).length > 12) {
      return jsonResponse({
        success: true, found: false, skipped_reason: 'query_too_long_or_not_keyword',
        term: q.slice(0, 120), idea_url: null, internal_search_count: 0, formatted_volume: null,
        weekly_change: null, monthly_change: null, yearly_change: null,
        seo_breadcrumbs: [], related_interests: [], ideas_pivots: []
      }, 200, 30);
    }
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: INVALID_COUNTRY_MSG }, 400, -1);

    const forceRefresh = hasForceRefreshQuery(request);
    const cacheKey = buildCanonicalCacheKey(`ws:${workspaceId}:newborn:idea-intelligence`, {
      q: q.toLowerCase(), country, folder_id: searchParams.get('folder_id') || ''
    });
    const result = await getCachedOrFetch(
      cacheKey,
      () => getNewbornIdeaPageIntelligence(q, {
        country, routerOptions: buildRouterOpts(env), env, sql, workspaceId, folderId: searchParams.get('folder_id') || null
      }),
      30_000, 60_000, { forceRefresh }
    );
    return jsonResponse(enforceIdeaIntelligenceWireBudget({ success: true, ...result }), 200, forceRefresh ? 0 : 30);
  });

  // 3A. POST /api/newborn/cluster/build
  app.post('/api/newborn/cluster/build', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId);
      const seedKeyword = toSafePrimitiveString(body?.seed_keyword ?? body?.keyword ?? body?.query).trim();
      if (!seedKeyword) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Provide a non-empty "seed_keyword" to build a keyword cluster.' }, 400, -1);
      const clusterCountry = (body?.country === undefined || body?.country === null || typeof body.country === 'string')
        ? normalizeTrendCountry(body?.country, { defaultCountry: 'US' })
        : null;
      if (!clusterCountry) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: INVALID_COUNTRY_MSG }, 400, -1);
      const rawCapsuleMode = body?.capsule_mode ?? body?.capsuleMode;
      let capsuleMode = null;
      if (rawCapsuleMode !== undefined && rawCapsuleMode !== null && rawCapsuleMode !== '') {
        if (typeof rawCapsuleMode !== 'string') {
          return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'capsule_mode must be a string.' }, 400, -1);
        }
        const normCap = rawCapsuleMode.trim().toLowerCase();
        if (!VALID_CAPSULE_MODES.has(normCap)) {
          return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid capsule_mode "${rawCapsuleMode}". Expected smart_compound or raw_capsule.` }, 400, -1);
        }
        capsuleMode = normCap;
      }
      const buildInputs = validateClusterBuildInputs(body);
      if (!buildInputs.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: buildInputs.message }, 400, -1);
      const cb = await checkClusterCircuitBreakers(env);
      if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
      const rl = clusterBuildLimiter.consume(workspaceId);
      if (!rl.ok) {
        return jsonResponse({
          success: false, error: 'RATE_LIMITED', retry_after: rl.retryAfter,
          message: `Cluster build rate limit exceeded (max ${rl.maxPerWindow} builds per minute per workspace). Retry in ${rl.retryAfter}s.`
        }, 429, -1, { 'Retry-After': String(rl.retryAfter) }, reply);
      }
      const cluster = await buildNewbornKeywordCluster(sql, {
        workspaceId, folderId: folderRow ? folderRow.id : null, verifiedFolder: folderRow, seedKeyword, country: clusterCountry,
        l1Interest: buildInputs.l1Interest,
        includeTerms: buildInputs.includeTerms,
        excludeTerms: buildInputs.excludeTerms,
        enrichLimit: buildInputs.enrichLimit,
        ...(capsuleMode ? { capsuleMode } : {}),
        routerOptions: buildRouterOpts(env),
        env
      });
      await bustNewbornMutationCaches(workspaceId, {
        folderId: folderRow ? folderRow.id : null,
        scopes: ['newborn', 'trends', 'folders'],
        edgePrefixes: ['newborn', 'trends', 'folders']
      });
      return jsonResponse(enforceClusterWireBudget({ success: true, cluster, pin_graph_rules: cluster.pin_graph_rules || null }), 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 3B. POST /api/newborn/cluster/enrich (Fleet 202 default; Direct strictly test/opt-in via resolveEffectiveExecutionMode)
  app.post('/api/newborn/cluster/enrich', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const rawBatchLimit = body?.batch_limit ?? body?.limit;
      const parsedBatchLimit = (rawBatchLimit !== undefined && rawBatchLimit !== null && rawBatchLimit !== '')
        ? parseStrictPositiveInt(rawBatchLimit)
        : null;
      if (rawBatchLimit !== undefined && rawBatchLimit !== null && rawBatchLimit !== '' && parsedBatchLimit === null) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer batch_limit is required.' }, 400, -1);
      }
      const rawExecMode = body?.execution_mode ?? body?.executionMode;
      const execMode = resolveEffectiveExecutionMode({ requestedMode: rawExecMode ?? null, env });

      const rawRetry = Array.isArray(body?.retry_keywords) ? body.retry_keywords : (Array.isArray(body?.retryKeywords) ? body.retryKeywords : null);
      if (rawRetry && rawRetry.some((v) => v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'number')) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'retry_keywords entries must be strings.' }, 400, -1);
      }
      const retryKeywords = rawRetry ? Array.from(new Set(rawRetry.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean))) : null;
      const retryErrorsOnly = Boolean(body?.retry_errors ?? body?.retryErrors);
      const forceRefresh = Boolean(body?.force_refresh ?? body?.forceRefresh ?? retryErrorsOnly);

      const clusterRow = await resolveNewbornClusterInput(sql, body, null, workspaceId, { required: true });
      const country = clusterRow.country || 'US';
      const counts = await getClusterKeywordCounts(sql, { clusterId: clusterRow.id, workspaceId, country });
      const rawTargetedCount = retryKeywords && retryKeywords.length > 0
        ? retryKeywords.length
        : (retryErrorsOnly
          ? (counts.failed || Number(clusterRow.failed_volume_count || 0))
          : (counts.total > 0 ? counts.remaining : Number(clusterRow.remaining_unenriched_count || 0)));
      const targetedCount = parsedBatchLimit !== null ? Math.min(rawTargetedCount, parsedBatchLimit) : rawTargetedCount;

      if (execMode === 'direct') {
        const cb = await checkClusterCircuitBreakers(env);
        if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
        const cluster = await enrichClusterRemainingVolumes(sql, clusterRow.id, {
          workspaceId,
          batchLimit: parsedBatchLimit,
          retryKeywords,
          retryErrorsOnly,
          routerOptions: buildRouterOpts(env),
          env
        });
        await bustNewbornMutationCaches(workspaceId, {
          folderId: clusterRow?.folder_id ?? null,
          scopes: ['newborn', 'trends', 'folders'],
          edgePrefixes: ['newborn', 'trends', 'folders']
        });
        return jsonResponse(enforceClusterWireBudget({
          success: true, execution_mode: 'direct', batch_limit: parsedBatchLimit,
          retry_errors: retryErrorsOnly, retry_keywords_count: retryKeywords ? retryKeywords.length : 0, cluster
        }), 200, -1);
      }

      const ignoredFleetFilters = [
        ...(retryKeywords && retryKeywords.length > 0 ? ['retry_keywords'] : []),
        ...(retryErrorsOnly ? ['retry_errors'] : []),
        ...(parsedBatchLimit !== null ? ['batch_limit'] : [])
      ];
      const fullClusterCount = forceRefresh
        ? (counts.total || Number(clusterRow.keyword_count || 0))
        : (counts.total > 0 ? counts.remaining : Number(clusterRow.remaining_unenriched_count || 0));
      const fleetTargetCount = ignoredFleetFilters.length > 0 ? (fullClusterCount || targetedCount) : targetedCount;

      const overnightGuard = await applyOvernightCollisionGuard(sql, {
        workflowFile: 'taxonomy-harvester.yml', workspaceId, isScoped: true, force: body?.force === true || body?.force === 'true'
      }, reply);
      if (overnightGuard.blocked) return overnightGuard.response;

      const dispatch = await dispatchGitHubWorkflow(env, {
        workflowFile: 'taxonomy-harvester.yml',
        allowPat: true,
        inputs: {
          mode: 'cluster_sync',
          workspace_id: String(workspaceId),
          folder_id: clusterRow.folder_id ? String(clusterRow.folder_id) : '',
          keyword_id: '',
          cluster_id: String(clusterRow.id),
          country: String(country),
          force_refresh: forceRefresh ? 'true' : 'false',
          skip_wakeup: 'false',
          trigger_source: 'manual'
        }
      });
      if (!dispatch.ok) {
        return dispatch.missingToken
          ? jsonResponse({ success: false, error: 'FLEET_DISPATCH_UNCONFIGURED', message: 'GitHub Fleet dispatch requires GITHUB_PAT or GITHUB_TOKEN to be configured on the server.' }, 503, -1)
          : jsonResponse({ success: false, error: dispatch.code || 'DISPATCH_FAILED', message: redactSecrets(dispatch.error || 'Failed to dispatch taxonomy-harvester.yml.') }, dispatch.status || 502, -1);
      }
      return jsonResponse({
        success: true, queued: true, execution_mode: 'fleet', workflow: 'taxonomy-harvester.yml',
        mode: 'cluster_sync', workspace_id: workspaceId, cluster_id: clusterRow.id, country,
        targeted_count: fleetTargetCount, requested_targeted_count: targetedCount, force_refresh: forceRefresh,
        retry_errors: retryErrorsOnly, retry_keywords: retryKeywords ? retryKeywords.slice(0, 50) : [],
        retry_keywords_count: retryKeywords ? retryKeywords.length : 0, batch_limit: parsedBatchLimit,
        fleet_scope: 'full_cluster', ignored_fleet_filters: ignoredFleetFilters
      }, 202, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 3C. POST /api/newborn/cluster/hunt
  app.post('/api/newborn/cluster/hunt', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const clusterRow = await resolveNewbornClusterInput(sql, body, null, workspaceId, { required: false });
      const clusterId = clusterRow ? clusterRow.id : null;
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId, {
        requireEnabled: true,
        fallbackFolderId: clusterRow?.folder_id ?? null
      });
      const effectiveFolderId = folderRow ? folderRow.id : null;
      let rawSelected;
      if (Array.isArray(body?.keywords)) {
        rawSelected = body.keywords;
      } else if (Array.isArray(body?.seed_queries)) {
        rawSelected = body.seed_queries;
      } else if (clusterRow) {
        const allClusterKws = await listClusterKeywordsForWork(sql, {
          clusterId: clusterRow.id, workspaceId, country: clusterRow.country || 'US'
        });
        rawSelected = allClusterKws.length > 0 ? allClusterKws : (Array.isArray(clusterRow.keywords) ? clusterRow.keywords : []);
      } else {
        rawSelected = [];
      }
      const selectedKeywords = Array.from(new Set(
        rawSelected
          .map((k) => toSafePrimitiveString(typeof k === 'string' ? k : (k?.keyword || k?.expanded_term || k?.term)).trim().toLowerCase())
          .filter(Boolean)
      ));
      if (selectedKeywords.length === 0) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Select at least 1 keyword to launch a Cluster Newborn Hunt.' }, 400, -1);
      }
      if (selectedKeywords.length > MAX_CLUSTER_HUNT_KEYWORDS) {
        return jsonResponse({
          success: false, error: 'BAD_REQUEST',
          message: `Maximum ${MAX_CLUSTER_HUNT_KEYWORDS} keywords allowed per Cluster Newborn Hunt (received ${selectedKeywords.length}).`
        }, 400, -1);
      }
      const effectiveBody = effectiveFolderId !== null ? { ...body, folder_id: effectiveFolderId } : { ...body, folder_id: null };
      const clusterOverrides = buildHuntOverridesFromBody(effectiveBody) || undefined;
      const idem = await runWithIdempotency(
        request,
        { workspaceId, scope: 'POST:/api/newborn/cluster/hunt', body, store: clusterHuntIdempotencyStore },
        async () => {
          const outcome = await dispatchHuntExecution({
            sql, workspaceId, env, ctx, reply, body: effectiveBody,
            runType: 'discovery',
            keywordsCount: selectedKeywords.length,
            estimatedPins: (wsSettings) => computeEstimatedPinBudget(effectiveBody, selectedKeywords.length, wsSettings),
            projectRun: projectWireNewbornRun,
            fleetOpts: { seedQueries: selectedKeywords, selectedKeywords, clusterId, settingsOverrides: clusterOverrides, verifiedFolder: folderRow },
            directOpts: { seedQueries: selectedKeywords, clusterId, settingsOverrides: clusterOverrides, verifiedFolder: folderRow },
            fleetErrorMsg: 'Failed to dispatch Fleet Cluster Hunt.',
            extraFields: { cluster_id: clusterId, selected_keywords_count: selectedKeywords.length }
          });
          if (outcome?.body?.run) {
            return { ...outcome, body: { ...outcome.body, run: projectWireNewbornRun(outcome.body.run) } };
          }
          return outcome;
        }
      );
      return jsonResponse(idem.body, idem.status, -1, idem.headers);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });
}
