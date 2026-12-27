/**
 * scripts/lib/newborn-fleet-consolidate-io.mjs
 *
 * Server-PAT HTTP callbacks (partial auto-resume + sequential `scheduled_rehunt` chaining)
 * and Stage-2 Markdown telemetry renderer extracted from `newborn-fleet-consolidate-helpers.mjs`.
 */

import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { cancelResponseBody, readBoundedResponseText } from '../../src/lib/bounded-response.mjs';
import { assertSafeAuthenticatedUrl } from '../../src/lib/safe-callback-url.mjs';
import { renderMarkdownTable } from './fleet-runner.mjs';

const RETRYABLE_HTTP_STATUSES = new Set([0, 502, 503, 504]);

async function postServerPatJson({
  path,
  workspaceId,
  bodyObj,
  env = process.env,
  fetchImpl = null,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxAttempts = 3,
  logLabel = 'callback'
}) {
  const baseUrl = String(env?.APP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env?.API_SECRET_KEY || '').trim();
  if (!baseUrl || !apiKey) {
    return {
      attempted: false,
      triggered: false,
      skipped: true,
      reason: !apiKey ? 'missing_api_secret_key' : 'missing_app_public_url',
      status: 0
    };
  }
  const doFetch = typeof fetchImpl === 'function'
    ? fetchImpl
    : (typeof env?.NEWBORN_RESUME_FETCH_IMPL === 'function' ? env.NEWBORN_RESUME_FETCH_IMPL : globalThis.fetch);
  if (typeof doFetch !== 'function') {
    return { attempted: false, triggered: false, skipped: true, reason: 'fetch_unavailable', status: 0 };
  }

  const targetUrl = `${baseUrl}${path}`;
  try {
    assertSafeAuthenticatedUrl(targetUrl, { label: 'APP_PUBLIC_URL' });
  } catch (err) {
    const safeErr = redactSecrets(err?.message || String(err)).slice(0, 200);
    console.warn(`[newborn-fleet-consolidate] Refusing insecure Server-PAT ${logLabel} URL: ${safeErr}`);
    return { attempted: false, triggered: false, skipped: false, reason: 'insecure_callback_url', status: 0, error: safeErr, targetUrl: redactSecrets(targetUrl) };
  }
  const payload = JSON.stringify(bodyObj);
  let status = 0;
  let lastError = '';
  const attemptsCap = Math.max(1, Math.min(5, Number(maxAttempts) || 3));

  for (let attempt = 1; attempt <= attemptsCap; attempt++) {
    status = 0;
    lastError = '';
    try {
      const res = await doFetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'x-workspace-id': String(workspaceId)
        },
        body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(25_000)
      });
      status = Number(res?.status || 0);
      if (status >= 200 && status < 300) {
        await cancelResponseBody(res);
        return { attempted: true, triggered: true, status, attempts: attempt, targetUrl };
      }
      const txt = await readBoundedResponseText(res, 64 * 1024).catch(() => '');
      lastError = redactSecrets(txt).slice(0, 200);
    } catch (err) {
      status = 0;
      lastError = redactSecrets(err?.message || String(err)).slice(0, 200);
    }
    if (RETRYABLE_HTTP_STATUSES.has(status) && attempt < attemptsCap) {
      await sleepImpl(attempt * 3000);
      continue;
    }
    break;
  }

  console.warn(`[newborn-fleet-consolidate] Server-PAT ${logLabel} failed (HTTP ${status}): ${lastError}`);
  return { attempted: true, triggered: false, status, error: lastError, targetUrl };
}

/**
 * Invokes server-PAT `POST /api/newborn/runs/:id/resume` AFTER `status = 'partial'` is committed.
 */
export function triggerServerPatAutoResume({
  runId,
  workspaceId,
  env = process.env,
  fetchImpl = null,
  sleepImpl = undefined,
  maxAttempts = 3
} = {}) {
  return postServerPatJson({
    path: `/api/newborn/runs/${encodeURIComponent(String(runId))}/resume`,
    workspaceId,
    bodyObj: { workspace_id: Number(workspaceId), source: 'newborn_consolidate_auto_resume' },
    env,
    fetchImpl,
    sleepImpl,
    maxAttempts,
    logLabel: `auto-resume for run #${runId}`
  });
}

/**
 * Invokes server-PAT `POST /api/newborn/scheduled-rehunt/trigger?source=rehunt_chain`
 * strictly AFTER terminal `newborn_runs.status` is committed so due campaigns drain
 * sequentially within the operational daily Newborn campaign cap (`WORKSPACE_OPERATIONAL_DEFAULTS`) without GHA drops.
 */
export function triggerScheduledRehuntChain({
  workspaceId,
  globalHandoff = undefined,
  env = process.env,
  fetchImpl = null,
  sleepImpl = undefined,
  maxAttempts = 3
} = {}) {
  return postServerPatJson({
    path: '/api/newborn/scheduled-rehunt/trigger?source=rehunt_chain',
    workspaceId,
    bodyObj: { workspace_id: Number(workspaceId), source: 'rehunt_chain', ...(globalHandoff === false ? { global_handoff: false } : {}) },
    env,
    fetchImpl,
    sleepImpl,
    maxAttempts,
    logLabel: `rehunt_chain for workspace #${workspaceId}`
  });
}

export function buildNewbornTelemetryMarkdown({ consolidatedRun, overview }) {
  const c = overview.counts || {};
  let md = '## Newborn Breakout Hunter — Executive Telemetry Summary\n\n';
  if (consolidatedRun) {
    md += `### Consolidated Fleet Run #${consolidatedRun.run_id}\n\n`
      + `- **Final Status**: \`${consolidatedRun.status}\` (Shards: **${consolidatedRun.shards_completed}/${consolidatedRun.shards_total}** ok, **${consolidatedRun.shards_failed}** failed)\n`
      + `- **Funnel**: **${consolidatedRun.scrolled_pins}** scrolled -> **${consolidatedRun.verified_winners}** winners (**${consolidatedRun.golden_pins_count}** golden, **${consolidatedRun.net_new_pins || 0}** net-new)\n`;
    if (consolidatedRun.auto_resume?.eligible) {
      md += `- **Auto-Resume**: triggered=\`${Boolean(consolidatedRun.auto_resume.triggered)}\` (attempt ${consolidatedRun.auto_resume.resume_attempt + 1}/${consolidatedRun.auto_resume.max_attempts}, pending=${consolidatedRun.auto_resume.pending_work_items})\n`;
    }
    if (consolidatedRun.rehunt_chain?.attempted) {
      md += `- **Re-Hunt Chain**: triggered=\`${Boolean(consolidatedRun.rehunt_chain.triggered)}\` (HTTP ${consolidatedRun.rehunt_chain.status || 0})\n`;
    }
    md += '\n';
  }
  md += renderMarkdownTable(
    ['Metric', 'Count / Status'],
    [
      ['**Staged Candidates**', `**${c.total_candidates || 0}** (Daily Catch: **${c.daily_catch_count || 0}**)`],
      ['**Golden Pins**', `**${c.golden_pins_count || 0}** (Avg Score: \`${c.avg_golden_score || 0}\`)`],
      ['**Linkless Vacuums**', `**${c.linkless_vacuum_count || 0}**`],
      ['**Watchlist / Promoted**', `**${c.watchlist_count || 0}** / **${c.promoted_count || 0}**`],
      ['**Daily Velocity Anchors**', `**${c.active_daily_anchors_count || 0}**`],
      ['**Cookie Zone**', `\`${overview.cookie_status?.zone_routing_mode || 'guest_zero_cookie_fallback'}\``]
    ],
    ['left', 'center']
  ) + '\n';
  if (Array.isArray(overview.crossover_highlights) && overview.crossover_highlights.length > 0) {
    md += '### Top Semantic Crossover Clusters (Opaque IDs)\n\n' + renderMarkdownTable(
      ['Cluster', 'Conviction', 'Pins', 'Golden', 'Linkless %', 'Avg Repin/d'],
      overview.crossover_highlights.slice(0, 8).map((cl, idx) => [
        `\`${cl.id ? `Cluster #${cl.id}` : `Cluster #${idx + 1}`}\``,
        `**${cl.conviction_score}**`, cl.pin_count, cl.golden_pin_count, `${cl.linkless_share_pct}%`, `+${cl.avg_repin_per_day}/d`
      ]),
      ['left', 'center', 'center', 'center', 'center', 'center']
    ) + '\n';
  }
  return md;
}
