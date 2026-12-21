/**
 * src/modules/newborn/surface-ideas-metadata.mjs
 *
 * Internal Idea Page interest metadata resolution, URL builders, and distinct
 * pivot selection helpers extracted from `surface-ideas-smart.mjs`.
 */

import { safeString } from '../../core/pinterest/pins.mjs';
import { encodeHeaderPath } from '../../core/pinterest/header-encoding.mjs';
import { normalizePinterestInterestId } from '../../domain/interest-slug.mjs';

export const NATURAL_IPSF_PAGE_SIZE = 25;
export const MAX_IDEA_AUTO_PIVOTS = 6;
export const IDEAS_HANDLER = 'www/ideas/[interest_url_name]/[interest_id].js';

export function buildIdeaResourceUrl(resourceName, sourceUrl, opts) {
  return `https://www.pinterest.com/resource/${resourceName}/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(JSON.stringify({ options: opts, context: {} }))}`;
}

export function extractIdeaPinList(data) {
  const rr = data?.resource_response?.data || data?.data || [];
  return Array.isArray(rr) ? rr : (rr.results || rr.items || rr.pins || []);
}

export function normalizeQueryKey(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function toRelativeIdeaSourceUrl(rawUrl, fallbackPath) {
  const safeFallback = encodeHeaderPath(fallbackPath) || '/ideas/';
  const s = String(rawUrl || '').trim();
  if (!s || s.includes('\\')) return safeFallback;
  if (s.startsWith('/')) {
    if (s.startsWith('//')) return safeFallback;
    return encodeHeaderPath(s) || safeFallback;
  }
  try {
    const u = new URL(s);
    const pathname = u.pathname || '';
    return pathname.startsWith('/') && !pathname.startsWith('//')
      ? (encodeHeaderPath(pathname) || safeFallback)
      : safeFallback;
  } catch (_) {
    return safeFallback;
  }
}

export function selectDistinctPivotQueries(interestData, { coveredSet, seedKeys, maxPivots = MAX_IDEA_AUTO_PIVOTS }) {
  const blocked = new Set([...coveredSet, ...seedKeys]);
  const selected = [];

  const tryAdd = (rawQuery, rawUrl = '') => {
    if (selected.length >= maxPivots) return;
    const display = safeString(rawQuery || '').trim();
    const norm = normalizeQueryKey(display);
    if (!norm || norm.length < 2 || blocked.has(norm)) return;
    blocked.add(norm);
    selected.push({ query: display, normalized: norm, url: safeString(rawUrl || '') });
  };

  const pivots = Array.isArray(interestData?.ideas_pivots) ? interestData.ideas_pivots : [];
  for (const p of pivots) {
    tryAdd(p?.full_name || p?.pivot_full_name || p?.label || '', p?.url || p?.pivot_url || '');
  }

  const related = Array.isArray(interestData?.related_interests) ? interestData.related_interests : [];
  for (const r of related) {
    tryAdd(r?.name || r?.key || '', r?.url || '');
  }

  return selected;
}

export async function resolveInterestMetadata(router, cleanTerm, slug, preResolvedInterest, signal) {
  const preId = normalizePinterestInterestId(preResolvedInterest?.id);
  if (preResolvedInterest && preResolvedInterest.found && preId) {
    return {
      found: true,
      id: preId,
      key: safeString(preResolvedInterest.key || cleanTerm),
      display_name: safeString(preResolvedInterest.display_name || preResolvedInterest.name || preResolvedInterest.key || cleanTerm),
      url_name: safeString(preResolvedInterest.url_name || slug),
      internal_search_count: Number(preResolvedInterest.internal_search_count || 0),
      ideas_pivots: Array.isArray(preResolvedInterest.ideas_pivots) ? preResolvedInterest.ideas_pivots : [],
      related_interests: Array.isArray(preResolvedInterest.related_interests) ? preResolvedInterest.related_interests : []
    };
  }

  const interestSourceUrl = encodeHeaderPath(`/ideas/${slug}/`) || '/ideas/';
  const interestRes = await router.requestJson(
    buildIdeaResourceUrl('InterestResource', interestSourceUrl, { interest: slug, field_set_key: 'ideas_hub' }),
    { endpointKey: 'interest_resource', sourceUrl: interestSourceUrl, handler: IDEAS_HANDLER, signal }
  );

  const data = interestRes.data?.resource_response?.data || interestRes.data?.data || null;
  const interestId = normalizePinterestInterestId(data?.id);
  const isOfficial = Boolean(
    interestRes.ok &&
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    interestId
  );
  if (!isOfficial) return { found: false };

  const rawPivots = Array.isArray(data.ideas_klp_pivots) ? data.ideas_klp_pivots : [];
  const rawRelated = Array.isArray(data.seo_related_interests) ? data.seo_related_interests : [];
  return {
    found: true,
    id: interestId,
    key: safeString(data.key || cleanTerm),
    display_name: safeString(data.seo_canonical_display_name || data.name || data.key || cleanTerm),
    url_name: safeString(data.url_name || slug),
    internal_search_count: Number(data.internal_search_count || 0),
    ideas_pivots: rawPivots.map((p) => ({
      label: safeString(p.pivot_display_text || ''),
      full_name: safeString(p.pivot_full_name || ''),
      url: safeString(p.pivot_url || '')
    })).filter((p) => p.full_name),
    related_interests: rawRelated.map((r) => ({
      name: safeString(r.name || r.key || ''),
      key: safeString(r.key || r.name || ''),
      url: safeString(r.url || '')
    })).filter((r) => r.name)
  };
}
