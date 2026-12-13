/**
 * src/modules/domains/domain-official-owners-pure.mjs
 *
 * Layer-3 pure helpers for Workspace Verified Domain Ownership (`< 260 LOC`, 0 SCCs),
 * extracted from `domain-official-owners-cache.mjs`.
 *
 * Strictly delegates every ownership decision to `L0` `resolveVerifiedDomainOwner` &
 * `isSharedMultiTenantHost` so shared multi-tenant hosts are NEVER assigned a single owner.
 */

import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import {
  normalizeDomainOfficialUser,
  resolveVerifiedDomainOwner
} from '../../domain/verified-domain-ownership.mjs';

export const WS_DOMAIN_OWNERS_CACHE_KIND = 'ws_domain_owners';
export const WS_DOMAIN_OWNERS_COUNTRY = 'GL';

export function parseJsonObjectSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed[0] !== '{') return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

export function parseJsonArraySafe(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed[0] !== '[') return [];
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

export function normalizeProfileVerifiedCandidate(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const meta = parseJsonObjectSafe(row.metadata) || {};
  const domainVerified = row.domain_verified === true
    || row.domainVerified === true
    || meta.domain_verified === true
    || meta.domainVerified === true;
  if (!domainVerified) return null;
  const websiteUrl = String(row.website_url ?? row.websiteUrl ?? meta.website_url ?? '').trim();
  const cleanDom = normalizeExternalDomain(websiteUrl);
  if (!cleanDom) return null;
  return {
    domain: cleanDom,
    entry: {
      username: row.username,
      full_name: row.full_name ?? row.display_name ?? '',
      follower_count: row.follower_count ?? 0,
      is_verified_merchant: Boolean(
        row.is_verified_merchant === true ||
        row.isVerifiedMerchant === true ||
        meta.is_verified_merchant === true ||
        meta.isVerifiedMerchant === true
      ),
      website_url: websiteUrl,
      domain_verified: true
    }
  };
}

/**
 * Pure builder producing `{ by_domain, by_creator, updated_at }` for `trends_cache` (`ws_domain_owners`).
 * Every domain is unconditionally evaluated through `resolveVerifiedDomainOwner` so shared multi-tenant
 * hosts (`amazon.com`, `a.co`, `etsy.com`, `linktr.ee`, `myshopify.com`, `blogspot.com`, etc.) are
 * NEVER recorded in `by_domain` or `by_creator`.
 */
export function buildWorkspaceDomainOwnersPayload({
  domains = [],
  pinOfficialRows = [],
  profileVerifiedRows = [],
  updatedAt = new Date().toISOString()
} = {}) {
  const candidateDomains = new Set();
  for (const rawDom of (Array.isArray(domains) ? domains : [])) {
    const clean = normalizeExternalDomain(typeof rawDom === 'string' ? rawDom : String(rawDom || ''));
    if (clean) candidateDomains.add(clean);
  }

  const pinOfficialByDomain = new Map();
  for (const row of (Array.isArray(pinOfficialRows) ? pinOfficialRows : [])) {
    if (!row || typeof row !== 'object') continue;
    const clean = normalizeExternalDomain(String(row.domain ?? row.clean_domain ?? ''));
    if (!clean) continue;
    const officialObj = parseJsonObjectSafe(row.official_user ?? row.domain_official_user);
    const normalized = normalizeDomainOfficialUser(officialObj);
    if (!normalized) continue;
    candidateDomains.add(clean);
    if (!pinOfficialByDomain.has(clean)) pinOfficialByDomain.set(clean, []);
    pinOfficialByDomain.get(clean).push(normalized);
  }

  const profileByDomain = new Map();
  for (const row of (Array.isArray(profileVerifiedRows) ? profileVerifiedRows : [])) {
    const normalized = normalizeProfileVerifiedCandidate(row);
    if (!normalized) continue;
    if (!profileByDomain.has(normalized.domain)) profileByDomain.set(normalized.domain, []);
    profileByDomain.get(normalized.domain).push(normalized.entry);
  }

  const byDomain = {};
  const creatorDomainsMap = new Map();
  const sortedDomains = Array.from(candidateDomains).sort((a, b) => a.localeCompare(b));

  for (const cleanDom of sortedDomains) {
    const resolved = resolveVerifiedDomainOwner({
      domain: cleanDom,
      pinOfficialUsers: pinOfficialByDomain.get(cleanDom) || [],
      profileVerifiedOwners: profileByDomain.get(cleanDom) || []
    });
    if (!resolved.verified || !resolved.username || resolved.isSharedHost) continue;
    byDomain[cleanDom] = {
      username: resolved.username,
      full_name: resolved.full_name || '',
      follower_count: resolved.follower_count ?? 0,
      is_verified_merchant: Boolean(resolved.is_verified_merchant),
      verified: true,
      source: resolved.source
    };
    if (!creatorDomainsMap.has(resolved.username)) {
      creatorDomainsMap.set(resolved.username, new Set());
    }
    creatorDomainsMap.get(resolved.username).add(cleanDom);
  }

  const byCreator = {};
  const sortedCreators = Array.from(creatorDomainsMap.keys()).sort((a, b) => a.localeCompare(b));
  for (const handle of sortedCreators) {
    byCreator[handle] = Array.from(creatorDomainsMap.get(handle)).sort((a, b) => a.localeCompare(b));
  }

  return {
    by_domain: byDomain,
    by_creator: byCreator,
    updated_at: updatedAt
  };
}

/**
 * Resolves the canonical 5-field official-owner envelope for a leaderboard row or domain dossier.
 * Defense-in-depth: ALWAYS passes through `resolveVerifiedDomainOwner` so shared hosts cannot slip in.
 */
export function resolveDomainOwnerFields(rawDomain, {
  cachedOwnerEntry = null,
  pinOfficialUsers = [],
  profileVerifiedOwners = []
} = {}) {
  const domStr = String(rawDomain || '').trim().toLowerCase();
  if (!domStr || domStr === 'uploaded by user' || domStr === 'uploaded-by-user' || domStr === 'organic') {
    return {
      official_owner_username: null,
      official_owner_full_name: null,
      official_owner_verified: false,
      official_owner_source: 'unverified',
      is_shared_host: false
    };
  }

  const effPinUsers = Array.isArray(pinOfficialUsers) ? [...pinOfficialUsers] : [];
  const effProfiles = Array.isArray(profileVerifiedOwners) ? [...profileVerifiedOwners] : [];
  const cachedObj = parseJsonObjectSafe(cachedOwnerEntry);
  const cachedRejected = Boolean(
    cachedObj && (
      cachedObj.source === 'unverified' ||
      cachedObj.source === 'shared_host_rejected' ||
      (Object.hasOwn(cachedObj, 'verified') && cachedObj.verified !== true) ||
      (Object.hasOwn(cachedObj, 'domain_verified') && cachedObj.domain_verified !== true) ||
      (Object.hasOwn(cachedObj, 'domainVerified') && cachedObj.domainVerified !== true)
    )
  );
  if (cachedObj && cachedObj.username && !cachedRejected) {
    const normalizedCached = normalizeDomainOfficialUser(cachedObj);
    if (normalizedCached) {
      if (cachedObj.source === 'profile_verified') {
        effProfiles.push(normalizedCached);
      } else {
        effPinUsers.push(normalizedCached);
      }
    }
  }

  const resolved = resolveVerifiedDomainOwner({
    domain: domStr,
    pinOfficialUsers: effPinUsers,
    profileVerifiedOwners: effProfiles
  });

  return {
    official_owner_username: resolved.username || null,
    official_owner_full_name: resolved.full_name || null,
    official_owner_verified: Boolean(resolved.verified),
    official_owner_source: resolved.source,
    is_shared_host: Boolean(resolved.isSharedHost)
  };
}

/**
 * Ensures `sample_accounts` remains a lowercase string array (<= 5 entries, `chk_dir_sample_accounts_arr`
 * compatible) with the verified non-shared `official_owner_username` strictly prioritized at index `0`.
 */
export function prioritizeSampleAccounts(sampleAccounts, ownerFields = null) {
  const seen = new Set();
  const out = [];
  const pushHandle = (raw) => {
    const clean = String(raw || '').trim().replace(/^@+/, '').trim().toLowerCase();
    if (!clean || clean.startsWith('preview_') || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  if (
    ownerFields &&
    ownerFields.official_owner_verified === true &&
    ownerFields.official_owner_username &&
    ownerFields.is_shared_host !== true
  ) {
    pushHandle(ownerFields.official_owner_username);
  }
  for (const item of (Array.isArray(sampleAccounts) ? sampleAccounts : [])) {
    pushHandle(item);
    if (out.length >= 5) break;
  }
  return out.slice(0, 5);
}
