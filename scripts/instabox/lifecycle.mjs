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
  buildAuthHeaders,
  parseRetryAfterSeconds,
  fetchInstaBoxJson
} from './http-client.mjs';
import {
  extractCooldownUntilMs,
  isCooldownResponse,
  probeInstaBoxPostgresReady,
  touchFreePlanRuntimeIfDue
} from './lifecycle-probes.mjs';
import { computeShardJitterMs, probeOriginHttpHealth } from './probes.mjs';

const TRANSITIONAL_MACHINE_STATES = Object.freeze(
  new Set(['pausing', 'suspending', 'stopping', 'resuming', 'starting'])
);
const RESUME_PREFERRED_STATES = new Set(['paused', 'suspended']);
const RESUME_FALLBACK_STATUSES = new Set([400, 404, 405, 422, 501]);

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
      const rawMaxRun = Number(res.data?.maxRunMinutes ?? res.data?.max_run_minutes ?? 0);
      return {
        ok: res.ok, status: res.status,
        state: String(res.data?.state || 'unknown').trim().toLowerCase() || 'unknown',
        cooldownUntil: String(res.data?.cooldownUntil || '').trim(),
        operationId: String(res.data?.operationId || res.data?.activeOperationId || res.data?.currentOperation?.id || '').trim(),
        free: res.data?.free === true,
        maxRunMinutes: Number.isFinite(rawMaxRun) && rawMaxRun > 0 ? rawMaxRun : 0,
        runStartedAt: String(res.data?.runStartedAt ?? res.data?.run_started_at ?? '').trim()
      };
    }
    return { ok: false, status: 429, state: 'unknown', cooldownUntil: '', operationId: '', free: false, maxRunMinutes: 0, runStartedAt: '' };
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
  await touchFreePlanRuntimeIfDue({
    apiKey, machineId, apiBaseUrl, meta, fetchImpl, nowFn, requestTimeoutMs, logger
  });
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
