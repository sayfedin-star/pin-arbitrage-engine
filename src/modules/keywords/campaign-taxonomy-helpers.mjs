/**
 * src/modules/keywords/campaign-taxonomy-helpers.mjs
 *
 * Pure helpers for Keyword Studio Visual Intelligence + Campaign Taxonomy Explorer
 * in-memory filtering, sorting, slicing, matrix pair formatting, and lean wire projections
 * (`< 340 LOC`, 0 SCCs; `buildKeywordVisualIntelligenceAndTaxonomy` split to `./keyword-visual-intelligence.mjs`).
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { STANDALONE_TREE_KEY, matchesTaxonomyBranch, resolveRowTaxonomyBranch, normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { round1, buildTaxonomyEntrySummary } from './taxonomy-sql-shared.mjs';

const VALID_EXPLORER_SORTS = new Set(['velocity', 'volume', 'pins', 'pin_count', 'saves', 'keywords', 'keyword_overlap']);
const IDEAS_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i;
const PLACEHOLDER_DOMAINS = new Set(['uploaded by user', 'uploaded-by-user', 'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost']);
const PINTEREST_HOST_RE = /(?:^|\.)(?:pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$/i;

export const round1OrNull = (val) => { const n = toNullableNumber(val); return n === null ? null : round1(n); };
export const cmpVel = (a, b) => (b.daily_save_velocity ?? -1) - (a.daily_save_velocity ?? -1);

export function parseWsTargetsObj(raw) {
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; }
  }
  return raw && typeof raw === 'object' ? raw : {};
}

export function collectTaxonomyPinProjections(scopedPinMetrics, fallbackZeroAnnCount = 0) {
  const pinMetricsByKey = new Map();
  const pinProjections = [];
  let hasPinProjections = false;
  let scopedZeroAnnotationPins = 0;
  const rows = Array.isArray(scopedPinMetrics) ? scopedPinMetrics : [];
  for (const pm of rows) {
    const idx = Number(pm?.pin_idx);
    const saves = toNullableNumber(pm?.save_count);
    const vel = toNullableNumber(pm?.ws_vel);
    if (Number.isInteger(idx) && idx > 0) pinMetricsByKey.set(idx, { saves, vel });
    const tagSlugs = Array.isArray(pm?.tag_slugs) ? pm.tag_slugs.map((s) => toSafePrimitiveString(s || '').trim()).filter(Boolean) : [];
    if (tagSlugs.length === 0) scopedZeroAnnotationPins += 1;
    if (pm && (pm.title_slug !== undefined || Array.isArray(pm.tag_slugs))) {
      hasPinProjections = true;
      pinProjections.push({
        pin_idx: Number.isInteger(idx) && idx > 0 ? idx : 0,
        title_slug: toSafePrimitiveString(pm.title_slug || '').trim(),
        tag_slugs: tagSlugs,
        saves,
        vel
      });
    }
  }
  return {
    pinMetricsByKey,
    pinProjections,
    hasPinProjections,
    zeroAnnotationPinsCount: rows.length > 0 ? scopedZeroAnnotationPins : Number(fallbackZeroAnnCount || 0)
  };
}

export function formatTaxonomyMatrixPairRow(p, taxSummaryBySlug, { includeKwCount = false } = {}) {
  const rawA = toSafePrimitiveString(p.tag_a || p.slug_a || '').trim();
  const rawB = toSafePrimitiveString(p.tag_b || p.slug_b || '').trim();
  const combSlug = slugifyInterestTerm(`${rawA} ${rawB}`);
  const tagA = formatTagTitleCase(decodeHtmlEntities(rawA));
  const tagB = formatTagTitleCase(decodeHtmlEntities(rawB));
  const directTax = taxSummaryBySlug.get(combSlug);
  const tax = (directTax && directTax.taxonomy_status === 'mapped')
    ? { ...directTax, is_peak_tag_taxonomy: false, peak_tag_label: null }
    : pickBestConstituentTaxonomy([p.slug_a, p.slug_b], taxSummaryBySlug, [tagA, tagB]);
  const velAvg = toNullableNumber(p.velocity_avg);
  return {
    key: `pair:${p.slug_a}||${p.slug_b}`, label: `${tagA} + ${tagB}`, slug: combSlug || p.slug_a,
    tag_a: tagA, tag_b: tagB, tags: [tagA, tagB], slugs: [p.slug_a, p.slug_b], pin_count: Number(p.pin_count || 0),
    ...(includeKwCount ? { kw_count: Number(p.kw_count || 0) } : {}),
    lift: Math.round((((Number(p.pin_count) + 1) * (Number(p.total_n || 1) + 4)) / ((Number(p.fa || 1) + 2) * (Number(p.fb || 1) + 2))) * 100) / 100,
    avg_saves: toNullableNumber(p.avg_saves), total_saves: Number(p.total_saves || 0),
    daily_save_velocity: round1OrNull(p.velocity_sum), avg_daily_velocity: velAvg,
    ...formatTaxFields(tax), is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null
  };
}

export function resolveDomainRowTaxonomySummary(slug, baseTax = null, domainRow = null) {
  const tax = baseTax || buildTaxonomyEntrySummary(slug, null, null);
  if (tax.taxonomy_status === 'mapped' || tax.taxonomy_status === 'unmapped' || !domainRow || typeof domainRow !== 'object') {
    return tax;
  }
  const rawId = toSafePrimitiveString(domainRow.interest_id || '').trim();
  const interestId = rawId && rawId !== '0' ? rawId : null;
  const rawUrl = sanitizeHttpUrl(toSafePrimitiveString(domainRow.canonical_url || domainRow.idea_url || ''), { pinterestBase: true });
  const ideaUrl = (rawUrl && IDEAS_URL_RE.test(rawUrl)) ? rawUrl : null;
  const crumbs = normalizeTaxonomyBreadcrumbLinks(domainRow.seo_breadcrumb_links, domainRow.seo_breadcrumbs || domainRow.taxonomy_chain);
  const rawVol = toNullableNumber(domainRow.search_volume);
  const vol = rawVol !== null && rawVol >= 0 ? Math.round(rawVol) : null;
  const hasMappedEvidence = Boolean(
    domainRow.has_taxonomy === true || interestId || ideaUrl || crumbs.length > 0 || (vol !== null && vol > 0)
  );
  if (!hasMappedEvidence) {
    if (domainRow.taxonomy_checked_at) {
      return { ...tax, taxonomy_status: 'unmapped', taxonomy_updated_at: domainRow.taxonomy_checked_at };
    }
    return tax;
  }
  return buildTaxonomyEntrySummary(slug, {
    mapped: true,
    has_taxonomy: true,
    name: domainRow.display_label || domainRow.expanded_term || domainRow.term || domainRow.keyword || slug,
    interest_id: interestId,
    canonical_url: ideaUrl,
    search_volume: vol,
    has_explicit_volume: false,
    seo_breadcrumb_links: crumbs
  }, domainRow.taxonomy_checked_at || domainRow.updated_at || tax.taxonomy_updated_at);
}

export function normalizeTreeParam(raw) {
  const clean = decodeHtmlEntities(toSafePrimitiveString(raw)).trim();
  return clean.toLowerCase() === STANDALONE_TREE_KEY ? STANDALONE_TREE_KEY : clean;
}

export function formatTaxFields(tax) {
  return {
    search_volume: tax.search_volume, category_tree: tax.category_tree, category_tree_links: tax.category_tree_links,
    parent_branch: tax.parent_branch || '', display_links: Array.isArray(tax.display_links) ? tax.display_links : [],
    is_standalone: Boolean(tax.is_standalone), standalone_url: tax.standalone_url || null,
    taxonomy_status: tax.taxonomy_status, updated_at: tax.taxonomy_updated_at, taxonomy_updated_at: tax.taxonomy_updated_at
  };
}

export function sanitizeFallbackDomain(rawDomain) {
  const d = toSafePrimitiveString(rawDomain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#:].*$/, '').replace(/\.+$/, '').replace(/^www\./, '');
  if (!d || PLACEHOLDER_DOMAINS.has(d) || PINTEREST_HOST_RE.test(d)) return '';
  return d;
}

export function resolveTaxonomyPinProvenance(r) {
  const surfaces = Array.isArray(r?.surfaces) ? r.surfaces : [];
  const isOrganic = surfaces.includes('organic_serp') || surfaces.includes('active_serp') || surfaces.includes('serp');
  const isVault = surfaces.includes('vault');
  const isNewborn = surfaces.includes('newborn');
  const isRelated = surfaces.includes('related');
  const isCreator = surfaces.includes('creators');
  const isPromoted = surfaces.includes('promoted_ads');
  const rawAuth = toNullableNumber(r?.active_rank_position ?? r?.rank_position);
  const rawGuest = toNullableNumber(r?.active_guest_rank_position ?? r?.guest_rank_position);
  const rawDisplaced = toNullableNumber(r?.displaced_rank);
  const allowActiveRank = isOrganic || (!isVault && !isNewborn && !isRelated && !isCreator && !isPromoted && surfaces.length === 0);
  const activeAuthRank = allowActiveRank && rawAuth !== null && rawAuth > 0 ? Math.trunc(rawAuth) : null;
  const activeGuestRank = allowActiveRank && rawGuest !== null && rawGuest > 0 ? Math.trunc(rawGuest) : null;
  const displacedRank = (isVault || isOrganic) && activeAuthRank === null && activeGuestRank === null && rawDisplaced !== null && rawDisplaced > 0 ? Math.trunc(rawDisplaced) : null;

  let surfaceBadge;
  if (activeAuthRank !== null && activeGuestRank !== null && activeAuthRank !== activeGuestRank) {
    surfaceBadge = `#${activeAuthRank} · G#${activeGuestRank}`;
  } else if (activeAuthRank !== null) {
    surfaceBadge = `#${activeAuthRank}`;
  } else if (activeGuestRank !== null) {
    surfaceBadge = `Guest #${activeGuestRank}`;
  } else if (displacedRank !== null) {
    surfaceBadge = `Vault · Was #${displacedRank}`;
  } else if (isOrganic) {
    surfaceBadge = 'Organic SERP';
  } else if (isVault) {
    surfaceBadge = 'Vault';
  } else if (isNewborn) {
    surfaceBadge = 'Newborn';
  } else if (isRelated) {
    surfaceBadge = 'Related';
  } else if (isCreator) {
    surfaceBadge = 'Creator';
  } else if (isPromoted) {
    surfaceBadge = 'Promoted Ad';
  } else {
    surfaceBadge = 'Organic SERP';
  }
  return {
    surfaces,
    rank_position: activeAuthRank,
    guest_rank_position: activeGuestRank,
    displaced_rank: displacedRank,
    surface_badge: surfaceBadge
  };
}

export function resolveFullPhraseAndModifierChip(raw, slug) {
  const fullTermRaw = decodeHtmlEntities(
    toSafePrimitiveString(raw?.term || raw?.expanded_term || raw?.display_label || slug)
  ).trim() || slug;
  const unDecodedDisp = toSafePrimitiveString(raw?.display_label || '').trim();
  const dispSlug = unDecodedDisp ? slugifyInterestTerm(unDecodedDisp) : '';
  const rawDisp = decodeHtmlEntities(unDecodedDisp).trim();
  const hasDistinctChip = Boolean(rawDisp && dispSlug && dispSlug !== slug);
  const fullLabel = (rawDisp && dispSlug === slug)
    ? rawDisp
    : (/[A-Z]/.test(fullTermRaw) ? fullTermRaw : formatTagTitleCase(fullTermRaw));
  return { fullTermRaw, fullLabel: fullLabel || slug, modifierChip: hasDistinctChip ? rawDisp : null };
}

export function computePhrasePinMetrics(phraseSlug, pinProjections) {
  const s = String(phraseSlug || '').trim();
  if (!s || !Array.isArray(pinProjections) || pinProjections.length === 0) {
    return { pin_count: 0, total_saves: 0, avg_saves: null, daily_save_velocity: null, avg_velocity: null, pin_idxs: [] };
  }
  const needle = `-${s}-`;
  let pinCount = 0; let totalSaves = 0; let savesN = 0; let velSum = 0; let velN = 0;
  const pinIdxs = [];
  for (let i = 0; i < pinProjections.length; i++) {
    const p = pinProjections[i];
    let hit = Boolean(p.title_slug && `-${p.title_slug}-`.includes(needle));
    if (!hit && Array.isArray(p.tag_slugs)) {
      for (let j = 0; j < p.tag_slugs.length; j++) {
        const ts = p.tag_slugs[j];
        if (ts && `-${ts}-`.includes(needle)) { hit = true; break; }
      }
    }
    if (!hit) continue;
    pinCount += 1;
    if (p.pin_idx > 0) pinIdxs.push(p.pin_idx);
    if (p.saves !== null) { totalSaves += p.saves; savesN += 1; }
    if (p.vel !== null) { velSum += Math.max(0, p.vel); velN += 1; }
  }
  const velSumRounded = velN > 0 ? round1(velSum) : null;
  const velAvgRounded = velN > 0 ? round1(velSum / velN) : null;
  return {
    pin_count: pinCount,
    total_saves: Math.round(totalSaves),
    avg_saves: savesN > 0 ? Math.round(totalSaves / savesN) : null,
    daily_save_velocity: velSumRounded,
    avg_velocity: velAvgRounded,
    pin_idxs: pinIdxs
  };
}

export function isRedundantSubstringTagCombo(slugs) {
  const clean = (Array.isArray(slugs) ? slugs : []).map((s) => String(s || '').trim()).filter(Boolean);
  for (let i = 0; i < clean.length; i++) {
    const a = clean[i];
    const needle = `-${a}-`;
    for (let j = 0; j < clean.length; j++) {
      if (i === j) continue;
      const b = clean[j];
      if (a === b || `-${b}-`.includes(needle)) return true;
    }
  }
  return false;
}

export function selectCampaignBridges(formattedAnnRows, limit = 60) {
  const multiPin = (Array.isArray(formattedAnnRows) ? formattedAnnRows : []).filter((r) => Number(r?.pin_count || 0) >= 2);
  const crossKw = multiPin
    .filter((r) => Number(r?.kw_count || 0) >= 2)
    .sort((a, b) => (Number(b.kw_count || 0) - Number(a.kw_count || 0)) || cmpVel(a, b) || (Number(b.pin_count || 0) - Number(a.pin_count || 0)) || (Number(b.total_saves || 0) - Number(a.total_saves || 0)));
  const anchors = multiPin
    .filter((r) => Number(r?.kw_count || 0) < 2)
    .sort((a, b) => cmpVel(a, b) || (Number(b.pin_count || 0) - Number(a.pin_count || 0)) || (Number(b.total_saves || 0) - Number(a.total_saves || 0)));
  return [...crossKw, ...anchors].slice(0, limit);
}

export function selectKeywordBridges(formattedAnnRows, limit = 60) {
  return (Array.isArray(formattedAnnRows) ? formattedAnnRows : [])
    .filter((r) => Number(r?.pin_count || 0) >= 2)
    .sort((a, b) => cmpVel(a, b) || (Number(b.pin_count || 0) - Number(a.pin_count || 0)) || (Number(b.total_saves || 0) - Number(a.total_saves || 0)))
    .slice(0, limit);
}

export function pickBestConstituentTaxonomy(slugs, taxSummaryMap, labels = []) {
  let best = null;
  let bestLabel = null;
  for (let i = 0; i < slugs.length; i++) {
    const s = slugs[i];
    const info = taxSummaryMap.get(s);
    if (!info) continue;
    if (!best || (info.taxonomy_status === 'mapped' && best.taxonomy_status !== 'mapped') ||
      (info.taxonomy_status === 'mapped' && best.taxonomy_status === 'mapped' && (info.search_volume ?? -1) > (best.search_volume ?? -1))) {
      best = info;
      bestLabel = labels[i] ? String(labels[i]).trim() : formatTagTitleCase(String(s || '').replace(/-/g, ' '));
    }
  }
  if (best && best.taxonomy_status === 'mapped') {
    return { ...best, is_peak_tag_taxonomy: true, peak_tag_label: bestLabel || null };
  }
  const fallback = best || buildTaxonomyEntrySummary(slugs[0] || '', null, null);
  return { ...fallback, is_peak_tag_taxonomy: false, peak_tag_label: null };
}

export function toLeanWireCategoryTree(t) {
  return {
    category_tree: t.category_tree,
    pin_count: Number(t.pin_count || 0),
    annotation_count: Number(t.annotation_count || 0),
    velocity_sum: t.velocity_sum ?? null,
    max_search_volume: Number(t.max_search_volume || 0)
  };
}

export function toLeanExplorerRow(r) {
  return {
    key: r.key,
    slug: r.slug,
    label: r.label,
    source_type: r.source_type,
    is_tracked_keyword: Boolean(r.is_tracked_keyword),
    search_volume: r.search_volume ?? null,
    category_tree: r.category_tree || '',
    pin_count: Number(r.pin_count || 0),
    daily_save_velocity: r.daily_save_velocity ?? null
  };
}

export function sliceCampaignExplorerRows(baseRows, {
  tree = '', q = '', sort = 'velocity', page = 1, limit = 25, includeAll = true, leanRows = null
} = {}) {
  const safeSort = VALID_EXPLORER_SORTS.has(String(sort || '').trim().toLowerCase()) ? String(sort).trim().toLowerCase() : 'velocity';
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 25));
  const cleanTree = normalizeTreeParam(tree);
  const cleanQ = decodeHtmlEntities(toSafePrimitiveString(q)).trim().toLowerCase();

  const filtered = (Array.isArray(baseRows) ? baseRows : []).filter((row) => {
    if (cleanTree && !matchesTaxonomyBranch(resolveRowTaxonomyBranch(row), cleanTree, { isStandalone: row.is_standalone })) return false;
    return !cleanQ || `${row.label} ${row.slug} ${row.category_tree} ${row.source_type}`.toLowerCase().includes(cleanQ);
  }).sort((a, b) => {
    if (safeSort === 'volume') return ((b.search_volume ?? -1) - (a.search_volume ?? -1)) || cmpVel(a, b);
    if (safeSort === 'pins' || safeSort === 'pin_count') return (b.pin_count - a.pin_count) || cmpVel(a, b);
    if (safeSort === 'saves') return ((b.avg_saves ?? -1) - (a.avg_saves ?? -1)) || cmpVel(a, b);
    if (safeSort === 'keywords' || safeSort === 'keyword_overlap') return (b.kw_count - a.kw_count) || cmpVel(a, b);
    return cmpVel(a, b) || (b.pin_count - a.pin_count) || ((b.search_volume ?? -1) - (a.search_volume ?? -1));
  });

  const explorer = {
    total: filtered.length,
    page: safePage,
    limit: safeLimit,
    rows: filtered.slice((safePage - 1) * safeLimit, safePage * safeLimit).map(toLeanExplorerRow)
  };
  if (includeAll !== false) {
    explorer.all_rows = Array.isArray(leanRows) ? leanRows : baseRows.map(toLeanExplorerRow);
  }
  return explorer;
}
