/**
 * src/modules/domains/ad-network-parser.mjs
 *
 * Pure ads.txt IAB OpenRTB parser, known ad network display registry,
 * and monetization record normalizer.
 * Extracted from src/modules/domains/ad-network-service.mjs.
 */

import { stripPgNulAndLoneSurrogates } from '../../domain/pg-payload-guards.mjs';
import {
  canonicalizeManagedPartnerHost,
  collectLinePartnerManagers,
  resolveAdsTxtNetworkOutcome
} from './ad-network-precedence.mjs';

const VALID_MANAGER_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const VALID_GOOGLE_PUB_ID_RE = /^pub-[a-z0-9]{1,64}$/i;
const HTML_STRUCTURAL_RE = /<(?:!doctype\s+html|html|head|body|script|noscript|title|meta|div|iframe|style|link)(?=[\s/>])|<\/(?:html|head|body|script|title|div)\s*>/i;
const WAF_CHALLENGE_TEXT_RE = /\b(?:just a moment|attention required|checking your browser|cf-browser-verification|cf_chl_opt|enable javascript and cookies|access denied|ddos-guard|sucuri website firewall|incapsula incident|datadome|perimeterx|verify you are human|bot protection|challenge-platform|ray id:)\b/i;
const ADS_TXT_SELLER_LINE_RE = /^[a-z0-9.-]+\.[a-z]{2,63}\s*,\s*[^\s,#]+\s*,\s*(?:direct|reseller)(?:\s*,|\s*$)/im;

/**
 * Returns true if a response snippet looks like a WAF/bot challenge interstitial
 * (used on HTTP 404/410 responses where standard non-challenged 404 HTML is allowed).
 */
export function isWafChallengeSnippet(rawText) {
  if (!rawText || typeof rawText !== 'string') return false;
  const sample = stripPgNulAndLoneSurrogates(rawText.slice(0, 32768)).replace(/^\uFEFF/, '').slice(0, 16384);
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
  const stripped = stripPgNulAndLoneSurrogates(rawText.slice(0, 32768)).replace(/^\uFEFF/, '').trimStart();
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

  const cleanRaw = stripPgNulAndLoneSurrogates(rawText);
  if (isHtmlOrChallengeBody(cleanRaw)) {
    return {
      network: KNOWN_AD_NETWORKS.PROTECTED,
      manager_domain: null,
      primary_pub_id: null,
      raw_header_snippet: 'HTML / Challenge Interstitial Detected'
    };
  }

  const lines = cleanRaw.replace(/^\uFEFF/, '').split('\n');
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
    const mgrMatch = lower.match(/^managerdomain\s*=(.+)$/);
    if (mgrMatch) {
      const mDom = mgrMatch[1].trim().split(',')[0]?.trim().replace(/\.+$/, '');
      if (mDom && mDom.length <= 253 && VALID_MANAGER_DOMAIN_RE.test(mDom)) {
        managerDomainsFound.add(canonicalizeManagedPartnerHost(mDom));
      }
      continue;
    }

    // Ignore non-manager IAB directives (ownerdomain, contact, subdomain, inventorypartnerdomain)
    if (/^(?:ownerdomain|contact|subdomain|inventorypartnerdomain)\s*=/i.test(lower)) {
      continue;
    }

    collectLinePartnerManagers(lower, managerDomainsFound);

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

  return resolveAdsTxtNetworkOutcome({
    managerDomainsFound,
    directPubIds,
    hasDirectAdSense,
    cleanLinesCount: cleanLines.length,
    headerSnippet,
    knownNetworks: KNOWN_AD_NETWORKS
  });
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
