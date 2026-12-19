/**
 * src/modules/domains/ad-network-precedence.mjs
 *
 * Pure managed ad-partner host canonicalization, ads.txt line signature detection,
 * and deterministic precedence resolution for `src/modules/domains/ad-network-parser.mjs`.
 */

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

export function canonicalizeManagedPartnerHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.+$/, '');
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
  const snippet = headerSnippet.slice(0, 255);
  const primaryPubId = directPubIds[0] || null;

  for (const rule of MANAGER_PRECEDENCE_RULES) {
    if (rule.keys.some((key) => managerDomainsFound.has(key))) {
      return {
        network: knownNetworks[rule.networkKey],
        manager_domain: rule.manager,
        primary_pub_id: primaryPubId,
        raw_header_snippet: snippet || rule.fallbackSnippet
      };
    }
  }

  // 11. Generic Declared Manager Domain (IAB standard managerdomain=...)
  if (managerDomainsFound.size > 0) {
    const declaredManager = Array.from(managerDomainsFound)[0];
    return {
      network: declaredManager.replace(/\.[a-z]+$/, '').toLowerCase(),
      manager_domain: declaredManager,
      primary_pub_id: primaryPubId,
      raw_header_snippet: snippet || `Managed by ${declaredManager}`
    };
  }

  // 12. Standalone AdSense (Has DIRECT google.com pub-id without third-party managers)
  if (hasDirectAdSense && directPubIds.length > 0) {
    return {
      network: knownNetworks.ADSENSE,
      manager_domain: 'google.com',
      primary_pub_id: directPubIds[0],
      raw_header_snippet: snippet || 'Google AdSense'
    };
  }

  // 13. Empty or zero-line ads.txt -> Affiliate / Direct Courses Only
  if (cleanLinesCount === 0) {
    return {
      network: knownNetworks.AFFILIATE_ONLY,
      manager_domain: null,
      primary_pub_id: null,
      raw_header_snippet: 'No Ad Partners Declared (Affiliate / Course Model)'
    };
  }

  // 14. Miscellaneous programmatic setup
  return {
    network: knownNetworks.AFFILIATE_ONLY,
    manager_domain: null,
    primary_pub_id: primaryPubId,
    raw_header_snippet: snippet || 'Programmatic Display'
  };
}
