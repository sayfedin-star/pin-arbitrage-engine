/**
 * src/modules/workspaces/cookie-pool-session.mjs — Layer-3 Unified `CookieSessionRuntime` SSOT
 * (`<= 405 NL`, 0 SCCs): `DEFAULT_GUARD_TTL_MS = 2_500`, Generation-CAS AIMD RPS, failover & telemetry flushes.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { AIMD_RPS_POLICY, parseStrictFiniteNumber } from '../../lib/cookie-runtime-policy.mjs';
import { AuthCookieUnavailableError, createPinterestAuthCircuitBreaker, globalPinterestAuthCircuitBreaker } from '../../core/pinterest/circuit-breaker-hosts.mjs';
import {
  buildPoolCookieSource, toAuthTsMs, toAuthIsoOrNull, fetchPoolHealthRowsSql, fetchSingleCookieHealthSql,
  persistVaultCookieExpiredSql, persistVaultCookieValidSql, refreshVaultCookieCheckedAtSql, flushAuthTelemetryDelta, casUpdateCookieAimdSql
} from './auth-session-sql.mjs';
import { normalizeAuthLane } from './auth-lane-telemetry-sql.mjs';
import {
  DEFAULT_GUARD_TTL_MS, DEFAULT_VALID_REFRESH_INTERVAL_MS, initCookieSlotState, buildStandaloneCookieSlot,
  snapshotCookieSlotState, evaluateCookieBeforeRequest, applyCookieRequestSentTransition, applyCookieSuccessTransition,
  recordCookieValidRefreshResult, applyCookieFailureTransition, applyCookieExpiredTransition, recordCookieExpiryPersisted,
  applyCookieCooldownTransition, applyLocalAimdMutation, reconcileCookieAimdSnapshot, reconcileCookieSlotWithDbRow,
  classifyBlockedPoolSlots, buildPoolSessionTelemetry
} from './cookie-state-machine.mjs';
import {
  DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS, EXTENDED_COOLDOWN_MAX_SEC, computePerWorkerPacingRps,
  recordSlotLatencyAndCheckStepDown, evaluateAimdSuccessProposal, evaluateAimd429Proposal,
  createCookieFleetPacer, createCooldownWaitCoordinator
} from './cookie-fleet-pacer.mjs';
import { orderPoolForShard } from './cookie-pool.mjs';

const DEFAULT_MAX_COOLDOWN_WAIT_MS = 125_000;
const parseOptionalMaxWaitMs = (raw) => { const n = parseStrictFiniteNumber(raw); return n !== null && n >= 0 ? Math.floor(n) : null; };

/** Unified single-cookie & multi-cookie `CookieSessionRuntime` (`(sql, workspaceId, opts)` or `({ sql, ... })`). */
export function createCookiePoolSession(sqlOrOpts = null, workspaceIdArg = null, optsArg = {}) {
  const isObjArg = Boolean(sqlOrOpts && typeof sqlOrOpts === 'object' && typeof sqlOrOpts !== 'function');
  const isSecondObj = !isObjArg && Boolean(workspaceIdArg && typeof workspaceIdArg === 'object' && !Array.isArray(workspaceIdArg));
  const cfg = isObjArg ? sqlOrOpts : (isSecondObj ? { ...workspaceIdArg, sql: sqlOrOpts } : { ...(optsArg || {}), sql: sqlOrOpts, workspaceId: workspaceIdArg });
  const {
    sql = null, workspaceId = null, cookies = undefined, shardIndex = 0, authLane = null,
    guardTtlMs = DEFAULT_GUARD_TTL_MS, validRefreshIntervalMs = DEFAULT_VALID_REFRESH_INTERVAL_MS,
    sleepImpl = null, fleetPacing = null, nowFn = null, randomFn = null,
    authCircuitBreaker = globalPinterestAuthCircuitBreaker, checkSharedGuard = true, standalone = false
  } = cfg;

  const wid = parseStrictPositiveInt(workspaceId);
  const resolvedAuthLane = normalizeAuthLane(authLane);
  const cleanShard = Math.max(0, Math.floor(Number(shardIndex) || 0));
  const rawTtl = Number(guardTtlMs);
  const safeTtlMs = (guardTtlMs === undefined || guardTtlMs === null || !Number.isFinite(rawTtl)) ? DEFAULT_GUARD_TTL_MS : Math.max(0, rawTtl);
  const safeValidRefreshMs = Number.isFinite(Number(validRefreshIntervalMs)) && Number(validRefreshIntervalMs) > 0
    ? Number(validRefreshIntervalMs) : DEFAULT_VALID_REFRESH_INTERVAL_MS;
  const hasCustomNowFn = typeof nowFn === 'function';
  const effectiveNowFn = hasCustomNowFn ? nowFn : Date.now;
  const effectiveRandomFn = typeof randomFn === 'function' ? randomFn : Math.random;
  const resolveNow = (rawNow) => (rawNow !== undefined && rawNow !== null && Number.isFinite(Number(rawNow)) ? Number(rawNow) : Number(effectiveNowFn()));

  const isStandalone = Boolean(standalone || !Array.isArray(cookies));
  const initNow = resolveNow();
  let [lastGuardCheckedAt, lastFlushAt, lastActiveCookieId] = [0, initNow, null];

  const slots = isStandalone
    ? [buildStandaloneCookieSlot({ ...cfg, wid, nowMs: initNow })]
    : orderPoolForShard(cookies, cleanShard)
        .filter((c) => c && typeof c.rawCookie === 'string' && c.rawCookie.length > 10 && !c.decryptFailed)
        .map((c) => {
          const cid = Number(c.id);
          return initCookieSlotState({
            id: cid, label: String(c.label || ''), rawCookie: c.rawCookie,
            formattedCookie: c.formattedCookie || c.rawCookie, source: buildPoolCookieSource(wid, cid),
            circuitBreaker: createPinterestAuthCircuitBreaker({ name: `pinterest-www-auth:cookie:${cid}`, host: 'www_auth', nowFn: effectiveNowFn, randomFn: effectiveRandomFn, jitterRatio: 0 })
          }, {
            cookieId: cid, health: String(c.cookieHealth || c.cookie_health || 'untested').trim().toLowerCase(),
            isEnabled: c.isEnabled !== false && c.is_enabled !== false,
            cooldownUntilMs: c.authCooldownUntilMs ?? c.auth_cooldown_until, cookieCheckedAt: c.cookieCheckedAt ?? c.cookie_checked_at,
            aimdTargetRps: c.aimdTargetRps ?? c.aimd_target_rps, aimdGeneration: c.aimdGeneration ?? c.aimd_generation,
            backoffStrikeCount: c.backoffStrikeCount ?? c.backoff_strike_count, nowMs: initNow
          });
        });

  const slotById = new Map(slots.map((s) => [s.id, s]));
  const hooksById = new Map();
  const trippedExternalBreakerUntil = new Map();
  const pacer = createCookieFleetPacer({ slots, shardIndex: cleanShard, fleetPacing, nowFn: effectiveNowFn, randomFn: effectiveRandomFn });
  const maxCumulativeWaitMs = Math.min(DEFAULT_MAX_CUMULATIVE_COOLDOWN_WAIT_MS, pacer.maxCumulativeCooldownWaitMs);
  const cooldownCoordinator = createCooldownWaitCoordinator({ maxCumulativeWaitMs, nowFn: effectiveNowFn, sleepImpl });

  const isExternalBreakerOpen = (now) => Boolean(authCircuitBreaker && (
    typeof authCircuitBreaker.isOpen === 'function'
      ? authCircuitBreaker.isOpen(now)
      : (authCircuitBreaker.state === 'OPEN' && (authCircuitBreaker.getRemainingCooldownMs?.(now) ?? 0) > 0)
  ));
  const recordExternalBreakerTrip = (cidRaw, now) => {
    const cid = Number(cidRaw);
    if (!Number.isInteger(cid) || cid <= 0 || !authCircuitBreaker) return;
    const remMs = Math.max(Number(authCircuitBreaker.getRemainingCooldownMs?.(now) || 0), Number(authCircuitBreaker.getRemainingCooldownMs?.() || 0));
    trippedExternalBreakerUntil.set(cid, Math.max(trippedExternalBreakerUntil.get(cid) || 0, now + (remMs > 0 ? remMs : 30_000)));
  };
  const isSlotBreakerBlocked = (slot, now) => Boolean(
    slot.circuitBreaker?.isOpen?.(now) || (isExternalBreakerOpen(now) && (trippedExternalBreakerUntil.get(slot.id) || 0) > now)
  );
  const pickReadySlot = (refNow, excludeIds = null) => {
    for (const s of slots) {
      if (!s.isEnabled || s.expired || s.degraded || (excludeIds && excludeIds.has(s.id))) continue;
      if (Number(s.cooldownUntilMs || 0) <= refNow && !isSlotBreakerBlocked(s, refNow)) return s;
    }
    return null;
  };

  const persistAimdCas = async (slot, proposal, { nowMs: refNow = undefined, reason = null } = {}) => {
    const now = resolveNow(refNow);
    const cid = parseStrictPositiveInt(slot?.cookieId ?? slot?.id);
    if (!wid || !cid || typeof sql !== 'function' || (slot?._standalone && !slot?._isVault)) {
      applyLocalAimdMutation(slot, { aimdTargetRps: proposal.nextTargetRps, aimdGeneration: Math.max(1, Number(slot.aimdGeneration || 1)) + 1, backoffStrikeCount: proposal.nextStrikeCount, cooldownSec: proposal.cooldownSec || 0, nowMs: now });
      pacer.syncSlotAimd(slot);
      return { ok: true, persisted: false, won: true, row: null };
    }
    const cas = await casUpdateCookieAimdSql(sql, wid, cid, { expectedGeneration: proposal.expectedGeneration, nextTargetRps: proposal.nextTargetRps, nextStrikeCount: proposal.nextStrikeCount, cooldownSec: proposal.cooldownSec || 0, reason: reason || proposal.reason || null, nowMs: now });
    if (cas?.won) {
      const row = cas.row;
      const keepHealthy = proposal.action === 'additive_increase';
      if (row && Number.isFinite(Number(row.aimd_generation))) reconcileCookieAimdSnapshot(slot, row, { nowMs: now, forceAdopt: true, replaceCooldown: false, preserveHealthyWindow: keepHealthy });
      else {
        applyLocalAimdMutation(slot, { aimdTargetRps: proposal.nextTargetRps, aimdGeneration: proposal.expectedGeneration + 1, backoffStrikeCount: proposal.nextStrikeCount, cooldownSec: proposal.cooldownSec || 0, nowMs: now });
        if (row?.auth_cooldown_until && !hasCustomNowFn) slot.cooldownUntilMs = Math.max(Number(slot.cooldownUntilMs) || 0, toAuthTsMs(row.auth_cooldown_until));
      }
      pacer.syncSlotAimd(slot);
      return { ok: true, persisted: true, won: true, row: row || null };
    }
    if (cas?.ok && !cas.won && cas.row) {
      reconcileCookieAimdSnapshot(slot, cas.row, { nowMs: now, forceAdopt: true, replaceCooldown: true });
      pacer.syncSlotAimd(slot);
      return { ok: true, persisted: false, won: false, adopted: true, row: cas.row };
    }
    return { ok: Boolean(cas?.ok), persisted: false, won: false, row: null };
  };

  const flushTelemetry = async () => {
    const byCookieId = new Map();
    const now = resolveNow();
    for (const s of slots) {
      const cid = parseStrictPositiveInt(s.cookieId ?? s.id);
      if (s.pendingRequests > 0) {
        if (cid && (!s._standalone || s._isVault)) byCookieId.set(cid, (byCookieId.get(cid) || 0) + s.pendingRequests);
        s.pendingRequests = 0;
      }
      s.lastFlushAt = now;
    }
    lastFlushAt = now;
    return (!wid || typeof sql !== 'function' || byCookieId.size === 0)
      ? 0
      : flushAuthTelemetryDelta(sql, wid, { byCookieId, ...(resolvedAuthLane ? { authLane: resolvedAuthLane } : {}), ...(hasCustomNowFn ? { nowMs: now } : {}) });
  };

  const syncFromDb = async ({ force = false, nowMs = undefined } = {}) => {
    const now = resolveNow(nowMs);
    if (!checkSharedGuard || !wid || typeof sql !== 'function' || slots.length === 0) { pacer.syncCoolingStates(now); return; }
    if (isStandalone) {
      const slot = slots[0];
      const cid = parseStrictPositiveInt(slot.cookieId ?? slot.id);
      if (!cid || (!force && (Number(slot.guardCheckedAt) || 0) > 0 && (now - (Number(slot.guardCheckedAt) || 0)) < safeTtlMs)) return;
      slot.guardCheckedAt = now;
      lastGuardCheckedAt = now;
      let row = null;
      try { row = await fetchSingleCookieHealthSql(sql, wid, cid); } catch (err) { if (isFatalPgSqlError(err)) throw err; return; }
      if (row) { reconcileCookieSlotWithDbRow(slot, row, { nowMs: now, missingRowDisables: false }); pacer.syncSlotAimd(slot); }
      pacer.syncCoolingStates(now);
      return;
    }
    if (!force && lastGuardCheckedAt > 0 && (now - lastGuardCheckedAt) < safeTtlMs) { pacer.syncCoolingStates(now); return; }
    lastGuardCheckedAt = now;
    let rows = null;
    try { rows = await fetchPoolHealthRowsSql(sql, wid); } catch (err) { if (isFatalPgSqlError(err)) throw err; pacer.syncCoolingStates(now); return; }
    const dbById = new Map((rows || []).map((r) => [Number(r.id), r]));
    for (const s of slots) { reconcileCookieSlotWithDbRow(s, dbById.get(s.id) || null, { nowMs: now, missingRowDisables: true }); pacer.syncSlotAimd(s); }
    pacer.syncCoolingStates(now);
  };

  const notifyCookieSwitch = (nextCookieId, { nowMs = undefined } = {}) => {
    const cid = Number(nextCookieId);
    const slot = slotById.get(cid);
    const now = resolveNow(nowMs);
    if (!slot || slots.length <= 1 || (lastActiveCookieId !== null && slot.id === lastActiveCookieId)
      || slot.isEnabled === false || slot.expired || slot.degraded
      || Number(slot.cooldownUntilMs || 0) > now || isSlotBreakerBlocked(slot, now)) {
      return { switched: false, resetBreaker: false, cookieId: Number.isInteger(cid) ? cid : null };
    }
    const breaker = authCircuitBreaker;
    const wasOpen = Boolean(isExternalBreakerOpen(now) || breaker?.state === 'HALF_OPEN');
    if (wasOpen && lastActiveCookieId !== null) recordExternalBreakerTrip(lastActiveCookieId, now);
    if ((trippedExternalBreakerUntil.get(slot.id) || 0) > now) return { switched: false, resetBreaker: false, cookieId: slot.id };
    if (wasOpen || Number(breaker?.consecutiveFailures || 0) > 0) breaker?.reset?.();
    lastActiveCookieId = slot.id;
    return { switched: true, resetBreaker: wasOpen, cookieId: slot.id };
  };

  const getActiveSlot = ({ nowMs = undefined } = {}) => {
    if (slots.length === 0) return null;
    const now = resolveNow(nowMs);
    if (lastActiveCookieId !== null) {
      const cur = slotById.get(lastActiveCookieId);
      if (cur && cur.isEnabled && !cur.expired && !cur.degraded && Number(cur.cooldownUntilMs || 0) <= now && !isSlotBreakerBlocked(cur, now)) return cur;
    }
    return pickReadySlot(now) || (lastActiveCookieId !== null ? slotById.get(lastActiveCookieId) : null) || slots[0] || null;
  };

  const recordSoftBlockStrike = async ({
    cookieId: cidArg = null, strikeCount = undefined, isSoftBlock = true,
    authOrganic = undefined, guestOrganic = undefined, reason = 'serp_soft_block_guest_oracle', nowMs = undefined
  } = {}) => {
    const now = resolveNow(nowMs);
    const slot = cidArg != null ? slotById.get(Number(cidArg)) : getActiveSlot({ nowMs: now });
    if (!slot) return { triggered: false, failover: false, strikes: 0, escalations: 0, safeRps: pacer.baseSafeRps, ignored: true };
    const evalOut = pacer.evaluateGuestOracleOutcome(slot, { authOrganic, guestOrganic, strikeCount, isSoftBlock, reason, nowMs: now });
    if (evalOut.proactiveStepDown && evalOut.shouldCas && evalOut.casProposal) {
      const casOut = await persistAimdCas(slot, evalOut.casProposal, { nowMs: now, reason: evalOut.casProposal.reason || reason });
      return { ...evalOut, nextSafeRps: slot.aimdTargetRps, safeRps: slot.aimdTargetRps, aimdTargetRps: slot.aimdTargetRps, aimdGeneration: slot.aimdGeneration, persisted: casOut.persisted, won: casOut.won };
    }
    if (!evalOut.triggered) return evalOut;
    const tr = applyCookieCooldownTransition(slot, { status: 429, retryAfterSec: evalOut.cooldownSec, retryAfter: String(evalOut.cooldownSec), maxCooldownSec: EXTENDED_COOLDOWN_MAX_SEC, isSoftBlock: Boolean(isSoftBlock), nowMs: now });
    const casOut = await persistAimdCas(slot, evalOut.casProposal, { nowMs: now, reason });
    pacer.syncCoolingStates(now);
    return {
      triggered: true, failover: true, strikes: 0, escalations: evalOut.escalations, cooldownSec: evalOut.cooldownSec,
      cooldownUntilMs: Math.max(tr.cooldownUntilMs, Number(slot.cooldownUntilMs || 0)), nextSafeRps: slot.aimdTargetRps,
      safeRps: slot.aimdTargetRps, aimdTargetRps: slot.aimdTargetRps, aimdGeneration: slot.aimdGeneration,
      backoffStrikeCount: slot.backoffStrikeCount, persisted: casOut.persisted, won: casOut.won
    };
  };

  const getHooksForSlot = (slot) => {
    if (hooksById.has(slot.id)) return hooksById.get(slot.id);
    const cid = parseStrictPositiveInt(slot.cookieId ?? slot.id);
    const canTrackTelemetry = Boolean(cid && (!slot._standalone || slot._isVault));
    const hooks = {
      getState: () => (slot._standalone ? slot : snapshotCookieSlotState(slot)),
      ...(slot.circuitBreaker ? { getCircuitBreaker: () => slot.circuitBreaker } : {}),
      getPacingConfig: (opts = {}) => pacer.getPacingConfig(slot, opts),
      checkLocalSlotReady: ({ nowMs = undefined } = {}) => {
        const now = resolveNow(nowMs);
        const ev = evaluateCookieBeforeRequest(slot, { nowMs: now });
        if (ev.blocked && ev.status === 429) ev.retryAfterSec = Math.max(1, Math.ceil(Math.max(0, Number(slot.cooldownUntilMs || 0) - now) / 1000));
        return ev;
      },
      async beforeAuthRequest({ nowMs = undefined } = {}) {
        const now = resolveNow(nowMs);
        await syncFromDb({ nowMs: now });
        return evaluateCookieBeforeRequest(slot, { nowMs: now });
      },
      async onAuthRequestSent({ latencyMs = undefined, nowMs = undefined } = {}) {
        const now = resolveNow(nowMs);
        const res = applyCookieRequestSentTransition(slot, { nowMs: now, lastFlushAt: slot._standalone ? slot.lastFlushAt : lastFlushAt, trackTelemetry: canTrackTelemetry });
        if (latencyMs !== undefined) { const lat = recordSlotLatencyAndCheckStepDown(slot, latencyMs); if (lat.stepDownProposal) await persistAimdCas(slot, lat.stepDownProposal, { nowMs: now, reason: lat.stepDownProposal.reason }); }
        if (res.shouldFlushTelemetry) await flushTelemetry();
      },
      async onAuthSuccess({ skipTelemetry = false, latencyMs = undefined, nowMs = undefined } = {}) {
        const now = resolveNow(nowMs);
        trippedExternalBreakerUntil.delete(slot.id);
        const res = applyCookieSuccessTransition(slot, { nowMs: now, lastFlushAt: slot._standalone ? slot.lastFlushAt : lastFlushAt, canPersistValid: Boolean(cid), trackTelemetry: canTrackTelemetry && !skipTelemetry, validRefreshIntervalMs: safeValidRefreshMs });
        if (res.shouldPersistValid) await persistVaultCookieValidSql(sql, wid, cid);
        else if (res.shouldRefreshValid) recordCookieValidRefreshResult(slot, res.prevValidRefreshAtMs, await refreshVaultCookieCheckedAtSql(sql, wid, cid), { syncDbCheckedAt: !hasCustomNowFn && nowMs === undefined });
        let latTriggered = false;
        if (!skipTelemetry && latencyMs !== undefined) {
          const lat = recordSlotLatencyAndCheckStepDown(slot, latencyMs);
          if (lat.stepDownProposal) { await persistAimdCas(slot, lat.stepDownProposal, { nowMs: now, reason: lat.stepDownProposal.reason }); latTriggered = true; }
          else if (lat.brownoutActive) latTriggered = true;
        }
        if (!latTriggered) {
          const aimdProp = evaluateAimdSuccessProposal(slot, { softBlockStrikes: pacer.getSoftBlockStrikes(slot.id), maxRps: pacer.maxRpsPerCookie });
          if (aimdProp.shouldCas) await persistAimdCas(slot, aimdProp, { nowMs: now, reason: aimdProp.reason });
        }
        if (res.shouldFlushTelemetry) await flushTelemetry();
      },
      async onAuthFailure({ status, nowMs = undefined } = {}) {
        const res = applyCookieFailureTransition(slot, { status, nowMs: resolveNow(nowMs) });
        if (res.shouldPersistExpired) recordCookieExpiryPersisted(slot, await persistVaultCookieExpiredSql(sql, wid, cid || slot.source, res.reason));
        return { handledExpiry: res.handledExpiry };
      },
      async onAuthExpired({ reason, nowMs = undefined } = {}) {
        const res = applyCookieExpiredTransition(slot, { reason: reason || 'HTTP 401 session expired', nowMs: resolveNow(nowMs) });
        if (res.shouldPersistExpired) recordCookieExpiryPersisted(slot, await persistVaultCookieExpiredSql(sql, wid, cid || slot.source, res.reason));
      },
      async onAuthCooldown({ status = 429, retryAfterSec = undefined, retryAfter = undefined, maxCooldownSec = undefined, url = '', reason = 'auth_rate_limit', nowMs = undefined } = {}) {
        const now = resolveNow(nowMs);
        const res = applyCookieCooldownTransition(slot, { status, retryAfterSec, retryAfter, maxCooldownSec, url, nowMs: now });
        if (!res.triggered) return { persisted: false, triggered: false, retryAfterSec: res.retryAfterSec, cookieId: slot.cookieId ?? slot.id };
        pacer.markSlotEnteredCooldown(slot.id);
        const prop = evaluateAimd429Proposal(slot, { retryAfterSec: res.retryAfterSec, isSoftBlock: false });
        prop.cooldownSec = res.retryAfterSec;
        const casOut = await persistAimdCas(slot, prop, { nowMs: now, reason });
        return {
          persisted: Boolean(casOut.persisted), won: Boolean(casOut.won), triggered: true, retryAfterSec: res.retryAfterSec,
          cooldownUntil: toAuthIsoOrNull(casOut.row?.auth_cooldown_until) || (slot.cooldownUntilMs > 0 ? new Date(slot.cooldownUntilMs).toISOString() : null),
          cookieId: slot.cookieId ?? slot.id, aimdTargetRps: slot.aimdTargetRps, aimdGeneration: slot.aimdGeneration, backoffStrikeCount: slot.backoffStrikeCount
        };
      },
      flushTelemetry
    };
    hooksById.set(slot.id, hooks);
    return hooks;
  };

  const buildSelectedSlot = (s, extra = {}) => ({ ok: true, ...extra, cookieId: s.cookieId ?? s.id, cookie: s.rawCookie || '', formattedCookie: s.formattedCookie || s.rawCookie || '', cookieSource: s.source || '', authHooks: getHooksForSlot(s), slot: s, aimdTargetRps: s.aimdTargetRps });

  const selectActiveCookie = async ({ nowMs = undefined, allowSleepWhenAllCooling = false, maxCooldownWaitMs = undefined, excludeIds = null, signal = null } = {}) => {
    if (signal?.aborted) return { ok: false, degradedToGuest: false, allCooling: false, aborted: true, reason: 'aborted', status: 499, minCooldownUntilMs: 0 };
    const hasExplicitNow = nowMs !== undefined && nowMs !== null;
    const startNow = resolveNow(nowMs);
    await syncFromDb({ nowMs: startNow });
    const now = hasExplicitNow ? startNow : resolveNow();
    const immediateSlot = pickReadySlot(now, excludeIds);
    if (immediateSlot) return buildSelectedSlot(immediateSlot);
    const classifyAt = (refNow) => classifyBlockedPoolSlots(slots, { nowMs: refNow, excludeIds, isSlotBreakerBlocked, maxCumulativeWaitMs, cumulativeWaitMs: cooldownCoordinator.cumulativeWaitMs });
    const blocked = classifyAt(hasExplicitNow ? now : resolveNow());
    if (!blocked.soonest) return blocked.blockedResult;
    const { soonest, minCooldownUntilMs, waitMs } = blocked;
    const explicitCap = parseOptionalMaxWaitMs(maxCooldownWaitMs);
    const requestedCap = explicitCap !== null ? explicitCap : (pacer.enabled ? maxCumulativeWaitMs : DEFAULT_MAX_COOLDOWN_WAIT_MS);
    const releaseCooledSlot = (wakeNow) => {
      if (soonest.cooldownUntilMs <= minCooldownUntilMs) soonest.cooldownUntilMs = 0;
      if (soonest.cooldownUntilMs <= wakeNow && soonest.circuitBreaker?.isOpen?.(wakeNow) && /429|403/i.test(String(soonest.circuitBreaker.lastTripReason || ''))) soonest.circuitBreaker.reset();
      pacer.syncCoolingStates(wakeNow);
    };
    if (waitMs <= 0) { releaseCooledSlot(hasExplicitNow ? now : resolveNow()); return buildSelectedSlot(soonest, { waitedMs: 0 }); }
    if (!allowSleepWhenAllCooling) return blocked.blockedResult;
    const wakeOffsetRaw = pacer.enabled ? pacer.computePhaseStaggerMs({ nowMs: minCooldownUntilMs, cookieId: soonest.id }) : 0;
    const waitRes = await cooldownCoordinator.waitForCooldown({
      waitMs, requestedCapMs: requestedCap, wakeOffsetRaw, targetUntilMs: minCooldownUntilMs, signal,
      onBeforeSleep: () => pacer.markSlotEnteredCooldown(soonest.id),
      onWakeComplete: (actualWaitMs) => releaseCooledSlot(hasExplicitNow ? (now + actualWaitMs) : resolveNow())
    });
    if (waitRes.aborted) return { ok: false, degradedToGuest: false, allCooling: true, aborted: true, reason: 'aborted', status: 499, minCooldownUntilMs };
    if (!waitRes.ok) return { ...blocked.blockedResult, cooldownBudgetExhausted: Boolean(waitRes.budgetExhausted) };
    const wakeNow = hasExplicitNow ? (now + waitRes.waitedMs) : resolveNow();
    await syncFromDb({ nowMs: wakeNow });
    const chosen = (soonest.isEnabled && !soonest.expired && !soonest.degraded && !(excludeIds && excludeIds.has(soonest.id)) && soonest.cooldownUntilMs <= wakeNow && !isSlotBreakerBlocked(soonest, wakeNow)) ? soonest : pickReadySlot(wakeNow, excludeIds);
    return chosen ? buildSelectedSlot(chosen, { waitedMs: waitRes.waitedMs }) : classifyAt(wakeNow).blockedResult;
  };

  const runWithCookieFailover = async (fn, { allowSleepWhenAllCooling = true, maxCooldownWaitMs = undefined, signal = null } = {}) => {
    const explicitCap = parseOptionalMaxWaitMs(maxCooldownWaitMs);
    const excludeIds = new Set();
    let [sleptForCooldown, lastResult] = [false, null];
    const maxRounds = Math.max(1, slots.length + 1);
    for (let round = 0; round < maxRounds; round++) {
      if (signal?.aborted) return { ok: false, degradedToGuest: false, allCooling: false, aborted: true, reason: 'aborted', status: 499, attempts: round, lastResult };
      let sel = await selectActiveCookie({ allowSleepWhenAllCooling: false, excludeIds, signal });
      if (!sel.ok && sel.allCooling && !sel.aborted && allowSleepWhenAllCooling && !sleptForCooldown) {
        sleptForCooldown = true;
        const sleepNow = resolveNow();
        for (const id of excludeIds) if ((slotById.get(id)?.cooldownUntilMs || 0) > sleepNow) excludeIds.delete(id);
        sel = await selectActiveCookie({ allowSleepWhenAllCooling: true, ...(explicitCap !== null ? { maxCooldownWaitMs: explicitCap } : {}), excludeIds, signal });
      }
      if (!sel.ok) {
        return {
          ok: false, degradedToGuest: Boolean(sel.degradedToGuest), allCooling: Boolean(sel.allCooling),
          ...(sel.aborted ? { aborted: true } : {}), ...(sel.circuitBreakerOpen ? { circuitBreakerOpen: true } : {}),
          ...(sel.cooldownBudgetExhausted ? { cooldownBudgetExhausted: true } : {}), reason: sel.reason, status: sel.status, attempts: round, lastResult
        };
      }
      if ((lastActiveCookieId !== null && sel.cookieId !== lastActiveCookieId) || (lastActiveCookieId === null && slots.length > 1 && sel.cookieId !== slots[0].id)) notifyCookieSwitch(sel.cookieId);
      else lastActiveCookieId = sel.cookieId;
      let out;
      try { out = await fn(sel); } catch (err) {
        if (err instanceof AuthCookieUnavailableError || err?.code === 'AUTH_COOKIE_UNAVAILABLE') out = { failover: true, status: err.status || 429, reason: err.reason || 'AUTH_COOKIE_UNAVAILABLE', localAuthBlocked: true };
        else throw err;
      }
      lastResult = out;
      const postNow = resolveNow();
      if (out?.circuitBreakerOpen || isExternalBreakerOpen(postNow)) recordExternalBreakerTrip(sel.cookieId, postNow);
      if (!out || out.failover !== true) return { ok: true, cookieId: sel.cookieId, cookieSource: sel.cookieSource, result: out, attempts: round + 1 };
      excludeIds.add(sel.cookieId);
    }
    const { blockedResult } = classifyBlockedPoolSlots(slots, { nowMs: resolveNow(), isSlotBreakerBlocked, maxCumulativeWaitMs, cumulativeWaitMs: cooldownCoordinator.cumulativeWaitMs });
    if (blockedResult.reason === 'exhausted_attempt_round') return { ok: false, degradedToGuest: false, allCooling: false, reason: 'pool_failover_exhausted', status: lastResult?.res?.status || lastResult?.status || 429, attempts: maxRounds, lastResult };
    return { ...blockedResult, attempts: maxRounds, lastResult };
  };

  return {
    workspaceId: wid, shardIndex: cleanShard, authLane: resolvedAuthLane,
    get size() { return slots.length; },
    get cumulativeCooldownWaitMs() { return cooldownCoordinator.cumulativeWaitMs; },
    hasEligibleSlot: () => slots.some((s) => s.isEnabled && !s.expired && !s.degraded),
    getSlotById: (id) => slotById.get(Number(id)) || null, getActiveSlot,
    getActiveCookie: ({ nowMs = undefined } = {}) => { const s = pickReadySlot(resolveNow(nowMs)); return s ? buildSelectedSlot(s) : null; },
    getActiveAimdTargetRps: ({ cookieId: cidArg = null, nowMs = undefined } = {}) => {
      const s = cidArg != null ? slotById.get(Number(cidArg)) : getActiveSlot({ nowMs });
      return s ? Number(s.aimdTargetRps || AIMD_RPS_POLICY.defaultRps) : AIMD_RPS_POLICY.defaultRps;
    },
    createAuthHooks: (cidArg = null) => { const s = cidArg != null ? slotById.get(Number(cidArg)) : getActiveSlot(); return s ? getHooksForSlot(s) : null; },
    getPrimaryAuthHooks: () => (slots[0] ? getHooksForSlot(slots[0]) : null),
    computePhaseStaggerMs: (opts = {}) => pacer.computePhaseStaggerMs(opts),
    recordSoftBlockStrike, recordSerpGuestOracleOutcome: (opts = {}) => recordSoftBlockStrike(opts),
    notifyCookieSwitch, syncFromDb, refreshPoolHealth: syncFromDb, selectActiveCookie, runWithCookieFailover, flushTelemetry,
    getTelemetry: ({ nowMs = undefined } = {}) => {
      const now = resolveNow(nowMs), active = getActiveSlot({ nowMs: now });
      const activeRps = active ? Number(active.aimdTargetRps || AIMD_RPS_POLICY.defaultRps) : AIMD_RPS_POLICY.defaultRps;
      return buildPoolSessionTelemetry({
        workspaceId: wid, shardIndex: cleanShard, slots, activeCookieId: active?.cookieId ?? active?.id ?? null, activeAimdTargetRps: activeRps,
        workerPacingRps: computePerWorkerPacingRps(activeRps, Math.ceil(pacer.activeShards / Math.max(1, pacer.getEffectiveCookieCount(now)))),
        cumulativeCooldownWaitMs: cooldownCoordinator.cumulativeWaitMs, nowMs: now
      });
    }
  };
}

export const createShardCookiePoolSession = (opts = {}) => createCookiePoolSession(opts);
