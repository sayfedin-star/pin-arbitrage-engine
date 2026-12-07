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
import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { jsonResponse, handleScopedHttpError } from '../http/security-and-response.mjs';
import {
  validateOwnedPruneKeywordIds,
  resolveFolderCreatorLinkInput,
  resolveFolderCreatorUnlinkInput
} from './folders-subroutes-helpers.mjs';
import { registerFolderTrackingSubroutes } from './folders-tracking-routes.mjs';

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
      }, { env, ctx, workspaceId });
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
      const discoveryData = await listFolderCreatorsWithDiscovery(sql, folderId, { vaultScope, workspaceId });
      payload = { success: true, folder_id: folderId, creators: discoveryData.all_creators, vault_scope: vaultScope, totals: discoveryData.totals };
    } else {
      const creators = await listFolderCreators(sql, folderId, { workspaceId });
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
          await unlinkCreatorFromFolder(sql, folderId, resolved.competitorId, { workspaceId });
          await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
          return jsonResponse({ success: true, linked: false, tracked: false, is_tracked: false, folder_id: folderId, competitor_id: resolved.competitorId });
        }
        const linked = await linkCreatorToFolder(sql, folderId, resolved.competitorId, { workspaceId });
        await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
        return jsonResponse({ success: true, linked, folder_id: folderId });
      }
      if (body.action !== undefined && body.action !== null && typeof body.action !== 'string') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'action must be a string.' }, 400);
      }
      const linkOnly = toSafePrimitiveString(body.action).toLowerCase() === 'link';
      const result = await toggleFolderCreatorTracking(sql, folderId, resolved.username, { linkOnly, tracked: body.tracked, workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
      return jsonResponse({ success: true, linked: result.is_tracked, folder_id: folderId, ...result });
    } catch (err) {
      return handleScopedHttpError(err, [400, 404, 409]);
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
    const unlinked = await unlinkCreatorFromFolder(sql, folderId, resolved.competitorId, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
    return jsonResponse({ success: true, unlinked, folder_id: folderId });
  });

  // 8. Folder pinned domains: /api/folders/:id/domains/*
  app.get('/api/folders/:id/domains', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const domains = await listFolderPinnedDomains(sql, own.folderId, { workspaceId });
    return jsonResponse({ success: true, domains, pinned_domains: domains, folder_id: own.folderId });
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
      const pinned = await pinDomainToFolder(sql, own.folderId, body.domain, body.notes || '', { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, own.folderId);
      return jsonResponse({ success: true, pinned, folder_id: own.folderId });
    } catch (err) {
      return handleScopedHttpError(err, [400, 404, 409]);
    }
  });

  app.delete('/api/folders/:id/domains/:domain', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const domain = String(request.params?.domain || '').trim();
    if (!domain) return jsonResponse({ success: false, error: 'domain is required' }, 400);
    const unpinned = await unpinDomainFromFolder(sql, own.folderId, domain, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, own.folderId);
    return jsonResponse({ success: true, unpinned, folder_id: own.folderId });
  });
}
