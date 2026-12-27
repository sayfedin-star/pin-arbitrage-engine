/**
 * src/modules/keywords/serp-dossier-list.mjs
 *
 * Workspace-scoped Keyword List, SERP Read-Row Sanitization, Domain-Dossier Flag Stamping,
 * Lean Expansion Taxonomy Enrichment, and Core Anchor Aggregation (`< 360 LOC`, 0 SCCs).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { interestSlugPgExprSql, normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded, sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { slimSerpPinMetadata, sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import { resolveTombstonedStatus } from './displaced-helpers.mjs';
import { getLeanInterestTaxonomyCacheEntries } from './trends-cache.mjs';
import { sanitizePopularPinsList } from './trends-popular-pins.mjs';
import {
  buildKeywordsFilteredScopeCteSql,
  buildKeywordsOrderSql,
  buildKeywordsScopeSqlParts,
  buildKeywordsSetBasedPinCountsCtesSql,
  getCachedKeywordsScopePinKpis
} from './serp-dossier-kpi-sql.mjs';

export function sanitizeKeywordSummaryRow(kw) {
  if (!kw || typeof kw !== 'object') return kw;
  const already = isWireDecoded(kw);
  const out = {
    ...kw,
    ...(kw.keyword != null ? { keyword: decodeWireTextOnce(kw.keyword, already) } : {}),
    ...(kw.category != null ? { category: decodeWireTextOnce(kw.category, already) } : {}),
    ...(kw.search_volume !== undefined ? { search_volume: toNullableNumber(kw.search_volume) } : {}),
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

export async function listKeywords(sql, {
  search = '', limit = 1000, offset = 0, folderId = null, workspaceId = null,
  status = 'ALL', sort = 'created_desc', fields = '', includeMeta = false, bypassCache = false
} = {}) {
  const lim = Math.max(1, Math.min(Number.isNaN(Number(limit)) ? 1000 : Number(limit), 1000));
  const off = Math.max(0, Number.isNaN(Number(offset)) ? 0 : Number(offset));
  const fId = (folderId !== null && folderId !== undefined && !Number.isNaN(Number(folderId))) ? Number(folderId) : null;
  const parsedWs = (workspaceId !== null && workspaceId !== undefined && workspaceId !== '') ? Number(workspaceId) : null;
  let effectiveWid = (parsedWs !== null && Number.isSafeInteger(parsedWs) && parsedWs > 0) ? parsedWs : null;
  const pattern = search ? `%${escapeSqlWildcards(search.toLowerCase().trim())}%` : null;
  const rawStatus = String(status || 'ALL').trim().toUpperCase();
  const statusFilter = (rawStatus === 'ACTIVE' || rawStatus === 'PAUSED') ? rawStatus : 'ALL';
  const rawSort = String(sort || 'created_desc').trim().toLowerCase();
  const sortMode = ['total_pins', 'created_desc', 'created_asc', 'crawled', 'name'].includes(rawSort) ? rawSort : 'created_desc';
  const isSlim = String(fields || '').trim().toLowerCase() === 'slim';

  if (effectiveWid === null && fId !== null) {
    const [folderRow] = await sql`SELECT workspace_id::int AS workspace_id FROM keyword_folders WHERE id = ${fId} LIMIT 1;`;
    if (!folderRow?.workspace_id) {
      return includeMeta
        ? { keywords: [], total: 0, active_count: 0, paused_count: 0, total_monitored_pins: 0, total_active_pins: 0, total_displaced_pins: 0, has_more: false }
        : [];
    }
    effectiveWid = Number(folderRow.workspace_id);
  }

  const hasWs = effectiveWid !== null;
  const scopeArgs = { effectiveWid, hasWs, folderId: fId, pattern, statusFilter };
  const scopeParts = buildKeywordsScopeSqlParts(sql, scopeArgs);
  const {
    countActiveSql, countDispSql, kspWsFilterSql, kipWsMatchSql,
    folderMapWsSql, statusCondSql
  } = scopeParts;

  const pkSlugSql = interestSlugPgExprSql(sql, 'pk.keyword');
  const pitMappedIdSql = sql`CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' THEN pit.interest_id ELSE NULL END`;
  const pitMappedVolSql = sql`CASE WHEN pit.mapped = TRUE AND pit.search_volume IS NOT NULL AND (pit.search_volume > 0 OR pit.has_explicit_volume = TRUE) THEN pit.search_volume ELSE NULL END`;
  const pitMappedCrumbsSql = isSlim
    ? sql`'[]'::jsonb`
    : sql`CASE
        WHEN jsonb_typeof(pk.seo_breadcrumbs) = 'array' AND jsonb_array_length(pk.seo_breadcrumbs) > 0 THEN pk.seo_breadcrumbs
        WHEN pit.mapped = TRUE AND jsonb_typeof(pit.breadcrumbs) = 'array' AND jsonb_array_length(pit.breadcrumbs) > 0 THEN pit.breadcrumbs
        ELSE COALESCE(pk.seo_breadcrumbs, '[]'::jsonb)
      END`;
  const taxColsSql = sql`
        COALESCE(${pitMappedIdSql}, pk.interest_id) AS interest_id,
        COALESCE(${pitMappedVolSql}, pk.search_volume) AS search_volume,
        ${pitMappedCrumbsSql} AS seo_breadcrumbs,
        GREATEST(pk.taxonomy_checked_at, pit.updated_at) AS taxonomy_checked_at,
        CASE
          WHEN (${pitMappedIdSql}) IS NOT NULL OR pk.interest_id IS NOT NULL
            OR (${pitMappedVolSql}) IS NOT NULL OR pk.search_volume IS NOT NULL
            OR (jsonb_typeof(pk.seo_breadcrumbs) = 'array' AND jsonb_array_length(pk.seo_breadcrumbs) > 0)
            THEN 'mapped'
          WHEN pit.mapped = FALSE OR pk.taxonomy_checked_at IS NOT NULL THEN 'unmapped'
          ELSE 'pending'
        END AS taxonomy_status`;

  const selectColsSql = hasWs
    ? sql`
        pk.id, pk.keyword, pk.category,
        ${taxColsSql},
        COALESCE(pk.cfg_top_n, ws.default_serp_top_n, 25)::int AS target_pin_count,
        pk.eff_last_crawled_at AS last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at, wk.last_crawl_status,
        wk.top_pin_id, wk.top_pin_title, wk.top_pin_image,
        pk.eff_is_active AS is_active,
        '[]'::jsonb AS tags,
        ${isSlim ? sql`'{}'::jsonb AS metadata` : sql`(COALESCE(wk.metadata, pk.tk_metadata, '{}'::jsonb) - 'last_dropped_pins' - 'popular_pins') AS metadata`},
        pk.created_at,
        COALESCE(wk.updated_at, pk.tk_updated_at) AS updated_at`
    : sql`
        pk.id, pk.keyword, pk.category,
        ${taxColsSql},
        COALESCE(pk.cfg_top_n, 25)::int AS target_pin_count,
        pk.eff_last_crawled_at AS last_crawled_at, wk_agg.top_pin_id, wk_agg.top_pin_title, wk_agg.top_pin_image,
        pk.eff_is_active AS is_active,
        '[]'::jsonb AS tags,
        ${isSlim ? sql`'{}'::jsonb AS metadata` : sql`(COALESCE(pk.tk_metadata, '{}'::jsonb) - 'last_dropped_pins' - 'popular_pins') AS metadata`},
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

  const { orderInnerSql, orderOuterSql } = buildKeywordsOrderSql(sql, sortMode);
  const kcLateralSql = sql`
    LEFT JOIN LATERAL (
      SELECT ${countActiveSql} AS active_cnt, ${countDispSql} AS displaced_cnt
      FROM keyword_serp_positions ksp
      WHERE ${kspWsFilterSql}ksp.keyword_id = sf.id
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE ${kipWsMatchSql} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
    ) kc ON TRUE`;
  const prePagePinCountsCtesSql = sortMode === 'total_pins'
    ? buildKeywordsSetBasedPinCountsCtesSql(sql, { effectiveWid, hasWs })
    : sql``;
  const pagedCteSql = sortMode === 'total_pins'
    ? sql`
        SELECT sf.*, COALESCE(kc.active_cnt, 0)::int AS active_cnt, COALESCE(kc.displaced_cnt, 0)::int AS displaced_cnt
        FROM filtered_sf sf
        LEFT JOIN kw_pin_counts kc ON kc.keyword_id = sf.id
        ORDER BY ${orderInnerSql}
        LIMIT ${lim} OFFSET ${off}`
    : sql`
        SELECT sf.*, COALESCE(kc.active_cnt, 0)::int AS active_cnt, COALESCE(kc.displaced_cnt, 0)::int AS displaced_cnt
        FROM (SELECT sf.* FROM filtered_sf sf ORDER BY ${orderInnerSql} LIMIT ${lim} OFFSET ${off}) sf
        ${kcLateralSql}`;
  const rows = await sql`
    WITH ${buildKeywordsFilteredScopeCteSql(sql, scopeArgs, scopeParts, { includeKeywordCols: true })},
    filtered_sf AS (
      SELECT fk.*, COUNT(*) OVER()::int AS _total_count
      FROM scoped_kw_candidates fk
      WHERE ${statusCondSql}
    ),
    ${prePagePinCountsCtesSql}
    paged_keywords AS (${pagedCteSql}),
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
      pk.active_cnt AS active_pins_count,
      pk.displaced_cnt AS displaced_pins_count,
      pk.active_cnt AS snapshots_count,
      (pk.active_cnt + pk.displaced_cnt)::int AS total_pins_count,
      COALESCE(fm.folders, '[]'::json) AS folders,
      pk._total_count, pk._active_count, pk._paused_count
    FROM paged_keywords pk
    ${wkJoinSql}
    LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = 'US' AND pit.slug = ${pkSlugSql}
    LEFT JOIN folder_map fm ON fm.keyword_id = pk.id
    ORDER BY ${orderOuterSql};
  `;
  const rawList = Array.isArray(rows) ? rows : [];
  let total = rawList.length > 0 && rawList[0]?._total_count != null ? Number(rawList[0]._total_count) : rawList.length;
  let activeCount = rawList.length > 0 && rawList[0]?._active_count != null ? Number(rawList[0]._active_count) : null;
  let pausedCount = rawList.length > 0 && rawList[0]?._paused_count != null ? Number(rawList[0]._paused_count) : null;
  if (includeMeta && rawList.length === 0 && off > 0) {
    const [cntRow] = await sql`
      WITH ${buildKeywordsFilteredScopeCteSql(sql, scopeArgs, scopeParts)}
      SELECT COUNT(*) FILTER (WHERE ${statusCondSql})::int AS total,
             COUNT(*) FILTER (WHERE fk.eff_is_active = TRUE)::int AS active_count,
             COUNT(*) FILTER (WHERE fk.eff_is_active = FALSE)::int AS paused_count
      FROM scoped_kw_candidates fk;
    `;
    total = Number(cntRow?.total || 0);
    if (cntRow?.active_count != null) activeCount = Number(cntRow.active_count);
    if (cntRow?.paused_count != null) pausedCount = Number(cntRow.paused_count);
  }
  const cleanKeywords = rawList.map((r) => {
    const row = sanitizeKeywordSummaryRow(r);
    if (row && typeof row === 'object') {
      delete row._total_count;
      delete row._active_count;
      delete row._paused_count;
      if (!row.taxonomy_status) {
        const hasMapped = Boolean(
          row.interest_id
          || (Array.isArray(row.seo_breadcrumbs) && row.seo_breadcrumbs.length > 0)
          || (row.search_volume != null && Number.isFinite(Number(row.search_volume)) && Number(row.search_volume) >= 0)
        );
        row.taxonomy_status = hasMapped ? 'mapped' : (row.taxonomy_checked_at != null ? 'unmapped' : 'pending');
      }
      if (isSlim) {
        if (typeof row.top_pin_title === 'string' && row.top_pin_title.length > 90) row.top_pin_title = row.top_pin_title.slice(0, 89) + '…';
        row.metadata = {};
        row.seo_breadcrumbs = [];
      }
    }
    return row;
  });
  if (!includeMeta) return cleanKeywords;
  const scopeKpis = total > 0
    ? await getCachedKeywordsScopePinKpis(sql, scopeArgs, scopeParts, { bypassCache })
    : { total_monitored_pins: 0, total_active_pins: 0, total_displaced_pins: 0 };
  const pageActive = cleanKeywords.reduce((s, k) => s + Number(k?.active_pins_count || 0), 0);
  const pageDisplaced = cleanKeywords.reduce((s, k) => s + Number(k?.displaced_pins_count || 0), 0);
  return {
    keywords: cleanKeywords,
    total,
    active_count: activeCount,
    paused_count: pausedCount,
    total_active_pins: scopeKpis ? scopeKpis.total_active_pins : pageActive,
    total_displaced_pins: scopeKpis ? scopeKpis.total_displaced_pins : pageDisplaced,
    total_monitored_pins: scopeKpis ? scopeKpis.total_monitored_pins : (pageActive + pageDisplaced),
    has_more: (off + cleanKeywords.length) < total
  };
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
  for (const k of ['save_count', 'current_saves', 'repin_count', 'current_repins', 'comment_count', 'current_comments', 'share_count', 'current_shares', 'vacuum_opportunity_score', 'pin_age_days']) {
    if (k in p) p[k] = toNullableNumber(p[k]);
  }
  if (isDeleted) {
    p.daily_save_velocity = null;
    p.daily_repin_velocity = null;
    p.delta_saves_24h = null;
    p.delta_repins_24h = null;
    if ('calculated_daily_velocity' in p) p.calculated_daily_velocity = null;
  } else {
    p.daily_save_velocity = toNullableNumber(p.daily_save_velocity);
    p.daily_repin_velocity = toNullableNumber(p.daily_repin_velocity);
    if ('delta_saves_24h' in p) p.delta_saves_24h = toNullableNumber(p.delta_saves_24h);
    if ('delta_repins_24h' in p) p.delta_repins_24h = toNullableNumber(p.delta_repins_24h);
    if ('calculated_daily_velocity' in p) p.calculated_daily_velocity = toNullableNumber(p.calculated_daily_velocity);
  }
  p.serp_presence = p.serp_presence || (
    p.rank_position != null && p.guest_rank_position != null ? 'dual'
      : (p.rank_position != null ? 'auth_only'
        : (p.guest_rank_position != null ? 'guest_only'
          : (p.is_displaced === false ? 'grace' : 'displaced')))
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
        .catch((err) => { if (isFatalPgSqlError(err)) throw err; return new Set(); })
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
  const interestId = normalizePinterestInterestId(payload.interest_id ?? payload.id);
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
