/**
 * src/routes/creators-route-helpers.mjs
 *
 * Shared helpers for `src/routes/creators-*.mjs` route plugins.
 */

import { isCreatorFolderMetadataPaused } from '../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, resolveActivePinterestCookie } from '../modules/workspaces/context.mjs';
import { validateNonEmptyDecryptedCookie } from '../modules/workspaces/auth-session-guard.mjs';
import {
  creatorIntelligenceCache,
  invalidateFolderCache,
  invalidateGlobalPulseCache,
  invalidateWorkspaceCaches
} from '../lib/cache-registry.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../domain/normalizers.mjs';
import { safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import {
  clampLimit,
  guardDirectModeCircuitBreaker,
  invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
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

export function resolveBoardTargetFromRow(boardRow, fallbackUsername = '', querySlug = '') {
  let boardOwner = '';
  let boardSlug = '';
  const rawUrl = String(boardRow?.url || '').trim();
  if (rawUrl) {
    const pathPart = /^https?:\/\//i.test(rawUrl)
      ? (() => { try { return new URL(rawUrl).pathname; } catch (_) { return ''; } })()
      : rawUrl.split(/[?#]/)[0];
    const parts = pathPart.split('/').filter(Boolean);
    if (parts.length >= 2) {
      boardOwner = normalizePinterestUsername(parts[0]);
      boardSlug = parts[1];
    } else if (parts.length === 1 && !/^https?:/i.test(rawUrl)) {
      boardSlug = parts[0];
    }
  }
  if (!boardOwner) {
    let meta = boardRow?.metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (_) { meta = null; } }
    boardOwner = normalizePinterestUsername(meta?.owner_username || '') || normalizePinterestUsername(fallbackUsername) || String(fallbackUsername || '').trim().toLowerCase();
  }
  if (!boardSlug) {
    const explicit = String(querySlug || '').trim().split(/[?#]/)[0];
    const parts = explicit ? explicit.split('/').filter(Boolean) : [];
    if (parts.length >= 2) boardSlug = parts[1];
    else if (parts.length === 1) boardSlug = parts[0];
  }
  if (!boardSlug) {
    const name = decodeHtmlEntities(String(boardRow?.name || '')).trim().toLowerCase();
    boardSlug = name ? name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') : '';
  }
  return { boardOwner, boardSlug };
}

export function paginateBoardsList(allBoards, page = 1, limit = 10) {
  const list = Array.isArray(allBoards) ? allBoards : [];
  const total = list.length;
  const start = (page - 1) * limit;
  return {
    boards: list.slice(start, start + limit),
    total,
    page,
    limit,
    total_pages: Math.max(1, Math.ceil(total / limit))
  };
}
