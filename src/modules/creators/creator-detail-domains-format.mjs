/**
 * src/modules/creators/creator-detail-domains-format.mjs
 *
 * Layer 4a leaf formatting helpers for `creator-detail-domains.mjs` (`<= 120 NL`, 0 SCCs).
 * Normalizes verified/primary domain hosts and builds the canonical V6 Creator Studio
 * `domains[]` and `linkless_summary` response payloads while preserving Day-1 `null`
 * velocity/delta honesty.
 */

import { roundTo } from '../../utils.mjs';
import { isPinterestInternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { isSharedMultiTenantHost } from '../../domain/verified-domain-ownership.mjs';

export function toFiniteNumber(val, fallback = 0) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeDomainHost(raw) {
  return String(raw || '').trim().toLowerCase().replace(/^www\./, '');
}

const round1 = (val) => roundTo(val, 1, 0);
const round2 = (val) => roundTo(val, 2, 0);

/**
 * Formats raw SQL `domains_json` into the sorted canonical V6 Creator Studio `domains[]` array.
 */
export function buildFormattedCreatorDomains({
  rawDomains = [],
  totalPins = 0,
  cleanPrimary = '',
  verifiedDomains = [],
  dossierDomainSet = null
} = {}) {
  let parsed = rawDomains;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch (_) { parsed = []; }
  }
  const verifiedSet = new Set(
    (Array.isArray(verifiedDomains) ? verifiedDomains : [])
      .map((d) => normalizeDomainHost(d))
      .filter((d) => d && !isSharedMultiTenantHost(d))
  );
  const list = Array.isArray(parsed) ? parsed : [];

  const domains = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const dom = normalizeDomainHost(item.domain);
    if (!dom || !dom.includes('.') || isPinterestInternalDomain(dom)) continue;
    const pinCount = Math.max(0, Math.trunc(toFiniteNumber(item.pin_count, 0)));
    if (pinCount <= 0) continue;
    const sharePct = totalPins > 0 ? round1((pinCount / totalPins) * 100) : 0;
    const savesRaw = item.total_saves;
    const hasSaves = savesRaw !== null && savesRaw !== undefined && savesRaw !== '' && Number.isFinite(Number(savesRaw));
    const velRaw = item.daily_saves_velocity;
    const hasVel = velRaw !== null && velRaw !== undefined && velRaw !== '' && Number.isFinite(Number(velRaw));
    const deltaRaw = item.delta_saves_24h;
    const hasDelta = deltaRaw !== null && deltaRaw !== undefined && deltaRaw !== '' && Number.isFinite(Number(deltaRaw));
    const isWatchlisted = Boolean(item.is_watchlisted);
    domains.push({
      domain: dom,
      is_primary: Boolean(item.is_primary === true || (cleanPrimary && dom === cleanPrimary)),
      is_verified_domain: verifiedSet.has(dom),
      pin_count: pinCount,
      share_pct: sharePct,
      total_saves: hasSaves ? Math.max(0, Math.trunc(Number(savesRaw))) : null,
      daily_saves_velocity: hasVel ? round2(velRaw) : null,
      delta_saves_24h: hasDelta ? Math.round(Number(deltaRaw)) : null,
      is_watchlisted: isWatchlisted,
      has_domain_dossier: Boolean(isWatchlisted || item.has_domain_dossier === true || (dossierDomainSet && dossierDomainSet.has(dom)))
    });
  }

  domains.sort((a, b) => {
    if (a.is_primary !== b.is_primary) return a.is_primary ? -1 : 1;
    if (b.pin_count !== a.pin_count) return b.pin_count - a.pin_count;
    const aNull = a.total_saves === null || a.total_saves === undefined;
    const bNull = b.total_saves === null || b.total_saves === undefined;
    if (aNull !== bNull) return aNull ? 1 : -1;
    if (!aNull && b.total_saves !== a.total_saves) return b.total_saves - a.total_saves;
    return a.domain.localeCompare(b.domain);
  });

  return domains;
}

/**
 * Formats linkless pin counts into the canonical `linkless_summary` block.
 */
export function buildCreatorLinklessSummary(linklessPinCount = 0, totalPins = 0) {
  const cleanLinkless = Math.max(0, Math.trunc(toFiniteNumber(linklessPinCount, 0)));
  return {
    pin_count: cleanLinkless,
    share_pct: totalPins > 0 ? round1((cleanLinkless / totalPins) * 100) : 0
  };
}
