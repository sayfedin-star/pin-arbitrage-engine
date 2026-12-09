/**
 * src/routes/creators-target-helpers.mjs
 *
 * Single-truth presence-aware creator ID/handle parsing, alias conflict rejection,
 * optional folder validation, and workspace ownership + handle-agreement verification.
 */

import { assertCompetitorInWorkspace, assertCompetitorsInWorkspace } from '../modules/creators/competitors-crud.mjs';
import { DEFAULT_WORKSPACE_ID, assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { normalizePinterestUsername } from '../domain/normalizers.mjs';
import { jsonResponse, redactSecrets } from '../http/security-and-response.mjs';

const NUMERIC_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const CREATOR_ID_KEYS = ['competitor_id', 'creator_id', 'id'];
const CREATOR_BATCH_ID_KEYS = ['competitor_ids', 'creator_ids', 'ids'];
const CREATOR_USER_KEYS = ['username', 'account', 'target_account', 'handle'];

const hasOwn = (obj, k) => Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, k));
const isPlainObj = (obj) => Boolean(obj && typeof obj === 'object' && !Array.isArray(obj));

function badRequest(message) {
  return { ok: false, status: 400, payload: { success: false, error: 'BAD_REQUEST', message } };
}

function isInvalidNumericCreatorTarget(raw) {
  if (raw !== undefined && raw !== null && (typeof raw === 'object' || typeof raw === 'boolean')) {
    return true;
  }
  if (typeof raw === 'number') {
    return !Number.isSafeInteger(raw) || raw <= 0;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/^serp_/i, '');
    if (trimmed && NUMERIC_LITERAL_RE.test(trimmed)) {
      return parseStrictPositiveInt(trimmed) === null;
    }
  }
  return false;
}

/**
 * Presence-aware strict positive integer resolution across all body + query aliases.
 * Any explicitly supplied key with `''`, whitespace, `null`, non-positive, malformed,
 * or conflicting values immediately returns `400`.
 */
export function resolveExplicitStrictId(body, searchParams, keys, paramLabel = 'id') {
  const b = isPlainObj(body) ? body : null;
  const rawValues = [];
  for (const k of keys) {
    if (b && hasOwn(b, k) && b[k] !== undefined) rawValues.push(b[k]);
    if (searchParams?.has?.(k)) {
      const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
      for (const v of vals) rawValues.push(v);
    }
  }
  if (rawValues.length === 0) return { ok: true, present: false, id: null };
  let resolvedId = null;
  for (const raw of rawValues) {
    const pid = parseStrictPositiveInt(raw);
    if (pid === null) return badRequest(`Valid positive integer ${paramLabel} is required.`);
    if (resolvedId !== null && resolvedId !== pid) return badRequest(`Conflicting ${paramLabel} values supplied.`);
    resolvedId = pid;
  }
  return { ok: true, present: true, id: resolvedId };
}

function resolveCreatorBatchIds(body) {
  const b = isPlainObj(body) ? body : null;
  const presentKeys = b ? CREATOR_BATCH_ID_KEYS.filter((k) => hasOwn(b, k) && b[k] !== undefined) : [];
  if (presentKeys.length === 0) return { ok: true, hasBatch: false, ids: [] };
  let canonicalIds = null;
  let canonicalSig = null;
  for (const k of presentKeys) {
    const raw = b[k];
    if (!Array.isArray(raw) || raw.length === 0 || raw.some((v) => parseStrictPositiveInt(v) === null)) {
      return badRequest('Valid non-empty array of positive integer competitor_ids is required.');
    }
    const parsed = raw.map((v) => parseStrictPositiveInt(v));
    const sig = [...new Set(parsed)].sort((a, c) => a - c).join(',');
    if (canonicalSig !== null && canonicalSig !== sig) {
      return badRequest('Conflicting competitor_ids values supplied.');
    }
    canonicalIds = parsed;
    canonicalSig = sig;
  }
  return { ok: true, hasBatch: true, ids: canonicalIds };
}

export function resolveExplicitNonEmptyString(body, searchParams, keys, paramLabel = 'id') {
  const b = isPlainObj(body) ? body : null;
  const rawValues = [];
  for (const k of keys) {
    if (b && hasOwn(b, k) && b[k] !== undefined) rawValues.push(b[k]);
    if (searchParams?.has?.(k)) {
      const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
      for (const v of vals) rawValues.push(v);
    }
  }
  if (rawValues.length === 0) return { ok: true, present: false, value: '' };
  let resolved = '';
  for (const raw of rawValues) {
    if (raw === null || typeof raw === 'object' || typeof raw === 'boolean') {
      return badRequest(`Valid non-empty ${paramLabel} is required.`);
    }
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

  const b = isPlainObj(body) ? body : null;
  const rawUsers = [];
  for (const k of CREATOR_USER_KEYS) {
    if (b && hasOwn(b, k) && b[k] !== undefined) rawUsers.push(b[k]);
    if (searchParams?.has?.(k)) {
      const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
      for (const v of vals) rawUsers.push(v);
    }
  }

  let normalizedUser = '';
  for (const raw of rawUsers) {
    if (raw === null || typeof raw === 'object' || typeof raw === 'boolean') {
      return badRequest('Valid positive integer competitor_id or Pinterest username is required.');
    }
    if (typeof raw === 'string' && raw.trim() === '') {
      return badRequest('Valid positive integer competitor_id or Pinterest username is required.');
    }
    if (isInvalidNumericCreatorTarget(raw)) {
      return badRequest('Valid positive integer competitor_id or Pinterest username is required.');
    }
    const clean = normalizePinterestUsername(String(raw).replace(/^serp_/i, ''));
    if (!clean) {
      return badRequest('Valid positive integer competitor_id or Pinterest username is required.');
    }
    if (normalizedUser && normalizedUser !== clean) {
      return badRequest('Conflicting username values supplied.');
    }
    normalizedUser = clean;
  }

  if (idRes.present) {
    return { ok: true, target: idRes.id, competitorId: idRes.id, username: normalizedUser };
  }
  if (normalizedUser) {
    return { ok: true, target: normalizedUser, competitorId: null, username: normalizedUser };
  }
  return { ok: true, target: '', competitorId: null, username: '' };
}

async function validateOptionalFolderId(sql, rawFolderId, workspaceId, paramLabel = 'folder_id') {
  if (rawFolderId === null || rawFolderId === undefined) {
    return { ok: true, folderId: null, folderRow: null };
  }
  const folderId = parseStrictPositiveInt(rawFolderId);
  if (!folderId) {
    return badRequest(`Valid positive integer ${paramLabel} is required.`);
  }
  try {
    const folderRow = await assertFolderInWorkspace(sql, folderId, workspaceId);
    return { ok: true, folderId: Number(folderRow?.id || folderId), folderRow };
  } catch (err) {
    if (err?.status === 404 || err?.status === 400) {
      return {
        ok: false,
        status: err.status,
        payload: { success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }
      };
    }
    throw err;
  }
}

export async function validateOptionalFolderParam(sql, body, searchParams, keys, workspaceId, paramLabel = 'folder_id') {
  const b = isPlainObj(body) ? body : null;
  let resolvedId = null;
  for (const k of keys) {
    const entries = [];
    if (b && hasOwn(b, k) && b[k] !== undefined) {
      entries.push(b[k]);
    }
    if (searchParams?.has?.(k)) {
      const vals = typeof searchParams.getAll === 'function' ? searchParams.getAll(k) : [searchParams.get(k)];
      for (const v of vals) entries.push(v);
    }
    for (const raw of entries) {
      const pid = parseStrictPositiveInt(raw);
      if (pid === null) return badRequest(`Valid positive integer ${paramLabel} is required.`);
      if (resolvedId !== null && resolvedId !== pid) return badRequest(`Conflicting ${paramLabel} values supplied.`);
      resolvedId = pid;
    }
  }
  return validateOptionalFolderId(sql, resolvedId, workspaceId, paramLabel);
}

/**
 * Verifies creator workspace ownership.
 * Accepts either a resolved object `{ target, competitorId, username }` from `resolveCreatorTarget`
 * or a direct `targetId` (number/string) with optional `options.expectedUsername`.
 * When both numeric `competitorId` and `username` are supplied:
 *   1. Verifies ownership of `competitorId` FIRST (`404` if foreign/missing).
 *   2. Enforces exact normalized handle agreement against `owned.username` (`400` on mismatch).
 */
export async function checkCreatorOwnership(sql, targetOrResolved, numericWid, options = {}) {
  const isResolvedObj = Boolean(targetOrResolved && typeof targetOrResolved === 'object' && !Array.isArray(targetOrResolved) && hasOwn(targetOrResolved, 'target'));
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
  const effectiveWid = Number(numericWid) || DEFAULT_WORKSPACE_ID;
  let owned;
  try {
    owned = await assertCompetitorInWorkspace(sql, targetId, effectiveWid);
  } catch (err) {
    if (err?.status === 404 || err?.status === 400) {
      return {
        ok: false,
        status: err.status,
        payload: { success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: redactSecrets(err.message) }
      };
    }
    throw err;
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
  return {
    ok: true,
    owned: own.owned,
    target: own.owned?.id || resolved.target,
    username: own.owned?.username || ''
  };
}

export async function resolveCreatorBatchOrSingleTargets(sql, body, searchParams, numericWid, {
  allowUsernamesArray = false,
  maxBatchSize = null,
  missingMessage = 'username or competitor_id is required'
} = {}) {
  const batch = resolveCreatorBatchIds(body);
  if (!batch.ok) return { ok: false, response: jsonResponse(batch.payload, batch.status) };
  const singleResolved = resolveCreatorTarget(body, searchParams);
  if (!singleResolved.ok) return { ok: false, response: jsonResponse(singleResolved.payload, singleResolved.status) };

  const b = isPlainObj(body) ? body : null;
  const hasUsernames = allowUsernamesArray && b && hasOwn(b, 'usernames') && b.usernames !== undefined;
  let parsedUsernames = [];
  if (hasUsernames) {
    if (!Array.isArray(b.usernames) || b.usernames.length === 0) {
      return { ok: false, response: jsonResponse(badRequest('Valid non-empty array of Pinterest usernames is required.').payload, 400) };
    }
    for (const u of b.usernames) {
      if (typeof u !== 'string' || u.trim() === '' || isInvalidNumericCreatorTarget(u)) {
        return { ok: false, response: jsonResponse(badRequest('Valid non-empty array of Pinterest usernames is required.').payload, 400) };
      }
      const clean = normalizePinterestUsername(u.replace(/^serp_/i, ''));
      if (!clean) {
        return { ok: false, response: jsonResponse(badRequest('Valid non-empty array of Pinterest usernames is required.').payload, 400) };
      }
      parsedUsernames.push(clean);
    }
  }

  if (batch.hasBatch || hasUsernames) {
    if (Number.isInteger(maxBatchSize) && maxBatchSize > 0) {
      const uniqueIdCount = new Set(batch.ids).size;
      const uniqueUserCount = new Set(parsedUsernames).size;
      if (uniqueIdCount > maxBatchSize || uniqueUserCount > maxBatchSize) {
        return {
          ok: false,
          response: jsonResponse(badRequest(`Batch creator request is limited to at most ${maxBatchSize} unique creators.`).payload, 400)
        };
      }
    }
    const effectiveWid = Number(numericWid) || DEFAULT_WORKSPACE_ID;
    const checkBatchOwned = async (targets) => {
      if (!targets.length) return { ok: true, items: [] };
      for (const t of targets) {
        if (isInvalidNumericCreatorTarget(t)) {
          return { ok: false, response: jsonResponse(badRequest('Valid positive integer competitor_id or Pinterest username is required.').payload, 400) };
        }
      }
      try {
        const items = await assertCompetitorsInWorkspace(sql, targets, effectiveWid);
        return { ok: true, items };
      } catch (err) {
        if (err?.status === 404 || err?.status === 400) {
          return {
            ok: false,
            response: jsonResponse({
              success: false,
              error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
              message: redactSecrets(err.message)
            }, err.status)
          };
        }
        throw err;
      }
    };
    if (singleResolved.competitorId !== null) {
      const singleOwn = await checkCreatorOwnership(sql, singleResolved, numericWid);
      if (!singleOwn.ok) return { ok: false, response: jsonResponse(singleOwn.payload, singleOwn.status) };
    }
    const idBatchRes = await checkBatchOwned(batch.ids);
    if (!idBatchRes.ok) return idBatchRes;
    const ownedFromIds = batch.ids.map((cid, i) => ({ rawId: cid, owned: idBatchRes.items[i] }));
    const userBatchRes = await checkBatchOwned(parsedUsernames);
    if (!userBatchRes.ok) return userBatchRes;
    const ownedIdentityKey = (item) => {
      const rawId = item?.owned?.id;
      const numId = rawId !== null && rawId !== undefined ? Number(rawId) : NaN;
      if (Number.isInteger(numId) && numId > 0) return `id:${numId}`;
      const handle = normalizePinterestUsername(item?.owned?.username || item?.rawId);
      return handle ? `user:${handle}` : '';
    };
    const ownedFromUsers = parsedUsernames.map((u, i) => ({ rawId: userBatchRes.items[i]?.id || u, owned: userBatchRes.items[i] }));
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
      if (singleResolved.competitorId !== null) {
        if (uniqIdentities.length !== 1 || uniqIdentities[0] !== `id:${singleResolved.competitorId}`) {
          return { ok: false, response: jsonResponse(badRequest('Conflicting competitor_ids and competitor_id values supplied.').payload, 400) };
        }
      } else if (singleResolved.username) {
        if (uniqIdentities.length !== 1 || uniqHandles.length !== 1 || uniqHandles[0] !== singleResolved.username) {
          return { ok: false, response: jsonResponse(badRequest('competitor_ids does not match username.').payload, 400) };
        }
      }
    }
    return { ok: true, isBatch: true, ownedTargets };
  }

  if (singleResolved.target === '') {
    return { ok: false, response: jsonResponse({ error: missingMessage }, 400) };
  }
  const own = await checkCreatorOwnership(sql, singleResolved, numericWid);
  if (!own.ok) return { ok: false, response: jsonResponse(own.payload, own.status) };
  return { ok: true, isBatch: false, singleResolved, owned: own.owned };
}
