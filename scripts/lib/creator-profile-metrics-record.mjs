/**
 * scripts/lib/creator-profile-metrics-record.mjs
 *
 * Extracted shared profile-metric, 10M+ ceiling guard, 24h/7d delta,
 * and 404 self-healing record builder for `creator-profile-metrics-queries.mjs`.
 */

import {
  decodeHtmlEntities,
  isDeadZeroOrOneCreator,
  normalizePinterestUsername,
  normalizeUtcTimestampIso
} from '../../src/domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../src/domain/wire-sanitizer.mjs';
import {
  isPinterestClampSentinel,
  normalizeCeilingMetric,
  sanitizeCeilingDelta
} from '../../src/core/pinterest/pin-metrics.mjs';

// Zero-mirror (chk_cp_no_mirror_meta): `last_pin_save_time` lives ONLY in `competitor_profiles.last_pin_at`.
const SYNC_META_KEYS = [
  'account_created_at', 'pinterest_id', 'group_board_count',
  'domain_verified', 'is_verified_merchant', 'is_partner', 'has_catalog', 'video_pin_count', 'story_pin_count'
];

const VALID_CP_PROFILE_STATUSES = new Set(['active', 'personal', 'removed_404']);
const CP_MIRROR_META_KEYS = ['last_pin_save_time', 'profile_status', 'is_personal_account', 'removed_at'];

/** CHECK write-boundary guard shared by both fleet sinks (chk_cp_profile_status + chk_cp_no_mirror_meta). */
export function toCanonicalFleetProfileFields(rec) {
  const rawStatus = String(rec?.profile_status ?? '').trim().toLowerCase();
  const meta = (rec?.meta_update && typeof rec.meta_update === 'object' && !Array.isArray(rec.meta_update)) ? { ...rec.meta_update } : {};
  for (const k of CP_MIRROR_META_KEYS) delete meta[k];
  return {
    profile_status: VALID_CP_PROFILE_STATUSES.has(rawStatus) ? rawStatus : 'active',
    last_pin_at: normalizeUtcTimestampIso(rec?.last_pin_at),
    meta_update: meta
  };
}

/** Shared profile-metric, 10M+ ceiling guard, 24h/7d delta, and 404 self-healing record builder. */
export function buildCreatorProfileMetricRecord(acc, res, hist = {}, { mode = 'metrics' } = {}) {
  const isPulse = mode === 'pulse';
  const cleanUser = normalizePinterestUsername(acc.username);
  const rawReach = Number(res.monthly_reach ?? res.total_audience ?? 0);
  const rawViews = Number(res.profile_views ?? res.monthly_views ?? 0);
  const rawPins = (res.total_pins != null || res.pin_count != null) ? Math.max(0, Number(res.total_pins ?? res.pin_count ?? 0)) : null;
  const rawBoards = (res.total_boards != null || res.board_count != null) ? Math.max(0, Number(res.total_boards ?? res.board_count ?? 0)) : null;
  const rawFollowers = isPulse ? Number(res.follower_count ?? 0) : Math.max(0, Number(res.follower_count ?? 0));
  const rawFollowing = isPulse ? Number(res.following_count ?? 0) : Math.max(0, Number(res.following_count ?? 0));
  if (isDeadZeroOrOneCreator({ monthly_reach: rawReach, profile_views: rawViews, is_synced: true })) return { dead: true, deadReason: 'inactive' };

  const [prevReach, prevViews, prevPins, prevBoards, prevFollowers, prevFollowing] = [
    Number(acc.monthly_reach || 0), Number(acc.profile_views || 0), Number(acc.total_pins || 0),
    Number(acc.total_boards || 0), Number(acc.follower_count || 0), Number(acc.following_count || 0)
  ];
  const prior24h = hist.prior24h || null;
  const baseline7d = hist.baseline7d || null;
  const [priorReach, priorViews, baseReach, baseViews] = [
    Number(prior24h?.monthly_reach || 0), Number(prior24h?.profile_views || 0),
    Number(baseline7d?.monthly_reach || 0), Number(baseline7d?.profile_views || 0)
  ];
  const monthlyReach = normalizeCeilingMetric(rawReach, prevReach, priorReach, baseReach);
  const profileViews = normalizeCeilingMetric(rawViews, prevViews, priorViews, baseViews);
  if (isDeadZeroOrOneCreator({ monthly_reach: monthlyReach, profile_views: profileViews, is_synced: true })) return { dead: true, deadReason: 'inactive' };

  const totalPins = (rawPins !== null && Number.isFinite(rawPins)) ? (isPulse ? Math.max(rawPins, prevPins) : (rawPins > 0 ? rawPins : prevPins)) : prevPins;
  const totalBoards = (rawBoards !== null && Number.isFinite(rawBoards)) ? (isPulse ? Math.max(rawBoards, prevBoards) : (rawBoards > 0 ? rawBoards : prevBoards)) : prevBoards;
  const followers = rawFollowers > 0 ? rawFollowers : prevFollowers;
  const following = rawFollowing > 0 ? (isPulse ? Math.max(rawFollowing, prevFollowing) : rawFollowing) : prevFollowing;
  const deltaReach24h = prior24h ? sanitizeCeilingDelta(monthlyReach, priorReach, rawReach) : 0;
  const deltaViews24h = prior24h ? sanitizeCeilingDelta(profileViews, priorViews, rawViews) : 0;
  const deltaPins24h = (prior24h && (isPulse || totalPins > 0)) ? (totalPins - Number(prior24h.total_pins || 0)) : 0;
  const deltaBoards24h = (prior24h && (isPulse || totalBoards > 0)) ? (totalBoards - Number(prior24h.total_boards || 0)) : 0;
  const reachDelta7d = baseline7d ? sanitizeCeilingDelta(monthlyReach, baseReach, rawReach) : 0;
  const viewsDelta7d = baseline7d ? sanitizeCeilingDelta(profileViews, baseViews, rawViews) : 0;
  const pinsDelta7d = (baseline7d && (isPulse || totalPins > 0)) ? (totalPins - Number(baseline7d.total_pins || 0)) : 0;
  const boardsDelta7d = (baseline7d && (isPulse || totalBoards > 0)) ? (totalBoards - Number(baseline7d.total_boards || 0)) : 0;

  const avatarUrl = isPulse
    ? (res.avatar_url || acc.avatar_url || null)
    : ((res.avatar_url ? sanitizeHttpUrl(String(res.avatar_url), { allowRelative: false }) : null)
      || (acc.avatar_url ? sanitizeHttpUrl(String(acc.avatar_url), { allowRelative: false }) : null) || null);
  const displayName = isPulse ? (res.display_name || acc.display_name || cleanUser) : (decodeHtmlEntities(res.display_name || acc.display_name || cleanUser) || cleanUser);
  const hasBio = res.bio != null && String(res.bio).trim() !== '';
  const bio = hasBio ? (isPulse ? String(res.bio) : decodeHtmlEntities(String(res.bio))) : (acc.bio || null);
  const websiteUrl = (res.website_url ? (sanitizeDestinationUrl(String(res.website_url)) || null) : null)
    || (isPulse ? (acc.website_url || null) : (acc.website_url ? sanitizeDestinationUrl(String(acc.website_url)) : null)) || null;

  const metaUpdate = {};
  for (const k of SYNC_META_KEYS) if (res[k] !== undefined && res[k] !== null && res[k] !== '') metaUpdate[k] = res[k];
  // 404 self-heal: `profile_status`/`deleted_at` columns are the SSOT; metadata keeps only HTTP provenance.
  if (String(acc?.profile_status || '').trim().toLowerCase() === 'removed_404') {
    Object.assign(metaUpdate, { http_status: 200, restored_at: new Date().toISOString() });
  }
  const snapMeta = {
    delta_reach_24h: deltaReach24h, reach_delta_7d: reachDelta7d, delta_views_24h: deltaViews24h, views_delta_7d: viewsDelta7d,
    delta_pins_24h: deltaPins24h, pins_delta_7d: pinsDelta7d, delta_boards_24h: deltaBoards24h, boards_delta_7d: boardsDelta7d
  };
  return {
    dead: false, ceilingSuppressed: isPinterestClampSentinel(rawReach) || isPinterestClampSentinel(rawViews),
    record: {
      username: cleanUser, display_name: displayName, avatar_url: avatarUrl, bio, website_url: websiteUrl,
      monthly_reach: monthlyReach, profile_views: profileViews, total_pins: totalPins, total_boards: totalBoards,
      follower_count: followers, following_count: following, profile_status: 'active',
      last_pin_at: normalizeUtcTimestampIso(res.last_pin_save_time),
      ...snapMeta, meta_update: metaUpdate, snap_meta: snapMeta
    }
  };
}
