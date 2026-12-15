/**
 * Pure Watchlist Domain Helpers (`src/modules/workspaces/watchlist-helpers.mjs`)
 *
 * Layer-3 pure helper (0 imports from `src/modules/creators/*`, 0 Tarjan SCC cycles):
 * - Zero-DDL `#tag` extraction, normalization, and notes mutation helpers
 * - Publishing Activity recency bucketing (`active_7d`, `recent_30d`, `stale_90d`, `dormant`, `unknown`)
 * - Creator <-> Active Workspace Watched Domain bridge resolution
 */

import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { resolveCreatorVerifiedDomains } from '../../domain/verified-domain-ownership.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';

const HASHTAG_TOKEN_RE = /(?:^|[\s,;(])#([a-z0-9][a-z0-9_-]{0,31})(?=$|[\s,;.)!?])/gi;
const TAG_VALID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DAY_MS = 86_400_000;

export function parseJsonMetaObj(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

export function normalizeWatchlistTag(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const cleaned = String(raw)
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '')
    .slice(0, 32);
  return TAG_VALID_RE.test(cleaned) ? cleaned : '';
}

export function extractHashtagsFromNotes(rawNotes) {
  if (typeof rawNotes !== 'string' || !rawNotes.trim()) return [];
  const decoded = decodeHtmlEntities(rawNotes);
  const found = new Set();
  HASHTAG_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = HASHTAG_TOKEN_RE.exec(decoded)) !== null) {
    const norm = normalizeWatchlistTag(match[1]);
    if (norm) found.add(norm);
  }
  return Array.from(found).sort();
}

export function appendHashtagToNotes(rawNotes, rawTag) {
  const tag = normalizeWatchlistTag(rawTag);
  const base = typeof rawNotes === 'string' ? decodeHtmlEntities(rawNotes).trim() : '';
  if (!tag) return base.slice(0, 1000);
  const existing = extractHashtagsFromNotes(base);
  if (existing.includes(tag)) return base.slice(0, 1000);
  const token = `#${tag}`;
  const combined = base ? `${base} ${token}` : token;
  return combined.slice(0, 1000);
}

export function removeHashtagFromNotes(rawNotes, rawTag) {
  const tag = normalizeWatchlistTag(rawTag);
  const base = typeof rawNotes === 'string' ? decodeHtmlEntities(rawNotes).trim() : '';
  if (!tag || !base) return base.slice(0, 1000);
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripRe = new RegExp(`(^|[\\s,;(])#${escaped}(?=$|[\\s,;.)!?])`, 'gi');
  return base
    .replace(stripRe, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 1000);
}

export function parseValidIsoTimestamp(raw) {
  if (!raw) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? raw.toISOString() : null;
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function computeCreatorActivityMeta(lastPinRaw, { source = null, nowMs = Date.now() } = {}) {
  const iso = parseValidIsoTimestamp(lastPinRaw);
  if (!iso) {
    return {
      last_pin_at: null,
      source: null,
      days: null,
      bucket: 'unknown',
      label: 'Unknown'
    };
  }
  const tsMs = Date.parse(iso);
  const diffMs = Math.max(0, nowMs - tsMs);
  const days = Math.floor(diffMs / DAY_MS);
  if (days <= 7) {
    return {
      last_pin_at: iso,
      source,
      days,
      bucket: 'active_7d',
      label: days === 0 ? 'Today' : `${days}d ago`
    };
  }
  if (days <= 30) {
    return {
      last_pin_at: iso,
      source,
      days,
      bucket: 'recent_30d',
      label: `${days}d ago`
    };
  }
  if (days <= 90) {
    return {
      last_pin_at: iso,
      source,
      days,
      bucket: 'stale_90d',
      label: `${days}d ago`
    };
  }
  const label = days >= 365
    ? `${(days / 365.25).toFixed(1).replace(/\.0$/, '')}y ago`
    : `${Math.max(3, Math.floor(days / 30))}mo ago`;
  return {
    last_pin_at: iso,
    source,
    days,
    bucket: 'dormant',
    label
  };
}

export function resolveLinkedWatchedDomains({
  username = '',
  websiteUrl = '',
  metadata = {},
  wsOwnerDomains = [],
  pinnedDomains = [],
  watchedDomainSet = new Set()
} = {}) {
  const cleanUsername = normalizePinterestUsername(username);
  const meta = parseJsonMetaObj(metadata);
  const vd = resolveCreatorVerifiedDomains({
    username: cleanUsername,
    websiteUrl: typeof websiteUrl === 'string' ? websiteUrl : '',
    domainVerified: meta.domain_verified === true,
    isVerifiedMerchant: Boolean(meta.is_verified_merchant),
    pinClaimedDomains: Array.isArray(wsOwnerDomains) ? wsOwnerDomains : [],
    metadataClaimedDomains: Array.isArray(meta.claimed_domains) ? meta.claimed_domains : []
  });

  const linked = new Set();
  if (watchedDomainSet && watchedDomainSet.size > 0) {
    for (const dom of vd.verifiedDomains) {
      const clean = normalizeExternalDomain(dom);
      if (clean && watchedDomainSet.has(clean)) linked.add(clean);
    }
    if (Array.isArray(pinnedDomains)) {
      for (const dom of pinnedDomains) {
        const clean = normalizeExternalDomain(dom);
        if (clean && watchedDomainSet.has(clean)) linked.add(clean);
      }
    }
  }

  const linkedWatchedDomains = Array.from(linked).sort();
  return {
    verifiedDomain: vd.primaryVerifiedDomain || null,
    verifiedDomains: vd.verifiedDomains,
    linkedWatchedDomains,
    linkedWatchedDomain: linkedWatchedDomains[0] || null
  };
}

export function attachHydratedCreatorFields(item, profileRow) {
  if (!item || !profileRow) return item;
  const rawMeta = parseJsonMetaObj(profileRow.metadata);
  const meta = {
    ...rawMeta,
    ...(rawMeta.domain_verified === undefined && profileRow.domain_verified !== undefined ? { domain_verified: Boolean(profileRow.domain_verified) } : {}),
    ...(rawMeta.is_verified_merchant === undefined && profileRow.is_verified_merchant !== undefined ? { is_verified_merchant: Boolean(profileRow.is_verified_merchant) } : {}),
    ...(!rawMeta.last_pin_save_time && profileRow.last_pin_save_time ? { last_pin_save_time: profileRow.last_pin_save_time } : {})
  };
  const decodedName = profileRow.display_name ? decodeHtmlEntities(String(profileRow.display_name)) : null;
  const cleanAvatar = profileRow.avatar_url
    ? (sanitizeHttpUrl(String(profileRow.avatar_url), { allowRelative: false }) || null)
    : null;
  const cleanWebsite = profileRow.website_url
    ? (sanitizeHttpUrl(String(profileRow.website_url), { allowRelative: false }) || null)
    : null;
  const bridge = resolveLinkedWatchedDomains({
    username: item.entity_key,
    websiteUrl: cleanWebsite || '',
    metadata: meta
  });
  const activity = computeCreatorActivityMeta(meta.last_pin_save_time || null, {
    source: meta.last_pin_save_time ? 'metadata' : null
  });
  const monthlyReach = profileRow.monthly_reach != null ? Number(profileRow.monthly_reach) : null;
  const profileViews = profileRow.profile_views != null ? Number(profileRow.profile_views) : null;
  const rawDeltaReach = profileRow.delta_reach_24h != null ? Number(profileRow.delta_reach_24h) : null;
  const rawDeltaViews = profileRow.delta_views_24h != null ? Number(profileRow.delta_views_24h) : null;
  return {
    ...item,
    competitor_id: profileRow.id != null ? Number(profileRow.id) : (item.competitor_id ?? null),
    creator_display_name: decodedName || item.entity_key,
    creator_avatar_url: cleanAvatar,
    creator_website_url: cleanWebsite,
    creator_verified_domain: bridge.verifiedDomain,
    creator_verified_domains: bridge.verifiedDomains,
    creator_monthly_reach: monthlyReach,
    creator_profile_views: profileViews,
    creator_total_pins: profileRow.total_pins != null ? Number(profileRow.total_pins) : null,
    creator_total_boards: profileRow.total_boards != null ? Number(profileRow.total_boards) : null,
    creator_follower_count: profileRow.follower_count != null ? Number(profileRow.follower_count) : null,
    creator_delta_reach_24h: rawDeltaReach !== null ? sanitizeStoredCeilingDelta(monthlyReach, rawDeltaReach) : null,
    creator_delta_views_24h: rawDeltaViews !== null ? sanitizeStoredCeilingDelta(profileViews, rawDeltaViews) : null,
    creator_last_pin_at: activity.last_pin_at,
    creator_last_pin_source: activity.source,
    creator_activity_days: activity.days,
    creator_activity_bucket: activity.bucket,
    creator_activity_label: activity.label,
    creator_last_synced_at: profileRow.last_synced_at || null,
    display_label: decodedName || item.entity_key
  };
}
