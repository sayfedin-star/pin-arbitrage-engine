/**
 * src/modules/domains/ad-network-parser.mjs
 *
 * Pure ads.txt IAB OpenRTB parser, known ad network display registry,
 * and monetization record normalizer.
 * Extracted from src/modules/domains/ad-network-service.mjs.
 */

const VALID_MANAGER_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const VALID_GOOGLE_PUB_ID_RE = /^pub-[a-z0-9]+$/i;
const HTML_STRUCTURAL_RE = /<(?:!doctype\s+html|html|head|body|script|noscript|title|meta|div|iframe|style|link)(?=[\s/>])|<\/(?:html|head|body|script|title|div)\s*>/i;
const WAF_CHALLENGE_TEXT_RE = /\b(?:just a moment|attention required|checking your browser|cf-browser-verification|cf_chl_opt|enable javascript and cookies|access denied|ddos-guard|sucuri website firewall|incapsula incident|datadome|perimeterx|verify you are human|bot protection|challenge-platform|ray id:)\b/i;
const ADS_TXT_SELLER_LINE_RE = /^[a-z0-9.-]+\.[a-z]{2,63}\s*,\s*[^\s,#]+\s*,\s*(?:direct|reseller)(?:\s*,|\s*$)/im;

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

function canonicalizeManagedPartnerHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return '';
  for (const [needle, canonical] of MANAGED_PARTNER_ALIASES) {
    if (host === needle || host.endsWith(`.${needle}`)) return canonical;
  }
  return host;
}

/**
 * Returns true if a response snippet looks like a WAF/bot challenge interstitial
 * (used on HTTP 404/410 responses where standard non-challenged 404 HTML is allowed).
 */
export function isWafChallengeSnippet(rawText) {
  if (!rawText || typeof rawText !== 'string') return false;
  const sample = rawText.replace(/^\uFEFF/, '').slice(0, 16384);
  if (WAF_CHALLENGE_TEXT_RE.test(sample)) return true;
  const lower = sample.toLowerCase();
  if (lower.includes('cloudflare') && /\b(?:challenge|blocked|denied|captcha|firewall|ray id|error 10\d\d|security check)\b/i.test(lower)) {
    return true;
  }
  return false;
}

/**
 * Returns true if a 2xx response body is an HTML document, SPA catch-all shell,
 * XML wrapper, or WAF/challenge interstitial rather than authentic plain-text ads.txt.
 */
export function isHtmlOrChallengeBody(rawText) {
  if (!rawText || typeof rawText !== 'string') return false;
  const stripped = rawText.replace(/^\uFEFF/, '').trimStart();
  if (!stripped) return false;
  const sample = stripped.slice(0, 16384);
  if (HTML_STRUCTURAL_RE.test(sample) || /^<\?xml\b/i.test(sample)) {
    return true;
  }
  const uncommentedSample = sample
    .split('\n')
    .map((l) => l.split('#')[0].trim())
    .filter(Boolean)
    .join('\n');
  if (!ADS_TXT_SELLER_LINE_RE.test(uncommentedSample) && isWafChallengeSnippet(uncommentedSample)) {
    return true;
  }
  return false;
}

export const KNOWN_AD_NETWORKS = {
  RAPTIVE: 'raptive',
  MEDIAVINE: 'mediavine',
  JOURNEY: 'journey',
  EZOIC: 'ezoic',
  HBAGENCY: 'hbagency',
  MONUMETRIC: 'monumetric',
  SHEMEDIA: 'shemedia',
  FREESTAR: 'freestar',
  PLAYWIRE: 'playwire',
  SNIGEL: 'snigel',
  ADSENSE: 'adsense',
  AFFILIATE_ONLY: 'affiliate_only',
  ORGANIC_UNLINKED: 'organic_unlinked',
  PROTECTED: 'protected',
  FAILED: 'failed',
  UNCHECKED: 'unchecked'
};

export const AD_NETWORK_DISPLAY_CONFIG = {
  [KNOWN_AD_NETWORKS.RAPTIVE]: {
    label: 'Raptive',
    badge: 'Raptive',
    icon: 'gem',
    colorClasses: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30'
  },
  [KNOWN_AD_NETWORKS.MEDIAVINE]: {
    label: 'Mediavine',
    badge: 'Mediavine',
    icon: 'sparkles',
    colorClasses: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
  },
  [KNOWN_AD_NETWORKS.HBAGENCY]: {
    label: 'HBAgency',
    badge: 'HBAgency',
    icon: 'zap',
    colorClasses: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
  },
  [KNOWN_AD_NETWORKS.JOURNEY]: {
    label: 'Journey',
    badge: 'Journey',
    icon: 'rocket',
    colorClasses: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30'
  },
  [KNOWN_AD_NETWORKS.EZOIC]: {
    label: 'Ezoic',
    badge: 'Ezoic',
    icon: 'zap',
    colorClasses: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30'
  },
  [KNOWN_AD_NETWORKS.MONUMETRIC]: {
    label: 'Monumetric',
    badge: 'Monumetric',
    icon: 'bar-chart-2',
    colorClasses: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30'
  },
  [KNOWN_AD_NETWORKS.SHEMEDIA]: {
    label: 'SheMedia',
    badge: 'SheMedia',
    icon: 'flower',
    colorClasses: 'bg-pink-500/15 text-pink-700 dark:text-pink-300 border-pink-500/30'
  },
  [KNOWN_AD_NETWORKS.FREESTAR]: {
    label: 'Freestar',
    badge: 'Freestar',
    icon: 'star',
    colorClasses: 'bg-yellow-500/15 text-yellow-700 dark:text-yellow-300 border-yellow-500/30'
  },
  [KNOWN_AD_NETWORKS.PLAYWIRE]: {
    label: 'Playwire',
    badge: 'Playwire',
    icon: 'gamepad-2',
    colorClasses: 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30'
  },
  [KNOWN_AD_NETWORKS.SNIGEL]: {
    label: 'Snigel',
    badge: 'Snigel',
    icon: 'activity',
    colorClasses: 'bg-teal-500/15 text-teal-700 dark:text-teal-300 border-teal-500/30'
  },
  [KNOWN_AD_NETWORKS.ADSENSE]: {
    label: 'AdSense',
    badge: 'AdSense',
    icon: 'circle-dollar-sign',
    colorClasses: 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30'
  },
  [KNOWN_AD_NETWORKS.AFFILIATE_ONLY]: {
    label: 'Affiliate Only',
    badge: 'Affiliate Only',
    icon: 'shopping-cart',
    colorClasses: 'bg-slate-500/10 text-slate-700 dark:text-slate-300 border-slate-500/20'
  },
  [KNOWN_AD_NETWORKS.ORGANIC_UNLINKED]: {
    label: 'Organic / Linkless',
    badge: 'Organic / Linkless',
    icon: 'layers',
    colorClasses: 'bg-slate-500/10 text-slate-700 dark:text-slate-300 border-slate-500/20'
  },
  [KNOWN_AD_NETWORKS.PROTECTED]: {
    label: 'Protected',
    badge: 'Cloudflare Bot Shield',
    icon: 'shield',
    colorClasses: 'bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/30'
  },
  [KNOWN_AD_NETWORKS.FAILED]: {
    label: 'Unchecked / Failed',
    badge: 'Unchecked',
    icon: 'help-circle',
    colorClasses: 'bg-slate-400/10 text-slate-500 border-slate-300 dark:border-slate-700'
  }
};

/**
 * Parses ads.txt content according to IAB OpenRTB specs and identifies primary ad manager.
 */
export function parseAdsTxtContent(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return {
      network: KNOWN_AD_NETWORKS.AFFILIATE_ONLY,
      manager_domain: null,
      primary_pub_id: null,
      raw_header_snippet: null
    };
  }

  if (isHtmlOrChallengeBody(rawText)) {
    return {
      network: KNOWN_AD_NETWORKS.PROTECTED,
      manager_domain: null,
      primary_pub_id: null,
      raw_header_snippet: 'HTML / Challenge Interstitial Detected'
    };
  }

  const lines = rawText.replace(/^\uFEFF/, '').split('\n');
  const cleanLines = [];
  let headerSnippet = '';

  for (let i = 0; i < Math.min(lines.length, 30); i++) {
    const l = lines[i].trim();
    if (l.startsWith('#')) {
      headerSnippet += (headerSnippet ? ' | ' : '') + l.replace(/^#+\s*/, '');
    }
  }

  const managerDomainsFound = new Set();
  const directPubIds = [];
  let hasDirectAdSense = false;

  for (const line of lines) {
    // Strip inline `#` comments BEFORE matching ad network signatures so commented-out entries never false-positive
    const uncommented = line.split('#')[0].trim();
    if (!uncommented) continue;
    const lower = uncommented.toLowerCase();

    // Check managerdomain= parameter (IAB Tech Lab standard) with strict FQDN validation
    const mgrMatch = lower.match(/^managerdomain\s*=\s*(.+)$/);
    if (mgrMatch) {
      const mDom = mgrMatch[1].trim().split(',')[0]?.trim().replace(/\.+$/, '');
      if (mDom && mDom.length <= 120 && VALID_MANAGER_DOMAIN_RE.test(mDom)) {
        managerDomainsFound.add(canonicalizeManagedPartnerHost(mDom));
      }
      continue;
    }

    // Ignore non-manager IAB directives (ownerdomain, contact, subdomain, inventorypartnerdomain)
    if (/^(?:ownerdomain|contact|subdomain|inventorypartnerdomain)\s*=/i.test(lower)) {
      continue;
    }

    if (lower.includes('journeymv.com') || lower.includes('journey by mediavine')) {
      managerDomainsFound.add('journeymv.com');
    }
    if (lower.includes('mediavine.com')) {
      managerDomainsFound.add('mediavine.com');
    }
    if (lower.includes('cafemedia.com') || lower.includes('raptive.com') || lower.includes('adthrive.com')) {
      managerDomainsFound.add('cafemedia.com');
    }
    if (lower.includes('ezoic.com') || lower.includes('ezoic.ai') || lower.includes('ezoic.net')) {
      managerDomainsFound.add('ezoic.com');
    }
    if (lower.includes('thebloggernetwork.com') || lower.includes('monumetric.com')) {
      managerDomainsFound.add('monumetric.com');
    }
    if (lower.includes('shemedia.com')) {
      managerDomainsFound.add('shemedia.com');
    }
    if (lower.includes('freestar.com') || lower.includes('freestar.io')) {
      managerDomainsFound.add('freestar.com');
    }
    if (lower.includes('playwire.com') || lower.includes('intergi.com')) {
      managerDomainsFound.add('playwire.com');
    }
    if (lower.includes('snigelweb.com') || lower.includes('snigel.com')) {
      managerDomainsFound.add('snigel.com');
    }
    if (lower.includes('hbagency.it') || lower.includes('hbagency.com')) {
      managerDomainsFound.add('hbagency.it');
    }

    cleanLines.push(uncommented);
    const parts = uncommented.split(',').map(p => p.trim());
    if (parts.length >= 3) {
      const exchange = parts[0].toLowerCase();
      const pubId = parts[1];
      const rel = parts[2]?.toUpperCase();

      if (exchange === 'google.com' && VALID_GOOGLE_PUB_ID_RE.test(pubId) && rel === 'DIRECT') {
        hasDirectAdSense = true;
        directPubIds.push(pubId);
      }
    }
  }

  // Precedence Resolution
  // 1. Journey by Mediavine (explicit sub-network)
  if (managerDomainsFound.has('journeymv.com')) {
    return {
      network: KNOWN_AD_NETWORKS.JOURNEY,
      manager_domain: 'journeymv.com',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'Journey by Mediavine'
    };
  }

  // 2. Mediavine
  if (managerDomainsFound.has('mediavine.com')) {
    return {
      network: KNOWN_AD_NETWORKS.MEDIAVINE,
      manager_domain: 'mediavine.com',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'Mediavine Publisher Network'
    };
  }

  // 3. Raptive (CafeMedia / AdThrive)
  if (managerDomainsFound.has('cafemedia.com') || managerDomainsFound.has('raptive.com') || managerDomainsFound.has('adthrive.com')) {
    return {
      network: KNOWN_AD_NETWORKS.RAPTIVE,
      manager_domain: 'cafemedia.com',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'Raptive / CafeMedia'
    };
  }

  // 4. Ezoic
  if (managerDomainsFound.has('ezoic.com')) {
    return {
      network: KNOWN_AD_NETWORKS.EZOIC,
      manager_domain: 'ezoic.com',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'Ezoic Ad Partner'
    };
  }

  // 5. Monumetric
  if (managerDomainsFound.has('monumetric.com') || managerDomainsFound.has('thebloggernetwork.com')) {
    return {
      network: KNOWN_AD_NETWORKS.MONUMETRIC,
      manager_domain: 'monumetric.com',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'Monumetric'
    };
  }

  // 6. SheMedia
  if (managerDomainsFound.has('shemedia.com')) {
    return {
      network: KNOWN_AD_NETWORKS.SHEMEDIA,
      manager_domain: 'shemedia.com',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'SheMedia Partner Network'
    };
  }

  // 7. Freestar
  if (managerDomainsFound.has('freestar.com') || managerDomainsFound.has('freestar.io')) {
    return {
      network: KNOWN_AD_NETWORKS.FREESTAR,
      manager_domain: 'freestar.com',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'Freestar'
    };
  }

  // 8. Playwire
  if (managerDomainsFound.has('playwire.com')) {
    return {
      network: KNOWN_AD_NETWORKS.PLAYWIRE,
      manager_domain: 'playwire.com',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'Playwire Media'
    };
  }

  // 9. Snigel
  if (managerDomainsFound.has('snigel.com')) {
    return {
      network: KNOWN_AD_NETWORKS.SNIGEL,
      manager_domain: 'snigel.com',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'Snigel AdEngine'
    };
  }

  // 10. HBAgency Header Bidding
  if (managerDomainsFound.has('hbagency.it') || managerDomainsFound.has('hbagency.com') || managerDomainsFound.has('hbagency')) {
    return {
      network: KNOWN_AD_NETWORKS.HBAGENCY,
      manager_domain: 'hbagency.it',
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || 'HBAgency Header Bidding'
    };
  }

  // 11. Generic Declared Manager Domain (IAB standard managerdomain=...)
  if (managerDomainsFound.size > 0) {
    const declaredManager = Array.from(managerDomainsFound)[0];
    return {
      network: declaredManager.replace(/\.[a-z]+$/, '').toLowerCase(),
      manager_domain: declaredManager,
      primary_pub_id: directPubIds[0] || null,
      raw_header_snippet: headerSnippet.slice(0, 255) || `Managed by ${declaredManager}`
    };
  }

  // 12. Standalone AdSense (Has DIRECT google.com pub-id without third-party managers)
  if (hasDirectAdSense && directPubIds.length > 0) {
    return {
      network: KNOWN_AD_NETWORKS.ADSENSE,
      manager_domain: 'google.com',
      primary_pub_id: directPubIds[0],
      raw_header_snippet: headerSnippet.slice(0, 255) || 'Google AdSense'
    };
  }

  // 13. Empty or zero-line ads.txt -> Affiliate / Direct Courses Only
  if (cleanLines.length === 0) {
    return {
      network: KNOWN_AD_NETWORKS.AFFILIATE_ONLY,
      manager_domain: null,
      primary_pub_id: null,
      raw_header_snippet: 'No Ad Partners Declared (Affiliate / Course Model)'
    };
  }

  // 14. Miscellaneous programmatic setup
  return {
    network: KNOWN_AD_NETWORKS.AFFILIATE_ONLY,
    manager_domain: null,
    primary_pub_id: directPubIds[0] || null,
    raw_header_snippet: headerSnippet.slice(0, 255) || 'Programmatic Display'
  };
}

/**
 * Ensures network_history is always a parsed Array and not a raw JSON string
 */
export function normalizeMonetizationRecord(record) {
  if (!record) return null;
  const rawHist = record.network_history ?? record.ad_network_history;
  let history = [];
  if (Array.isArray(rawHist)) {
    history = rawHist;
  } else if (typeof rawHist === 'string' && rawHist.trim()) {
    try {
      const parsed = JSON.parse(rawHist);
      history = Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      history = [];
    }
  }

  const currentNet = record.current_ad_network ?? record.ad_network ?? 'unchecked';
  const switchedAt = record.switched_at ?? record.ad_switched_at ?? null;
  const checkedAt = record.checked_at ?? record.ads_checked_at ?? null;

  return {
    ...record,
    current_ad_network: currentNet,
    ad_network: currentNet,
    switched_at: switchedAt,
    ad_switched_at: switchedAt,
    checked_at: checkedAt,
    network_history: history,
    ad_network_history: history
  };
}
