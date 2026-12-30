/**
 * scripts/lib/domain-enrich-manifest.mjs
 *
 * Stage-0 snapshot manifest persistence (delegated to `trends-cache-manifest-ssot.mjs`,
 * OID 3802 `jsonbParam`, bounded 2h TTL), soft wall-clock constant, and re-exported SSOT
 * `checkPinBackedRollupDue` from `src/modules/domains/enrichment-due-sql.mjs` (`<= 90 NL`, 0 SCCs).
 */

import { normalizeExternalDomain } from '../../src/domain/pin-intelligence-domain.mjs';
import { parseStrictPositiveInt } from '../../src/lib/validators.mjs';
import { checkPinBackedRollupDue } from '../../src/modules/domains/enrichment-due-sql.mjs';
import {
  TRANSIENT_MANIFEST_TTL_SECONDS,
  buildTrendsCacheManifestKey,
  saveTrendsCacheManifestSnapshot,
  loadTrendsCacheManifestSnapshot
} from './trends-cache-manifest-ssot.mjs';

export { checkPinBackedRollupDue };

export const DOMAIN_MANIFEST_CACHE_KIND = 'domain_enrich_manifest';
const DOMAIN_MANIFEST_COUNTRY = 'GL';
export const DOMAIN_SOFT_WALL_CLOCK_MS = 35 * 60 * 1000;

function normalizeDomainList(domains = []) {
  if (!Array.isArray(domains) || domains.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const raw of domains) {
    const dom = normalizeExternalDomain(raw);
    if (!dom || seen.has(dom)) continue;
    seen.add(dom);
    out.push(dom);
  }
  return out;
}

export function buildDomainManifestKey({ mode = 'all', workspaceId = null, folderId = null } = {}) {
  const scopeTag = folderId ? `f${folderId}` : (workspaceId ? `w${workspaceId}` : 'all');
  return buildTrendsCacheManifestKey({ prefix: 'domain-manifest', mode: mode || 'all', scopeTag });
}

export async function saveDomainManifestSnapshot(sql, {
  key = '', mode = 'all', workspaceId = null, folderId = null,
  whoisDomains = [], adsDomains = [], ttlSeconds = TRANSIENT_MANIFEST_TTL_SECONDS
} = {}) {
  const cleanKey = String(key || '').trim().slice(0, 255);
  const cleanWhois = normalizeDomainList(whoisDomains);
  const cleanAds = normalizeDomainList(adsDomains);
  if (typeof sql !== 'function' || !cleanKey || (cleanWhois.length === 0 && cleanAds.length === 0)) {
    return { saved: false, key: cleanKey, whoisCount: cleanWhois.length, adsCount: cleanAds.length };
  }
  const payload = {
    version: 1,
    mode: String(mode || 'all'),
    workspace_id: parseStrictPositiveInt(workspaceId),
    folder_id: parseStrictPositiveInt(folderId),
    created_at: new Date().toISOString(),
    whois_domains: cleanWhois,
    ads_domains: cleanAds
  };
  const saved = await saveTrendsCacheManifestSnapshot(sql, {
    cacheKind: DOMAIN_MANIFEST_CACHE_KIND,
    country: DOMAIN_MANIFEST_COUNTRY,
    key: cleanKey,
    payload,
    ttlSeconds
  });
  return { saved, key: cleanKey, whoisCount: cleanWhois.length, adsCount: cleanAds.length };
}

export async function loadDomainManifestSnapshot(sql, { key = '' } = {}) {
  const payload = await loadTrendsCacheManifestSnapshot(sql, {
    cacheKind: DOMAIN_MANIFEST_CACHE_KIND,
    country: DOMAIN_MANIFEST_COUNTRY,
    key
  });
  if (!payload || typeof payload !== 'object') return null;
  return {
    whoisDomains: normalizeDomainList(payload.whois_domains),
    adsDomains: normalizeDomainList(payload.ads_domains)
  };
}
