/**
 * Keyword Page-1 Dual-SERP Crawler & Atomic Transaction Orchestrator (`< 360 LOC`)
 *
 * Orchestrates true Page-1 (`25` Auth + `25` Guest) Dual-SERP harvesting via `./serp-crawler-dual.mjs`,
 * Pidgets + PinHybrid enrichment (`./serp-crawler-enrich.mjs`), atomic transaction persistence
 * (`./serp-crawler-post.mjs`), and `tracked_keywords` taxonomy/volume sync (`./taxonomy-service.mjs`).
 */

import {
  DEFAULT_WORKSPACE_ID,
  getWorkspaceSettingsBundle,
  resolveActivePinterestCookie
} from '../workspaces/context.mjs';
import { runPostSerpCreatorAutoDiscovery } from './serp-crawler-creator-gate.mjs';
import { invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import { safeWaitUntil, redactSecrets } from '../../http/security-and-response.mjs';
import { getAppSettings, resolveEffectiveSerpQuota } from './settings.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';
import { loadSerpBaselines } from './serp-crawler-fetch.mjs';
import { buildPreparedSerpPins, enrichSerpPinsWithPidgetsAndHybrid } from './serp-crawler-enrich.mjs';
import {
  mergeSearchGuides,
  executeDualSerpPasses,
  buildDualSerpMetadataAndStatus
} from './serp-crawler-dual.mjs';
import { persistSerpTransaction } from './serp-crawler-post.mjs';
import { ensureKeywordTaxonomySynced } from './taxonomy-service.mjs';

const activeKeywordCrawls = new Map();

function isUuid(val) {
  return typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}

export async function crawlKeywordSERP(sql, keywordId, optionsOrCookie = {}, maybeOptions = {}) {
  const kid = Number(keywordId);
  if (!kid) throw new Error('Valid keyword ID is required');

  let explicitCookie = undefined;
  let force = false;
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

  if (options.force) force = Boolean(options.force);

  const effectiveWorkspaceId = Number.isInteger(Number(options.workspaceId)) && Number(options.workspaceId) > 0
    ? Number(options.workspaceId)
    : DEFAULT_WORKSPACE_ID;
  const explicitFolderId = Number.isInteger(Number(options.folderId ?? options.folder_id)) && Number(options.folderId ?? options.folder_id) > 0
    ? Number(options.folderId ?? options.folder_id)
    : null;

  const crawlLockKey = `${effectiveWorkspaceId}:${kid}`;
  if (activeKeywordCrawls.has(crawlLockKey) && !force) {
    return { success: false, in_progress: true, message: `Crawl already in progress locally for keyword ID ${kid}` };
  }
  const localCrawlLockToken = Symbol(`kw_crawl_${crawlLockKey}`);
  activeKeywordCrawls.set(crawlLockKey, localCrawlLockToken);

  let leaseAcquired = false;
  let leaseCommittedInTx = false;
  const skipLeaseRelease = Boolean(options?.skip_lease_release);

  const callerLeaseToken = isUuid(options?.lease_token) ? options.lease_token : null;
  const effectiveToken = callerLeaseToken || (
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : (await import('node:crypto')).randomUUID()
  );

  try {
    const [keywordRow] = await sql`
      SELECT
        tk.id, tk.keyword, tk.category,
        tk.interest_id, tk.taxonomy_checked_at,
        COALESCE(
          (SELECT MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n))
           FROM keyword_folder_items kfi
           JOIN keyword_folders kf ON kf.id = kfi.folder_id
           WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${effectiveWorkspaceId}),
          ws.default_serp_top_n,
          25
        )::int AS target_pin_count,
        (SELECT kfi_n.folder_id
         FROM keyword_folder_items kfi_n
         JOIN keyword_folders kf_n ON kf_n.id = kfi_n.folder_id AND kf_n.workspace_id = kfi_n.workspace_id
         WHERE kfi_n.keyword_id = tk.id
           AND kfi_n.workspace_id = ${effectiveWorkspaceId}
           AND kfi_n.is_active = TRUE
           AND kf_n.newborn_crawl_enabled = TRUE
           AND (${explicitFolderId}::int IS NULL OR kfi_n.folder_id = ${explicitFolderId}::int)
         ORDER BY kfi_n.folder_id ASC
         LIMIT 1) AS newborn_enabled_folder_id,
        EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi_any
          WHERE kfi_any.keyword_id = tk.id AND kfi_any.workspace_id = ${effectiveWorkspaceId}
        ) AS has_any_campaign_folder,
        COALESCE(wk.metadata, tk.metadata, '{}'::jsonb) AS metadata,
        wk.top_pin_id, wk.top_pin_title, wk.top_pin_image,
        wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at, wk.first_tracked_at
      FROM tracked_keywords tk
      LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${effectiveWorkspaceId} AND wk.keyword_id = tk.id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ${effectiveWorkspaceId}
      WHERE tk.id = ${kid};
    `;
    if (!keywordRow) throw new Error(`Keyword ID ${kid} not found.`);

    const leaseQuery = callerLeaseToken
      ? sql`
          INSERT INTO workspace_keywords (workspace_id, keyword_id, crawl_lease_token, crawl_lease_until, updated_at)
          VALUES (${effectiveWorkspaceId}, ${kid}, ${effectiveToken}::uuid, NOW() + INTERVAL '15 minutes', NOW())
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
          VALUES (${effectiveWorkspaceId}, ${kid}, ${effectiveToken}::uuid, NOW() + INTERVAL '90 seconds', NOW())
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
    if (leaseResult.length === 0) {
      return { success: false, in_progress: true, message: `Crawl actively locked by another node for keyword ID ${kid}` };
    }
    leaseAcquired = true;

    const query = encodeURIComponent(keywordRow.keyword);
    const hasExplicitCookie = explicitCookie !== undefined && explicitCookie !== null;
    const preloadedWsSettings = options.wsSettings || null;
    const preloadedResolvedCookie = options.resolvedCookie || null;
    const bundle = (!preloadedWsSettings && sql && typeof sql === 'function')
      ? await getWorkspaceSettingsBundle(sql, effectiveWorkspaceId, {
          includeCookieEnc: !preloadedResolvedCookie,
          env: options.env || null
        })
      : null;
    const effectiveWsSettings = preloadedWsSettings || bundle?.wsSettings || null;
    const effectiveResolvedCookie = preloadedResolvedCookie
      || bundle?.resolvedCookie
      || ((!hasExplicitCookie && sql && typeof sql === 'function')
        ? await resolveActivePinterestCookie(sql, { workspaceId: effectiveWorkspaceId, env: options.env || null })
        : null);
    const appSettings = await getAppSettings(sql, {
      workspaceId: effectiveWorkspaceId,
      env: options.env || null,
      wsSettings: effectiveWsSettings,
      resolvedCookie: effectiveResolvedCookie
    });

    const enableSerpHarvest = options.enable_serp_harvest ?? appSettings.enable_serp_harvest ?? true;
    if (!enableSerpHarvest && !force) {
      return { success: true, skipped: true, reason: 'SERP_HARVEST_DISABLED', keyword: keywordRow.keyword, crawled_pins: 0, pins_collected: 0 };
    }

    const targetCount = resolveEffectiveSerpQuota({
      explicitMaxPins: options.max_serp_pins ?? options.max_pins,
      keywordTargetPins: keywordRow.target_pin_count,
      folderMaxPins: options.folder_serp_top_n ?? null,
      appSettings
    });
    const requiredPages = targetCount <= 25 ? 1 : Math.min(40, Math.ceil(targetCount / 25));
    const explicitPages = Number(options.crawl_pages || options.max_pages || 0);
    const maxPages = targetCount <= 25
      ? 1
      : Math.min(40, Math.max(requiredPages, Number.isFinite(explicitPages) && explicitPages > 0 ? Math.floor(explicitPages) : requiredPages));
    const excludePromoted = options.exclude_promoted ?? appSettings.exclude_promoted ?? true;
    const excludeBoardsAndSuggestions = options.exclude_boards_and_suggestions ?? appSettings.exclude_boards_and_suggestions ?? true;
    const excludeIgnoredPins = options.exclude_ignored_pins ?? appSettings.exclude_ignored_pins ?? true;

    let rawCookie = '';
    if (hasExplicitCookie) {
      rawCookie = String(explicitCookie).trim();
    } else if (effectiveResolvedCookie) {
      rawCookie = effectiveResolvedCookie.rawCookie || '';
    } else {
      const resolvedCookie = await resolveActivePinterestCookie(sql, { workspaceId: effectiveWorkspaceId, env: options.env || null });
      rawCookie = resolvedCookie?.rawCookie || '';
    }

    const ignoredPinRows = await sql`
      SELECT pin_id FROM keyword_ignored_pins WHERE workspace_id = ${effectiveWorkspaceId} AND keyword_id = ${kid};
    `;
    const ignoredPinSet = new Set((ignoredPinRows || []).map((r) => String(r.pin_id)));

    const renewLeaseHeartbeat = async () => {
      const extSeconds = callerLeaseToken ? 900 : 90;
      try {
        await sql`
          UPDATE workspace_keywords
          SET crawl_lease_until = NOW() + (${extSeconds} * INTERVAL '1 second'), updated_at = NOW()
          WHERE workspace_id = ${effectiveWorkspaceId} AND keyword_id = ${kid} AND crawl_lease_token = ${effectiveToken}::uuid;
        `;
      } catch (err) {
        if (isPgProgrammingError(err)) throw err;
        console.warn(`[serp-crawler] Lease heartbeat renewal failed for ws=${effectiveWorkspaceId} kw=${kid}:`, redactSecrets(err?.message || String(err)));
      }
    };

    const runGuestPass = options.skip_guest_pass !== true;
    const {
      authFetchRes, authPassAttempted, authPassSucceeded, authBusyDegraded, authLeaseReason,
      guestFetchRes, guestPassSucceeded, guestE1Count, guestResolution
    } = await executeDualSerpPasses(sql, {
      workspaceId: effectiveWorkspaceId,
      keywordId: kid,
      keywordText: keywordRow.keyword,
      query,
      rawCookie,
      targetCount,
      maxPages,
      excludePromoted,
      excludeBoardsAndSuggestions,
      excludeIgnoredPins,
      ignoredPinSet,
      skipTopEnrich: Boolean(options.skip_top_enrich),
      skipGuestPass: !runGuestPass,
      sharedGuestFetchResult: options.sharedGuestFetchResult || null,
      onHeartbeat: renewLeaseHeartbeat,
      authLeaseMode: options.authLeaseMode === 'interactive' ? 'interactive' : 'fleet',
      ...(options.authLeaseMaxWaitMs !== undefined ? { authLeaseMaxWaitMs: options.authLeaseMaxWaitMs } : {})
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

      return {
        success: false, incomplete: true, soft_blocked: true, reason: softBlockReason,
        keyword: keywordRow.keyword, crawled_pins: 0, guest_pins_count: 0, unresolved_guest_count: 0,
        e1_token_count: (authFetchRes?.e1TokenCount || 0) + guestE1Count, promoted_count: totalPromotedObserved
      };
    }

    await enrichSerpPinsWithPidgetsAndHybrid({
      preparedPins: [...preparedPins, ...guestIngestPins],
      baselineMap,
      baselineSnapshotDate,
      masterCacheMap,
      skipTopEnrich: Boolean(options.skip_top_enrich),
      emptyAnnotationRetryEnabled: effectiveWsSettings?.empty_annotation_retry_enabled ?? true,
      emptyAnnotationRetryDays: effectiveWsSettings?.empty_annotation_retry_days ?? 7
    });

    const priorActiveCount = immediateSnapshots.length;
    const effectiveTarget = targetCount || Number(keywordRow.target_pin_count) || Number(appSettings?.default_serp_top_n || 25);
    const expectedCount = priorActiveCount > 0 ? Math.min(effectiveTarget, priorActiveCount) : effectiveTarget;
    const minRequiredForEviction = Math.min(Math.max(5, Math.floor(expectedCount * 0.70)), Math.max(5, expectedCount));
    const isSuspectedIncompleteCrawl = authPassSucceeded
      ? (preparedPins.length < minRequiredForEviction || Boolean(authFetchRes?.paginationAbortedByHttp))
      : false;

    const expectedGuestCount = guestImmediateSnapshots.length > 0 ? Math.min(effectiveTarget, guestImmediateSnapshots.length) : effectiveTarget;
    const guestMinRequiredForEviction = Math.min(Math.max(5, Math.floor(expectedGuestCount * 0.70)), Math.max(5, expectedGuestCount));
    const guestIncomplete = guestPassSucceeded
      ? (totalGuestObserved < guestMinRequiredForEviction || Boolean(guestFetchRes?.paginationAbortedByHttp))
      : true;

    const droppedOutList = [];
    if (authPassSucceeded && !isSuspectedIncompleteCrawl) {
      for (const s of immediateSnapshots) {
        const pid = String(s.pin_id);
        if (!seenPinIds.has(pid) && !ignoredPinSet.has(pid)) droppedOutList.push({ pin_id: pid, rank_position: Number(s.rank_position || 1) });
      }
    }

    preparedPins.sort((a, b) => a.pin_id.localeCompare(b.pin_id));
    const mergedGuides = mergeSearchGuides(authFetchRes?.preparedGuides || [], guestFetchRes?.preparedGuides || []);
    const { updatedMetadata, lastCrawledAtVal, lastAuthCrawledAtVal, lastGuestCrawledAtVal, crawlStatus } = buildDualSerpMetadataAndStatus({
      keywordRow, authPassAttempted, authPassSucceeded, guestPassSucceeded, runGuestPass, authFetchRes,
      crawledCount, guestResolution, totalGuestObserved, totalPromotedObserved,
      isSuspectedIncompleteCrawl, guestIncomplete, climbedCount, droppedCount, stableCount, newEntryCount, droppedOutList
    });

    const hubSerpPayload = preparedPins.map((p) => ({
      pin_id: p.pin_id, rank_position: p.rank_position, prev_rank_position: p._prev_rank ?? p.metadata?.prev_rank ?? p.rank_position, crawled_at: p.crawled_at || null
    }));

    const hasCampaignFolders = Boolean(keywordRow.has_any_campaign_folder);
    const newbornFolderId = keywordRow.newborn_enabled_folder_id != null ? Number(keywordRow.newborn_enabled_folder_id) : explicitFolderId;
    const newbornCaptureEnabled = options.enable_newborn_capture !== undefined
      ? Boolean(options.enable_newborn_capture)
      : (hasCampaignFolders ? keywordRow.newborn_enabled_folder_id != null : true);

    const { newbornStagedCount, autoEnrolledCreatorPinsCount, promotedPersistedCount } = await persistSerpTransaction(sql, {
      kid, effectiveWorkspaceId, folderId: explicitFolderId, keywordRow, preparedPins, droppedOutList,
      preparedGuides: mergedGuides, capsuleMode: options.capsule_mode || 'smart_compound', hubSerpPayload,
      immediateMap, globalSavesMap, isSuspectedIncompleteCrawl, minRequiredForEviction, expectedCount, priorActiveCount,
      authPassRan: authPassSucceeded, guestPassRan: guestPassSucceeded, guestIncomplete, guestMinRequiredForEviction,
      resolvedGuestPins: guestResolution.resolvedGuestPins, unresolvedGuestPins: guestResolution.unresolvedGuestPins,
      guestIngestPins, authPromoted: authFetchRes?.promotedPins || [], guestPromoted: guestFetchRes?.promotedPins || [],
      signatureToPinId: guestResolution.signatureToPinId, newbornCaptureEnabled, newbornFolderId, topPin,
      lastCrawledAtVal, lastAuthCrawledAtVal, lastGuestCrawledAtVal, crawlStatus, skipLeaseRelease, effectiveToken,
      updatedMetadata, skipTopEnrich: Boolean(options.skip_top_enrich), appSettings
    });
    leaseCommittedInTx = true;

    const runCreatorDiscovery = () => runPostSerpCreatorAutoDiscovery(sql, {
      keywordId: kid,
      workspaceId: effectiveWorkspaceId,
      env: options.env || null,
      ...(typeof options.fetchUserResourceFn === 'function' ? { fetchUserResourceFn: options.fetchUserResourceFn } : {}),
      probeNewCreators: options.probeNewCreators !== false,
      ...(options.creatorGateMaxProbes != null ? { maxProbes: options.creatorGateMaxProbes } : {}),
      ...(options.creatorGateTimeoutMs != null ? { timeoutMs: options.creatorGateTimeoutMs } : {})
    });
    let creatorDiscoveryResult = null;
    if (options.awaitCreatorDiscovery === true || options.await_creator_discovery === true) {
      try {
        creatorDiscoveryResult = await runCreatorDiscovery();
      } catch (err) {
        if (isPgProgrammingError(err)) throw err;
        console.warn(`[serp-crawler] Creator gate discovery warning for ws=${effectiveWorkspaceId} kw=${kid}:`, redactSecrets(err?.message || String(err)));
      }
    } else {
      safeWaitUntil(options?.ctx || null, runCreatorDiscovery, `autoDiscoverFolderCreators:${effectiveWorkspaceId}:${kid}`);
    }
    safeWaitUntil(options?.ctx || null, () => ensureKeywordTaxonomySynced(sql, { keywordId: kid, keyword: keywordRow.keyword, interestId: keywordRow.interest_id, taxonomyCheckedAt: keywordRow.taxonomy_checked_at, refreshDays: effectiveWsSettings?.default_taxonomy_refresh_days ?? 7, env: options.env || null }), `syncKeywordTaxonomy:${kid}`);
    invalidateGlobalPulseCache(effectiveWorkspaceId, explicitFolderId).catch((err) => {
      console.warn(`[serp-crawler] Pulse cache invalidation warning for ws=${effectiveWorkspaceId}:`, redactSecrets(err?.message || String(err)));
    });

    return {
      success: true,
      ...(crawlStatus === 'partial' ? { incomplete: true } : {}),
      ...(creatorDiscoveryResult ? { creator_discovery: creatorDiscoveryResult } : {}),
      mode: authPassSucceeded && guestPassSucceeded ? 'dual' : (authPassSucceeded ? 'auth_only' : 'guest_only'),
      auth_expired: Boolean(authFetchRes?.authExpired),
      auth_busy_degraded: Boolean(authBusyDegraded),
      ...(authLeaseReason ? { auth_lease_reason: authLeaseReason } : {}),
      keyword: keywordRow.keyword,
      crawled_pins: crawledCount,
      guest_pins_count: guestResolution.resolvedGuestPins.length,
      unresolved_guest_count: guestResolution.unresolvedGuestPins.length,
      promoted_count: promotedPersistedCount,
      top_pin: topPin,
      guides_count: mergedGuides.length,
      newborn_staged_count: newbornStagedCount,
      auto_enrolled_creator_pins_count: autoEnrolledCreatorPinsCount,
      guest_resolution: guestResolution.stats,
      summary: {
        total: crawledCount, auth_count: crawledCount, guest_resolved: guestResolution.resolvedGuestPins.length,
        guest_unresolved: guestResolution.unresolvedGuestPins.length, promoted: promotedPersistedCount,
        climbed: climbedCount, dropped: droppedCount, stable: stableCount, new_entries: newEntryCount, dropped_out: droppedOutList.length
      }
    };
  } finally {
    if (activeKeywordCrawls.get(crawlLockKey) === localCrawlLockToken) activeKeywordCrawls.delete(crawlLockKey);
    if (leaseAcquired && !leaseCommittedInTx && !skipLeaseRelease) {
      await sql`
        UPDATE workspace_keywords
        SET crawl_lease_token = NULL, crawl_lease_until = NULL, updated_at = NOW()
        WHERE workspace_id = ${effectiveWorkspaceId} AND keyword_id = ${kid} AND crawl_lease_token = ${effectiveToken}::uuid;
      `.catch((err) => {
        console.warn(`[serp-crawler] Crawl lease release failed for ws=${effectiveWorkspaceId} kw=${kid}:`, redactSecrets(err?.message || String(err)));
      });
    }
  }
}
