/**
 * Bidirectional Verified Domain Ownership SSOT (`src/domain/verified-domain-ownership.mjs`)
 *
 * Layer-0 pure leaf (imports ONLY `./normalizers.mjs` and `./pin-intelligence-domain.mjs`,
 * preserving a strict 0-SCC module DAG across `src/`, `scripts/`, and `workers/`).
 *
 * Centralizes:
 * - Shared multi-tenant / marketplace / affiliate / link-in-bio / social host registry
 * - `isSharedMultiTenantHost` (including subdomains, Pinterest-internal hosts, regional ccTLDs)
 * - `normalizeDomainOfficialUser` & `extractDomainOfficialUser`
 * - `resolveCreatorVerifiedDomains` (1 Creator -> N Claimed Independent Domains)
 * - `resolveVerifiedDomainOwner` (1 Independent Domain -> 1 Authoritative Verified Owner)
 */

import {
  decodeHtmlEntities,
  normalizePinterestUsername,
  toSafePrimitiveString
} from './normalizers.mjs';
import {
  PINTEREST_INTERNAL_REGEX_SOURCE,
  extractCandidateHostname,
  normalizeCleanDomain,
  normalizeExternalDomain
} from './pin-intelligence-domain.mjs';

export const SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY = Object.freeze([
  // Marketplaces & affiliate storefronts
  'amazon.com',
  'amzn.com',
  'amzn.to',
  'amzn.eu',
  'amzn.asia',
  'a.co',
  'etsy.com',
  'etsy.me',
  'ebay.com',
  'walmart.com',
  'target.com',
  'aliexpress.com',
  'temu.com',
  'shein.com',
  'redbubble.com',
  'zazzle.com',
  'society6.com',
  'teacherspayteachers.com',
  // Creator commerce & affiliate networks
  'payhip.com',
  'shopmy.us',
  'myshop.my',
  'selar.co',
  'stan.store',
  'gumroad.com',
  'shopltk.com',
  'ltk.app',
  'liketoknow.it',
  'rstyle.me',
  'rewardstyle.com',
  'shopstyle.com',
  'shopstyle.it',
  'shareasale.com',
  'myshopify.com',
  'shopify.com',
  'ko-fi.com',
  'patreon.com',
  'buymeacoffee.com',
  // Link-in-bio & hosted site builders
  'linktr.ee',
  'tr.ee',
  'beacons.ai',
  'blogspot.com',
  'canva.site',
  'my.canva.site',
  'canva.com',
  'substack.com',
  'medium.com',
  'wordpress.com',
  'wixsite.com',
  'squarespace.com',
  'carrd.co',
  'bio.site',
  'lnk.bio',
  'msha.ke',
  'campsite.bio',
  'taplink.cc',
  'hoo.be',
  'snipfeed.co',
  // Social networks, shorteners & Pinterest internal
  'facebook.com',
  'fb.com',
  'youtube.com',
  'youtu.be',
  'instagram.com',
  'tiktok.com',
  'bit.ly',
  'tinyurl.com',
  't.co',
  'pinterest.com',
  'pin.it'
]);

export const SHARED_MULTI_TENANT_HOSTS = Object.freeze(new Set(SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY));

const PINTEREST_INTERNAL_HOST_RE = new RegExp(PINTEREST_INTERNAL_REGEX_SOURCE, 'i');
const REGIONAL_SHARED_HOST_RE = /(?:^|\.)(?:amazon|blogspot|ebay|pinterest)\.[a-z]{2,3}(?:\.[a-z]{2})?$/;
const CTRL_TEXT_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const UNVERIFIED_OWNER = Object.freeze({
  username: null,
  full_name: null,
  follower_count: null,
  is_verified_merchant: false,
  verified: false,
  isSharedHost: false,
  source: 'unverified'
});

function isPinterestInternalHost(rawHostOrUrl) {
  const raw = toSafePrimitiveString(rawHostOrUrl);
  if (!raw) return false;
  const clean = extractCandidateHostname(raw);
  return Boolean(clean && PINTEREST_INTERNAL_HOST_RE.test(clean));
}

function parseNonNegativeSafeInt(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean' || Array.isArray(raw)) {
    return 0;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return 0;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.round(raw));
  }
  if (typeof raw === 'bigint') {
    if (raw < 0n) return 0;
    return raw > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(raw);
  }
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/,/g, '').trim();
    if (!cleaned) return 0;
    const n = Number(cleaned);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.round(n));
  }
  return 0;
}

/**
 * Returns `true` when `rawHostOrUrl` resolves to a Pinterest-internal host,
 * any shared multi-tenant platform/marketplace/affiliate/link-in-bio/social root
 * or subdomain, or a regional ccTLD variant of amazon/blogspot/ebay/pinterest.
 */
export function isSharedMultiTenantHost(rawHostOrUrl) {
  const raw = toSafePrimitiveString(rawHostOrUrl);
  if (!raw) return false;
  const host = normalizeCleanDomain(raw);
  if (!host) return false;
  if (PINTEREST_INTERNAL_HOST_RE.test(host)) return true;
  if (SHARED_MULTI_TENANT_HOSTS.has(host)) return true;

  let dotIdx = host.indexOf('.');
  while (dotIdx !== -1) {
    const suffix = host.slice(dotIdx + 1);
    if (SHARED_MULTI_TENANT_HOSTS.has(suffix)) return true;
    dotIdx = host.indexOf('.', dotIdx + 1);
  }

  return REGIONAL_SHARED_HOST_RE.test(host);
}

/**
 * Normalizes a raw `domain_official_user` / `link_domain.official_user` object
 * into the canonical `{ username, full_name, follower_count, is_verified_merchant }` shape.
 * Returns `null` when input is invalid or `username` fails strict handle validation.
 */
export function normalizeDomainOfficialUser(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const username = normalizePinterestUsername(raw.username);
  if (!username) return null;

  const rawFullName = raw.full_name ?? raw.fullName ?? raw.display_name ?? raw.displayName ?? '';
  const fullName = decodeHtmlEntities(toSafePrimitiveString(rawFullName))
    .replace(CTRL_TEXT_RE, '')
    .trim();
  const followerCount = parseNonNegativeSafeInt(raw.follower_count ?? raw.followerCount);
  const isVerifiedMerchant = Boolean(raw.is_verified_merchant ?? raw.isVerifiedMerchant);

  return {
    username,
    full_name: fullName,
    follower_count: followerCount,
    is_verified_merchant: isVerifiedMerchant
  };
}

/**
 * Extracts and normalizes the first valid `domain_official_user` candidate
 * across raw Pinterest API, formatted pin, and metadata payload locations.
 */
export function extractDomainOfficialUser(rawPin) {
  if (!rawPin || typeof rawPin !== 'object' || Array.isArray(rawPin)) return null;
  const candidates = [
    rawPin.domain_official_user,
    rawPin.metadata?.domain_official_user,
    rawPin.link_domain?.official_user,
    rawPin.linkDomain?.officialUser,
    rawPin.rich_metadata?.link_domain?.official_user,
    rawPin.richMetadata?.linkDomain?.officialUser,
    rawPin.metadata?.link_domain?.official_user
  ];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const normalized = normalizeDomainOfficialUser(candidate);
    if (normalized) return normalized;
  }
  return null;
}

function extractIndependentClaimedDomain(rawItem, expectedUsername = '') {
  let rawDomain = rawItem;
  if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
    const itemUserRaw = rawItem.username ?? rawItem.ownerUsername ?? rawItem.owner_username ?? '';
    if (itemUserRaw && expectedUsername) {
      const itemUser = normalizePinterestUsername(itemUserRaw);
      if (itemUser && itemUser !== expectedUsername) return '';
    }
    rawDomain =
      rawItem.domain ??
      rawItem.clean_domain ??
      rawItem.cleanDomain ??
      rawItem.url ??
      rawItem.website_url ??
      rawItem.websiteUrl ??
      '';
  }
  const clean = normalizeExternalDomain(toSafePrimitiveString(rawDomain));
  if (!clean || isPinterestInternalHost(clean) || isSharedMultiTenantHost(clean)) return '';
  return clean;
}

/**
 * Resolves a creator's authoritative verified independent domains (`1 Creator -> N Claimed Domains`).
 *
 * Hard invariants:
 * - `isVerifiedMerchant === true` alone NEVER verifies `bioDomain` when `domainVerified !== true`.
 * - Shared multi-tenant hosts (e.g., `@amazon` verifying `amazon.com`) are ALWAYS rejected from
 *   `isBioDomainVerified` and `verifiedDomains`, while preserving `isVerifiedMerchant` for UI badges.
 */
export function resolveCreatorVerifiedDomains({
  username = '',
  websiteUrl = '',
  domainVerified = false,
  isVerifiedMerchant = false,
  pinClaimedDomains = [],
  metadataClaimedDomains = []
} = {}) {
  const cleanUsername = normalizePinterestUsername(username);
  const rawBioClean = normalizeExternalDomain(toSafePrimitiveString(websiteUrl));
  const bioDomain = (rawBioClean && !isPinterestInternalHost(rawBioClean)) ? rawBioClean : null;
  const isBioSharedHost = Boolean(bioDomain && isSharedMultiTenantHost(bioDomain));
  const isBioDomainVerified = Boolean(bioDomain && domainVerified === true && !isBioSharedHost);

  const verifiedSet = new Set();
  if (isBioDomainVerified && bioDomain) {
    verifiedSet.add(bioDomain);
  }

  const addClaimedList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const clean = extractIndependentClaimedDomain(item, cleanUsername);
      if (clean) verifiedSet.add(clean);
    }
  };
  addClaimedList(pinClaimedDomains);
  addClaimedList(metadataClaimedDomains);

  const verifiedDomains = [...verifiedSet];
  return {
    primaryVerifiedDomain: verifiedDomains[0] || null,
    verifiedDomains,
    bioDomain,
    isBioDomainVerified,
    isBioSharedHost,
    isVerifiedMerchant: Boolean(isVerifiedMerchant)
  };
}

function pickBestOfficialUser(entries) {
  let best = null;
  for (const entry of entries) {
    const normalized = normalizeDomainOfficialUser(entry);
    if (!normalized) continue;
    if (!best || normalized.follower_count > best.follower_count) {
      best = normalized;
    }
  }
  return best;
}

/**
 * Resolves the authoritative verified Pinterest owner for an external domain
 * (`1 Independent Domain -> 1 Verified Owner`).
 *
 * Rejects Pinterest-internal hosts (`source: 'unverified'`) and ALL shared multi-tenant hosts
 * (`isSharedHost: true, source: 'shared_host_rejected'`), even if corporate accounts or pins claim them.
 */
export function resolveVerifiedDomainOwner({
  domain = '',
  profileVerifiedOwners = [],
  pinOfficialUsers = []
} = {}) {
  const rawDomain = toSafePrimitiveString(domain);
  if (!rawDomain || isPinterestInternalHost(rawDomain)) {
    return { ...UNVERIFIED_OWNER };
  }
  const cleanDomain = normalizeExternalDomain(rawDomain);
  if (!cleanDomain || isPinterestInternalHost(cleanDomain)) {
    return { ...UNVERIFIED_OWNER };
  }
  if (isSharedMultiTenantHost(cleanDomain)) {
    return {
      username: null,
      full_name: null,
      follower_count: null,
      is_verified_merchant: false,
      verified: false,
      isSharedHost: true,
      source: 'shared_host_rejected'
    };
  }

  if (Array.isArray(pinOfficialUsers) && pinOfficialUsers.length > 0) {
    const eligiblePinUsers = pinOfficialUsers.filter((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const entryDomRaw = entry.domain ?? entry.clean_domain ?? entry.cleanDomain;
      if (entryDomRaw !== undefined && entryDomRaw !== null && entryDomRaw !== '') {
        const entryDom = normalizeExternalDomain(toSafePrimitiveString(entryDomRaw));
        if (entryDom !== cleanDomain) return false;
      }
      return true;
    });
    const bestPinUser = pickBestOfficialUser(eligiblePinUsers);
    if (bestPinUser) {
      return {
        ...bestPinUser,
        verified: true,
        isSharedHost: false,
        source: 'pin_official_user'
      };
    }
  }

  if (Array.isArray(profileVerifiedOwners) && profileVerifiedOwners.length > 0) {
    const eligibleProfiles = profileVerifiedOwners.filter((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const meta = (entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata))
        ? entry.metadata
        : null;
      const hasExplicitVerificationField = (
        Object.hasOwn(entry, 'domain_verified') ||
        Object.hasOwn(entry, 'domainVerified') ||
        Object.hasOwn(entry, 'website_url') ||
        Object.hasOwn(entry, 'websiteUrl') ||
        (meta !== null && (Object.hasOwn(meta, 'domain_verified') || Object.hasOwn(meta, 'domainVerified')))
      );
      if (!hasExplicitVerificationField) return true;

      const domainVerifiedFlag =
        entry.domain_verified ??
        entry.domainVerified ??
        meta?.domain_verified ??
        meta?.domainVerified;
      if (domainVerifiedFlag !== true) return false;

      const rawWebsite =
        entry.website_url ??
        entry.websiteUrl ??
        meta?.website_url ??
        meta?.websiteUrl ??
        '';
      if (!rawWebsite) {
        const hasWebsiteKey = Object.hasOwn(entry, 'website_url') || Object.hasOwn(entry, 'websiteUrl');
        return !hasWebsiteKey;
      }
      const entryDomain = normalizeExternalDomain(toSafePrimitiveString(rawWebsite));
      return entryDomain === cleanDomain;
    });
    const bestProfile = pickBestOfficialUser(eligibleProfiles);
    if (bestProfile) {
      return {
        ...bestProfile,
        verified: true,
        isSharedHost: false,
        source: 'profile_verified'
      };
    }
  }

  return { ...UNVERIFIED_OWNER };
}
