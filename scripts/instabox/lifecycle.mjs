/**
 * scripts/instabox/lifecycle.mjs
 *
 * Official InstaBox Free-Tier Lifecycle & Activity-Lease State Machine (100% Node core):
 * - ZERO proactive manual machine-suspend calls and ZERO undocumented lease-listing calls.
 * - Deterministic 60s time-bucketed CI idempotency keys (`ci-wake-<machineId>-<bucket60s>`).
 * - Waits out transitional states (`pausing`, `suspending`, `stopping`, `resuming`, `starting`)
 *   without issuing conflicting wake calls.
 * - Wakes `paused` or `suspended` via `POST /v1/machines/{id}/resume` (safe `/start` fallback)
 *   and `stopped` via `POST /v1/machines/{id}/start`.
 * - Honors `Retry-After` headers & JSON retry-delay fields on `HTTP 429`, polls `HTTP 409`
 *   operation conflicts, and waits out `HTTP 409` max-run cooldown windows (up to `1320`s = 22m).
 * - Job-level activity-lease management (`PUT` / `DELETE /activity-leases/{leaseId}`, TTL `[60, 3600]`).
 */

import {
  INSTABOX_DEFAULTS,
  waitMs,
  resolveNonNegMs,
  resolvePosInt,
  parseOptionalShardIndex,
  redactCapsuleSecrets,
  buildCiWakeIdempotencyKey,
  sanitizeShellToken,
  buildAuthHeaders,
  parseRetryAfterSeconds,
  fetchInstaBoxJson
} from './http-client.mjs';
import { computeShardJitterMs, probeOriginHttpHealth } from './probes.mjs';

export const TRANSITIONAL_MACHINE_STATES = Object.freeze(
  new Set(['pausing', 'suspending', 'stopping', 'resuming', 'starting'])
);
const RESUME_PREFERRED_STATES = new Set(['paused', 'suspended']);
const RESUME_FALLBACK_STATUSES = new Set([400, 404, 405, 422, 501]);

function extractCooldownUntilMs(res, nowMs, fallbackWaitSec = 0) {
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

function isCooldownResponse(res, nowMs) {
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

/**
 * Official InstaBox Free-Tier machine wake & readiness state machine.
 */
export async function ensureInstaBoxMachineReady(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  if (!apiKey) {
    return {
      skipped: true, reason: 'no_api_key', machineId: null, initialState: null, finalState: null,
      wakeAction: null, wokeMachine: false, wakeAttempts: 0, liveProbeCount: 0,
      waitedTransitionPolls: 0, cooldownWaitedSec: 0, rateLimitWaits: 0, conflictPolls: 0,
      pgReady: false, pgProbeAttempts: 0
    };
  }

  const machineId = String(opts.machineId ?? env.INSTABOX_MACHINE_ID ?? env.IB_MACHINE_ID ?? '').trim() || INSTABOX_DEFAULTS.defaultMachineId;
  const apiBaseUrl = String(opts.apiBaseUrl ?? env.INSTABOX_API_BASE_URL ?? INSTABOX_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : waitMs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const logger = opts.logger && typeof opts.logger.log === 'function' ? opts.logger : console;

  const maxWakeAttempts = resolvePosInt(opts.maxWakeAttempts, INSTABOX_DEFAULTS.maxWakeAttempts);
  const wakeWaitSeconds = resolvePosInt(opts.wakeWaitSeconds, INSTABOX_DEFAULTS.wakeWaitSeconds);
  const transitionPollMax = resolvePosInt(opts.transitionPollMax, INSTABOX_DEFAULTS.transitionPollMax);
  const transitionPollIntervalMs = resolveNonNegMs(opts.transitionPollIntervalMs, INSTABOX_DEFAULTS.transitionPollIntervalMs);
  const wakeRetryDelayMs = resolveNonNegMs(opts.wakeRetryDelayMs, INSTABOX_DEFAULTS.wakeRetryDelayMs);
  const maxCooldownWaitSec = resolveNonNegMs(
    opts.maxCooldownWaitSec ?? env.INSTABOX_MAX_COOLDOWN_WAIT_SEC,
    INSTABOX_DEFAULTS.maxCooldownWaitSec
  );
  const requestTimeoutMs = resolvePosInt(opts.requestTimeoutMs, 15_000);
  const opWaitTimeoutMs = resolvePosInt(opts.opWaitTimeoutMs, (wakeWaitSeconds + 10) * 1000);
  const skipPgProbe = Boolean(opts.skipPgProbe);
  const herdJitter = Boolean(opts.herdJitter);
  const shardIndex = opts.shardIndex !== undefined
    ? parseOptionalShardIndex(opts.shardIndex)
    : (parseOptionalShardIndex(env.SHARD_INDEX) ?? parseOptionalShardIndex(env.WORKER_INDEX));
  const randomFn = typeof opts.randomFn === 'function' ? opts.randomFn : Math.random;
  const appPublicUrl = String(opts.appPublicUrl ?? env.APP_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  const apiSecretKey = String(opts.apiSecretKey ?? env.API_SECRET_KEY ?? '').trim();
  const canProbeOriginHttp = Boolean(appPublicUrl && apiSecretKey);
  const originHealthMaxAttempts = resolvePosInt(opts.originHealthMaxAttempts, INSTABOX_DEFAULTS.originHealthMaxAttempts);
  const originHealthRetryDelayMs = resolveNonNegMs(opts.originHealthRetryDelayMs, INSTABOX_DEFAULTS.originHealthRetryDelayMs);
  const originHealthTimeoutMs = resolvePosInt(opts.originHealthTimeoutMs, INSTABOX_DEFAULTS.originHealthTimeoutMs);
  const knownSecrets = [apiKey, apiSecretKey];

  const authHeaders = buildAuthHeaders(apiKey);
  const machineUrl = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}`;

  let liveProbeCount = 0;
  let waitedTransitionPolls = 0;
  let cooldownWaitedSec = 0;
  let rateLimitWaits = 0;
  let conflictPolls = 0;
  let wakeAttempts = 0;
  let wokeMachine = false;
  let lastWakeAction = null;
  let cooldownAnchorMs = null;
  let originPostCooldownHealthy = false;
  let originHealthProbeCount = 0;
  const staggerSleepsMs = [];

  const applyShardStagger = async (stageLabel) => {
    if (!herdJitter) return 0;
    const ms = computeShardJitterMs(shardIndex, randomFn);
    staggerSleepsMs.push(ms);
    if (ms > 0) {
      logger.log(`[instabox] Staggering ${stageLabel} by ${ms}ms (shard=${shardIndex === null ? 'unspecified' : shardIndex}) for ${machineId}...`);
      await sleepFn(ms);
    }
    return ms;
  };

  const probeOriginOnce = async () => {
    if (!canProbeOriginHttp) return false;
    originHealthProbeCount += 1;
    return (await probeOriginHttpHealth({ appPublicUrl, apiSecretKey, fetchImpl, timeoutMs: originHealthTimeoutMs })).ready;
  };

  const handlePostCooldownWindow = async (cdMs) => {
    cooldownAnchorMs = cdMs;
    await applyShardStagger('post-cooldown');
    if (herdJitter && await probeOriginOnce()) {
      originPostCooldownHealthy = true;
      return true;
    }
    return false;
  };

  const buildResult = (extra) => ({
    skipped: false, machineId, wakeAction: lastWakeAction, wokeMachine, wakeAttempts, liveProbeCount,
    waitedTransitionPolls, cooldownWaitedSec, rateLimitWaits, conflictPolls,
    originPrecheckHealthy: false, originPostCooldownHealthy, originHealthProbeCount, staggerSleepsMs, shardIndex,
    ...extra
  });

  const sleepCooldownSeconds = async (waitSec, reasonLabel) => {
    if (waitSec <= 0) return;
    if (cooldownWaitedSec + waitSec > maxCooldownWaitSec) {
      throw new Error(redactCapsuleSecrets(
        `InstaBox machine ${machineId} ${reasonLabel} requires ${waitSec}s (cumulative ${cooldownWaitedSec + waitSec}s exceeds maxCooldownWaitSec=${maxCooldownWaitSec}s).`,
        knownSecrets
      ));
    }
    logger.log(`[instabox] Waiting ${waitSec}s for ${reasonLabel} on ${machineId}...`);
    await sleepFn(waitSec * 1000);
    cooldownWaitedSec += waitSec;
  };

  const probeLiveState = async () => {
    for (let rateTry = 0; rateTry < 4; rateTry++) {
      liveProbeCount += 1;
      const res = await fetchInstaBoxJson(fetchImpl, machineUrl, { method: 'GET', headers: authHeaders, timeoutMs: requestTimeoutMs });
      if (res.status === 429 && rateTry < 3) {
        const waitSec = parseRetryAfterSeconds(res.retryAfterHeader, res.data, nowFn()) || 5;
        rateLimitWaits += 1;
        await sleepCooldownSeconds(waitSec, 'HTTP 429 rate-limit window (GET machine)');
        continue;
      }
      return {
        ok: res.ok, status: res.status,
        state: String(res.data?.state || 'unknown').trim().toLowerCase() || 'unknown',
        cooldownUntil: String(res.data?.cooldownUntil || '').trim(),
        operationId: String(res.data?.operationId || res.data?.activeOperationId || res.data?.currentOperation?.id || '').trim()
      };
    }
    return { ok: false, status: 429, state: 'unknown', cooldownUntil: '', operationId: '' };
  };

  const waitOutTransitionsAndCooldown = async (startMeta) => {
    let cur = startMeta;
    for (let guard = 0; guard < 3; guard++) {
      if (TRANSITIONAL_MACHINE_STATES.has(cur.state)) {
        logger.log(`[instabox] Machine ${machineId} is in transitional state "${cur.state}" — polling without conflicting wake calls...`);
        for (let poll = 1; poll <= transitionPollMax; poll++) {
          if (transitionPollIntervalMs > 0) await sleepFn(transitionPollIntervalMs);
          waitedTransitionPolls += 1;
          cur = await probeLiveState();
          if (!TRANSITIONAL_MACHINE_STATES.has(cur.state)) break;
        }
        if (TRANSITIONAL_MACHINE_STATES.has(cur.state)) {
          throw new Error(
            `InstaBox machine ${machineId} remained in transitional "${cur.state}" state after ${transitionPollMax} polls.`
          );
        }
      }

      if (cur.cooldownUntil) {
        const cdMs = Date.parse(cur.cooldownUntil);
        const nowMs = nowFn();
        const waitSec = Number.isFinite(cdMs) && cdMs > nowMs ? Math.ceil((cdMs - nowMs) / 1000) : 0;
        if (waitSec > 0) {
          await sleepCooldownSeconds(waitSec, 'max-run cooldown');
          if (await handlePostCooldownWindow(cdMs)) {
            return { ok: true, status: 200, state: 'running', cooldownUntil: '', operationId: '' };
          }
          cur = await probeLiveState();
          continue;
        }
      }
      break;
    }
    return cur;
  };

  const pollOperation = async (opId) => {
    if (!opId) return null;
    return await fetchInstaBoxJson(
      fetchImpl,
      `${apiBaseUrl}/operations/${encodeURIComponent(opId)}?wait=${wakeWaitSeconds}s`,
      { method: 'GET', headers: authHeaders, timeoutMs: opWaitTimeoutMs }
    );
  };

  const postWakeAction = async (action, idempKey) => {
    lastWakeAction = action;
    return await fetchInstaBoxJson(fetchImpl, `${machineUrl}/${action}`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json', 'Idempotency-Key': idempKey },
      body: '{}',
      timeoutMs: requestTimeoutMs
    });
  };

  const ensureRunning = async (startMeta) => {
    let cur = await waitOutTransitionsAndCooldown(startMeta);
    if (cur.state === 'running') {
      logger.log(`[instabox] Verified live state="running" for ${machineId} — skipping wake POST.`);
      return cur;
    }

    const maxLoopIterations = Math.max(maxWakeAttempts * 3, 6);
    let iterations = 0;
    while (wakeAttempts < maxWakeAttempts && iterations < maxLoopIterations) {
      iterations += 1;
      cur = await waitOutTransitionsAndCooldown(cur);
      if (originPostCooldownHealthy) return cur;
      if (cur.state === 'running') { wokeMachine = true; return cur; }

      const preferResume = RESUME_PREFERRED_STATES.has(cur.state);
      const idempKey = buildCiWakeIdempotencyKey(machineId, nowFn(), { cooldownUntilMs: cooldownAnchorMs });
      wakeAttempts += 1;
      const primaryAction = preferResume ? 'resume' : 'start';
      logger.log(`[instabox] Wake attempt ${wakeAttempts}/${maxWakeAttempts} via POST /${primaryAction} for ${machineId} (state=${cur.state}, key=${idempKey})...`);

      let wakeRes = await postWakeAction(primaryAction, idempKey);
      if (preferResume && !wakeRes.ok && RESUME_FALLBACK_STATUSES.has(wakeRes.status)) {
        logger.log(`[instabox] POST /resume returned HTTP ${wakeRes.status} for ${machineId}; falling back safely to POST /start...`);
        wakeRes = await postWakeAction('start', idempKey);
      }

      if (wakeRes.status === 429) {
        const waitSec = parseRetryAfterSeconds(wakeRes.retryAfterHeader, wakeRes.data, nowFn()) || 5;
        rateLimitWaits += 1;
        wakeAttempts -= 1; // retryable throttle does not consume wake-window budget
        await sleepCooldownSeconds(waitSec, 'HTTP 429 rate-limit window');
        cur = await probeLiveState();
        continue;
      }

      if (wakeRes.status === 409) {
        const nowMs = nowFn();
        if (isCooldownResponse(wakeRes, nowMs)) {
          const waitSec = parseRetryAfterSeconds(wakeRes.retryAfterHeader, wakeRes.data, nowMs) || 60;
          const cdMs = extractCooldownUntilMs(wakeRes, nowMs, waitSec);
          wakeAttempts -= 1;
          await sleepCooldownSeconds(waitSec, 'HTTP 409 max-run cooldown');
          if (await handlePostCooldownWindow(cdMs)) {
            return { ok: true, status: 200, state: 'running', cooldownUntil: '', operationId: '' };
          }
          cur = await probeLiveState();
          continue;
        }
        // HTTP 409 operation conflict: poll in-flight operation or machine state without hammering wake
        conflictPolls += 1;
        wakeAttempts -= 1;
        const conflictOpId = String(wakeRes.data?.error?.operationId || wakeRes.data?.operationId || wakeRes.data?.id || '').trim();
        if (conflictOpId) {
          logger.log(`[instabox] HTTP 409 operation conflict on ${machineId}; polling operation ${conflictOpId}...`);
          await pollOperation(conflictOpId);
        } else if (wakeRetryDelayMs > 0) {
          await sleepFn(wakeRetryDelayMs);
        }
        cur = await probeLiveState();
        if (cur.state === 'running') {
          wokeMachine = true;
          return cur;
        }
        continue;
      }

      const opId = String(wakeRes.data?.id || wakeRes.data?.error?.operationId || '').trim();
      const opState = String(wakeRes.data?.state || '').trim().toLowerCase();
      if (opId && opState !== 'succeeded') {
        await pollOperation(opId);
      }

      cur = await probeLiveState();
      if (cur.state === 'running') { wokeMachine = true; return cur; }
      if (TRANSITIONAL_MACHINE_STATES.has(cur.state)) {
        cur = await waitOutTransitionsAndCooldown(cur);
        if (originPostCooldownHealthy) return cur;
        if (cur.state === 'running') { wokeMachine = true; return cur; }
      }
      if (wakeAttempts < maxWakeAttempts && wakeRetryDelayMs > 0) await sleepFn(wakeRetryDelayMs);
    }

    throw new Error(redactCapsuleSecrets(
      `InstaBox machine ${machineId} failed to reach "running" state after ${wakeAttempts} wake attempt(s) (last state="${cur.state}").`,
      knownSecrets
    ));
  };

  if (herdJitter) {
    await applyShardStagger('pre-inspection');
    if (await probeOriginOnce()) {
      logger.log(`[instabox] Origin HTTP /api/health already healthy before inspection — 0 InstaBox API calls for ${machineId}.`);
      return buildResult({
        reason: 'origin_healthy_precheck', initialState: 'running', finalState: 'running',
        pgReady: true, pgProbeAttempts: 0, readinessSource: 'origin_http', originPrecheckHealthy: true
      });
    }
  }

  const initialMeta = await probeLiveState();
  let meta = await ensureRunning(initialMeta);
  if (originPostCooldownHealthy) {
    return buildResult({
      reason: 'origin_healthy_post_cooldown', initialState: initialMeta.state, finalState: 'running',
      pgReady: true, pgProbeAttempts: 0, readinessSource: 'origin_http'
    });
  }
  if (skipPgProbe) {
    return buildResult({
      reason: 'running', initialState: initialMeta.state, finalState: meta.state,
      pgReady: false, pgProbeAttempts: 0, readinessSource: 'skipped'
    });
  }

  const pollOriginHealthReadiness = async () => {
    if (!canProbeOriginHttp) return false;
    for (let attempt = 1; attempt <= originHealthMaxAttempts; attempt++) {
      if (await probeOriginOnce()) return true;
      if (attempt < originHealthMaxAttempts && originHealthRetryDelayMs > 0) await sleepFn(originHealthRetryDelayMs);
    }
    return false;
  };

  if (await pollOriginHealthReadiness()) {
    return buildResult({
      reason: 'ready', initialState: initialMeta.state, finalState: meta.state,
      pgReady: true, pgProbeAttempts: 0, readinessSource: 'origin_http'
    });
  }

  const pgProbeOpts = {
    env, apiKey, machineId, apiBaseUrl, fetchImpl, sleepFn, nowFn,
    pgReadyMaxAttempts: canProbeOriginHttp ? 1 : opts.pgReadyMaxAttempts,
    pgReadyRetryDelayMs: opts.pgReadyRetryDelayMs,
    requestTimeoutMs: Math.max(requestTimeoutMs, 65_000),
    pgContainerName: opts.pgContainerName,
    pgUser: opts.pgUser,
    pgDatabase: opts.pgDatabase,
    checkOriginHealth: opts.checkOriginHealth
  };
  let pgProbe = await probeInstaBoxPostgresReady(pgProbeOpts);
  let totalPgProbeAttempts = pgProbe.attempts;
  if (!pgProbe.ready && pgProbe.vmNotRunning) {
    logger.log(`[instabox] PG16 probe detected non-running VM state (http=${pgProbe.lastStatus}); re-waking ${machineId}...`);
    cooldownAnchorMs = null;
    meta = await ensureRunning(await probeLiveState());
    if (originPostCooldownHealthy || await pollOriginHealthReadiness()) {
      return buildResult({
        reason: 'ready', initialState: initialMeta.state, finalState: 'running',
        pgReady: true, pgProbeAttempts: totalPgProbeAttempts, readinessSource: 'origin_http'
      });
    }
    pgProbe = await probeInstaBoxPostgresReady(pgProbeOpts);
    totalPgProbeAttempts += pgProbe.attempts;
  }
  if (!pgProbe.ready) {
    throw new Error(redactCapsuleSecrets(
      `PostgreSQL 16 readiness probe failed inside InstaBox machine ${machineId} after ${totalPgProbeAttempts} attempt(s) (http=${pgProbe.lastStatus}, exit=${pgProbe.lastExitCode}).`,
      knownSecrets
    ));
  }
  return buildResult({
    reason: 'ready', initialState: initialMeta.state, finalState: meta.state,
    pgReady: true, pgProbeAttempts: totalPgProbeAttempts, readinessSource: 'remote_exec'
  });
}
