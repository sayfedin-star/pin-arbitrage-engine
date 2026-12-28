/**
 * src/routes/pins-related-routes.mjs
 *
 * Canonical Related Pins Routes (100% Zero-VPS-Egress):
 * - `GET /api/pins/:pin_id/related-pins` (server-side sorting, filtering & pagination)
 * - `POST /api/related-pins/extract` (single canonical manual launch endpoint -> HTTP `202`)
 * - `POST /api/pins/:pin_id/related-pins/track` (Campaign OR Personal Watchlist from CGN)
 */

import { assertPinVisibleWithAnchor, queryWorkspaceOwnedPinIds } from '../modules/workspaces/ownership-sql.mjs';
import { parseStrictPositiveInt } from '../lib/validators.mjs';
import { enforceRelatedPinsWireBudget } from '../lib/wire-budget-compactors.mjs';
import {
  assertFolderInWorkspace,
  getWorkspaceSettingsBundle,
  normalizeRelatedPinEngineMode,
  VALID_RELATED_PIN_ENGINE_MODES,
  WORKSPACE_OPERATIONAL_DEFAULTS
} from '../modules/workspaces/context.mjs';
import { invalidateWorkspaceMutation } from '../modules/workspaces/workspace-invalidation.mjs';
import { loadPinRelatedPinsContext } from '../modules/pins/dossier-related.mjs';
import { trackRelatedPinCandidatesBatch } from '../modules/pins/related-pin-tracker.mjs';
import {
  MAX_MANUAL_RELATED_EXTRACT_PINS,
  launchManualRelatedSeedDeep
} from '../modules/related-pins/seed-deep-dispatch.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { resolveGitHubAuth } from '../http/github-workflow.mjs';
import { invalidatePinMutationCaches } from './pins-helpers.mjs';
import { jsonResponse, clampLimit, redactSecrets } from '../http/security-and-response.mjs';
import { isPlainObj, parseStrictPinIdList, resolveEffectiveWorkspaceId, validatePinIdParam } from './route-helpers.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { PIN_RELATED_PINS_200_SCHEMA } from './schemas/creators-related-schemas.mjs';
import { acquireFleetDispatchCooldown } from './fleet-dispatch-cooldown.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';

const INVALID_RELATED_PIN_MSG = 'Pin ID must be a valid numeric Snowflake identifier (10-30 digits).';
const MAX_RELATED_PAGE = 1_000;
const MAX_RELATED_OFFSET = 50_000;
const badReqRes = (message) => jsonResponse({ success: false, error: 'BAD_REQUEST', message }, 400, -1);

function parseBoundedRelatedPagination(searchParams, { defaultLimit = 10, maxLimit = 500 } = {}) {
  const limit = clampLimit(searchParams.get('limit'), defaultLimit, maxLimit);
  const rawOffset = searchParams.get('offset');
  const rawPage = searchParams.get('page');
  const hasOffset = rawOffset !== null && String(rawOffset).trim() !== '';
  const hasPage = rawPage !== null && String(rawPage).trim() !== '';

  let page = 1;
  if (hasPage) {
    const n = Number(String(rawPage).trim());
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_RELATED_PAGE) {
      return { ok: false, message: `page must be an integer between 1 and ${MAX_RELATED_PAGE}.` };
    }
    page = n;
  }

  let offset = (page - 1) * limit;
  if (hasOffset) {
    const n = Number(String(rawOffset).trim());
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_RELATED_OFFSET) {
      return { ok: false, message: `offset must be an integer between 0 and ${MAX_RELATED_OFFSET}.` };
    }
    offset = n;
  } else if (offset > MAX_RELATED_OFFSET) {
    return { ok: false, message: `Pagination offset exceeds maximum allowed (${MAX_RELATED_OFFSET}).` };
  }
  return { ok: true, limit, offset, page };
}

async function readRouteBody(request) {
  if (isPlainObj(request.body)) return request.body;
  return typeof request.json === 'function' ? await request.json().catch(() => ({})) : {};
}

function parseExtractRequestBody(body) {
  let scope = 'explicit';
  if (body?.scope !== undefined && body?.scope !== null && body?.scope !== '') {
    if (typeof body.scope !== 'string') return { ok: false, message: "scope must be 'explicit' or 'watchlist_all'." };
    const clean = body.scope.trim().toLowerCase();
    if (clean !== 'explicit' && clean !== 'watchlist_all') {
      return { ok: false, message: "Invalid scope. Allowed values: 'explicit', 'watchlist_all'." };
    }
    scope = clean;
  }

  let pinIds = [];
  if (scope !== 'watchlist_all') {
    const parsedIds = parseStrictPinIdList(body?.pin_ids, { max: MAX_MANUAL_RELATED_EXTRACT_PINS, min: 1 });
    if (!parsedIds.ok) {
      return {
        ok: false,
        message: parsedIds.exceededMax
          ? `Maximum ${MAX_MANUAL_RELATED_EXTRACT_PINS} pin_ids allowed per request (received ${body.pin_ids.length}).`
          : `pin_ids must be a non-empty array of 1 to ${MAX_MANUAL_RELATED_EXTRACT_PINS} valid numeric Snowflake pin IDs (10-30 digits).`
      };
    }
    pinIds = parsedIds.pinIds;
  }

  const rawFolderId = body?.folder_id ?? body?.folderId ?? null;
  let folderId = null;
  if (rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '') {
    if (typeof rawFolderId !== 'number' && typeof rawFolderId !== 'string') {
      return { ok: false, message: 'Valid positive integer folder_id is required.' };
    }
    folderId = parseStrictPositiveInt(rawFolderId, { allowLeadingZeros: true });
    if (!folderId) return { ok: false, message: 'Valid positive integer folder_id is required.' };
  }

  const defaultMaxPages = WORKSPACE_OPERATIONAL_DEFAULTS.pin_graph_rules.max_pages;
  const rawMaxPages = body?.max_pages ?? body?.maxPages;
  let maxPages = defaultMaxPages;
  if (rawMaxPages !== undefined && rawMaxPages !== null && rawMaxPages !== '') {
    if (typeof rawMaxPages === 'boolean' || (typeof rawMaxPages !== 'number' && typeof rawMaxPages !== 'string')) {
      return { ok: false, message: 'max_pages must be a positive integer between 1 and 200.' };
    }
    const parsedPages = Number(rawMaxPages);
    if (!Number.isFinite(parsedPages) || parsedPages < 1) {
      return { ok: false, message: 'max_pages must be a positive integer between 1 and 200.' };
    }
    maxPages = Math.max(1, Math.min(200, Math.round(parsedPages)));
  }

  const rawForceRecrawl = body?.force_recrawl ?? body?.forceRecrawl ?? body?.force;
  if (rawForceRecrawl !== undefined && rawForceRecrawl !== null && typeof rawForceRecrawl !== 'boolean' && rawForceRecrawl !== 'true' && rawForceRecrawl !== 'false') {
    return { ok: false, message: 'force_recrawl must be a boolean.' };
  }
  const forceRecrawl = rawForceRecrawl === true || rawForceRecrawl === 'true';

  const rawForceOvernight = body?.force_overnight ?? body?.forceOvernight ?? body?.force;
  if (rawForceOvernight !== undefined && rawForceOvernight !== null && typeof rawForceOvernight !== 'boolean' && rawForceOvernight !== 'true' && rawForceOvernight !== 'false') {
    return { ok: false, message: 'force_overnight must be a boolean.' };
  }
  const forceOvernight = rawForceOvernight === true || rawForceOvernight === 'true';

  return { ok: true, scope, pinIds, folderId, maxPages, forceRecrawl, forceOvernight };
}

export function registerPinRelatedRoutes(app) {
  // 1. GET /api/pins/:pin_id/related-pins (100% DB-backed, Zero-VPS-Egress)
  app.get('/api/pins/:pin_id/related-pins', buildOkResponseSchema(PIN_RELATED_PINS_200_SCHEMA), async (request) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const pinCheck = validatePinIdParam(request.params?.pin_id, { cacheSeconds: -1, message: INVALID_RELATED_PIN_MSG });
    if (!pinCheck.ok) return pinCheck.response;
    const { pinId } = pinCheck;

    const rawEngineParam = String(searchParams.get('engine_mode') || '').trim().toLowerCase();
    if (rawEngineParam && !VALID_RELATED_PIN_ENGINE_MODES.includes(rawEngineParam)) {
      return badReqRes(`Invalid engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`);
    }
    const pg = parseBoundedRelatedPagination(searchParams, { defaultLimit: 10, maxLimit: 500 });
    if (!pg.ok) return badReqRes(pg.message);
    try {
      await assertPinVisibleWithAnchor(sql, pinId, effectiveWid);
      const { limit, offset } = pg;
      const [payload, bundle] = await Promise.all([
        loadPinRelatedPinsContext(sql, pinId, {
          workspaceId: effectiveWid,
          limit,
          offset,
          sort: searchParams.get('sort') || 'extracted',
          dir: searchParams.get('dir') || '',
          linkFilter: searchParams.get('link_filter') || searchParams.get('linkFilter') || 'all',
          fresh30d: searchParams.get('fresh_30d') === 'true' || searchParams.get('fresh30d') === 'true',
          trackedOnly: searchParams.get('tracked_only') === 'true' || searchParams.get('trackedOnly') === 'true',
          minAgeDays: searchParams.get('min_age_days') ?? searchParams.get('minAgeDays') ?? null,
          maxAgeDays: searchParams.get('max_age_days') ?? searchParams.get('maxAgeDays') ?? null,
          minSaves: searchParams.get('min_saves') ?? searchParams.get('minSaves') ?? null,
          minRepins: searchParams.get('min_repins') ?? searchParams.get('minRepins') ?? null,
          search: searchParams.get('q') || searchParams.get('search') || ''
        }),
        getWorkspaceSettingsBundle(sql, effectiveWid, { includeCookieEnc: false, env })
      ]);
      const engineMode = normalizeRelatedPinEngineMode(rawEngineParam || bundle?.wsSettings?.pin_graph_rules?.engine_mode, 'seo_pure');
      return jsonResponse(enforceRelatedPinsWireBudget({
        success: true,
        seed_pin_id: pinId,
        engine_mode: engineMode,
        ...payload,
        limit,
        offset,
        related_pins: payload.nodes
      }), 200, 15);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }, err.status, -1);
      }
      throw err;
    }
  });

  // 2. POST /api/related-pins/extract — Canonical Manual Fleet Launch Endpoint (HTTP 202, 100% Zero-VPS-Egress)
  app.post('/api/related-pins/extract', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    const body = await readRouteBody(request);
    const parsed = parseExtractRequestBody(body);
    if (!parsed.ok) return badReqRes(parsed.message);
    const { scope, pinIds, folderId, maxPages, forceRecrawl, forceOvernight } = parsed;

    try {
      let verifiedFolder = null;
      if (folderId !== null) {
        verifiedFolder = await assertFolderInWorkspace(sql, folderId, effectiveWid);
      }
      if (scope === 'explicit' && folderId === null && typeof sql === 'function') {
        if (pinIds.length === 1) {
          await assertPinVisibleWithAnchor(sql, pinIds[0], effectiveWid);
        } else {
          const ownedSet = await queryWorkspaceOwnedPinIds(sql, pinIds, effectiveWid);
          const missingPin = pinIds.find((pid) => !ownedSet.has(pid));
          if (missingPin) {
            return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Pin ${missingPin} not found in current workspace` }, 404, -1);
          }
        }
      }

      const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat: true });
      if (!githubToken || !githubRepo) {
        return jsonResponse({
          success: false,
          error: !githubToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_REPOSITORY_MISSING',
          code: !githubToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_REPOSITORY_MISSING',
          message: !githubToken
            ? 'GITHUB_TOKEN or GITHUB_PAT is required to dispatch Related Pins Fleet (`related-pins-crawler.yml`).'
            : 'Missing GITHUB_REPOSITORY in environment.'
        }, 503, -1);
      }

      const overnightGuard = await applyOvernightCollisionGuard(sql, {
        workflowFile: 'related-pins-crawler.yml',
        workspaceId: effectiveWid,
        isScoped: scope !== 'watchlist_all',
        force: forceOvernight,
        blockAllOvernightStages: scope === 'watchlist_all'
      }, reply);
      if (overnightGuard.blocked) return overnightGuard.response;

      const scopeKey = scope === 'watchlist_all'
        ? `watchlist_all|f:${folderId ?? '-'}`
        : `pins:${pinIds.slice(0, 4).join(',')}|n:${pinIds.length}|f:${folderId ?? '-'}`;
      const cooldown = acquireFleetDispatchCooldown(app, {
        env,
        workspaceId: effectiveWid,
        workflow: 'related-pins-crawler.yml',
        route: 'related_pins_extract',
        scopeKey
      });
      if (!cooldown.ok) return cooldown.send(reply);

      let result;
      try {
        result = await launchManualRelatedSeedDeep(sql, {
          workspaceId: effectiveWid,
          folderId,
          pinIds,
          scope,
          maxPages,
          forceRecrawl,
          sourceType: 'manual',
          env,
          verifiedFolder,
          verifiedPinOwnership: scope === 'explicit'
        });
      } catch (dispErr) {
        cooldown.release();
        throw dispErr;
      }

      if (!result?.ok) {
        cooldown.release();
        return jsonResponse({
          success: false,
          error: result?.error || 'DISPATCH_FAILED',
          ...(result?.code ? { code: result.code } : {}),
          message: redactSecrets(result?.message || 'Failed to dispatch Related Pins Fleet.')
        }, result?.status || 502, -1);
      }

      cooldown.commit();
      invalidateWorkspaceMutation(effectiveWid, {
        ...(folderId ? { folderId } : {}),
        scopes: folderId ? ['pins', 'folders'] : ['pins', 'watchlist']
      });
      return jsonResponse({ success: true, execution_mode: 'fleet', ...result }, 202, -1);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 404 ? 'NOT_FOUND' : (err.status === 409 ? 'CONFLICT' : 'BAD_REQUEST')),
          message: redactSecrets(err.message)
        }, err.status, -1);
      }
      throw err;
    }
  });

  // 3. POST /api/pins/:pin_id/related-pins/track — Zero-IDOR 1-Click & Batch Track (100% CGN, Zero-VPS-Egress)
  app.post('/api/pins/:pin_id/related-pins/track', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const pinId = String(request.params?.pin_id || '').trim();
    const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
    if (!/^\d{10,30}$/.test(pinId)) {
      return jsonResponse({ success: false, error: 'INVALID_PIN_ID', message: INVALID_RELATED_PIN_MSG }, 400, -1);
    }
    const rawBody = await readRouteBody(request);
    const hasBatchList = Array.isArray(rawBody?.candidate_pin_ids) || Array.isArray(rawBody?.pin_ids);
    let candidatePinIds = [];
    if (hasBatchList) {
      candidatePinIds = Array.isArray(rawBody?.candidate_pin_ids) ? rawBody.candidate_pin_ids : rawBody.pin_ids;
    } else {
      const rawCandidate = rawBody?.candidate_pin_id ?? rawBody?.pin_id;
      const single = (typeof rawCandidate === 'string' || typeof rawCandidate === 'number') ? String(rawCandidate).trim() : '';
      if (single) candidatePinIds = [single];
    }
    if (!Array.isArray(candidatePinIds) || candidatePinIds.length === 0 || candidatePinIds.length > 250) {
      return badReqRes('Provide candidate_pin_id or candidate_pin_ids (1 to 250 numeric Snowflake identifiers).');
    }
    if (candidatePinIds.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !/^\d{10,30}$/.test(String(id).trim()))) {
      return badReqRes('candidate_pin_id must be a valid numeric Snowflake identifier (10-30 digits).');
    }

    const rawDest = typeof rawBody?.destination === 'string' ? rawBody.destination.trim().toLowerCase() : '';
    if (rawDest && !['campaign', 'watchlist'].includes(rawDest)) {
      return badReqRes("destination must be 'campaign' or 'watchlist'.");
    }
    const folderId = rawBody?.folder_id ?? rawBody?.folderId ?? null;
    if (rawBody?.watchlist_only !== undefined && rawBody?.watchlist_only !== null && typeof rawBody.watchlist_only !== 'boolean') {
      return badReqRes('watchlist_only must be a boolean.');
    }
    if (rawBody?.add_to_watchlist !== undefined && rawBody?.add_to_watchlist !== null && typeof rawBody.add_to_watchlist !== 'boolean') {
      return badReqRes('add_to_watchlist must be a boolean.');
    }
    const explicitAddToWatchlist = Boolean(rawBody?.add_to_watchlist === true || rawBody?.addToWatchlist === true);
    const watchlistOnly = Boolean(
      rawDest === 'watchlist' || rawBody?.watchlist_only === true || rawBody?.watchlistOnly === true || explicitAddToWatchlist
      || (typeof folderId === 'string' && ['none', 'watchlist', 'watchlist_only'].includes(folderId.trim().toLowerCase()))
    );
    const hasExplicitFolder = folderId !== null && folderId !== undefined && String(folderId).trim() !== '';
    if (!watchlistOnly && !hasExplicitFolder) {
      return badReqRes('Tracking related pins requires a valid target campaign (folder_id) or explicit Personal Watchlist opt-in (watchlist_only: true).');
    }
    try {
      const result = await trackRelatedPinCandidatesBatch({
        sql, seedPinId: pinId, candidatePinIds, folderId, watchlistOnly,
        addToWatchlist: explicitAddToWatchlist, workspaceId: effectiveWid, singleMode: !hasBatchList
      });
      await invalidatePinMutationCaches(pinId, effectiveWid);
      schedulePostCrawlFanout({
        sql, env, ctx, workspaceId: effectiveWid, folderId: result?.folder_id ?? null,
        source: 'related_pins_track',
        scopes: result?.is_watchlisted ? ['pins', 'watchlist', 'domains'] : ['pins', 'folders', 'domains']
      });
      return jsonResponse(result, 200, -1);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) {
        return jsonResponse({ success: false, error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'), message: redactSecrets(err.message) }, err.status, -1);
      }
      throw err;
    }
  });
}
