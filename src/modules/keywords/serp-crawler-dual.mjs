/**
 * src/modules/keywords/serp-crawler-dual.mjs
 *
 * Extracted Dual-SERP Pass Execution & Payload Assembly Helpers (`< 240 LOC`)
 * keeping `serp-crawler.mjs` comfortably below `< 485 LOC`.
 */

import { parseJsonObject } from '../../utils.mjs';
import {
  withWorkspaceAuthSessionLease,
  createWorkspacePinterestAuthHooks
} from '../workspaces/auth-session-lease.mjs';
import { recordWorkspaceAuthCooldown } from '../workspaces/auth-session-guard.mjs';
import { fetchSerpSearchPages } from './serp-crawler-fetch.mjs';
import {
  buildAuthSignatureDictionary,
  extractGuestOrganicCandidates,
  resolveGuestCandidatesWithMultiSignal
} from './serp-guest-resolver.mjs';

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
  workspaceId,
  keywordId,
  keywordText,
  query,
  rawCookie,
  cookieSource = undefined,
  targetCount,
  maxPages,
  excludePromoted,
  excludeBoardsAndSuggestions,
  excludeIgnoredPins,
  ignoredPinSet,
  skipTopEnrich = false,
  skipGuestPass = false,
  sharedGuestFetchResult = null,
  onHeartbeat = null,
  authLeaseMode = 'fleet',
  authLeaseMaxWaitMs = undefined
}) {
  let authFetchRes = null;
  let authPassAttempted = false;
  let authPassSucceeded = false;
  let authBusyDegraded = false;
  let authLeaseReason = null;

  const strictMaxPages = targetCount <= 25
    ? 1
    : Math.max(1, Math.min(40, Number(maxPages) || Math.ceil(targetCount / 25)));
  const effectiveCookieSource = cookieSource !== undefined
    ? String(cookieSource || '').trim()
    : (workspaceId ? `workspace:${workspaceId}:pinterest_cookie_enc` : '');

  // 1. Fetch Guest SERP BEFORE acquiring the Auth Session Lease (Zero-Waste Lease Discipline)
  let guestFetchRes = sharedGuestFetchResult || null;
  let guestPassSucceeded = false;
  let guestFetchErr = null;
  if (!skipGuestPass && !guestFetchRes) {
    try {
      guestFetchRes = await fetchSerpSearchPages({
        query,
        rawCookie: '',
        mode: 'guest',
        targetCount,
        maxPages: targetCount <= 25 ? 1 : Math.min(40, Math.ceil(targetCount / 25)),
        excludePromoted,
        excludeBoardsAndSuggestions,
        excludeIgnoredPins,
        ignoredPinSet,
        skipTopEnrich,
        onHeartbeat
      });
    } catch (guestErr) {
      guestFetchErr = guestErr;
      console.warn(`[crawlKeywordSERP] Guest pass warning for keyword ${keywordId}:`, guestErr?.message || guestErr);
    }
  }

  // 2. Micro-Window Auth Lease: held strictly around the Zone-A HTTP burst, released before Guest resolution/SQL
  if (rawCookie) {
    authPassAttempted = true;
    const runAuthBurst = async (authHooks, markExpired) => {
      try {
        authFetchRes = await fetchSerpSearchPages({
          query,
          rawCookie,
          mode: 'auth',
          workspaceId,
          targetCount,
          maxPages: strictMaxPages,
          excludePromoted,
          excludeBoardsAndSuggestions,
          excludeIgnoredPins,
          ignoredPinSet,
          skipTopEnrich,
          onHeartbeat,
          authHooks
        });
        if (authFetchRes.authExpired && typeof markExpired === 'function' && !authHooks?.getState?.()?.expiredPersisted) {
          await markExpired(authFetchRes.authExpiredReason || 'Session cookie expired');
        }
        if (!authFetchRes.authExpired && !authFetchRes.authRateLimited && authFetchRes.organicPinsCollected > 0) {
          authPassSucceeded = true;
        }
      } catch (authErr) {
        if (authErr?.httpStatus === 429 || authErr?.httpStatus === 403) {
          await recordWorkspaceAuthCooldown(sql, workspaceId, {
            status: authErr.httpStatus,
            retryAfterSec: authErr.retryAfterSec || 180,
            reason: 'serp_auth_rate_limit'
          });
        }
        console.warn(`[crawlKeywordSERP] Auth pass warning for keyword ${keywordId} (degrading to Guest pass):`, authErr?.message || authErr);
      }
    };

    if (typeof sql === 'function' && workspaceId) {
      const leaseOut = await withWorkspaceAuthSessionLease(
        sql,
        workspaceId,
        async ({ authHooks, markExpired }) => runAuthBurst(authHooks, markExpired),
        {
          mode: authLeaseMode === 'interactive' ? 'interactive' : 'fleet',
          ...(authLeaseMaxWaitMs !== undefined ? { maxWaitMs: authLeaseMaxWaitMs } : {}),
          cookieSource: effectiveCookieSource,
          ttlSeconds: 45,
          checkSharedGuard: false
        }
      );
      if (leaseOut && leaseOut.acquired === false) {
        authBusyDegraded = Boolean(leaseOut.auth_busy_degraded);
        authLeaseReason = leaseOut.reason || 'lease_unavailable';
      }
    } else {
      const authHooks = createWorkspacePinterestAuthHooks({ sql, workspaceId, cookieSource: effectiveCookieSource });
      await runAuthBurst(authHooks, (reason) => authHooks.onAuthExpired?.({ status: 401 }, reason));
    }
  }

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
    guestFetchRes,
    guestPassSucceeded,
    guestE1Count,
    guestResolution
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
    ? ((authPassAttempted && !authPassSucceeded) || isSuspectedIncompleteCrawl || (runGuestPass && !guestPassSucceeded) ? 'partial' : 'ok')
    : 'partial';

  return {
    updatedMetadata,
    lastCrawledAtVal,
    lastAuthCrawledAtVal,
    lastGuestCrawledAtVal,
    crawlStatus
  };
}
