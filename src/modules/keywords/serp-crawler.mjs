/**
 * Keyword Page-1 Dual-SERP Crawler & Atomic Transaction Orchestrator (`< 360 LOC`)
 *
 * Orchestrates true Page-1 (`25` Auth + `25` Guest) Dual-SERP harvesting via `./serp-crawler-dual.mjs`,
 * Pidgets + PinHybrid enrichment (`./serp-crawler-enrich.mjs`), atomic transaction persistence
 * (`./serp-crawler-post.mjs`), and `tracked_keywords` taxonomy/volume sync (`./taxonomy-service.mjs`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { DEFAULT_WORKSPACE_ID, WORKSPACE_OPERATIONAL_DEFAULTS, getWorkspaceSettingsBundle, resolveActivePinterestCookie } from '../workspaces/context.mjs';
import { runPostSerpCreatorAutoDiscovery } from './serp-crawler-creator-gate.mjs';
import { invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import { safeWaitUntil, redactSecrets } from '../../http/security-and-response.mjs';
import { getAppSettings, resolveEffectiveSerpQuota } from './settings.mjs';
import { loadSerpBaselines } from './serp-crawler-fetch.mjs';
import { buildPreparedSerpPins, enrichSerpPinsWithPidgetsAndHybrid } from './serp-crawler-enrich.mjs';
import {
  parseCrawlSerpArgs, loadKeywordCrawlContext, acquireKeywordCrawlLease, renewKeywordCrawlLease,
  releaseKeywordCrawlLease, computeDualSerpEvictionThresholds, evaluateSerpSideCompletion,
  mergeSearchGuides, executeDualSerpPasses, buildDualSerpMetadataAndStatus
} from './serp-crawler-dual.mjs';
import { resolveEffectiveCapsuleMode } from './serp-crawler-shard-ctx.mjs';
import { persistSerpTransaction } from './serp-crawler-post.mjs';
import { ensureKeywordTaxonomySynced } from './taxonomy-service.mjs';

const activeKeywordCrawls = new Map();

function isUuid(val) {
  return typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}

export async function crawlKeywordSERP(sql, keywordId, optionsOrCookie = {}, maybeOptions = {}) {
  const kid = Number(keywordId);
  if (!kid) throw new Error('Valid keyword ID is required');

  const { explicitCookie, force, options } = parseCrawlSerpArgs(optionsOrCookie, maybeOptions);

  const effectiveWorkspaceId = Number.isInteger(Number(options.workspaceId)) && Number(options.workspaceId) > 0 ? Number(options.workspaceId) : DEFAULT_WORKSPACE_ID;
  const rawFolderId = options.folderId ?? options.folder_id;
  const explicitFolderId = Number.isInteger(Number(rawFolderId)) && Number(rawFolderId) > 0 ? Number(rawFolderId) : null;
  const signal = options.signal || null;

  const crawlLockKey = `${effectiveWorkspaceId}:${kid}`;
  if (activeKeywordCrawls.has(crawlLockKey) && !force) {
    return { success: false, in_progress: true, lease_released: false, message: `Crawl already in progress locally for keyword ID ${kid}` };
  }
  const localCrawlLockToken = Symbol(`kw_crawl_${crawlLockKey}`);
  activeKeywordCrawls.set(crawlLockKey, localCrawlLockToken);

  let leaseAcquired = false, leaseCommittedInTx = false, leaseReleased = false, resultPayload = null;
  const skipLeaseRelease = Boolean(options?.skip_lease_release);
  const callerLeaseToken = isUuid(options?.lease_token) ? options.lease_token : null;
  const effectiveToken = callerLeaseToken || (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : (await import('node:crypto')).randomUUID());

  try {
    if (signal?.aborted) throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
    const preloadedKw = options.preloadedKeywordRow && Number(options.preloadedKeywordRow.id) === kid ? options.preloadedKeywordRow : null;
    const keywordRow = preloadedKw || await loadKeywordCrawlContext(sql, { workspaceId: effectiveWorkspaceId, keywordId: kid, explicitFolderId });
    if (!keywordRow) throw new Error(`Keyword ID ${kid} not found.`);

    const acquired = await acquireKeywordCrawlLease(sql, { workspaceId: effectiveWorkspaceId, keywordId: kid, callerLeaseToken, effectiveToken });
    if (!acquired) {
      return { success: false, in_progress: true, lease_released: false, message: `Crawl actively locked by another node for keyword ID ${kid}` };
    }
    leaseAcquired = true;

    const query = encodeURIComponent(keywordRow.keyword);
    const hasExplicitCookie = explicitCookie !== undefined && explicitCookie !== null;
    const preloadedWsSettings = options.wsSettings || null;
    const preloadedResolvedCookie = options.resolvedCookie || null;
    const preloadedIgnored = (options.preloadedIgnoredPins instanceof Set || Array.isArray(options.preloadedIgnoredPins)) ? options.preloadedIgnoredPins : null;
    const [bundle, ignoredPinRows] = await Promise.all([
      (!preloadedWsSettings && sql && typeof sql === 'function')
        ? getWorkspaceSettingsBundle(sql, effectiveWorkspaceId, { includeCookieEnc: !preloadedResolvedCookie, env: options.env || null })
        : Promise.resolve(null),
      preloadedIgnored
        ? Promise.resolve(null)
        : sql`SELECT pin_id FROM keyword_ignored_pins WHERE workspace_id = ${effectiveWorkspaceId} AND keyword_id = ${kid};`
    ]);
    const effectiveWsSettings = preloadedWsSettings || bundle?.wsSettings || null;
    const effectiveResolvedCookie = preloadedResolvedCookie
      || bundle?.resolvedCookie
      || ((!hasExplicitCookie && sql && typeof sql === 'function')
        ? await resolveActivePinterestCookie(sql, { workspaceId: effectiveWorkspaceId, env: options.env || null })
        : null);
    const appSettings = await getAppSettings(sql, { workspaceId: effectiveWorkspaceId, env: options.env || null, wsSettings: effectiveWsSettings, resolvedCookie: effectiveResolvedCookie });

    const enableSerpHarvest = options.enable_serp_harvest ?? appSettings.enable_serp_harvest ?? true;
    if (!enableSerpHarvest && !force) {
      resultPayload = { success: true, skipped: true, reason: 'SERP_HARVEST_DISABLED', keyword: keywordRow.keyword, crawled_pins: 0, pins_collected: 0, lease_released: false };
      return resultPayload;
    }

    const targetCount = resolveEffectiveSerpQuota({
      explicitMaxPins: options.max_serp_pins, keywordTargetPins: keywordRow.target_pin_count,
      folderMaxPins: options.folder_serp_top_n ?? null, appSettings
    });
    const defaultMaxPages = Math.min(4, Math.ceil(targetCount / 25) + 2);
    const explicitPages = Number(options.crawl_pages || options.max_pages || 0);
    const maxPages = Number.isFinite(explicitPages) && explicitPages > 0 ? Math.min(4, Math.max(1, Math.floor(explicitPages))) : defaultMaxPages;
    const excludePromoted = options.exclude_promoted ?? appSettings.exclude_promoted ?? true;
    const excludeBoardsAndSuggestions = options.exclude_boards_and_suggestions ?? appSettings.exclude_boards_and_suggestions ?? true;
    const excludeIgnoredPins = options.exclude_ignored_pins ?? appSettings.exclude_ignored_pins ?? true;

    let rawCookie = '';
    let resolvedCookieId = options.cookieId ?? null;
    let resolvedCookieSource = options.cookieSource || '';
    const poolPrefix = `workspace:${effectiveWorkspaceId}:pool:`;
    if (hasExplicitCookie) {
      rawCookie = String(explicitCookie).trim();
      if (!resolvedCookieSource && effectiveResolvedCookie && typeof effectiveResolvedCookie.source === 'string' && effectiveResolvedCookie.source.startsWith(poolPrefix) && rawCookie.length > 0 && rawCookie === String(effectiveResolvedCookie.rawCookie || '').trim()) {
        resolvedCookieId = resolvedCookieId ?? effectiveResolvedCookie.cookieId ?? null;
        resolvedCookieSource = effectiveResolvedCookie.source;
      }
    } else if (effectiveResolvedCookie) {
      rawCookie = effectiveResolvedCookie.rawCookie || '';
      resolvedCookieId = resolvedCookieId ?? effectiveResolvedCookie.cookieId ?? null;
      resolvedCookieSource = resolvedCookieSource || effectiveResolvedCookie.source || '';
    } else {
      const resolvedCookie = await resolveActivePinterestCookie(sql, { workspaceId: effectiveWorkspaceId, env: options.env || null });
      rawCookie = resolvedCookie?.rawCookie || '';
      resolvedCookieId = resolvedCookieId ?? resolvedCookie?.cookieId ?? null;
      resolvedCookieSource = resolvedCookieSource || resolvedCookie?.source || '';
    }

    const ignoredPinSet = new Set(
      preloadedIgnored ? Array.from(preloadedIgnored, (r) => String(r?.pin_id ?? r)) : (ignoredPinRows || []).map((r) => String(r.pin_id))
    );
    const renewLeaseHeartbeat = () => renewKeywordCrawlLease(sql, { workspaceId: effectiveWorkspaceId, keywordId: kid, callerLeaseToken, effectiveToken });

    const isPoolSourceTag = typeof resolvedCookieSource === 'string' && resolvedCookieSource.startsWith(poolPrefix);
    const isExplicitNonPoolSource = Boolean(resolvedCookieSource) && !isPoolSourceTag;
    const isNonPoolExplicitOverride = hasExplicitCookie && !isPoolSourceTag && (
      isExplicitNonPoolSource || !(options.poolSession && (!rawCookie || rawCookie === (effectiveResolvedCookie?.rawCookie || '')))
    );
    if (signal?.aborted) throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
    const claimMode = options.claimMode ?? options.claim_mode ?? null;
    const skipTier3Pidgets = Boolean(options.skipTier3Pidgets ?? options.skip_tier3_pidgets ?? (options.authLeaseMode === 'fleet'));
    let hasEnabledPoolCookie = Boolean(options.hasEnabledPoolCookie || (options.poolSession && options.poolSession.size > 0) || rawCookie);
    let skipAuthPass = Boolean(options.skip_auth_pass || options.skipAuthPass);
    let runGuestPass = options.skip_guest_pass !== true && options.skipGuestPass !== true;
    if (claimMode === 'guest_fallback') {
      skipAuthPass = true; runGuestPass = true; hasEnabledPoolCookie = true;
    } else if (claimMode === 'guest_only') {
      skipAuthPass = true; runGuestPass = true; hasEnabledPoolCookie = false;
    } else if (claimMode === 'auth_only') {
      runGuestPass = false;
    } else if (options.authLeaseMode === 'fleet' && claimMode === 'dual' && !options.force_guest_recrawl && !options.forceGuestRecrawl) {
      const rawGuestTs = keywordRow?.last_guest_crawled_at;
      const guestTsMs = rawGuestTs instanceof Date ? rawGuestTs.getTime() : (typeof rawGuestTs === 'number' ? rawGuestTs : (rawGuestTs ? Date.parse(String(rawGuestTs)) : Number.NaN));
      const nowUtc = new Date();
      if (Number.isFinite(guestTsMs) && guestTsMs >= Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate())) runGuestPass = false;
    }
    const {
      authFetchRes, authPassAttempted, authPassSucceeded, authBusyDegraded, authLeaseReason,
      authSignatureDict, guestFetchRes, guestPassSucceeded, guestE1Count, guestResolution, prefetchResults
    } = await executeDualSerpPasses(sql, {
      workspaceId: effectiveWorkspaceId, keywordId: kid, keywordText: keywordRow.keyword, query, rawCookie,
      cookieId: isNonPoolExplicitOverride ? null : resolvedCookieId,
      cookieSource: isNonPoolExplicitOverride ? (resolvedCookieSource || 'override') : resolvedCookieSource,
      targetCount, maxPages, excludePromoted, excludeBoardsAndSuggestions, excludeIgnoredPins, ignoredPinSet,
      skipTopEnrich: Boolean(options.skip_top_enrich), skipGuestPass: !runGuestPass, skipAuthPass, skipTier3Pidgets, hasEnabledPoolCookie,
      sharedGuestFetchResult: runGuestPass ? (options.sharedGuestFetchResult || null) : null,
      authHooks: isNonPoolExplicitOverride ? null : (options.authHooks || null),
      poolSession: isNonPoolExplicitOverride ? null : (options.poolSession || null),
      env: options.env || null, shardIndex: options.shardIndex ?? null, signal,
      prefetchTasks: [() => sql`SELECT COUNT(*)::int AS cnt FROM keyword_serp_guest_unresolved WHERE workspace_id = ${effectiveWorkspaceId} AND keyword_id = ${kid} AND is_displaced = FALSE AND guest_rank_position IS NOT NULL;`],
      onHeartbeat: renewLeaseHeartbeat,
      authLeaseMode: options.authLeaseMode || null,
      ...(options.authLeaseMaxWaitMs !== undefined ? { authLeaseMaxWaitMs: options.authLeaseMaxWaitMs } : {}),
      ...(options.maxCooldownWaitMs !== undefined ? { maxCooldownWaitMs: options.maxCooldownWaitMs } : {})
    });

    const allDiscoveredNumericIds = new Set([
      ...(authFetchRes?.seenPagingIds ? Array.from(authFetchRes.seenPagingIds) : []),
      ...guestResolution.resolvedGuestPins.map((p) => p.pin_id)
    ]);

    const todayIsoDate = new Date().toISOString().slice(0, 10);
    const workspaceAnchorDate = keywordRow.first_tracked_at
      ? new Date(keywordRow.first_tracked_at).toISOString().slice(0, 10)
      : todayIsoDate;

    const {
      immediateSnapshots, guestImmediateSnapshots, immediateMap, baselineMap, baselineSnapshotDate,
      existingDisplacedMap, globalSavesMap, globalRepinsMap, masterCacheMap
    } = await loadSerpBaselines(sql, {
      kid, workspaceId: effectiveWorkspaceId, seenPagingIds: allDiscoveredNumericIds, todayIsoDate, workspaceAnchorDate
    });

    const authBuilt = authPassSucceeded
      ? buildPreparedSerpPins({
          rawResults: authFetchRes.rawResults, keywordText: keywordRow.keyword, targetCount,
          excludeBoardsAndSuggestions, excludePromoted, excludeIgnoredPins, ignoredPinSet,
          existingDisplacedMap, immediateMap, baselineMap, baselineSnapshotDate, globalSavesMap, globalRepinsMap
        })
      : { preparedPins: [], seenPinIds: new Set(), topPin: null, crawledCount: 0, climbedCount: 0, droppedCount: 0, stableCount: 0, newEntryCount: 0 };

    const { preparedPins, seenPinIds, crawledCount, climbedCount, droppedCount, stableCount, newEntryCount } = authBuilt;
    let { topPin } = authBuilt;

    const guestOnlyNumericRawItems = guestResolution.resolvedGuestPins
      .filter((gp) => !seenPinIds.has(gp.pin_id) && gp.numeric_pin_id && gp.raw_item)
      .map((gp) => (
        gp.raw_item?.id && /^\d{10,30}$/.test(String(gp.raw_item.id))
          ? gp.raw_item
          : { ...gp.raw_item, id: String(gp.numeric_pin_id) }
      ));
    const guestBuilt = guestOnlyNumericRawItems.length > 0
      ? buildPreparedSerpPins({
          rawResults: guestOnlyNumericRawItems, keywordText: keywordRow.keyword,
          targetCount: Math.max(targetCount, guestOnlyNumericRawItems.length),
          excludeBoardsAndSuggestions, excludePromoted: false, excludeIgnoredPins, ignoredPinSet,
          existingDisplacedMap, immediateMap, baselineMap, baselineSnapshotDate, globalSavesMap, globalRepinsMap
        })
      : { preparedPins: [], topPin: null };
    const guestIngestPins = guestBuilt.preparedPins.map((p) => ({
      ...p,
      rank_position: null,
      guest_rank_position: guestResolution.resolvedGuestPins.find((g) => g.pin_id === p.pin_id)?.guest_rank_position ?? null
    }));

    if (!topPin) {
      const firstGuest = guestBuilt.topPin || guestResolution.resolvedGuestPins.find((g) => g.image_url);
      if (firstGuest) {
        topPin = { pinId: firstGuest.pinId || firstGuest.pin_id, title: firstGuest.title || '', imageUrl: firstGuest.imageUrl || firstGuest.image_url };
      }
    }

    const totalGuestObserved = guestResolution.resolvedGuestPins.length + guestResolution.unresolvedGuestPins.length;
    const totalPromotedObserved = (authFetchRes?.promotedPins?.length || 0) + (guestFetchRes?.promotedPins?.length || 0);

    if (crawledCount === 0 && totalGuestObserved === 0) {
      if (!runGuestPass && authLeaseReason === 'cooldown_active') {
        await sql`UPDATE workspace_keywords SET last_crawl_status = 'partial', crawl_lease_token = CASE WHEN ${skipLeaseRelease} THEN crawl_lease_token ELSE NULL END, crawl_lease_until = CASE WHEN ${skipLeaseRelease} THEN crawl_lease_until ELSE NULL END, updated_at = NOW() WHERE workspace_id = ${effectiveWorkspaceId} AND keyword_id = ${kid} AND crawl_lease_token = ${effectiveToken}::uuid;`;
        leaseCommittedInTx = true; leaseReleased = !skipLeaseRelease;
        return {
          success: true, deferred: true, incomplete: true, soft_blocked: false, mode: 'auth_only',
          reason: 'auth_cooldown_deferred', auth_lease_reason: authLeaseReason,
          lease_released: Boolean(!skipLeaseRelease && leaseAcquired && leaseReleased),
          keyword: keywordRow.keyword, crawled_pins: 0, guest_pins_count: 0, unresolved_guest_count: 0,
          e1_token_count: (authFetchRes?.e1TokenCount || 0) + guestE1Count, promoted_count: totalPromotedObserved
        };
      }
      const softBlockReason = (authFetchRes?.e1TokenCount || 0) + guestE1Count > 0
        ? 'guest_e1_unresolved_without_signatures'
        : (immediateSnapshots.length > 0 || guestImmediateSnapshots.length > 0 ? 'suspected_soft_block' : 'zero_organic_results');

      await sql`
        UPDATE workspace_keywords
        SET last_crawl_status = 'soft_blocked',
            crawl_lease_token = CASE WHEN ${skipLeaseRelease} THEN crawl_lease_token ELSE NULL END,
            crawl_lease_until = CASE WHEN ${skipLeaseRelease} THEN crawl_lease_until ELSE NULL END,
            updated_at = NOW()
        WHERE workspace_id = ${effectiveWorkspaceId} AND keyword_id = ${kid} AND crawl_lease_token = ${effectiveToken}::uuid;
      `;
      leaseCommittedInTx = true;
      leaseReleased = !skipLeaseRelease;

      return {
        success: false, incomplete: true, soft_blocked: true, reason: softBlockReason,
        ...(authLeaseReason ? { auth_lease_reason: authLeaseReason } : {}),
        lease_released: Boolean(!skipLeaseRelease && leaseAcquired && leaseReleased),
        keyword: keywordRow.keyword, crawled_pins: 0, guest_pins_count: 0, unresolved_guest_count: 0,
        e1_token_count: (authFetchRes?.e1TokenCount || 0) + guestE1Count, promoted_count: totalPromotedObserved
      };
    }

    await enrichSerpPinsWithPidgetsAndHybrid({
      preparedPins: [...preparedPins, ...guestIngestPins], baselineMap, baselineSnapshotDate, masterCacheMap,
      skipTopEnrich: Boolean(options.skip_top_enrich),
      emptyAnnotationRetryEnabled: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_enabled,
      emptyAnnotationRetryDays: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_days
    });

    const priorActiveCount = immediateSnapshots.length;
    const priorGuestCount = guestImmediateSnapshots.length + Number((Array.isArray(prefetchResults?.[0]) ? prefetchResults[0][0] : null)?.cnt || 0);
    const effectiveTarget = targetCount || Number(keywordRow.target_pin_count) || Number(appSettings?.default_serp_top_n || 25);
    const { expectedCount, minRequiredForEviction, expectedGuestCount, guestMinRequiredForEviction } = computeDualSerpEvictionThresholds({ effectiveTarget, priorActiveCount, priorGuestCount });
    const authEval = evaluateSerpSideCompletion({
      passSucceeded: authPassSucceeded, organicCount: preparedPins.length, maxObservedRank: authFetchRes?.maxObservedOrganicRank ?? preparedPins.length,
      effectiveTarget, priorCount: priorActiveCount, expectedCount, minRequiredForEviction,
      hasMore: authFetchRes?.hasMore, paginationAbortedByHttp: authFetchRes?.paginationAbortedByHttp,
      emptyPageOnContinuation: authFetchRes?.emptyPageOnContinuation, promotedObservedCount: authFetchRes?.promotedPins?.length || 0,
      peerOrganicCount: guestPassSucceeded && !guestFetchRes?.paginationAbortedByHttp ? totalGuestObserved : null
    });
    const guestEval = evaluateSerpSideCompletion({
      passSucceeded: guestPassSucceeded, organicCount: totalGuestObserved, maxObservedRank: guestFetchRes?.maxObservedOrganicRank ?? totalGuestObserved,
      effectiveTarget, priorCount: priorGuestCount, expectedCount: expectedGuestCount, minRequiredForEviction: guestMinRequiredForEviction,
      hasMore: guestFetchRes?.hasMore, paginationAbortedByHttp: guestFetchRes?.paginationAbortedByHttp,
      emptyPageOnContinuation: guestFetchRes?.emptyPageOnContinuation, promotedObservedCount: guestFetchRes?.promotedPins?.length || 0,
      peerOrganicCount: authPassSucceeded && !authFetchRes?.paginationAbortedByHttp ? preparedPins.length : null
    });
    const { isSuspectedIncomplete: isSuspectedIncompleteCrawl, maxObservedRank: authMaxObservedRank, cutoffTruncated: authCutoffTruncated } = authEval;
    const guestIncomplete = guestPassSucceeded ? guestEval.isSuspectedIncomplete : true;
    const { maxObservedRank: guestMaxObservedRank, cutoffTruncated: guestCutoffTruncated } = guestEval;
    const capturePromotedAds = keywordRow?.capture_promoted_ads != null ? Boolean(keywordRow.capture_promoted_ads) : (appSettings?.capture_promoted_ads === true);

    const droppedOutList = [];
    if (authPassSucceeded && !isSuspectedIncompleteCrawl) {
      for (const s of immediateSnapshots) {
        const pid = String(s.pin_id);
        const dropRank = Number(s.rank_position);
        if (authCutoffTruncated && Number.isInteger(dropRank) && dropRank > authMaxObservedRank) continue;
        if (!seenPinIds.has(pid) && !ignoredPinSet.has(pid)) {
          droppedOutList.push({ pin_id: pid, rank_position: Number.isInteger(dropRank) && dropRank >= 1 ? dropRank : null });
        }
      }
    }

    preparedPins.sort((a, b) => a.pin_id.localeCompare(b.pin_id));
    const mergedGuides = mergeSearchGuides(authFetchRes?.preparedGuides || [], guestFetchRes?.preparedGuides || []);
    const { updatedMetadata, lastCrawledAtVal, lastAuthCrawledAtVal, lastGuestCrawledAtVal, crawlStatus } = buildDualSerpMetadataAndStatus({
      keywordRow, authPassAttempted, authPassSucceeded, guestPassSucceeded, runGuestPass, authFetchRes,
      crawledCount, guestResolution, totalGuestObserved, totalPromotedObserved, capturePromotedAds,
      isSuspectedIncompleteCrawl, guestIncomplete, climbedCount, droppedCount, stableCount, newEntryCount, droppedOutList
    });

    const hubSerpPayload = preparedPins.map((p) => ({ pin_id: p.pin_id, rank_position: p.rank_position, prev_rank_position: p._prev_rank ?? p.metadata?.prev_rank ?? null, crawled_at: p.crawled_at || null }));
    const hasCampaignFolders = Boolean(keywordRow.has_any_campaign_folder);
    const newbornFolderId = keywordRow.newborn_enabled_folder_id != null ? Number(keywordRow.newborn_enabled_folder_id) : explicitFolderId;
    const newbornCaptureEnabled = options.enable_newborn_capture !== undefined ? Boolean(options.enable_newborn_capture) : (hasCampaignFolders ? keywordRow.newborn_enabled_folder_id != null : true);

    const { newbornStagedCount, autoEnrolledCreatorPinsCount, promotedPersistedCount } = await persistSerpTransaction(sql, {
      kid, effectiveWorkspaceId, folderId: explicitFolderId, keywordRow, preparedPins, droppedOutList,
      preparedGuides: mergedGuides,
      capsuleMode: resolveEffectiveCapsuleMode(options.capsule_mode),
      hubSerpPayload,
      immediateMap, globalSavesMap, masterCacheMap, isSuspectedIncompleteCrawl, minRequiredForEviction: authEval.effectiveMinRequired, expectedCount, priorActiveCount,
      authPassRan: authPassSucceeded, guestPassRan: guestPassSucceeded, guestIncomplete, guestMinRequiredForEviction: guestEval.effectiveMinRequired,
      authMaxObservedRank, authCutoffTruncated, guestMaxObservedRank, guestCutoffTruncated, capturePromotedAds,
      resolvedGuestPins: guestResolution.resolvedGuestPins, unresolvedGuestPins: guestResolution.unresolvedGuestPins,
      guestIngestPins, authPromoted: authFetchRes?.promotedPins || [], guestPromoted: guestFetchRes?.promotedPins || [],
      signatureToPinId: guestResolution.signatureToPinId, authSignatureDict, newbornCaptureEnabled, newbornFolderId, topPin,
      lastCrawledAtVal, lastAuthCrawledAtVal, lastGuestCrawledAtVal, crawlStatus, skipLeaseRelease, effectiveToken,
      updatedMetadata, skipTopEnrich: Boolean(options.skip_top_enrich), appSettings
    });
    leaseCommittedInTx = true;
    leaseReleased = !skipLeaseRelease;

    const isFleetMode = options.authLeaseMode === 'fleet' || options.fleetMode === true || options.fleet_mode === true;
    const runCreatorDiscovery = () => runPostSerpCreatorAutoDiscovery(sql, {
      keywordId: kid, workspaceId: effectiveWorkspaceId, env: options.env || null,
      ...(typeof options.fetchUserResourceFn === 'function' ? { fetchUserResourceFn: options.fetchUserResourceFn } : {}),
      probeNewCreators: options.probeNewCreators !== false,
      ...(options.creatorGateMaxProbes != null ? { maxProbes: options.creatorGateMaxProbes } : {}),
      ...(options.creatorGateTimeoutMs != null ? { timeoutMs: options.creatorGateTimeoutMs } : {})
    });
    let creatorDiscoveryResult = null;
    if (options.awaitCreatorDiscovery === true || options.await_creator_discovery === true) {
      try { creatorDiscoveryResult = await runCreatorDiscovery(); } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`[serp-crawler] Creator gate discovery warning for ws=${effectiveWorkspaceId} kw=${kid}:`, redactSecrets(err?.message || String(err)));
      }
    } else if (!isFleetMode) {
      safeWaitUntil(options?.ctx || null, runCreatorDiscovery, `autoDiscoverFolderCreators:${effectiveWorkspaceId}:${kid}`);
    }
    if (!isFleetMode) safeWaitUntil(options?.ctx || null, () => ensureKeywordTaxonomySynced(sql, { keywordId: kid, keyword: keywordRow.keyword, interestId: keywordRow.interest_id, taxonomyCheckedAt: keywordRow.taxonomy_checked_at, refreshDays: effectiveWsSettings?.taxonomy_refresh_days ?? 7, env: options.env || null }), `syncKeywordTaxonomy:${kid}`);
    invalidateGlobalPulseCache(effectiveWorkspaceId, explicitFolderId).catch((err) => { console.warn(`[serp-crawler] Pulse cache invalidation warning for ws=${effectiveWorkspaceId}:`, redactSecrets(err?.message || String(err))); });

    return {
      success: true, lease_released: Boolean(!skipLeaseRelease && leaseAcquired && leaseReleased),
      ...(crawlStatus === 'partial' ? { incomplete: true } : {}),
      ...(creatorDiscoveryResult ? { creator_discovery: creatorDiscoveryResult } : {}),
      mode: authPassSucceeded && guestPassSucceeded ? 'dual' : (authPassSucceeded ? 'auth_only' : 'guest_only'),
      auth_expired: Boolean(authFetchRes?.authExpired), auth_busy_degraded: Boolean(authBusyDegraded),
      ...(authLeaseReason ? { auth_lease_reason: authLeaseReason } : {}),
      keyword: keywordRow.keyword, crawled_pins: crawledCount,
      guest_pins_count: guestResolution.resolvedGuestPins.length, unresolved_guest_count: guestResolution.unresolvedGuestPins.length,
      promoted_count: promotedPersistedCount, top_pin: topPin, guides_count: mergedGuides.length,
      newborn_staged_count: newbornStagedCount, auto_enrolled_creator_pins_count: autoEnrolledCreatorPinsCount,
      guest_resolution: guestResolution.stats,
      summary: {
        total: crawledCount, auth_count: crawledCount, guest_resolved: guestResolution.resolvedGuestPins.length,
        guest_unresolved: guestResolution.unresolvedGuestPins.length, promoted: promotedPersistedCount,
        climbed: climbedCount, dropped: droppedCount, stable: stableCount, new_entries: newEntryCount, dropped_out: droppedOutList.length
      }
    };
  } finally {
    if (activeKeywordCrawls.get(crawlLockKey) === localCrawlLockToken) activeKeywordCrawls.delete(crawlLockKey);
    if (leaseAcquired && !leaseCommittedInTx && !skipLeaseRelease) leaseReleased = await releaseKeywordCrawlLease(sql, { workspaceId: effectiveWorkspaceId, keywordId: kid, effectiveToken });
    if (resultPayload && leaseAcquired) resultPayload.lease_released = Boolean(!skipLeaseRelease && leaseReleased);
  }
}
