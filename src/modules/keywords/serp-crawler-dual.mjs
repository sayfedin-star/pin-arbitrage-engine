/**
 * src/modules/keywords/serp-crawler-dual.mjs
 *
 * Extracted Dual-SERP Pass Execution, Crawl Lease, Threshold & Payload Assembly Helpers
 * (`<= 418 NL`, 0 SCCs) keeping `serp-crawler.mjs` comfortably below `<= 380 NL`.
 */

import { parseJsonObject } from '../../utils.mjs';
import { isFatalPgSqlError, withDbRetry } from '../../db/retry.mjs';
import { isCircuitBreakerOpenError } from '../../http/circuit-breaker-guard.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { assertValidUuid, isAbortError, toPositiveIntOrNull } from '../../lib/validators.mjs';
import { activeNewbornCampaignFilterSql, effectiveSerpTopNSql, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { fetchSerpSearchPages } from './serp-crawler-fetch.mjs';
import { executeZoneASerpAuthBurst } from './serp-crawler-shard-ctx.mjs';
import { buildAuthSignatureDictionary, extractGuestOrganicCandidates, resolveGuestCandidatesWithMultiSignal } from './serp-guest-resolver.mjs';

export function parseCrawlSerpArgs(optionsOrCookie = {}, maybeOptions = {}) {
  let explicitCookie = undefined, options = {};
  if (typeof optionsOrCookie === 'string') {
    explicitCookie = optionsOrCookie;
    options = (maybeOptions && typeof maybeOptions === 'object') ? { ...maybeOptions } : {};
  } else if (optionsOrCookie && typeof optionsOrCookie === 'object') {
    options = { ...optionsOrCookie };
    explicitCookie = options.cookie !== undefined ? options.cookie : options.pinterestCookie;
  } else if (!optionsOrCookie && maybeOptions && typeof maybeOptions === 'object') {
    options = { ...maybeOptions };
    explicitCookie = options.cookie !== undefined ? options.cookie : options.pinterestCookie;
  }
  return { explicitCookie, force: Boolean(options.force), options };
}

export async function loadKeywordCrawlContext(sql, { workspaceId, keywordId, explicitFolderId }) {
  const folderTopNSql = effectiveSerpTopNSql(sql, { kfiAlias: 'kfi', kfAlias: 'kf', fallback: null });
  const [keywordRow] = await sql`
    SELECT
      tk.id, tk.keyword, tk.category,
      tk.interest_id, tk.taxonomy_checked_at,
      COALESCE(
        (SELECT MAX(${folderTopNSql})
         FROM keyword_folder_items kfi
         JOIN keyword_folders kf ON kf.id = kfi.folder_id
         WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${workspaceId}),
        ws.default_serp_top_n,
        25
      )::int AS target_pin_count,
      COALESCE(ws.capture_promoted_ads, FALSE) AS capture_promoted_ads,
      (SELECT kfi_n.folder_id
       FROM keyword_folder_items kfi_n
       JOIN keyword_folders kf_n ON kf_n.id = kfi_n.folder_id AND kf_n.workspace_id = kfi_n.workspace_id
       WHERE kfi_n.keyword_id = tk.id
         AND kfi_n.workspace_id = ${workspaceId}
         AND kfi_n.is_active = TRUE
         AND ${activeNewbornCampaignFilterSql(sql, 'kf_n')}
         AND (${explicitFolderId}::int IS NULL OR kfi_n.folder_id = ${explicitFolderId}::int)
       ORDER BY kfi_n.folder_id ASC
       LIMIT 1) AS newborn_enabled_folder_id,
      EXISTS (
        SELECT 1
        FROM keyword_folder_items kfi_any
        WHERE kfi_any.keyword_id = tk.id AND kfi_any.workspace_id = ${workspaceId}
      ) AS has_any_campaign_folder,
      COALESCE(wk.metadata, tk.metadata, '{}'::jsonb) AS metadata,
      wk.top_pin_id, wk.top_pin_title, wk.top_pin_image,
      wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at, wk.first_tracked_at
    FROM tracked_keywords tk
    LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${workspaceId} AND wk.keyword_id = tk.id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ${workspaceId}
    WHERE tk.id = ${keywordId};
  `;
  return keywordRow || null;
}

export async function acquireKeywordCrawlLease(sql, { workspaceId, keywordId, callerLeaseToken, effectiveToken }) {
  const leaseSql = sql?.noRetry || sql;
  const ttlExpr = callerLeaseToken ? "INTERVAL '15 minutes'" : "INTERVAL '90 seconds'";
  const conflictExpr = callerLeaseToken
    ? `GREATEST(COALESCE(workspace_keywords.crawl_lease_until, NOW()), NOW() + ${ttlExpr})`
    : `NOW() + ${ttlExpr}`;
  const leaseResult = await withDbRetry(
    () => leaseSql`
      INSERT INTO workspace_keywords (workspace_id, keyword_id, crawl_lease_token, crawl_lease_until, updated_at)
      VALUES (${workspaceId}, ${keywordId}, ${effectiveToken}::uuid, NOW() + ${makeRawSqlFragment(leaseSql, ttlExpr)}, NOW())
      ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
        crawl_lease_token = ${effectiveToken}::uuid,
        crawl_lease_until = ${makeRawSqlFragment(leaseSql, conflictExpr)},
        updated_at = NOW()
      WHERE workspace_keywords.crawl_lease_token = ${effectiveToken}::uuid
         OR workspace_keywords.crawl_lease_until IS NULL
         OR workspace_keywords.crawl_lease_until < NOW()
      RETURNING keyword_id AS id;
    `,
    { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1500 }
  );
  return leaseResult.length > 0;
}

export async function renewKeywordCrawlLease(sql, { workspaceId, keywordId, callerLeaseToken, effectiveToken }) {
  const extSeconds = callerLeaseToken ? 900 : 90;
  try {
    await sql`
      UPDATE workspace_keywords
      SET crawl_lease_until = NOW() + (${extSeconds} * INTERVAL '1 second'), updated_at = NOW()
      WHERE workspace_id = ${workspaceId} AND keyword_id = ${keywordId} AND crawl_lease_token = ${effectiveToken}::uuid;
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[serp-crawler] Lease heartbeat renewal failed for ws=${workspaceId} kw=${keywordId}:`, redactSecrets(err?.message || String(err)));
  }
}

export async function releaseKeywordCrawlLease(sql, { workspaceId = null, keywordId, effectiveToken } = {}) {
  const cleanToken = assertValidUuid(effectiveToken, 'effectiveToken');
  const kid = toPositiveIntOrNull(keywordId);
  const cleanWid = toPositiveIntOrNull(workspaceId);
  const leaseSql = sql?.noRetry || sql;
  if (typeof leaseSql !== 'function' || !kid) return false;
  const inTx = typeof leaseSql.begin !== 'function' && typeof leaseSql.savepoint === 'function';
  const execRelease = () => leaseSql`
    UPDATE workspace_keywords
    SET crawl_lease_token = NULL, crawl_lease_until = NULL, updated_at = NOW()
    WHERE keyword_id = ${kid}
      AND crawl_lease_token = ${cleanToken}::uuid
      AND (${cleanWid}::int IS NULL OR workspace_id = ${cleanWid});
  `;
  try {
    await (inTx ? execRelease() : withDbRetry(execRelease, { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1500 }));
    return true;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[serp-crawler] Crawl lease release failed for ws=${cleanWid ?? 'any'} kw=${kid}:`, redactSecrets(err?.message || String(err)));
    return false;
  }
}

export function computeDualSerpEvictionThresholds({ effectiveTarget = 25, priorActiveCount = 0, priorGuestCount = 0 } = {}) {
  const safeTarget = Math.max(1, Math.round(Number(effectiveTarget) || 25));
  const safePriorAuth = Math.max(0, Math.round(Number(priorActiveCount) || 0));
  const safePriorGuest = Math.max(0, Math.round(Number(priorGuestCount) || 0));
  const expectedCount = safePriorAuth > 0 ? Math.min(safeTarget, safePriorAuth) : safeTarget;
  const minRequiredForEviction = safePriorAuth === 0 ? Math.min(5, safeTarget) : Math.min(Math.max(5, Math.floor(expectedCount * 0.70)), Math.max(5, expectedCount));
  const expectedGuestCount = safePriorGuest > 0 ? Math.min(safeTarget, safePriorGuest) : safeTarget;
  const guestMinRequiredForEviction = safePriorGuest === 0 ? Math.min(5, safeTarget) : Math.min(Math.max(5, Math.floor(expectedGuestCount * 0.70)), Math.max(5, expectedGuestCount));
  return { expectedCount, minRequiredForEviction, expectedGuestCount, guestMinRequiredForEviction };
}

export function evaluateSerpSideCompletion({
  passSucceeded = false, organicCount = 0, maxObservedRank = null, effectiveTarget = 25,
  priorCount = 0, expectedCount = 25, minRequiredForEviction = 5,
  hasMore = false, paginationAbortedByHttp = false, emptyPageOnContinuation = false,
  promotedObservedCount = 0, peerOrganicCount = null
} = {}) {
  const safeTarget = Math.max(1, Math.round(Number(effectiveTarget) || 25));
  const safePrior = Math.max(0, Math.round(Number(priorCount) || 0));
  const safeExpected = Math.max(1, Math.round(Number(expectedCount) || safeTarget));
  const coldFloor = Math.min(5, safeTarget);
  const safeMinRequired = Math.max(1, Math.round(Number(minRequiredForEviction) || coldFloor));
  const safeOrganic = Math.max(0, Math.round(Number(organicCount) || 0));
  const safePromoted = Math.max(0, Math.round(Number(promotedObservedCount) || 0));
  const rawPeer = peerOrganicCount == null ? null : Number(peerOrganicCount);
  const safePeerOrganic = rawPeer !== null && Number.isFinite(rawPeer) && rawPeer > 0 ? Math.round(rawPeer) : 0;
  const rawMaxRank = maxObservedRank == null ? safeOrganic : Number(maxObservedRank);
  const safeMaxObservedRank = Math.min(safeTarget, Number.isFinite(rawMaxRank) && rawMaxRank >= 0 ? Math.round(rawMaxRank) : safeOrganic);
  const moreAvailable = Boolean(hasMore);
  const cutoffTruncated = Boolean(passSucceeded && moreAvailable && safeMaxObservedRank < safeTarget);
  const out = (isSuspectedIncomplete, canCommit, cutoff, effMin) => (
    { isSuspectedIncomplete, canCommit, cutoffTruncated: cutoff, maxObservedRank: safeMaxObservedRank, effectiveMinRequired: effMin }
  );

  if (!passSucceeded) return out(false, false, false, safeMinRequired);
  if (paginationAbortedByHttp) return out(true, false, cutoffTruncated, safeMinRequired);
  if (emptyPageOnContinuation && safeOrganic < safeTarget) {
    const peerCorroboratedEnd = safePeerOrganic >= Math.max(coldFloor, safeOrganic - 2) && safePeerOrganic <= safeOrganic + 2;
    const hasTruncationEvidence = Boolean(
      safePeerOrganic >= Math.max(10, safeOrganic + 5)
      || (!peerCorroboratedEnd && (safeOrganic < safeMinRequired || safePrior > safeOrganic))
    );
    if (hasTruncationEvidence) return out(true, false, true, safeMinRequired);
  }
  if (safeOrganic >= safeMinRequired) return out(false, true, cutoffTruncated, safeMinRequired);
  if (cutoffTruncated && safePromoted > 0 && safeOrganic >= coldFloor) return out(false, true, true, coldFloor);
  const endOfFeedMin = safePrior === 0 ? coldFloor : Math.min(safeMinRequired, Math.max(coldFloor, Math.floor(safeExpected * 0.40)));
  if (!moreAvailable && (safeOrganic >= endOfFeedMin || (safePromoted > 0 && safeOrganic >= coldFloor))) {
    return out(false, true, false, safePromoted > 0 ? Math.min(coldFloor, endOfFeedMin) : endOfFeedMin);
  }
  return out(true, false, cutoffTruncated, safeMinRequired);
}

export function mergeSearchGuides(authGuides = [], guestGuides = []) {
  const byTerm = new Map();
  for (const g of [...(Array.isArray(authGuides) ? authGuides : []), ...(Array.isArray(guestGuides) ? guestGuides : [])]) {
    const key = String(g?.term || g?.display || g?.name || '').trim().toLowerCase();
    if (!key || byTerm.has(key)) continue;
    byTerm.set(key, g);
  }
  return Array.from(byTerm.values());
}

/**
 * Executes natural `page_size: 25` Auth + Zero-Cookie Guest (`_auth=0`) Dual-SERP passes with bounded
 * ad-compensating pagination (`Math.min(4, Math.ceil(targetCount / 25) + 2)`) and resolves Guest `e1_*` items deterministically.
 */
export async function executeDualSerpPasses(sql, {
  workspaceId, keywordId, keywordText, query, rawCookie,
  cookieId = null, cookieSource = undefined, targetCount, maxPages,
  excludePromoted, excludeBoardsAndSuggestions, excludeIgnoredPins, ignoredPinSet,
  skipTopEnrich = false, skipGuestPass = false, skipAuthPass = false, skipTier3Pidgets = false,
  hasEnabledPoolCookie = false, sharedGuestFetchResult = null,
  authHooks: hoistedAuthHooks = null, poolSession = null, env = null, shardIndex = null,
  prefetchTasks = null, onHeartbeat = null, signal = null, folderId = null, explicitFolderId = null,
  authLane = null, authLeaseMode = null, authLeaseMaxWaitMs = undefined, maxCooldownWaitMs = undefined
}) {
  let authFetchRes = null, authPassAttempted = false, authPassSucceeded = false, authLeaseReason = null;
  const authBusyDegraded = false;
  const defaultMaxPages = Math.min(4, Math.ceil(Math.max(1, Number(targetCount) || 25) / 25) + 2);
  const strictMaxPages = Number.isFinite(Number(maxPages)) && Number(maxPages) > 0
    ? Math.min(4, Math.max(1, Math.round(Number(maxPages))))
    : defaultMaxPages;
  const effectiveCookieSource = cookieSource !== undefined ? String(cookieSource || '').trim() : '';

  let guestFetchRes = skipGuestPass ? null : (sharedGuestFetchResult || null), guestPassSucceeded = false, guestFetchErr = null;
  let cachedGuestExtracted = null;
  const getGuestExtracted = () => {
    if (!cachedGuestExtracted) {
      cachedGuestExtracted = guestFetchRes
        ? extractGuestOrganicCandidates(guestFetchRes.rawResults || [], {
            targetCount, excludeBoardsAndSuggestions, excludePromoted, excludeIgnoredPins, ignoredPinSet, keywordText
          })
        : { candidates: [], e1TokenCount: 0 };
    }
    return cachedGuestExtracted;
  };
  const guestTask = (!skipGuestPass && !guestFetchRes)
    ? fetchSerpSearchPages({
        query, rawCookie: '', mode: 'guest', targetCount, maxPages: defaultMaxPages,
        excludePromoted, excludeBoardsAndSuggestions, excludeIgnoredPins, ignoredPinSet, skipTopEnrich, onHeartbeat, signal
      }).then((res) => { guestFetchRes = res; }).catch((guestErr) => {
        if (isFatalPgSqlError(guestErr) || isAbortError(guestErr, signal)) throw guestErr;
        guestFetchErr = guestErr;
        console.warn(`[crawlKeywordSERP] Guest pass warning for keyword ${keywordId}:`, guestErr?.message || guestErr);
      })
    : Promise.resolve();

  const runAuthBurst = async ({
    rawCookie: activeRawCookie = rawCookie, cookieId: activeCookieId = cookieId,
    cookieSource: activeCookieSource = effectiveCookieSource, authHooks, markExpired,
    poolSession: activePoolSession = poolSession
  }) => {
    authPassSucceeded = false;
    try {
      authFetchRes = await fetchSerpSearchPages({
        query, rawCookie: activeRawCookie, mode: 'auth', workspaceId,
        cookieId: activeCookieId, cookieSource: activeCookieSource, targetCount, maxPages: strictMaxPages,
        excludePromoted, excludeBoardsAndSuggestions, excludeIgnoredPins, ignoredPinSet, skipTopEnrich, onHeartbeat, authHooks, signal
      });
      if (authFetchRes.authLocalBlocked) {
        return { failover: true, localAuthBlocked: true, status: authFetchRes.authLocalBlockStatus || 429, reason: authFetchRes.authLocalBlockReason || 'AUTH_COOKIE_UNAVAILABLE' };
      }
      if (authFetchRes.authExpired) {
        if (typeof markExpired === 'function' && !authHooks?.getState?.()?.expiredPersisted) {
          await markExpired(authFetchRes.authExpiredReason || 'Session cookie expired');
        }
        return { failover: true };
      }
      if (authFetchRes.circuitBreakerOpen) return { failover: true, circuitBreakerOpen: true };
      if (authFetchRes.authRateLimited) {
        if (!authFetchRes.authHooksHandled && authHooks?.onAuthCooldown) {
          await authHooks.onAuthCooldown({
            status: authFetchRes.authRateLimitStatus || 429,
            retryAfterSec: authFetchRes.authRetryAfterSec ?? undefined,
            retryAfter: authFetchRes.authRetryAfterHeader, reason: 'serp_auth_rate_limit'
          });
        }
        return { failover: true };
      }
      if (authFetchRes.organicPinsCollected > 0) {
        authPassSucceeded = true;
        await activePoolSession?.recordSerpGuestOracleOutcome?.({
          cookieId: activeCookieId, authOrganic: authFetchRes.organicPinsCollected, guestOrganic: 0
        });
      } else if (typeof activePoolSession?.recordSerpGuestOracleOutcome === 'function') {
        await guestTask;
        const guestOrganic = getGuestExtracted().candidates.length;
        const oracleRes = await activePoolSession.recordSerpGuestOracleOutcome({
          cookieId: activeCookieId, authOrganic: 0, guestOrganic
        });
        if (oracleRes?.failover === true) return { failover: true };
      }
      return { failover: false };
    } catch (authErr) {
      if (isFatalPgSqlError(authErr) || isAbortError(authErr, signal)) throw authErr;
      if (authErr?.code === 'AUTH_COOKIE_UNAVAILABLE') return { failover: true, status: authErr.status || 429 };
      if (isCircuitBreakerOpenError(authErr)) return { failover: true, circuitBreakerOpen: true };
      const errStatus = Number(authErr?.httpStatus ?? authErr?.status ?? 0);
      if ((errStatus === 429 || errStatus === 403) && !authErr?._authCooldownRecorded && authHooks?.onAuthCooldown) {
        if (authErr && typeof authErr === 'object') authErr._authCooldownRecorded = true;
        const cd = await authHooks.onAuthCooldown({
          status: errStatus, retryAfterSec: authErr.retryAfterSec ?? undefined,
          retryAfter: authErr.retryAfter, reason: 'serp_auth_rate_limit'
        });
        if (cd?.triggered) return { failover: true };
      }
      console.warn(`[crawlKeywordSERP] Auth pass warning for keyword ${keywordId} (degrading to Guest pass):`, authErr?.message || authErr);
      return { failover: false };
    }
  };

  const hasAuthCandidate = Boolean(rawCookie || (poolSession && poolSession.size > 0));
  const resolvedMaxWaitMs = maxCooldownWaitMs ?? authLeaseMaxWaitMs ?? null;
  let authTask = Promise.resolve();
  if (skipAuthPass) {
    if (hasEnabledPoolCookie) { authPassAttempted = true; authPassSucceeded = false; authLeaseReason = 'cooldown_active'; }
  } else if (hasAuthCandidate) {
    authPassAttempted = true;
    authTask = executeZoneASerpAuthBurst(sql, {
      workspaceId, keywordId, cookieId, cookieSource: effectiveCookieSource,
      rawCookie, hoistedAuthHooks, poolSession, env, shardIndex, signal, runBurstFn: runAuthBurst,
      authLane: authLane || ((explicitFolderId ?? folderId) ? 'folder_intake' : 'stage1a_serp'),
      authLeaseMode, maxCooldownWaitMs: resolvedMaxWaitMs
    }).then((out) => { authLeaseReason = out?.authLeaseReason || null; });
  }

  const extraTasks = Array.isArray(prefetchTasks) ? prefetchTasks.map((fn) => Promise.resolve().then(() => (typeof fn === 'function' ? fn() : fn))) : [];
  const settled = await Promise.allSettled([guestTask, authTask, ...extraTasks]);
  for (const s of settled) { if (s.status === 'rejected' && (isFatalPgSqlError(s.reason) || isAbortError(s.reason, signal))) throw s.reason; }
  const prefetchResults = settled.slice(2).map((s) => (s.status === 'fulfilled' ? s.value : null));
  if (guestFetchErr && !authPassSucceeded) throw guestFetchErr;

  const authSignatureDict = buildAuthSignatureDictionary(authFetchRes?.rawResults || []);
  const { candidates: guestCandidates, e1TokenCount: guestE1Count } = getGuestExtracted();
  const guestResolution = guestCandidates.length > 0
    ? await resolveGuestCandidatesWithMultiSignal(sql, { workspaceId, keywordId, guestCandidates, authSignatureDict, ignoredPinSet, excludeIgnoredPins, skipTier3Pidgets: Boolean(skipTier3Pidgets) })
    : { resolvedGuestPins: [], unresolvedGuestPins: [], signatureToPinId: new Map(), stats: { total_guest_organic: 0, direct_numeric: 0, tier1_auth_sig_resolved: 0, tier2_db_sig_resolved: 0, resolved_count: 0, unresolved_count: 0 } };
  if (guestResolution.resolvedGuestPins.length > 0 || guestResolution.unresolvedGuestPins.length > 0) guestPassSucceeded = true;

  return { authFetchRes, authPassAttempted, authPassSucceeded, authBusyDegraded, authLeaseReason, authSignatureDict, guestFetchRes, guestPassSucceeded, guestE1Count, guestResolution, prefetchResults };
}

export function buildDualSerpMetadataAndStatus({
  keywordRow, authPassAttempted, authPassSucceeded, guestPassSucceeded, runGuestPass = true, authFetchRes,
  crawledCount, guestResolution, totalGuestObserved, totalPromotedObserved, capturePromotedAds = false,
  isSuspectedIncompleteCrawl, guestIncomplete, climbedCount, droppedCount, stableCount, newEntryCount, droppedOutList
}) {
  const baseMetadata = parseJsonObject(keywordRow.metadata, { fallback: {}, unwrapDoubleEncoded: true });
  const prevSummary = (baseMetadata?.last_crawl_summary && typeof baseMetadata.last_crawl_summary === 'object' && !Array.isArray(baseMetadata.last_crawl_summary))
    ? baseMetadata.last_crawl_summary
    : null;
  const curGuestResolved = guestResolution?.resolvedGuestPins?.length || 0;
  const curGuestUnresolved = guestResolution?.unresolvedGuestPins?.length || 0;
  const guestResolvedCount = runGuestPass ? curGuestResolved : (prevSummary?.guest_resolved_count ?? prevSummary?.guest_resolved_pins ?? 0);
  const guestUnresolvedCount = runGuestPass ? curGuestUnresolved : (prevSummary?.guest_unresolved_count ?? prevSummary?.guest_unresolved_e1_pins ?? 0);
  const guestResolvedPins = runGuestPass ? curGuestResolved : (prevSummary?.guest_resolved_pins ?? prevSummary?.guest_resolved_count ?? 0);
  const guestUnresolvedE1Pins = runGuestPass ? curGuestUnresolved : (prevSummary?.guest_unresolved_e1_pins ?? prevSummary?.guest_unresolved_count ?? 0);
  const guestOrganicPins = runGuestPass
    ? Number(totalGuestObserved || 0)
    : (prevSummary?.guest_organic_pins ?? (Number(guestResolvedPins || 0) + Number(guestUnresolvedE1Pins || 0)));
  const guestIncompleteSummary = runGuestPass
    ? Boolean(guestIncomplete)
    : (typeof prevSummary?.guest_incomplete === 'boolean' ? prevSummary.guest_incomplete : false);
  const updatedMetadata = {
    ...baseMetadata,
    last_crawled_pins_count: authPassSucceeded ? crawledCount : totalGuestObserved,
    last_crawl_summary: {
      total: crawledCount, auth_count: crawledCount,
      guest_resolved_count: guestResolvedCount, guest_unresolved_count: guestUnresolvedCount,
      guest_organic_pins: guestOrganicPins, guest_resolved_pins: guestResolvedPins,
      guest_unresolved_e1_pins: guestUnresolvedE1Pins, guest_incomplete: guestIncompleteSummary,
      promoted_count: capturePromotedAds ? Number(totalPromotedObserved || 0) : 0,
      auth_expired: Boolean(authFetchRes?.authExpired),
      climbed: isSuspectedIncompleteCrawl ? (prevSummary?.climbed || 0) : climbedCount,
      dropped: isSuspectedIncompleteCrawl ? (prevSummary?.dropped || 0) : droppedCount,
      stable: isSuspectedIncompleteCrawl ? (prevSummary?.stable || 0) : stableCount,
      new_entries: isSuspectedIncompleteCrawl ? (prevSummary?.new_entries || 0) : newEntryCount,
      dropped_out: isSuspectedIncompleteCrawl ? (prevSummary?.dropped_out || 0) : droppedOutList.length
    }
  };
  delete updatedMetadata.crawl_lock; delete updatedMetadata.last_dropped_pins;
  delete updatedMetadata.popular_pins; delete updatedMetadata.velocity_history;

  const nowIso = new Date().toISOString();
  const anyCleanPass = (authPassSucceeded && !isSuspectedIncompleteCrawl) || (runGuestPass && guestPassSucceeded && !guestIncomplete);
  const lastCrawledAtVal = anyCleanPass
    ? nowIso
    : (keywordRow.last_crawled_at ? new Date(keywordRow.last_crawled_at).toISOString() : null);
  const lastAuthCrawledAtVal = (authPassSucceeded && !isSuspectedIncompleteCrawl) ? nowIso : null;
  const lastGuestCrawledAtVal = (runGuestPass && guestPassSucceeded && !guestIncomplete) ? nowIso : null;
  const crawlStatus = anyCleanPass
    ? ((authPassAttempted && !authPassSucceeded) || isSuspectedIncompleteCrawl || (runGuestPass && (!guestPassSucceeded || guestIncomplete)) ? 'partial' : 'ok')
    : 'partial';
  return { updatedMetadata, lastCrawledAtVal, lastAuthCrawledAtVal, lastGuestCrawledAtVal, crawlStatus };
}
