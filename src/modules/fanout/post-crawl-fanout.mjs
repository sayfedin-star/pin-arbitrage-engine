/**
 * Post-Crawl Fan-Out Orchestrator & Notification Interface (`src/modules/fanout/post-crawl-fanout.mjs`)
 *
 * Layer L4a Leaf (`< 320 LOC`, 0 SCCs) importing ONLY `validators.mjs`, `cache-registry.mjs`,
 * `security-and-response.mjs`, `github-workflow.mjs`, and `./fanout-due-probes.mjs`.
 * Synchronously flushes workspace caches + bumps epochs (0ms visibility delay), applies a 20s
 * per-(workspace, prong) burst coalescing window, runs <10ms indexed due-probes, and fans out
 * zero-cookie operational workflows via `Promise.allSettled`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { safeWaitUntil, redactSecrets } from '../../http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../http/github-workflow.mjs';
import { flushWorkspaceFanoutCachesSync } from '../workspaces/workspace-invalidation.mjs';
import { probeCreatorsDue, probeDomainsDue, probeTaxonomyDue } from './fanout-due-probes.mjs';
import { handoffChainedNewbornRunIfWaiting } from './chained-newborn-handoff.mjs';
import {
  readPersistedFanoutCoalesceMs,
  writePersistedFanoutCoalesceMs
} from './fanout-coalesce-store.mjs';

export const POST_CRAWL_FANOUT_PATH = '/api/cache/post-crawl-fanout';
const FANOUT_COALESCE_WINDOW_MS = 120_000;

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
      workspace_id: wid === 'all' ? 'all' : String(wid),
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
      workspace_id: wid === 'all' ? 'all' : String(wid),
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
      mode: fid ? 'campaign_sync' : (kid ? 'keyword_sync' : (wid === 'all' ? 'scheduled_due' : 'workspace_sync')),
      workspace_id: wid === 'all' ? 'all' : String(wid),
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
  return flushWorkspaceFanoutCachesSync({ workspaceId, folderId, keywordId, scopes });
}

function collectPosIds(rows, col, target = new Set()) {
  if (rows && typeof rows[Symbol.iterator] === 'function') {
    for (const row of rows) {
      const id = parsePosInt(row?.[col]);
      if (id !== null) target.add(id);
    }
  }
  return target;
}

async function resolveFanoutWorkspaceIds({ sql, workspaceId, folderId, keywordId }) {
  const explicit = parsePosInt(workspaceId);
  if (explicit !== null) return [explicit];
  if (typeof sql !== 'function') return [];
  const resolved = new Set();
  if (folderId !== null) {
    collectPosIds(await sql`SELECT workspace_id FROM keyword_folders WHERE id = ${folderId} LIMIT 1;`, 'workspace_id', resolved);
  }
  if (keywordId !== null) {
    collectPosIds(await sql`SELECT DISTINCT workspace_id FROM workspace_keywords WHERE keyword_id = ${keywordId} ORDER BY workspace_id ASC;`, 'workspace_id', resolved);
  }
  return Array.from(resolved).sort((a, b) => a - b);
}

function parseTaxonomyAutoResumeInputs({ explicitWid, fid, kid, event }) {
  const params = new URLSearchParams(typeof event === 'string' ? event.trim() : '');
  const validModes = new Set(['scheduled_due', 'campaign_sync', 'keyword_sync', 'workspace_sync', 'cluster_sync']);
  const rawMode = String(params.get('mode') || '').trim();
  const mode = validModes.has(rawMode) ? rawMode : (fid ? 'campaign_sync' : (kid ? 'keyword_sync' : (explicitWid ? 'workspace_sync' : 'scheduled_due')));
  const kwId = kid ?? parsePosInt(params.get('kw'));
  const clusterId = parsePosInt(params.get('cluster'));
  const rawCountry = String(params.get('country') || 'US').trim().toUpperCase();
  const country = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : 'US';
  const rawTrigger = String(params.get('trigger') || 'cron').trim().toLowerCase();
  const triggerSource = ['manual', 'fanout', 'cron'].includes(rawTrigger) ? rawTrigger : 'cron';
  return {
    mode,
    workspace_id: explicitWid !== null ? String(explicitWid) : 'all',
    folder_id: fid !== null ? String(fid) : '',
    keyword_id: kwId !== null ? String(kwId) : '',
    cluster_id: clusterId !== null ? String(clusterId) : '',
    country,
    force_refresh: 'false',
    skip_wakeup: 'true',
    trigger_source: triggerSource
  };
}

async function runWorkspaceProngFanout({
  sql, env, wid, fid, kid, cleanSource, nowFn, coalesceWindowMs, dispatchWorkflowFn, probes
}) {
  const getNowMs = () => (typeof nowFn === 'function' ? nowFn() : Date.now());
  const sourceLower = cleanSource.toLowerCase();
  const outcomes = {};
  const pendingProngs = [];

  const buildCoalescedOutcome = (def, retryAfterMs) => ({
    dispatched: false, coalesced: true, due: null,
    retry_after_ms: Math.max(0, retryAfterMs), workflow: def.workflowFile
  });

  for (const def of PRONG_DEFS) {
    if (def.selfSources.has(sourceLower)) {
      outcomes[def.key] = { dispatched: false, skipped: 'self_source', due: 0, workflow: def.workflowFile };
      continue;
    }
    const globalAllKey = `all:${def.key}:all`;
    const wsAllKey = `${wid}:${def.key}:all`;
    const scopeKey = fid ? `${wid}:${def.key}:folder:${fid}` : (kid ? `${wid}:${def.key}:kw:${kid}` : wsAllKey);
    const coverKeys = scopeKey !== wsAllKey ? [scopeKey, wsAllKey, globalAllKey] : [wsAllKey, globalAllKey];

    const checkNowMs = getNowMs();
    let lastTs;
    for (const k of coverKeys) {
      const ts = fanoutBurstWindow.get(k);
      if (ts !== undefined && (lastTs === undefined || ts > lastTs)) lastTs = ts;
    }
    if ((lastTs === undefined || (checkNowMs - lastTs) >= coalesceWindowMs) && coalesceWindowMs > 0) {
      const persisted = await readPersistedFanoutCoalesceMs(sql, coverKeys);
      if (persisted && (lastTs === undefined || persisted.stampedAtMs > lastTs)) {
        lastTs = persisted.stampedAtMs;
        if (persisted.key) recordBurstStamp(persisted.key, persisted.stampedAtMs);
      }
    }
    if (lastTs !== undefined && (checkNowMs - lastTs) < coalesceWindowMs) {
      outcomes[def.key] = buildCoalescedOutcome(def, coalesceWindowMs - (checkNowMs - lastTs));
      continue;
    }

    let existingFlight = null;
    for (const k of coverKeys) {
      const f = inFlightProngDispatches.get(k);
      if (f) { existingFlight = f; break; }
    }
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
          return { dispatched: false, due: 0, workflow: def.workflowFile, error: redactSecrets(probeErr?.message || String(probeErr || 'probe_failed')) };
        }
        const dueCount = Number(probeVal.due ?? (probeVal.has_due ? 1 : 0)) || 0;
        const reason = probeVal.reason || (dueCount > 0 ? 'due' : 'fresh');
        if (dueCount <= 0) return { dispatched: false, due: 0, reason, workflow: def.workflowFile };
        let res;
        try {
          res = (await dispatchWorkflowFn(env, {
            workflowFile: def.workflowFile, allowPat: true, timeoutMs: 10000, inputs: def.buildInputs({ wid, fid, kid })
          })) || {};
        } catch (dispErr) {
          return { dispatched: false, due: dueCount, reason, workflow: def.workflowFile, error: redactSecrets(dispErr?.message || String(dispErr || 'dispatch_error')) };
        }
        const dispatched = Boolean(res?.ok);
        if (dispatched) {
          const stampedAtMs = getNowMs();
          flight.stampedAtMs = stampedAtMs;
          recordBurstStamp(scopeKey, stampedAtMs);
          if (coalesceWindowMs > 0) {
            await writePersistedFanoutCoalesceMs(sql, scopeKey, stampedAtMs, coalesceWindowMs);
          }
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
      outcomes[def.key] = buildCoalescedOutcome(def, coalesceWindowMs - elapsed);
      return;
    }
    outcomes[def.key] = { ...leaderOutcome, dispatched: false, coalesced: true };
  }));

  return outcomes;
}

export async function executePostCrawlFanout({
  sql = null, env = null, workspaceId = null, folderId = null,
  keywordId = null, intakeBatchId = null, runId = null,
  source = 'crawler', event = null, scopes = null,
  dispatchWorkflowFn = dispatchGitHubWorkflow, nowFn = Date.now,
  coalesceWindowMs = FANOUT_COALESCE_WINDOW_MS, probes = null
} = {}) {
  const explicitWid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  const kid = parsePosInt(keywordId);
  const parsedRunId = parsePosInt(runId);
  const cleanBatchId = typeof intakeBatchId === 'string' && intakeBatchId.trim() ? intakeBatchId.trim() : null;
  const normScopes = normalizeFanoutScopes(scopes);
  const cleanSource = String(source || 'crawler').trim() || 'crawler';
  const hasSql = typeof sql === 'function';
  const effCoalesce = Number.isFinite(Number(coalesceWindowMs)) && Number(coalesceWindowMs) >= 0
    ? Number(coalesceWindowMs)
    : FANOUT_COALESCE_WINDOW_MS;
  const runProngs = (wid, targetFid = fid, targetKid = kid) => runWorkspaceProngFanout({
    sql, env, wid, fid: targetFid, kid: targetKid, cleanSource, nowFn,
    coalesceWindowMs: effCoalesce, dispatchWorkflowFn, probes
  });
  const buildResult = ({ flushed = true, skipped = hasSql ? null : 'db_unavailable', wid = null, wids = [], targetFid = fid, targetKid = kid, epochs = null, dispatched = {}, extra = null }) => ({
    success: true, flushed, due_probes_skipped: skipped, workspace_id: wid, workspace_ids: wids,
    folder_id: targetFid, keyword_id: targetKid, source: cleanSource, epochs, dispatched,
    ...(parsedRunId !== null ? { run_id: parsedRunId } : {}),
    ...(cleanBatchId ? { intake_batch_id: cleanBatchId } : {}),
    ...(extra || {})
  });

  if (cleanSource.toLowerCase() === 'taxonomy_auto_resume') {
    const epochs = flushAffectedCachesSync({ workspaceId: explicitWid, folderId: fid, keywordId: kid, scopes: normScopes || ['taxonomy'] });
    const taxInputs = parseTaxonomyAutoResumeInputs({ explicitWid, fid, kid, event });
    let ghRes;
    try {
      ghRes = (await dispatchWorkflowFn(env, {
        workflowFile: 'taxonomy-harvester.yml',
        allowPat: true,
        timeoutMs: 10000,
        inputs: taxInputs
      })) || {};
    } catch (dispErr) {
      ghRes = { ok: false, status: 502, error: redactSecrets(dispErr?.message || String(dispErr || 'dispatch_error')) };
    }
    const dispatched = Boolean(ghRes?.ok);
    return buildResult({
      skipped: null,
      wid: explicitWid,
      wids: explicitWid !== null ? [explicitWid] : [],
      epochs,
      dispatched: {
        taxonomy: {
          dispatched,
          workflow: 'taxonomy-harvester.yml',
          status: Number(ghRes.status) || 0,
          inputs: taxInputs,
          ...(dispatched ? {} : { error: redactSecrets(ghRes.error || ghRes.code || 'dispatch_failed') })
        }
      }
    });
  }

  // Decouple global unscoped sweeps from parallel 3-prong fan-out: flush global caches only;
  // global cron sweeps run sequentially in their own staggered UTC windows.
  if (explicitWid === null && fid === null && kid === null) {
    const epochs = flushAffectedCachesSync({ workspaceId: null, folderId: null, keywordId: null, scopes: normScopes });
    return buildResult({
      skipped: 'global_schedule_decoupled',
      wids: [],
      targetFid: null,
      targetKid: null,
      epochs,
      dispatched: {}
    });
  }

  const wids = await resolveFanoutWorkspaceIds({ sql, workspaceId: explicitWid, folderId: fid, keywordId: kid });
  if (wids.length === 0) {
    return buildResult({ flushed: false, skipped: hasSql ? 'workspace_unresolved' : 'db_unavailable' });
  }

  if (wids.length === 1) {
    const wid = wids[0];
    const epochs = flushAffectedCachesSync({ workspaceId: wid, folderId: fid, keywordId: kid, scopes: normScopes });
    if (hasSql && cleanBatchId) {
      const handoff = await handoffChainedNewbornRunIfWaiting({
        sql, env, workspaceId: wid, intakeBatchId: cleanBatchId, dispatchWorkflowFn
      });
      if (handoff.deferred) {
        return buildResult({
          wid, wids: [wid], epochs,
          dispatched: { newborn: handoff.runs[0] },
          extra: {
            deferred_for_chained_newborn: true,
            chained_newborn_run_id: handoff.runs[0]?.run_id ?? null,
            chained_newborn_dispatched: true
          }
        });
      }
      const dispatched = await runProngs(wid);
      return buildResult({
        wid, wids: [wid], epochs, dispatched,
        extra: handoff.matched ? { deferred_for_chained_newborn: false, chained_newborn_handoff: handoff.runs } : null
      });
    }
    const dispatched = hasSql ? await runProngs(wid) : {};
    return buildResult({ wid, wids: [wid], epochs, dispatched });
  }

  const epochsByWorkspace = {};
  const dispatchedByWorkspace = {};
  for (const wid of wids) {
    epochsByWorkspace[wid] = flushAffectedCachesSync({ workspaceId: wid, folderId: fid, keywordId: kid, scopes: normScopes });
    if (hasSql) dispatchedByWorkspace[wid] = await runProngs(wid);
  }
  return buildResult({ wids, epochs: epochsByWorkspace, dispatched: dispatchedByWorkspace });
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
  return { scheduled: true, flushed: shouldPreFlush, workspace_id: wid, folder_id: fid, keyword_id: kid, epochs };
}

export function _resetFanoutBurstWindowForTest() {
  fanoutBurstWindow.clear();
  inFlightProngDispatches.clear();
}
