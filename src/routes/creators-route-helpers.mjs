/**
 * src/routes/creators-route-helpers.mjs
 *
 * Shared helpers for `src/routes/creators-*.mjs` route plugins, including
 * presence-aware creator target/alias parsing, folder validation, ownership checks,
 * workspace cookie resolution, caching, and board list/target utilities.
 */

import { assertCompetitorInWorkspace, assertCompetitorsInWorkspace } from '../modules/creators/competitors-crud.mjs';
import {
  CREATORS_CSV_CHUNK_SIZE,
  CREATORS_CSV_MAX_ROWS,
  createCreatorsCsvReadable
} from '../modules/creators/competitors-crud-helpers.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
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
  invalidateWorkspaceEdgeCache,
  jsonResponse,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  collectAliasValues,
  hasOwn,
  isPlainObj,
  resolveEffectiveWorkspaceId,
  resolveExplicitStrictId
} from './route-helpers.mjs';
import { boundPageParam } from './route-bounds-helpers.mjs';

const NUMERIC_LITERAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const CREATOR_ID_KEYS = ['competitor_id', 'creator_id', 'id'];
const CREATOR_BATCH_ID_KEYS = ['competitor_ids', 'creator_ids', 'ids'];
const CREATOR_USER_KEYS = ['username', 'account', 'target_account', 'handle'];
const MAX_CREATOR_BATCH_RAW = 500;

const badRequest = (message) => ({ ok: false, status: 400, payload: { success: false, error: 'BAD_REQUEST', message } });

function isInvalidNumericCreatorTarget(raw) {
  if (raw !== undefined && raw !== null && (typeof raw === 'object' || typeof raw === 'boolean')) return true;
  if (typeof raw === 'number') return !Number.isSafeInteger(raw) || raw <= 0;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/^serp_/i, '');
    if (trimmed && NUMERIC_LITERAL_RE.test(trimmed)) return parseStrictPositiveInt(trimmed) === null;
  }
  return false;
}

function scopedErrResult(err) {
  if (err?.status === 404 || err?.status === 400) {
    return {
      ok: false,
      status: err.status,
      payload: { success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }
    };
  }
  throw err;
}

function resolveCreatorBatchIds(body, maxRawLength = MAX_CREATOR_BATCH_RAW) {
  const b = isPlainObj(body) ? body : null;
  const presentKeys = b ? CREATOR_BATCH_ID_KEYS.filter((k) => hasOwn(b, k) && b[k] !== undefined) : [];
  if (presentKeys.length === 0) return { ok: true, hasBatch: false, ids: [] };
  let canonicalIds = null;
  let canonicalSig = null;
  for (const k of presentKeys) {
    const raw = b[k];
    if (!Array.isArray(raw) || raw.length === 0) {
      return badRequest('Valid non-empty array of positive integer competitor_ids is required.');
    }
    if (Number.isInteger(maxRawLength) && maxRawLength > 0 && raw.length > maxRawLength) {
      return badRequest(`Batch creator request is limited to at most ${maxRawLength} items.`);
    }
    if (raw.some((v) => parseStrictPositiveInt(v) === null)) {
      return badRequest('Valid non-empty array of positive integer competitor_ids is required.');
    }
    const parsed = raw.map((v) => parseStrictPositiveInt(v));
    const sig = [...new Set(parsed)].sort((a, c) => a - c).join(',');
    if (canonicalSig !== null && canonicalSig !== sig) return badRequest('Conflicting competitor_ids values supplied.');
    canonicalIds = parsed;
    canonicalSig = sig;
  }
  return { ok: true, hasBatch: true, ids: canonicalIds };
}

export function resolveExplicitNonEmptyString(body, searchParams, keys, paramLabel = 'id') {
  const rawValues = collectAliasValues(body, searchParams, keys);
  if (rawValues.length === 0) return { ok: true, present: false, value: '' };
  let resolved = '';
  for (const raw of rawValues) {
    if (raw === null || typeof raw === 'object' || typeof raw === 'boolean') return badRequest(`Valid non-empty ${paramLabel} is required.`);
    const trimmed = String(raw).trim();
    if (!trimmed) return badRequest(`Valid non-empty ${paramLabel} is required.`);
    if (resolved && resolved !== trimmed) return badRequest(`Conflicting ${paramLabel} values supplied.`);
    resolved = trimmed;
  }
  return { ok: true, present: true, value: resolved };
}

export function resolveCreatorTarget(body, searchParams, { excludeBareId = false } = {}) {
  const idKeys = excludeBareId ? ['competitor_id', 'creator_id'] : CREATOR_ID_KEYS;
  const idRes = resolveExplicitStrictId(body, searchParams, idKeys, 'competitor_id');
  if (!idRes.ok) return idRes;

  let normalizedUser = '';
  for (const raw of collectAliasValues(body, searchParams, CREATOR_USER_KEYS)) {
    if (raw === null || typeof raw === 'object' || typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '') || isInvalidNumericCreatorTarget(raw)) {
      return badRequest('Valid positive integer competitor_id or Pinterest username is required.');
    }
    const clean = normalizePinterestUsername(String(raw).replace(/^serp_/i, ''));
    if (!clean) return badRequest('Valid positive integer competitor_id or Pinterest username is required.');
    if (normalizedUser && normalizedUser !== clean) return badRequest('Conflicting username values supplied.');
    normalizedUser = clean;
  }
  if (idRes.present) return { ok: true, target: idRes.id, competitorId: idRes.id, username: normalizedUser };
  if (normalizedUser) return { ok: true, target: normalizedUser, competitorId: null, username: normalizedUser };
  return { ok: true, target: '', competitorId: null, username: '' };
}

export async function validateOptionalFolderParam(sql, body, searchParams, keys, workspaceId, paramLabel = 'folder_id') {
  const idRes = resolveExplicitStrictId(body, searchParams, keys, paramLabel);
  if (!idRes.ok) return idRes;
  if (!idRes.present) return { ok: true, folderId: null, folderRow: null };
  try {
    const folderRow = await assertFolderInWorkspace(sql, idRes.id, workspaceId);
    return { ok: true, folderId: Number(folderRow?.id || idRes.id), folderRow };
  } catch (err) {
    return scopedErrResult(err);
  }
}

/**
 * Verifies creator workspace ownership and exact normalized handle agreement when both ID and username are supplied.
 */
export async function checkCreatorOwnership(sql, targetOrResolved, numericWid, options = {}) {
  const isResolvedObj = Boolean(isPlainObj(targetOrResolved) && hasOwn(targetOrResolved, 'target'));
  const targetId = isResolvedObj ? targetOrResolved.target : targetOrResolved;
  const hasNumericId = isResolvedObj
    ? (targetOrResolved.competitorId !== null && targetOrResolved.competitorId !== undefined)
    : (typeof targetId === 'number' || (typeof targetId === 'string' && /^\d+$/.test(targetId.trim())));
  const expectedUsername = isResolvedObj
    ? (hasNumericId ? String(targetOrResolved.username || '').trim() : '')
    : String(options?.expectedUsername || '').trim();

  if (isInvalidNumericCreatorTarget(targetId)) {
    return badRequest('Valid positive integer competitor_id or Pinterest username is required.');
  }
  let owned;
  try {
    owned = await assertCompetitorInWorkspace(sql, targetId, resolveEffectiveWorkspaceId(numericWid));
  } catch (err) {
    return scopedErrResult(err);
  }
  if (hasNumericId && expectedUsername) {
    const cleanExpected = normalizePinterestUsername(expectedUsername);
    const ownedHandle = normalizePinterestUsername(owned?.username);
    if (!cleanExpected || !ownedHandle || cleanExpected !== ownedHandle) {
      return badRequest('competitor_id does not match username.');
    }
  }
  return { ok: true, owned };
}

export async function verifyRequiredCreatorTarget(sql, body, searchParams, numericWid, {
  missingMessage = 'competitor_id or username is required'
} = {}) {
  const resolved = resolveCreatorTarget(body, searchParams);
  if (!resolved.ok) return { ok: false, response: jsonResponse(resolved.payload, resolved.status) };
  if (resolved.target === '') return { ok: false, response: jsonResponse({ error: missingMessage }, 400) };
  const own = await checkCreatorOwnership(sql, resolved, numericWid);
  if (!own.ok) return { ok: false, response: jsonResponse(own.payload, own.status) };
  return { ok: true, owned: own.owned, target: own.owned?.id || resolved.target, username: own.owned?.username || '' };
}

function ownedIdentityKey(item) {
  const rawId = item?.owned?.id;
  const numId = rawId !== null && rawId !== undefined ? Number(rawId) : NaN;
  if (Number.isInteger(numId) && numId > 0) return `id:${numId}`;
  const handle = normalizePinterestUsername(item?.owned?.username || item?.rawId);
  return handle ? `user:${handle}` : '';
}

export async function resolveCreatorBatchOrSingleTargets(sql, body, searchParams, numericWid, {
  allowUsernamesArray = false,
  maxBatchSize = null,
  missingMessage = 'username or competitor_id is required'
} = {}) {
  const rawCap = Number.isInteger(maxBatchSize) && maxBatchSize > 0 ? Math.min(maxBatchSize, MAX_CREATOR_BATCH_RAW) : MAX_CREATOR_BATCH_RAW;
  const batch = resolveCreatorBatchIds(body, rawCap);
  if (!batch.ok) return { ok: false, response: jsonResponse(batch.payload, batch.status) };
  const singleResolved = resolveCreatorTarget(body, searchParams);
  if (!singleResolved.ok) return { ok: false, response: jsonResponse(singleResolved.payload, singleResolved.status) };

  const b = isPlainObj(body) ? body : null;
  const hasUsernames = allowUsernamesArray && b && hasOwn(b, 'usernames') && b.usernames !== undefined;
  const parsedUsernames = [];
  if (hasUsernames) {
    if (!Array.isArray(b.usernames) || b.usernames.length === 0) {
      return { ok: false, response: jsonResponse(badRequest('Valid non-empty array of Pinterest usernames is required.').payload, 400) };
    }
    if (b.usernames.length > rawCap) {
      return { ok: false, response: jsonResponse(badRequest(`Batch creator request is limited to at most ${rawCap} items.`).payload, 400) };
    }
    for (const u of b.usernames) {
      const clean = (typeof u === 'string' && u.trim() !== '' && !isInvalidNumericCreatorTarget(u))
        ? normalizePinterestUsername(u.replace(/^serp_/i, ''))
        : '';
      if (!clean) {
        return { ok: false, response: jsonResponse(badRequest('Valid non-empty array of Pinterest usernames is required.').payload, 400) };
      }
      parsedUsernames.push(clean);
    }
  }

  if (batch.hasBatch || hasUsernames) {
    const uniqueBatchIds = [...new Set(batch.ids)];
    const uniqueUsernames = [...new Set(parsedUsernames)];
    if (Number.isInteger(maxBatchSize) && maxBatchSize > 0 && (uniqueBatchIds.length > maxBatchSize || uniqueUsernames.length > maxBatchSize)) {
      return { ok: false, response: jsonResponse(badRequest(`Batch creator request is limited to at most ${maxBatchSize} unique creators.`).payload, 400) };
    }
    const effectiveWid = resolveEffectiveWorkspaceId(numericWid);
    const checkBatchOwned = async (targets) => {
      if (!targets.length) return { ok: true, items: [] };
      if (targets.some(isInvalidNumericCreatorTarget)) {
        return { ok: false, response: jsonResponse(badRequest('Valid positive integer competitor_id or Pinterest username is required.').payload, 400) };
      }
      try {
        return { ok: true, items: await assertCompetitorsInWorkspace(sql, targets, effectiveWid) };
      } catch (err) {
        const res = scopedErrResult(err);
        return { ok: false, response: jsonResponse(res.payload, res.status) };
      }
    };
    if (singleResolved.competitorId !== null) {
      const singleOwn = await checkCreatorOwnership(sql, singleResolved, numericWid);
      if (!singleOwn.ok) return { ok: false, response: jsonResponse(singleOwn.payload, singleOwn.status) };
    }
    const idBatchRes = await checkBatchOwned(uniqueBatchIds);
    if (!idBatchRes.ok) return idBatchRes;
    const userBatchRes = await checkBatchOwned(uniqueUsernames);
    if (!userBatchRes.ok) return userBatchRes;
    const ownedFromIds = uniqueBatchIds.map((cid, i) => ({ rawId: cid, owned: idBatchRes.items[i] }));
    const ownedFromUsers = uniqueUsernames.map((u, i) => ({ rawId: userBatchRes.items[i]?.id || u, owned: userBatchRes.items[i] }));
    if (batch.hasBatch && hasUsernames) {
      const idSig = [...new Set(ownedFromIds.map(ownedIdentityKey).filter(Boolean))].sort().join(',');
      const uSig = [...new Set(ownedFromUsers.map(ownedIdentityKey).filter(Boolean))].sort().join(',');
      if (!idSig || idSig !== uSig) {
        return { ok: false, response: jsonResponse(badRequest('Conflicting competitor_ids and usernames values supplied.').payload, 400) };
      }
    }
    const ownedTargets = batch.hasBatch ? ownedFromIds : ownedFromUsers;
    if (singleResolved.target !== '') {
      const uniqIdentities = [...new Set(ownedTargets.map(ownedIdentityKey).filter(Boolean))];
      const uniqHandles = [...new Set(ownedTargets.map((x) => normalizePinterestUsername(x.owned?.username || x.rawId)).filter(Boolean))];
      if (singleResolved.competitorId !== null && (uniqIdentities.length !== 1 || uniqIdentities[0] !== `id:${singleResolved.competitorId}`)) {
        return { ok: false, response: jsonResponse(badRequest('Conflicting competitor_ids and competitor_id values supplied.').payload, 400) };
      }
      if (singleResolved.competitorId === null && singleResolved.username && (uniqIdentities.length !== 1 || uniqHandles.length !== 1 || uniqHandles[0] !== singleResolved.username)) {
        return { ok: false, response: jsonResponse(badRequest('competitor_ids does not match username.').payload, 400) };
      }
    }
    return { ok: true, isBatch: true, ownedTargets };
  }

  if (singleResolved.target === '') return { ok: false, response: jsonResponse({ error: missingMessage }, 400) };
  const own = await checkCreatorOwnership(sql, singleResolved, numericWid);
  if (!own.ok) return { ok: false, response: jsonResponse(own.payload, own.status) };
  return { ok: true, isBatch: false, singleResolved, owned: own.owned };
}

export async function getCreatorCachedOrFetch(cacheKey, fetcher, { ttlMs = 20_000, staleMs = 60_000, forceRefresh = false } = {}) {
  return await creatorIntelligenceCache.getOrFetch(cacheKey, fetcher, {
    ttlMs,
    staleMs,
    forceRefresh,
    shouldCache: (val) => Boolean(val && val.success !== false && !val.degraded && !val._degraded)
  });
}

export async function invalidateCreatorsCache(workspaceId) {
  const numericWid = resolveEffectiveWorkspaceId(workspaceId);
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

export function isFolderPausedForCreators(folderOrMeta = {}) {
  return Boolean(
    folderOrMeta && typeof folderOrMeta === 'object' &&
    folderOrMeta.serp_crawl_enabled === false && folderOrMeta.newborn_crawl_enabled === false && folderOrMeta.velocity_tracking_enabled === false
  );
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
    page: boundPageParam(searchParams.get('page')),
    limit: clampLimit(searchParams.get('limit'), 10, 1000),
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
  const safePage = boundPageParam(page);
  const total = list.length;
  const start = (safePage - 1) * limit;
  return { boards: list.slice(start, start + limit), total, page: safePage, limit, total_pages: Math.max(1, Math.ceil(total / limit)) };
}

export async function streamCreatorsCsvResponse(request, reply, {
  filename = 'creators_radar.csv',
  fetchChunk,
  chunkSize = CREATORS_CSV_CHUNK_SIZE,
  maxRows = CREATORS_CSV_MAX_ROWS
} = {}) {
  const safeChunk = Math.max(1, Math.min(CREATORS_CSV_CHUNK_SIZE, Math.trunc(Number(chunkSize) || CREATORS_CSV_CHUNK_SIZE)));
  const safeMax = Math.max(1, Math.min(CREATORS_CSV_MAX_ROWS, Math.trunc(Number(maxRows) || CREATORS_CSV_MAX_ROWS)));
  const firstLim = Math.min(safeChunk, safeMax);
  const firstBatch = await fetchChunk(0, firstLim);
  const firstRows = Array.isArray(firstBatch?.rows) ? firstBatch.rows.slice(0, firstLim) : [];
  const safeName = String(filename || 'creators_radar.csv').replace(/[^a-zA-Z0-9._-]/g, '_');
  const stream = createCreatorsCsvReadable({
    firstRows,
    firstHasMore: Boolean(firstBatch?.hasMore),
    fetchChunk,
    chunkSize: safeChunk,
    maxRows: safeMax,
    isAborted: () => Boolean(request?.raw?.destroyed || request?.raw?.aborted || reply?.raw?.destroyed)
  });
  reply.code(200)
    .header('Content-Type', 'text/csv; charset=utf-8')
    .header('Content-Disposition', `attachment; filename="${safeName}"`)
    .header('Cache-Control', 'private, no-store, no-cache, must-revalidate')
    .header('Pragma', 'no-cache')
    .header('X-Content-Type-Options', 'nosniff')
    .header('X-Frame-Options', 'DENY')
    .header('Referrer-Policy', 'strict-origin-when-cross-origin')
    .header('Vary', 'Cookie');
  return reply.send(stream);
}
