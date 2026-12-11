/**
 * src/routes/newborn-cluster-routes.mjs
 *
 * Extracted Idea Intelligence & 4-Source Keyword Cluster routes (`< 160 LOC`):
 * - `GET /api/newborn/idea-intelligence`
 * - `POST /api/newborn/cluster/build`
 * - `POST /api/newborn/cluster/enrich`
 * - `POST /api/newborn/cluster/hunt` (aligned with `keyword` / `expanded_term` / `term`)
 */

import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { normalizeTrendCountry } from '../modules/keywords/trends-service.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { getNewbornIdeaPageIntelligence } from '../modules/newborn/launchpad.mjs';
import { buildNewbornKeywordCluster, enrichClusterRemainingVolumes } from '../modules/newborn/cluster-builder.mjs';
import { jsonResponse, checkPinterestCircuitBreaker } from '../http/security-and-response.mjs';
import {
  deepMergePlain,
  buildHuntOverridesFromBody,
  computeEstimatedPinBudget,
  resolveNewbornFolderInput,
  resolveNewbornClusterInput,
  sendDirectModeCircuitBreaker,
  handleNewbornRouteError,
  validateNewbornQueryOwnership
} from './newborn-helpers.mjs';

const MAX_CLUSTER_HUNT_KEYWORDS = 500;
const buildRouterOpts = (env) => ({ env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) });

export function registerNewbornClusterRoutes(app, { dispatchHuntExecution }) {
  // 2. GET /api/newborn/idea-intelligence
  app.get('/api/newborn/idea-intelligence', async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) return jsonResponse({ success: false, error: ownership.error, message: ownership.message }, ownership.status, -1);
    const q = String(searchParams.get('q') || searchParams.get('term') || searchParams.get('keyword') || '').trim();
    if (q.length > 120 || /https?:\/\//i.test(q) || /[\r\n]/.test(q) || q.split(/\s+/).filter(Boolean).length > 12) {
      return jsonResponse({
        success: true, found: false, skipped_reason: 'query_too_long_or_not_keyword',
        term: q.slice(0, 120), idea_url: null, internal_search_count: 0, formatted_volume: '0',
        weekly_change: null, monthly_change: null, yearly_change: null,
        seo_breadcrumbs: [], related_interests: [], ideas_pivots: []
      }, 200, -1);
    }
    const country = normalizeTrendCountry(searchParams.get('country'), { defaultCountry: 'US' });
    if (!country) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400, -1);
    }
    const folderId = searchParams.get('folder_id') || null;
    const result = await getNewbornIdeaPageIntelligence(q, {
      country,
      routerOptions: buildRouterOpts(env),
      env,
      sql,
      workspaceId,
      folderId
    });
    return jsonResponse({ success: true, ...result }, 200, -1);
  });

  // 3A. POST /api/newborn/cluster/build
  app.post('/api/newborn/cluster/build', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId);
      const seedKeyword = toSafePrimitiveString(body?.seed_keyword ?? body?.keyword ?? body?.query).trim();
      if (!seedKeyword) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Provide a non-empty "seed_keyword" to build a keyword cluster.' }, 400, -1);
      const clusterCountry = (body?.country === undefined || body?.country === null || typeof body.country === 'string') ? normalizeTrendCountry(body?.country, { defaultCountry: 'US' }) : null;
      if (!clusterCountry) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' }, 400, -1);
      const cb = await checkPinterestCircuitBreaker(env);
      if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
      const cluster = await buildNewbornKeywordCluster(sql, {
        workspaceId, folderId: folderRow ? folderRow.id : null, verifiedFolder: folderRow, seedKeyword, country: clusterCountry,
        l1Interest: body?.l1_interest ?? body?.interest ?? 'all',
        includeTerms: body?.include_terms ?? body?.includeTerms ?? [],
        excludeTerms: body?.exclude_terms ?? body?.excludeTerms ?? [],
        enrichLimit: body?.enrich_limit ?? body?.enrichLimit ?? 20, routerOptions: buildRouterOpts(env), env
      });
      return jsonResponse({ success: true, cluster, related_pins_status: cluster.related_pins_status }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });

  // 3B. POST /api/newborn/cluster/enrich
  app.post('/api/newborn/cluster/enrich', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const rawBatchLimit = body?.batch_limit ?? body?.limit;
      if (rawBatchLimit !== undefined && rawBatchLimit !== null && rawBatchLimit !== '' && parseStrictPositiveInt(rawBatchLimit) === null) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer batch_limit is required.' }, 400, -1);
      }
      const clusterRow = await resolveNewbornClusterInput(sql, body, null, workspaceId, { required: true });
      const cb = await checkPinterestCircuitBreaker(env);
      if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
      const cluster = await enrichClusterRemainingVolumes(sql, clusterRow.id, {
        workspaceId, batchLimit: rawBatchLimit ?? 40,
        retryKeywords: Array.isArray(body?.retry_keywords) ? body.retry_keywords : (Array.isArray(body?.retryKeywords) ? body.retryKeywords : null),
        retryErrorsOnly: Boolean(body?.retry_errors ?? body?.retryErrors), routerOptions: buildRouterOpts(env), env
      });
      return jsonResponse({ success: true, cluster }, 200, -1);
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
      const rawSelected = Array.isArray(body?.keywords)
        ? body.keywords
        : (Array.isArray(body?.seed_queries)
          ? body.seed_queries
          : (Array.isArray(clusterRow?.keywords) ? clusterRow.keywords : []));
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
          success: false,
          error: 'BAD_REQUEST',
          message: `Maximum ${MAX_CLUSTER_HUNT_KEYWORDS} keywords allowed per Cluster Newborn Hunt (received ${selectedKeywords.length}).`
        }, 400, -1);
      }
      const effectiveBody = effectiveFolderId !== null ? { ...body, folder_id: effectiveFolderId } : { ...body, folder_id: null };
      const baseOverrides = buildHuntOverridesFromBody(effectiveBody, { isSnowball: false }) || {};
      const clusterOverrides = deepMergePlain(baseOverrides, { discovery: { max_queries_per_run: Math.max(selectedKeywords.length, 25) } });
      return await dispatchHuntExecution({
        sql, workspaceId, env, ctx, reply, body: effectiveBody,
        runType: 'discovery',
        keywordsCount: selectedKeywords.length,
        estimatedPins: (wsSettings) => computeEstimatedPinBudget(effectiveBody, selectedKeywords.length, wsSettings),
        defaultShards: selectedKeywords.length,
        fleetOpts: { seedQueries: selectedKeywords, selectedKeywords, clusterId, settingsOverrides: clusterOverrides, verifiedFolder: folderRow },
        directOpts: { seedQueries: selectedKeywords, clusterId, settingsOverrides: clusterOverrides, verifiedFolder: folderRow },
        fleetErrorMsg: 'Failed to dispatch Fleet Cluster Hunt.',
        extraFields: { cluster_id: clusterId, selected_keywords_count: selectedKeywords.length }
      });
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });
}
