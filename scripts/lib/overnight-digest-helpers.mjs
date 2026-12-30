/**
 * scripts/lib/overnight-digest-helpers.mjs
 *
 * Stage 8 Overnight Digest Markdown renderer and SSRF-hardened anomaly webhook dispatcher
 * (`< 330 NL`, 0 SCCs, strict `^https://`, no redirects, bounded response reads, secret redaction).
 */

import { cancelResponseBody, readBoundedResponseText } from '../../src/lib/bounded-response.mjs';
import { safeExternalFetch, validateSafeExternalUrl } from '../../src/lib/net-guard.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { renderMarkdownTable } from './fleet-matrix.mjs';
import { formatBytes } from './overnight-digest-telemetry.mjs';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_RETRY_DELAY_MS = 2_000;
const MAX_WEBHOOK_ERROR_BODY_BYTES = 4096;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const SLACK_WEBHOOK_PATH_RE = /\/services\/[^\s"'<>]+/gi;
const DISCORD_WEBHOOK_PATH_RE = /\/api\/webhooks\/[^\s"'<>]+/gi;

function collectWebhookSecretTokens(urlCandidates) {
  const tokens = new Set();
  const addToken = (tok, minLen = 8) => {
    const s = String(tok || '').trim();
    if (s.length >= minLen) tokens.add(s);
  };
  for (const candidate of urlCandidates) {
    const clean = String(candidate || '').trim();
    if (!clean) continue;
    addToken(clean, 8);
    try {
      const parsed = new URL(clean);
      addToken(parsed.toString(), 8);
      const pathAndSearch = `${parsed.pathname}${parsed.search}`;
      if (pathAndSearch && pathAndSearch !== '/') addToken(pathAndSearch, 4);
      if (parsed.pathname && parsed.pathname !== '/') addToken(parsed.pathname, 8);
      for (const seg of parsed.pathname.split('/')) {
        addToken(seg, 12);
        try { addToken(decodeURIComponent(seg), 12); } catch (_) {}
      }
      for (const val of parsed.searchParams.values()) {
        addToken(val, 12);
        try { addToken(encodeURIComponent(val), 12); } catch (_) {}
      }
    } catch (_) {}
  }
  return [...tokens].sort((a, b) => b.length - a.length);
}

function sanitizeWebhookError(raw, rawWebhookUrl = '', normalizedWebhookUrl = '') {
  let msg = String(raw || '');
  for (const tok of collectWebhookSecretTokens([rawWebhookUrl, normalizedWebhookUrl])) {
    msg = msg.split(tok).join('[REDACTED_WEBHOOK_SECRET]');
  }
  msg = msg
    .replace(SLACK_WEBHOOK_PATH_RE, '/services/[REDACTED_WEBHOOK_PATH]')
    .replace(DISCORD_WEBHOOK_PATH_RE, '/api/webhooks/[REDACTED_WEBHOOK_PATH]');
  return redactSecrets(msg).replace(/[\r\n\0]+/g, ' ').trim().slice(0, 240);
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function sanitizeMdCell(val, maxLen = 120) {
  return redactSecrets(String(val ?? '')).replace(/[\r\n\0|]+/g, ' ').trim().slice(0, maxLen);
}

function formatStageBadge(result, optionalPass2 = false, disabledBySetting = false, skippedZeroDue = false) {
  if (result === 'success') return '✅ success';
  if (result === 'failure') return '❌ failure';
  if (result === 'cancelled') return '🛑 cancelled';
  if (result === 'skipped') {
    if (disabledBySetting === true) return '⏸️ skipped (disabled in /settings)';
    if (skippedZeroDue === true) return '⏭️ skipped (0 due)';
    return optionalPass2 ? '⏭️ skipped (not needed)' : '⏭️ skipped';
  }
  return '⚪ unknown';
}

function formatSignedBytes(deltaBytes) {
  if (deltaBytes === null || deltaBytes === undefined || !Number.isFinite(Number(deltaBytes))) return '—';
  const n = Math.trunc(Number(deltaBytes));
  if (n === 0) return '0 B';
  return n > 0 ? `+${formatBytes(n)}` : formatBytes(n);
}

export function validateAlertWebhookUrl(rawUrl, { allowPrivateHosts = false } = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, reason: 'Webhook URL is empty.' };
  if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false, reason: 'Webhook URL contains control characters.' };
  let parsed;
  try { parsed = new URL(trimmed); } catch (_) { return { ok: false, reason: 'Invalid webhook URL syntax.' }; }
  if (parsed.protocol !== 'https:') return { ok: false, reason: `Webhook URL must use https: (got ${parsed.protocol}).` };
  if (parsed.username || parsed.password) return { ok: false, reason: 'Webhook URL must not embed username/password credentials.' };
  if (!allowPrivateHosts) {
    const ssrf = validateSafeExternalUrl(trimmed);
    if (!ssrf.safe) return { ok: false, reason: `Webhook URL blocked by SSRF policy (${ssrf.reason}).` };
  }
  return { ok: true, url: parsed.toString(), host: parsed.host };
}

export function buildAnomalyWebhookPayload(digest) {
  const anomalies = Array.isArray(digest?.anomalies) ? digest.anomalies : [];
  const severity = String(digest?.severity || (anomalies.length > 0 ? 'warning' : 'ok'));
  const icon = severity === 'critical' ? '🚨' : '⚠️';
  const header = `${icon} PAE Overnight Anomaly (${digest?.utc_date || 'unknown'} | ${severity.toUpperCase()} | ${anomalies.length} issue${anomalies.length === 1 ? '' : 's'})`;
  const bullets = anomalies.slice(0, 8).map((a) => `- [${a.code}] ${redactSecrets(a.message || '')}`);
  if (anomalies.length > 8) bullets.push(`- (+${anomalies.length - 8} more anomalies)`);
  if (digest?.run_url) bullets.push(`Run: ${digest.run_url}`);
  const alertText = [header, ...bullets].join('\n').slice(0, 1900);
  const p1a = digest?.phase1a_auth || {};
  const p1b = digest?.phase1b || {};
  const p1bBatches = digest?.phase1b_batches || {};
  const p1bStubs = digest?.phase1b_stamped_stubs || {};

  return {
    text: alertText, content: alertText, event: 'pae_overnight_anomaly',
    utc_date: digest?.utc_date || null, github_run_id: digest?.github_run_id || null,
    severity, anomalies,
    summary: {
      trigger_origin: digest?.trigger_origin || 'manual',
      workspace_scope: digest?.workspace_scope || 'all',
      cron_drift_minutes: digest?.cron_drift?.drift_minutes ?? null,
      pidgets_deferred: Number(p1b.pidgets_deferred || 0),
      phase1b_remaining_due: Number(p1b.remaining_due || 0),
      phase1b_current_unfinished_batches: toNonNegInt(p1bBatches.current_unfinished_batches),
      phase1b_current_unfinished_pins: toNonNegInt(p1bBatches.current_unfinished_pins),
      phase1b_current_seeding_incomplete: toNonNegInt(p1bBatches.current_seeding_incomplete),
      phase1b_stale_unfinished_batches: toNonNegInt(p1bBatches.stale_unfinished_batches),
      phase1b_stale_unfinished_pins: toNonNegInt(p1bBatches.stale_unfinished_pins),
      phase1b_stamped_stubs_total: Number(p1b.stamped_stubs_total ?? p1bStubs.stamped_stubs_total ?? p1bStubs.stamped_stubs_today_db ?? 0),
      phase1b_stamped_stubs_today_db: Number(p1bStubs.stamped_stubs_today_db ?? p1b.stamped_stubs_today_db ?? 0),
      phase1b_same_day_attempt_skipped_total: Number(p1b.same_day_attempt_skipped_total ?? p1bStubs.total_same_day_attempt_skipped ?? 0),
      phase1a_cookie_enabled_workspaces: Number(p1a.cookie_enabled_workspaces || 0),
      phase1a_crawled_keywords_today: Number(p1a.crawled_keywords_today || 0),
      phase1a_clean_auth_keywords_today: Number(p1a.clean_auth_keywords_today || 0),
      phase1a_degraded_keywords_today: Number(p1a.degraded_keywords_today || 0),
      phase1a_degraded_ratio: Number(p1a.degraded_ratio || 0),
      phase1a_active_keywords_total: toNonNegInt(p1a.active_keywords_total),
      phase1a_active_crawled_today: toNonNegInt(p1a.active_crawled_today),
      phase1a_uncrawled_keywords_today: toNonNegInt(p1a.uncrawled_keywords_today),
      phase1a_coverage_ratio: typeof p1a.coverage_ratio === 'number' && Number.isFinite(p1a.coverage_ratio) ? p1a.coverage_ratio : 1,
      phase1a_stranded_leases_count: toNonNegInt(p1a.stranded_leases_count),
      phase1a_terminal_remaining_due: p1a.terminal_remaining_phase1a_due ?? null,
      phase1a_terminal_needs_resume: p1a.terminal_needs_phase1a_resume === true,
      stage7_stage: digest?.stage7?.tail_stage || '',
      stage7_http_status: Number(digest?.stage7?.http_status || 0),
      stage7_error_count: Number(digest?.stage7?.error_count || 0),
      cookie_healthy_count: Number(digest?.cookie_pool?.healthy_count || 0),
      cookie_total_count: Number(digest?.cookie_pool?.total_cookies || 0),
      cookie_max_daily_requests: Number(digest?.cookie_pool?.max_cookie_daily_requests || 0),
      cookie_aimd_floor_latched_count: toNonNegInt(digest?.cookie_pool?.aimd_floor_latched_count),
      wake_shield_armed: digest?.wake_shield_state?.armed === true,
      wake_shield_consecutive_misses: toNonNegInt(digest?.wake_shield_state?.consecutive_misses),
      db_size_bytes: Number(digest?.database?.db_size_bytes || 0),
      db_size_delta_bytes: digest?.database?.db_size_delta_bytes ?? null,
      db_size_delta_pct: digest?.database?.db_size_delta_pct ?? null,
      run_url: digest?.run_url || ''
    }
  };
}

export async function dispatchOvernightAnomalyWebhook(digest, {
  webhookUrl = '', fetchImpl = null,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMs = DEFAULT_WEBHOOK_TIMEOUT_MS, retryDelayMs = DEFAULT_WEBHOOK_RETRY_DELAY_MS,
  allowPrivateHosts = false, logger = console
} = {}) {
  const anomalies = Array.isArray(digest?.anomalies) ? digest.anomalies : [];
  const rawUrl = String(webhookUrl || '').trim();
  if (anomalies.length === 0) {
    return { configured: Boolean(rawUrl), attempted: false, sent: false, skipped_reason: 'no_anomalies', status: 0, attempts: 0, error: null };
  }
  if (!rawUrl) {
    return { configured: false, attempted: false, sent: false, skipped_reason: 'webhook_not_configured', status: 0, attempts: 0, error: null };
  }

  const check = validateAlertWebhookUrl(rawUrl, { allowPrivateHosts });
  if (!check.ok) {
    const errMsg = sanitizeWebhookError(check.reason, rawUrl);
    logger?.error?.(`::warning::Overnight anomaly webhook skipped: ${errMsg}`);
    return { configured: true, attempted: false, sent: false, skipped_reason: 'invalid_url', status: 0, attempts: 0, error: errMsg };
  }

  const body = JSON.stringify(buildAnomalyWebhookPayload(digest));
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'pin-arbitrage-engine-overnight-digest/1.0' };
  const maxAttempts = 2;
  let [status, attempts, lastError] = [0, 0, ''];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    status = 0;
    lastError = '';
    let nonRetryableError = false;
    let res = null;
    try {
      res = typeof fetchImpl === 'function'
        ? await fetchImpl(check.url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
        : await safeExternalFetch(check.url, { method: 'POST', headers, body, followRedirects: false, redirect: 'manual', timeoutMs });
      status = Number(res?.status || 0);
      if (status >= 200 && status < 300) {
        await cancelResponseBody(res);
        logger?.log?.(`[overnight-digest] Anomaly alert webhook delivered to ${check.host} (HTTP ${status}, attempt ${attempt}/${maxAttempts}).`);
        return { configured: true, attempted: true, sent: true, skipped_reason: null, status, attempts, error: null };
      }
      if (status >= 300 && status < 400) {
        await cancelResponseBody(res);
        lastError = `Redirect blocked (HTTP ${status})`;
        break;
      }
      const snippet = await readBoundedResponseText(res, MAX_WEBHOOK_ERROR_BODY_BYTES).catch(() => '');
      lastError = sanitizeWebhookError(`HTTP ${status}${snippet ? `: ${snippet}` : ''}`, rawUrl, check.url);
    } catch (err) {
      status = 0;
      const errDetail = `${err?.message || ''} ${err?.cause?.message || ''}`;
      if (err?.name === 'SsrfBlockedError' || err?.code === 'SSRF_BLOCKED' || /\bredirect/i.test(errDetail)) nonRetryableError = true;
      lastError = sanitizeWebhookError(err?.message || String(err), rawUrl, check.url);
    } finally {
      await cancelResponseBody(res);
    }

    const retryable = !nonRetryableError && (status === 0 || (status >= 500 && status <= 599));
    if (retryable && attempt < maxAttempts) {
      if (retryDelayMs > 0) await sleepImpl(retryDelayMs);
      continue;
    }
    break;
  }

  const finalError = lastError || `Webhook delivery failed (HTTP ${status})`;
  logger?.error?.(`::warning::Overnight anomaly webhook delivery failed (${check.host}): ${finalError}`);
  return { configured: true, attempted: true, sent: false, skipped_reason: null, status, attempts, error: finalError };
}

export function renderOvernightDigestMarkdown(digest) {
  const severity = String(digest?.severity || 'ok');
  const badge = severity === 'critical'
    ? '🚨 **CRITICAL ANOMALIES DETECTED**'
    : (severity === 'warning' ? '⚠️ **WARNINGS DETECTED**' : '✅ **ALL SYSTEMS HEALTHY**');

  const cd = digest?.cron_drift || {};
  const p1b = digest?.phase1b || {};
  const p1a = digest?.phase1a_auth || {};
  const s7 = digest?.stage7 || {};
  const cp = digest?.cookie_pool || {};
  const db = digest?.database || {};
  const wh = digest?.webhook || {};
  const anomalies = Array.isArray(digest?.anomalies) ? digest.anomalies : [];

  const parts = [
    `## Stage 8: Overnight Turbo Train Digest (${sanitizeMdCell(digest?.utc_date || 'unknown')})\n`,
    `Status: ${badge} | Trigger: \`${sanitizeMdCell(digest?.trigger_origin || 'manual')}\` | Scope: \`${sanitizeMdCell(digest?.workspace_scope || 'all')}\` | Run ID: \`${sanitizeMdCell(digest?.github_run_id || 'local')}\`\n`
  ];

  const stageRows = (Array.isArray(digest?.stages) ? digest.stages : []).map((s) => [
    sanitizeMdCell(s.label),
    formatStageBadge(s.result, s.optional_pass2, s.disabled_by_setting, s.skipped_zero_due)
  ]);
  parts.push('### 1. Pipeline Stage Outcomes\n' + renderMarkdownTable(['Stage', 'Outcome'], stageRows, ['left', 'left']));

  const driftStr = typeof cd.drift_minutes === 'number'
    ? `${cd.drift_minutes >= 0 ? '+' : ''}${cd.drift_minutes} min (scheduled ${sanitizeMdCell(cd.scheduled_for_utc)} -> started ${sanitizeMdCell(cd.run_started_at)})`
    : `n/a (${sanitizeMdCell(cd.trigger_origin || 'manual')})`;
  const dbDeltaStr = db.db_size_delta_bytes !== null && db.db_size_delta_bytes !== undefined
    ? `${formatSignedBytes(db.db_size_delta_bytes)} (${db.db_size_delta_pct !== null ? `${db.db_size_delta_pct >= 0 ? '+' : ''}${db.db_size_delta_pct}%` : 'n/a'} vs ${sanitizeMdCell(db.previous_utc_date || 'prior')})`
    : 'No prior digest baseline';
  const p1aActiveTotal = toNonNegInt(p1a.active_keywords_total);
  const p1aActiveCrawled = p1aActiveTotal > 0 ? Math.min(p1aActiveTotal, toNonNegInt(p1a.active_crawled_today)) : 0;
  const p1aUncrawled = p1aActiveTotal > 0
    ? (typeof p1a.uncrawled_keywords_today === 'number' && Number.isFinite(p1a.uncrawled_keywords_today)
      ? Math.min(p1aActiveTotal, toNonNegInt(p1a.uncrawled_keywords_today))
      : Math.max(0, p1aActiveTotal - p1aActiveCrawled))
    : toNonNegInt(p1a.uncrawled_keywords_today);
  const p1aCovRatio = p1aActiveTotal > 0
    ? (typeof p1a.coverage_ratio === 'number' && Number.isFinite(p1a.coverage_ratio)
      ? Math.min(1, Math.max(0, p1a.coverage_ratio))
      : (p1aActiveCrawled / p1aActiveTotal))
    : 1;
  const p1aStrandedLeases = toNonNegInt(p1a.stranded_leases_count);
  const p1aCoverageStr = p1aActiveTotal > 0
    ? `${p1aActiveCrawled}/${p1aActiveTotal} crawled (${(p1aCovRatio * 100).toFixed(1)}%, uncrawled=${p1aUncrawled}, stranded_leases=${p1aStrandedLeases})`
    : ((p1aStrandedLeases > 0 || p1aUncrawled > 0 || p1a.terminal_needs_phase1a_resume === true)
      ? `0/0 crawled (uncrawled=${p1aUncrawled}, stranded_leases=${p1aStrandedLeases}${p1a.terminal_needs_phase1a_resume === true ? ', needs_resume=true' : ''})`
      : 'n/a (0 active keywords)');
  const p1aStr = Number(p1a.cookie_enabled_workspaces || 0) > 0
    ? `clean=${p1a.clean_auth_keywords_today || 0}/${p1a.crawled_keywords_today || 0} (degraded=${p1a.degraded_keywords_today || 0}, soft_blocked=${p1a.soft_blocked_today || 0}, partial=${p1a.partial_today || 0}, missing_auth=${p1a.missing_auth_today || 0}, cookie_ws=${p1a.cookie_enabled_workspaces})`
    : 'n/a (0 cookie-enabled workspaces)';
  const p1bStubs = digest?.phase1b_stamped_stubs || {};
  const p1bBatches = digest?.phase1b_batches || {};
  const p1bBatchesStr = `current_unfinished=${toNonNegInt(p1bBatches.current_unfinished_batches)} (${toNonNegInt(p1bBatches.current_unfinished_pins)} pins${toNonNegInt(p1bBatches.current_seeding_incomplete) > 0 ? `, seeding_incomplete=${toNonNegInt(p1bBatches.current_seeding_incomplete)}` : ''}) · stale_prior=${toNonNegInt(p1bBatches.stale_unfinished_batches)} (${toNonNegInt(p1bBatches.stale_unfinished_pins)} pins)`;
  const stampedTotal = Number(p1b.stamped_stubs_total ?? p1bStubs.stamped_stubs_total ?? p1bStubs.stamped_stubs_today_db ?? 0);
  const stampedDb = Number(p1bStubs.stamped_stubs_today_db ?? p1b.stamped_stubs_today_db ?? 0);
  const stampedManifest = Number(p1bStubs.total_stamped_stubs ?? p1b.total_stamped_stubs ?? 0);
  const attemptSkipped = Number(p1b.same_day_attempt_skipped_total ?? p1bStubs.total_same_day_attempt_skipped ?? p1b.total_same_day_attempt_skipped ?? 0);

  parts.push('### 2. Core Overnight Telemetry\n' + renderMarkdownTable(
    ['Dimension', 'Metric'],
    [
      ['Cron Drift', driftStr],
      ['Phase 1A Active Coverage', p1aCoverageStr],
      ['Phase 1A Auth-SERP Coverage', p1aStr],
      ['Phase 1B PidgetsDeferred', `${p1b.pidgets_deferred || 0} (latest transient=${p1b.latest_transient_deferred || 0}, total=${p1b.total_transient_deferred || 0}, recovered=${p1b.recovered_transient_deferred || 0}, remaining_due=${p1b.remaining_due || 0})`],
      ['Phase 1B Work Batches', p1bBatchesStr],
      ['Phase 1B Stamped Stubs', `${stampedTotal} distinct (db_today=${stampedDb}, manifest_stamped=${stampedManifest}, same_day_attempt_skipped=${attemptSkipped})`],
      ['Stage 7 Tail Drain', `result=${sanitizeMdCell(s7.result || 'unknown')} · http=${s7.http_status || 0} · stage=${sanitizeMdCell(s7.tail_stage || 'n/a')} · dispatched=${s7.dispatched_count || 0} · errors=${s7.error_count || 0}`],
      ['Cookie Pool Health', `healthy=${cp.healthy_count || 0}/${cp.total_cookies || 0} (enabled=${cp.enabled_cookies || 0}, cooldown=${cp.cooldown_count || 0}, expired=${cp.expired_count || 0}${toNonNegInt(cp.aimd_floor_latched_count) > 0 ? `, aimd_floor_latched=${toNonNegInt(cp.aimd_floor_latched_count)}` : ''})`],
      ['Cookie Daily Requests (UTC)', `total=${cp.total_daily_requests || 0} · max_single_cookie=${cp.max_cookie_daily_requests || 0}`],
      ['PG16 Database Size', `${formatBytes(db.db_size_bytes || 0)} — ${dbDeltaStr}`],
      ['Anomaly Webhook', wh.sent ? `Sent (HTTP ${wh.status})` : (wh.error ? `Delivery failed: ${sanitizeMdCell(wh.error)}` : `Not sent (${sanitizeMdCell(wh.skipped_reason || 'no_anomalies')})`)]
    ],
    ['left', 'left']
  ));

  const topTables = Array.isArray(db.top_tables) ? db.top_tables : [];
  if (topTables.length > 0) {
    parts.push('### 3. Top 10 PG16 Tables by Total Size\n' + renderMarkdownTable(
      ['Table', 'Total Size', 'Delta vs Prior'],
      topTables.map((t) => [sanitizeMdCell(t.table_name), formatBytes(t.total_bytes), formatSignedBytes(t.delta_bytes)]),
      ['left', 'right', 'right']
    ));
  }

  if (anomalies.length > 0) {
    parts.push('### 4. Anomalies\n' + renderMarkdownTable(
      ['Severity', 'Code', 'Detail'],
      anomalies.map((a) => [sanitizeMdCell(a.severity), `\`${sanitizeMdCell(a.code)}\``, sanitizeMdCell(a.message)]),
      ['left', 'left', 'left']
    ));
  }

  return `${parts.join('\n')}\n`;
}
