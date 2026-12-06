/**
 * Keyword SERP Read & Comparison Service (`< 500 LOC`)
 * Re-exports `fetchVisualSearchLens` (`./serp-visual-lens.mjs`) and
 * `getPinPerformanceTrajectory`, `getPinDeepDossier` (`./serp-pin-dossier.mjs`).
 */

import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { derivePinTitle } from './folders-crossover-helpers.mjs';
import { calculateKeywordIntelligenceSummary } from './analytics.mjs';
import {
  assertKeywordInWorkspace,
  getKeywordDisplacedPins,
  slimSerpPinMetadata,
  sanitizeKeywordWireUrl,
  sanitizeVisualAnnotationsWire
} from './displaced-and-tombstones.mjs';
import { sanitizeKeywordSummaryRow, listKeywords } from './serp-dossier-list.mjs';

export { listKeywords };
export { fetchVisualSearchLens } from './serp-visual-lens.mjs';
export { getPinPerformanceTrajectory, getPinDeepDossier } from './serp-pin-dossier.mjs';

function sanitizeSerpReadRow(p, { slimMetadata = false } = {}) {
  if (!p || typeof p !== 'object') return p;
  if (!isWireDecoded(p)) {
    p.destination_url = sanitizeKeywordWireUrl(toSafePrimitiveString(p.destination_url));
    p.image_url = sanitizeKeywordWireUrl(toSafePrimitiveString(p.image_url));
    if (p.title != null) p.title = decodeHtmlEntities(p.title);
    if (p.board_name != null) p.board_name = decodeHtmlEntities(p.board_name);
    if (p.description != null) p.description = decodeHtmlEntities(p.description);
    if (p.seo_alt_text != null) p.seo_alt_text = decodeHtmlEntities(p.seo_alt_text);
    if (p.alt_text != null) p.alt_text = decodeHtmlEntities(p.alt_text);
    if (Array.isArray(p.visual_annotations)) p.visual_annotations = sanitizeVisualAnnotationsWire(p.visual_annotations);
    if (Array.isArray(p.annotations)) p.annotations = sanitizeVisualAnnotationsWire(p.annotations);
  }
  if (slimMetadata) {
    p.metadata = slimSerpPinMetadata(p.metadata);
  } else if (p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata) && !isWireDecoded(p.metadata)) {
    if (p.metadata.pinner && typeof p.metadata.pinner === 'object') {
      const pinnerDecoded = isWireDecoded(p.metadata.pinner);
      const pinner = { ...p.metadata.pinner };
      if (pinner.full_name) pinner.full_name = decodeWireTextOnce(pinner.full_name, pinnerDecoded);
      if (pinner.image_small_url) {
        const safeAvatar = sanitizeKeywordWireUrl(toSafePrimitiveString(pinner.image_small_url));
        if (safeAvatar) pinner.image_small_url = safeAvatar;
        else delete pinner.image_small_url;
      }
      p.metadata = { ...p.metadata, pinner: markWireDecoded(pinner) };
    }
  }
  return markWireDecoded(p);
}

export async function getKeywordPins(sql, keywordId, options = {}) {
  const kid = Number(keywordId);
  if (!kid) return [];
  const workspaceId = options?.workspaceId ?? options?.workspace_id ?? null;
  if (workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;

  const activeRows = await sql`
    SELECT
      ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank,
      ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
      ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
      ump.daily_save_velocity, ump.daily_repin_velocity,
      ump.creator_username, ump.board_name, ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest, ump.creation_method,
      ump.metadata, ksp.crawled_at, ksp.updated_at, ksp.is_displaced, ksp.vacuum_opportunity_score
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.workspace_id = ${wid}
      AND ksp.keyword_id = ${kid}
      AND ksp.is_displaced = FALSE
      AND ksp.rank_position IS NOT NULL
      AND ksp.rank_position >= 1
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id
      )
    ORDER BY ksp.rank_position ASC;
  `;
  return (activeRows || []).map((p) => sanitizeSerpReadRow(p, { slimMetadata: true }));
}

async function getKeywordGuides(sql, keywordId, options = {}) {
  const kid = Number(keywordId);
  const workspaceId = options?.workspaceId ?? options?.workspace_id ?? null;
  if (workspaceId !== null && workspaceId !== undefined) {
    await assertKeywordInWorkspace(sql, kid, workspaceId);
  }
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : 1;
  const rows = await sql`
    SELECT
      id,
      seed_keyword_id AS keyword_id,
      expanded_term AS term,
      COALESCE(NULLIF(display_label, ''), expanded_term) AS display_label,
      COALESCE(expansion_score, 0) AS score,
      COALESCE(NULLIF(dominant_color, ''), '#10b981') AS dominant_color,
      COALESCE(NULLIF(metadata->>'display_order', '')::int, 10) AS display_order,
      discovered_at
    FROM keyword_expansions
    WHERE workspace_id = ${wid}
      AND seed_keyword_id = ${kid}
      AND source_type IN ('serp_capsule', 'pin_graph_capsule')
    ORDER BY COALESCE(NULLIF(metadata->>'display_order', '')::int, 10) ASC, expansion_score DESC;
  `;
  return (Array.isArray(rows) ? rows : []).map((g) => ({
    ...g,
    term: g.term != null ? decodeHtmlEntities(String(g.term)) : '',
    display_label: g.display_label != null ? decodeHtmlEntities(String(g.display_label)) : ''
  }));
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

  const [keywordRows, activeCatalogPins, displacedResultRaw, guides, displacedCountRow] = await Promise.all([
    actualKeyword ? Promise.resolve([actualKeyword]) : sql`
      SELECT
        tk.id, tk.keyword, tk.category,
        COALESCE(cfg.is_active, wk.is_active, TRUE) AS is_active,
        wk.last_crawled_at,
        COALESCE(wk.updated_at, tk.updated_at) AS updated_at,
        COALESCE(cfg.top_n, ws.default_serp_top_n, 25)::int AS target_pin_count,
        GREATEST(1, CEIL(COALESCE(cfg.top_n, ws.default_serp_top_n, 25) / 25.0))::int AS crawl_pages_limit,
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
    sql`
      SELECT
        ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank,
        ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
        ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
        ump.daily_save_velocity, ump.daily_repin_velocity,
        ump.creator_username, ump.board_name, ump.dominant_color,
        COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
        ump.created_at_pinterest, ump.creation_method,
        ump.metadata, ksp.crawled_at, ksp.updated_at, ksp.is_displaced, ksp.vacuum_opportunity_score
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.workspace_id = ${wid}
        AND ksp.keyword_id = ${kid}
        AND ksp.is_displaced = FALSE
        AND ksp.rank_position IS NOT NULL
        AND ksp.rank_position >= 1
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id
        )
      ORDER BY ksp.rank_position ASC;
    `,
    getKeywordDisplacedPins(sql, kid, { limit: 500, env, workspaceId }),
    getKeywordGuides(sql, kid, { workspaceId }),
    sql`
      SELECT COUNT(*)::int AS total
      FROM keyword_serp_positions
      WHERE workspace_id = ${wid}
        AND keyword_id = ${kid}
        AND is_displaced = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = keyword_serp_positions.pin_id
        );
    `
  ]);

  const rawKeyword = keywordRows[0];
  if (!rawKeyword) throw new Error(`Keyword ID ${kid} not found`);
  const keyword = sanitizeKeywordSummaryRow(rawKeyword);

  const droppedOutPins = displacedResultRaw?.pins || [];
  const totalDisplacedCount = Math.max(
    Number(displacedCountRow?.[0]?.total || 0),
    Number(displacedResultRaw?.total || 0),
    droppedOutPins.length
  );
  const currentPins = Array.isArray(activeCatalogPins) && activeCatalogPins.length > 0 ? activeCatalogPins : [];
  const totalCatalogPinsCount = currentPins.length + totalDisplacedCount;
  const latestDate = currentPins[0]?.crawled_at ? new Date(currentPins[0].crawled_at).toISOString().slice(0, 10) : null;

  if (currentPins.length === 0) {
    return {
      status: 'never_crawled',
      keyword,
      current_pins: [],
      dropped_out_pins: droppedOutPins,
      total_displaced_count: totalDisplacedCount,
      total_catalog_pins_count: totalCatalogPinsCount,
      tag_frequencies: {},
      core_anchors: [],
      guides: guides || [],
      velocity_chart: { points: [], explosive: 0, trending: 0, steady: 0, stagnant: 0 },
      stats: { total: 0, climbed: 0, dropped: 0, stable: 0, new_entries: 0, dropped_out: totalDisplacedCount }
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
    const delta = Number(meta.rank_delta || 0);
    const vel = Number(p.daily_save_velocity || 0);
    sparklinePoints.push(vel);
    if (vel >= 50) explosiveCount++;
    else if (vel >= 10) trendingCount++;
    else if (vel > 0) steadyCount++;
    else stagnantCount++;

    if (meta.is_new) newEntries++;
    else if (delta > 0) climbed++;
    else if (delta < 0) dropped++;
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

  for (const p of currentPins) {
    p.comment_count = Number(p.comment_count || 0);
    p.share_count = Number(p.share_count || 0);
    p.metadata = slimSerpPinMetadata(p.metadata);
  }

  const avgVelocity = sparklinePoints.length > 0
    ? Number((sparklinePoints.reduce((acc, v) => acc + (Number(v) || 0), 0) / sparklinePoints.length).toFixed(2))
    : 0;

  return {
    status: 'active',
    keyword,
    snapshot_date: latestDate,
    has_history: droppedOutPins.length > 0 || (currentPins.length > 0 && Boolean(keyword.last_crawled_at)),
    current_pins: currentPins,
    dropped_out_pins: droppedOutPins,
    total_displaced_count: totalDisplacedCount,
    total_catalog_pins_count: totalCatalogPinsCount,
    tag_frequencies: tagFrequencies,
    core_anchors: coreAnchors,
    guides,
    intelligence,
    avg_velocity: avgVelocity,
    velocity_chart: {
      points: sparklinePoints,
      explosive: explosiveCount,
      trending: trendingCount,
      steady: steadyCount,
      stagnant: stagnantCount
    },
    stats: {
      total: currentPins.length,
      climbed,
      dropped,
      stable,
      new_entries: newEntries,
      dropped_out: totalDisplacedCount
    }
  };
}
