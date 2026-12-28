/**
 * src/modules/newborn/stage0-pivot-planner.mjs
 *
 * Layer-4a Stage-0 Global Pivot Deduplication, DB-First Taxonomy Hydration,
 * and Cookie-Aware Concurrency Sharding (`<= 230 NL`).
 */

import { sanitizeForJsonb } from '../../utils.mjs';
import { encodeHeaderPath } from '../../core/pinterest/header-encoding.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import {
  MAX_IDEA_AUTO_PIVOTS,
  NATURAL_IPSF_PAGE_SIZE,
  normalizeQueryKey,
  toRelativeIdeaSourceUrl,
  selectDistinctPivotQueries
} from './surface-ideas-metadata.mjs';
import { WORKSPACE_OPERATIONAL_DEFAULTS } from '../workspaces/context.mjs';
import { applyCookieAwareShardCap, getWorkspaceCookiePoolSummary } from '../workspaces/cookie-pool.mjs';
import {
  planNewbornFleetShards,
  resolveShardAssignmentForWorker
} from './fleet-work-units.mjs';
import { resolveSurfaceActivity } from './fleet-work-unit-builders.mjs';
import {
  normalizeWorkItemKey,
  seedRunWorkItems,
  rebalancePendingRunWorkItems,
  getRunWorkItemSummary
} from './work-items-repo.mjs';
import { hydrateStage0TaxonomyBatch } from './stage0-taxonomy-hydrator.mjs';

const MAX_TOTAL_PIVOTS_PER_RUN = 300;

/**
 * Stage-0 Planner & Work-Item Persistence:
 * - On resume runs (existing rows in `newborn_run_work_items`), re-balances remaining `'pending'`
 *   items across `0..effectiveShards-1` under cookie-aware concurrency protection.
 * - On fresh runs, hydrates taxonomy DB-first (`hydrateStage0TaxonomyBatch`), subtracts all seeds
 *   globally, deduplicates all auto-pivots globally, and persists `('keyword' | 'pivot')` rows
 *   evenly across `0..effectiveShards-1`.
 */
export async function planAndPersistStage0WorkItems(sql, {
  runId,
  workspaceId,
  runType = 'discovery',
  keywords = [],
  seedBoards = [],
  settingsOverrides = null,
  workspaceSettings = null,
  cookiePoolSummary = null,
  country = 'US',
  requestedShards = null,
  maxShards = 20,
  router = null,
  env = null,
  nowMs = Date.now(),
  signal = null
} = {}) {
  const effectivePoolSummary = cookiePoolSummary
    || (workspaceSettings?.healthy_count === undefined && typeof sql === 'function'
      ? await getWorkspaceCookiePoolSummary(sql, workspaceId, { nowMs })
      : null);
  const existing = await getRunWorkItemSummary(sql, { runId, workspaceId });
  if (existing.total_work_items > 0) {
    if (existing.pending_work_items <= 0) {
      return {
        resumed: true, effectiveShards: 0, strategy: 'resumed_empty',
        pendingWorkItems: 0, totalWorkItems: existing.total_work_items,
        keywordsCount: existing.completed_keywords_count, pivotsCount: 0,
        dbHitCount: 0, liveFetchedCount: 0, skipReason: 'no_pending_work_items'
      };
    }
    const baseResumeShards = requestedShards !== null && requestedShards !== undefined && Number(requestedShards) > 0
      ? Math.max(1, Math.min(maxShards, Math.round(Number(requestedShards))))
      : Math.max(1, Math.min(maxShards, existing.pending_work_items));
    const cappedResumeShards = applyCookieAwareShardCap({
      plannedShards: baseResumeShards, workspaceSettings, cookiePoolSummary: effectivePoolSummary, settingsOverrides
    });
    const rebal = await rebalancePendingRunWorkItems(sql, {
      runId, workspaceId, effectiveShards: cappedResumeShards
    });
    return {
      resumed: true, effectiveShards: rebal.effectiveShards, strategy: 'work_items_resumed',
      pendingWorkItems: rebal.pendingTotal, totalWorkItems: existing.total_work_items,
      keywordsCount: rebal.pendingKeywords, pivotsCount: rebal.pendingPivots,
      reassignedCount: rebal.reassignedCount, dbHitCount: 0, liveFetchedCount: 0, skipReason: ''
    };
  }

  const cleanKeywords = Array.from(new Set(
    (Array.isArray(keywords) ? keywords : [keywords]).map(normalizeWorkItemKey).filter(Boolean)
  ));
  const shardPlan = planNewbornFleetShards({
    runType, keywords: cleanKeywords, seedBoards, settingsOverrides, workspaceSettings, cookiePoolSummary: effectivePoolSummary, requestedShards, maxShards
  });
  const effectiveShards = applyCookieAwareShardCap({
    plannedShards: shardPlan.effectiveShards, workspaceSettings, cookiePoolSummary: effectivePoolSummary, settingsOverrides
  });
  if (effectiveShards <= 0 || shardPlan.strategy === 'empty') {
    return {
      resumed: false, effectiveShards: 0, strategy: shardPlan.strategy,
      pendingWorkItems: 0, totalWorkItems: 0, keywordsCount: cleanKeywords.length,
      pivotsCount: 0, dbHitCount: 0, liveFetchedCount: 0, skipReason: 'no_discovery_surfaces'
    };
  }

  const activity = shardPlan.activity || resolveSurfaceActivity(settingsOverrides, workspaceSettings);
  let hydration = { taxonomyBySlug: new Map(), dbHitCount: 0, liveFetchedCount: 0, persistedCount: 0, missingCount: 0 };
  if (activity.ideasEnabled && cleanKeywords.length > 0) {
    hydration = await hydrateStage0TaxonomyBatch(sql, cleanKeywords, { country, router, env, nowMs, signal });
  }

  const globalSeedSet = new Set(cleanKeywords.map(normalizeQueryKey).filter(Boolean));
  const globalSeenSet = new Set(globalSeedSet);
  const ideaPinTarget = Math.max(
    NATURAL_IPSF_PAGE_SIZE,
    Math.min(1000, Math.round(Number(
      settingsOverrides?.discovery?.surfaces?.ideas_feeds?.target_pins
      ?? WORKSPACE_OPERATIONAL_DEFAULTS.extraction_targets.idea_page.target_pins
    ) || WORKSPACE_OPERATIONAL_DEFAULTS.extraction_targets.idea_page.target_pins))
  );
  const maxPivotsPerSeed = Math.min(MAX_IDEA_AUTO_PIVOTS, Math.max(1, Math.floor(ideaPinTarget / NATURAL_IPSF_PAGE_SIZE)));

  const pivotCandidates = [];
  if (activity.ideasEnabled && activity.searchEnabled && cleanKeywords.length > 0) {
    const rankedSeeds = cleanKeywords.map((kw) => {
      const slug = slugifyInterestTerm(kw).slice(0, 255);
      const entry = slug ? hydration.taxonomyBySlug.get(slug) : null;
      const rawVol = entry?.search_volume;
      const vol = rawVol !== null && rawVol !== undefined && rawVol !== '' && Number.isFinite(Number(rawVol))
        ? Number(rawVol)
        : -1;
      return { kw, slug, entry, vol };
    }).sort((a, b) => (b.vol - a.vol) || a.kw.localeCompare(b.kw));

    for (const { kw, slug, entry, vol } of rankedSeeds) {
      if (!entry || !entry.mapped || !entry.interest_id) continue;
      const selected = selectDistinctPivotQueries(entry, {
        coveredSet: globalSeenSet, seedKeys: globalSeedSet, maxPivots: maxPivotsPerSeed
      });
      if (selected.length === 0) continue;
      const perPivotTarget = Math.max(NATURAL_IPSF_PAGE_SIZE, Math.ceil(ideaPinTarget / selected.length));
      const fallbackUrl = encodeHeaderPath(`/ideas/${entry.url_name || slug}/${entry.interest_id}/`) || '/ideas/';
      for (const piv of selected) {
        const key = normalizeWorkItemKey(piv.normalized);
        if (!key || globalSeenSet.has(key)) continue;
        globalSeenSet.add(key);
        pivotCandidates.push({
          vol,
          record: {
            item_kind: 'pivot',
            item_key: key,
            payload: sanitizeForJsonb({
              query: piv.query, root_seed_query: kw, source_url: toRelativeIdeaSourceUrl(piv.url, fallbackUrl),
              interest_id: entry.interest_id, target_pins: perPivotTarget
            })
          }
        });
      }
    }
  }
  pivotCandidates.sort((a, b) => (b.vol - a.vol) || a.record.item_key.localeCompare(b.record.item_key));
  const pivotRecords = pivotCandidates.slice(0, MAX_TOTAL_PIVOTS_PER_RUN).map((entry) => entry.record);

  let pivotTargetShards = Array.from({ length: effectiveShards }, (_, idx) => idx);
  const ideasShardByKeyword = new Map();
  if (shardPlan.strategy === 'multi_dimensional') {
    const ideaShards = [];
    for (let s = 0; s < effectiveShards; s++) {
      const assign = resolveShardAssignmentForWorker(shardPlan, s, effectiveShards);
      if (Array.isArray(assign?.surfaceQueries?.ideas_feeds) && assign.surfaceQueries.ideas_feeds.length > 0) {
        ideaShards.push(s);
        for (const ikw of assign.surfaceQueries.ideas_feeds) {
          const normIkw = normalizeWorkItemKey(ikw);
          if (normIkw && !ideasShardByKeyword.has(normIkw)) ideasShardByKeyword.set(normIkw, s);
        }
      }
    }
    if (ideaShards.length > 0) pivotTargetShards = ideaShards;
  }

  const workItems = [];
  for (let i = 0; i < cleanKeywords.length; i++) {
    const kw = cleanKeywords[i];
    const slug = slugifyInterestTerm(kw).slice(0, 255);
    const entry = slug ? hydration.taxonomyBySlug.get(slug) : null;
    const kwShardIdx = (!activity.searchEnabled && ideasShardByKeyword.has(kw))
      ? ideasShardByKeyword.get(kw)
      : (i % effectiveShards);
    workItems.push({
      item_kind: 'keyword',
      item_key: kw,
      shard_index: kwShardIdx,
      payload: sanitizeForJsonb({
        query: kw,
        ...(entry?.mapped && entry.interest_id
          ? {
              interest: {
                found: true, id: entry.interest_id, key: entry.name || kw,
                display_name: entry.name || kw, url_name: entry.url_name || slug,
                internal_search_count: Number(entry.search_volume || 0)
              }
            }
          : {})
      })
    });
  }

  const pivotOffset = cleanKeywords.length % pivotTargetShards.length;
  for (let j = 0; j < pivotRecords.length; j++) {
    const shardIdx = pivotTargetShards[(pivotOffset + j) % pivotTargetShards.length];
    workItems.push({ ...pivotRecords[j], shard_index: shardIdx });
  }

  await seedRunWorkItems(sql, { runId, workspaceId, items: workItems });

  return {
    resumed: false, effectiveShards, strategy: shardPlan.strategy,
    pendingWorkItems: workItems.length, totalWorkItems: workItems.length,
    keywordsCount: cleanKeywords.length, pivotsCount: pivotRecords.length,
    dbHitCount: hydration.dbHitCount, liveFetchedCount: hydration.liveFetchedCount,
    skipReason: ''
  };
}
