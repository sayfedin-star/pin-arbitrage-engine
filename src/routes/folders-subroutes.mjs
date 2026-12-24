/**
 * src/routes/folders-subroutes.mjs
 *
 * Extracted Campaign Folder entity sub-routes:
 * - Delegates Tracked Pins, Promoted Ads, Pin Graph Seeds & Newborn Inbox to `./folders-tracking-routes.mjs`
 * - Pruning (`/api/folders/:id/prune-pins`)
 * - Creators (`/api/folders/:id/creators*`) with server pagination (`limit`, `offset`, `q`, `sort`, `linked_ids`)
 * - Pinned domains (`/api/folders/:id/domains*` & `/api/folders/:id/pinned-domains`) with server pagination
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
import { normalizeCreatorFilter } from '../modules/keywords/folders-creators-sql.mjs';
import { computeFolderCreatorsTotalsFromRows } from '../modules/keywords/folders-creators-format.mjs';
import { buildCreatorsCsvFilename } from '../modules/creators/competitors-crud-helpers.mjs';
import {
  getScopedTaxonomyIntelligence,
  getScopedTaxonomyPins
} from '../modules/keywords/scoped-taxonomy-engine.mjs';
import { dispatchOrRunTaxonomySync } from '../../scripts/lib/taxonomy-harvester-core.mjs';
import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';
import {
  enforceArrayWireBudget,
  enforceTaxonomyRoomWireBudget,
  parseCampaignRoomPagination
} from '../lib/wire-budget.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { streamCreatorsCsvResponse } from './creators-route-helpers.mjs';
import {
  executeTaxonomySyncRoute,
  parseOptionalStrictBoolQuery
} from './route-helpers.mjs';
import { registerFolderTrackingSubroutes } from './folders-tracking-routes.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { FOLDER_CREATORS_200_SCHEMA, FOLDER_PINNED_DOMAINS_200_SCHEMA } from './schemas/folders-newborn-schemas.mjs';
import { SCOPED_TAXONOMY_200_SCHEMA, SCOPED_TAXONOMY_PINS_200_SCHEMA } from './schemas/keywords-taxonomy-schemas.mjs';
import {
  applyFolderCreatorsWireBudget,
  buildFolderCreatorsCacheKey,
  buildFolderCreatorsIdsPayload,
  buildFolderCreatorsSwrCacheOptions,
  buildFolderPinnedDomainsPayload,
  filterAndSortFolderCreators,
  isFolderCreatorIdsOnlyQuery,
  resolveFolderCreatorLinkInput,
  resolveFolderCreatorUnlinkInput,
  resolveFolderListPagination,
  sliceCollectionWithOffset,
  validateOwnedPruneKeywordIds
} from './folders-subroutes-helpers.mjs';

export function registerFolderEntitySubroutes(app, { invalidateFolderCrossCaches, parseNumericFolderId, folderCreatorsCache = null }) {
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
  app.get('/api/folders/:id/creators', buildOkResponseSchema(FOLDER_CREATORS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const rawFormat = String(searchParams.get('format') || '').trim().toLowerCase();
    const isCsvExport = rawFormat === 'csv' || String(searchParams.get('export') || '').trim().toLowerCase() === 'csv';
    const withDiscovery = searchParams.get('discovery') !== 'false';
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const vaultScope = searchParams.get('vault_scope') || 'high_signal';
    const surface = searchParams.get('surface') || 'all';
    const role = searchParams.get('role') || 'all';
    const filter = normalizeCreatorFilter(searchParams.get('filter') || 'all');
    const q = searchParams.get('q') || searchParams.get('search') || '';
    const sort = searchParams.get('sort') || '';
    const pg = resolveFolderListPagination(searchParams, { defaultLimit: 25, maxLimit: 50 });
    try {
      if (isCsvExport) {
        let cachedLinkedProcessed = null;
        return await streamCreatorsCsvResponse(request, reply, {
          filename: buildCreatorsCsvFilename({ folderId: own.folderId }),
          fetchChunk: async (chunkOffset, chunkLimit) => {
            if (withDiscovery) {
              const res = await listFolderCreatorsWithDiscovery(sql, own.folderId, {
                vaultScope, surface, role, filter, q, sort,
                limit: chunkLimit, offset: chunkOffset,
                workspaceId, verifiedFolder: own.folderRow
              });
              if (res._sql_paged !== true && chunkOffset > 0) return { rows: [], hasMore: false };
              const rows = res._sql_paged === true
                ? (res.creators || [])
                : filterAndSortFolderCreators(res.creators || [], { q, sort, filter });
              const total = Number(res.pagination?.total ?? res.totals?.total_creators ?? rows.length);
              return { rows, hasMore: res._sql_paged === true && (chunkOffset + chunkLimit) < total && rows.length > 0 };
            }
            if (cachedLinkedProcessed === null) {
              const allLinked = await listFolderCreators(sql, own.folderId, { workspaceId, verifiedFolder: own.folderRow });
              cachedLinkedProcessed = filterAndSortFolderCreators(allLinked, { q, sort, filter });
            }
            const slice = cachedLinkedProcessed.slice(chunkOffset, chunkOffset + chunkLimit);
            return {
              rows: slice,
              hasMore: (chunkOffset + slice.length) < cachedLinkedProcessed.length && slice.length > 0
            };
          }
        });
      }
      if (isFolderCreatorIdsOnlyQuery(searchParams)) {
        const linked = await listFolderCreators(sql, own.folderId, { workspaceId, verifiedFolder: own.folderRow });
        return jsonResponse(buildFolderCreatorsIdsPayload(own.folderId, linked), 200, refresh ? 0 : 15);
      }

      const loadFolderCreatorsJsonPayload = async () => {
        let payload;
        if (withDiscovery) {
          const discoveryData = await listFolderCreatorsWithDiscovery(sql, own.folderId, {
            vaultScope, surface, role, filter, q, sort,
            page: pg.page,
            limit: pg.limit,
            offset: pg.offset,
            workspaceId, verifiedFolder: own.folderRow
          });
          const needsFallbackPostProcess = discoveryData._sql_paged !== true
            && Boolean(q.trim() || sort.trim() || filter !== 'all' || !pg.isPageAligned || pg.hasExplicitOffset);
          if (needsFallbackPostProcess) {
            const processed = filterAndSortFolderCreators(discoveryData.creators || [], { q, sort, filter });
            const sliced = sliceCollectionWithOffset(processed, pg);
            payload = {
              success: true, folder_id: own.folderId, creators: sliced.items,
              total: sliced.total, limit: sliced.limit, offset: sliced.offset, has_more: sliced.has_more,
              pagination: {
                page: sliced.page, limit: sliced.limit, offset: sliced.offset,
                total: sliced.total, total_pages: sliced.total_pages, has_more: sliced.has_more
              },
              auto_track_serp_creators: discoveryData.auto_track_serp_creators,
              vault_scope: vaultScope, totals: computeFolderCreatorsTotalsFromRows(processed)
            };
          } else {
            const total = Number(discoveryData.pagination?.total ?? discoveryData.totals?.total_creators ?? discoveryData.creators?.length ?? 0);
            const effLimit = Number(discoveryData.pagination?.limit ?? pg.limit);
            const effOffset = Number(discoveryData.pagination?.offset ?? pg.offset);
            const effPage = Number(discoveryData.pagination?.page ?? pg.page);
            const hasMore = (effOffset + (discoveryData.creators?.length || 0)) < total;
            payload = {
              success: true, folder_id: own.folderId, creators: discoveryData.creators,
              total, limit: effLimit, offset: effOffset, has_more: hasMore,
              pagination: { ...(discoveryData.pagination || { page: effPage, limit: effLimit, total, total_pages: Math.max(1, Math.ceil(total / effLimit)) }), offset: effOffset, has_more: hasMore },
              auto_track_serp_creators: discoveryData.auto_track_serp_creators,
              vault_scope: vaultScope, totals: discoveryData.totals
            };
          }
        } else {
          const allCreators = await listFolderCreators(sql, own.folderId, { workspaceId, verifiedFolder: own.folderRow });
          const processed = filterAndSortFolderCreators(allCreators, { q, sort, filter });
          const sliced = sliceCollectionWithOffset(processed, pg);
          payload = {
            success: true, creators: sliced.items, total: sliced.total,
            limit: sliced.limit, offset: sliced.offset, has_more: sliced.has_more,
            totals: computeFolderCreatorsTotalsFromRows(processed),
            pagination: {
              page: sliced.page, limit: sliced.limit, offset: sliced.offset,
              total: sliced.total, total_pages: sliced.total_pages, has_more: sliced.has_more
            },
            folder_id: own.folderId, vault_scope: vaultScope
          };
        }
        return applyFolderCreatorsWireBudget(payload);
      };

      const cacheKey = buildFolderCreatorsCacheKey(sql, {
        workspaceId,
        folderId: own.folderId,
        withDiscovery,
        vaultScope,
        surface,
        role,
        filter,
        q,
        sort,
        page: pg.page,
        limit: pg.limit,
        offset: pg.offset
      });
      if (folderCreatorsCache && refresh) folderCreatorsCache.delete(cacheKey);
      const budgetedPayload = (!folderCreatorsCache || refresh)
        ? await loadFolderCreatorsJsonPayload()
        : await folderCreatorsCache.getOrFetch(
            cacheKey,
            loadFolderCreatorsJsonPayload,
            buildFolderCreatorsSwrCacheOptions({ wid: workspaceId, folderId: own.folderId, ctx })
          );
      return jsonResponse(budgetedPayload, 200, refresh ? 0 : 30);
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
          await toggleFolderCreatorTracking(sql, own.folderId, resolved.competitorId, { tracked: false, workspaceId, verifiedFolder: own.folderRow });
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

  // 8. Folder pinned domains: /api/folders/:id/domains/* (& /api/folders/:id/pinned-domains alias)
  async function handleListFolderPinnedDomains(request, reply) {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const pg = resolveFolderListPagination(searchParams, { defaultLimit: 25, maxLimit: 50 });
    try {
      const allDomains = await listFolderPinnedDomains(sql, own.folderId, { workspaceId, verifiedFolder: own.folderRow });
      return jsonResponse(buildFolderPinnedDomainsPayload(own.folderId, allDomains, pg), 200, 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  }
  app.get('/api/folders/:id/domains', buildOkResponseSchema(FOLDER_PINNED_DOMAINS_200_SCHEMA), handleListFolderPinnedDomains);
  app.get('/api/folders/:id/pinned-domains', buildOkResponseSchema(FOLDER_PINNED_DOMAINS_200_SCHEMA), handleListFolderPinnedDomains);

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
  app.get('/api/folders/:id/taxonomy', buildOkResponseSchema(SCOPED_TAXONOMY_200_SCHEMA), async (request, reply) => {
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
      const budgeted = enforceTaxonomyRoomWireBudget(payload, {
        tab: searchParams.get('tab') || '',
        pairsMode: searchParams.get('pairs_mode') || 'pairs'
      });
      return jsonResponse(budgeted, 200, refresh ? 0 : 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 422] });
    }
  });

  app.get('/api/folders/:id/taxonomy/pins', buildOkResponseSchema(SCOPED_TAXONOMY_PINS_200_SCHEMA), async (request, reply) => {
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
