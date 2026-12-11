/**
 * src/routes/creators-route-helpers.mjs
 *
 * Shared helpers for `src/routes/creators-*.mjs` route plugins.
 */

import { isCreatorFolderMetadataPaused } from '../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, resolveActivePinterestCookie } from '../modules/workspaces/context.mjs';
import { validateNonEmptyDecryptedCookie } from '../modules/workspaces/auth-session-guard.mjs';
import { assertPinAdmissibleInWorkspace } from '../modules/workspaces/pin-admission-sql.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import {
  creatorIntelligenceCache,
  invalidateFolderCache,
  invalidateGlobalPulseCache,
  invalidateWorkspaceCaches
} from '../lib/cache-registry.mjs';
import { safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import {
  clampLimit,
  guardDirectModeCircuitBreaker,
  invalidateWorkspaceEdgeCache,
  isValidPinId,
  jsonResponse
} from '../http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../http/github-workflow.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../domain/normalizers.mjs';
import {
  checkCreatorOwnership,
  resolveCreatorBatchOrSingleTargets,
  resolveCreatorTarget,
  resolveExplicitNonEmptyString,
  resolveExplicitStrictId,
  validateOptionalFolderParam,
  verifyRequiredCreatorTarget
} from './creators-target-helpers.mjs';

export {
  checkCreatorOwnership,
  guardDirectModeCircuitBreaker,
  resolveCreatorBatchOrSingleTargets,
  resolveCreatorTarget,
  resolveExplicitNonEmptyString,
  resolveExplicitStrictId,
  validateOptionalFolderParam,
  verifyRequiredCreatorTarget
};

const MAX_RELATED_DISPATCH_PIN_IDS = 50;

export const CLIENT_COOKIE_FORBIDDEN_PAYLOAD = {
  success: false,
  error: 'CLIENT_COOKIE_FORBIDDEN',
  message: 'Client-supplied cookies are rejected; workspace cookies are resolved server-side.'
};

export function hasForbiddenClientCookie(body) {
  if (!body || body.cookie === undefined || body.cookie === null) return false;
  return typeof body.cookie === 'string' ? body.cookie.trim() !== '' : true;
}

export async function resolveWorkspaceCookieForCreators(sql, workspaceId, env, { requireAuth = false } = {}) {
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  const resolved = await resolveActivePinterestCookie(sql, { workspaceId: numericWid, env });
  const check = validateNonEmptyDecryptedCookie(resolved);
  if (check.ok) return check.rawCookie;
  if (requireAuth) {
    const err = new Error(`Valid non-empty decrypted Pinterest session cookie is required (${check.reason}).`);
    err.status = resolved?.decryptFailed ? 503 : 400;
    err.code = resolved?.decryptFailed ? 'COOKIE_DECRYPT_FAILED' : 'INVALID_AUTH_COOKIE';
    throw err;
  }
  return '';
}

export async function getCreatorCachedOrFetch(cacheKey, fetcher, {
  ttlMs = 20_000,
  staleMs = 60_000,
  forceRefresh = false
} = {}) {
  return await creatorIntelligenceCache.getOrFetch(cacheKey, fetcher, {
    ttlMs,
    staleMs,
    forceRefresh,
    shouldCache: (val) => Boolean(val && val.success !== false && !val.degraded && !val._degraded)
  });
}

export async function invalidateCreatorsCache(workspaceId) {
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  invalidateFolderCache(null, numericWid);
  invalidateWorkspaceCaches(numericWid, { scopes: ['creators', 'domains', 'search'] });
  await invalidateWorkspaceEdgeCache(
    numericWid,
    'creators', 'folders', 'pinarchive', 'settings',
    'domains:leaderboard', 'domains:dossier', 'search:autocomplete'
  );
  await Promise.resolve(invalidateGlobalPulseCache(numericWid)).catch(() => {});
}

function safeDecodeQueryStr(raw) {
  if (typeof raw !== 'string') return raw;
  const dec = safeDecodeUriParam(raw);
  return dec.ok ? dec.value : raw;
}

export function isFolderPausedForCreators(meta = {}) {
  return isCreatorFolderMetadataPaused(meta, { includeCampaignPauseFlags: true });
}

export function parseCreatorAllPinsQueryParams(searchParams, { workspaceId, idOrUser, username, folderId = null }) {
  return {
    workspace_id: workspaceId,
    idOrUser: safeDecodeQueryStr(idOrUser),
    username: safeDecodeQueryStr(username),
    folder_id: folderId ?? null,
    folderId: folderId ?? null,
    search: safeDecodeQueryStr(searchParams.get('search') || searchParams.get('q') || ''),
    board: safeDecodeQueryStr(searchParams.get('board') || searchParams.get('board_name') || searchParams.get('slug') || ''),
    board_id: safeDecodeQueryStr(searchParams.get('board_id') || ''),
    min_saves: searchParams.get('min_saves') ?? '',
    max_saves: searchParams.get('max_saves') ?? '',
    min_repins: searchParams.get('min_repins') ?? '',
    max_repins: searchParams.get('max_repins') ?? '',
    min_age_days: searchParams.get('min_age_days') ?? '',
    max_age_days: searchParams.get('max_age_days') ?? '',
    min_velocity: searchParams.get('min_velocity') ?? searchParams.get('min_velocity_24h') ?? '',
    link_filter: searchParams.get('link_filter') || searchParams.get('link_state') || 'all',
    sort: searchParams.get('sort') || 'saves_desc',
    page: Number(searchParams.get('page') || 1),
    limit: clampLimit(searchParams.get('limit'), 50, 1000),
    qualified_only: searchParams.get('qualified_only') === 'true',
    product_only: searchParams.get('product_only') === 'true',
    articles_only: searchParams.get('articles_only') === 'true',
    ranked_only: searchParams.get('ranked_only') === 'true',
    stage: searchParams.get('stage') || '',
    high_velocity: searchParams.get('high_velocity') === 'true',
    changed_only: searchParams.get('changed_only') === 'true',
    scope: searchParams.get('scope') || 'official'
  };
}

export async function handleDispatchRelatedWorkflow(request) {
  const { sql, workspaceId, env, searchParams } = request.paeApi;
  const body = await request.json().catch(() => ({}));
  const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['folder_id', 'folderId'], workspaceId);
  if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
  if (folderCheck.folderRow && isFolderPausedForCreators(normalizeFolderMetadata(folderCheck.folderRow?.metadata))) {
    return jsonResponse({ success: false, error: 'FOLDER_COMPETITORS_PAUSED', message: 'Competitor crawling is paused or fleet ingestion is blocked for this campaign.' }, 409);
  }
  const resolved = resolveCreatorTarget(body, searchParams);
  if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
  if (resolved.target === '') return jsonResponse({ error: 'username or competitor_id is required' }, 400);
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  const own = await checkCreatorOwnership(sql, resolved, numericWid);
  if (!own.ok) return jsonResponse(own.payload, own.status);
  const username = normalizePinterestUsername(own.owned?.username || resolved.target) || String(resolved.target);
  if (folderCheck.folderId === null) {
    const cleanLower = username.toLowerCase();
    const [wwRow] = await sql`
      SELECT 1 FROM workspace_watchlist
      WHERE workspace_id = ${numericWid} AND entity_type = 'creator'
        AND LOWER(entity_key) = ${cleanLower}
      LIMIT 1;
    `;
    if (!wwRow) {
      const linkedFolders = await sql`
        SELECT kf.metadata FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        JOIN keyword_folders kf ON kf.id = fci.folder_id
        WHERE kf.workspace_id = ${numericWid} AND LOWER(LTRIM(BTRIM(cp.username), '@')) = ${cleanLower};
      `;
      if (Array.isArray(linkedFolders) && linkedFolders.length > 0 && linkedFolders.every((row) => isFolderPausedForCreators(normalizeFolderMetadata(row?.metadata)))) {
        return jsonResponse({
          success: false, error: 'FOLDER_COMPETITORS_PAUSED',
          message: 'Competitor crawling is paused or fleet ingestion is blocked across all campaigns linked to this creator.'
        }, 409);
      }
    }
  }
  const rawPinInput = body.pin_ids !== undefined ? body.pin_ids : body.pins;
  if (rawPinInput !== undefined && rawPinInput !== null && typeof rawPinInput !== 'string' && typeof rawPinInput !== 'number' && !Array.isArray(rawPinInput)) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'pin_ids must be a string or array of pin IDs.' }, 400);
  }
  const rawTokens = [];
  if (Array.isArray(rawPinInput)) {
    for (const item of rawPinInput) {
      if (typeof item !== 'string' && typeof item !== 'number') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Each pin_id must be a valid 10-30 digit numeric Pinterest Pin ID.' }, 400);
      }
      const trimmed = String(item).trim();
      if (!trimmed) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Each pin_id must be a valid 10-30 digit numeric Pinterest Pin ID.' }, 400);
      }
      rawTokens.push(trimmed);
    }
  } else if (rawPinInput !== undefined && rawPinInput !== null) {
    const rawStr = toSafePrimitiveString(rawPinInput).trim();
    if (rawStr) {
      for (const part of rawStr.split(/[\s,]+/)) {
        const trimmed = part.trim();
        if (trimmed) rawTokens.push(trimmed);
      }
    }
  }
  if (rawTokens.length > MAX_RELATED_DISPATCH_PIN_IDS) {
    return jsonResponse({
      success: false,
      error: 'BAD_REQUEST',
      message: `Maximum ${MAX_RELATED_DISPATCH_PIN_IDS} pin_ids allowed per workflow dispatch.`
    }, 400);
  }
  const validPinIds = [];
  const seenPinIds = new Set();
  for (const tok of rawTokens) {
    if (!isValidPinId(tok)) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Each pin_id must be a valid 10-30 digit numeric Pinterest Pin ID.'
      }, 400);
    }
    if (!seenPinIds.has(tok)) {
      seenPinIds.add(tok);
      validPinIds.push(tok);
    }
  }
  if (validPinIds.length > 0) {
    const { rejectedPinIds } = await assertPinAdmissibleInWorkspace(sql, validPinIds, numericWid, {
      throwOnMissing: false
    });
    if (rejectedPinIds.length > 0) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Pin ${rejectedPinIds[0]} not found in current workspace.`
      }, 404);
    }
  }
  const pinIdsInputStr = validPinIds.join(',');
  const rawQuickPagesVal = body.max_pages;
  const rawQuickPages = (typeof rawQuickPagesVal === 'number' || typeof rawQuickPagesVal === 'string') ? Number(rawQuickPagesVal) : NaN;
  const maxPages = String(Number.isFinite(rawQuickPages) && rawQuickPages > 0 ? Math.min(Math.floor(rawQuickPages), 20) : 2);
  const dRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'related-pins-crawler.yml',
    inputs: {
      mode: 'account_quick',
      target_account: username,
      pin_ids: pinIdsInputStr,
      max_pages: maxPages,
      workspace_id: String(numericWid)
    },
    allowPat: true
  });
  if (dRes.ok) {
    return jsonResponse({
      success: true, workflow: 'related-pins-crawler.yml', mode: 'account_quick',
      target_account: username, max_pages: maxPages, workspace_id: numericWid,
      message: `Related Pins Crawler (account_quick) dispatched successfully on GitHub Actions for @${username}!`
    });
  }
  return jsonResponse({
    success: false,
    error: dRes.missingToken ? 'GITHUB_TOKEN_MISSING' : dRes.error,
    message: dRes.error
  }, dRes.missingToken ? 503 : (dRes.status || 502));
}
