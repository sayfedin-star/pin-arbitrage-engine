/**
 * src/modules/keywords/serp-crawler-dual.mjs
 *
 * Extracted Dual-SERP Pass Execution & Payload Assembly Helpers (`< 240 LOC`)
 * keeping `serp-crawler.mjs` comfortably below `< 485 LOC`.
 */

import { parseJsonObject } from '../../utils.mjs';
import {
  persistVaultCookieExpired,
  persistVaultCookieValid
} from '../newborn/cookie-router-ssr.mjs';
import {
  recordWorkspaceAuthCooldown,
  recordWorkspaceAuthRequest
} from '../workspaces/auth-session-guard.mjs';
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
  onHeartbeat = null
}) {
  let authFetchRes = null;
  let authPassAttempted = false;
  let authPassSucceeded = false;

  const strictMaxPages = targetCount <= 25
    ? 1
    : Math.max(1, Math.min(40, Number(maxPages) || Math.ceil(targetCount / 25)));
  const effectiveCookieSource = cookieSource !== undefined
    ? String(cookieSource || '').trim()
    : (workspaceId ? `workspace:${workspaceId}:pinterest_cookie_enc` : '');

  if (rawCookie) {
    authPassAttempted = true;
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
        onHeartbeat
      });
      if (authFetchRes.authExpired) {
        await persistVaultCookieExpired(
          sql,
          workspaceId,
          effectiveCookieSource,
          authFetchRes.authExpiredReason || 'Session cookie expired'
        );
      } else if (authFetchRes.authRateLimited) {
        await recordWorkspaceAuthCooldown(sql, workspaceId, {
          status: authFetchRes.authRateLimitStatus || 429,
          retryAfterSec: authFetchRes.authRetryAfterSec || 180,
          reason: 'serp_auth_rate_limit'
        });
      } else if (authFetchRes.organicPinsCollected > 0) {
        authPassSucceeded = true;
        await persistVaultCookieValid(sql, workspaceId, effectiveCookieSource);
        await recordWorkspaceAuthRequest(sql, workspaceId, {
          count: Math.max(1, Number(authFetchRes.authPagesSucceeded || 1))
        });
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
  }

  let guestFetchRes = sharedGuestFetchResult || null;
  let guestPassSucceeded = false;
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
      console.warn(`[crawlKeywordSERP] Guest pass warning for keyword ${keywordId}:`, guestErr?.message || guestErr);
      if (!authPassSucceeded) throw guestErr;
    }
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
