#!/usr/bin/env node

/**
 * .github/actions/notify-fanout/main.mjs
 *
 * Self-contained bare Node 24 action entrypoint (Node core built-ins ONLY, 0 third-party deps,
 * 0 imports outside `.github/actions/notify-fanout/` so `sparse-checkout` works on `ubuntu-slim`).
 * Consolidates authenticated POST notifications & emits bounded structured `$GITHUB_OUTPUT` fields.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const RETRYABLE_STATUSES = new Set([0, 502, 503, 504]);
const RETRYABLE_JSON_ERRORS = new Set(['INSTANCE_WAKING', 'MACHINE_COOLDOWN', 'GATEWAY_TIMEOUT', 'DB_UNAVAILABLE']);
const MAX_RESPONSE_BODY_BYTES = 64 * 1024;

const SECRET_FIELD_LIST = [
  'password', 'passwd', 'pwd', 'secret', 'token', 'shield_pin', 'shield-pin', 'session_hmac_secret',
  'session-hmac-secret', 'api_secret_key_prev', 'api-secret-key-prev', 'api_secret_key', 'api-secret-key',
  'api_key', 'api-key', 'apikey', 'x-api-key', 'x_api_key', 'admin_key', 'admin-key', 'internal_ingest_key',
  'internal-ingest-key', 'pae_internal_secret', 'pae-internal-secret', 'pin_arbitrage_secret', 'pin-arbitrage-secret',
  'arbitrage_secret', 'arbitrage-secret', 'instabox_api_key', 'instabox-api-key', 'ib_api_key', 'ib-api-key',
  'instabox_machine_id', 'instabox-machine-id',
  'github_token', 'github-token', 'github_pat', 'github-pat', 'gh_token', 'gh-token', 'cookie_encryption_key_prev',
  'cookie-encryption-key-prev', 'cookie_encryption_key', 'cookie-encryption-key', 'cf_access_client_id',
  'cf-access-client-id', 'cf_access_client_secret', 'cf-access-client-secret', 'cf_authorization', 'cf-authorization',
  'cf_access_jwt_assertion', 'cf-access-jwt-assertion', 'cloudflare_api_token', 'cloudflare-api-token',
  'cloudflare_account_id', 'cloudflare-account-id', 'tunnel_service_token_id', 'tunnel-service-token-id',
  'tunnel_service_token_secret', 'tunnel-service-token-secret', 'x-pae-edge-auth', 'x_pae_edge_auth', 'x-pae-csrf',
  'x-csrf-token', 'pae_shield_auth', 'pae_session', 'pinterest_cookie_enc', 'pinterest_cookie', 'cookie_enc',
  'cookie-enc', 'vps_ssh_private_key', 'vps-ssh-private-key', 'vps_deploy_hook_url', 'vps-deploy-hook-url',
  'ssh_private_key', 'ssh-private-key', 'overnight_alert_webhook_url', 'overnight-alert-webhook-url',
  'dispatch_lease_token', 'dispatch-lease-token', 'database_url', 'database-url'
];
const SECRET_FIELD_NAMES = SECRET_FIELD_LIST.join('|');
export const getSecretFieldNamesForTest = () => Object.freeze([...SECRET_FIELD_LIST]);

const BEARER_TOKEN_RE = /(Bearer\s+)(?!\[REDACTED(?:_[A-Z0-9_]+)?\]|token(?:\s+(?:or|required|missing|invalid|header|must|is)\b))[^\s,;'"<>]+/gi;
const AUTH_SCHEME_TOKEN_RE = /(\b(?:proxy-)?authorization["']?\s*[=:]\s*(?:["'])?(?:Basic|Digest|Token)\s+)(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[^\s,;'"<>}]+/gi;
const ENC_V1_ENVELOPE_RE = /\benc:v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+\b/g;
const URL_USERINFO_RE = /((?:https?|wss?):\/\/)[^\s"'<>/?#,;)]+@/gi;
const PEM_BEGIN_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY(?: BLOCK)?-----/gi;
const PEM_END_PRIVATE_KEY_RE = /-----END [A-Z0-9 -]{0,40}PRIVATE KEY(?: BLOCK)?-----/gi;
const SECRET_QUERY_PARAM_RE = new RegExp(`([?&](?:${SECRET_FIELD_NAMES})=)(?!\\[REDACTED(?:_[A-Z0-9_]+)?\\])[^&\\s"'<>]+`, 'gi');
const SECRET_KV_RE = new RegExp(
  `\\b((?:${SECRET_FIELD_NAMES})["']?\\s*[=:]\\s*)(?!["']?\\[REDACTED(?:_[A-Z0-9_]+)?\\])(?:(["'])(?:(?!\\2)[^\\r\\n])+\\2|[^\\s,;'"&}]+)`,
  'gi'
);

function redactPemPrivateKeys(str) {
  if (!str || !str.includes('-----')) return str;
  PEM_BEGIN_PRIVATE_KEY_RE.lastIndex = 0;
  PEM_END_PRIVATE_KEY_RE.lastIndex = 0;
  let [out, cursor, nextEnd, noMoreEnds, match] = ['', 0, null, false, null];
  while ((match = PEM_BEGIN_PRIVATE_KEY_RE.exec(str)) !== null) {
    const beginEnd = match.index + match[0].length;
    out += str.slice(cursor, match.index);
    while (!noMoreEnds && (!nextEnd || nextEnd.index < beginEnd)) {
      if (PEM_END_PRIVATE_KEY_RE.lastIndex < beginEnd) PEM_END_PRIVATE_KEY_RE.lastIndex = beginEnd;
      nextEnd = PEM_END_PRIVATE_KEY_RE.exec(str);
      if (!nextEnd) noMoreEnds = true;
    }
    if (nextEnd && nextEnd.index >= beginEnd) {
      cursor = nextEnd.index + nextEnd[0].length;
      PEM_BEGIN_PRIVATE_KEY_RE.lastIndex = cursor;
      nextEnd = null;
    } else cursor = beginEnd;
    out += '[REDACTED_PRIVATE_KEY]';
  }
  PEM_BEGIN_PRIVATE_KEY_RE.lastIndex = 0;
  PEM_END_PRIVATE_KEY_RE.lastIndex = 0;
  return (cursor === 0 ? str : out + str.slice(cursor)).replace(PEM_END_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');
}

function redactCredentialSecrets(str) {
  if (!str || typeof str !== 'string') return '';
  return redactPemPrivateKeys(str)
    .replace(ENC_V1_ENVELOPE_RE, '[REDACTED_ENC_V1]')
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DATABASE_URL]')
    .replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(BEARER_TOKEN_RE, '$1[REDACTED_TOKEN]')
    .replace(AUTH_SCHEME_TOKEN_RE, '$1[REDACTED_TOKEN]')
    .replace(/\bibk_[A-Za-z0-9_-]{4,}\b/g, '[REDACTED_INSTABOX_KEY]')
    .replace(/(gh[pousr]_[A-Za-z0-9_]{10,})/gi, '[REDACTED_GH_TOKEN]')
    .replace(/(github_pat_[A-Za-z0-9_]{10,})/gi, '[REDACTED_GH_PAT]')
    .replace(/(_pinterest_sess=)(?:"[^"]*"|'[^']*'|[^;\s"']+)/gi, '$1[REDACTED_COOKIE]')
    .replace(SECRET_QUERY_PARAM_RE, '$1[REDACTED]')
    .replace(SECRET_KV_RE, (_m, prefix, quote) => (quote ? `${prefix}${quote}[REDACTED]${quote}` : `${prefix}[REDACTED]`));
}

export const redactCredentialSecretsForTest = redactCredentialSecrets;

function isLoopbackHostname(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return Boolean(host && (host === 'localhost' || host === '::1' || host === '127.0.0.1' || (net.isIPv4(host) && host.startsWith('127.'))));
}

function assertSafeAuthenticatedUrl(rawUrl, label = 'APP_PUBLIC_URL') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error(`Missing ${label}.`);
  let parsed;
  try { parsed = new URL(trimmed); } catch (_) { throw new Error(`Invalid ${label}: ${redactCredentialSecrets(trimmed)}`); }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && proto !== 'http:') throw new Error(`Unsupported ${label} protocol "${proto}" (requires https:).`);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (parsed.username || parsed.password) throw new Error(`Refusing ${label} with embedded URL credentials (host="${redactCredentialSecrets(hostname)}").`);
  if (proto === 'http:' && !isLoopbackHostname(hostname)) {
    throw new Error(`Refusing cleartext "${proto}" ${label} for non-loopback host "${redactCredentialSecrets(hostname)}" (https: required).`);
  }
  return parsed;
}

async function cancelResponseBody(res) {
  try { if (res?.body && !res.bodyUsed && typeof res.body.cancel === 'function') await res.body.cancel(); } catch (_) {}
}

async function readBoundedResponseText(res, maxBytes = MAX_RESPONSE_BODY_BYTES) {
  if (!res) return '';
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.trunc(Number(maxBytes)) : MAX_RESPONSE_BODY_BYTES;
  const rawLen = typeof res?.headers?.get === 'function' ? res.headers.get('content-length') : null;
  if (rawLen !== null && rawLen !== '' && Number.isFinite(Number(rawLen)) && Number(rawLen) > limit) {
    await cancelResponseBody(res);
    throw new Error(`HTTP response body exceeded max limit (${Number(rawLen)} > ${limit} bytes)`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = value instanceof Uint8Array ? value : (typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value));
        totalBytes += buf.byteLength;
        if (totalBytes > limit) {
          await reader.cancel().catch(() => {});
          throw new Error(`HTTP response body exceeded max limit (${totalBytes} > ${limit} bytes)`);
        }
        chunks.push(buf);
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    return new TextDecoder('utf-8').decode(Buffer.concat(chunks, totalBytes));
  }
  if (typeof res.text === 'function') {
    const text = String((await res.text()) ?? '');
    if (Buffer.byteLength(text, 'utf8') > limit) throw new Error(`HTTP response body exceeded max limit (> ${limit} bytes)`);
    return text;
  }
  return '';
}

function readActionInput(env, hyphenName, fallback = '') {
  const raw = env[`INPUT_${hyphenName.toUpperCase()}`] ?? env[`INPUT_${hyphenName.toUpperCase().replace(/-/g, '_')}`];
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  return trimmed === '' ? fallback : trimmed;
}

function parseScopesInput(rawScopes) {
  const str = String(rawScopes || '').trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    const parsed = JSON.parse(str);
    return Array.isArray(parsed) ? parsed.map((s) => String(s || '').trim()).filter(Boolean) : [];
  }
  return str.split(',').map((s) => s.trim()).filter(Boolean);
}

const clampInt = (raw, fallback, min, max) => {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};
const redactSecret = (text, secret) => {
  let out = String(text ?? '');
  const raw = String(secret ?? '');
  if (!raw) return out;
  const frags = new Set();
  if (raw.length >= 4) frags.add(raw);
  const trimmed = raw.trim();
  if (trimmed.length >= 4) frags.add(trimmed);
  if (/[\r\n\0]/.test(raw)) {
    for (const part of raw.split(/[\r\n\0]+/)) {
      const p = part.trim();
      if (p.length >= 4) frags.add(p);
    }
  }
  for (const frag of [...frags].sort((a, b) => b.length - a.length)) {
    if (out.includes(frag)) out = out.split(frag).join('***');
  }
  return out;
};
const parseFailOnError = (env) => ['true', '1', 'yes'].includes(readActionInput(env, 'fail-on-error', 'false').toLowerCase());
const sanitizeText = (val, secret, maxLen = 200) => redactCredentialSecrets(redactSecret(String(val ?? ''), secret)).slice(0, maxLen);
const sanitizeSingleLineOutput = (val, secret, maxLen = 64) => sanitizeText(val, secret, maxLen).replace(/[\r\n\0]+/g, ' ').trim().slice(0, maxLen);
const toNonNegInt = (val) => (Number.isFinite(Number(val)) && Number(val) > 0 ? Math.trunc(Number(val)) : 0);

function buildNotifyOutputs({ status = 0, summary = null, ok = false, secret = '' } = {}) {
  const tailStage = sanitizeSingleLineOutput(summary?.stage || '', secret, 64);
  const cutoffReached = summary?.cutoff_reached === true || tailStage === 'cutoff_reached';
  return {
    http_status: String(toNonNegInt(status)),
    tail_stage: tailStage,
    cutoff_reached: cutoffReached ? 'true' : 'false',
    dispatched_count: String(toNonNegInt(summary?.dispatched_count)),
    error_count: String(Math.max(toNonNegInt(summary?.error_count), ok ? 0 : 1)),
    outcome_ok: ok ? 'true' : 'false'
  };
}

function emitGitHubOutputs(env, outputs) {
  const outPath = String(env?.GITHUB_OUTPUT || '').trim();
  if (!outPath || !outputs) return false;
  try {
    const lines = Object.entries(outputs).map(([k, v]) => `${k}=${String(v ?? '').replace(/[\r\n\0]+/g, ' ')}`);
    fs.appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

function projectSummaryFields(obj, secret, { includeNested = false } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  for (const k of ['ok', 'success', 'cutoff_reached', 'handoff_to_related_pins', 'global_handoff', 'dry_run', 'deferred']) {
    if (typeof obj[k] === 'boolean') out[k] = obj[k];
  }
  for (const k of ['stage', 'reason', 'error', 'cutoff_utc', 'current_utc', 'source', 'trigger_source']) {
    if (typeof obj[k] === 'string' && obj[k].trim()) out[k] = sanitizeText(obj[k].trim(), secret, 120);
  }
  for (const k of ['dispatched_count', 'skipped_count', 'error_count', 'due_folders_found', 'scanned_workspaces', 'reaped_stale_runs']) {
    if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) out[k] = obj[k];
  }
  if (includeNested) {
    for (const k of ['newborn', 'related_pins']) {
      const sub = projectSummaryFields(obj[k], secret, { includeNested: false });
      if (sub && Object.keys(sub).length > 0) out[k] = sub;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function summarizeNotifyBody(bodyText, secret) {
  const trimmed = String(bodyText || '').trim();
  if (!trimmed) return { summary: null, snippet: '' };
  const snippet = sanitizeText(trimmed, secret, 200);
  if (!trimmed.startsWith('{')) return { summary: null, snippet };
  try { return { summary: projectSummaryFields(JSON.parse(trimmed), secret, { includeNested: true }), snippet }; }
  catch (_) { return { summary: null, snippet }; }
}

export function buildNotifyPayloadForTest(env = process.env) {
  const payload = {};
  const source = readActionInput(env, 'source', '');
  const eventName = readActionInput(env, 'event', '');
  const scopes = parseScopesInput(readActionInput(env, 'scopes', ''));
  const workspaceId = readActionInput(env, 'workspace-id', '');
  const workspaceIdMode = readActionInput(env, 'workspace-id-mode', 'positive-int').toLowerCase();
  const folderId = readActionInput(env, 'folder-id', '');
  const intakeBatchId = readActionInput(env, 'intake-batch-id', '');
  const runId = readActionInput(env, 'run-id', '');
  if (source) payload.source = source;
  if (eventName) payload.event = eventName;
  if (scopes.length > 0) payload.scopes = scopes;
  if (workspaceId) {
    if (workspaceIdMode === 'raw') payload.workspace_id = workspaceId;
    else if (POSITIVE_INT_RE.test(workspaceId)) payload.workspace_id = Number(workspaceId);
  }
  if (POSITIVE_INT_RE.test(folderId)) payload.folder_id = Number(folderId);
  if (intakeBatchId) payload.intake_batch_id = intakeBatchId;
  if (POSITIVE_INT_RE.test(runId)) payload.run_id = Number(runId);
  return payload;
}

export async function runNotifyFanoutForTest({
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = console,
  retryBackoffMs = 5000
} = {}) {
  const label = readActionInput(env, 'label', 'VPS post-crawl fan-out');
  const failOnError = parseFailOnError(env);
  const logLine = (msg) => logger.log(msg);
  const logErr = (msg) => (typeof logger.error === 'function' ? logger.error(msg) : logger.log(msg));
  const rawApiSecretKey = String(env['INPUT_API-SECRET-KEY'] ?? env['INPUT_API_SECRET_KEY'] ?? '');
  const apiSecretKey = rawApiSecretKey.trim();
  const finish = (result) => {
    const outputs = buildNotifyOutputs({ status: result.status, summary: result.responseSummary || null, ok: result.ok, secret: rawApiSecretKey });
    emitGitHubOutputs(env, outputs);
    return { ...result, outputs };
  };

  if (/[\r\n\0]/.test(rawApiSecretKey)) {
    const msg = `API_SECRET_KEY contains forbidden control characters (CR/LF/NUL) — refusing ${label} (fail-closed).`;
    (failOnError ? logErr : logLine)(`${failOnError ? '❌' : '⚠️'} ${msg}`);
    return finish({ ok: false, skipped: false, status: 0, attempts: 0, targetUrl: '', payload: null, error: 'INVALID_API_SECRET_KEY', failOnError });
  }

  if (!apiSecretKey) {
    if (failOnError) {
      logErr(`❌ API_SECRET_KEY secret is not configured — failing ${label} (fail-on-error=true).`);
      return finish({ ok: false, skipped: true, status: 0, attempts: 0, targetUrl: '', payload: null, error: 'MISSING_API_SECRET_KEY', failOnError });
    }
    logLine(`⚠️ API_SECRET_KEY secret is not configured — skipping ${label}.`);
    return finish({ ok: true, skipped: true, status: 0, attempts: 0, targetUrl: '', payload: null, failOnError });
  }

  const rawBaseUrl = readActionInput(env, 'app-public-url', '');
  if (!rawBaseUrl) {
    (failOnError ? logErr : logLine)(
      failOnError ? `❌ APP_PUBLIC_URL is empty — failing ${label} (fail-on-error=true).` : `⚠️ APP_PUBLIC_URL is empty — skipping ${label}.`
    );
    return finish({ ok: false, skipped: true, status: 0, attempts: 0, targetUrl: '', payload: null, error: 'MISSING_APP_PUBLIC_URL', failOnError });
  }

  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const rawEndpoint = readActionInput(env, 'endpoint', '/api/cache/post-crawl-fanout');
  const targetUrl = `${baseUrl}${rawEndpoint.startsWith('/') ? rawEndpoint : `/${rawEndpoint}`}`;
  const authHeader = readActionInput(env, 'auth-header', 'x-api-key').toLowerCase();
  const timeoutSeconds = clampInt(readActionInput(env, 'timeout-seconds', '25'), 25, 1, 180);
  const maxAttempts = clampInt(readActionInput(env, 'max-attempts', '3'), 3, 1, 5);
  const payload = buildNotifyPayloadForTest(env);

  try {
    assertSafeAuthenticatedUrl(targetUrl, 'APP_PUBLIC_URL');
  } catch (err) {
    const msg = sanitizeText(err?.message || String(err), apiSecretKey, 300);
    (failOnError ? logErr : logLine)(`${failOnError ? '❌' : '⚠️'} Refusing insecure ${label} target: ${msg}`);
    return finish({ ok: false, skipped: false, status: 0, attempts: 0, targetUrl, payload, error: msg, failOnError });
  }

  const safeLogUrl = sanitizeText(targetUrl, apiSecretKey, 300);
  const headers = { 'Content-Type': 'application/json' };
  if (authHeader === 'authorization') headers.Authorization = `Bearer ${apiSecretKey}`;
  else headers['x-api-key'] = apiSecretKey;

  let [status, attempts, lastSnippet, lastSummary, lastBodyTruncated] = [0, 0, '', null, false];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    [attempts, status, lastSnippet, lastSummary, lastBodyTruncated] = [attempt, 0, '', null, false];
    let res = null;
    try {
      res = await fetchImpl(targetUrl, {
        method: 'POST', headers, body: JSON.stringify(payload), redirect: 'error',
        signal: AbortSignal.timeout(timeoutSeconds * 1000)
      });
      status = Number(res?.status || 0);
      let bodyText = '';
      try { bodyText = await readBoundedResponseText(res, MAX_RESPONSE_BODY_BYTES); }
      catch (readErr) { if (String(readErr?.message || '').includes('exceeded max limit')) lastBodyTruncated = true; }
      const inspected = summarizeNotifyBody(bodyText, apiSecretKey);
      lastSummary = inspected.summary;
      lastSnippet = inspected.snippet;
    } catch (err) {
      status = 0;
      lastSnippet = sanitizeText(err?.message || String(err), apiSecretKey, 200);
    } finally {
      await cancelResponseBody(res);
    }

    logLine(`Attempt ${attempt}/${maxAttempts}: ${label} (${safeLogUrl}) returned HTTP ${status === 0 ? '000' : String(status)}.`);
    const isTransientProxyJson = Boolean(status !== 502 && lastSummary?.error && RETRYABLE_JSON_ERRORS.has(lastSummary.error.toUpperCase()));
    const hasAppFailurePayload = Boolean(lastSummary && (lastSummary.ok === false || lastSummary.success === false) && !isTransientProxyJson);
    if (RETRYABLE_STATUSES.has(status) && !hasAppFailurePayload && attempt < maxAttempts) {
      await sleepImpl(attempt * retryBackoffMs);
      continue;
    }
    break;
  }

  if (lastSummary) logLine(`Response summary (${label}): ${sanitizeText(JSON.stringify(lastSummary), apiSecretKey, 1024)}`);
  else if (lastBodyTruncated) logLine(`Response summary (${label}): [body truncated: exceeded ${MAX_RESPONSE_BODY_BYTES} byte limit]`);

  const httpOk = status >= 200 && status < 300;
  const payloadFailed = Boolean(lastSummary && (lastSummary.ok === false || lastSummary.success === false));
  const ok = httpOk && !payloadFailed;
  if (!ok) {
    const detail = lastSnippet || (lastSummary ? sanitizeText(JSON.stringify(lastSummary), apiSecretKey, 200) : '');
    const modeTag = failOnError ? 'fail-on-error=true' : 'non-fatal';
    (failOnError ? logErr : logLine)(`${failOnError ? '❌' : '⚠️'} ${httpOk ? 'Failed payload' : 'Non-2xx response'} from ${label} (${modeTag}): ${detail}`);
  }

  return finish({
    ok, skipped: false, status, attempts, targetUrl, payload, failOnError,
    ...(lastSummary ? { responseSummary: lastSummary } : {}),
    ...(lastBodyTruncated ? { responseTruncated: true } : {})
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const failOnError = parseFailOnError(process.env);
  const apiSecretKey = String(process.env['INPUT_API-SECRET-KEY'] ?? process.env['INPUT_API_SECRET_KEY'] ?? '');
  runNotifyFanoutForTest({ env: process.env })
    .then((res) => { process.exit(failOnError && !res?.ok ? 1 : 0); })
    .catch((err) => {
      emitGitHubOutputs(process.env, buildNotifyOutputs({ status: 0, summary: null, ok: false, secret: apiSecretKey }));
      const msg = sanitizeText(err?.message || String(err), apiSecretKey, 300);
      if (failOnError) { console.error('❌ Unexpected error in notify-fanout action (fail-on-error=true):', msg); process.exit(1); }
      console.warn('⚠️ Unexpected error in notify-fanout action (non-fatal):', msg);
      process.exit(0);
    });
}
