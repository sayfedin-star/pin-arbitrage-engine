/**
 * src/modules/creators/creator-top-urls-format.mjs
 *
 * Extracted age-metadata & response formatting helpers for `creator-top-urls.mjs`
 * (`< 80 LOC`, 0 SCCs).
 */

import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { isSharedMultiTenantHost } from '../../domain/verified-domain-ownership.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { safeDestUrl, safeImageUrl } from './creator-top-url-pins.mjs';

function formatUrlPinAgeMeta({ pinCount = 1, lastPinDate = null, ageSpanDays = 0, nowMs = Date.now() } = {}) {
  const count = Math.max(0, Math.trunc(Number(pinCount) || 0));
  const span = Math.max(0, Math.trunc(Number(ageSpanDays) || 0));
  const parsedLast = lastPinDate ? Date.parse(String(lastPinDate)) : NaN;
  const latestAgeDays = Number.isFinite(parsedLast)
    ? Math.max(0, Math.floor((nowMs - parsedLast) / 86_400_000))
    : null;
  if (latestAgeDays === null) {
    return { latest_pin_age_days: null, age_span_days: span, pin_age_label: null };
  }
  const latestPart = latestAgeDays < 1 ? '<1d old' : `${latestAgeDays}d old`;
  const pinAgeLabel = count <= 1 ? latestPart : `Latest: ${latestPart} · Span: ${span}d`;
  return {
    latest_pin_age_days: latestAgeDays,
    age_span_days: span,
    pin_age_label: pinAgeLabel
  };
}

export function formatTopUrlsResponse({
  rows,
  dossierDomainSet,
  primaryDomain,
  verifiedDomains,
  includeCuratorsInQuery,
  activeScope,
  pNum,
  pLim
}) {
  const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;
  const total_pages = Math.ceil(total / pLim);

  return {
    urls: rows.map((r) => {
      const rkList = Array.isArray(r.ranked_keywords) ? r.ranked_keywords : [];
      const normDom = normalizeExternalDomain(r?.domain);
      const isDomWatchlisted = Boolean(r.is_domain_watchlisted);
      const pinCount = Number(r.pin_count || 0);
      const ageMeta = formatUrlPinAgeMeta({
        pinCount,
        lastPinDate: r.last_pin_date || r.first_pin_date || null,
        ageSpanDays: r.age_span_days
      });
      return {
        clean_slug: r.clean_slug,
        sample_url: safeDestUrl(r.sample_url),
        ...(r.top_pin_image !== undefined ? { top_pin_image: safeImageUrl(r.top_pin_image) } : {}),
        domain: r.domain,
        pin_count: pinCount,
        official_pin_count: Number(r.official_pin_count || 0),
        curator_pin_count: Number(r.curator_pin_count || 0),
        total_saves: Number(r.total_saves || 0),
        avg_saves: Number(r.avg_saves || 0),
        total_repins: Number(r.total_repins || 0),
        velocity_24h: (r.velocity_24h !== null && r.velocity_24h !== undefined && Number.isFinite(Number(r.velocity_24h))) ? Number(r.velocity_24h) : null,
        latest_pin_age_days: ageMeta.latest_pin_age_days,
        age_span_days: ageMeta.age_span_days,
        pin_age_label: ageMeta.pin_age_label,
        is_domain_watchlisted: isDomWatchlisted,
        has_domain_dossier: Boolean(isDomWatchlisted || (normDom && dossierDomainSet.has(normDom))),
        ranked_keywords: rkList.map((kw) => {
          const decodedKw = kw?.keyword ? decodeHtmlEntities(kw.keyword) : '';
          return {
            ...kw,
            keyword: decodedKw,
            keyword_slug: kw?.keyword_slug || (decodedKw ? toCanonicalKeywordSlug(decodedKw) : '')
          };
        }),
        first_pin_date: r.first_pin_date,
        last_pin_date: r.last_pin_date,
        is_product: Boolean(r.is_product),
        is_affiliate: Boolean(r.is_affiliate || (normDom && isSharedMultiTenantHost(normDom)))
      };
    }),
    total,
    primary_domain: primaryDomain || null,
    verified_domains: verifiedDomains,
    include_curators: includeCuratorsInQuery,
    scope: activeScope,
    page: pNum,
    limit: pLim,
    total_pages
  };
}
