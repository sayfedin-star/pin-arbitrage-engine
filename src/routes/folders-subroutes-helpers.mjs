/**
 * src/routes/folders-subroutes-helpers.mjs
 *
 * Extracted upfront ID validation, ownership checks, and atomic bulk-remove helpers
 * for `folders-subroutes.mjs` (`< 110 LOC`).
 */

import { runInTx } from '../db/client.mjs';
import { normalizePinterestUsername } from '../domain/normalizers.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/service.mjs';
import { assertCompetitorInWorkspace } from '../modules/creators/competitors-crud.mjs';
import {
  parseStrictPositiveInt,
  parseStrictPositiveIntList,
  reapOrphanedCreatorsAfterUnlink
} from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse, redactSecrets } from '../http/security-and-response.mjs';
import {
  resolveCreatorBatchIds,
  resolveCreatorTarget,
  resolveExplicitStrictId
} from './creators-target-helpers.mjs';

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

export function handleFolderSubrouteError(err) {
  if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
    const code = err.code || (err.status === 404 ? 'NOT_FOUND' : (err.status === 409 ? 'CONFLICT' : 'BAD_REQUEST'));
    return jsonResponse({ success: false, error: code, message: redactSecrets(err.message) }, err.status);
  }
  throw err;
}

export async function validateOwnedPruneKeywordIds(sql, rawKids, workspaceId) {
  if (rawKids === undefined || rawKids === null) return { ok: true, ids: undefined };
  const parsed = parseStrictPositiveIntList(rawKids);
  if (!parsed.ok) return badReq('Valid positive integer keyword_ids array is required');
  for (const kid of parsed.ids) {
    try { await assertKeywordInWorkspace(sql, kid, workspaceId); } catch (err) {
      if (err?.status === 400 || err?.status === 404) return { ok: false, response: handleFolderSubrouteError(err) };
      throw err;
    }
  }
  return { ok: true, ids: parsed.ids };
}

export async function resolveFolderCreatorLinkInput(sql, body, workspaceId, searchParams = null) {
  const targetRes = resolveCreatorTarget(body, searchParams);
  if (!targetRes.ok) return badReq(targetRes.payload.message);
  if (targetRes.competitorId !== null) {
    let owned;
    try {
      owned = await assertCompetitorInWorkspace(sql, targetRes.competitorId, workspaceId);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) return { ok: false, response: handleFolderSubrouteError(err) };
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

export async function executeFolderCreatorsBulkRemove(sql, { folderId, workspaceId, body }) {
  const batch = resolveCreatorBatchIds(body);
  if (!batch.ok) return badReq(batch.payload.message);
  if (!batch.hasBatch) return badReq('Valid positive integer competitor_ids array is required');
  const ids = batch.ids;
  for (const cid of ids) {
    try {
      await assertCompetitorInWorkspace(sql, cid, workspaceId);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) return { ok: false, response: handleFolderSubrouteError(err) };
      throw err;
    }
  }
  const removedIds = await runInTx(sql, async (tx) => {
    const deleted = await tx`
      DELETE FROM folder_competitor_items
      WHERE folder_id = ${folderId} AND workspace_id = ${workspaceId} AND competitor_id = ANY(${ids}::int[])
      RETURNING competitor_id;
    `;
    const removed = [...new Set((deleted || []).map((r) => Number(r.competitor_id)).filter((n) => Number.isInteger(n) && n > 0))];
    if (removed.length > 0) {
      await reapOrphanedCreatorsAfterUnlink(tx, removed, workspaceId);
    }
    return removed;
  });
  return { ok: true, removedCount: removedIds.length, skippedCount: Math.max(0, ids.length - removedIds.length) };
}

export async function resolveFolderCreatorUnlinkInput(sql, request, { folderId = null, workspaceId = 1 } = {}) {
  const { searchParams } = request.paeApi;
  const body = await request.json().catch(() => ({}));
  const userRes = resolveNormalizedOptionalUsername(body, searchParams);
  if (!userRes.ok) return badReq('Valid Pinterest creator username is required');
  const checkOwnedCid = async (cid) => {
    let owned;
    try {
      owned = await assertCompetitorInWorkspace(sql, cid, workspaceId);
    } catch (err) {
      if (err?.status === 400 || err?.status === 404) return { ok: false, response: handleFolderSubrouteError(err) };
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
        AND LOWER(cp.username) = ${userRes.username}
      LIMIT 1;
    `;
    return existing?.id ? { ok: true, competitorId: Number(existing.id) } : { ok: true, skipped: true };
  }
  return { ok: false, response: jsonResponse({ success: false, error: 'Valid creator ID or username is required' }, 400) };
}
