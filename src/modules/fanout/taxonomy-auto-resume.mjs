/**
 * Taxonomy Auto-Resume Coalesced Dispatcher (`src/modules/fanout/taxonomy-auto-resume.mjs`)
 *
 * Pure Layer-4a leaf (`< 80 NL`, 0 SCCs) extracted from `post-crawl-fanout.mjs`.
 * Parses `taxonomy_auto_resume` event parameters and dispatches `taxonomy-harvester.yml`
 * through the caller's burst-coalescing and singleflight primitives.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';

const parsePosInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });
const VALID_TAXONOMY_MODES = new Set([
  'scheduled_due',
  'campaign_sync',
  'keyword_sync',
  'workspace_sync',
  'cluster_sync'
]);

function parseTaxonomyAutoResumeInputs({ explicitWid, fid, kid, event }) {
  const params = new URLSearchParams(typeof event === 'string' ? event.trim() : '');
  const rawMode = String(params.get('mode') || '').trim();
  const mode = VALID_TAXONOMY_MODES.has(rawMode)
    ? rawMode
    : (fid ? 'campaign_sync' : (kid ? 'keyword_sync' : (explicitWid ? 'workspace_sync' : 'scheduled_due')));
  const kwId = kid ?? parsePosInt(params.get('kw'));
  const clusterId = parsePosInt(params.get('cluster'));
  const rawCountry = String(params.get('country') || 'US').trim().toUpperCase();
  const rawTrigger = String(params.get('trigger') || 'cron').trim().toLowerCase();
  return {
    mode, workspace_id: explicitWid !== null ? String(explicitWid) : 'all',
    folder_id: fid !== null ? String(fid) : '', keyword_id: kwId !== null ? String(kwId) : '',
    cluster_id: clusterId !== null ? String(clusterId) : '',
    country: /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : 'US',
    force_refresh: 'false', skip_wakeup: 'true',
    trigger_source: ['manual', 'fanout', 'cron'].includes(rawTrigger) ? rawTrigger : 'cron'
  };
}

export async function runTaxonomyAutoResume({
  sql, env, explicitWid, fid, kid, event, nowFn, coalesceWindowMs, dispatchWorkflowFn,
  readCoalescedRetryAfterMs, findInFlightDispatch, dispatchAndStampWorkflow, inFlightDispatches
}) {
  const taxInputs = parseTaxonomyAutoResumeInputs({ explicitWid, fid, kid, event });
  const getNowMs = () => (typeof nowFn === 'function' ? nowFn() : Date.now());
  const baseKey = `taxonomy_auto_resume:${taxInputs.workspace_id}:${taxInputs.mode}`;
  const exactKey = `${baseKey}:${taxInputs.folder_id || 'all'}:${taxInputs.keyword_id || 'all'}:${taxInputs.cluster_id || 'all'}`;
  const broadKey = `${baseKey}:all:all:all`;
  const coverKeys = exactKey !== broadKey ? [exactKey, broadKey] : [broadKey];
  const mkCoalesced = (retryAfterMs) => ({
    dispatched: false, coalesced: true, retry_after_ms: Math.max(0, retryAfterMs),
    workflow: 'taxonomy-harvester.yml', inputs: taxInputs
  });

  const retryAfterMs = await readCoalescedRetryAfterMs({ sql, coverKeys, nowMs: getNowMs(), coalesceWindowMs });
  if (retryAfterMs !== null) return mkCoalesced(retryAfterMs);

  const existingFlight = findInFlightDispatch(coverKeys);
  if (existingFlight) {
    const leader = await existingFlight.promise;
    if (leader?.dispatched) {
      return mkCoalesced(coalesceWindowMs - Math.max(0, getNowMs() - (existingFlight.stampedAtMs ?? getNowMs())));
    }
    return { ...leader, dispatched: false, coalesced: true, inputs: taxInputs };
  }

  const flight = { stampedAtMs: null, promise: null };
  inFlightDispatches.set(exactKey, flight);
  flight.promise = (async () => {
    try {
      const out = await dispatchAndStampWorkflow({
        sql, env, workflowFile: 'taxonomy-harvester.yml', inputs: taxInputs,
        scopeKey: exactKey, flight, getNowMs, coalesceWindowMs, dispatchWorkflowFn
      });
      return { ...out, workflow: 'taxonomy-harvester.yml', inputs: taxInputs };
    } finally {
      if (inFlightDispatches.get(exactKey) === flight) inFlightDispatches.delete(exactKey);
    }
  })();
  return await flight.promise;
}
