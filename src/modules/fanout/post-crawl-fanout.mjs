/**
 * Post-Crawl Fan-Out Orchestrator & Notification Interface (`src/modules/fanout/post-crawl-fanout.mjs`)
 *
 * Layer L4a Leaf (`< 320 LOC`, 0 SCCs) importing ONLY `validators.mjs`, `cache-registry.mjs`,
 * `security-and-response.mjs`, `github-workflow.mjs`, and `./fanout-due-probes.mjs`.
 * Synchronously flushes workspace caches + bumps epochs (0ms visibility delay), applies a 20s
 * per-(workspace, prong) burst coalescing window, runs <10ms indexed due-probes, and fans out
 * zero-cookie operational workflows via `Promise.allSettled`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { invalidateWorkspaceCaches, getCacheEpochSnapshot } from '../../lib/cache-registry.mjs';
import { invalidateWorkspaceEdgeCache, safeWaitUntil, redactSecrets } from '../../http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../http/github-workflow.mjs';
import { probeCreatorsDue, probeDomainsDue, probeTaxonomyDue } from './fanout-due-probes.mjs';

export const POST_CRAWL_FANOUT_PATH = '/api/cache/post-crawl-fanout';
export const FANOUT_COALESCE_WINDOW_MS = 20_000;

const MAX_BURST_ENTRIES = 2000;
const parsePosInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });
const fanoutBurstWindow = new Map();
const inFlightProngDispatches = new Map();

const PRONG_DEFS = Object.freeze([
  {
    key: 'creators',
    workflowFile: 'creator-profile-metrics.yml',
    selfSources: new Set(['creator_profile_metrics', 'creator-profile-metrics']),
    probe: (sql, ctx) => probeCreatorsDue(sql, ctx),
    buildInputs: ({ wid, fid }) => ({
      mode: 'due_only',
      workspace_id: String(wid),
      ...(fid ? { folder_id: String(fid) } : {}),
      trigger_source: 'fanout'
    })
  },
  {
    key: 'domains',
    workflowFile: 'domain-intelligence.yml',
    selfSources: new Set(['domain_intelligence', 'domain-intelligence']),
    probe: (sql, ctx) => probeDomainsDue(sql, ctx),
    buildInputs: ({ wid, fid }) => ({
      mode: 'full',
      workspace_id: String(wid),
      ...(fid ? { folder_id: String(fid) } : {}),
      trigger_source: 'fanout'
    })
  },
  {
    key: 'taxonomy',
    workflowFile: 'taxonomy-harvester.yml',
    selfSources: new Set(['taxonomy_harvester', 'taxonomy-harvester']),
    probe: (sql, ctx) => probeTaxonomyDue(sql, ctx),
    buildInputs: ({ wid, fid, kid }) => ({
      mode: fid ? 'campaign_sync' : (kid ? 'keyword_sync' : 'workspace_sync'),
      workspace_id: String(wid),
      ...(fid ? { folder_id: String(fid) } : {}),
      ...(kid ? { keyword_id: String(kid) } : {}),
      trigger_source: 'fanout'
    })
  }
]);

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
    if (!seen.has(clean)) { seen.add(clean); norm.push(clean); }
  }
  return norm.length > 0 ? norm : null;
}

function recordBurstStamp(key, nowMs) {
  if (!fanoutBurstWindow.has(key) && fanoutBurstWindow.size >= MAX_BURST_ENTRIES) {
    const oldest = fanoutBurstWindow.keys().next().value;
    if (oldest !== undefined) fanoutBurstWindow.delete(oldest);
  }
  fanoutBurstWindow.delete(key);
  fanoutBurstWindow.set(key, nowMs);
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

async function resolveAllActiveWorkspaceIds(sql) {
  if (typeof sql !== 'function') return [];
  try {
    const rows = await sql`SELECT id FROM workspaces ORDER BY id ASC LIMIT 50;`;
    if (!rows || typeof rows[Symbol.iterator] !== 'function') return [];
    const wids = [];
    for (const r of rows) {
      const wid = parsePosInt(r?.id);
      if (wid !== null) wids.push(wid);
    }
    return wids;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return [];
  }
}

async function runWorkspaceProngFanout({
  sql, env, wid, fid, kid, cleanSource, nowFn, coalesceWindowMs, dispatchWorkflowFn, probes
}) {
  const getNowMs = () => (typeof nowFn === 'function' ? nowFn() : Date.now());
  const sourceLower = cleanSource.toLowerCase();
  const outcomes = {};
  const pendingProngs = [];

  for (const def of PRONG_DEFS) {
    if (def.selfSources.has(sourceLower)) {
      outcomes[def.key] = { dispatched: false, skipped: 'self_source', due: 0, workflow: def.workflowFile };
      continue;
    }
    const wsAllKey = `${wid}:${def.key}:all`;
    const scopeKey = fid ? `${wid}:${def.key}:folder:${fid}` : (kid ? `${wid}:${def.key}:kw:${kid}` : wsAllKey);
    const checkNowMs = getNowMs();
    const scopeTs = fanoutBurstWindow.get(scopeKey);
    const allTs = scopeKey !== wsAllKey ? fanoutBurstWindow.get(wsAllKey) : undefined;
    const lastTs = (allTs !== undefined && (scopeTs === undefined || allTs > scopeTs)) ? allTs : scopeTs;
    if (lastTs !== undefined && (checkNowMs - lastTs) < coalesceWindowMs) {
      outcomes[def.key] = {
        dispatched: false,
        coalesced: true,
        due: null,
        retry_after_ms: Math.max(0, coalesceWindowMs - (checkNowMs - lastTs)),
        workflow: def.workflowFile
      };
      continue;
    }

    const existingFlight = inFlightProngDispatches.get(scopeKey)
      || (scopeKey !== wsAllKey ? inFlightProngDispatches.get(wsAllKey) : null);
    if (existingFlight) {
      pendingProngs.push({ def, isFollower: true, flight: existingFlight });
      continue;
    }

    const probeFn = typeof probes?.[def.key] === 'function' ? probes[def.key] : def.probe;
    const flight = { stampedAtMs: null, promise: null };
    inFlightProngDispatches.set(scopeKey, flight);
    flight.promise = (async () => {
      try {
        let probeVal;
        try {
          probeVal = (await probeFn(sql, { workspaceId: wid, folderId: fid, keywordId: kid })) || {};
        } catch (probeErr) {
          return {
            dispatched: false,
            due: 0,
            workflow: def.workflowFile,
            error: redactSecrets(probeErr?.message || String(probeErr || 'probe_failed'))
          };
        }
        const dueCount = Number(probeVal.due ?? (probeVal.has_due ? 1 : 0)) || 0;
        const reason = probeVal.reason || (dueCount > 0 ? 'due' : 'fresh');
        if (dueCount <= 0) {
          return { dispatched: false, due: 0, reason, workflow: def.workflowFile };
        }
        let res;
        try {
          res = (await dispatchWorkflowFn(env, {
            workflowFile: def.workflowFile,
            allowPat: true,
            timeoutMs: 10000,
            inputs: def.buildInputs({ wid, fid, kid })
          })) || {};
        } catch (dispErr) {
          return {
            dispatched: false,
            due: dueCount,
            reason,
            workflow: def.workflowFile,
            error: redactSecrets(dispErr?.message || String(dispErr || 'dispatch_error'))
          };
        }
        const dispatched = Boolean(res?.ok);
        if (dispatched) {
          const stampedAtMs = getNowMs();
          flight.stampedAtMs = stampedAtMs;
          recordBurstStamp(scopeKey, stampedAtMs);
        }
        return {
          dispatched,
          due: dueCount,
          reason,
          workflow: def.workflowFile,
          status: Number(res.status) || 0,
          ...(dispatched ? {} : { error: redactSecrets(res.error || res.code || 'dispatch_failed') })
        };
      } finally {
        if (inFlightProngDispatches.get(scopeKey) === flight) {
          inFlightProngDispatches.delete(scopeKey);
        }
      }
    })();
    pendingProngs.push({ def, isFollower: false, flight });
  }

  if (pendingProngs.length === 0) return outcomes;

  await Promise.all(pendingProngs.map(async ({ def, isFollower, flight }) => {
    const leaderOutcome = await flight.promise;
    if (!isFollower) {
      outcomes[def.key] = leaderOutcome;
      return;
    }
    if (leaderOutcome?.dispatched) {
      const elapsed = Math.max(0, getNowMs() - (flight.stampedAtMs ?? getNowMs()));
      outcomes[def.key] = {
        dispatched: false,
        coalesced: true,
        due: null,
        retry_after_ms: Math.max(0, coalesceWindowMs - elapsed),
        workflow: def.workflowFile
      };
      return;
    }
    outcomes[def.key] = { ...leaderOutcome, dispatched: false, coalesced: true };
  }));

  return outcomes;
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
  sql = null, env = null, workspaceId = null, folderId = null,
  keywordId = null, source = 'crawler', scopes = null,
  dispatchWorkflowFn = dispatchGitHubWorkflow, nowFn = Date.now,
  coalesceWindowMs = FANOUT_COALESCE_WINDOW_MS, probes = null
} = {}) {
  const explicitWid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  const kid = parsePosInt(keywordId);
  const normScopes = normalizeFanoutScopes(scopes);
  const cleanSource = String(source || 'crawler').trim() || 'crawler';
  const hasSql = typeof sql === 'function';
  const effCoalesce = Number.isFinite(Number(coalesceWindowMs)) && Number(coalesceWindowMs) >= 0
    ? Number(coalesceWindowMs)
    : FANOUT_COALESCE_WINDOW_MS;

  if (explicitWid === null && fid === null && kid === null) {
    const epochs = flushAffectedCachesSync({ workspaceId: null, folderId: null, keywordId: null, scopes: normScopes });
    if (!hasSql) {
      return {
        success: true, flushed: true, due_probes_skipped: 'db_unavailable',
        workspace_id: null, workspace_ids: [], folder_id: null, keyword_id: null,
        source: cleanSource, epochs, dispatched: {}
      };
    }
    const activeWids = await resolveAllActiveWorkspaceIds(sql);
    const dispatchedByWs = {};
    for (const wid of activeWids) {
      dispatchedByWs[wid] = await runWorkspaceProngFanout({
        sql, env, wid, fid: null, kid: null, cleanSource, nowFn,
        coalesceWindowMs: effCoalesce, dispatchWorkflowFn, probes
      });
    }
    return {
      success: true, flushed: true, due_probes_skipped: null,
      workspace_id: null, workspace_ids: activeWids, folder_id: null, keyword_id: null,
      source: cleanSource, epochs, dispatched: dispatchedByWs
    };
  }

  const wids = await resolveFanoutWorkspaceIds({ sql, workspaceId: explicitWid, folderId: fid, keywordId: kid });
  if (wids.length === 0) {
    return {
      success: true, flushed: false, due_probes_skipped: hasSql ? 'workspace_unresolved' : 'db_unavailable',
      workspace_id: null, workspace_ids: [], folder_id: fid, keyword_id: kid,
      source: cleanSource, epochs: null, dispatched: {}
    };
  }

  if (wids.length === 1) {
    const wid = wids[0];
    const epochs = flushAffectedCachesSync({ workspaceId: wid, folderId: fid, keywordId: kid, scopes: normScopes });
    const dispatched = hasSql
      ? await runWorkspaceProngFanout({
        sql, env, wid, fid, kid, cleanSource, nowFn,
        coalesceWindowMs: effCoalesce, dispatchWorkflowFn, probes
      })
      : {};
    return {
      success: true, flushed: true, due_probes_skipped: hasSql ? null : 'db_unavailable',
      workspace_id: wid, workspace_ids: [wid], folder_id: fid, keyword_id: kid,
      source: cleanSource, epochs, dispatched
    };
  }

  const epochsByWorkspace = {};
  const dispatchedByWorkspace = {};
  for (const wid of wids) {
    epochsByWorkspace[wid] = flushAffectedCachesSync({ workspaceId: wid, folderId: fid, keywordId: kid, scopes: normScopes });
    if (hasSql) {
      dispatchedByWorkspace[wid] = await runWorkspaceProngFanout({
        sql, env, wid, fid, kid, cleanSource, nowFn,
        coalesceWindowMs: effCoalesce, dispatchWorkflowFn, probes
      });
    }
  }
  return {
    success: true, flushed: true, due_probes_skipped: hasSql ? null : 'db_unavailable',
    workspace_id: null, workspace_ids: wids, folder_id: fid, keyword_id: kid,
    source: cleanSource, epochs: epochsByWorkspace, dispatched: dispatchedByWorkspace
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
  inFlightProngDispatches.clear();
}
