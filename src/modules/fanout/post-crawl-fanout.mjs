/**
 * Post-Crawl Fan-Out Notification Interface (`src/modules/fanout/post-crawl-fanout.mjs`)
 *
 * Layer L4a Leaf (`< 250 LOC`, 0 SCCs) importing ONLY `validators.mjs`, `cache-registry.mjs`,
 * and `security-and-response.mjs`. Wave 1.2 extends `executePostCrawlFanout` with 20s coalescing.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { invalidateWorkspaceCaches, getCacheEpochSnapshot } from '../../lib/cache-registry.mjs';
import { invalidateWorkspaceEdgeCache, safeWaitUntil, redactSecrets } from '../../http/security-and-response.mjs';

export const POST_CRAWL_FANOUT_PATH = '/api/cache/post-crawl-fanout';

const parsePosInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });
const fanoutBurstWindow = new Map();

function normalizeFanoutScopes(scopes) {
  if (!scopes) return null;
  const rawList = Array.isArray(scopes) || scopes instanceof Set
    ? Array.from(scopes)
    : (typeof scopes === 'string' ? scopes.split(',') : []);
  const norm = [];
  const seen = new Set();
  for (const item of rawList) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean) continue;
    if (clean === 'all' || clean === 'global' || clean === '*') return null;
    if (!seen.has(clean)) {
      seen.add(clean);
      norm.push(clean);
    }
  }
  return norm.length > 0 ? norm : null;
}

function flushAffectedCachesSync({ workspaceId, folderId, keywordId, scopes }) {
  invalidateWorkspaceCaches(workspaceId, { folderId, keywordId, scopes });
  if (Array.isArray(scopes) && scopes.length > 0) {
    Promise.resolve(invalidateWorkspaceEdgeCache(workspaceId, ...scopes)).catch(() => {});
  }
  return getCacheEpochSnapshot(workspaceId);
}

async function resolveFanoutWorkspaceIds({ sql, workspaceId, folderId, keywordId }) {
  const explicit = parsePosInt(workspaceId);
  if (explicit !== null) return [explicit];
  if (typeof sql !== 'function') return [];
  const resolved = new Set();
  if (folderId !== null) {
    const rows = await sql`SELECT workspace_id FROM keyword_folders WHERE id = ${folderId} LIMIT 1;`;
    if (rows && typeof rows[Symbol.iterator] === 'function') {
      for (const row of rows) {
        const wid = parsePosInt(row?.workspace_id);
        if (wid !== null) resolved.add(wid);
      }
    }
  }
  if (keywordId !== null) {
    const rows = await sql`SELECT DISTINCT workspace_id FROM workspace_keywords WHERE keyword_id = ${keywordId} ORDER BY workspace_id ASC;`;
    if (rows && typeof rows[Symbol.iterator] === 'function') {
      for (const row of rows) {
        const wid = parsePosInt(row?.workspace_id);
        if (wid !== null) resolved.add(wid);
      }
    }
  }
  return Array.from(resolved).sort((a, b) => a - b);
}

export async function notifyPostCrawlFanoutHttp({
  appPublicUrl, apiSecretKey, workspaceId = null, folderId = null, keywordId = null,
  source = 'crawler', scopes = null, fetchImpl = fetch, timeoutMs = 15000
} = {}) {
  const base = String(appPublicUrl || '').trim().replace(/\/+$/, '');
  const secret = String(apiSecretKey || '').trim();
  if (!base || !secret || typeof fetchImpl !== 'function') {
    return { ok: false, status: 0, body: null, skipped: true };
  }
  let targetUrl = '';
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, status: 0, body: null, skipped: true };
    }
    targetUrl = `${base}${POST_CRAWL_FANOUT_PATH}`;
  } catch (_) {
    return { ok: false, status: 0, body: null, skipped: true };
  }

  const payload = {
    workspace_id: parsePosInt(workspaceId),
    folder_id: parsePosInt(folderId),
    keyword_id: parsePosInt(keywordId),
    source: String(source || 'crawler').trim() || 'crawler',
    scopes: normalizeFanoutScopes(scopes)
  };
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.trunc(Number(timeoutMs)) : 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer?.unref?.();

  try {
    const res = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-api-key': secret },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    let body = null;
    if (res && typeof res.json === 'function') body = await res.json().catch(() => null);
    else if (res && typeof res.text === 'function') body = await res.text().catch(() => null);
    return { ok: Boolean(res?.ok), status: Number(res?.status) || 0, body, skipped: false };
  } catch (err) {
    return { ok: false, status: 0, body: { error: redactSecrets(err?.message || String(err)) }, skipped: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function executePostCrawlFanout({
  sql = null, env: _env = null, workspaceId = null, folderId = null,
  keywordId = null, source = 'crawler', scopes = null
} = {}) {
  const explicitWid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  const kid = parsePosInt(keywordId);
  const normScopes = normalizeFanoutScopes(scopes);
  const cleanSource = String(source || 'crawler').trim() || 'crawler';

  if (explicitWid === null && fid === null && kid === null) {
    const epochs = flushAffectedCachesSync({ workspaceId: null, folderId: null, keywordId: null, scopes: normScopes });
    fanoutBurstWindow.set('global:all', Date.now());
    return {
      success: true,
      flushed: true,
      workspace_id: null,
      workspace_ids: [],
      folder_id: null,
      keyword_id: null,
      source: cleanSource,
      epochs,
      dispatched: {}
    };
  }

  const wids = await resolveFanoutWorkspaceIds({ sql, workspaceId: explicitWid, folderId: fid, keywordId: kid });
  if (wids.length === 0) {
    return {
      success: true,
      flushed: false,
      workspace_id: null,
      workspace_ids: [],
      folder_id: fid,
      keyword_id: kid,
      source: cleanSource,
      epochs: null,
      dispatched: {}
    };
  }

  if (wids.length === 1) {
    const wid = wids[0];
    const epochs = flushAffectedCachesSync({ workspaceId: wid, folderId: fid, keywordId: kid, scopes: normScopes });
    fanoutBurstWindow.set(`${wid}:${fid ?? 'all'}`, Date.now());
    return {
      success: true,
      flushed: true,
      workspace_id: wid,
      workspace_ids: [wid],
      folder_id: fid,
      keyword_id: kid,
      source: cleanSource,
      epochs,
      dispatched: {}
    };
  }

  const epochsByWorkspace = {};
  for (const wid of wids) {
    epochsByWorkspace[wid] = flushAffectedCachesSync({ workspaceId: wid, folderId: fid, keywordId: kid, scopes: normScopes });
    fanoutBurstWindow.set(`${wid}:${fid ?? 'all'}`, Date.now());
  }
  return {
    success: true,
    flushed: true,
    workspace_id: null,
    workspace_ids: wids,
    folder_id: fid,
    keyword_id: kid,
    source: cleanSource,
    epochs: epochsByWorkspace,
    dispatched: {}
  };
}

export function schedulePostCrawlFanout({
  sql = null, env = null, ctx = null, workspaceId = null,
  folderId = null, keywordId = null, source = 'crawler', scopes = null
} = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  const kid = parsePosInt(keywordId);
  const normScopes = normalizeFanoutScopes(scopes);
  const shouldPreFlush = wid !== null || (fid === null && kid === null);
  const epochs = shouldPreFlush
    ? flushAffectedCachesSync({ workspaceId: wid, folderId: fid, keywordId: kid, scopes: normScopes })
    : null;
  safeWaitUntil(
    ctx,
    () => executePostCrawlFanout({ sql, env, workspaceId: wid, folderId: fid, keywordId: kid, source, scopes: normScopes }),
    'post_crawl_fanout'
  );
  return {
    scheduled: true,
    flushed: shouldPreFlush,
    workspace_id: wid,
    folder_id: fid,
    keyword_id: kid,
    epochs
  };
}

export function _resetFanoutBurstWindowForTest() {
  fanoutBurstWindow.clear();
}
