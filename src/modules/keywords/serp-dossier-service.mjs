/**
 * Keyword Dual-SERP Read, Promoted Ads & Taxonomy Comparison Service (`<= 310 NL`)
 * Re-exports `listKeywordPromotedPins` (`./serp-promoted-store.mjs`).
 */

import { promotedCreativeKeySql } from '../workspaces/campaign-scope-sql.mjs';
import { interestSlugPgExprSql } from '../../domain/interest-slug.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { getSqlInstanceTag } from '../../lib/sql-guards.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { listKeywordNewbornPins } from '../newborn/keyword-newborn-service.mjs';
import { derivePinTitle } from './folders-crossover-helpers.mjs';
import { calculateKeywordIntelligenceSummary } from './analytics.mjs';
import { assertKeywordInWorkspace, getKeywordDisplacedPins, slimSerpPinMetadata } from './displaced-and-tombstones.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';
import {
  sanitizeKeywordSummaryRow,
  listKeywords,
  sanitizeSerpReadRow,
  stampPinDomainDossierFlags,
  enrichKeywordExpansionsLean,
  computeSerpCoreAnchors
} from './serp-dossier-list.mjs';
import {
  serpDossierCache,
  queryWorkspaceAnchoredActiveSerpPins,
  getKeywordGuides,
  getKeywordUnresolvedGuestPins,
  queryKeywordExpansions
} from './serp-dossier-queries.mjs';
import { listKeywordPromotedPins } from './serp-promoted-store.mjs';
import { hydrateTermsFromGlobalKnowledge } from './taxonomy-knowledge-ssot.mjs';
import { buildCanonicalTaxonomyChain } from './taxonomy-service.mjs';
import { loadKeywordPopularPinsHistory } from './trends-popular-pins.mjs';

export { listKeywords, listKeywordPromotedPins };

export async function getKeywordSERPComparison(sql, keywordId, knownKeyword = null, options = {}) {
  const kid = Number(keywordId);
  if (!kid) throw new Error('Valid keyword ID is required');

  let actualKeyword = knownKeyword;
  let opts = options;
  if (knownKeyword && typeof knownKeyword === 'object' && ('env' in knownKeyword || 'forceRefresh' in knownKeyword || 'workspaceId' in knownKeyword)) {
    opts = knownKeyword;
    actualKeyword = null;
  }
  const { env = null, workspaceId = null, country = null, forceRefresh = false } = opts || {};
  const validWid = (workspaceId !== null && workspaceId !== undefined && workspaceId !== '' && Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0)
    ? Number(workspaceId)
    : null;
  const wid = validWid ?? 1;
  const countryKey = country ? String(country).trim().toUpperCase() : 'auto';
  const cacheKey = validWid !== null
    ? `ws:${validWid}:kw:${kid}:serp:${getSqlInstanceTag(sql)}:${countryKey}`
    : null;
  if (cacheKey && !forceRefresh) {
    const cached = serpDossierCache.get(cacheKey);
    if (cached) return cached;
  }
  const epochSnapshot = cacheKey ? serpDossierCache.captureEpochSnapshot(cacheKey, { workspaceId: validWid }) : null;
  if (workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }

  const requestedCountry = /^[A-Z]{2}$/.test(String(country || '').trim().toUpperCase())
    ? String(country).trim().toUpperCase()
    : 'US';
  const tkSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const pitMappedIdSql = sql`CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' THEN pit.interest_id ELSE NULL END`;
  const pitMappedVolSql = sql`CASE WHEN pit.mapped = TRUE AND pit.search_volume IS NOT NULL AND (pit.search_volume > 0 OR pit.has_explicit_volume = TRUE) THEN pit.search_volume ELSE NULL END`;
  const keywordRows = actualKeyword ? [actualKeyword] : await sql`
    SELECT tk.id, tk.keyword, tk.category,
           COALESCE(${pitMappedIdSql}, tk.interest_id) AS interest_id,
           COALESCE(${pitMappedVolSql}, tk.search_volume) AS search_volume,
           CASE
             WHEN jsonb_typeof(tk.seo_breadcrumbs) = 'array' AND jsonb_array_length(tk.seo_breadcrumbs) > 0 THEN tk.seo_breadcrumbs
             WHEN pit.mapped = TRUE AND jsonb_typeof(pit.breadcrumbs) = 'array' AND jsonb_array_length(pit.breadcrumbs) > 0 THEN pit.breadcrumbs
             ELSE COALESCE(tk.seo_breadcrumbs, '[]'::jsonb)
           END AS seo_breadcrumbs,
           GREATEST(tk.taxonomy_checked_at, pit.updated_at) AS taxonomy_checked_at,
           pit.mapped AS pit_mapped,
           COALESCE(cfg.is_active, wk.is_active, TRUE) AS is_active,
           wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at, wk.last_crawl_status,
           COALESCE(wk.updated_at, tk.updated_at) AS updated_at,
           COALESCE(cfg.top_n, ws.default_serp_top_n, 25)::int AS target_pin_count,
           COALESCE(wk.metadata, tk.metadata, '{}'::jsonb) AS metadata
    FROM tracked_keywords tk
    LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ${wid}
    LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${requestedCountry} AND pit.slug = ${tkSlugSql}
    LEFT JOIN LATERAL (
      SELECT MAX(COALESCE(kfi_q.serp_top_n, kf_q.serp_top_n)) AS top_n, BOOL_OR(kfi_q.is_active) AS is_active
      FROM keyword_folder_items kfi_q
      JOIN keyword_folders kf_q ON kf_q.id = kfi_q.folder_id
      WHERE kfi_q.keyword_id = tk.id AND kf_q.workspace_id = ${wid}
    ) cfg ON TRUE
    WHERE tk.id = ${kid};
  `;
  const rawKeyword = keywordRows?.[0];
  if (!rawKeyword) throw new Error(`Keyword ID ${kid} not found`);

  const rawMeta = (rawKeyword.metadata && typeof rawKeyword.metadata === 'object' && !Array.isArray(rawKeyword.metadata)) ? rawKeyword.metadata : {};
  const rawCountryCandidate = country ?? rawMeta?.[`intake_ws_${wid}`]?.country ?? rawMeta?.country ?? 'US';
  const effectiveCountry = /^[A-Z]{2}$/.test(String(rawCountryCandidate || '').trim().toUpperCase())
    ? String(rawCountryCandidate).trim().toUpperCase()
    : 'US';
  const resolvedKeywordTerm = toSafePrimitiveString(rawKeyword.keyword || '').trim();
  const hasRawBreadcrumbs = Array.isArray(rawKeyword.seo_breadcrumbs) && rawKeyword.seo_breadcrumbs.length > 0;
  const knownUnmappedInJoin = rawKeyword.pit_mapped === false && effectiveCountry === requestedCountry;
  const needsTaxHydration = Boolean(
    resolvedKeywordTerm && !knownUnmappedInJoin
    && (!rawKeyword.interest_id || rawKeyword.search_volume == null || !hasRawBreadcrumbs || effectiveCountry !== requestedCountry)
  );
  const hydrateSeedKnowledge = async () => {
    const primary = await hydrateTermsFromGlobalKnowledge(sql, [resolvedKeywordTerm], { country: effectiveCountry });
    const hit = primary.get(resolvedKeywordTerm.toLowerCase());
    if (effectiveCountry !== 'US' && (!hit || (!hit.interest_id && hit.search_volume == null))) {
      const usFallback = await hydrateTermsFromGlobalKnowledge(sql, [resolvedKeywordTerm], { country: 'US' });
      const usHit = usFallback.get(resolvedKeywordTerm.toLowerCase());
      if (usHit) primary.set(resolvedKeywordTerm.toLowerCase(), hit ? { ...usHit, ...hit, interest_id: hit.interest_id || usHit.interest_id, search_volume: hit.search_volume ?? usHit.search_volume, seo_breadcrumbs: hit.seo_breadcrumbs?.length > 0 ? hit.seo_breadcrumbs : usHit.seo_breadcrumbs } : usHit);
    }
    return primary;
  };

  const [
    activeCatalogPins, displacedResultRaw, guides, displacedCountRow,
    unresolvedGuestPins, promotedResult, promotedCountRow, newbornResult, rawExpansions,
    popularPinsHistory, globalTaxMap
  ] = await Promise.all([
    queryWorkspaceAnchoredActiveSerpPins(sql, { wid, kid }),
    getKeywordDisplacedPins(sql, kid, { limit: 500, filter: 'resolved', env, workspaceId, skipOwnershipCheck: true }),
    getKeywordGuides(sql, kid, { workspaceId }),
    sql`
      SELECT COUNT(*)::int AS total
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND ksp.keyword_id = ${kid}
        AND ksp.is_displaced = TRUE
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id);
    `,
    getKeywordUnresolvedGuestPins(sql, { wid, kid }),
    listKeywordPromotedPins(sql, kid, { workspaceId: wid, activeOnly: true, limit: 25, skipOwnershipCheck: true }),
    sql`
      SELECT COUNT(DISTINCT ${promotedCreativeKeySql(sql, 'kspp')})::int AS total,
             COUNT(DISTINCT ${promotedCreativeKeySql(sql, 'kspp')}) FILTER (WHERE kspp.is_active_latest = TRUE)::int AS active_total
      FROM keyword_serp_promoted_pins kspp
      WHERE kspp.workspace_id = ${wid} AND kspp.keyword_id = ${kid};
    `.catch((err) => { if (isPgProgrammingError(err)) throw err; return []; }),
    listKeywordNewbornPins(sql, { workspaceId: wid, keywordId: kid, window: 'all', stage: 'all', sort: 'saves', limit: 500, offset: 0 })
      .catch((err) => { if (isPgProgrammingError(err)) throw err; return null; }),
    queryKeywordExpansions(sql, { wid, kid })
      .catch((err) => { if (isPgProgrammingError(err)) throw err; return []; }),
    loadKeywordPopularPinsHistory(sql, { keywordId: kid, workspaceId: wid, country: effectiveCountry, term: resolvedKeywordTerm })
      .catch((err) => { if (isPgProgrammingError(err)) throw err; return []; }),
    needsTaxHydration
      ? hydrateSeedKnowledge().catch((err) => { if (isPgProgrammingError(err)) throw err; return new Map(); })
      : Promise.resolve(new Map())
  ]);

  const hydratedSeed = globalTaxMap instanceof Map ? (globalTaxMap.get(resolvedKeywordTerm.toLowerCase()) || null) : null;
  const effectiveInterestId = rawKeyword.interest_id || hydratedSeed?.interest_id || null;
  const effectiveSearchVolume = rawKeyword.search_volume != null
    ? Number(rawKeyword.search_volume)
    : (hydratedSeed?.search_volume != null ? Number(hydratedSeed.search_volume) : null);
  const effectiveRawBreadcrumbs = hasRawBreadcrumbs
    ? rawKeyword.seo_breadcrumbs
    : (Array.isArray(hydratedSeed?.seo_breadcrumbs) && hydratedSeed.seo_breadcrumbs.length > 0 ? hydratedSeed.seo_breadcrumbs : rawKeyword.seo_breadcrumbs);
  const effectiveTaxCheckedAt = rawKeyword.taxonomy_checked_at || hydratedSeed?.taxonomy_checked_at || null;

  const taxonomyChain = buildCanonicalTaxonomyChain(effectiveRawBreadcrumbs, {
    keyword: rawKeyword.keyword, interestId: effectiveInterestId, searchVolume: effectiveSearchVolume
  });
  const isTaxMapped = Boolean(
    effectiveInterestId
    || taxonomyChain.length > 0
    || (effectiveSearchVolume != null && Number.isFinite(effectiveSearchVolume) && effectiveSearchVolume >= 0)
    || rawKeyword.pit_mapped === true
    || hydratedSeed?.mapped === true
  );
  const isTaxUnmapped = Boolean(
    !isTaxMapped && (rawKeyword.pit_mapped === false || hydratedSeed?.mapped === false || effectiveTaxCheckedAt != null)
  );
  const sanitizedRawKw = sanitizeKeywordSummaryRow(rawKeyword);
  if (sanitizedRawKw && typeof sanitizedRawKw === 'object') delete sanitizedRawKw.pit_mapped;
  const keyword = {
    ...sanitizedRawKw,
    popular_pins: Array.isArray(popularPinsHistory) ? popularPinsHistory : [],
    interest_id: effectiveInterestId,
    search_volume: effectiveSearchVolume,
    taxonomy_checked_at: effectiveTaxCheckedAt,
    seo_breadcrumbs: taxonomyChain,
    taxonomy_chain: taxonomyChain,
    taxonomy_status: isTaxMapped ? 'mapped' : (isTaxUnmapped ? 'unmapped' : 'pending')
  };

  const droppedOutPins = displacedResultRaw?.pins || [];
  const totalDisplacedCount = Math.max(Number(displacedCountRow?.[0]?.total || 0), Number(displacedResultRaw?.total || 0), droppedOutPins.length);
  const currentPins = Array.isArray(activeCatalogPins) && activeCatalogPins.length > 0 ? activeCatalogPins : [];
  const promotedPins = promotedResult?.promoted_pins || [];
  const newbornPins = Array.isArray(newbornResult?.pins) ? newbornResult.pins : [];
  const newbornCount = Number(newbornResult?.total ?? newbornPins.length);
  const newbornStageCounts = newbornResult?.stage_counts || { discovered: 0, watchlist: 0, promoted: 0, discarded: 0 };
  await stampPinDomainDossierFlags(sql, wid, [currentPins, droppedOutPins, newbornPins]);

  const activeIds = new Set(currentPins.map((p) => String(p?.pin_id || '').trim()).filter(Boolean));
  const activeSigs = new Set(currentPins.map((p) => String(p?.image_signature || '').trim().toLowerCase()).filter(Boolean));
  const seenUnresolvedSigs = new Set();
  const dedupedUnresolvedGuestPins = [];
  for (const u of (Array.isArray(unresolvedGuestPins) ? unresolvedGuestPins : [])) {
    const sig = String(u?.image_signature || '').trim().toLowerCase();
    if (sig) {
      if (activeSigs.has(sig) || seenUnresolvedSigs.has(sig)) continue;
      seenUnresolvedSigs.add(sig);
    }
    dedupedUnresolvedGuestPins.push(u);
  }
  const vaultIds = new Set(droppedOutPins.map((p) => String(p?.pin_id || '').trim()).filter((id) => id && !activeIds.has(id)));
  const nonDiscardedNewbornIds = new Set();
  for (const np of newbornPins) {
    const pid = String(np?.pin_id || '').trim();
    if (pid && String(np?.stage || '').toLowerCase() !== 'discarded') nonDiscardedNewbornIds.add(pid);
  }
  let newbornOverlapCount = 0;
  for (const pid of nonDiscardedNewbornIds) {
    if (activeIds.has(pid) || vaultIds.has(pid)) newbornOverlapCount++;
  }
  const effectiveNewbornTotal = Math.max(newbornCount, nonDiscardedNewbornIds.size);
  const newbornOnlyCount = Math.max(0, effectiveNewbornTotal - newbornOverlapCount);
  const activeScopeCount = currentPins.length + dedupedUnresolvedGuestPins.length;
  const totalCatalogPinsCount = activeScopeCount + totalDisplacedCount + newbornOnlyCount;
  const latestDate = currentPins[0]?.crawled_at
    ? new Date(currentPins[0].crawled_at).toISOString().slice(0, 10)
    : (keyword.last_crawled_at ? new Date(keyword.last_crawled_at).toISOString().slice(0, 10) : null);

  const promCnt = Array.isArray(promotedCountRow) ? promotedCountRow[0] : null;
  const hasPromCnt = Boolean(promCnt && promCnt.active_total !== undefined);
  const promotedActiveCount = hasPromCnt
    ? Math.max(Number(promCnt.active_total || 0), Number(promotedResult?.active_count || 0))
    : Number(promotedResult?.active_count || 0);
  const promotedTotalCount = hasPromCnt
    ? Math.max(Number(promCnt.total || 0), promotedActiveCount, promotedPins.length)
    : Math.max(promotedPins.length, promotedActiveCount);

  if (currentPins.length === 0 && dedupedUnresolvedGuestPins.length === 0 && droppedOutPins.length === 0 && promotedTotalCount === 0 && !keyword.last_crawled_at) {
    const { expansions, taxonomyUpdatedAt } = await enrichKeywordExpansionsLean(sql, { keyword, rawExpansions });
    const zeroAuthMovement = { climbed: 0, dropped: 0, stable: 0, new_entries: 0, auth_active_count: 0 };
    const neverCrawledOut = {
      status: 'never_crawled', keyword, taxonomy_chain: taxonomyChain, taxonomy_updated_at: taxonomyUpdatedAt,
      current_pins: [], unresolved_guest_pins: [], promoted_pins: [], promoted_count: 0,
      newborn_count: effectiveNewbornTotal, newborn_stage_counts: newbornStageCounts, newborn_pins: newbornPins,
      expansions,
      dual_serp_stats: {
        dual_count: 0, auth_only_count: 0, guest_only_count: 0, grace_count: 0,
        auth_total: 0, guest_resolved_total: 0, guest_unresolved_total: 0,
        promoted_active_count: 0, promoted_total_count: 0
      },
      auth_movement: zeroAuthMovement,
      scope_counts: { all: newbornOnlyCount, active: 0, guest_gems: 0, newborn: effectiveNewbornTotal, displaced: 0 },
      dropped_out_pins: [], total_displaced_count: 0, displaced_unresolved_total: 0, total_catalog_pins_count: newbornOnlyCount,
      popular_pins: Array.isArray(popularPinsHistory) ? popularPinsHistory : [],
      core_anchors: [], guides: guides || [],
      velocity_chart: { points: [], explosive: 0, trending: 0, steady: 0, stagnant: 0 },
      stats: { total: 0, auth_active_count: 0, grace_count: 0, climbed: 0, dropped: 0, stable: 0, new_entries: 0, dropped_out: 0 }
    };
    if (cacheKey) serpDossierCache.set(cacheKey, neverCrawledOut, { ttlMs: 12_000, epochSnapshot });
    return neverCrawledOut;
  }

  let climbed = 0;
  let dropped = 0;
  let stable = 0;
  let newEntries = 0;
  let authActiveCount = 0;
  let dualCount = 0;
  let authOnlyCount = 0;
  let guestOnlyCount = 0;
  let graceCount = 0;
  let explosiveCount = 0;
  let trendingCount = 0;
  let steadyCount = 0;
  let stagnantCount = 0;
  const sparklinePoints = [];

  for (const p of currentPins) {
    sanitizeSerpReadRow(p);
    const meta = p.metadata || {};
    const metaDec = isWireDecoded(meta);
    const safeBoard = p.board_name || (meta.board_name ? decodeWireTextOnce(meta.board_name, metaDec) : '');
    const safeDesc = p.description || (meta.description ? decodeWireTextOnce(meta.description, metaDec) : '');
    const safeAlt = p.alt_text || p.seo_alt_text || (meta.alt_text ? decodeWireTextOnce(meta.alt_text, metaDec) : '');
    const safeSeoTitle = p.seo_title ? decodeWireTextOnce(p.seo_title, isWireDecoded(p)) : (meta.seo_title ? decodeWireTextOnce(meta.seo_title, metaDec) : '');
    p.title = derivePinTitle(p.title, p.destination_url, keyword.keyword, safeBoard, meta.visual_annotations, safeDesc, safeAlt, safeSeoTitle);

    const hasAuthRank = p.rank_position != null;
    const hasGuestRank = p.guest_rank_position != null;
    if (hasAuthRank && hasGuestRank) dualCount++;
    else if (hasAuthRank) authOnlyCount++;
    else if (hasGuestRank) guestOnlyCount++;
    else {
      graceCount++;
      p.serp_presence = 'grace';
    }

    const authDelta = (p.prev_rank_position != null && hasAuthRank) ? (p.prev_rank_position - p.rank_position) : 0;
    const guestDelta = (p.prev_guest_rank_position != null && hasGuestRank) ? (p.prev_guest_rank_position - p.guest_rank_position) : 0;
    p.rank_movement = hasAuthRank ? authDelta : null;
    p.guest_rank_movement = hasGuestRank ? guestDelta : null;

    const vel = p.daily_save_velocity;
    if (vel !== null) {
      sparklinePoints.push(vel);
      if (vel >= 50) explosiveCount++;
      else if (vel >= 10) trendingCount++;
      else if (vel > 0) steadyCount++;
      else stagnantCount++;
    }

    if (hasAuthRank) {
      authActiveCount++;
      if (p.prev_rank_position == null) newEntries++;
      else if (authDelta > 0) climbed++;
      else if (authDelta < 0) dropped++;
      else stable++;
    }
  }

  const dualSerpStats = {
    dual_count: dualCount, auth_only_count: authOnlyCount, guest_only_count: guestOnlyCount, grace_count: graceCount,
    auth_total: authActiveCount, guest_resolved_total: dualCount + guestOnlyCount,
    guest_unresolved_total: dedupedUnresolvedGuestPins.length,
    promoted_active_count: promotedActiveCount, promoted_total_count: promotedTotalCount
  };
  const authMovementSummary = { climbed, dropped, stable, new_entries: newEntries, auth_active_count: authActiveCount };
  const scopeCounts = {
    all: totalCatalogPinsCount,
    active: activeScopeCount,
    guest_gems: guestOnlyCount + dedupedUnresolvedGuestPins.length,
    newborn: effectiveNewbornTotal,
    displaced: totalDisplacedCount
  };

  for (const p of droppedOutPins) {
    sanitizeSerpReadRow(p);
    const meta = p.metadata || {};
    const metaDec = isWireDecoded(meta);
    if (!p.board_name && meta.board_name) p.board_name = decodeWireTextOnce(meta.board_name, metaDec);
    p.creation_method = p.creation_method || p.method || meta.creation_method || meta.method || null;
    p.created_at_pinterest = p.created_at_pinterest || meta.created_at_pinterest || meta.created_at || null;
    const safeDesc = p.description || (meta.description ? decodeWireTextOnce(meta.description, metaDec) : '');
    const safeAlt = p.alt_text || p.seo_alt_text || (meta.alt_text ? decodeWireTextOnce(meta.alt_text, metaDec) : '');
    const safeSeoTitle = p.seo_title ? decodeWireTextOnce(p.seo_title, isWireDecoded(p)) : (meta.seo_title ? decodeWireTextOnce(meta.seo_title, metaDec) : '');
    p.title = derivePinTitle(p.title, p.destination_url, keyword.keyword, p.board_name, meta.visual_annotations, safeDesc, safeAlt, safeSeoTitle);
  }

  const coreAnchors = computeSerpCoreAnchors([...currentPins, ...droppedOutPins]);
  const intelligence = calculateKeywordIntelligenceSummary(currentPins);
  const { expansions, taxonomyUpdatedAt } = await enrichKeywordExpansionsLean(sql, { keyword, rawExpansions });

  for (const p of currentPins) {
    const normComment = toNullableNumber(p.comment_count);
    const normShare = toNullableNumber(p.share_count);
    p.comment_count = normComment !== null ? Math.trunc(normComment) : null;
    p.share_count = normShare !== null ? Math.trunc(normShare) : null;
    p.metadata = slimSerpPinMetadata(p.metadata);
  }
  for (const p of droppedOutPins) {
    p.metadata = slimSerpPinMetadata(p.metadata);
  }

  const activeOut = {
    status: 'active', keyword, taxonomy_chain: taxonomyChain, taxonomy_updated_at: taxonomyUpdatedAt,
    snapshot_date: latestDate,
    has_history: droppedOutPins.length > 0 || (currentPins.length > 0 && Boolean(keyword.last_crawled_at)),
    current_pins: currentPins, unresolved_guest_pins: dedupedUnresolvedGuestPins,
    promoted_pins: promotedPins, promoted_count: promotedTotalCount,
    newborn_count: effectiveNewbornTotal, newborn_stage_counts: newbornStageCounts, newborn_pins: newbornPins,
    expansions, dual_serp_stats: dualSerpStats, auth_movement: authMovementSummary, scope_counts: scopeCounts,
    dropped_out_pins: droppedOutPins,
    popular_pins: Array.isArray(popularPinsHistory) ? popularPinsHistory : [],
    total_displaced_count: totalDisplacedCount, total_catalog_pins_count: totalCatalogPinsCount,
    displaced_unresolved_total: Number(displacedResultRaw?.unresolved_total || 0),
    core_anchors: coreAnchors, guides, intelligence,
    velocity_chart: { points: sparklinePoints, explosive: explosiveCount, trending: trendingCount, steady: steadyCount, stagnant: stagnantCount },
    stats: {
      total: currentPins.length, auth_active_count: authActiveCount, grace_count: graceCount,
      climbed, dropped, stable, new_entries: newEntries, dropped_out: totalDisplacedCount
    }
  };
  if (cacheKey) serpDossierCache.set(cacheKey, activeOut, { ttlMs: 12_000, epochSnapshot });
  return activeOut;
}
