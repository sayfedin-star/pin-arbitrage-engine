/**
 * src/modules/keywords/campaign-taxonomy-helpers.mjs
 *
 * Pure shared helpers for Unified Scoped Taxonomy Studio (`< 300 LOC`, 0 SCCs):
 * lexical token-subset deduplication, honest provenance resolution, peak constituent
 * taxonomy fallback, phrase pin-metric matching, and lean wire slicing.
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence-titles.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { deriveDisplacedOrigin } from '../../domain/dual-serp-origin.mjs';
import { STANDALONE_TREE_KEY, normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { round1, buildTaxonomyEntrySummary } from './taxonomy-sql-shared.mjs';

const IDEAS_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i;
const PLACEHOLDER_DOMAINS = new Set(['uploaded by user', 'uploaded-by-user', 'uploaded by pinner', 'organic', 'none', 'null', 'undefined', 'unknown', 'n/a', 'localhost']);
const PINTEREST_HOST_RE = /(?:^|\.)(?:pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$/i;

export const cmpVel = (a, b) => (b.daily_save_velocity ?? -1) - (a.daily_save_velocity ?? -1);

export function parseWsTargetsObj(raw) {
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch (_) { return {}; }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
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
  const isTombstoned = Boolean(r?.is_tombstoned || r?.is_deleted);
  const isActiveSerp = !isTombstoned && surfaces.includes('active_serp');
  const isVault = surfaces.includes('displaced_vault') || surfaces.includes('vault') || (isTombstoned && surfaces.includes('active_serp'));
  const isNewborn = surfaces.includes('newborn');
  const isRelated = surfaces.includes('related');
  const rawAuth = toNullableNumber(r?.active_rank_position ?? r?.rank_position);
  const rawGuest = toNullableNumber(r?.active_guest_rank_position ?? r?.guest_rank_position);
  const allowActiveRank = !isTombstoned && (isActiveSerp || (!isVault && !isNewborn && !isRelated && surfaces.length === 0));
  const activeAuthRank = allowActiveRank && rawAuth !== null && rawAuth > 0 ? Math.trunc(rawAuth) : null;
  const activeGuestRank = allowActiveRank && rawGuest !== null && rawGuest > 0 ? Math.trunc(rawGuest) : null;
  const isDisplacedEffective = isVault && activeAuthRank === null && activeGuestRank === null;
  const rawLastAuth = isDisplacedEffective
    ? toNullableNumber(r?.last_known_rank ?? r?.displaced_rank ?? (isTombstoned ? (r?.active_rank_position ?? r?.rank_position) : null))
    : null;
  const rawLastGuest = isDisplacedEffective
    ? toNullableNumber(r?.last_known_guest_rank ?? r?.displaced_guest_rank ?? (isTombstoned ? (r?.active_guest_rank_position ?? r?.guest_rank_position) : null))
    : null;
  const lastKnownAuthRank = rawLastAuth !== null && rawLastAuth > 0 ? Math.trunc(rawLastAuth) : null;
  const lastKnownGuestRank = rawLastGuest !== null && rawLastGuest > 0 ? Math.trunc(rawLastGuest) : null;
  const displacedOrigin = isDisplacedEffective
    ? deriveDisplacedOrigin({
        is_displaced: true,
        last_known_rank: lastKnownAuthRank,
        last_known_guest_rank: lastKnownGuestRank,
        auth_last_seen_at: r?.auth_last_seen_at ?? null,
        guest_last_seen_at: r?.guest_last_seen_at ?? null,
        best_auth_rank: r?.best_auth_rank ?? null,
        best_guest_rank: r?.best_guest_rank ?? null,
        guest_seen_count: r?.guest_seen_count ?? null
      })
    : null;

  let surfaceBadge;
  if (activeAuthRank !== null && activeGuestRank !== null && activeAuthRank !== activeGuestRank) {
    surfaceBadge = `#${activeAuthRank} · G#${activeGuestRank}`;
  } else if (activeAuthRank !== null) {
    surfaceBadge = `#${activeAuthRank}`;
  } else if (activeGuestRank !== null) {
    surfaceBadge = `Guest #${activeGuestRank}`;
  } else if (lastKnownAuthRank !== null && lastKnownGuestRank !== null) {
    surfaceBadge = `Vault · Was Auth #${lastKnownAuthRank} · Guest #${lastKnownGuestRank}`;
  } else if (lastKnownAuthRank !== null) {
    surfaceBadge = `Vault · Was Auth #${lastKnownAuthRank}`;
  } else if (lastKnownGuestRank !== null) {
    surfaceBadge = `Vault · Was Guest #${lastKnownGuestRank}`;
  } else if (isActiveSerp) {
    surfaceBadge = 'Active Search';
  } else if (isVault) {
    surfaceBadge = displacedOrigin === 'dual'
      ? 'Vault · Dual'
      : (displacedOrigin === 'auth_only'
        ? 'Vault · Auth'
        : (displacedOrigin === 'guest_only' ? 'Vault · Guest' : 'Displaced Vault'));
  } else if (isNewborn) {
    surfaceBadge = 'Newborn';
  } else if (isRelated) {
    surfaceBadge = 'Related';
  } else {
    surfaceBadge = 'Active Search';
  }
  return {
    surfaces,
    rank_position: activeAuthRank,
    guest_rank_position: activeGuestRank,
    displaced_rank: lastKnownAuthRank,
    last_known_rank: lastKnownAuthRank,
    last_known_guest_rank: lastKnownGuestRank,
    displaced_origin: displacedOrigin,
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
    return { pin_count: 0, tombstoned_count: 0, total_saves: 0, avg_saves: null, daily_save_velocity: null, avg_velocity: null, pin_idxs: [] };
  }
  const needle = `-${s}-`;
  let pinCount = 0; let tombCount = 0; let totalSaves = 0; let savesN = 0; let velSum = 0; let velN = 0;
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
    if (p.is_tombstoned) tombCount += 1;
    if (p.pin_idx > 0) pinIdxs.push(p.pin_idx);
    if (p.saves !== null) { totalSaves += p.saves; savesN += 1; }
    if (!p.is_tombstoned && p.vel !== null) { velSum += Math.max(0, p.vel); velN += 1; }
  }
  const velSumRounded = velN > 0 ? round1(velSum) : null;
  const velAvgRounded = velN > 0 ? round1(velSum / velN) : null;
  return {
    pin_count: pinCount,
    tombstoned_count: tombCount,
    total_saves: Math.round(totalSaves),
    avg_saves: savesN > 0 ? Math.round(totalSaves / savesN) : null,
    daily_save_velocity: velSumRounded,
    avg_velocity: velAvgRounded,
    pin_idxs: pinIdxs
  };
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
