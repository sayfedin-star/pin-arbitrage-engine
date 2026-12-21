/**
 * Server-Driven Campaign Overview Filter, Sort, Pagination & Lean Wire Projection
 * (`src/modules/keywords/folders-crossover-query.mjs`)
 *
 * Pure Layer-4 helper (< 400 LOC) slicing a cached base campaign snapshot in < 2ms
 * while enforcing the strict < 65 KiB wire budget for standard 25-pin pages.
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { normalizeTagLemma, normTagText, expandNormalizedTagVariants } from './folders-crossover-helpers.mjs';

const VALID_CROSSOVER_WINDOWS = Object.freeze(['24h', '3d', 'all']);
const VALID_CROSSOVER_SORTS = Object.freeze([
  'velocity_desc', 'repins_24h_desc', 'saves_desc', 'saves_asc',
  'pin_age_asc', 'pin_age_desc', 'folder_age_desc', 'folder_age_asc',
  'rank_asc', 'overlap_desc', 'title_asc'
]);

const SCOPE_ALIASES = Object.freeze({
  all: 'all',
  active: 'active_only', active_only: 'active_only',
  vault: 'vault_only', vault_only: 'vault_only', displaced: 'vault_only', displaced_vault: 'vault_only',
  tracked: 'tracked_only', tracked_only: 'tracked_only',
  super: 'super_only', super_only: 'super_only',
  newborn: 'newborn_only', newborn_only: 'newborn_only',
  related: 'related_only', related_only: 'related_only'
});

const SCOPE_PREDICATES = Object.freeze({
  active_only: (p) => Boolean(p.has_active_rank) && !p.is_deleted,
  vault_only: (p) => !p.has_active_rank && Boolean(p.has_vault_rank),
  tracked_only: (p) => !p.has_active_rank && !p.has_vault_rank && Boolean(p.is_tracked_pin),
  super_only: (p) => Boolean(p.is_super_pin) || (p.overlap_count || 0) >= 2,
  newborn_only: (p) => Boolean(p.is_newborn_tracked),
  related_only: (p) => Array.isArray(p.tracked_sources) && p.tracked_sources.includes('related')
});

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 100;
const MAX_WIRE_TAGS = 9;
const MAX_WIRE_RANKINGS = 8;
const MAX_WIRE_RANKINGS_PAGE50 = 4;

function getParam(src, key) {
  if (!src) return undefined;
  if (typeof src.get === 'function') {
    const v = src.get(key);
    return v === null ? undefined : v;
  }
  return src[key];
}

function parseBoolParam(raw) {
  if (raw === true || raw === 1) return true;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'yes';
  }
  return false;
}

function parsePositiveIntOrDefault(raw, fallback, { min = 1, max = 100000 } = {}) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, n);
}

/**
 * Parses and strictly validates Campaign Overview GET query parameters.
 * Rejects retired (`5d`, `7d`, `10d`, `15d`, `30d`) or unknown `window` values with HTTP 400.
 */
export function parseCrossoverQueryOptions(rawParams = {}) {
  const rawWindow = getParam(rawParams, 'window');
  const winStr = (rawWindow === undefined || rawWindow === null || String(rawWindow).trim() === '')
    ? '24h'
    : String(rawWindow).trim().toLowerCase();
  if (!VALID_CROSSOVER_WINDOWS.includes(winStr)) {
    throw createHttpError(400, `Invalid window "${String(rawWindow)}". Allowed values: ${VALID_CROSSOVER_WINDOWS.join(', ')}.`, {
      code: 'BAD_REQUEST'
    });
  }

  const rawScope = String(getParam(rawParams, 'scope') ?? getParam(rawParams, 'keyword') ?? 'all').trim();
  const lowerScope = rawScope.toLowerCase();
  const scope = lowerScope ? (SCOPE_ALIASES[lowerScope] || rawScope) : 'all';

  const rawSort = String(getParam(rawParams, 'sort') ?? getParam(rawParams, 'sort_by') ?? 'velocity_desc').trim().toLowerCase();
  const sort = VALID_CROSSOVER_SORTS.includes(rawSort) ? rawSort : 'velocity_desc';

  const page = parsePositiveIntOrDefault(getParam(rawParams, 'page'), 1, { min: 1, max: 10000 });
  const rawPageSize = getParam(rawParams, 'page_size') ?? getParam(rawParams, 'pageSize') ?? getParam(rawParams, 'limit');
  const pageSize = parsePositiveIntOrDefault(rawPageSize, DEFAULT_PAGE_SIZE, { min: 1, max: MAX_PAGE_SIZE });
  const q = String(getParam(rawParams, 'q') ?? getParam(rawParams, 'search') ?? '').trim();

  const rawTagParam = getParam(rawParams, 'tag') ?? getParam(rawParams, 'tags');
  const tags = Array.isArray(rawTagParam)
    ? rawTagParam.map((t) => String(t || '').trim()).filter(Boolean)
    : String(rawTagParam || '').split(/[|,]+/).map((t) => t.trim()).filter(Boolean);
  const tagMode = String(getParam(rawParams, 'tag_mode') ?? getParam(rawParams, 'tagMode') ?? 'anchors').trim().toLowerCase() || 'anchors';

  const entityType = String(getParam(rawParams, 'entity_type') ?? '').trim().toLowerCase();
  const entityValue = String(getParam(rawParams, 'entity_value') ?? '').trim();
  const domain = String(getParam(rawParams, 'domain') ?? (entityType === 'domain' ? entityValue : '')).trim().toLowerCase();
  const creator = String(getParam(rawParams, 'creator') ?? (entityType === 'creator' ? entityValue : '')).replace(/^@+/, '').trim().toLowerCase();

  const surging24h = parseBoolParam(getParam(rawParams, 'surging_24h') ?? getParam(rawParams, 'only_surging_24h'));
  const fresh14d = parseBoolParam(getParam(rawParams, 'fresh_14d') ?? getParam(rawParams, 'fresh') ?? getParam(rawParams, 'only_fresh_rockets'));
  const youngDomains = parseBoolParam(getParam(rawParams, 'young_domains') ?? getParam(rawParams, 'baby_domains') ?? getParam(rawParams, 'only_breakout_baby_domains'));
  const linkless = parseBoolParam(getParam(rawParams, 'linkless') ?? getParam(rawParams, 'vacuum') ?? getParam(rawParams, 'only_vacuum_pins'));

  const cacheSuffix = [
    `w=${winStr}`, `sc=${scope.toLowerCase()}`, `so=${sort}`, `p=${page}`, `ps=${pageSize}`,
    `q=${q.toLowerCase()}`, `t=${tags.map((x) => x.toLowerCase()).sort().join(',')}`,
    `tm=${tagMode}`, `d=${domain}`, `c=${creator}`,
    `f=${surging24h ? 1 : 0}${fresh14d ? 1 : 0}${youngDomains ? 1 : 0}${linkless ? 1 : 0}`
  ].join('|');

  return {
    window: winStr, scope, sort, page, pageSize, q, tags, tagMode,
    domain, creator, surging24h, fresh14d, youngDomains, linkless, cacheSuffix
  };
}

function vaLabel(va) {
  return (typeof va === 'object' && va !== null)
    ? String(va.name || va.tag || va.label || va.term || '').trim()
    : String(va || '').trim();
}

function buildNormalizedTagSet(pin) {
  const out = new Set();
  for (const va of (Array.isArray(pin?.visual_annotations) ? pin.visual_annotations : [])) {
    for (const v of expandNormalizedTagVariants(vaLabel(va))) out.add(v);
  }
  return out;
}

function pinMatchesTags(pin, reqTags, tagMode) {
  if (!reqTags.length) return true;
  const pinTags = buildNormalizedTagSet(pin);
  if (tagMode === 'modifiers' || tagMode === 'guided') {
    const blob = ` ${Array.from(pinTags).join('  ')}  ${normTagText(pin.title)}  ${normTagText(pin.seo_title)} `;
    return reqTags.every((raw) => {
      const t = normTagText(raw);
      if (!t) return true;
      const lem = normalizeTagLemma(t);
      return blob.includes(` ${t} `) || Boolean(lem && blob.includes(` ${lem} `));
    });
  }
  return reqTags.every((raw) => {
    const variants = expandNormalizedTagVariants(raw);
    return variants.length === 0 || variants.some((v) => pinTags.has(v));
  });
}

function getPinWindowMetric(pin, win, isRepins = false) {
  if (!pin) return null;
  if (win === 'all') {
    const v = Number(isRepins ? pin.repin_count : pin.save_count);
    return Number.isFinite(v) ? Math.max(0, Math.round(v)) : null;
  }
  const raw = isRepins
    ? (win === '3d' ? pin.repins_gains_3d : (pin.delta_repins_24h ?? pin.daily_repin_velocity))
    : (win === '3d' ? pin.gains_3d : (pin.effective_velocity ?? pin.delta_saves_24h ?? pin.daily_save_velocity));
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function cmpDescNullable(aVal, bVal) {
  const aNull = aVal === null || aVal === undefined || !Number.isFinite(aVal);
  const bNull = bVal === null || bVal === undefined || !Number.isFinite(bVal);
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  return bVal - aVal;
}

function buildPinComparator(sort, win) {
  const cmpId = (a, b) => String(a.pin_id).localeCompare(String(b.pin_id));
  switch (sort) {
    case 'velocity_desc':
      return (a, b) => cmpDescNullable(getPinWindowMetric(a, win, false), getPinWindowMetric(b, win, false)) || ((b.save_count || 0) - (a.save_count || 0)) || cmpId(a, b);
    case 'repins_24h_desc':
      return (a, b) => cmpDescNullable(getPinWindowMetric(a, win, true), getPinWindowMetric(b, win, true)) || ((b.repin_count || 0) - (a.repin_count || 0));
    case 'saves_desc':
      return (a, b) => ((b.save_count || 0) - (a.save_count || 0)) || cmpId(a, b);
    case 'saves_asc':
      return (a, b) => ((a.save_count || 0) - (b.save_count || 0)) || cmpId(a, b);
    case 'pin_age_asc':
      return (a, b) => (a.pin_age_days != null ? Number(a.pin_age_days) : Infinity) - (b.pin_age_days != null ? Number(b.pin_age_days) : Infinity);
    case 'pin_age_desc':
      return (a, b) => (b.pin_age_days != null ? Number(b.pin_age_days) : -Infinity) - (a.pin_age_days != null ? Number(a.pin_age_days) : -Infinity);
    case 'folder_age_desc':
      return (a, b) => (b.folder_age_days ?? -1) - (a.folder_age_days ?? -1);
    case 'folder_age_asc':
      return (a, b) => (a.folder_age_days ?? Number.MAX_SAFE_INTEGER) - (b.folder_age_days ?? Number.MAX_SAFE_INTEGER);
    case 'rank_asc':
      return (a, b) => (a.min_rank ?? 9999) - (b.min_rank ?? 9999) || ((b.save_count || 0) - (a.save_count || 0));
    case 'overlap_desc':
      return (a, b) => ((b.overlap_count || 0) - (a.overlap_count || 0)) || cmpDescNullable(getPinWindowMetric(a, win, false), getPinWindowMetric(b, win, false));
    case 'title_asc':
      return (a, b) => String(a.title || '').localeCompare(String(b.title || ''));
    default:
      return null;
  }
}

function projectLeanOverviewPin(pin, maxWireRankings = MAX_WIRE_RANKINGS) {
  const rawVas = Array.isArray(pin.visual_annotations) ? pin.visual_annotations : [];
  const cleanTags = [];
  const seenTags = new Set();
  for (let i = 0; i < rawVas.length; i++) {
    const lbl = vaLabel(rawVas[i]);
    if (!lbl) continue;
    const low = lbl.toLowerCase();
    if (seenTags.has(low)) continue;
    seenTags.add(low);
    if (cleanTags.length < MAX_WIRE_TAGS) cleanTags.push(lbl);
  }
  const rawRankings = Array.isArray(pin.rankings) ? pin.rankings : [];
  const leanRankings = rawRankings.slice(0, maxWireRankings).map((r) => {
    const disp = Boolean(r.is_displaced);
    return {
      ...(r.keyword_id != null ? { keyword_id: r.keyword_id } : {}),
      keyword: r.keyword || '',
      ...(!disp && r.rank_position != null ? { rank_position: r.rank_position } : {}),
      ...(!disp && r.guest_rank_position != null ? { guest_rank_position: r.guest_rank_position } : {}),
      ...(disp ? {
        is_displaced: true,
        ...(r.last_known_rank != null ? { last_known_rank: r.last_known_rank } : {}),
        ...(r.last_known_guest_rank != null ? { last_known_guest_rank: r.last_known_guest_rank } : {}),
        ...(r.displaced_origin ? { displaced_origin: r.displaced_origin } : {})
      } : {})
    };
  });
  const rawTitle = String(pin.title || '');
  const title = rawTitle.length > 140 ? `${rawTitle.slice(0, 137)}...` : rawTitle;
  const attr = pin.creator_attribution;
  const hasNotableAttr = Boolean(attr && (attr.has_creator_studio || attr.profile_status === 'personal' || attr.profile_status === 'removed_404'));
  const surfaces = Array.isArray(pin.surfaces) ? pin.surfaces : [];
  const trackedSources = Array.isArray(pin.tracked_sources) ? pin.tracked_sources : [];

  return {
    pin_id: pin.pin_id,
    title,
    ...(pin.image_url ? { image_url: pin.image_url } : {}),
    ...(pin.domain ? { domain: pin.domain } : {}),
    ...(pin.is_linkless ? { is_linkless: true } : {}),
    ...(pin.is_deleted ? { is_deleted: true, ...(pin.deleted_status ? { deleted_status: pin.deleted_status } : {}) } : {}),
    ...(pin.save_count != null ? { save_count: pin.save_count } : {}),
    ...(pin.repin_count != null ? { repin_count: pin.repin_count } : {}),
    ...(pin.daily_save_velocity != null ? { daily_save_velocity: pin.daily_save_velocity } : {}),
    ...(pin.effective_velocity != null && pin.effective_velocity !== pin.daily_save_velocity ? { effective_velocity: pin.effective_velocity } : {}),
    ...(pin.delta_saves_24h != null && pin.delta_saves_24h !== pin.daily_save_velocity ? { delta_saves_24h: pin.delta_saves_24h } : {}),
    ...(pin.delta_repins_24h != null ? { delta_repins_24h: pin.delta_repins_24h } : {}),
    ...(pin.daily_repin_velocity != null && pin.daily_repin_velocity !== pin.delta_repins_24h ? { daily_repin_velocity: pin.daily_repin_velocity } : {}),
    ...(pin.gains_3d != null ? { gains_3d: pin.gains_3d } : {}),
    ...(pin.repins_gains_3d != null ? { repins_gains_3d: pin.repins_gains_3d } : {}),
    ...(pin.is_day1_blocked ? { is_day1_blocked: true } : {}),
    ...(pin.pin_age_days != null ? { pin_age_days: pin.pin_age_days } : {}),
    ...(pin.creator_username ? { creator_username: pin.creator_username } : {}),
    ...(hasNotableAttr ? { creator_attribution: { has_creator_studio: Boolean(attr.has_creator_studio), ...(attr.profile_status && attr.profile_status !== 'active' ? { profile_status: attr.profile_status } : {}) } } : {}),
    ...(pin.creation_method ? { creation_method: pin.creation_method } : {}),
    ...(pin.is_breakout_baby_domain ? { is_breakout_baby_domain: true } : {}),
    ...(pin.is_vacuum_pin ? { is_vacuum_pin: true } : {}),
    ...(pin.has_active_rank ? { has_active_rank: true } : {}),
    ...(pin.has_vault_rank ? { has_vault_rank: true } : {}),
    ...(pin.is_super_pin ? { is_super_pin: true } : {}),
    ...(pin.is_tracked_pin ? { is_tracked_pin: true } : {}),
    ...(pin.is_newborn_tracked ? { is_newborn_tracked: true } : {}),
    ...(pin.can_remove_tracked ? { can_remove_tracked: true } : {}),
    ...(trackedSources.length > 0 ? { tracked_sources: trackedSources } : {}),
    ...(surfaces.length > 0 ? { surfaces } : {}),
    ...(pin.is_repin ? { is_repin: true } : {}),
    ...(pin.newborn_seed_query ? { newborn_seed_query: pin.newborn_seed_query } : {}),
    ...(Number(pin.overlap_count || 0) > 0 ? { overlap_count: Number(pin.overlap_count), overlap_percentage: Number(pin.overlap_percentage || 0) } : {}),
    ...(pin.min_rank != null ? { min_rank: pin.min_rank } : {}),
    rankings: leanRankings,
    ...(rawRankings.length > maxWireRankings ? { rankings_total: rawRankings.length } : {}),
    visual_annotations: cleanTags,
    ...(seenTags.size > MAX_WIRE_TAGS ? { visual_annotations_total: seenTags.size } : {})
  };
}

function projectLeanWireFolder(folder) {
  if (!folder || typeof folder !== 'object') return folder;
  const { metadata: rawMeta, items: _dropItems, ...rest } = folder;
  const meta = (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) ? rawMeta : {};
  const leanMeta = {};
  for (const k of ['status', 'taxonomy_refresh_days', 'taxonomy_last_synced_at', 'taxonomy_scope_include_related', 'serp_top_n_inherited', 'pause_crawlers', 'block_fleet']) {
    if (meta[k] !== undefined) leanMeta[k] = meta[k];
  }
  return {
    ...rest,
    ...(rest.effective_taxonomy_scope_include_related !== undefined
      ? { effective_taxonomy_scope_include_related: rest.effective_taxonomy_scope_include_related }
      : {}),
    metadata: leanMeta
  };
}

/**
 * Filters, sorts, paginates, and lean-projects a cached base campaign crossover snapshot.
 */
export function sliceFolderCrossoverResponse(baseSnapshot, rawQueryOpts = {}) {
  const opts = rawQueryOpts && rawQueryOpts.cacheSuffix
    ? rawQueryOpts
    : parseCrossoverQueryOptions(rawQueryOpts);

  if (baseSnapshot?._sql_paginated === true) {
    const sqlPins = Array.isArray(baseSnapshot.all_pins) ? baseSnapshot.all_pins : [];
    const totalFiltered = Math.max(sqlPins.length, Number(baseSnapshot._sql_filtered_total ?? sqlPins.length));
    const totalPages = Math.max(1, Math.ceil(totalFiltered / opts.pageSize));
    const effectivePage = Math.min(Math.max(1, opts.page), totalPages);
    const maxWireRankings = opts.pageSize > 25 ? MAX_WIRE_RANKINGS_PAGE50 : MAX_WIRE_RANKINGS;
    const pagePins = sqlPins.slice(0, opts.pageSize).map((p) => projectLeanOverviewPin(p, maxWireRankings));
    return {
      _crossover_schema_v: baseSnapshot?._crossover_schema_v || 10,
      ...(baseSnapshot?.degraded ? { degraded: true } : {}),
      ...(baseSnapshot?.cooldown_cached ? { cooldown_cached: true } : {}),
      folder: projectLeanWireFolder(baseSnapshot?.folder),
      summary: baseSnapshot?.summary,
      window: opts.window,
      filters: {
        scope: opts.scope, sort: opts.sort, q: opts.q, tags: opts.tags, tag_mode: opts.tagMode,
        domain: opts.domain, creator: opts.creator, surging_24h: opts.surging24h,
        fresh_14d: opts.fresh14d, young_domains: opts.youngDomains, linkless: opts.linkless
      },
      pagination: {
        page: effectivePage, page_size: opts.pageSize, total: totalFiltered,
        total_filtered: totalFiltered, total_pages: totalPages,
        has_prev: effectivePage > 1, has_next: effectivePage < totalPages
      },
      all_pins: pagePins,
      has_super_pins: Boolean(baseSnapshot?.has_super_pins),
      top_creators: Array.isArray(baseSnapshot?.top_creators) ? baseSnapshot.top_creators : []
    };
  }

  let filtered = Array.isArray(baseSnapshot?.all_pins) ? baseSnapshot.all_pins : [];

  // 1. Scope selector (7 fixed scopes + dynamic individual campaign keyword)
  if (SCOPE_PREDICATES[opts.scope]) {
    filtered = filtered.filter(SCOPE_PREDICATES[opts.scope]);
  } else if (opts.scope !== 'all') {
    const targetKw = opts.scope.toLowerCase().trim();
    filtered = filtered.filter((p) =>
      (p.rankings || []).some((r) => String(r?.keyword || '').toLowerCase().trim() === targetKw)
      || String(p.newborn_seed_query || '').toLowerCase().trim() === targetKw
    );
  }

  // 2. Entity & visual tag/pattern filters (matched against FULL annotations before wire truncation)
  if (opts.domain) filtered = filtered.filter((p) => String(p.domain || '').toLowerCase().includes(opts.domain));
  if (opts.creator) filtered = filtered.filter((p) => String(p.creator_username || 'anonymous').toLowerCase() === opts.creator);
  if (opts.tags.length > 0) filtered = filtered.filter((p) => pinMatchesTags(p, opts.tags, opts.tagMode));

  // 3. Combinable 4 quick-signal toggles
  const isSurging = (p) => Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0;
  if (opts.surging24h) filtered = filtered.filter(isSurging);
  if (opts.fresh14d) filtered = filtered.filter((p) => p.pin_age_days != null && Number(p.pin_age_days) <= 14 && isSurging(p));
  if (opts.youngDomains) filtered = filtered.filter((p) => Boolean(p.is_breakout_baby_domain));
  if (opts.linkless) filtered = filtered.filter((p) => Boolean(p.is_vacuum_pin));

  // 4. Debounced text/ID/URL/@creator/tag search
  if (opts.q) {
    const qLower = opts.q.toLowerCase();
    const qNoAt = qLower.replace(/^@+/, '');
    const extractedId = qLower.match(/(\d{10,30})/)?.[1] || '';
    filtered = filtered.filter((p) =>
      String(p.pin_id || '').toLowerCase().includes(qLower)
      || (extractedId && String(p.pin_id || '') === extractedId)
      || String(p.title || '').toLowerCase().includes(qLower)
      || String(p.domain || '').toLowerCase().includes(qLower)
      || String(p.creator_username || '').toLowerCase().includes(qNoAt || qLower)
      || String(p.newborn_seed_query || '').toLowerCase().includes(qLower)
      || (p.rankings || []).some((r) => String(r?.keyword || '').toLowerCase().includes(qLower))
      || (p.visual_annotations || []).some((va) => vaLabel(va).toLowerCase().includes(qLower))
    );
  }

  // 5. Full-universe sorting + Pagination + Lean Wire Projection (< 65 KiB for 25-pin page)
  const sorted = filtered.slice();
  const cmp = buildPinComparator(opts.sort, opts.window);
  if (cmp) sorted.sort(cmp);

  const totalFiltered = sorted.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / opts.pageSize));
  const effectivePage = Math.min(Math.max(1, opts.page), totalPages);
  const startIdx = (effectivePage - 1) * opts.pageSize;
  const maxWireRankings = opts.pageSize > 25 ? MAX_WIRE_RANKINGS_PAGE50 : MAX_WIRE_RANKINGS;
  const pagePins = sorted.slice(startIdx, startIdx + opts.pageSize).map((p) => projectLeanOverviewPin(p, maxWireRankings));

  return {
    _crossover_schema_v: baseSnapshot?._crossover_schema_v || 10,
    ...(baseSnapshot?.degraded ? { degraded: true } : {}),
    ...(baseSnapshot?.cooldown_cached ? { cooldown_cached: true } : {}),
    folder: projectLeanWireFolder(baseSnapshot?.folder),
    summary: baseSnapshot?.summary,
    window: opts.window,
    filters: {
      scope: opts.scope, sort: opts.sort, q: opts.q, tags: opts.tags, tag_mode: opts.tagMode,
      domain: opts.domain, creator: opts.creator, surging_24h: opts.surging24h,
      fresh_14d: opts.fresh14d, young_domains: opts.youngDomains, linkless: opts.linkless
    },
    pagination: {
      page: effectivePage, page_size: opts.pageSize, total: totalFiltered,
      total_filtered: totalFiltered, total_pages: totalPages,
      has_prev: effectivePage > 1, has_next: effectivePage < totalPages
    },
    all_pins: pagePins,
    has_super_pins: Boolean(baseSnapshot?.has_super_pins),
    top_creators: Array.isArray(baseSnapshot?.top_creators) ? baseSnapshot.top_creators : []
  };
}
