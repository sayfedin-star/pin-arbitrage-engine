/**
 * Keyword Dual-SERP Read, Promoted Ads & Taxonomy Comparison Service (`< 430 LOC`)
 * Re-exports `listKeywordPromotedPins` (`./serp-promoted-store.mjs`).
 */

import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { promotedCreativeKeySql } from '../workspaces/campaign-scope-sql.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { listKeywordNewbornPins } from '../newborn/keyword-newborn-service.mjs';
import { derivePinTitle } from './folders-crossover-helpers.mjs';
import { calculateKeywordIntelligenceSummary } from './analytics.mjs';
import { assertKeywordInWorkspace, getKeywordDisplacedPins, slimSerpPinMetadata } from './displaced-and-tombstones.mjs';
import { sanitizeExpansionRow } from './expansion-mappers.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';
import {
  sanitizeKeywordSummaryRow,
  listKeywords,
  sanitizeSerpReadRow,
  stampPinDomainDossierFlags,
  enrichKeywordExpansionsLean,
  computeSerpCoreAnchors
} from './serp-dossier-list.mjs';
import { listKeywordPromotedPins } from './serp-promoted-store.mjs';
import { hydrateTermsFromGlobalKnowledge } from './taxonomy-knowledge-ssot.mjs';
import { buildCanonicalTaxonomyChain } from './taxonomy-service.mjs';
import { loadKeywordPopularPinsHistory } from './trends-popular-pins.mjs';

export { listKeywords, listKeywordPromotedPins };

async function queryWorkspaceAnchoredActiveSerpPins(sql, { wid, kid }) {
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'active_ksp',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ksp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });
  return await sql`
    WITH active_ksp AS (
      SELECT
        ksp.pin_id, ksp.keyword_id,
        ksp.rank_position, ksp.prev_rank_position, ksp.last_known_rank,
        ksp.best_auth_rank, ksp.best_auth_rank_at,
        ksp.guest_rank_position, ksp.prev_guest_rank_position, ksp.last_known_guest_rank,
        ksp.best_guest_rank, ksp.best_guest_rank_at,
        ksp.guest_seen_count, ksp.guest_first_seen_at, ksp.guest_last_seen_at,
        ksp.serp_presence, ksp.first_seen_at, ksp.crawled_at, ksp.updated_at,
        ksp.is_displaced, ksp.vacuum_opportunity_score
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND ksp.keyword_id = ${kid}
        AND ksp.is_displaced = FALSE
        AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id
        )
    ),
    ${anchorsCteSql}
    SELECT
      ksp.pin_id, ksp.keyword_id,
      ksp.rank_position, ksp.prev_rank_position, ksp.last_known_rank,
      ksp.best_auth_rank, ksp.best_auth_rank_at,
      ksp.guest_rank_position, ksp.prev_guest_rank_position, ksp.last_known_guest_rank,
      ksp.best_guest_rank, ksp.best_guest_rank_at,
      ksp.guest_seen_count, ksp.guest_first_seen_at, ksp.guest_last_seen_at,
      ksp.serp_presence, ksp.first_seen_at,
      ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
      ump.pin_status, ump.deleted_at,
      ump.is_linkless, ump.is_video, ump.is_product,
      ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
      ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity,
      ws_vel.delta_saves_24h, ws_vel.delta_repins_24h, ws_vel.is_day1_blocked,
      ump.creator_username, ump.board_name, ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest, ump.creation_method,
      ump.metadata, ksp.crawled_at, ksp.updated_at, ksp.is_displaced, ksp.vacuum_opportunity_score
    FROM active_ksp ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ksp.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, (ksp.first_seen_at AT TIME ZONE 'UTC')::date) AS anchor_date) resolved_anchor ON TRUE
    ${velLateralSql}
    WHERE ${liveMasterPinPredicateSql(sql, 'ump')}
    ORDER BY COALESCE(ksp.rank_position, ksp.guest_rank_position + 1000) ASC, ksp.guest_rank_position ASC NULLS LAST;
  `;
}

async function getKeywordGuides(sql, keywordId, options = {}) {
  const kid = Number(keywordId);
  const workspaceId = options?.workspaceId ?? options?.workspace_id ?? null;
  if (workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;
  const rawRows = await sql`
    SELECT id, seed_keyword_id AS keyword_id, expanded_term AS term,
           COALESCE(NULLIF(display_label, ''), expanded_term) AS display_label,
           COALESCE(expansion_score, 0) AS score, COALESCE(NULLIF(dominant_color, ''), '#10b981') AS dominant_color,
           COALESCE(NULLIF(metadata->>'display_order', '')::int, 10) AS display_order, discovered_at
    FROM keyword_expansions
    WHERE workspace_id = ${wid} AND seed_keyword_id = ${kid} AND source_type IN ('serp_capsule', 'pin_graph_capsule')
    ORDER BY COALESCE(NULLIF(metadata->>'display_order', '')::int, 10) ASC, expansion_score DESC;
  `;
  return (Array.isArray(rawRows) ? rawRows : []).map((g) => ({
    ...g, term: g.term != null ? decodeHtmlEntities(String(g.term)) : '',
    display_label: g.display_label != null ? decodeHtmlEntities(String(g.display_label)) : ''
  }));
}

async function getKeywordUnresolvedGuestPins(sql, { wid, kid }) {
  const rows = await sql`
    SELECT
      workspace_id, keyword_id, image_signature,
      guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
      guest_seen_count, is_displaced, displaced_date,
      title, domain, clean_domain, destination_url, image_url,
      creator_username, board_name, save_count, repin_count, dominant_color,
      first_seen_at, last_seen_at
    FROM keyword_serp_guest_unresolved
    WHERE workspace_id = ${wid}
      AND keyword_id = ${kid}
      AND is_displaced = FALSE
    ORDER BY guest_rank_position ASC NULLS LAST, last_seen_at DESC
    LIMIT 100;
  `;
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    ...r,
    title: r.title != null ? decodeHtmlEntities(String(r.title)) : null,
    board_name: r.board_name != null ? decodeHtmlEntities(String(r.board_name)) : null,
    destination_url: sanitizeHttpUrl(toSafePrimitiveString(r.destination_url)),
    image_url: sanitizeHttpUrl(toSafePrimitiveString(r.image_url)),
    guest_rank_position: r.guest_rank_position != null ? Number(r.guest_rank_position) : null,
    guest_seen_count: Number(r.guest_seen_count || 1),
    serp_presence: 'guest_unresolved'
  }));
}

async function queryKeywordExpansions(sql, { wid, kid }) {
  const rows = await sql`
    SELECT id, seed_keyword_id, seed_term, expanded_term,
           COALESCE(NULLIF(display_label, ''), expanded_term) AS display_label,
           source_type, search_volume, interest_id, idea_url, has_taxonomy,
           weekly_change, monthly_change, yearly_change, expansion_score,
           dominant_color, image_url, routing_status, metadata, discovered_at
    FROM keyword_expansions
    WHERE workspace_id = ${wid} AND seed_keyword_id = ${kid} AND routing_status <> 'dismissed'
    ORDER BY expansion_score DESC, search_volume DESC NULLS LAST, id DESC LIMIT 250;
  `;
  return (Array.isArray(rows) ? rows : []).map(sanitizeExpansionRow);
}

export async function getKeywordSERPComparison(sql, keywordId, knownKeyword = null, options = {}) {
  const kid = Number(keywordId);
  if (!kid) throw new Error('Valid keyword ID is required');

  let actualKeyword = knownKeyword;
  let opts = options;
  if (knownKeyword && typeof knownKeyword === 'object' && ('env' in knownKeyword || 'forceRefresh' in knownKeyword || 'workspaceId' in knownKeyword)) {
    opts = knownKeyword;
    actualKeyword = null;
  }
  const { env = null, workspaceId = null, country = null } = opts || {};
  if (workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;

  const keywordRows = actualKeyword ? [actualKeyword] : await sql`
    SELECT tk.id, tk.keyword, tk.category, tk.interest_id, tk.search_volume, tk.seo_breadcrumbs, tk.taxonomy_checked_at,
           COALESCE(cfg.is_active, wk.is_active, TRUE) AS is_active,
           wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at, wk.last_crawl_status,
           COALESCE(wk.updated_at, tk.updated_at) AS updated_at,
           COALESCE(cfg.top_n, ws.default_serp_top_n, 25)::int AS target_pin_count,
           COALESCE(wk.metadata, tk.metadata, '{}'::jsonb) AS metadata
    FROM tracked_keywords tk
    LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ${wid}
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
  const needsTaxHydration = Boolean(
    resolvedKeywordTerm && (!rawKeyword.interest_id || rawKeyword.search_volume == null || !hasRawBreadcrumbs)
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
    getKeywordDisplacedPins(sql, kid, { limit: 500, filter: 'resolved', env, workspaceId }),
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
    listKeywordPromotedPins(sql, kid, { workspaceId: wid, activeOnly: true, limit: 25 }),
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
  const keyword = {
    ...sanitizeKeywordSummaryRow(rawKeyword),
    popular_pins: Array.isArray(popularPinsHistory) ? popularPinsHistory : [],
    interest_id: effectiveInterestId,
    search_volume: effectiveSearchVolume,
    taxonomy_checked_at: effectiveTaxCheckedAt,
    seo_breadcrumbs: taxonomyChain,
    taxonomy_chain: taxonomyChain,
    taxonomy_status: (effectiveInterestId || taxonomyChain.length > 0 || (effectiveSearchVolume != null && Number.isFinite(effectiveSearchVolume) && effectiveSearchVolume >= 0))
      ? 'mapped'
      : 'pending'
  };

  const droppedOutPins = displacedResultRaw?.pins || [];
  const totalDisplacedCount = Math.max(Number(displacedCountRow?.[0]?.total || 0), Number(displacedResultRaw?.total || 0), droppedOutPins.length);
  const currentPins = Array.isArray(activeCatalogPins) && activeCatalogPins.length > 0 ? activeCatalogPins : [];
  const promotedPins = promotedResult?.promoted_pins || [];
  const newbornPins = Array.isArray(newbornResult?.pins) ? newbornResult.pins : [];
  const newbornCount = Number(newbornResult?.total ?? newbornPins.length);
  const newbornStageCounts = newbornResult?.stage_counts || { discovered: 0, watchlist: 0, promoted: 0, discarded: 0 };
  await stampPinDomainDossierFlags(sql, wid, [currentPins, droppedOutPins, newbornPins]);
  const totalCatalogPinsCount = currentPins.length + totalDisplacedCount;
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

  const dualCount = currentPins.filter((p) => p.rank_position != null && p.guest_rank_position != null).length;
  const authOnlyCount = currentPins.filter((p) => p.rank_position != null && p.guest_rank_position == null).length;
  const guestOnlyCount = currentPins.filter((p) => p.rank_position == null && p.guest_rank_position != null).length;
  const dualSerpStats = {
    dual_count: dualCount, auth_only_count: authOnlyCount, guest_only_count: guestOnlyCount,
    auth_total: dualCount + authOnlyCount, guest_resolved_total: dualCount + guestOnlyCount,
    guest_unresolved_total: unresolvedGuestPins.length,
    promoted_active_count: promotedActiveCount, promoted_total_count: promotedTotalCount
  };

  if (currentPins.length === 0 && unresolvedGuestPins.length === 0 && droppedOutPins.length === 0 && promotedTotalCount === 0 && !keyword.last_crawled_at) {
    const { expansions, taxonomyUpdatedAt } = await enrichKeywordExpansionsLean(sql, { keyword, rawExpansions });
    return {
      status: 'never_crawled', keyword, taxonomy_chain: taxonomyChain, taxonomy_updated_at: taxonomyUpdatedAt,
      current_pins: [], unresolved_guest_pins: [], promoted_pins: [], promoted_count: 0,
      newborn_count: newbornCount, newborn_stage_counts: newbornStageCounts, newborn_pins: newbornPins,
      expansions, dual_serp_stats: dualSerpStats,
      dropped_out_pins: [], total_displaced_count: 0, displaced_unresolved_total: 0, total_catalog_pins_count: 0,
      popular_pins: Array.isArray(popularPinsHistory) ? popularPinsHistory : [],
      core_anchors: [], guides: guides || [],
      velocity_chart: { points: [], explosive: 0, trending: 0, steady: 0, stagnant: 0 },
      stats: { total: 0, climbed: 0, dropped: 0, stable: 0, new_entries: 0, dropped_out: 0 }
    };
  }

  let climbed = 0;
  let dropped = 0;
  let stable = 0;
  let newEntries = 0;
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

    const authMovement = (p.prev_rank_position != null && p.rank_position != null) ? (p.prev_rank_position - p.rank_position) : 0;
    const guestMovement = (p.prev_guest_rank_position != null && p.guest_rank_position != null) ? (p.prev_guest_rank_position - p.guest_rank_position) : 0;
    p.rank_movement = p.rank_position != null ? authMovement : null;
    p.guest_rank_movement = p.guest_rank_position != null ? guestMovement : null;

    const vel = p.daily_save_velocity;
    if (vel !== null) {
      sparklinePoints.push(vel);
      if (vel >= 50) explosiveCount++;
      else if (vel >= 10) trendingCount++;
      else if (vel > 0) steadyCount++;
      else stagnantCount++;
    }

    const effectiveDelta = p.rank_position != null ? authMovement : guestMovement;
    const isNewEntry = p.prev_rank_position == null && p.prev_guest_rank_position == null;
    if (isNewEntry) newEntries++;
    else if (effectiveDelta > 0) climbed++;
    else if (effectiveDelta < 0) dropped++;
    else stable++;
  }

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
    p.comment_count = Number(p.comment_count || 0);
    p.share_count = Number(p.share_count || 0);
    p.metadata = slimSerpPinMetadata(p.metadata);
  }
  for (const p of droppedOutPins) {
    p.metadata = slimSerpPinMetadata(p.metadata);
  }

  return {
    status: 'active', keyword, taxonomy_chain: taxonomyChain, taxonomy_updated_at: taxonomyUpdatedAt,
    snapshot_date: latestDate,
    has_history: droppedOutPins.length > 0 || (currentPins.length > 0 && Boolean(keyword.last_crawled_at)),
    current_pins: currentPins, unresolved_guest_pins: unresolvedGuestPins,
    promoted_pins: promotedPins, promoted_count: promotedTotalCount,
    newborn_count: newbornCount, newborn_stage_counts: newbornStageCounts, newborn_pins: newbornPins,
    expansions, dual_serp_stats: dualSerpStats, dropped_out_pins: droppedOutPins,
    popular_pins: Array.isArray(popularPinsHistory) ? popularPinsHistory : [],
    total_displaced_count: totalDisplacedCount, total_catalog_pins_count: totalCatalogPinsCount,
    displaced_unresolved_total: Number(displacedResultRaw?.unresolved_total || 0),
    core_anchors: coreAnchors, guides, intelligence,
    velocity_chart: { points: sparklinePoints, explosive: explosiveCount, trending: trendingCount, steady: steadyCount, stagnant: stagnantCount },
    stats: { total: currentPins.length, climbed, dropped, stable, new_entries: newEntries, dropped_out: totalDisplacedCount }
  };
}
