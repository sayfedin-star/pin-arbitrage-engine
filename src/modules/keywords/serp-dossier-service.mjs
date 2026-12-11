/**
 * Keyword Dual-SERP Read, Promoted Ads & Taxonomy Comparison Service (`< 430 LOC`)
 * Re-exports `fetchVisualSearchLens` (`./serp-visual-lens.mjs`)
 * and `listKeywordPromotedPins` (`./serp-promoted-store.mjs`).
 */

import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { listKeywordNewbornPins } from '../newborn/keyword-newborn-service.mjs';
import { derivePinTitle } from './folders-crossover-helpers.mjs';
import { calculateKeywordIntelligenceSummary } from './analytics.mjs';
import { assertKeywordInWorkspace, getKeywordDisplacedPins, slimSerpPinMetadata, sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import { sanitizeExpansionRow } from './expansion-mappers.mjs';
import { getLeanInterestTaxonomyCacheEntries, isPgProgrammingError } from './trends-cache.mjs';
import { buildKeywordVisualIntelligenceAndTaxonomy } from './campaign-taxonomy-service.mjs';
import { sanitizeKeywordSummaryRow, listKeywords } from './serp-dossier-list.mjs';
import { listKeywordPromotedPins } from './serp-promoted-store.mjs';
import { buildCanonicalTaxonomyChain } from './taxonomy-service.mjs';

export { listKeywords, listKeywordPromotedPins };
export { fetchVisualSearchLens } from './serp-visual-lens.mjs';

function sanitizeSerpReadRow(p, { slimMetadata = false } = {}) {
  if (!p || typeof p !== 'object') return p;
  if (!isWireDecoded(p)) {
    p.destination_url = sanitizeHttpUrl(toSafePrimitiveString(p.destination_url));
    p.image_url = sanitizeHttpUrl(toSafePrimitiveString(p.image_url));
    if (p.title != null) p.title = decodeHtmlEntities(p.title);
    if (p.board_name != null) p.board_name = decodeHtmlEntities(p.board_name);
    if (p.description != null) p.description = decodeHtmlEntities(p.description);
    if (p.seo_alt_text != null) p.seo_alt_text = decodeHtmlEntities(p.seo_alt_text);
    if (p.alt_text != null) p.alt_text = decodeHtmlEntities(p.alt_text);
    if (Array.isArray(p.visual_annotations)) p.visual_annotations = sanitizeVisualAnnotationsWire(p.visual_annotations);
    if (Array.isArray(p.annotations)) p.annotations = sanitizeVisualAnnotationsWire(p.annotations);
  }
  p.guest_seen_count = Number(p.guest_seen_count || 0);
  p.guest_rank_position = p.guest_rank_position != null ? Number(p.guest_rank_position) : null;
  p.prev_guest_rank_position = p.prev_guest_rank_position != null ? Number(p.prev_guest_rank_position) : null;
  p.last_known_guest_rank = p.last_known_guest_rank != null ? Number(p.last_known_guest_rank) : null;
  p.rank_position = p.rank_position != null ? Number(p.rank_position) : null;
  p.prev_rank_position = p.prev_rank_position != null ? Number(p.prev_rank_position) : null;
  p.last_known_rank = p.last_known_rank != null ? Number(p.last_known_rank) : null;
  p.daily_save_velocity = p.daily_save_velocity != null ? Number(p.daily_save_velocity) : null;
  p.daily_repin_velocity = p.daily_repin_velocity != null ? Number(p.daily_repin_velocity) : null;
  p.serp_presence = p.serp_presence || (
    p.rank_position != null && p.guest_rank_position != null ? 'dual'
      : (p.rank_position != null ? 'auth_only'
        : (p.guest_rank_position != null ? 'guest_only' : 'displaced'))
  );

  if (slimMetadata) {
    p.metadata = slimSerpPinMetadata(p.metadata);
  } else if (p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata) && !isWireDecoded(p.metadata)) {
    if (p.metadata.pinner && typeof p.metadata.pinner === 'object') {
      const pinnerDecoded = isWireDecoded(p.metadata.pinner);
      const pinner = { ...p.metadata.pinner };
      if (pinner.full_name) pinner.full_name = decodeWireTextOnce(pinner.full_name, pinnerDecoded);
      if (pinner.image_small_url) {
        const safeAvatar = sanitizeHttpUrl(toSafePrimitiveString(pinner.image_small_url));
        if (safeAvatar) pinner.image_small_url = safeAvatar;
        else delete pinner.image_small_url;
      }
      p.metadata = { ...p.metadata, pinner: markWireDecoded(pinner) };
    }
  }
  return markWireDecoded(p);
}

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
        ksp.guest_rank_position, ksp.prev_guest_rank_position, ksp.last_known_guest_rank,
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
      ksp.guest_rank_position, ksp.prev_guest_rank_position, ksp.last_known_guest_rank,
      ksp.guest_seen_count, ksp.guest_first_seen_at, ksp.guest_last_seen_at,
      ksp.serp_presence, ksp.first_seen_at,
      ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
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

async function stampPinDomainDossierFlags(sql, wid, pinGroups) {
  const allPins = pinGroups.flatMap((g) => (Array.isArray(g) ? g : []));
  if (allPins.length === 0) return;
  const candidateDomains = Array.from(new Set(
    allPins.map((p) => normalizeExternalDomain(p?.clean_domain || p?.domain || '')).filter(Boolean)
  ));
  const dossierSet = candidateDomains.length > 0
    ? await queryDomainsWithDossierSet(sql, wid, candidateDomains)
        .catch((err) => { if (isPgProgrammingError(err)) throw err; return new Set(); })
    : new Set();
  for (const p of allPins) {
    const normDom = normalizeExternalDomain(p?.clean_domain || p?.domain || '');
    p.has_domain_dossier = Boolean(normDom && dossierSet.has(normDom));
  }
}

function buildKeywordDiscoveryPins(currentPins = [], droppedOutPins = [], newbornPins = []) {
  const byId = new Map();
  const add = (p) => { const pid = String(p?.pin_id || '').trim(); if (pid && !byId.has(pid)) byId.set(pid, p); };
  for (const p of (Array.isArray(currentPins) ? currentPins : [])) add(p);
  for (const p of (Array.isArray(droppedOutPins) ? droppedOutPins : [])) add(p);
  for (const p of (Array.isArray(newbornPins) ? newbornPins : [])) {
    if (String(p?.stage || '').toLowerCase() === 'discarded' || p?.is_repin === true) continue;
    add(p);
  }
  return Array.from(byId.values());
}

function collectKeywordTaxonomySlugs(keywordText, discoveryPins, expansions) {
  const slugs = new Set();
  const seedSlug = slugifyInterestTerm(keywordText || '');
  if (seedSlug) slugs.add(seedSlug);
  for (const exp of (Array.isArray(expansions) ? expansions : [])) {
    const s = slugifyInterestTerm(exp?.expanded_term || exp?.display_label || '');
    if (s) slugs.add(s);
  }
  const perPinCapped = [];
  for (const p of (Array.isArray(discoveryPins) ? discoveryPins : [])) {
    const raw = p.visual_annotations || p.annotations || p.metadata?.visual_annotations || [];
    if (!Array.isArray(raw)) continue;
    const pinTags = [];
    for (const t of raw) {
      const str = typeof t === 'string' ? t.trim() : (t?.name || t?.label || t?.term || '').trim();
      const s = str.length >= 2 ? slugifyInterestTerm(str) : '';
      if (s) { slugs.add(s); if (pinTags.length < 8) pinTags.push({ str, s }); }
    }
    if (pinTags.length >= 2) perPinCapped.push(pinTags);
  }
  for (const capped of perPinCapped) {
    for (let i = 0; i < capped.length && slugs.size < 2500; i++) {
      for (let j = i + 1; j < capped.length && slugs.size < 2500; j++) {
        const comb = slugifyInterestTerm(`${capped[i].str} ${capped[j].str}`);
        if (comb) slugs.add(comb);
      }
    }
    if (slugs.size >= 2500) break;
  }
  return Array.from(slugs);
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
  const { env = null, workspaceId = null } = opts || {};
  if (workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;

  const [
    keywordRows, activeCatalogPins, displacedResultRaw, guides, displacedCountRow,
    unresolvedGuestPins, promotedResult, newbornResult, rawExpansions
  ] = await Promise.all([
    actualKeyword ? Promise.resolve([actualKeyword]) : sql`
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
    `,
    queryWorkspaceAnchoredActiveSerpPins(sql, { wid, kid }),
    getKeywordDisplacedPins(sql, kid, { limit: 500, env, workspaceId }),
    getKeywordGuides(sql, kid, { workspaceId }),
    sql`
      SELECT COUNT(*)::int AS total FROM keyword_serp_positions
      WHERE workspace_id = ${wid} AND keyword_id = ${kid} AND is_displaced = TRUE
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = keyword_serp_positions.pin_id);
    `,
    getKeywordUnresolvedGuestPins(sql, { wid, kid }),
    listKeywordPromotedPins(sql, kid, { workspaceId: wid, activeOnly: false, limit: 100 }),
    listKeywordNewbornPins(sql, { workspaceId: wid, keywordId: kid, window: 'all', stage: 'all', sort: 'saves', limit: 150, offset: 0 })
      .catch((err) => { if (isPgProgrammingError(err)) throw err; return null; }),
    queryKeywordExpansions(sql, { wid, kid })
      .catch((err) => { if (isPgProgrammingError(err)) throw err; return []; })
  ]);

  const rawKeyword = keywordRows[0];
  if (!rawKeyword) throw new Error(`Keyword ID ${kid} not found`);
  const taxonomyChain = buildCanonicalTaxonomyChain(rawKeyword.seo_breadcrumbs, {
    keyword: rawKeyword.keyword, interestId: rawKeyword.interest_id, searchVolume: rawKeyword.search_volume
  });
  const keyword = {
    ...sanitizeKeywordSummaryRow(rawKeyword),
    interest_id: rawKeyword.interest_id || null,
    search_volume: rawKeyword.search_volume != null ? Number(rawKeyword.search_volume) : null,
    taxonomy_checked_at: rawKeyword.taxonomy_checked_at || null,
    seo_breadcrumbs: taxonomyChain,
    taxonomy_chain: taxonomyChain,
    taxonomy_status: (rawKeyword.interest_id || taxonomyChain.length > 0 || (rawKeyword.search_volume != null && Number.isFinite(Number(rawKeyword.search_volume)) && Number(rawKeyword.search_volume) >= 0))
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

  const dualCount = currentPins.filter((p) => p.rank_position != null && p.guest_rank_position != null).length;
  const authOnlyCount = currentPins.filter((p) => p.rank_position != null && p.guest_rank_position == null).length;
  const guestOnlyCount = currentPins.filter((p) => p.rank_position == null && p.guest_rank_position != null).length;
  const dualSerpStats = {
    dual_count: dualCount, auth_only_count: authOnlyCount, guest_only_count: guestOnlyCount,
    auth_total: dualCount + authOnlyCount, guest_resolved_total: dualCount + guestOnlyCount,
    guest_unresolved_total: unresolvedGuestPins.length,
    promoted_active_count: Number(promotedResult?.active_count || 0), promoted_total_count: promotedPins.length
  };

  if (currentPins.length === 0 && unresolvedGuestPins.length === 0 && droppedOutPins.length === 0 && promotedPins.length === 0 && !keyword.last_crawled_at) {
    const emptyDiscoveryPins = buildKeywordDiscoveryPins([], [], newbornPins);
    const emptySlugs = collectKeywordTaxonomySlugs(rawKeyword.keyword, emptyDiscoveryPins, rawExpansions);
    const emptyTaxMap = emptySlugs.length > 0 ? await getLeanInterestTaxonomyCacheEntries(sql, emptySlugs, { country: 'US' }) : new Map();
    const emptyTax = buildKeywordVisualIntelligenceAndTaxonomy({ keyword, currentPins: emptyDiscoveryPins, expansions: rawExpansions, taxonomyMap: emptyTaxMap });
    return {
      status: 'never_crawled', keyword, taxonomy_chain: taxonomyChain,
      current_pins: [], unresolved_guest_pins: [], promoted_pins: [], promoted_count: 0,
      newborn_count: newbornCount, newborn_stage_counts: newbornStageCounts, newborn_pins: newbornPins,
      expansions: emptyTax.expansions, taxonomy_explorer: emptyTax.taxonomy_explorer, visual_intelligence: emptyTax.visual_intelligence,
      dual_serp_stats: dualSerpStats, dropped_out_pins: [], total_displaced_count: 0, total_catalog_pins_count: 0,
      tag_frequencies: {}, core_anchors: [], guides: guides || [],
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

    const authMovement = (p.prev_rank_position != null && p.rank_position != null) ? (p.prev_rank_position - p.rank_position) : Number(meta.rank_delta || 0);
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
    if (meta.is_new) newEntries++;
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

  const tagFrequencies = {};
  for (const p of [...currentPins, ...droppedOutPins]) {
    const raw = p.metadata?.visual_annotations || p.annotations || p.visual_annotations || [];
    if (!Array.isArray(raw)) continue;
    const seenForPin = new Set();
    for (const t of raw) {
      const str = typeof t === 'string' ? t.trim() : (t?.name || t?.label || t?.term || '').trim();
      if (str && str.length >= 2) {
        const lower = str.toLowerCase();
        if (!seenForPin.has(lower)) {
          seenForPin.add(lower);
          tagFrequencies[lower] = (tagFrequencies[lower] || 0) + 1;
        }
      }
    }
  }
  const coreAnchors = Object.entries(tagFrequencies)
    .filter(([, count]) => count >= 3)
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count);

  const intelligence = calculateKeywordIntelligenceSummary(currentPins);
  const keywordDiscoveryPins = buildKeywordDiscoveryPins(currentPins, droppedOutPins, newbornPins);
  const allTaxSlugs = collectKeywordTaxonomySlugs(rawKeyword.keyword, keywordDiscoveryPins, rawExpansions);
  const taxonomyMap = allTaxSlugs.length > 0 ? await getLeanInterestTaxonomyCacheEntries(sql, allTaxSlugs, { country: 'US' }) : new Map();
  const taxBundle = buildKeywordVisualIntelligenceAndTaxonomy({ keyword, currentPins: keywordDiscoveryPins, expansions: rawExpansions, taxonomyMap });

  for (const p of currentPins) {
    p.comment_count = Number(p.comment_count || 0);
    p.share_count = Number(p.share_count || 0);
    p.metadata = slimSerpPinMetadata(p.metadata);
  }

  return {
    status: 'active', keyword, taxonomy_chain: taxonomyChain, snapshot_date: latestDate,
    has_history: droppedOutPins.length > 0 || (currentPins.length > 0 && Boolean(keyword.last_crawled_at)),
    current_pins: currentPins, unresolved_guest_pins: unresolvedGuestPins,
    promoted_pins: promotedPins, promoted_count: promotedPins.length,
    newborn_count: newbornCount, newborn_stage_counts: newbornStageCounts, newborn_pins: newbornPins,
    expansions: taxBundle.expansions, taxonomy_explorer: taxBundle.taxonomy_explorer, visual_intelligence: taxBundle.visual_intelligence,
    dual_serp_stats: dualSerpStats, dropped_out_pins: droppedOutPins,
    total_displaced_count: totalDisplacedCount, total_catalog_pins_count: totalCatalogPinsCount,
    tag_frequencies: tagFrequencies, core_anchors: coreAnchors, guides, intelligence,
    velocity_chart: { points: sparklinePoints, explosive: explosiveCount, trending: trendingCount, steady: steadyCount, stagnant: stagnantCount },
    stats: { total: currentPins.length, climbed, dropped, stable, new_entries: newEntries, dropped_out: totalDisplacedCount }
  };
}
