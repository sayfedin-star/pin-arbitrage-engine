/**
 * src/routes/folders-subroutes.mjs
 *
 * Extracted Campaign Folder entity sub-routes (`< 280 LOC`):
 * - Delegates Tracked Pins, Promoted Ads, Pin Graph Seeds & Newborn Inbox to `./folders-tracking-routes.mjs`
 * - Pruning (`/api/folders/:id/prune-pins`)
 * - Creators (`/api/folders/:id/creators*`)
 * - Pinned domains (`/api/folders/:id/domains*`)
 */

import {
  listFolderCreators,
  listFolderCreatorsWithDiscovery,
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  listFolderPinnedDomains,
  pinDomainToFolder,
  unpinDomainFromFolder,
  pruneFolderPins,
  toggleFolderCreatorTracking
} from '../modules/keywords/folders-crud.mjs';
import {
  getCampaignTaxonomyIntelligence,
  getCampaignTaxonomyPins
} from '../modules/keywords/campaign-taxonomy-service.mjs';
import { dispatchOrRunTaxonomySync } from '../../scripts/lib/taxonomy-harvester-core.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../domain/normalizers.mjs';
import { assertKeywordsInWorkspace } from '../modules/keywords/service.mjs';
import { assertCompetitorInWorkspace } from '../modules/creators/competitors-crud.mjs';
import { assertFolderInWorkspace, getWorkspaceSettings, normalizeTaxonomyInteractiveSyncLimit } from '../modules/workspaces/context.mjs';
import {
  parseStrictPositiveInt,
  parseStrictPositiveIntList
} from '../modules/workspaces/entity-lifecycle.mjs';
import {
  jsonResponse,
  handleScopedHttpError,
  sendPinterestCircuitBreakerResponse
} from '../http/security-and-response.mjs';
import {
  resolveCreatorTarget,
  resolveExplicitStrictId
} from './creators-target-helpers.mjs';
import { registerFolderTrackingSubroutes } from './folders-tracking-routes.mjs';

const badReq = (message) => ({ ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message }, 400) });

function resolveNormalizedOptionalUsername(body, searchParams) {
  const b = (body && typeof body === 'object' && !Array.isArray(body)) ? body : null;
  const rawVals = [];
  for (const k of ['username', 'account', 'target_account', 'handle']) {
    if (b && Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined) rawVals.push(b[k]);
    if (searchParams?.has?.(k)) {
      const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
      for (const v of vals) rawVals.push(v);
    }
  }
  let clean = '';
  for (const raw of rawVals) {
    if (raw === null || typeof raw === 'object' || typeof raw === 'boolean') return { ok: false };
    if (typeof raw === 'string' && raw.trim() === '') return { ok: false };
    const norm = normalizePinterestUsername(String(raw).replace(/^serp_/i, ''));
    if (!norm) return { ok: false };
    if (clean && clean !== norm) return { ok: false };
    clean = norm;
  }
  return { ok: true, username: clean };
}

async function validateOwnedPruneKeywordIds(sql, rawKids, workspaceId) {
  if (rawKids === undefined || rawKids === null) return { ok: true, ids: undefined };
  const parsed = parseStrictPositiveIntList(rawKids);
  if (!parsed.ok) return badReq('Valid positive integer keyword_ids array is required');
  try {
    await assertKeywordsInWorkspace(sql, parsed.ids, workspaceId);
  } catch (err) {
    if (err?.status === 400 || err?.status === 404) return { ok: false, response: handleScopedHttpError(err, [400, 404, 409]) };
    throw err;
  }
  return { ok: true, ids: parsed.ids };
}

async function resolveFolderCreatorLinkInput(sql, body, workspaceId, searchParams = null) {
  const targetRes = resolveCreatorTarget(body, searchParams);
  if (!targetRes.ok) return badReq(targetRes.payload.message);
  if (targetRes.competitorId !== null) {
    let owned;
    try {
      owned = await assertCompetitorInWorkspace(sql, targetRes.competitorId, workspaceId);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) return { ok: false, response: handleScopedHttpError(err, [400, 404, 409]) };
      throw err;
    }
    if (targetRes.username && normalizePinterestUsername(owned?.username) !== targetRes.username) {
      return badReq('competitor_id does not match username.');
    }
    return { ok: true, mode: 'id', competitorId: targetRes.competitorId };
  }
  if (targetRes.username) {
    return { ok: true, mode: 'username', username: targetRes.username };
  }
  return { ok: false, response: jsonResponse({ success: false, error: 'Valid competitor_id or username is required' }, 400) };
}

async function resolveFolderCreatorUnlinkInput(sql, request, { folderId = null, workspaceId = 1 } = {}) {
  const { searchParams } = request.paeApi;
  const body = await request.json().catch(() => ({}));
  const userRes = resolveNormalizedOptionalUsername(body, searchParams);
  if (!userRes.ok) return badReq('Valid Pinterest creator username is required');
  const checkOwnedCid = async (cid) => {
    let owned;
    try {
      owned = await assertCompetitorInWorkspace(sql, cid, workspaceId);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) return { ok: false, response: handleScopedHttpError(err, [400, 404, 409]) };
      throw err;
    }
    if (userRes.username && normalizePinterestUsername(owned?.username) !== userRes.username) {
      return badReq('competitor_id does not match username.');
    }
    return { ok: true, competitorId: cid };
  };
  const idRes = resolveExplicitStrictId(body, searchParams, ['competitor_id', 'cid', 'creator_id', 'id'], 'competitor_id');
  if (!idRes.ok) return badReq(idRes.payload.message);
  if (request.params?.cid !== undefined) {
    const rawCid = String(request.params.cid).trim();
    const cid = parseStrictPositiveInt(rawCid);
    if (cid) {
      if (idRes.present && idRes.id !== cid) return badReq('Conflicting competitor_id values supplied.');
      return await checkOwnedCid(cid);
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(rawCid)) {
      return badReq('Valid positive integer competitorId is required');
    }
    const paramUser = normalizePinterestUsername(rawCid.replace(/^serp_/i, ''));
    if (!paramUser) return badReq('Valid positive integer competitorId or Pinterest username is required');
    if (idRes.present) return badReq('Conflicting competitor_id and username values supplied.');
    if (userRes.username && userRes.username !== paramUser) {
      return badReq('Conflicting username values supplied.');
    }
    const [existing] = await sql`
      SELECT cp.id
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.folder_id = ${folderId}
        AND fci.workspace_id = ${workspaceId}
        AND fci.is_active = TRUE
        AND LOWER(cp.username) = ${paramUser}
      LIMIT 1;
    `;
    return existing?.id ? { ok: true, competitorId: Number(existing.id) } : { ok: true, skipped: true };
  }
  if (idRes.present) {
    return await checkOwnedCid(idRes.id);
  }
  if (userRes.username) {
    const [existing] = await sql`
      SELECT cp.id
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.folder_id = ${folderId}
        AND fci.workspace_id = ${workspaceId}
        AND fci.is_active = TRUE
        AND LOWER(cp.username) = ${userRes.username}
      LIMIT 1;
    `;
    return existing?.id ? { ok: true, competitorId: Number(existing.id) } : { ok: true, skipped: true };
  }
  return { ok: false, response: jsonResponse({ success: false, error: 'Valid creator ID or username is required' }, 400) };
}

export function registerFolderEntitySubroutes(app, { invalidateFolderCrossCaches, parseNumericFolderId }) {
  async function requireOwnedFolder(sql, rawId, workspaceId) {
    const folderId = parseNumericFolderId(rawId);
    if (!folderId) return { ok: false, response: jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400) };
    try {
      const folderRow = await assertFolderInWorkspace(sql, folderId, workspaceId);
      return { ok: true, folderId, folderRow };
    } catch (err) {
      return { ok: false, response: handleScopedHttpError(err, [400, 404, 409]) };
    }
  }

  // 4-5B. Tracked pins, Promoted Ads, Pin graph seeds & Newborn Inbox
  registerFolderTrackingSubroutes(app, { invalidateFolderCrossCaches, requireOwnedFolder });

  // 6. POST /api/folders/:id/prune-pins
  app.post('/api/folders/:id/prune-pins', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const { folderId } = own;
    const body = await request.json().catch(() => ({}));
    const rawPruneKids = body.keyword_ids !== undefined ? body.keyword_ids : body.keywordIds;
    const kwCheck = await validateOwnedPruneKeywordIds(sql, rawPruneKids, workspaceId);
    if (!kwCheck.ok) return kwCheck.response;
    let result;
    try {
      result = await pruneFolderPins(sql, folderId, {
        dry_run: body.dry_run, dryRun: body.dryRun,
        keyword_ids: kwCheck.ids, keywordIds: kwCheck.ids,
        scope: body.scope,
        min_folder_age_days: body.min_folder_age_days, minFolderAgeDays: body.minFolderAgeDays,
        min_pin_age_days: body.min_pin_age_days, minPinAgeDays: body.minPinAgeDays,
        max_saves: body.max_saves, maxSaves: body.maxSaves,
        max_repins: body.max_repins, maxRepins: body.maxRepins,
        skip_rising_velocity: body.skip_rising_velocity, skipRisingVelocity: body.skipRisingVelocity
      }, { env, ctx, workspaceId, verifiedFolder: own.folderRow });
    } catch (err) {
      if (err?.status === 409 || err?.code === 'SERP_TOMBSTONE_SHARED') {
        return jsonResponse({ success: false, error: err?.code || 'SERP_TOMBSTONE_SHARED', message: err.message }, 409);
      }
      return handleScopedHttpError(err, [400, 404, 409]);
    }
    if (!result?.dry_run) await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse(result);
  });

  // 7. Folder creators: /api/folders/:id/creators/*
  app.get('/api/folders/:id/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const { folderId } = own;
    const withDiscovery = searchParams.get('discovery') !== 'false';
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const vaultScope = searchParams.get('vault_scope') || 'high_signal';
    let payload;
    if (withDiscovery) {
      const discoveryData = await listFolderCreatorsWithDiscovery(sql, folderId, { vaultScope, workspaceId, verifiedFolder: own.folderRow });
      payload = { success: true, folder_id: folderId, creators: discoveryData.all_creators, vault_scope: vaultScope, totals: discoveryData.totals };
    } else {
      const creators = await listFolderCreators(sql, folderId, { workspaceId, verifiedFolder: own.folderRow });
      payload = { success: true, creators, folder_id: folderId, vault_scope: vaultScope };
    }
    return jsonResponse(payload, 200, refresh ? 0 : 30);
  });

  app.post('/api/folders/:id/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const { folderId } = own;
    const body = await request.json().catch(() => ({}));
    const resolved = await resolveFolderCreatorLinkInput(sql, body, workspaceId, searchParams);
    if (!resolved.ok) return resolved.response;
    try {
      if (resolved.mode === 'id') {
        if (body.tracked === false) {
          await unlinkCreatorFromFolder(sql, folderId, resolved.competitorId, { workspaceId, verifiedFolder: own.folderRow });
          await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
          return jsonResponse({ success: true, linked: false, tracked: false, is_tracked: false, folder_id: folderId, competitor_id: resolved.competitorId });
        }
        const linked = await linkCreatorToFolder(sql, folderId, resolved.competitorId, { workspaceId, verifiedFolder: own.folderRow });
        await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
        return jsonResponse({ success: true, linked, folder_id: folderId });
      }
      if (body.action !== undefined && body.action !== null && typeof body.action !== 'string') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'action must be a string.' }, 400);
      }
      const linkOnly = toSafePrimitiveString(body.action).toLowerCase() === 'link';
      const result = await toggleFolderCreatorTracking(sql, folderId, resolved.username, { linkOnly, tracked: body.tracked, workspaceId, verifiedFolder: own.folderRow });
      await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
      return jsonResponse({ success: true, linked: result.is_tracked, folder_id: folderId, ...result });
    } catch (err) {
      return handleScopedHttpError(err, [400, 404, 409, 422]);
    }
  });

  app.delete('/api/folders/:id/creators/:cid', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const { folderId } = own;
    const resolved = await resolveFolderCreatorUnlinkInput(sql, request, { folderId, workspaceId });
    if (!resolved.ok) return resolved.response;
    if (resolved.skipped) return jsonResponse({ success: true, unlinked: false, skipped: true, folder_id: folderId });
    const unlinked = await unlinkCreatorFromFolder(sql, folderId, resolved.competitorId, { workspaceId, verifiedFolder: own.folderRow });
    await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
    return jsonResponse({ success: true, unlinked, folder_id: folderId });
  });

  // 8. Folder pinned domains: /api/folders/:id/domains/*
  app.get('/api/folders/:id/domains', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const domains = await listFolderPinnedDomains(sql, own.folderId, { workspaceId, verifiedFolder: own.folderRow });
    return jsonResponse({ success: true, domains, pinned_domains: domains, folder_id: own.folderId }, 200, 15);
  });

  app.post('/api/folders/:id/domains', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    if (!body.domain || typeof body.domain !== 'string') return jsonResponse({ success: false, error: 'domain is required' }, 400);
    if (body.notes !== undefined && body.notes !== null && typeof body.notes !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'notes must be a string' }, 400);
    }
    try {
      const pinned = await pinDomainToFolder(sql, own.folderId, body.domain, body.notes || '', { workspaceId, verifiedFolder: own.folderRow });
      await invalidateFolderCrossCaches(workspaceId, own.folderId);
      return jsonResponse({ success: true, pinned, folder_id: own.folderId });
    } catch (err) {
      return handleScopedHttpError(err, [400, 404, 409, 422]);
    }
  });

  app.delete('/api/folders/:id/domains/:domain', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const domain = String(request.params?.domain || '').trim();
    if (!domain) return jsonResponse({ success: false, error: 'domain is required' }, 400);
    const unpinned = await unpinDomainFromFolder(sql, own.folderId, domain, { workspaceId, verifiedFolder: own.folderRow });
    await invalidateFolderCrossCaches(workspaceId, own.folderId);
    return jsonResponse({ success: true, unpinned, folder_id: own.folderId });
  });

  // 9. Campaign 5-Surface Taxonomy & Intelligence Engine: /api/folders/:id/taxonomy*
  const parseOptionalBoolStrict = (v, paramName = 'include_related') => {
    if (v === null || v === undefined || v === '') return { ok: true, value: null };
    const s = String(v).trim().toLowerCase();
    if (s === 'true' || s === '1') return { ok: true, value: true };
    if (s === 'false' || s === '0') return { ok: true, value: false };
    return {
      ok: false,
      response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Invalid ${paramName} value "${String(v)}". Expected true or false.` }, 400)
    };
  };

  app.get('/api/folders/:id/taxonomy', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const includeAll = searchParams.get('include_all') === 'true';
    const incRelRes = parseOptionalBoolStrict(searchParams.get('include_related'), 'include_related');
    if (!incRelRes.ok) return incRelRes.response;
    try {
      const payload = await getCampaignTaxonomyIntelligence(sql, own.folderId, {
        workspaceId,
        surface: searchParams.get('surface') || 'all',
        includeRelated: incRelRes.value,
        tree: searchParams.get('tree') || '',
        q: searchParams.get('q') || '',
        sort: searchParams.get('sort') || 'velocity',
        page: searchParams.get('page') || 1,
        limit: searchParams.get('limit') || 25,
        tab: searchParams.get('tab') || '',
        tabPage: searchParams.get('tab_page') || 1,
        tabLimit: searchParams.get('tab_limit') || 25,
        tabSort: searchParams.get('tab_sort') || '',
        pairsMode: searchParams.get('pairs_mode') || 'pairs',
        refresh,
        includeAll,
        verifiedFolder: own.folderRow
      });
      return jsonResponse(payload, 200, refresh ? 0 : 15);
    } catch (err) {
      return handleScopedHttpError(err, [400, 404, 409, 422]);
    }
  });

  app.get('/api/folders/:id/taxonomy/pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const incRelRes = parseOptionalBoolStrict(searchParams.get('include_related'), 'include_related');
    if (!incRelRes.ok) return incRelRes.response;
    const rawTags = typeof searchParams.getAll === 'function'
      ? searchParams.getAll('tags').flatMap((v) => String(v || '').split(/[|,]+/))
      : String(searchParams.get('tags') || '').split(/[|,]+/);
    try {
      const payload = await getCampaignTaxonomyPins(sql, own.folderId, {
        workspaceId,
        surface: searchParams.get('surface') || 'all',
        includeRelated: incRelRes.value,
        tags: rawTags.map((s) => s.trim()).filter(Boolean),
        tree: searchParams.get('tree') || '',
        branch: searchParams.get('branch') || '',
        standalone: searchParams.get('standalone') || '',
        term: searchParams.get('term') || '',
        mode: searchParams.get('mode') || 'all',
        page: searchParams.get('page') || 1,
        limit: searchParams.get('limit') || 48,
        offset: searchParams.get('offset'),
        sort: searchParams.get('sort') || 'velocity',
        refresh,
        verifiedFolder: own.folderRow
      });
      return jsonResponse(payload, 200, refresh ? 0 : 15);
    } catch (err) {
      return handleScopedHttpError(err, [400, 404, 409, 422]);
    }
  });

  app.post('/api/folders/:id/taxonomy/sync', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    try {
      const wsSettings = await getWorkspaceSettings(sql, workspaceId);
      const interactiveCap = normalizeTaxonomyInteractiveSyncLimit(wsSettings?.taxonomy_interactive_sync_limit, 5000);
      const effectiveBody = (body && typeof body === 'object' && !Array.isArray(body) && body.max_terms === undefined && body.maxTerms === undefined)
        ? { ...body, max_terms: interactiveCap }
        : body;
      const res = await dispatchOrRunTaxonomySync(sql, {
        mode: 'campaign_sync',
        workspaceId,
        folderId: own.folderId,
        body: effectiveBody,
        env,
        directMaxTermsCap: interactiveCap
      });
      if (res.circuitBreaker) return sendPinterestCircuitBreakerResponse(res.circuitBreaker, reply);
      if (res.status === 200) await invalidateFolderCrossCaches(workspaceId, own.folderId, { includeTaxonomy: true });
      return jsonResponse(res.payload, res.status, -1);
    } catch (err) {
      return handleScopedHttpError(err, [400, 404, 409, 422]);
    }
  });
}
