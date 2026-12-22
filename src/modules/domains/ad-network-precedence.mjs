/**
 * src/modules/domains/ad-network-precedence.mjs
 *
 * Pure managed ad-partner host canonicalization, ads.txt line signature detection,
 * and deterministic precedence resolution for `src/modules/domains/ad-network-parser.mjs`.
 */

import {
  clampPgVarchar,
  stripPgNulAndLoneSurrogates
} from '../../domain/pg-payload-guards.mjs';

const MANAGED_PARTNER_ALIASES = [
  ['journeymv.com', 'journeymv.com'],
  ['mediavine.com', 'mediavine.com'],
  ['cafemedia.com', 'cafemedia.com'],
  ['raptive.com', 'cafemedia.com'],
  ['adthrive.com', 'cafemedia.com'],
  ['ezoic.com', 'ezoic.com'],
  ['ezoic.ai', 'ezoic.com'],
  ['ezoic.net', 'ezoic.com'],
  ['monumetric.com', 'monumetric.com'],
  ['thebloggernetwork.com', 'monumetric.com'],
  ['shemedia.com', 'shemedia.com'],
  ['freestar.com', 'freestar.com'],
  ['freestar.io', 'freestar.com'],
  ['playwire.com', 'playwire.com'],
  ['intergi.com', 'playwire.com'],
  ['snigel.com', 'snigel.com'],
  ['snigelweb.com', 'snigel.com'],
  ['hbagency.it', 'hbagency.it'],
  ['hbagency.com', 'hbagency.it']
];

const LINE_SIGNATURE_RULES = [
  { needles: ['journeymv.com', 'journey by mediavine'], manager: 'journeymv.com' },
  { needles: ['mediavine.com'], manager: 'mediavine.com' },
  { needles: ['cafemedia.com', 'raptive.com', 'adthrive.com'], manager: 'cafemedia.com' },
  { needles: ['ezoic.com', 'ezoic.ai', 'ezoic.net'], manager: 'ezoic.com' },
  { needles: ['thebloggernetwork.com', 'monumetric.com'], manager: 'monumetric.com' },
  { needles: ['shemedia.com'], manager: 'shemedia.com' },
  { needles: ['freestar.com', 'freestar.io'], manager: 'freestar.com' },
  { needles: ['playwire.com', 'intergi.com'], manager: 'playwire.com' },
  { needles: ['snigelweb.com', 'snigel.com'], manager: 'snigel.com' },
  { needles: ['hbagency.it', 'hbagency.com'], manager: 'hbagency.it' }
];

const MANAGER_PRECEDENCE_RULES = [
  { keys: ['journeymv.com'], networkKey: 'JOURNEY', manager: 'journeymv.com', fallbackSnippet: 'Journey by Mediavine' },
  { keys: ['mediavine.com'], networkKey: 'MEDIAVINE', manager: 'mediavine.com', fallbackSnippet: 'Mediavine Publisher Network' },
  { keys: ['cafemedia.com', 'raptive.com', 'adthrive.com'], networkKey: 'RAPTIVE', manager: 'cafemedia.com', fallbackSnippet: 'Raptive / CafeMedia' },
  { keys: ['ezoic.com'], networkKey: 'EZOIC', manager: 'ezoic.com', fallbackSnippet: 'Ezoic Ad Partner' },
  { keys: ['monumetric.com', 'thebloggernetwork.com'], networkKey: 'MONUMETRIC', manager: 'monumetric.com', fallbackSnippet: 'Monumetric' },
  { keys: ['shemedia.com'], networkKey: 'SHEMEDIA', manager: 'shemedia.com', fallbackSnippet: 'SheMedia Partner Network' },
  { keys: ['freestar.com', 'freestar.io'], networkKey: 'FREESTAR', manager: 'freestar.com', fallbackSnippet: 'Freestar' },
  { keys: ['playwire.com'], networkKey: 'PLAYWIRE', manager: 'playwire.com', fallbackSnippet: 'Playwire Media' },
  { keys: ['snigel.com'], networkKey: 'SNIGEL', manager: 'snigel.com', fallbackSnippet: 'Snigel AdEngine' },
  { keys: ['hbagency.it', 'hbagency.com', 'hbagency'], networkKey: 'HBAGENCY', manager: 'hbagency.it', fallbackSnippet: 'HBAgency Header Bidding' }
];

export function clampDomainAdsFields(row = {}) {
  const toNullable = (val, maxLen) => {
    if (val == null) return null;
    const clean = clampPgVarchar(val, maxLen, { trim: true });
    return clean || null;
  };
  return {
    ad_network: toNullable(row.ad_network, 64),
    ad_manager_domain: toNullable(row.ad_manager_domain, 255),
    primary_pub_id: toNullable(row.primary_pub_id, 128),
    previous_ad_network: toNullable(row.previous_ad_network, 64),
    ads_txt_status: toNullable(row.ads_txt_status, 32),
    raw_header_snippet: row.raw_header_snippet != null
      ? (stripPgNulAndLoneSurrogates(row.raw_header_snippet) || null)
      : null
  };
}

export function canonicalizeManagedPartnerHost(rawHost) {
  const host = clampPgVarchar(rawHost, 255, { trim: true }).toLowerCase().replace(/\.+$/, '');
  if (!host) return '';
  for (const [needle, canonical] of MANAGED_PARTNER_ALIASES) {
    if (host === needle || host.endsWith(`.${needle}`)) return canonical;
  }
  return host;
}

export function collectLinePartnerManagers(lowerLine, managerDomainsFound) {
  for (const rule of LINE_SIGNATURE_RULES) {
    if (rule.needles.some((needle) => lowerLine.includes(needle))) {
      managerDomainsFound.add(rule.manager);
    }
  }
}

export function resolveAdsTxtNetworkOutcome({
  managerDomainsFound,
  directPubIds,
  hasDirectAdSense,
  cleanLinesCount,
  headerSnippet,
  knownNetworks
}) {
  const snippet = clampPgVarchar(headerSnippet, 255, { trim: true });
  const rawPubId = Array.isArray(directPubIds) && directPubIds[0]
    ? clampPgVarchar(directPubIds[0], 128, { trim: true })
    : '';
  const primaryPubId = rawPubId || null;

  for (const rule of MANAGER_PRECEDENCE_RULES) {
    if (rule.keys.some((key) => managerDomainsFound.has(key))) {
      return {
        network: clampPgVarchar(knownNetworks[rule.networkKey], 64, { trim: true }),
        manager_domain: clampPgVarchar(rule.manager, 255, { trim: true }) || null,
        primary_pub_id: primaryPubId,
        raw_header_snippet: clampPgVarchar(snippet || rule.fallbackSnippet, 255, { trim: true })
      };
    }
  }

  // 11. Generic Declared Manager Domain (IAB standard managerdomain=...)
  if (managerDomainsFound.size > 0) {
    const declaredManager = clampPgVarchar(Array.from(managerDomainsFound)[0], 255, { trim: true });
    const derivedNetwork = clampPgVarchar(
      declaredManager.replace(/\.[a-z]+$/, '').toLowerCase(),
      64,
      { trim: true }
    ) || knownNetworks.AFFILIATE_ONLY;
    return {
      network: derivedNetwork,
      manager_domain: declaredManager || null,
      primary_pub_id: primaryPubId,
      raw_header_snippet: clampPgVarchar(snippet || `Managed by ${declaredManager}`, 255, { trim: true })
    };
  }

  // 12. Standalone AdSense (Has DIRECT google.com pub-id without third-party managers)
  if (hasDirectAdSense && primaryPubId) {
    return {
      network: clampPgVarchar(knownNetworks.ADSENSE, 64, { trim: true }),
      manager_domain: 'google.com',
      primary_pub_id: primaryPubId,
      raw_header_snippet: clampPgVarchar(snippet || 'Google AdSense', 255, { trim: true })
    };
  }

  // 13. Empty or zero-line ads.txt -> Affiliate / Direct Courses Only
  if (cleanLinesCount === 0) {
    return {
      network: clampPgVarchar(knownNetworks.AFFILIATE_ONLY, 64, { trim: true }),
      manager_domain: null,
      primary_pub_id: null,
      raw_header_snippet: 'No Ad Partners Declared (Affiliate / Course Model)'
    };
  }

  // 14. Miscellaneous programmatic setup
  return {
    network: clampPgVarchar(knownNetworks.AFFILIATE_ONLY, 64, { trim: true }),
    manager_domain: null,
    primary_pub_id: primaryPubId,
    raw_header_snippet: clampPgVarchar(snippet || 'Programmatic Display', 255, { trim: true })
  };
}
