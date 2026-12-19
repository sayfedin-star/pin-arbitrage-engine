/**
 * src/routes/folders-subroutes.mjs
 *
 * Extracted Campaign Folder entity sub-routes:
 * - Delegates Tracked Pins, Promoted Ads, Pin Graph Seeds & Newborn Inbox to `./folders-tracking-routes.mjs`
 * - Pruning (`/api/folders/:id/prune-pins`)
 * - Creators (`/api/folders/:id/creators*`)
 * - Pinned domains (`/api/folders/:id/domains*`)
 * - Campaign 5-Surface Taxonomy (`/api/folders/:id/taxonomy*`)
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
  getScopedTaxonomyIntelligence,
  getScopedTaxonomyPins
} from '../modules/keywords/scoped-taxonomy-engine.mjs';
import { dispatchOrRunTaxonomySync } from '../../scripts/lib/taxonomy-harvester-core.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../domain/normalizers.mjs';
import { assertKeywordsInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { assertCompetitorInWorkspace } from '../modules/creators/competitors-crud.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';
import {
  enforceArrayWireBudget,
  paginateArraySlice,
  parseCampaignRoomPagination
} from '../lib/wire-budget.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { resolveCreatorTarget } from './creators-route-helpers.mjs';
import {
  collectAliasValues,
  executeTaxonomySyncRoute,
  parseOptionalStrictBoolQuery,
  resolveExplicitStrictId
} from './route-helpers.mjs';
import { registerFolderTrackingSubroutes } from './folders-tracking-routes.mjs';

const badReq = (message) => ({ ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message }, 400) });

function resolveNormalizedOptionalUsername(body, searchParams) {
  const rawVals = collectAliasValues(body, searchParams, ['username', 'account', 'target_account', 'handle']);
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

async function assertOwnedCompetitorMatch(sql, competitorId, expectedUsername, workspaceId) {
  let owned;
  try {
    owned = await assertCompetitorInWorkspace(sql, competitorId, workspaceId);
  } catch (err) {
    if (err?.status === 400 || err?.status === 404) {
      return { ok: false, response: await handleRouteContractError(err, { allowedStatuses: [400, 404, 409] }) };
    }
    throw err;
  }
  if (expectedUsername && normalizePinterestUsername(owned?.username) !== expectedUsername) {
    return badReq('competitor_id does not match username.');
  }
  return { ok: true, competitorId };
}

async function findActiveFolderCreatorByUsername(sql, folderId, workspaceId, username) {
  const [existing] = await sql`
    SELECT cp.id
    FROM folder_competitor_items fci
    JOIN competitor_profiles cp ON cp.id = fci.competitor_id
    WHERE fci.folder_id = ${folderId}
      AND fci.workspace_id = ${workspaceId}
      AND fci.is_active = TRUE
      AND cp.username = ${username}
    LIMIT 1;
  `;
  return existing?.id ? { ok: true, competitorId: Number(existing.id) } : { ok: true, skipped: true };
}

async function validateOwnedPruneKeywordIds(sql, rawKids, workspaceId) {
  if (rawKids === undefined || rawKids === null) return { ok: true, ids: undefined };
  const parsed = parseStrictPositiveIntList(rawKids);
  if (!parsed.ok) return badReq('Valid positive integer keyword_ids array is required');
  try {
    await assertKeywordsInWorkspace(sql, parsed.ids, workspaceId);
  } catch (err) {
    if (err?.status === 400 || err?.status === 404) {
      return { ok: false, response: await handleRouteContractError(err, { allowedStatuses: [400, 404, 409] }) };
    }
    throw err;
  }
  return { ok: true, ids: parsed.ids };
}

async function resolveFolderCreatorLinkInput(sql, body, workspaceId, searchParams = null) {
  const targetRes = resolveCreatorTarget(body, searchParams);
  if (!targetRes.ok) return badReq(targetRes.payload.message);
  if (targetRes.competitorId !== null) {
    const ownedCheck = await assertOwnedCompetitorMatch(sql, targetRes.competitorId, targetRes.username, workspaceId);
    return ownedCheck.ok ? { ok: true, mode: 'id', competitorId: ownedCheck.competitorId } : ownedCheck;
  }
  if (targetRes.username) return { ok: true, mode: 'username', username: targetRes.username };
  return { ok: false, response: jsonResponse({ success: false, error: 'Valid competitor_id or username is required' }, 400) };
}

async function resolveFolderCreatorUnlinkInput(sql, request, { folderId = null, workspaceId = 1 } = {}) {
  const { searchParams } = request.paeApi;
  const body = await request.json().catch(() => ({}));
  const userRes = resolveNormalizedOptionalUsername(body, searchParams);
  if (!userRes.ok) return badReq('Valid Pinterest creator username is required');
  const idRes = resolveExplicitStrictId(body, searchParams, ['competitor_id', 'cid', 'creator_id', 'id'], 'competitor_id');
  if (!idRes.ok) return badReq(idRes.payload.message);
  if (request.params?.cid !== undefined) {
    const rawCid = String(request.params.cid).trim();
    const cid = parseStrictPositiveInt(rawCid);
    if (cid) {
      if (idRes.present && idRes.id !== cid) return badReq('Conflicting competitor_id values supplied.');
      return await assertOwnedCompetitorMatch(sql, cid, userRes.username, workspaceId);
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(rawCid)) {
      return badReq('Valid positive integer competitorId is required');
    }
    const paramUser = normalizePinterestUsername(rawCid.replace(/^serp_/i, ''));
    if (!paramUser) return badReq('Valid positive integer competitorId or Pinterest username is required');
    if (idRes.present) return badReq('Conflicting competitor_id and username values supplied.');
    if (userRes.username && userRes.username !== paramUser) return badReq('Conflicting username values supplied.');
    return await findActiveFolderCreatorByUsername(sql, folderId, workspaceId, paramUser);
  }
  if (idRes.present) return await assertOwnedCompetitorMatch(sql, idRes.id, userRes.username, workspaceId);
  if (userRes.username) return await findActiveFolderCreatorByUsername(sql, folderId, workspaceId, userRes.username);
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
      return { ok: false, response: await handleRouteContractError(err, { allowedStatuses: [400, 404, 409] }) };
    }
  }

  // 4-5B. Tracked pins, Promoted Ads, Pin graph seeds & Newborn Inbox
  registerFolderTrackingSubroutes(app, { invalidateFolderCrossCaches, requireOwnedFolder });

  // 6. POST /api/folders/:id/prune-pins
  app.post('/api/folders/:id/prune-pins', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    const kwCheck = await validateOwnedPruneKeywordIds(sql, body.keyword_ids, workspaceId);
    if (!kwCheck.ok) return kwCheck.response;
    let result;
    try {
      result = await pruneFolderPins(sql, own.folderId, {
        dry_run: body.dry_run,
        keyword_ids: kwCheck.ids,
        scope: body.scope,
        min_days_tracked: body.min_days_tracked,
        max_daily_save_velocity: body.max_daily_save_velocity,
        min_pin_age_days: body.min_pin_age_days
      }, { env, ctx, workspaceId, verifiedFolder: own.folderRow });
    } catch (err) {
      if (err?.status === 409 || err?.code === 'SERP_TOMBSTONE_SHARED') {
        return jsonResponse({ success: false, error: err?.code || 'SERP_TOMBSTONE_SHARED', message: err.message }, 409);
      }
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409] });
    }
    if (!result?.dry_run) await invalidateFolderCrossCaches(workspaceId, own.folderId);
    return jsonResponse(result);
  });

  // 7. Folder creators: /api/folders/:id/creators/*
  app.get('/api/folders/:id/creators', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const withDiscovery = searchParams.get('discovery') !== 'false';
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const vaultScope = searchParams.get('vault_scope') || 'high_signal';
    const surface = searchParams.get('surface') || 'all';
    const role = searchParams.get('role') || 'all';
    const pg = parseCampaignRoomPagination(searchParams, { defaultLimit: 25, maxLimit: 50 });
    try {
      let payload;
      if (withDiscovery) {
        const discoveryData = await listFolderCreatorsWithDiscovery(sql, own.folderId, {
          vaultScope, surface, role, page: pg.page, limit: pg.limit, workspaceId, verifiedFolder: own.folderRow
        });
        payload = {
          success: true, folder_id: own.folderId, creators: discoveryData.creators,
          pagination: discoveryData.pagination, auto_discover_creators: discoveryData.auto_discover_creators,
          vault_scope: vaultScope, totals: discoveryData.totals
        };
      } else {
        const allCreators = await listFolderCreators(sql, own.folderId, { workspaceId, verifiedFolder: own.folderRow });
        const sliced = paginateArraySlice(allCreators, pg);
        payload = {
          success: true, creators: sliced.items, total: sliced.total,
          totals: { total_creators: sliced.total },
          pagination: { page: sliced.page, limit: sliced.limit, total: sliced.total, total_pages: sliced.total_pages },
          folder_id: own.folderId, vault_scope: vaultScope
        };
      }
      const budgeted = enforceArrayWireBudget(payload, {
        listPaths: ['creators'],
        compactSteps: [(p, { truncateText }) => {
          if (Array.isArray(p?.creators)) {
            p.creators = p.creators.map((c) => (c && typeof c === 'object'
              ? { ...c, display_name: truncateText(c.display_name, 80), custom_label: truncateText(c.custom_label, 60), creator_attribution: undefined }
              : c));
          }
        }]
      });
      return jsonResponse(budgeted, 200, refresh ? 0 : 30);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  app.post('/api/folders/:id/creators', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    const resolved = await resolveFolderCreatorLinkInput(sql, body, workspaceId, searchParams);
    if (!resolved.ok) return resolved.response;
    try {
      if (resolved.mode === 'id') {
        if (body.tracked === false) {
          await unlinkCreatorFromFolder(sql, own.folderId, resolved.competitorId, { workspaceId, verifiedFolder: own.folderRow });
          await invalidateFolderCrossCaches(workspaceId, own.folderId, { includeCreators: true });
          return jsonResponse({ success: true, linked: false, tracked: false, is_tracked: false, folder_id: own.folderId, competitor_id: resolved.competitorId });
        }
        const linked = await linkCreatorToFolder(sql, own.folderId, resolved.competitorId, { workspaceId, verifiedFolder: own.folderRow });
        await invalidateFolderCrossCaches(workspaceId, own.folderId, { includeCreators: true });
        return jsonResponse({ success: true, linked, folder_id: own.folderId });
      }
      if (body.action !== undefined && body.action !== null && typeof body.action !== 'string') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'action must be a string.' }, 400);
      }
      const linkOnly = toSafePrimitiveString(body.action).toLowerCase() === 'link';
      const result = await toggleFolderCreatorTracking(sql, own.folderId, resolved.username, { linkOnly, tracked: body.tracked, workspaceId, verifiedFolder: own.folderRow });
      await invalidateFolderCrossCaches(workspaceId, own.folderId, { includeCreators: true });
      return jsonResponse({ success: true, linked: result.is_tracked, folder_id: own.folderId, ...result });
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 422] });
    }
  });

  app.delete('/api/folders/:id/creators/:cid', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const resolved = await resolveFolderCreatorUnlinkInput(sql, request, { folderId: own.folderId, workspaceId });
    if (!resolved.ok) return resolved.response;
    if (resolved.skipped) return jsonResponse({ success: true, unlinked: false, skipped: true, folder_id: own.folderId });
    const unlinked = await unlinkCreatorFromFolder(sql, own.folderId, resolved.competitorId, { workspaceId, verifiedFolder: own.folderRow });
    await invalidateFolderCrossCaches(workspaceId, own.folderId, { includeCreators: true });
    return jsonResponse({ success: true, unlinked, folder_id: own.folderId });
  });

  // 8. Folder pinned domains: /api/folders/:id/domains/*
  app.get('/api/folders/:id/domains', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const pg = parseCampaignRoomPagination(searchParams, { defaultLimit: 25, maxLimit: 50 });
    try {
      const allDomains = await listFolderPinnedDomains(sql, own.folderId, { workspaceId, verifiedFolder: own.folderRow });
      const sliced = paginateArraySlice(allDomains, pg);
      const payload = enforceArrayWireBudget({
        success: true,
        folder_id: own.folderId,
        total: sliced.total,
        pinned_domain_count: sliced.total,
        pagination: { page: sliced.page, limit: sliced.limit, total: sliced.total, total_pages: sliced.total_pages },
        domains: sliced.items,
        pinned_domains: sliced.items
      }, {
        listPaths: ['domains', 'pinned_domains'],
        compactSteps: [(p, { truncateText }) => {
          if (Array.isArray(p?.domains)) {
            p.domains = p.domains.map((d) => (d && typeof d === 'object' ? { ...d, notes: truncateText(d.notes, 80) } : d));
            p.pinned_domains = p.domains;
          }
        }]
      });
      return jsonResponse(payload, 200, 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  app.post('/api/folders/:id/domains', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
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
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 422] });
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
  app.get('/api/folders/:id/taxonomy', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const incRelRes = parseOptionalStrictBoolQuery(searchParams.get('include_related'), 'include_related');
    if (!incRelRes.ok) return incRelRes.response;
    const mainPg = parseCampaignRoomPagination(searchParams, { defaultLimit: 25, maxLimit: 50, limitParamNames: ['limit'], pageParamNames: ['page'] });
    const tabPg = parseCampaignRoomPagination(searchParams, { defaultLimit: 25, maxLimit: 50, limitParamNames: ['tab_limit', 'limit'], pageParamNames: ['tab_page', 'page'] });
    try {
      const payload = await getScopedTaxonomyIntelligence(sql, {
        scope: 'campaign', folderId: own.folderId, workspaceId,
        surface: searchParams.get('surface') || 'all', includeRelated: incRelRes.value,
        tree: searchParams.get('tree') || '', q: searchParams.get('q') || '',
        sort: searchParams.get('sort') || 'velocity', page: mainPg.page, limit: mainPg.limit,
        tab: searchParams.get('tab') || '', tabPage: tabPg.page, tabLimit: tabPg.limit,
        tabSort: searchParams.get('tab_sort') || '', pairsMode: searchParams.get('pairs_mode') || 'pairs',
        refresh, includeAll: searchParams.get('include_all') === 'true', verifiedFolder: own.folderRow
      });
      const budgeted = enforceArrayWireBudget(payload, {
        listPaths: ['tabs.interests.items', 'tabs.pairs.items'],
        auxTrimSteps: [(p) => {
          if (Array.isArray(p?.category_capsules) && p.category_capsules.length > 12) p.category_capsules = p.category_capsules.slice(0, 12);
          if (Array.isArray(p?.tabs?.hierarchy?.roots) && p.tabs.hierarchy.roots.length > 10) p.tabs.hierarchy.roots = p.tabs.hierarchy.roots.slice(0, 10);
        }]
      });
      return jsonResponse(budgeted, 200, refresh ? 0 : 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 422] });
    }
  });

  app.get('/api/folders/:id/taxonomy/pins', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const incRelRes = parseOptionalStrictBoolQuery(searchParams.get('include_related'), 'include_related');
    if (!incRelRes.ok) return incRelRes.response;
    const pg = parseCampaignRoomPagination(searchParams, { defaultLimit: 48, maxLimit: 50 });
    const rawTags = typeof searchParams.getAll === 'function'
      ? searchParams.getAll('tags').flatMap((v) => String(v || '').split(/[|,]+/))
      : String(searchParams.get('tags') || '').split(/[|,]+/);
    try {
      const payload = await getScopedTaxonomyPins(sql, {
        scope: 'campaign', folderId: own.folderId, workspaceId,
        surface: searchParams.get('surface') || 'all', includeRelated: incRelRes.value,
        tags: rawTags.map((s) => s.trim()).filter(Boolean),
        tree: searchParams.get('tree') || '', branch: searchParams.get('branch') || '',
        standalone: searchParams.get('standalone') || '', term: searchParams.get('term') || '',
        mode: searchParams.get('mode') || 'all', page: pg.page, limit: pg.limit,
        offset: searchParams.get('offset'), sort: searchParams.get('sort') || 'velocity',
        refresh, verifiedFolder: own.folderRow
      });
      return jsonResponse(enforceArrayWireBudget(payload, { listPaths: ['pins'] }), 200, refresh ? 0 : 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 422] });
    }
  });

  app.post('/api/folders/:id/taxonomy/sync', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    return executeTaxonomySyncRoute(request, reply, {
      mode: 'campaign_sync',
      folderId: own.folderId,
      dispatchOrRunTaxonomySyncFn: dispatchOrRunTaxonomySync,
      onSuccess: () => invalidateFolderCrossCaches(workspaceId, own.folderId, { includeTaxonomy: true }),
      onError: (err) => handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 422] })
    });
  });
}
