/**
 * src/modules/keywords/serp-dossier-list.mjs
 *
 * Workspace-scoped Keyword List, SERP Read-Row Sanitization, Domain-Dossier Flag Stamping,
 * Lean Expansion Taxonomy Enrichment, and Core Anchor Aggregation (`< 360 LOC`, 0 SCCs).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded, sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { slimSerpPinMetadata, sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import { resolveTombstonedStatus } from './displaced-helpers.mjs';
import { getLeanInterestTaxonomyCacheEntries, isPgProgrammingError } from './trends-cache.mjs';
import { sanitizePopularPinsList } from './trends-popular-pins.mjs';

export function sanitizeKeywordSummaryRow(kw) {
  if (!kw || typeof kw !== 'object') return kw;
  const already = isWireDecoded(kw);
  const out = {
    ...kw,
    ...(kw.keyword != null ? { keyword: decodeWireTextOnce(kw.keyword, already) } : {}),
    ...(kw.category != null ? { category: decodeWireTextOnce(kw.category, already) } : {}),
    top_pin_title: kw.top_pin_title != null ? decodeWireTextOnce(kw.top_pin_title, already) : kw.top_pin_title,
    top_pin_image: kw.top_pin_image ? (sanitizeHttpUrl(toSafePrimitiveString(kw.top_pin_image)) || '') : kw.top_pin_image
  };
  if (kw.metadata !== undefined && kw.metadata !== null) {
    out.metadata = sanitizeWireMetadata(kw.metadata);
  }
  if (Array.isArray(kw.popular_pins)) {
    out.popular_pins = sanitizePopularPinsList(kw.popular_pins, { term: out.keyword || kw.keyword || '' });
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

export async function listKeywords(sql, { search = '', limit = 1000, offset = 0, folderId = null, workspaceId = null } = {}) {
  const lim = Math.max(1, Math.min(Number.isNaN(Number(limit)) ? 1000 : Number(limit), 1000));
  const off = Math.max(0, Number.isNaN(Number(offset)) ? 0 : Number(offset));
  const fId = (folderId !== null && folderId !== undefined && !Number.isNaN(Number(folderId))) ? Number(folderId) : null;
  const parsedWs = (workspaceId !== null && workspaceId !== undefined && workspaceId !== '') ? Number(workspaceId) : null;
  let effectiveWid = (parsedWs !== null && Number.isSafeInteger(parsedWs) && parsedWs > 0) ? parsedWs : null;
  const pattern = search ? `%${escapeSqlWildcards(search.toLowerCase().trim())}%` : null;

  if (effectiveWid === null && fId !== null) {
    const [folderRow] = await sql`SELECT workspace_id::int AS workspace_id FROM keyword_folders WHERE id = ${fId} LIMIT 1;`;
    if (!folderRow?.workspace_id) return [];
    effectiveWid = Number(folderRow.workspace_id);
  }

  const hasWs = effectiveWid !== null;
  const pagedWhereWsSql = hasWs
    ? sql`AND (
        EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_ws
          JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
          WHERE kfi_ws.keyword_id = tk.id AND kfi_ws.workspace_id = ${effectiveWid}
            AND kf_ws.workspace_id = ${effectiveWid} AND (${fId}::int IS NULL OR kfi_ws.folder_id = ${fId}::int)
        )
        OR (${fId}::int IS NULL AND EXISTS (
          SELECT 1 FROM workspace_keywords wk_ws
          WHERE wk_ws.keyword_id = tk.id AND wk_ws.workspace_id = ${effectiveWid}
        ))
      )`
    : sql``;
  const countExprSql = hasWs ? sql`COUNT(*)::int` : sql`COUNT(DISTINCT ksp.pin_id)::int`;
  const kspWsFilterSql = hasWs ? sql`ksp.workspace_id = ${effectiveWid} AND ` : sql``;
  const kipWsMatchSql = hasWs ? sql`kip.workspace_id = ${effectiveWid}` : sql`kip.workspace_id = ksp.workspace_id`;
  const folderMapWsSql = hasWs ? sql`AND kfi.workspace_id = ${effectiveWid} AND f.workspace_id = ${effectiveWid}` : sql``;
  const cfgWsSql = hasWs ? sql`AND kfi_q.workspace_id = ${effectiveWid} AND kf_q.workspace_id = ${effectiveWid}` : sql``;

  const selectColsSql = hasWs
    ? sql`
        pk.id, pk.keyword, pk.category,
        pk.interest_id, pk.search_volume, pk.seo_breadcrumbs, pk.taxonomy_checked_at,
        COALESCE(cfg.top_n, ws.default_serp_top_n, 25)::int AS target_pin_count,
        wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at, wk.last_crawl_status,
        wk.top_pin_id, wk.top_pin_title, wk.top_pin_image,
        COALESCE(cfg.is_active, wk.is_active, TRUE) AS is_active,
        '[]'::jsonb AS tags,
        (COALESCE(wk.metadata, pk.tk_metadata, '{}'::jsonb) - 'last_dropped_pins' - 'popular_pins') AS metadata,
        pk.created_at,
        COALESCE(wk.updated_at, pk.tk_updated_at) AS updated_at`
    : sql`
        pk.id, pk.keyword, pk.category,
        COALESCE(cfg.top_n, 25)::int AS target_pin_count,
        wk_agg.last_crawled_at, wk_agg.top_pin_id, wk_agg.top_pin_title, wk_agg.top_pin_image,
        COALESCE(cfg.is_active, wk_agg.is_active, TRUE) AS is_active,
        '[]'::jsonb AS tags,
        (COALESCE(pk.tk_metadata, '{}'::jsonb) - 'last_dropped_pins' - 'popular_pins') AS metadata,
        pk.created_at,
        COALESCE(wk_agg.updated_at, pk.tk_updated_at) AS updated_at`;

  const wkJoinSql = hasWs
    ? sql`
        LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${effectiveWid} AND wk.keyword_id = pk.id
        LEFT JOIN workspace_settings ws ON ws.workspace_id = ${effectiveWid}`
    : sql`
        LEFT JOIN LATERAL (
          SELECT
            MAX(wk.last_crawled_at) AS last_crawled_at, MAX(wk.updated_at) AS updated_at, BOOL_OR(wk.is_active) AS is_active,
            (ARRAY_AGG(wk.top_pin_id ORDER BY wk.last_crawled_at DESC NULLS LAST, wk.workspace_id ASC))[1] AS top_pin_id,
            (ARRAY_AGG(wk.top_pin_title ORDER BY wk.last_crawled_at DESC NULLS LAST, wk.workspace_id ASC))[1] AS top_pin_title,
            (ARRAY_AGG(wk.top_pin_image ORDER BY wk.last_crawled_at DESC NULLS LAST, wk.workspace_id ASC))[1] AS top_pin_image
          FROM workspace_keywords wk WHERE wk.keyword_id = pk.id
        ) wk_agg ON TRUE`;

  const rows = await sql`
    WITH paged_keywords AS (
      SELECT tk.id, tk.keyword, tk.category, tk.interest_id, tk.search_volume, tk.seo_breadcrumbs, tk.taxonomy_checked_at, tk.metadata AS tk_metadata, tk.created_at, tk.updated_at AS tk_updated_at, tk.canonical_keyword
      FROM tracked_keywords tk
      WHERE (${pattern}::text IS NULL OR LOWER(tk.keyword) LIKE ${pattern} ESCAPE '\\')
        ${pagedWhereWsSql}
      ORDER BY tk.created_at DESC
      LIMIT ${lim} OFFSET ${off}
    ),
    pin_counts AS (
      SELECT ksp.keyword_id, ${countExprSql} AS cnt
      FROM keyword_serp_positions ksp
      WHERE ${kspWsFilterSql}ksp.keyword_id IN (SELECT id FROM paged_keywords)
        AND ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE ${kipWsMatchSql} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      GROUP BY ksp.keyword_id
    ),
    displaced_pin_counts AS (
      SELECT ksp.keyword_id, ${countExprSql} AS cnt
      FROM keyword_serp_positions ksp
      WHERE ${kspWsFilterSql}ksp.keyword_id IN (SELECT id FROM paged_keywords)
        AND ksp.is_displaced = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE ${kipWsMatchSql} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      GROUP BY ksp.keyword_id
    ),
    folder_map AS (
      SELECT kfi.keyword_id, json_agg(json_build_object('id', f.id, 'name', f.name, 'color', f.color)) AS folders
      FROM keyword_folder_items kfi
      JOIN keyword_folders f ON f.id = kfi.folder_id
      WHERE kfi.keyword_id IN (SELECT id FROM paged_keywords) ${folderMapWsSql}
      GROUP BY kfi.keyword_id
    )
    SELECT
      ${selectColsSql},
      pk.canonical_keyword,
      COALESCE(pc.cnt, 0)::int AS active_pins_count,
      COALESCE(dpc.cnt, 0)::int AS displaced_pins_count,
      COALESCE(pc.cnt, 0)::int AS snapshots_count,
      (COALESCE(pc.cnt, 0) + COALESCE(dpc.cnt, 0))::int AS total_pins_count,
      COALESCE(fm.folders, '[]'::json) AS folders
    FROM paged_keywords pk
    ${wkJoinSql}
    LEFT JOIN LATERAL (
      SELECT MAX(COALESCE(kfi_q.serp_top_n, kf_q.serp_top_n)) AS top_n, BOOL_OR(kfi_q.is_active) AS is_active
      FROM keyword_folder_items kfi_q
      JOIN keyword_folders kf_q ON kf_q.id = kfi_q.folder_id
      WHERE kfi_q.keyword_id = pk.id ${cfgWsSql}
    ) cfg ON TRUE
    LEFT JOIN pin_counts pc ON pc.keyword_id = pk.id
    LEFT JOIN displaced_pin_counts dpc ON dpc.keyword_id = pk.id
    LEFT JOIN folder_map fm ON fm.keyword_id = pk.id
    ORDER BY pk.created_at DESC;
  `;
  return (rows || []).map(sanitizeKeywordSummaryRow);
}

export function sanitizeSerpReadRow(p, { slimMetadata = false } = {}) {
  if (!p || typeof p !== 'object') return p;
  const isDeleted = isPinTombstoned(p);
  const deletedStatus = isDeleted ? resolveTombstonedStatus(p) : null;
  if (!isWireDecoded(p)) {
    p.destination_url = sanitizeHttpUrl(toSafePrimitiveString(p.destination_url));
    p.image_url = sanitizeHttpUrl(toSafePrimitiveString(p.image_url));
    for (const k of ['title', 'board_name', 'description', 'seo_alt_text', 'alt_text']) {
      if (p[k] != null) p[k] = decodeHtmlEntities(p[k]);
    }
    if (Array.isArray(p.visual_annotations)) p.visual_annotations = sanitizeVisualAnnotationsWire(p.visual_annotations);
    if (Array.isArray(p.annotations)) p.annotations = sanitizeVisualAnnotationsWire(p.annotations);
  }
  p.is_deleted = isDeleted;
  p.deleted_status = deletedStatus;
  p.guest_seen_count = Number(p.guest_seen_count || 0);
  for (const k of ['guest_rank_position', 'prev_guest_rank_position', 'last_known_guest_rank', 'rank_position', 'prev_rank_position', 'last_known_rank']) {
    p[k] = p[k] != null ? Number(p[k]) : null;
  }
  if (isDeleted) {
    p.daily_save_velocity = null;
    p.daily_repin_velocity = null;
    p.delta_saves_24h = null;
    p.delta_repins_24h = null;
    if ('calculated_daily_velocity' in p) p.calculated_daily_velocity = null;
  } else {
    p.daily_save_velocity = p.daily_save_velocity != null ? Number(p.daily_save_velocity) : null;
    p.daily_repin_velocity = p.daily_repin_velocity != null ? Number(p.daily_repin_velocity) : null;
  }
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
  if (isDeleted) {
    const baseMeta = (p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata)) ? p.metadata : {};
    p.metadata = markWireDecoded({ ...baseMeta, is_deleted: true, deleted_status: deletedStatus });
  }
  return markWireDecoded(p);
}

export async function stampPinDomainDossierFlags(sql, wid, pinGroups) {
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

function extractLeanCacheScalars(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.mapped === false) {
    return { searchVolume: null, interestId: null, ideaUrl: null };
  }
  const rawVol = payload.search_volume !== undefined ? payload.search_volume : payload.internal_search_count;
  const parsedVol = (rawVol !== null && rawVol !== undefined && !(typeof rawVol === 'string' && rawVol.trim() === '') && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0)
    ? Math.round(Number(rawVol))
    : null;
  const searchVolume = (parsedVol === 0 && payload.has_explicit_volume !== true) ? null : parsedVol;
  const rawId = toSafePrimitiveString(payload.interest_id || payload.id || '').trim();
  const interestId = rawId && rawId !== '0' ? rawId : null;
  const rawCanonical = sanitizeHttpUrl(toSafePrimitiveString(payload.canonical_url || payload.idea_url || ''), { pinterestBase: true });
  const ideaUrl = (rawCanonical && /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i.test(rawCanonical))
    ? rawCanonical
    : null;
  return { searchVolume, interestId, ideaUrl };
}

export async function enrichKeywordExpansionsLean(sql, { keyword = null, rawExpansions = [] } = {}) {
  const list = Array.isArray(rawExpansions) ? rawExpansions : [];
  const seedSlug = slugifyInterestTerm(keyword?.keyword || '');
  const expSlugs = list.map((exp) => slugifyInterestTerm(exp?.expanded_term || exp?.display_label || ''));
  const lookupSlugs = Array.from(new Set([seedSlug, ...expSlugs].filter(Boolean)));
  const taxonomyMap = lookupSlugs.length > 0
    ? await getLeanInterestTaxonomyCacheEntries(sql, lookupSlugs, { country: 'US' })
    : new Map();

  let maxUpdatedMs = 0;
  const trackTs = (val) => {
    if (!val) return;
    const ms = val instanceof Date ? val.getTime() : Date.parse(val);
    if (Number.isFinite(ms) && ms > maxUpdatedMs) maxUpdatedMs = ms;
  };
  trackTs(keyword?.taxonomy_checked_at);
  for (const entry of taxonomyMap.values()) trackTs(entry?.updated_at);

  const expansions = list.map((exp, idx) => {
    if (!exp || typeof exp !== 'object') return exp;
    const slug = expSlugs[idx];
    const cached = slug ? extractLeanCacheScalars(taxonomyMap.get(slug)?.payload) : null;
    const hasVol = exp.search_volume !== null && exp.search_volume !== undefined && exp.search_volume !== '' && Number.isFinite(Number(exp.search_volume));
    return {
      ...exp,
      search_volume: hasVol ? Number(exp.search_volume) : (cached?.searchVolume ?? null),
      interest_id: exp.interest_id || cached?.interestId || null,
      idea_url: exp.idea_url || cached?.ideaUrl || null
    };
  });

  return { expansions, taxonomyUpdatedAt: maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null };
}

export function computeSerpCoreAnchors(pins = []) {
  const counts = new Map();
  for (const p of (Array.isArray(pins) ? pins : [])) {
    const raw = p?.metadata?.visual_annotations || p?.annotations || p?.visual_annotations || [];
    if (!Array.isArray(raw)) continue;
    const seenForPin = new Set();
    for (const t of raw) {
      const str = typeof t === 'string' ? t.trim() : toSafePrimitiveString(t?.name || t?.label || t?.term || '').trim();
      if (str && str.length >= 2) {
        const lower = str.toLowerCase();
        if (!seenForPin.has(lower)) {
          seenForPin.add(lower);
          counts.set(lower, (counts.get(lower) || 0) + 1);
        }
      }
    }
  }
  return Array.from(counts.entries())
    .filter(([, count]) => count >= 3)
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count);
}
