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
import { safeWaitUntil, redactSecrets } from '../../http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../http/github-workflow.mjs';
import { flushWorkspaceFanoutCachesSync } from '../workspaces/workspace-invalidation.mjs';
import { probeCreatorsDue, probeDomainsDue, probeTaxonomyDue } from './fanout-due-probes.mjs';
import { handoffChainedNewbornRunIfWaiting, markChainedNewbornDeferredForOvernight } from './chained-newborn-handoff.mjs';
import { readPersistedFanoutCoalesceMs, writePersistedFanoutCoalesceMs } from './fanout-coalesce-store.mjs';
import { runTaxonomyAutoResume } from './taxonomy-auto-resume.mjs';
import { evaluateOvernightCollision } from '../overnight/overnight-collision-guard.mjs';

export const POST_CRAWL_FANOUT_PATH = '/api/cache/post-crawl-fanout';
const FANOUT_COALESCE_WINDOW_MS = 120_000;
const MAX_BURST_ENTRIES = 2000;
const parsePosInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });
const fanoutBurstWindow = new Map();
const inFlightProngDispatches = new Map();

const PRONG_DEFS = Object.freeze([
  {
    key: 'creators', workflowFile: 'creator-profile-metrics.yml',
    selfSources: new Set(['creator_profile_metrics', 'creator-profile-metrics']),
    probe: (sql, ctx) => probeCreatorsDue(sql, ctx),
    buildInputs: ({ wid, fid }) => ({ mode: 'due_only', workspace_id: wid === 'all' ? 'all' : String(wid), ...(fid ? { folder_id: String(fid) } : {}), trigger_source: 'fanout' })
  },
  {
    key: 'domains', workflowFile: 'domain-intelligence.yml',
    selfSources: new Set(['domain_intelligence', 'domain-intelligence']),
    probe: (sql, ctx) => probeDomainsDue(sql, ctx),
    buildInputs: ({ wid, fid }) => ({ mode: 'full', workspace_id: wid === 'all' ? 'all' : String(wid), ...(fid ? { folder_id: String(fid) } : {}), trigger_source: 'fanout' })
  },
  {
    key: 'taxonomy', workflowFile: 'taxonomy-harvester.yml',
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

async function readCoalescedRetryAfterMs({ sql, coverKeys, nowMs, coalesceWindowMs }) {
  if (coalesceWindowMs <= 0) return null;
  let lastTs;
  for (const k of coverKeys) {
    const ts = fanoutBurstWindow.get(k);
    if (ts !== undefined && (lastTs === undefined || ts > lastTs)) lastTs = ts;
  }
  if (lastTs === undefined || (nowMs - lastTs) >= coalesceWindowMs) {
    const persisted = await readPersistedFanoutCoalesceMs(sql, coverKeys);
    if (persisted && (lastTs === undefined || persisted.stampedAtMs > lastTs)) {
      lastTs = persisted.stampedAtMs;
      if (persisted.key) recordBurstStamp(persisted.key, persisted.stampedAtMs);
    }
  }
  return (lastTs !== undefined && (nowMs - lastTs) < coalesceWindowMs)
    ? Math.max(0, coalesceWindowMs - (nowMs - lastTs))
    : null;
}

function findInFlightDispatch(coverKeys) {
  for (const k of coverKeys) {
    const f = inFlightProngDispatches.get(k);
    if (f) return f;
  }
  return null;
}

async function dispatchAndStampWorkflow({ sql, env, workflowFile, inputs, scopeKey, flight, getNowMs, coalesceWindowMs, dispatchWorkflowFn }) {
  let res;
  try {
    res = (await dispatchWorkflowFn(env, { workflowFile, allowPat: true, timeoutMs: 10000, inputs })) || {};
  } catch (dispErr) {
    return { dispatched: false, status: 502, error: redactSecrets(dispErr?.message || String(dispErr || 'dispatch_error')) };
  }
  const dispatched = Boolean(res?.ok);
  if (dispatched) {
    const stampedAtMs = getNowMs();
    flight.stampedAtMs = stampedAtMs;
    recordBurstStamp(scopeKey, stampedAtMs);
    if (coalesceWindowMs > 0) await writePersistedFanoutCoalesceMs(sql, scopeKey, stampedAtMs, coalesceWindowMs);
  }
  return {
    dispatched, status: Number(res.status) || 0,
    ...(dispatched ? {} : { error: redactSecrets(res.error || res.code || 'dispatch_failed') })
  };
}

async function runWorkspaceProngFanout({
  sql, env, wid, fid, kid, cleanSource, nowFn, coalesceWindowMs, dispatchWorkflowFn, probes
}) {
  const getNowMs = () => (typeof nowFn === 'function' ? nowFn() : Date.now());
  const sourceLower = cleanSource.toLowerCase();
  const outcomes = {};
  const readyProngs = [];
  const pendingProngs = [];
  const buildCoalescedOutcome = (def, retryAfterMs) => ({
    dispatched: false, coalesced: true, due: null, retry_after_ms: Math.max(0, retryAfterMs), workflow: def.workflowFile
  });

  // Pre-resolve coalesce windows for all prongs before spawning any flight.promise so
  // no async yield can interleave between creating prong-1's promise and awaiting it.
  for (const def of PRONG_DEFS) {
    if (def.selfSources.has(sourceLower)) {
      outcomes[def.key] = { dispatched: false, skipped: 'self_source', due: 0, workflow: def.workflowFile };
      continue;
    }
    const wsAllKey = `${wid}:${def.key}:all`;
    const scopeKey = fid ? `${wid}:${def.key}:folder:${fid}` : (kid ? `${wid}:${def.key}:kw:${kid}` : wsAllKey);
    const coverKeys = scopeKey !== wsAllKey ? [scopeKey, wsAllKey, `all:${def.key}:all`] : [wsAllKey, `all:${def.key}:all`];

    const retryAfterMs = await readCoalescedRetryAfterMs({ sql, coverKeys, nowMs: getNowMs(), coalesceWindowMs });
    if (retryAfterMs !== null) { outcomes[def.key] = buildCoalescedOutcome(def, retryAfterMs); continue; }

    readyProngs.push({ def, scopeKey, coverKeys });
  }

  for (const { def, scopeKey, coverKeys } of readyProngs) {
    if (coalesceWindowMs > 0) {
      let memLastTs;
      for (const k of coverKeys) {
        const ts = fanoutBurstWindow.get(k);
        if (ts !== undefined && (memLastTs === undefined || ts > memLastTs)) memLastTs = ts;
      }
      if (memLastTs !== undefined) {
        const elapsed = getNowMs() - memLastTs;
        if (elapsed < coalesceWindowMs) {
          outcomes[def.key] = buildCoalescedOutcome(def, coalesceWindowMs - elapsed);
          continue;
        }
      }
    }

    const existingFlight = findInFlightDispatch(coverKeys);
    if (existingFlight) { pendingProngs.push({ def, isFollower: true, flight: existingFlight }); continue; }

    const probeFn = typeof probes?.[def.key] === 'function' ? probes[def.key] : def.probe;
    const flight = { stampedAtMs: null, promise: null };
    inFlightProngDispatches.set(scopeKey, flight);
    flight.promise = (async () => {
      try {
        let probeVal;
        try {
          probeVal = (await probeFn(sql, { workspaceId: wid, folderId: fid, keywordId: kid })) || {};
        } catch (probeErr) {
          if (isFatalPgSqlError(probeErr)) throw probeErr;
          return { dispatched: false, due: 0, workflow: def.workflowFile, error: redactSecrets(probeErr?.message || String(probeErr || 'probe_failed')) };
        }
        const dueCount = Number(probeVal.due ?? (probeVal.has_due ? 1 : 0)) || 0;
        const reason = probeVal.reason || (dueCount > 0 ? 'due' : 'fresh');
        if (dueCount <= 0) return { dispatched: false, due: 0, reason, workflow: def.workflowFile };
        const out = await dispatchAndStampWorkflow({
          sql, env, workflowFile: def.workflowFile, inputs: def.buildInputs({ wid, fid, kid }),
          scopeKey, flight, getNowMs, coalesceWindowMs, dispatchWorkflowFn
        });
        return { ...out, due: dueCount, reason, workflow: def.workflowFile };
      } finally {
        if (inFlightProngDispatches.get(scopeKey) === flight) inFlightProngDispatches.delete(scopeKey);
      }
    })();
    // Mark rejection handled synchronously in V8; `await flight.promise` below still rethrows verbatim.
    flight.promise.catch(() => {});
    pendingProngs.push({ def, isFollower: false, flight });
  }

  if (pendingProngs.length === 0) return outcomes;
  await Promise.all(pendingProngs.map(async ({ def, isFollower, flight }) => {
    const leaderOutcome = await flight.promise;
    if (!isFollower) { outcomes[def.key] = leaderOutcome; return; }
    if (leaderOutcome?.dispatched) {
      outcomes[def.key] = buildCoalescedOutcome(def, coalesceWindowMs - Math.max(0, getNowMs() - (flight.stampedAtMs ?? getNowMs())));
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
  const checkOvernightDefer = async (workflowFile, targetWid, resArgs) => {
    if (!hasSql) return null;
    const d = await evaluateOvernightCollision(sql, { workflowFile, workspaceId: targetWid, isFanout: true, nowMs: typeof nowFn === 'function' ? nowFn() : Date.now() });
    if (d.action !== 'defer') return null;
    return buildResult({ ...resArgs, skipped: 'overnight_active', dispatched: {}, extra: { deferred_overnight_active: true, code: d.code, active_stage: d.active_stage, active_workflow: d.active_workflow, retry_after_seconds: d.retry_after_seconds, message: d.message } });
  };

  if (cleanSource.toLowerCase() === 'taxonomy_auto_resume') {
    const epochs = flushAffectedCachesSync({ workspaceId: explicitWid, folderId: fid, keywordId: kid, scopes: normScopes || ['taxonomy'] });
    const deferred = await checkOvernightDefer('taxonomy-harvester.yml', explicitWid ?? 'all', { wid: explicitWid, wids: explicitWid !== null ? [explicitWid] : [], epochs });
    if (deferred) return deferred;
    const taxOutcome = await runTaxonomyAutoResume({
      sql, env, explicitWid, fid, kid, event, nowFn,
      coalesceWindowMs: effCoalesce, dispatchWorkflowFn,
      readCoalescedRetryAfterMs, findInFlightDispatch, dispatchAndStampWorkflow,
      inFlightDispatches: inFlightProngDispatches
    });
    return buildResult({
      skipped: null,
      wid: explicitWid,
      wids: explicitWid !== null ? [explicitWid] : [],
      epochs,
      dispatched: { taxonomy: taxOutcome }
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
    const deferred = await checkOvernightDefer(null, wid, { wid, wids: [wid], epochs });
    if (deferred) {
      if (hasSql && cleanBatchId) {
        const markRes = await markChainedNewbornDeferredForOvernight({
          sql, workspaceId: wid, intakeBatchId: cleanBatchId
        });
        if (markRes.run_ids.length > 0) {
          deferred.chained_newborn_deferred_ids = markRes.run_ids;
        }
      }
      return deferred;
    }
    let handoff = null;
    if (hasSql && cleanBatchId) {
      handoff = await handoffChainedNewbornRunIfWaiting({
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
    }
    const dispatched = hasSql ? await runProngs(wid) : {};
    return buildResult({
      wid, wids: [wid], epochs, dispatched,
      extra: handoff?.matched ? { deferred_for_chained_newborn: false, chained_newborn_handoff: handoff.runs } : null
    });
  }

  const epochsByWorkspace = {};
  for (const wid of wids) {
    epochsByWorkspace[wid] = flushAffectedCachesSync({ workspaceId: wid, folderId: fid, keywordId: kid, scopes: normScopes });
  }
  const deferred = await checkOvernightDefer(null, 'all', { wids, epochs: epochsByWorkspace });
  if (deferred) return deferred;
  const dispatchedByWorkspace = {};
  for (const wid of wids) {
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
