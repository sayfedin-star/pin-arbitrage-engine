/**
 * src/modules/keywords/campaign-taxonomy-helpers.mjs
 *
 * Pure helpers for Keyword Studio Visual Intelligence + Campaign Taxonomy Explorer
 * in-memory filtering, sorting, slicing, and lean wire projections (`< 240 LOC`).
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { STANDALONE_TREE_KEY, matchesTaxonomyBranch, resolveRowTaxonomyBranch, buildUnifiedCategoryTrees, normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { round1, buildTaxonomyEntrySummary } from './campaign-taxonomy-sql.mjs';

const VALID_EXPLORER_SORTS = new Set(['velocity', 'volume', 'pins', 'pin_count', 'saves', 'keywords', 'keyword_overlap']);
const IDEAS_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i;
const PLACEHOLDER_DOMAINS = new Set(['uploaded by user', 'uploaded-by-user', 'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost']);
const PINTEREST_HOST_RE = /(?:^|\.)(?:pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$/i;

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

export const round1OrNull = (val) => { const n = toNullableNumber(val); return n === null ? null : round1(n); };
export const cmpVel = (a, b) => (b.daily_save_velocity ?? -1) - (a.daily_save_velocity ?? -1);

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
  let d = toSafePrimitiveString(rawDomain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#:].*$/, '').replace(/\.+$/, '').replace(/^www\./, '');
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
  const rawDisp = decodeHtmlEntities(toSafePrimitiveString(raw?.display_label || '')).trim();
  const dispSlug = rawDisp ? slugifyInterestTerm(rawDisp) : '';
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

export function toLeanExplorerRow(r) {
  return {
    key: r.key,
    label: r.label,
    slug: r.slug,
    ...(r.term ? { term: r.term } : {}),
    ...(r.track_term ? { track_term: r.track_term } : {}),
    ...(r.modifier_chip ? { modifier_chip: r.modifier_chip } : {}),
    source_kind: r.source_kind,
    source_type: r.source_type,
    pin_count: r.pin_count,
    kw_count: r.kw_count,
    keyword_overlap_count: r.keyword_overlap_count,
    is_tracked_keyword: r.is_tracked_keyword,
    avg_saves: r.avg_saves,
    total_saves: r.total_saves,
    daily_save_velocity: r.daily_save_velocity,
    search_volume: r.search_volume,
    interest_id: r.interest_id,
    canonical_url: r.canonical_url,
    category_tree: r.category_tree,
    parent_branch: r.parent_branch,
    display_links: r.display_links,
    is_standalone: r.is_standalone,
    standalone_url: r.standalone_url,
    taxonomy_status: r.taxonomy_status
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
    rows: filtered.slice((safePage - 1) * safeLimit, safePage * safeLimit)
  };
  if (includeAll !== false) {
    explorer.all_rows = Array.isArray(leanRows) ? leanRows : baseRows.map(toLeanExplorerRow);
  }
  return explorer;
}

function extractPinTagList(pin) {
  const raw = pin?.visual_annotations || pin?.annotations || pin?.metadata?.visual_annotations || [];
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const str = decodeHtmlEntities(typeof item === 'string' ? item : toSafePrimitiveString(item?.name || item?.label || item?.term || '')).trim();
    const slug = str.length >= 2 ? slugifyInterestTerm(str) : '';
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ tag: formatTagTitleCase(str), slug });
  }
  return out;
}

function formatVelMetrics(rec) {
  const velSum = rec.vel_n > 0 ? round1(rec.vel_sum) : null;
  const velAvg = rec.vel_n > 0 ? round1(rec.vel_sum / rec.vel_n) : null;
  return {
    total_saves: Math.round(rec.total_saves),
    avg_saves: rec.saves_n > 0 ? Math.round(rec.total_saves / rec.saves_n) : null,
    daily_save_velocity: velSum, daily_save_velocity_sum: velSum,
    daily_save_velocity_avg: velAvg, avg_daily_velocity: velAvg, avg_velocity: velAvg
  };
}

export function buildKeywordVisualIntelligenceAndTaxonomy({
  keyword = null, currentPins = [], expansions = [], taxonomyMap = new Map()
} = {}) {
  const dictionaryEntries = {};
  const taxSummaryMap = new Map();
  let maxUpdatedMs = 0; let mappedCount = 0; let unmappedCount = 0;

  for (const [slug, entry] of (taxonomyMap instanceof Map ? taxonomyMap.entries() : [])) {
    const s = buildTaxonomyEntrySummary(slug, entry?.payload, entry?.updated_at);
    taxSummaryMap.set(slug, s);
    if (s.taxonomy_status === 'mapped') mappedCount++;
    else if (s.taxonomy_status === 'unmapped') unmappedCount++;
    const ts = s.taxonomy_updated_at ? Date.parse(s.taxonomy_updated_at) : 0;
    if (Number.isFinite(ts) && ts > maxUpdatedMs) maxUpdatedMs = ts;
    dictionaryEntries[slug] = {
      slug, name: decodeHtmlEntities(toSafePrimitiveString(entry?.payload?.name || entry?.payload?.key || slug)).trim() || slug,
      mapped: s.mapped, interest_id: s.interest_id, canonical_url: s.canonical_url, ...formatTaxFields(s),
      updated_at: s.taxonomy_updated_at
    };
  }

  const organicPins = Array.isArray(currentPins) ? currentPins : [];
  const totalN = organicPins.length;
  const pinMetricsByKey = new Map();
  const tagStats = new Map();
  const pairStats = new Map();
  const tripletStats = new Map();

  for (const pin of organicPins) {
    const pid = String(pin?.pin_id || '').trim();
    const saves = toNullableNumber(pin?.save_count);
    const vel = toNullableNumber(pin?.daily_save_velocity);
    if (pid && !pinMetricsByKey.has(pid)) pinMetricsByKey.set(pid, { saves, vel });
    const tags = extractPinTagList(pin);
    if (tags.length === 0) continue;
    const cappedPair = tags.slice(0, 10).sort((a, b) => a.slug.localeCompare(b.slug));
    const cappedTrip = tags.slice(0, 7).sort((a, b) => a.slug.localeCompare(b.slug));
    const touch = (map, key, init) => {
      let rec = map.get(key);
      if (!rec) { rec = { ...init, pin_count: 0, total_saves: 0, saves_n: 0, vel_sum: 0, vel_n: 0, pin_ids: [], pin_key_set: new Set() }; map.set(key, rec); }
      rec.pin_count += 1;
      if (saves !== null) { rec.total_saves += saves; rec.saves_n += 1; }
      if (vel !== null && vel >= 0) { rec.vel_sum += vel; rec.vel_n += 1; }
      if (pid) { rec.pin_key_set.add(pid); if (rec.pin_ids.length < 48) rec.pin_ids.push(pid); }
    };
    for (const t of tags) touch(tagStats, t.slug, { tag: t.tag, slug: t.slug });
    for (let i = 0; i < cappedPair.length; i++) {
      for (let j = i + 1; j < cappedPair.length; j++) touch(pairStats, `${cappedPair[i].slug}||${cappedPair[j].slug}`, { key: `${cappedPair[i].slug}||${cappedPair[j].slug}`, tag_a: cappedPair[i].tag, tag_b: cappedPair[j].tag, slugs: [cappedPair[i].slug, cappedPair[j].slug] });
    }
    for (let i = 0; i < cappedTrip.length; i++) {
      for (let j = i + 1; j < cappedTrip.length; j++) {
        for (let k = j + 1; k < cappedTrip.length; k++) {
          const k3 = `${cappedTrip[i].slug}||${cappedTrip[j].slug}||${cappedTrip[k].slug}`;
          touch(tripletStats, k3, { key: k3, tags: [cappedTrip[i].tag, cappedTrip[j].tag, cappedTrip[k].tag], slugs: [cappedTrip[i].slug, cappedTrip[j].slug, cappedTrip[k].slug] });
        }
      }
    }
  }

  const nPlus4 = totalN + 4;
  const byVelPinLift = (a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || ((b.lift ?? 0) - (a.lift ?? 0));

  const topAnnotations = Array.from(tagStats.values()).map((rec) => {
    const tax = taxSummaryMap.get(rec.slug) || buildTaxonomyEntrySummary(rec.slug, null, null);
    return {
      tag: rec.tag, label: rec.tag, slug: rec.slug, tags: [rec.tag], slugs: [rec.slug],
      pin_count: rec.pin_count, share_pct: totalN > 0 ? Math.round((rec.pin_count / totalN) * 100) : 0,
      ...formatVelMetrics(rec), interest_id: tax.interest_id, canonical_url: tax.canonical_url, ...formatTaxFields(tax), pin_ids: rec.pin_ids
    };
  }).sort((a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)));

  const powerPairs = Array.from(pairStats.values()).filter((r) => r.pin_count >= 2 && !isRedundantSubstringTagCombo(r.slugs)).map((rec) => {
    const [fa, fb] = rec.slugs.map((s) => tagStats.get(s)?.pin_count || 1);
    const directTax = taxSummaryMap.get(slugifyInterestTerm(`${rec.tag_a} ${rec.tag_b}`));
    const tax = (directTax && directTax.taxonomy_status === 'mapped')
      ? { ...directTax, is_peak_tag_taxonomy: false, peak_tag_label: null }
      : pickBestConstituentTaxonomy(rec.slugs, taxSummaryMap, [rec.tag_a, rec.tag_b]);
    return {
      key: rec.key, label: `${rec.tag_a} + ${rec.tag_b}`, tag_a: rec.tag_a, tag_b: rec.tag_b,
      tags: [rec.tag_a, rec.tag_b], slugs: rec.slugs, pin_count: rec.pin_count,
      support_pct: totalN > 0 ? Math.round((rec.pin_count / totalN) * 100) : 0,
      lift: Math.round((((rec.pin_count + 1) * nPlus4) / ((fa + 2) * (fb + 2))) * 100) / 100,
      ...formatVelMetrics(rec), ...formatTaxFields(tax),
      is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null, pin_ids: rec.pin_ids
    };
  }).sort(byVelPinLift).slice(0, 60);

  const powerTriplets = Array.from(tripletStats.values()).filter((r) => r.pin_count >= 2 && !isRedundantSubstringTagCombo(r.slugs)).map((rec) => {
    const [fa, fb, fc] = rec.slugs.map((s) => tagStats.get(s)?.pin_count || 1);
    const tax = pickBestConstituentTaxonomy(rec.slugs, taxSummaryMap, rec.tags);
    return {
      key: rec.key, label: rec.tags.join(' + '), tags: rec.tags, slugs: rec.slugs, pin_count: rec.pin_count,
      support_pct: totalN > 0 ? Math.round((rec.pin_count / totalN) * 100) : 0,
      lift: Math.round((((rec.pin_count + 1) * nPlus4 * nPlus4) / ((fa + 2) * (fb + 2) * (fc + 2))) * 100) / 100,
      ...formatVelMetrics(rec), ...formatTaxFields(tax),
      is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null, pin_ids: rec.pin_ids
    };
  }).sort(byVelPinLift).slice(0, 40);

  const enrichedExpansions = (Array.isArray(expansions) ? expansions : []).map((exp) => {
    const slug = slugifyInterestTerm(exp.expanded_term || exp.display_label || '');
    const rawTax = slug ? (taxSummaryMap.get(slug) || buildTaxonomyEntrySummary(slug, null, null)) : null;
    const tax = slug ? resolveDomainRowTaxonomySummary(slug, rawTax, exp) : null;
    if (slug && tax && tax.taxonomy_status === 'mapped' && (!taxSummaryMap.has(slug) || taxSummaryMap.get(slug)?.taxonomy_status !== 'mapped')) {
      taxSummaryMap.set(slug, tax);
      dictionaryEntries[slug] = {
        slug, name: decodeHtmlEntities(toSafePrimitiveString(exp.display_label || exp.expanded_term || slug)).trim() || slug,
        mapped: true, interest_id: tax.interest_id, canonical_url: tax.canonical_url, ...formatTaxFields(tax),
        updated_at: tax.taxonomy_updated_at
      };
    }
    return {
      ...exp, slug: slug || '',
      search_volume: tax?.search_volume ?? (exp.search_volume != null ? Number(exp.search_volume) : null),
      interest_id: tax?.interest_id || exp.interest_id || null, idea_url: tax?.canonical_url || exp.idea_url || null,
      category_tree: tax?.category_tree || '', category_tree_links: tax?.category_tree_links || [],
      parent_branch: tax?.parent_branch || '', display_links: tax?.display_links || [],
      is_standalone: Boolean(tax?.is_standalone), standalone_url: tax?.standalone_url || null,
      taxonomy_status: tax?.taxonomy_status || 'pending', updated_at: tax?.taxonomy_updated_at || null, taxonomy_updated_at: tax?.taxonomy_updated_at || null
    };
  });

  const treeRows = topAnnotations.map((row) => ({ ...row, pin_keys: tagStats.get(row.slug)?.pin_key_set || [] }));
  const seenTree = new Set(treeRows.map((r) => r.slug));
  const seedSlug = keyword?.keyword ? slugifyInterestTerm(keyword.keyword) : '';
  if (seedSlug) {
    const seedTax = resolveDomainRowTaxonomySummary(seedSlug, taxSummaryMap.get(seedSlug) || null, keyword);
    if (seedTax.taxonomy_status === 'mapped' && (!taxSummaryMap.has(seedSlug) || taxSummaryMap.get(seedSlug)?.taxonomy_status !== 'mapped')) {
      taxSummaryMap.set(seedSlug, seedTax);
      dictionaryEntries[seedSlug] = {
        slug: seedSlug, name: toSafePrimitiveString(keyword.keyword).trim() || seedSlug,
        mapped: true, interest_id: seedTax.interest_id, canonical_url: seedTax.canonical_url, ...formatTaxFields(seedTax),
        updated_at: seedTax.taxonomy_updated_at
      };
    }
    if (!seenTree.has(seedSlug) && taxSummaryMap.has(seedSlug)) {
      seenTree.add(seedSlug);
      treeRows.push({ slug: seedSlug, label: toSafePrimitiveString(keyword.keyword).trim() || seedSlug, pin_count: 0, daily_save_velocity: null, pin_keys: [], ...formatTaxFields(taxSummaryMap.get(seedSlug)) });
    }
  }
  for (const exp of enrichedExpansions) {
    if (!exp.slug || seenTree.has(exp.slug)) continue;
    seenTree.add(exp.slug);
    treeRows.push({ ...exp, label: exp.display_label || exp.expanded_term || exp.slug, pin_count: 0, daily_save_velocity: null, pin_keys: [] });
  }
  const { category_trees, taxonomy_hierarchy } = buildUnifiedCategoryTrees(treeRows, { pinMetricsByKey });
  const allTrackedSlugs = new Set([...tagStats.keys(), ...(seedSlug ? [seedSlug] : []), ...enrichedExpansions.map((e) => e.slug).filter(Boolean)]);
  mappedCount = 0; unmappedCount = 0;
  for (const s of allTrackedSlugs) {
    const st = taxSummaryMap.get(s)?.taxonomy_status;
    if (st === 'mapped') mappedCount++;
    else if (st === 'unmapped') unmappedCount++;
  }

  return {
    expansions: enrichedExpansions,
    taxonomy_explorer: {
      last_updated_at: maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null,
      mapped_count: mappedCount, unmapped_count: unmappedCount,
      standalone_count: taxonomy_hierarchy.standalone.annotation_count,
      pending_count: Math.max(0, allTrackedSlugs.size - mappedCount - unmappedCount),
      category_trees, taxonomy_hierarchy, dictionary_entries: dictionaryEntries
    },
    visual_intelligence: { top_annotations: topAnnotations, power_pairs: powerPairs, power_triplets: powerTriplets }
  };
}
