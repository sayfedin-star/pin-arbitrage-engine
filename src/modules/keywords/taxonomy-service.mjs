/**
 * src/modules/keywords/taxonomy-service.mjs
 *
 * Canonical `tracked_keywords` Pinterest Taxonomy (`/ideas/<slug>/<id>/` Breadcrumb Chain)
 * & Leaf `search_volume` Persistence + Formatting Service (`< 180 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { isValidPinterestInterestId, normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { isInterestTaxonomyFresh, isPgProgrammingError } from './trends-cache.mjs';
import { fetchPinterestInterestTaxonomyOutcome } from './trends-interest.mjs';

const PINTEREST_IDEAS_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i;

function canonicalizeIdeaUrl(rawUrl, fallbackName = '', fallbackId = null) {
  const cleaned = sanitizeHttpUrl(toSafePrimitiveString(rawUrl), { pinterestBase: true });
  if (cleaned && PINTEREST_IDEAS_URL_RE.test(cleaned)) {
    return cleaned.endsWith('/') ? cleaned : `${cleaned}/`;
  }
  const slug = slugifyInterestTerm(fallbackName || '');
  const idStr = normalizePinterestInterestId(fallbackId);
  if (slug && idStr) {
    return `https://www.pinterest.com/ideas/${slug}/${idStr}/`;
  }
  return slug ? `https://www.pinterest.com/ideas/${slug}/` : '';
}

/**
 * Normalizes stored or live `seo_breadcrumbs` into a full untruncated clickable
 * `/ideas/...` taxonomy chain, preserving the leaf `search_volume`.
 * Choice 1A: returns `[]` when Pinterest provides no real parent hierarchy
 * (empty crumbs or 1-element self-only crumb matching `keyword`).
 */
export function buildCanonicalTaxonomyChain(rawBreadcrumbs = [], {
  keyword = '',
  interestId = null,
  searchVolume = null
} = {}) {
  const normalized = normalizeTaxonomyBreadcrumbLinks(rawBreadcrumbs);
  const rawKw = toSafePrimitiveString(keyword).trim();
  const cleanKw = decodeHtmlEntities(rawKw).trim();
  const cleanKwSlug = rawKw ? slugifyInterestTerm(rawKw) : '';

  if (
    normalized.length === 0 ||
    (normalized.length === 1 && cleanKwSlug && slugifyInterestTerm(normalized[0].name) === cleanKwSlug)
  ) {
    return [];
  }

  const chain = normalized.map((c) => ({ name: c.name, url: c.url || '', id: normalizePinterestInterestId(c.id) }));
  const cleanId = normalizePinterestInterestId(interestId);
  const volNum = searchVolume !== null && searchVolume !== undefined && Number.isFinite(Number(searchVolume))
    ? Math.max(0, Math.round(Number(searchVolume)))
    : null;

  if (cleanKw) {
    const existingLeaf = chain.find(
      (c) => c.name.toLowerCase() === cleanKw.toLowerCase() || (cleanKwSlug && slugifyInterestTerm(c.name) === cleanKwSlug)
    );
    if (existingLeaf) {
      if (!existingLeaf.id && cleanId) existingLeaf.id = cleanId;
      if (!existingLeaf.url || (cleanId && !existingLeaf.url.includes(`/${cleanId}/`))) {
        existingLeaf.url = canonicalizeIdeaUrl(existingLeaf.url, rawKw, existingLeaf.id || cleanId);
      }
      if (volNum !== null) existingLeaf.search_volume = volNum;
    } else if (cleanId || volNum !== null) {
      chain.push({
        name: cleanKw,
        url: canonicalizeIdeaUrl('', rawKw, cleanId),
        id: cleanId,
        ...(volNum !== null ? { search_volume: volNum } : {})
      });
    }
  } else if (chain.length > 0 && volNum !== null) {
    chain[chain.length - 1].search_volume = volNum;
  }

  return chain;
}

/**
 * Persists resolved `InterestResource` taxonomy (`interest_id`, `search_volume`,
 * full clickable `seo_breadcrumbs`, `taxonomy_checked_at`) onto `tracked_keywords`.
 */
async function persistKeywordTaxonomy(sql, keywordId, interestInfo = {}, { keyword = '' } = {}) {
  const kid = Number(keywordId);
  if (typeof sql !== 'function' || !Number.isInteger(kid) || kid <= 0) return { updated: false };

  const interestId = normalizePinterestInterestId(interestInfo?.interest_id ?? interestInfo?.id);
  const rawVol = interestInfo?.internal_search_count ?? interestInfo?.search_volume ?? null;
  const searchVolume = (rawVol !== null && rawVol !== undefined && Number.isFinite(Number(rawVol)))
    ? Math.max(0, Math.round(Number(rawVol)))
    : null;

  const rawBreadcrumbs = Array.isArray(interestInfo?.seo_breadcrumb_links) && interestInfo.seo_breadcrumb_links.length > 0
    ? interestInfo.seo_breadcrumb_links
    : (Array.isArray(interestInfo?.seo_breadcrumbs) && interestInfo.seo_breadcrumbs.length > 0
      ? interestInfo.seo_breadcrumbs
      : (Array.isArray(interestInfo?.breadcrumbs) ? interestInfo.breadcrumbs : []));
  const canonicalChain = buildCanonicalTaxonomyChain(rawBreadcrumbs, {
    keyword: keyword || interestInfo?.name || interestInfo?.keyword || '',
    interestId,
    searchVolume
  });

  await sql`
    UPDATE tracked_keywords
    SET interest_id = COALESCE(${interestId}, interest_id),
        search_volume = COALESCE(${searchVolume}, search_volume),
        seo_breadcrumbs = CASE
          WHEN ${canonicalChain.length > 0} THEN ${jsonbParam(sql, canonicalChain)}
          ELSE seo_breadcrumbs
        END,
        taxonomy_checked_at = NOW(),
        updated_at = NOW()
    WHERE id = ${kid};
  `;

  return {
    updated: true,
    interest_id: interestId,
    search_volume: searchVolume,
    seo_breadcrumbs: canonicalChain
  };
}

/**
 * Checks workspace taxonomy refresh cadence (`0` = Manual, `7|14|30` days) and refreshes
 * `tracked_keywords` taxonomy/volume via `InterestResource` + `pinterest_interest_taxonomy`.
 * Preserves existing taxonomy state on transient upstream failures (anti-poisoning).
 */
export async function ensureKeywordTaxonomySynced(sql, {
  keywordId,
  keyword,
  interestId = null,
  taxonomyCheckedAt = null,
  refreshDays = 7,
  force = false,
  env = null,
  signal = null,
  fetchImpl = undefined
} = {}) {
  const kid = Number(keywordId);
  const cleanKw = toSafePrimitiveString(keyword).trim();
  if (!Number.isInteger(kid) || kid <= 0 || !cleanKw) return { skipped: true };

  if (!force && taxonomyCheckedAt) {
    const isManual = Number(refreshDays) === 0;
    if ((isManual || isValidPinterestInterestId(interestId)) && isInterestTaxonomyFresh(taxonomyCheckedAt, refreshDays)) {
      return { skipped: true, cached: true };
    }
  }

  try {
    const res = await fetchPinterestInterestTaxonomyOutcome(cleanKw, {
      sql,
      force,
      refreshDays,
      env,
      signal,
      fetchImpl,
      persistExpansions: false
    });
    if (res.outcome === 'transient_error') {
      return { updated: false, transient_error: true, status: res.status || null, reason: res.reason || 'transient_error' };
    }
    if (res.outcome !== 'mapped' || !res.data) {
      if (typeof sql === 'function') {
        await sql`
          UPDATE tracked_keywords
          SET taxonomy_checked_at = NOW(), updated_at = NOW()
          WHERE id = ${kid};
        `;
      }
      return { updated: false, found: false, mapped: false };
    }
    return await persistKeywordTaxonomy(sql, kid, res.data, { keyword: cleanKw });
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    const safeMsg = redactSecrets(err?.message || String(err));
    console.warn(`[taxonomy-service] Taxonomy sync warning for keyword ${kid}:`, safeMsg);
    return { updated: false, error: safeMsg };
  }
}
