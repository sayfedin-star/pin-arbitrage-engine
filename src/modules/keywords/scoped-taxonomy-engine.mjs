/**
 * src/modules/keywords/scoped-taxonomy-engine.mjs
 *
 * Unified Scoped Taxonomy Cache Orchestrator & 1:1 Pin Inspector Engine (`< 310 LOC`, 0 SCCs)
 * powering BOTH Campaign Taxonomy and Single-Keyword Taxonomy.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { STANDALONE_TREE_KEY, matchesTaxonomyBranch } from '../../domain/taxonomy-tree.mjs';
import { parseStrictPositiveInt, toNullableNumber } from '../../lib/validators.mjs';
import { enforceTaxonomyRoomWireBudget } from '../../lib/wire-budget-compactors.mjs';
import {
  scopedTaxonomyCache,
  scopedTaxonomyPinsCache
} from '../../lib/cache-registry.mjs';
import { createHttpError, safeWaitUntil } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId, resolveVerifiedFolder } from '../workspaces/context.mjs';
import { assertKeywordInWorkspace } from './displaced-and-tombstones.mjs';
import {
  CANONICAL_TAXONOMY_SURFACES,
  normalizeTaxonomySurfaceParam,
  parseOptionalTaxonomyBool
} from './taxonomy-sql-shared.mjs';
import { intersectSortedIndexLists, normalizeTreeParam } from './campaign-taxonomy-helpers.mjs';
import {
  queryScopedKeywordsAndPivots,
  queryScopedTaxonomyMatchingPins,
  formatScopedTaxonomyPinCard
} from './scoped-taxonomy-sql.mjs';
import { sliceMasterDetailTaxonomyStudioTabs } from './campaign-taxonomy-studio-payload.mjs';
import {
  buildScopedBaseCacheKey,
  resolveScopedTaxonomyConfig,
  buildLinkedQueriesForKeyword,
  computeScopedTaxonomyBaseState
} from './scoped-taxonomy-compute.mjs';

const VALID_PINS_SORTS = new Set(['velocity', 'saves', 'age']);
const VALID_PINS_MODES = new Set(['all', 'tags', 'any', 'modifier', 'zero_annotations', 'unmapped']);
const CAMPAIGN_TAXONOMY_TTL_MS = 10 * 60 * 1000;
const CAMPAIGN_TAXONOMY_STALE_MS = 30 * 60 * 1000;
const KEYWORD_TAXONOMY_TTL_MS = 5 * 60 * 1000;
const KEYWORD_TAXONOMY_STALE_MS = 15 * 60 * 1000;

function resolveValidatedIncludeRelatedParam(raw) {
  const parsed = parseOptionalTaxonomyBool(raw);
  if (!parsed.valid) {
    throw createHttpError(400, `Invalid include_related value "${raw}". Allowed: true, false, 1, 0.`, { code: 'BAD_REQUEST' });
  }
  return parsed.value;
}

function assertValidSurfaceParam(surface) {
  const norm = normalizeTaxonomySurfaceParam(surface);
  if (!norm.valid) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${CANONICAL_TAXONOMY_SURFACES.join(', ')}`, { code: 'BAD_REQUEST' });
  }
  return norm.surface;
}

function getScopeCacheTiming(scope) {
  return scope === 'keyword'
    ? { ttlMs: KEYWORD_TAXONOMY_TTL_MS, staleMs: KEYWORD_TAXONOMY_STALE_MS }
    : { ttlMs: CAMPAIGN_TAXONOMY_TTL_MS, staleMs: CAMPAIGN_TAXONOMY_STALE_MS };
}

function buildTaxonomySwrOptions({ scope, forceRefresh = false, label = 'taxonomy' }) {
  const { ttlMs, staleMs } = getScopeCacheTiming(scope);
  const storeCtx = globalThis.__requestContextStorage?.getStore?.()?.ctx || null;
  return {
    forceRefresh: Boolean(forceRefresh),
    ttlMs,
    staleMs,
    onBackgroundPromise: (p) => safeWaitUntil(storeCtx, () => p, `scopedTaxonomySwr:${label}`),
    onSwrError: (err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[scoped-taxonomy] SWR refresh warning (${label}):`, err?.message || err);
    }
  };
}

function scheduleTaxonomyBaseWarmup(sql, { cacheKey, scope, label, loader }) {
  if (!sql || typeof sql !== 'function') return;
  if (typeof sql.savepoint === 'function' && typeof sql.begin !== 'function') return;
  const storeCtx = globalThis.__requestContextStorage?.getStore?.()?.ctx || null;
  if (!storeCtx || typeof storeCtx.waitUntil !== 'function') return;
  if (scopedTaxonomyCache.has(cacheKey) || scopedTaxonomyCache.inflight.has(cacheKey)) return;
  const { ttlMs, staleMs } = getScopeCacheTiming(scope);
  safeWaitUntil(storeCtx, async () => {
    try {
      await scopedTaxonomyCache.getOrFetch(cacheKey, loader, { ttlMs, staleMs });
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[scoped-taxonomy] Warm-up warning (${label}):`, err?.message || err);
    }
  }, `scopedTaxonomyWarmup:${label}`);
}

async function resolveScopeTarget(sql, { scope, folderId, keywordId, workspaceId, verifiedFolder }) {
  const isCamp = scope === 'campaign';
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  let fid = null; let kid = null; let folderRow = null;
  if (isCamp) {
    fid = Number(folderId);
    folderRow = await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  } else {
    kid = parseStrictPositiveInt(keywordId);
    if (!kid) throw createHttpError(400, 'Valid positive integer keywordId is required.', { code: 'BAD_REQUEST' });
    await assertKeywordInWorkspace(sql, kid, wid);
    if (verifiedFolder) folderRow = verifiedFolder;
    else if (folderId !== null && folderId !== undefined && folderId !== '') {
      const optFid = parseStrictPositiveInt(folderId);
      if (!optFid) throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
      folderRow = await resolveVerifiedFolder(sql, optFid, wid, null);
    }
  }
  return { isCamp, wid, fid, kid, folderRow };
}

const cmpPinIdAsc = (a, b) => (a.pin_id < b.pin_id ? -1 : (a.pin_id > b.pin_id ? 1 : 0));
const createdMsOrNegInf = (r) => {
  const v = r.created_at_pinterest;
  const t = v instanceof Date ? v.getTime() : (v ? Date.parse(v) : NaN);
  return Number.isFinite(t) ? t : -Infinity;
};
const cmpCreatedDesc = (a, b) => { const ta = createdMsOrNegInf(a); const tb = createdMsOrNegInf(b); return ta === tb ? 0 : (tb > ta ? 1 : -1); };
const cmpSavesDesc = (a, b) => (b.save_count ?? -1) - (a.save_count ?? -1);

/** 1:1 cold-SQL tie-breaker parity: `saves` -> saves, created, pin_id; `age` -> created, saves, pin_id. */
function sortPinRecordsInMemory(records, sort) {
  const arr = [...records];
  if (sort === 'saves') {
    arr.sort((a, b) => cmpSavesDesc(a, b) || cmpCreatedDesc(a, b) || cmpPinIdAsc(a, b));
  } else if (sort === 'age') {
    arr.sort((a, b) => cmpCreatedDesc(a, b) || cmpSavesDesc(a, b) || cmpPinIdAsc(a, b));
  } else {
    arr.sort((a, b) => ((b.daily_save_velocity ?? -1) - (a.daily_save_velocity ?? -1)) || cmpSavesDesc(a, b) || cmpPinIdAsc(a, b));
  }
  return arr;
}

function recordHasPhrase(rec, needle) {
  if (rec._titleSlug && `-${rec._titleSlug}-`.includes(needle)) return true;
  const sl = Array.isArray(rec._slugs) ? rec._slugs : [];
  for (let k = 0; k < sl.length; k++) if (`-${sl[k]}-`.includes(needle)) return true;
  return false;
}

/** OR-union across modifier slugs; per slug: token posting-list intersection (1-token exact) + `-ms-` verification. */
function matchModifierPinsFromTokenIndex(baseState, queryTags) {
  const { pinRecords } = baseState;
  const tokIdx = baseState.tokenToPinIdxs instanceof Map ? baseState.tokenToPinIdxs : null;
  const hits = new Set();
  for (const ms of queryTags) {
    const toks = String(ms || '').split('-').filter(Boolean);
    if (toks.length === 0) continue;
    let cands = null;
    if (tokIdx) {
      const lists = [];
      for (const tok of toks) { const l = tokIdx.get(tok); if (!l) { lists.length = 0; break; } lists.push(l); }
      if (lists.length === 0) continue;
      cands = lists.length === 1 ? lists[0] : intersectSortedIndexLists(lists);
    }
    const exact = Boolean(tokIdx) && toks.length === 1 && toks[0] === ms;
    const needle = `-${ms}-`;
    const total = cands ? cands.length : pinRecords.length;
    for (let k = 0; k < total; k++) {
      const idx = cands ? cands[k] : k;
      const rec = pinRecords[idx];
      if (!rec?.pin_id || hits.has(idx)) continue;
      if (exact || recordHasPhrase(rec, needle)) hits.add(idx);
    }
  }
  return Array.from(hits).sort((a, b) => a - b).map((idx) => pinRecords[idx]);
}

function matchPinsFromCachedIndex(baseState, { queryTags, queryMode, isZeroAnnMode }) {
  const { slugToPinIdxs, pinRecords, zeroAnnotationPinIdxs } = baseState;
  if (isZeroAnnMode) return zeroAnnotationPinIdxs.map((idx) => pinRecords[idx]).filter(Boolean);
  if (!queryTags || queryTags.length === 0) return pinRecords.filter((rec) => rec && rec.pin_id);
  if (queryMode === 'modifier') return matchModifierPinsFromTokenIndex(baseState, queryTags);
  if (queryMode === 'any') {
    const unionIdxs = new Set();
    for (const sl of queryTags) {
      const list = slugToPinIdxs.get(sl);
      if (list) for (let k = 0; k < list.length; k++) unionIdxs.add(list[k]);
    }
    const out = [];
    for (const idx of unionIdxs) if (pinRecords[idx]?.pin_id) out.push(pinRecords[idx]);
    return out;
  }
  // Exact ALL-SLUGS intersection against server-cached normalized `slugToPinIdxs` index (1:1 parity!)
  const lists = [];
  for (const sl of queryTags) {
    const arr = slugToPinIdxs.get(sl);
    if (!arr || arr.length === 0) return [];
    lists.push(arr);
  }
  return intersectSortedIndexLists(lists).map((idx) => pinRecords[idx]).filter((r) => r && r.pin_id);
}

export async function getScopedTaxonomyIntelligence(sql, {
  scope = 'campaign', folderId = null, keywordId = null, workspaceId = DEFAULT_WORKSPACE_ID,
  surface = 'all', includeRelated = null, tree = '', q = '',
  tab = '', tabPage = 1, tabLimit = 25, tabSort = '', pairsMode = 'pairs',
  refresh = false, verifiedFolder = null
} = {}) {
  const { isCamp, wid, fid, kid, folderRow } = await resolveScopeTarget(sql, { scope, folderId, keywordId, workspaceId, verifiedFolder });
  const cleanSurface = assertValidSurfaceParam(surface);
  const explicitRel = resolveValidatedIncludeRelatedParam(includeRelated);
  const scopeCfg = await resolveScopedTaxonomyConfig(sql, { wid, folderRow, explicitIncludeRelated: explicitRel });
  const cacheKey = buildScopedBaseCacheKey({ scope, wid, fid, kid, cleanSurface, includeRelated: scopeCfg.includeRelated });

  const baseState = await scopedTaxonomyCache.getOrFetch(
    cacheKey,
    async () => await computeScopedTaxonomyBaseState(sql, {
      scope, fid, kid, wid, cleanSurface, includeRelated: scopeCfg.includeRelated, folderRow, scopeCfg
    }),
    buildTaxonomySwrOptions({ scope, forceRefresh: refresh, label: `${scope}:${fid ?? kid}:${cleanSurface}` })
  );

  const allCacheKey = cleanSurface !== 'all'
    ? buildScopedBaseCacheKey({ scope, wid, fid, kid, cleanSurface: 'all', includeRelated: scopeCfg.includeRelated })
    : null;

  if (allCacheKey && !refresh) {
    scheduleTaxonomyBaseWarmup(sql, {
      cacheKey: allCacheKey,
      scope,
      label: `${scope}:${fid ?? kid}:all`,
      loader: async () => await computeScopedTaxonomyBaseState(sql, {
        scope, fid, kid, wid, cleanSurface: 'all', includeRelated: scopeCfg.includeRelated, folderRow, scopeCfg
      })
    });
  }

  const tabs = sliceMasterDetailTaxonomyStudioTabs(baseState.studioFull, {
    tree, q, tab, tabPage, tabLimit, tabSort, pairsMode
  });

  const liveAllTotalSlugs = (isCamp && allCacheKey)
    ? scopedTaxonomyCache.get(allCacheKey)?.telemetry?.campaign_total_unique_slugs
    : null;
  const telemetry = {
    ...baseState.telemetry,
    ...(Number.isInteger(liveAllTotalSlugs) && liveAllTotalSlugs >= 0
      ? { campaign_total_unique_slugs: liveAllTotalSlugs }
      : {}),
    include_related_source: scopeCfg.includeRelatedSource
  };

  const wirePayload = {
    success: true,
    ...(isCamp ? { folder_id: fid } : { keyword_id: kid }),
    workspace_id: wid,
    surface: cleanSurface,
    include_related: baseState.include_related,
    include_related_source: scopeCfg.includeRelatedSource,
    surface_counts: baseState.surface_counts,
    ...(isCamp ? {} : { summary: baseState.summary }),
    telemetry,
    category_capsules: baseState.category_capsules,
    tabs,
    ...(isCamp ? {} : { last_updated_at: baseState.last_updated_at })
  };
  return enforceTaxonomyRoomWireBudget(wirePayload, { tab, pairsMode });
}

function dedupPinRecordsByImageSignature(records) {
  const list = Array.isArray(records) ? records : [];
  if (list.length <= 1) return list;
  const seen = new Set();
  const out = [];
  for (const r of list) {
    const pid = String(r?.pin_id || '').trim();
    const rawSig = r?.image_signature != null ? String(r.image_signature).trim().toLowerCase() : '';
    const key = rawSig || pid;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(r);
  }
  return out;
}

export async function getScopedTaxonomyPins(sql, {
  scope = 'campaign', folderId = null, keywordId = null, workspaceId = DEFAULT_WORKSPACE_ID,
  surface = 'all', includeRelated = null, tags = [], tree = '', branch = '', standalone = false,
  term = '', mode = 'all', page = 1, limit = null, offset = null, sort = 'velocity',
  refresh = false, verifiedFolder = null
} = {}) {
  const { isCamp, wid, fid, kid, folderRow } = await resolveScopeTarget(sql, { scope, folderId, keywordId, workspaceId, verifiedFolder });
  const cleanSurface = assertValidSurfaceParam(surface);
  const explicitRel = resolveValidatedIncludeRelatedParam(includeRelated);
  const scopeCfg = await resolveScopedTaxonomyConfig(sql, { wid, folderRow, explicitIncludeRelated: explicitRel });
  const effRel = scopeCfg.includeRelated;
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || (isCamp ? 48 : 24)));
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeOffset = offset !== null && offset !== undefined && offset !== ''
    ? Math.max(0, Number.parseInt(offset, 10) || 0)
    : (safePage - 1) * safeLimit;
  const cleanSort = VALID_PINS_SORTS.has(String(sort || '').trim().toLowerCase()) ? String(sort).trim().toLowerCase() : 'velocity';
  const cleanMode = VALID_PINS_MODES.has(String(mode || '').trim().toLowerCase()) ? String(mode).trim().toLowerCase() : 'all';

  const rawTags = Array.isArray(tags) ? tags : String(tags || '').split(/[|,]+/).map((s) => s.trim()).filter(Boolean);
  const rawCleanTags = rawTags.map((t) => toSafePrimitiveString(t).trim()).filter(Boolean).slice(0, 12);
  const cleanTags = rawCleanTags.map((t) => decodeHtmlEntities(t).trim()).filter(Boolean);
  const rawCleanTerm = toSafePrimitiveString(term || '').trim();
  const tagSlugs = rawCleanTags.map((t) => slugifyInterestTerm(t)).filter(Boolean);
  const termSlug = rawCleanTerm ? slugifyInterestTerm(rawCleanTerm) : '';
  const isStandaloneReq = standalone === true || String(standalone || '').trim().toLowerCase() === 'true' || String(standalone || '').trim() === '1';
  const cleanTree = isStandaloneReq ? STANDALONE_TREE_KEY : normalizeTreeParam(branch || tree);
  const isZeroAnnMode = cleanMode === 'zero_annotations';
  const isUnmappedMode = !isZeroAnnMode && (cleanMode === 'unmapped' || cleanTree === '__unmapped_emerging__');
  const isTreeMode = Boolean(!isZeroAnnMode && !isUnmappedMode && cleanTree && rawCleanTags.length === 0 && !rawCleanTerm);

  const filterKey = isZeroAnnMode ? 'zero_annotations'
    : (isUnmappedMode ? 'unmapped'
      : (rawCleanTags.length > 0 ? `tags:${cleanMode}:${[...tagSlugs].sort().join(',')}`
        : (rawCleanTerm ? `term:${cleanMode}:${termSlug}` : (isTreeMode ? `tree:${cleanTree.toLowerCase()}` : 'all'))));
  const baseCacheKey = buildScopedBaseCacheKey({ scope, wid, fid, kid, cleanSurface, includeRelated: effRel });
  const pinsCacheKey = isCamp
    ? `ws:${wid}:folder:${fid}:taxpins:${cleanSurface}:rel:${effRel ? 1 : 0}:${filterKey}:s:${cleanSort}:p:${safePage}:l:${safeLimit}`
    : `ws:${wid}:kw:${kid}:taxpins:${cleanSurface}:rel:${effRel ? 1 : 0}:${filterKey}:s:${cleanSort}:l:${safeLimit}:o:${safeOffset}`;

  const wrapResult = (pins, total, outMode) => (isCamp
    ? { success: true, folder_id: fid, workspace_id: wid, surface: cleanSurface, include_related: effRel, ...(cleanTree ? { tree: cleanTree } : {}), tags: cleanTags, mode: outMode, sort: cleanSort, total, page: safePage, limit: safeLimit, total_pages: Math.max(1, Math.ceil(total / safeLimit)), pins }
    : { success: true, keyword_id: kid, surface: cleanSurface, include_related: effRel, mode: outMode, total, limit: safeLimit, offset: safeOffset, pins });

  return await scopedTaxonomyPinsCache.getOrFetch(pinsCacheKey, async () => {
    let cachedBase = !refresh ? scopedTaxonomyCache.get(baseCacheKey) : null;
    if (!cachedBase && (isUnmappedMode || isTreeMode)) {
      cachedBase = await scopedTaxonomyCache.getOrFetch(
        baseCacheKey,
        async () => await computeScopedTaxonomyBaseState(sql, {
          scope, fid, kid, wid, cleanSurface, includeRelated: effRel, folderRow, scopeCfg
        }),
        buildTaxonomySwrOptions({ scope, forceRefresh: refresh, label: `${scope}:${fid ?? kid}:${cleanSurface}:base` })
      );
    }

    let queryTags = tagSlugs; let queryMode = cleanMode; let matchSlugSet = new Set(tagSlugs);
    const outMode = isZeroAnnMode ? 'zero_annotations' : (isUnmappedMode ? 'unmapped' : (isTreeMode ? (isCamp ? 'tree' : 'branch') : cleanMode));

    if (isUnmappedMode && rawCleanTags.length === 0 && !rawCleanTerm) {
      const unmappedSlugs = Array.isArray(cachedBase?.unmappedSlugs) ? cachedBase.unmappedSlugs : [];
      if (unmappedSlugs.length === 0) return wrapResult([], 0, 'unmapped');
      queryTags = unmappedSlugs; queryMode = 'any'; matchSlugSet = new Set(unmappedSlugs);
    } else if (!isZeroAnnMode && rawCleanTags.length === 0 && rawCleanTerm) {
      queryTags = termSlug ? [termSlug] : []; queryMode = cleanMode === 'modifier' ? 'modifier' : 'any';
      matchSlugSet = termSlug ? new Set([termSlug]) : new Set();
    } else if (isTreeMode) {
      const branchSlugs = (cachedBase?.studioFull?.fullTopInterests || [])
        .filter((row) => row.slug && matchesTaxonomyBranch(row.branch || '', cleanTree, { isStandalone: row.is_standalone === true }))
        .map((row) => row.slug);
      if (branchSlugs.length === 0) return wrapResult([], 0, outMode);
      queryTags = branchSlugs; queryMode = 'any'; matchSlugSet = new Set(branchSlugs);
    }

    if (cachedBase && Array.isArray(cachedBase.pinRecords) && cachedBase.slugToPinIdxs instanceof Map) {
      const matched = matchPinsFromCachedIndex(cachedBase, { queryTags, queryMode, isZeroAnnMode });
      const sorted = dedupPinRecordsByImageSignature(sortPinRecordsInMemory(matched, cleanSort));
      const pins = sorted.slice(safeOffset, safeOffset + safeLimit).map((r) => formatScopedTaxonomyPinCard(r, { fid, matchSlugSet, mode: queryMode }));
      return wrapResult(pins, sorted.length, outMode);
    }

    // Cold-cache normalized slug-based SQL fallback
    let lowerKeyword = ''; let linkedQueries = [];
    if (!isCamp) {
      const kwData = await queryScopedKeywordsAndPivots(sql, { scope: 'keyword', kid, wid });
      const built = buildLinkedQueriesForKeyword(kwData.seed, kwData.expansions);
      lowerKeyword = built.lowerKeyword;
      linkedQueries = built.linkedQueries;
    }
    const rows = await queryScopedTaxonomyMatchingPins(sql, {
      scope, fid, kid, wid, lowerKeyword, linkedQueries,
      surface: cleanSurface, includeRelated: effRel,
      tags: queryTags, mode: queryMode, limit: safeLimit, offset: safeOffset, sort: cleanSort
    });
    const dedupedRows = dedupPinRecordsByImageSignature(rows);
    const pins = dedupedRows.map((r) => formatScopedTaxonomyPinCard(r, { fid, matchSlugSet, mode: queryMode }));
    const rawTotal = Array.isArray(rows) && rows.length > 0 ? toNullableNumber(rows[0]?.total_matching) : 0;
    const total = rawTotal !== null ? Math.max(pins.length, Math.trunc(rawTotal)) : pins.length;
    if (!refresh) {
      scheduleTaxonomyBaseWarmup(sql, {
        cacheKey: baseCacheKey,
        scope,
        label: `${scope}:${fid ?? kid}:${cleanSurface}:pins-cold`,
        loader: async () => await computeScopedTaxonomyBaseState(sql, {
          scope, fid, kid, wid, cleanSurface, includeRelated: effRel, folderRow, scopeCfg
        })
      });
    }
    return wrapResult(pins, total, outMode);
  }, buildTaxonomySwrOptions({ scope, forceRefresh: refresh, label: `${scope}:${fid ?? kid}:${cleanSurface}:pins` }));
}
