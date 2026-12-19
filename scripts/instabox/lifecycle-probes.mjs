/**
 * scripts/instabox/lifecycle-probes.mjs
 *
 * Layer-1 InstaBox lifecycle helpers (100% Node core, depends ONLY on `./http-client.mjs`):
 * - Cooldown response detection and `cooldownUntil` timestamp extraction.
 * - Mandatory in-container PostgreSQL 16 + loopback origin readiness probe via `/v1/machines/{id}/exec`.
 */

import {
  INSTABOX_DEFAULTS,
  waitMs,
  resolveNonNegMs,
  resolvePosInt,
  sanitizeShellToken,
  buildAuthHeaders,
  parseRetryAfterSeconds,
  fetchInstaBoxJson
} from './http-client.mjs';

export function extractCooldownUntilMs(res, nowMs, fallbackWaitSec = 0) {
  const errObj = res?.data?.error && typeof res.data.error === 'object' ? res.data.error : {};
  for (const ts of [res?.data?.cooldownUntil, res?.data?.cooldown_until, errObj.cooldownUntil, errObj.cooldown_until]) {
    if (!ts) continue;
    const ms = Date.parse(String(ts));
    if (Number.isFinite(ms) && ms > nowMs) return ms;
  }
  const rawHdr = res?.retryAfterHeader !== undefined && res?.retryAfterHeader !== null
    ? String(res.retryAfterHeader).trim()
    : '';
  if (rawHdr && !Number.isFinite(Number(rawHdr))) {
    const hdrMs = Date.parse(rawHdr);
    if (Number.isFinite(hdrMs) && hdrMs > nowMs) return hdrMs;
  }
  return fallbackWaitSec > 0 ? nowMs + (fallbackWaitSec * 1000) : null;
}

export function isCooldownResponse(res, nowMs) {
  const code = String(res?.data?.error?.code || res?.data?.code || '').toLowerCase();
  const msg = String(res?.data?.error?.message || res?.data?.message || res?.raw || '').toLowerCase();
  if (code === 'machine_cooldown' || code.includes('cooldown') || /\bcooldown\b/.test(msg)) {
    return true;
  }
  const cd = res?.data?.cooldownUntil || res?.data?.error?.cooldownUntil;
  if (cd) {
    const ms = Date.parse(String(cd));
    if (Number.isFinite(ms) && ms > nowMs) return true;
  }
  return false;
}

/**
 * Mandatory in-container PostgreSQL 16 + loopback origin readiness probe inside InstaBox VM
 * via `POST /v1/machines/{id}/exec`.
 */
export async function probeInstaBoxPostgresReady(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  const machineId = String(opts.machineId ?? env.INSTABOX_MACHINE_ID ?? env.IB_MACHINE_ID ?? '').trim() || INSTABOX_DEFAULTS.defaultMachineId;
  if (!apiKey) {
    return { ready: false, skipped: true, attempts: 0, lastStatus: 0, lastExitCode: -1, vmNotRunning: false };
  }

  const apiBaseUrl = String(opts.apiBaseUrl ?? env.INSTABOX_API_BASE_URL ?? INSTABOX_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : waitMs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const maxAttempts = resolvePosInt(opts.pgReadyMaxAttempts, INSTABOX_DEFAULTS.pgReadyMaxAttempts);
  const retryDelayMs = resolveNonNegMs(opts.pgReadyRetryDelayMs, INSTABOX_DEFAULTS.pgReadyRetryDelayMs);
  const timeoutMs = resolvePosInt(opts.requestTimeoutMs, 65_000);
  const pgContainer = sanitizeShellToken(opts.pgContainerName, INSTABOX_DEFAULTS.pgContainerName);
  const pgUser = sanitizeShellToken(opts.pgUser, INSTABOX_DEFAULTS.pgUser);
  const pgDatabase = sanitizeShellToken(opts.pgDatabase, INSTABOX_DEFAULTS.pgDatabase);
  const checkOriginHealth = opts.checkOriginHealth !== false;

  const pgCheck =
    `docker exec ${pgContainer} pg_isready -U ${pgUser} -d ${pgDatabase} >/dev/null 2>&1 ` +
    `&& docker exec ${pgContainer} psql -U ${pgUser} -d ${pgDatabase} -tAc "SELECT 1;" 2>/dev/null | grep -qx "1"`;
  const healthCheck =
    ' && { ok=0; i=0; while [ "$i" -lt 20 ]; do ' +
    'hc=$(curl -sS --max-time 2 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3000/api/health" 2>/dev/null || echo 000); ' +
    'if [ "$hc" = "200" ]; then ok=1; break; fi; i=$((i + 1)); [ "$i" -lt 20 ] && sleep 2; done; [ "$ok" = "1" ]; }';
  const probeCmd = checkOriginHealth ? `${pgCheck}${healthCheck}` : pgCheck;

  const payload = JSON.stringify({ argv: ['bash', '-lc', probeCmd], noHistory: true, timeoutSeconds: 55 });
  const execUrl = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}/exec`;
  const headers = buildAuthHeaders(apiKey, { 'Content-Type': 'application/json' });

  let lastStatus = 0;
  let lastExitCode = -1;
  let lastError = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetchInstaBoxJson(fetchImpl, execUrl, { method: 'POST', headers, body: payload, timeoutMs });
    lastStatus = res.status;
    const exitCode = typeof res.data?.exitCode === 'number'
      ? res.data.exitCode
      : (typeof res.data?.exit_code === 'number' ? res.data.exit_code : -1);
    const timedOut = Boolean(res.data?.timedOut || res.data?.timed_out);
    lastExitCode = exitCode;
    if (res.ok && res.status === 200 && exitCode === 0 && !timedOut) {
      return { ready: true, skipped: false, attempts: attempt, lastStatus: res.status, lastExitCode: 0, vmNotRunning: false };
    }
    if (res.status === 429 && attempt < maxAttempts) {
      const waitSec = parseRetryAfterSeconds(res.retryAfterHeader, res.data, nowFn()) || Math.max(1, Math.ceil(retryDelayMs / 1000));
      await sleepFn(Math.min(waitSec, 60) * 1000);
      continue;
    }
    const errSummary = String(res.data?.error?.code || res.data?.error?.message || res.error || '').trim();
    lastError = errSummary;
    const vmNotRunning = res.status === 409 || res.status === 422 ||
      /\b(?:paus(?:ing|ed)|suspend(?:ing|ed)?|stopp(?:ing|ed)|not[_\s-]?running)\b/i.test(`${errSummary} ${res.raw}`);
    if (vmNotRunning) {
      return { ready: false, skipped: false, attempts: attempt, lastStatus, lastExitCode, vmNotRunning: true, lastError };
    }
    if (attempt < maxAttempts && retryDelayMs > 0) await sleepFn(retryDelayMs);
  }
  return { ready: false, skipped: false, attempts: maxAttempts, lastStatus, lastExitCode, vmNotRunning: false, lastError };
}
