/**
 * Keyword SERP Crawler & Atomic Transaction Persistence Engine (`< 500 LOC`)
 *
 * Orchestrates `BaseSearchResource/get` pagination (`serp-crawler-fetch.mjs`),
 * Pidgets + PinHybrid enrichment (`serp-crawler-enrich.mjs`), atomic transaction persistence +
 * post-SERP Newborn Dual Capture + `keyword_expansions` (`serp_capsule`) + Creator auto-enrollment +
 * Smart Related Pins auto-trigger (`serp-crawler-post.mjs`).
 */

import { DEFAULT_WORKSPACE_ID, resolveActivePinterestCookie } from '../workspaces/context.mjs';
import { autoDiscoverFolderCreatorsForKeyword } from './folders-crud.mjs';
import { invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import { safeWaitUntil } from '../../http/security-and-response.mjs';
import { safeNormalizeMetadata, winsorize } from './analytics.mjs';
import { getAppSettings, resolveEffectiveSerpQuota } from './settings.mjs';
import { fetchSerpSearchPages, loadSerpBaselines } from './serp-crawler-fetch.mjs';
import { buildPreparedSerpPins, enrichSerpPinsWithPidgetsAndHybrid } from './serp-crawler-enrich.mjs';
import { persistSerpTransaction, triggerSerpRelatedPinsAutoSeed } from './serp-crawler-post.mjs';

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
        COALESCE(
          (SELECT MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n))
           FROM keyword_folder_items kfi
           JOIN keyword_folders kf ON kf.id = kfi.folder_id
           WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${effectiveWorkspaceId}),
          ws.default_serp_top_n,
          25
        )::int AS target_pin_count,
        COALESCE(wk.metadata, tk.metadata, '{}'::jsonb) AS metadata,
        wk.top_pin_id, wk.top_pin_title, wk.top_pin_image, wk.last_crawled_at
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

    const appSettings = await getAppSettings(sql, { workspaceId: effectiveWorkspaceId, env: options.env || null });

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
    const configuredPages = Math.max(1, Math.min(40, Number(
      options.crawl_pages || options.max_pages || Math.ceil(targetCount / 25) || 2
    )));
    const maxPages = Math.min(40, Math.max(configuredPages, Math.ceil(targetCount / 12)));
    const excludePromoted = options.exclude_promoted ?? appSettings.exclude_promoted ?? true;
    const excludeBoardsAndSuggestions = options.exclude_boards_and_suggestions ?? appSettings.exclude_boards_and_suggestions ?? true;
    const excludeIgnoredPins = options.exclude_ignored_pins ?? appSettings.exclude_ignored_pins ?? true;

    let rawCookie = '';
    if (explicitCookie !== undefined && explicitCookie !== null) {
      rawCookie = String(explicitCookie).trim();
    } else {
      const resolvedCookie = await resolveActivePinterestCookie(sql, {
        workspaceId: effectiveWorkspaceId,
        env: options.env || null
      });
      rawCookie = resolvedCookie?.rawCookie || '';
    }

    const ignoredPinRows = await sql`
      SELECT pin_id
      FROM keyword_ignored_pins
      WHERE workspace_id = ${effectiveWorkspaceId}
        AND keyword_id = ${kid};
    `;
    const ignoredPinSet = new Set(ignoredPinRows.map((r) => String(r.pin_id)));

    const renewLeaseHeartbeat = async () => {
      const extSeconds = callerLeaseToken ? 900 : 90;
      try {
        await sql`
          UPDATE workspace_keywords
          SET crawl_lease_until = NOW() + (${extSeconds} * INTERVAL '1 second'),
              updated_at = NOW()
          WHERE workspace_id = ${effectiveWorkspaceId}
            AND keyword_id = ${kid}
            AND crawl_lease_token = ${effectiveToken}::uuid;
        `;
      } catch (hbErr) {
        console.warn(`[crawlKeywordSERP] Lease heartbeat warning for keyword ${kid}:`, hbErr?.message);
      }
    };

    const { rawResults, preparedGuides, seenPagingIds, paginationAbortedByHttp } = await fetchSerpSearchPages({
      query, rawCookie, targetCount, maxPages, excludePromoted, excludeBoardsAndSuggestions,
      excludeIgnoredPins, ignoredPinSet, skipTopEnrich: Boolean(options.skip_top_enrich),
      onHeartbeat: renewLeaseHeartbeat
    });

    const todayIsoDate = new Date().toISOString().slice(0, 10);
    const {
      immediateSnapshots, immediateMap, baselineMap, baselineSnapshotDate,
      existingDisplacedMap, globalSavesMap, globalRepinsMap, masterCacheMap
    } = await loadSerpBaselines(sql, { kid, workspaceId: effectiveWorkspaceId, seenPagingIds, todayIsoDate });

    const { preparedPins, seenPinIds, topPin, crawledCount, climbedCount, droppedCount, stableCount, newEntryCount } = buildPreparedSerpPins({
      rawResults, keywordText: keywordRow.keyword, targetCount, excludeBoardsAndSuggestions, excludePromoted,
      excludeIgnoredPins, ignoredPinSet, existingDisplacedMap, immediateMap, baselineMap, baselineSnapshotDate,
      globalSavesMap, globalRepinsMap
    });

    await enrichSerpPinsWithPidgetsAndHybrid({
      preparedPins, baselineMap, baselineSnapshotDate, masterCacheMap, skipTopEnrich: Boolean(options.skip_top_enrich)
    });

    const priorActiveCount = immediateSnapshots.length;
    const effectiveTarget = targetCount || Number(keywordRow.target_pin_count) || Number(appSettings?.default_serp_top_n || 25);
    const expectedCount = priorActiveCount > 0 ? Math.min(effectiveTarget, priorActiveCount) : effectiveTarget;
    const minRequiredForEviction = Math.min(Math.max(5, Math.floor(expectedCount * 0.70)), Math.max(5, expectedCount));
    const isSuspectedIncompleteCrawl = preparedPins.length < minRequiredForEviction || paginationAbortedByHttp;
    const droppedOutList = [];

    if (!isSuspectedIncompleteCrawl) {
      for (const s of immediateSnapshots) {
        const pid = String(s.pin_id);
        if (!seenPinIds.has(pid) && !ignoredPinSet.has(pid)) {
          droppedOutList.push({ pin_id: pid, rank_position: Number(s.rank_position || 1) });
        }
      }
    }

    preparedPins.sort((a, b) => a.pin_id.localeCompare(b.pin_id));

    const parseOptNum = (v) => (v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
    if (crawledCount === 0) {
      return {
        success: false, incomplete: true,
        reason: priorActiveCount > 0 ? 'suspected_soft_block' : 'zero_organic_results',
        keyword: keywordRow.keyword, crawled_pins: 0,
        avg_velocity: null
      };
    }

    const validVelocities = preparedPins
      .map((p) => parseOptNum(p?.daily_save_velocity))
      .filter((v) => v !== null && v >= 0);
    const robustVelocities = winsorize(validVelocities, 0.95);
    const avgVelocity = robustVelocities.length > 0 ? Number((robustVelocities.reduce((a, b) => a + b, 0) / robustVelocities.length).toFixed(2)) : null;

    const baseMetadata = safeNormalizeMetadata(keywordRow.metadata);
    const prevHistory = Array.isArray(baseMetadata.velocity_history) ? [...baseMetadata.velocity_history] : [];
    const filteredHistory = prevHistory.filter((h) => h && h.date !== todayIsoDate);
    if (!isSuspectedIncompleteCrawl) {
      filteredHistory.push({ date: todayIsoDate, velocity: avgVelocity });
      if (filteredHistory.length > 14) filteredHistory.shift();
    }

    const updatedMetadata = {
      ...baseMetadata,
      velocity_history: filteredHistory,
      last_crawled_pins_count: isSuspectedIncompleteCrawl ? (baseMetadata.last_crawled_pins_count || crawledCount) : crawledCount,
      last_crawl_summary: {
        total: crawledCount,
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

    const hubSerpPayload = preparedPins.map((p) => ({
      pin_id: p.pin_id,
      rank_position: p.rank_position,
      prev_rank_position: p.metadata?.prev_rank ?? p.rank_position,
      crawled_at: p.crawled_at || null
    }));

    const lastCrawledAtVal = isSuspectedIncompleteCrawl
      ? (keywordRow.last_crawled_at ? new Date(keywordRow.last_crawled_at).toISOString() : null)
      : new Date().toISOString();

    const { newbornStagedCount, autoEnrolledCreatorPinsCount } = await persistSerpTransaction(sql, {
      kid, effectiveWorkspaceId, folderId: explicitFolderId, keywordRow, preparedPins, droppedOutList,
      preparedGuides, capsuleMode: options.capsule_mode || 'smart_compound', hubSerpPayload, immediateMap,
      globalSavesMap, isSuspectedIncompleteCrawl, minRequiredForEviction, expectedCount, priorActiveCount,
      topPin, lastCrawledAtVal, skipLeaseRelease, effectiveToken, updatedMetadata,
      skipTopEnrich: Boolean(options.skip_top_enrich), appSettings
    });
    leaseCommittedInTx = true;

    const relatedSeedRes = !isSuspectedIncompleteCrawl
      ? await triggerSerpRelatedPinsAutoSeed(sql, {
          workspaceId: effectiveWorkspaceId,
          folderId: explicitFolderId,
          pins: preparedPins,
          workspaceRules: appSettings.pin_graph_rules || {},
          folderRules: options.folder_pin_graph_rules || {},
          overrideRules: options.pin_graph_rules || {},
          enableRelatedPins: Boolean(options.enable_related_pins)
        })
      : { triggered: false, seeded_count: 0, reused_seeds_count: 0, related_pins_status: null };

    safeWaitUntil(
      options?.ctx || null,
      () => autoDiscoverFolderCreatorsForKeyword(sql, kid, { workspaceId: effectiveWorkspaceId }),
      `autoDiscoverFolderCreators:${effectiveWorkspaceId}:${kid}`
    );
    invalidateGlobalPulseCache(effectiveWorkspaceId, explicitFolderId).catch(() => {});

    return {
      success: true,
      ...(isSuspectedIncompleteCrawl ? { incomplete: true } : {}),
      keyword: keywordRow.keyword,
      crawled_pins: crawledCount,
      top_pin: topPin,
      avg_velocity: avgVelocity,
      guides_count: preparedGuides.length,
      newborn_staged_count: newbornStagedCount,
      auto_enrolled_creator_pins_count: autoEnrolledCreatorPinsCount,
      related_pins_seeded_count: relatedSeedRes.seeded_count || 0,
      related_pins_reused_count: relatedSeedRes.reused_seeds_count || 0,
      related_pins_status: relatedSeedRes.related_pins_status,
      summary: { total: crawledCount, climbed: climbedCount, dropped: droppedCount, stable: stableCount, new_entries: newEntryCount, dropped_out: droppedOutList.length }
    };
  } finally {
    if (activeKeywordCrawls.get(crawlLockKey) === localCrawlLockToken) activeKeywordCrawls.delete(crawlLockKey);
    if (leaseAcquired && !leaseCommittedInTx && !skipLeaseRelease) {
      await sql`
        UPDATE workspace_keywords
        SET crawl_lease_token = NULL, crawl_lease_until = NULL, updated_at = NOW()
        WHERE workspace_id = ${effectiveWorkspaceId}
          AND keyword_id = ${kid}
          AND crawl_lease_token = ${effectiveToken}::uuid;
      `.catch((releaseErr) => {
        console.warn(`[crawlKeywordSERP] Lease cleanup warning for keyword ${kid}:`, releaseErr?.message || releaseErr);
      });
    }
  }
}
