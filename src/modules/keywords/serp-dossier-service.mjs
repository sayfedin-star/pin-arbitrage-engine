/**
 * Keyword SERP Read & Comparison Service (`< 500 LOC`)
 * Re-exports `fetchVisualSearchLens` (`./serp-visual-lens.mjs`) and
 * `getPinPerformanceTrajectory`, `getPinDeepDossier` (`./serp-pin-dossier.mjs`).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { sanitizePopularPinsList } from './trends-popular-pins.mjs';
import { derivePinTitle } from './folders-crossover-helpers.mjs';
import { calculateKeywordIntelligenceSummary } from './analytics.mjs';
import {
  assertKeywordInWorkspace,
  getKeywordDisplacedPins,
  slimSerpPinMetadata,
  sanitizeKeywordWireUrl,
  sanitizeVisualAnnotationsWire,
  sanitizeKeywordMetadataUrls
} from './displaced-and-tombstones.mjs';

export { fetchVisualSearchLens } from './serp-visual-lens.mjs';
export { getPinPerformanceTrajectory, getPinDeepDossier } from './serp-pin-dossier.mjs';

function sanitizeKeywordSummaryRow(kw) {
  if (!kw || typeof kw !== 'object') return kw;
  const already = isWireDecoded(kw);
  const out = {
    ...kw,
    ...(kw.keyword != null ? { keyword: decodeWireTextOnce(kw.keyword, already) } : {}),
    ...(kw.category != null ? { category: decodeWireTextOnce(kw.category, already) } : {}),
    top_pin_title: kw.top_pin_title != null ? decodeWireTextOnce(kw.top_pin_title, already) : kw.top_pin_title,
    top_pin_image: kw.top_pin_image ? (sanitizeKeywordWireUrl(toSafePrimitiveString(kw.top_pin_image)) || '') : kw.top_pin_image
  };
  if (kw.metadata !== undefined && kw.metadata !== null) {
    out.metadata = sanitizeKeywordMetadataUrls(kw.metadata);
  }
  if (Array.isArray(kw.popular_pins)) {
    out.popular_pins = sanitizePopularPinsList(kw.popular_pins);
  }
  if (Array.isArray(kw.tags)) {
    const tagsDecoded = already || isWireDecoded(kw.tags);
    out.tags = markWireDecoded(kw.tags.map((t) => (typeof t === 'string' ? decodeWireTextOnce(t, tagsDecoded) : t)));
  }
  if (Array.isArray(kw.folders)) {
    out.folders = kw.folders.map((f) => (f && typeof f === 'object'
      ? { ...f, name: f.name != null ? decodeWireTextOnce(f.name, already || isWireDecoded(f)) : f.name }
      : f));
  }
  return markWireDecoded(out);
}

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

export async function listKeywords(sql, { search = '', limit = 1000, offset = 0, folderId = null, workspaceId = null } = {}) {
  const lim = Math.max(1, Math.min(Number.isNaN(Number(limit)) ? 1000 : Number(limit), 1000));
  const off = Math.max(0, Number.isNaN(Number(offset)) ? 0 : Number(offset));
  const fId = (folderId !== null && folderId !== undefined && !Number.isNaN(Number(folderId))) ? Number(folderId) : null;
  const parsedWs = (workspaceId !== null && workspaceId !== undefined && workspaceId !== '') ? Number(workspaceId) : null;
  const wid = (parsedWs !== null && Number.isSafeInteger(parsedWs) && parsedWs > 0) ? parsedWs : null;
  const pattern = search ? `%${escapeSqlWildcards(search.toLowerCase().trim())}%` : null;

  const rows = await sql`
    WITH paged_keywords AS (
      SELECT
        id, keyword, category, target_pin_count, refresh_interval_hours,
        last_crawled_at, top_pin_id, top_pin_title, top_pin_image,
        avg_daily_velocity, is_active, tags,
        (COALESCE(metadata, '{}'::jsonb) - 'last_dropped_pins' - 'popular_pins') AS metadata,
        created_at, updated_at, crawl_pages_limit, inspection_mode, canonical_keyword
      FROM tracked_keywords
      WHERE (${pattern}::text IS NULL OR LOWER(keyword) LIKE ${pattern} ESCAPE '\\')
        AND (
          (${wid}::int IS NOT NULL AND EXISTS (
            SELECT 1
            FROM keyword_folder_items kfi_ws
            JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
            WHERE kfi_ws.keyword_id = tracked_keywords.id
              AND kf_ws.workspace_id = ${wid}::int
              AND (${fId}::int IS NULL OR kfi_ws.folder_id = ${fId}::int)
          ))
          OR (${wid}::int = 1 AND ${fId}::int IS NULL AND NOT EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = tracked_keywords.id
          ))
          OR (${wid}::int IS NULL AND (${fId}::int IS NULL OR id IN (
            SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fId}::int
          )))
        )
      ORDER BY created_at DESC
      LIMIT ${lim} OFFSET ${off}
    ),
    pin_counts AS (
      SELECT ksp.keyword_id, COUNT(*)::int AS cnt
      FROM keyword_serp_positions ksp
      WHERE ksp.keyword_id IN (SELECT id FROM paged_keywords)
        AND ksp.is_displaced = FALSE
        AND ksp.rank_position IS NOT NULL
        AND ksp.rank_position >= 1
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = COALESCE(${wid}::int, 1)
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
      GROUP BY ksp.keyword_id
    ),
    displaced_pin_counts AS (
      SELECT ksp.keyword_id, COUNT(*)::int AS cnt
      FROM keyword_serp_positions ksp
      WHERE ksp.keyword_id IN (SELECT id FROM paged_keywords)
        AND ksp.is_displaced = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = COALESCE(${wid}::int, 1)
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
      GROUP BY ksp.keyword_id
    ),
    folder_map AS (
      SELECT
        kfi.keyword_id,
        json_agg(json_build_object('id', f.id, 'name', f.name, 'color', f.color)) AS folders
      FROM keyword_folder_items kfi
      JOIN keyword_folders f ON f.id = kfi.folder_id
      WHERE kfi.keyword_id IN (SELECT id FROM paged_keywords)
        AND (${wid}::int IS NULL OR f.workspace_id = ${wid}::int)
      GROUP BY kfi.keyword_id
    )
    SELECT
      pk.*,
      COALESCE(pc.cnt, 0)::int AS active_pins_count,
      COALESCE(dpc.cnt, 0)::int AS displaced_pins_count,
      COALESCE(pc.cnt, 0)::int AS snapshots_count,
      (COALESCE(pc.cnt, 0) + COALESCE(dpc.cnt, 0))::int AS total_pins_count,
      COALESCE(fm.folders, '[]'::json) AS folders
    FROM paged_keywords pk
    LEFT JOIN pin_counts pc ON pc.keyword_id = pk.id
    LEFT JOIN displaced_pin_counts dpc ON dpc.keyword_id = pk.id
    LEFT JOIN folder_map fm ON fm.keyword_id = pk.id
    ORDER BY pk.created_at DESC;
  `;
  return (rows || []).map(sanitizeKeywordSummaryRow);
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
    WHERE ksp.keyword_id = ${kid}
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
  try {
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
  } catch (err) {
    console.warn('[!] getKeywordGuides fallback:', err.message);
    return [];
  }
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
      SELECT id, keyword, category, is_active, last_crawled_at, updated_at, target_pin_count, crawl_pages_limit, avg_daily_velocity, metadata
      FROM tracked_keywords
      WHERE id = ${kid};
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
      WHERE ksp.keyword_id = ${kid}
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
      WHERE keyword_id = ${kid}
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
