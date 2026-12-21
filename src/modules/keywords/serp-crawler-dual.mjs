/**
 * src/modules/keywords/serp-crawler-dual.mjs
 *
 * Extracted Dual-SERP Pass Execution, Crawl Lease, Threshold & Payload Assembly Helpers
 * (`<= 418 NL`, 0 SCCs) keeping `serp-crawler.mjs` comfortably below `<= 380 NL`.
 */

import { parseJsonObject } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { recordWorkspaceAuthCooldown } from '../workspaces/auth-session-guard.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';
import { fetchSerpSearchPages } from './serp-crawler-fetch.mjs';
import { executeZoneASerpAuthBurst } from './serp-crawler-shard-ctx.mjs';
import {
  buildAuthSignatureDictionary,
  extractGuestOrganicCandidates,
  resolveGuestCandidatesWithMultiSignal
} from './serp-guest-resolver.mjs';

export function parseCrawlSerpArgs(optionsOrCookie = {}, maybeOptions = {}) {
  let explicitCookie = undefined;
  let options = {};
  if (typeof optionsOrCookie === 'string') {
    explicitCookie = optionsOrCookie;
    options = (maybeOptions && typeof maybeOptions === 'object') ? { ...maybeOptions } : {};
  } else if (optionsOrCookie && typeof optionsOrCookie === 'object') {
    options = { ...optionsOrCookie };
    if (options.cookie !== undefined) explicitCookie = options.cookie;
    else if (options.pinterestCookie !== undefined) explicitCookie = options.pinterestCookie;
  } else if (!optionsOrCookie && maybeOptions && typeof maybeOptions === 'object') {
    options = { ...maybeOptions };
    if (options.cookie !== undefined) explicitCookie = options.cookie;
    else if (options.pinterestCookie !== undefined) explicitCookie = options.pinterestCookie;
  }
  return { explicitCookie, force: Boolean(options.force), options };
}

export async function loadKeywordCrawlContext(sql, { workspaceId, keywordId, explicitFolderId }) {
  const [keywordRow] = await sql`
    SELECT
      tk.id, tk.keyword, tk.category,
      tk.interest_id, tk.taxonomy_checked_at,
      COALESCE(
        (SELECT MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n))
         FROM keyword_folder_items kfi
         JOIN keyword_folders kf ON kf.id = kfi.folder_id
         WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${workspaceId}),
        ws.default_serp_top_n,
        25
      )::int AS target_pin_count,
      (SELECT kfi_n.folder_id
       FROM keyword_folder_items kfi_n
       JOIN keyword_folders kf_n ON kf_n.id = kfi_n.folder_id AND kf_n.workspace_id = kfi_n.workspace_id
       WHERE kfi_n.keyword_id = tk.id
         AND kfi_n.workspace_id = ${workspaceId}
         AND kfi_n.is_active = TRUE
         AND kf_n.newborn_crawl_enabled = TRUE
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
  const leaseQuery = callerLeaseToken
    ? sql`
        INSERT INTO workspace_keywords (workspace_id, keyword_id, crawl_lease_token, crawl_lease_until, updated_at)
        VALUES (${workspaceId}, ${keywordId}, ${effectiveToken}::uuid, NOW() + INTERVAL '15 minutes', NOW())
        ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
          crawl_lease_token = ${effectiveToken}::uuid,
          crawl_lease_until = GREATEST(COALESCE(workspace_keywords.crawl_lease_until, NOW()), NOW() + INTERVAL '15 minutes'),
          updated_at = NOW()
        WHERE workspace_keywords.crawl_lease_token = ${effectiveToken}::uuid
           OR workspace_keywords.crawl_lease_until IS NULL
           OR workspace_keywords.crawl_lease_until < NOW()
        RETURNING keyword_id AS id;
      `
    : sql`
        INSERT INTO workspace_keywords (workspace_id, keyword_id, crawl_lease_token, crawl_lease_until, updated_at)
        VALUES (${workspaceId}, ${keywordId}, ${effectiveToken}::uuid, NOW() + INTERVAL '90 seconds', NOW())
        ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
          crawl_lease_token = ${effectiveToken}::uuid,
          crawl_lease_until = NOW() + INTERVAL '90 seconds',
          updated_at = NOW()
        WHERE workspace_keywords.crawl_lease_until IS NULL
           OR workspace_keywords.crawl_lease_until < NOW()
           OR workspace_keywords.crawl_lease_token = ${effectiveToken}::uuid
        RETURNING keyword_id AS id;
      `;
  const leaseResult = await leaseQuery;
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
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[serp-crawler] Lease heartbeat renewal failed for ws=${workspaceId} kw=${keywordId}:`, redactSecrets(err?.message || String(err)));
  }
}

export async function releaseKeywordCrawlLease(sql, { workspaceId, keywordId, effectiveToken }) {
  try {
    await sql`
      UPDATE workspace_keywords
      SET crawl_lease_token = NULL, crawl_lease_until = NULL, updated_at = NOW()
      WHERE workspace_id = ${workspaceId} AND keyword_id = ${keywordId} AND crawl_lease_token = ${effectiveToken}::uuid;
    `;
    return true;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[serp-crawler] Crawl lease release failed for ws=${workspaceId} kw=${keywordId}:`, redactSecrets(err?.message || String(err)));
    return false;
  }
}

function calibrateAdDenseEvictionFloor(baseMin, organicCount, promotedCount, paginationAborted, safeTarget, safePrior = 0) {
  if (paginationAborted || organicCount === null || organicCount === undefined) return baseMin;
  const rawOrg = Number(organicCount);
  const rawPromo = Number(promotedCount);
  if (!Number.isFinite(rawOrg) || !Number.isFinite(rawPromo)) return baseMin;
  const org = Math.max(0, Math.round(rawOrg));
  const promo = Math.max(0, Math.round(rawPromo));
  const fullnessMin = Math.min(safeTarget, Math.max(15, Math.ceil(safeTarget * 0.60)));
  if (org >= 1 && promo >= 5 && (org + promo) >= fullnessMin) {
    const availableSlots = Math.max(1, safeTarget - promo);
    const ratio = safePrior === 0 ? 0.50 : 0.70;
    return Math.min(baseMin, Math.max(1, Math.floor(availableSlots * ratio)));
  }
  return baseMin;
}

export function computeDualSerpEvictionThresholds({
  effectiveTarget = 25,
  priorActiveCount = 0,
  priorGuestCount = 0,
  authOrganicCount = null,
  authPromotedCount = 0,
  guestOrganicCount = null,
  guestPromotedCount = 0,
  authPaginationAborted = false,
  guestPaginationAborted = false
} = {}) {
  const safeTarget = Math.max(1, Math.round(Number(effectiveTarget) || 25));
  const safePriorAuth = Math.max(0, Math.round(Number(priorActiveCount) || 0));
  const safePriorGuest = Math.max(0, Math.round(Number(priorGuestCount) || 0));

  const expectedCount = safePriorAuth > 0 ? Math.min(safeTarget, safePriorAuth) : safeTarget;
  const baseMinAuth = safePriorAuth === 0
    ? Math.min(5, safeTarget)
    : Math.min(Math.max(5, Math.floor(expectedCount * 0.70)), Math.max(5, expectedCount));
  const minRequiredForEviction = calibrateAdDenseEvictionFloor(
    baseMinAuth, authOrganicCount, authPromotedCount, Boolean(authPaginationAborted), safeTarget, safePriorAuth
  );

  const expectedGuestCount = safePriorGuest > 0 ? Math.min(safeTarget, safePriorGuest) : safeTarget;
  const baseMinGuest = safePriorGuest === 0
    ? Math.min(5, safeTarget)
    : Math.min(Math.max(5, Math.floor(expectedGuestCount * 0.70)), Math.max(5, expectedGuestCount));
  const guestMinRequiredForEviction = calibrateAdDenseEvictionFloor(
    baseMinGuest, guestOrganicCount, guestPromotedCount, Boolean(guestPaginationAborted), safeTarget, safePriorGuest
  );

  return {
    expectedCount,
    minRequiredForEviction,
    expectedGuestCount,
    guestMinRequiredForEviction
  };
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
 * Executes strict 1-Page (`page_size: 25`) Auth + Zero-Cookie Guest (`_auth=0`) Dual-SERP passes
 * (paginating beyond Page 1 only when `targetCount > 25`) and resolves Guest `e1_*` items deterministically.
 */
export async function executeDualSerpPasses(sql, {
  workspaceId, keywordId, keywordText, query, rawCookie,
  cookieId = null, cookieSource = undefined, targetCount, maxPages,
  excludePromoted, excludeBoardsAndSuggestions, excludeIgnoredPins, ignoredPinSet,
  skipTopEnrich = false, skipGuestPass = false, sharedGuestFetchResult = null,
  authHooks: hoistedAuthHooks = null, poolSession = null, env = null, shardIndex = null,
  prefetchTasks = null, onHeartbeat = null
}) {
  let authFetchRes = null, authPassAttempted = false, authPassSucceeded = false, authLeaseReason = null;
  const authBusyDegraded = false;
  const strictMaxPages = targetCount <= 25 ? 1 : Math.max(1, Math.min(40, Number(maxPages) || Math.ceil(targetCount / 25)));
  const effectiveCookieSource = cookieSource !== undefined ? String(cookieSource || '').trim() : '';

  let guestFetchRes = sharedGuestFetchResult || null, guestPassSucceeded = false, guestFetchErr = null;
  const guestTask = (!skipGuestPass && !guestFetchRes)
    ? fetchSerpSearchPages({
        query, rawCookie: '', mode: 'guest', targetCount,
        maxPages: targetCount <= 25 ? 1 : Math.min(40, Math.ceil(targetCount / 25)),
        excludePromoted, excludeBoardsAndSuggestions, excludeIgnoredPins, ignoredPinSet, skipTopEnrich, onHeartbeat
      }).then((res) => { guestFetchRes = res; }).catch((guestErr) => {
        if (isFatalPgSqlError(guestErr)) throw guestErr;
        guestFetchErr = guestErr;
        console.warn(`[crawlKeywordSERP] Guest pass warning for keyword ${keywordId}:`, guestErr?.message || guestErr);
      })
    : Promise.resolve();

  const runAuthBurst = async ({
    rawCookie: activeRawCookie = rawCookie, cookieId: activeCookieId = cookieId,
    cookieSource: activeCookieSource = effectiveCookieSource, authHooks, markExpired
  }) => {
    try {
      authFetchRes = await fetchSerpSearchPages({
        query, rawCookie: activeRawCookie, mode: 'auth', workspaceId,
        cookieId: activeCookieId, cookieSource: activeCookieSource, targetCount, maxPages: strictMaxPages,
        excludePromoted, excludeBoardsAndSuggestions, excludeIgnoredPins, ignoredPinSet, skipTopEnrich, onHeartbeat, authHooks
      });
      if (authFetchRes.authExpired) {
        if (typeof markExpired === 'function' && !authHooks?.getState?.()?.expiredPersisted) {
          await markExpired(authFetchRes.authExpiredReason || 'Session cookie expired');
        }
        return { failover: true };
      }
      if (authFetchRes.authRateLimited) {
        if (authHooks?.onAuthCooldown) {
          await authHooks.onAuthCooldown({
            status: authFetchRes.authRateLimitStatus || 429,
            retryAfterSec: authFetchRes.authRetryAfterSec || 90,
            retryAfter: authFetchRes.authRetryAfterHeader,
            reason: 'serp_auth_rate_limit'
          });
        }
        return { failover: true };
      }
      if (authFetchRes.organicPinsCollected > 0) authPassSucceeded = true;
      return { failover: false };
    } catch (authErr) {
      if (isFatalPgSqlError(authErr)) throw authErr;
      if (authErr?.httpStatus === 429 && authErr?.retryAfter) {
        await recordWorkspaceAuthCooldown(sql, workspaceId, {
          cookieId: activeCookieId, cookieSource: activeCookieSource,
          status: 429, retryAfterSec: authErr.retryAfterSec || 90, reason: 'serp_auth_rate_limit'
        });
        return { failover: true };
      }
      console.warn(`[crawlKeywordSERP] Auth pass warning for keyword ${keywordId} (degrading to Guest pass):`, authErr?.message || authErr);
      return { failover: false };
    }
  };

  const hasAuthCandidate = Boolean(rawCookie || (poolSession && poolSession.size > 0));
  const authTask = hasAuthCandidate
    ? (() => {
        authPassAttempted = true;
        return executeZoneASerpAuthBurst(sql, {
          workspaceId, keywordId, cookieId, cookieSource: effectiveCookieSource,
          rawCookie, hoistedAuthHooks, poolSession, env, shardIndex, runBurstFn: runAuthBurst
        }).then((out) => { authLeaseReason = out?.authLeaseReason || null; });
      })()
    : Promise.resolve();

  const extraTasks = Array.isArray(prefetchTasks)
    ? prefetchTasks.map((fn) => Promise.resolve().then(() => (typeof fn === 'function' ? fn() : fn)))
    : [];
  const settled = await Promise.allSettled([guestTask, authTask, ...extraTasks]);
  for (const s of settled) {
    if (s.status === 'rejected' && isFatalPgSqlError(s.reason)) throw s.reason;
  }
  const prefetchResults = settled.slice(2).map((s) => (s.status === 'fulfilled' ? s.value : null));

  if (guestFetchErr && !authPassSucceeded) {
    throw guestFetchErr;
  }

  const authSignatureDict = buildAuthSignatureDictionary(authFetchRes?.rawResults || []);
  const {
    candidates: guestCandidates,
    e1TokenCount: guestE1Count
  } = guestFetchRes
    ? extractGuestOrganicCandidates(guestFetchRes.rawResults || [], {
        targetCount,
        excludeBoardsAndSuggestions,
        excludePromoted,
        excludeIgnoredPins,
        ignoredPinSet,
        keywordText
      })
    : { candidates: [], e1TokenCount: 0 };

  const guestResolution = guestCandidates.length > 0
    ? await resolveGuestCandidatesWithMultiSignal(sql, {
        workspaceId,
        keywordId,
        guestCandidates,
        authSignatureDict,
        ignoredPinSet,
        excludeIgnoredPins
      })
    : {
        resolvedGuestPins: [],
        unresolvedGuestPins: [],
        signatureToPinId: new Map(),
        stats: {
          total_guest_organic: 0,
          direct_numeric: 0,
          tier1_auth_sig_resolved: 0,
          tier2_db_sig_resolved: 0,
          resolved_count: 0,
          unresolved_count: 0
        }
      };

  if (guestResolution.resolvedGuestPins.length > 0 || guestResolution.unresolvedGuestPins.length > 0) {
    guestPassSucceeded = true;
  }

  return {
    authFetchRes,
    authPassAttempted,
    authPassSucceeded,
    authBusyDegraded,
    authLeaseReason,
    authSignatureDict,
    guestFetchRes,
    guestPassSucceeded,
    guestE1Count,
    guestResolution,
    prefetchResults
  };
}

export function buildDualSerpMetadataAndStatus({
  keywordRow,
  authPassAttempted,
  authPassSucceeded,
  guestPassSucceeded,
  runGuestPass,
  authFetchRes,
  crawledCount,
  guestResolution,
  totalGuestObserved,
  totalPromotedObserved,
  isSuspectedIncompleteCrawl,
  guestIncomplete,
  climbedCount,
  droppedCount,
  stableCount,
  newEntryCount,
  droppedOutList
}) {
  const baseMetadata = parseJsonObject(keywordRow.metadata, { fallback: {}, unwrapDoubleEncoded: true });
  const updatedMetadata = {
    ...baseMetadata,
    last_crawled_pins_count: authPassSucceeded ? crawledCount : totalGuestObserved,
    last_crawl_summary: {
      total: crawledCount,
      auth_count: crawledCount,
      guest_resolved_count: guestResolution.resolvedGuestPins.length,
      guest_unresolved_count: guestResolution.unresolvedGuestPins.length,
      promoted_count: totalPromotedObserved,
      auth_expired: Boolean(authFetchRes?.authExpired),
      climbed: isSuspectedIncompleteCrawl ? (baseMetadata.last_crawl_summary?.climbed || 0) : climbedCount,
      dropped: isSuspectedIncompleteCrawl ? (baseMetadata.last_crawl_summary?.dropped || 0) : droppedCount,
      stable: isSuspectedIncompleteCrawl ? (baseMetadata.last_crawl_summary?.stable || 0) : stableCount,
      new_entries: isSuspectedIncompleteCrawl ? (baseMetadata.last_crawl_summary?.new_entries || 0) : newEntryCount,
      dropped_out: isSuspectedIncompleteCrawl ? (baseMetadata.last_crawl_summary?.dropped_out || 0) : droppedOutList.length
    }
  };
  delete updatedMetadata.crawl_lock;
  delete updatedMetadata.last_dropped_pins;
  delete updatedMetadata.popular_pins;
  delete updatedMetadata.velocity_history;

  const nowIso = new Date().toISOString();
  const anyCleanPass = (authPassSucceeded && !isSuspectedIncompleteCrawl) || (guestPassSucceeded && !guestIncomplete);
  const lastCrawledAtVal = anyCleanPass
    ? nowIso
    : (keywordRow.last_crawled_at ? new Date(keywordRow.last_crawled_at).toISOString() : null);
  const lastAuthCrawledAtVal = (authPassSucceeded && !isSuspectedIncompleteCrawl) ? nowIso : null;
  const lastGuestCrawledAtVal = (guestPassSucceeded && !guestIncomplete) ? nowIso : null;
  const crawlStatus = anyCleanPass
    ? ((authPassAttempted && !authPassSucceeded) || isSuspectedIncompleteCrawl || (runGuestPass && (!guestPassSucceeded || guestIncomplete)) ? 'partial' : 'ok')
    : 'partial';

  return {
    updatedMetadata,
    lastCrawledAtVal,
    lastAuthCrawledAtVal,
    lastGuestCrawledAtVal,
    crawlStatus
  };
}
