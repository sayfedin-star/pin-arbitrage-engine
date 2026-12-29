/**
 * scripts/lib/creator-profile-metrics-record.mjs
 *
 * Extracted shared profile-metric, 10M+ ceiling guard, 24h/3d/7d delta,
 * and 404 self-healing record builder for `creator-profile-metrics-queries.mjs`.
 */

import {
  decodeHtmlEntities,
  isDeadZeroOrOneCreator,
  normalizePinterestUsername,
  normalizeUtcTimestampIso,
  toNonNegativeTelemetryMetric
} from '../../src/domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../src/domain/wire-sanitizer.mjs';
import { clampPgBigInt, clampPgInt4, clampPgVarchar } from '../../src/domain/pg-payload-guards.mjs';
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

const PG_INT4_MIN = -2147483648;
const PG_BIGINT_MIN = -Number.MAX_SAFE_INTEGER;

/** Shared profile-metric, 10M+ ceiling guard, 24h/3d/7d delta, and 404 self-healing record builder. */
export function buildCreatorProfileMetricRecord(acc, res, hist = {}, { mode = 'metrics' } = {}) {
  const isPulse = mode === 'pulse';
  const cleanUser = normalizePinterestUsername(acc.username);
  const rawReach = toNonNegativeTelemetryMetric(res.monthly_reach ?? res.total_audience ?? 0);
  const rawViews = toNonNegativeTelemetryMetric(res.profile_views ?? res.monthly_views ?? 0);
  const rawPins = (res.total_pins != null || res.pin_count != null) ? clampPgInt4(res.total_pins ?? res.pin_count, { fallback: null, min: 0 }) : null;
  const rawBoards = (res.total_boards != null || res.board_count != null) ? clampPgInt4(res.total_boards ?? res.board_count, { fallback: null, min: 0 }) : null;
  const rawFollowers = clampPgInt4(res.follower_count, { fallback: 0, min: 0 });
  const rawFollowing = clampPgInt4(res.following_count, { fallback: 0, min: 0 });
  if (isDeadZeroOrOneCreator({ monthly_reach: rawReach, profile_views: rawViews, is_synced: true })) return { dead: true, deadReason: 'inactive' };

  const [prevReach, prevViews, prevPins, prevBoards, prevFollowers, prevFollowing] = [
    clampPgBigInt(acc.monthly_reach, { fallback: 0, min: 0 }),
    clampPgBigInt(acc.profile_views, { fallback: 0, min: 0 }),
    clampPgInt4(acc.total_pins, { fallback: 0, min: 0 }),
    clampPgInt4(acc.total_boards, { fallback: 0, min: 0 }),
    clampPgInt4(acc.follower_count, { fallback: 0, min: 0 }),
    clampPgInt4(acc.following_count, { fallback: 0, min: 0 })
  ];
  const prior24h = hist.prior24h || null;
  const baseline3d = hist.baseline3d || null;
  const baseline7d = hist.baseline7d || null;
  const [priorReach, priorViews, base3dReach, base3dViews, baseReach, baseViews] = [
    clampPgBigInt(prior24h?.monthly_reach, { fallback: 0, min: 0 }),
    clampPgBigInt(prior24h?.profile_views, { fallback: 0, min: 0 }),
    clampPgBigInt(baseline3d?.monthly_reach, { fallback: 0, min: 0 }),
    clampPgBigInt(baseline3d?.profile_views, { fallback: 0, min: 0 }),
    clampPgBigInt(baseline7d?.monthly_reach, { fallback: 0, min: 0 }),
    clampPgBigInt(baseline7d?.profile_views, { fallback: 0, min: 0 })
  ];
  const monthlyReach = clampPgBigInt(normalizeCeilingMetric(rawReach, prevReach, priorReach, base3dReach, baseReach), { fallback: 0, min: 0 });
  const profileViews = clampPgBigInt(normalizeCeilingMetric(rawViews, prevViews, priorViews, base3dViews, baseViews), { fallback: 0, min: 0 });
  if (isDeadZeroOrOneCreator({ monthly_reach: monthlyReach, profile_views: profileViews, is_synced: true })) return { dead: true, deadReason: 'inactive' };

  const totalPins = rawPins !== null ? (isPulse ? Math.max(rawPins, prevPins) : (rawPins > 0 ? rawPins : prevPins)) : prevPins;
  const totalBoards = rawBoards !== null ? (isPulse ? Math.max(rawBoards, prevBoards) : (rawBoards > 0 ? rawBoards : prevBoards)) : prevBoards;
  const followers = rawFollowers > 0 ? rawFollowers : prevFollowers;
  const following = rawFollowing > 0 ? (isPulse ? Math.max(rawFollowing, prevFollowing) : rawFollowing) : prevFollowing;
  const deltaReach24h = prior24h ? clampPgBigInt(sanitizeCeilingDelta(monthlyReach, priorReach, rawReach), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const deltaViews24h = prior24h ? clampPgBigInt(sanitizeCeilingDelta(profileViews, priorViews, rawViews), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const deltaReach3d = baseline3d ? clampPgBigInt(sanitizeCeilingDelta(monthlyReach, base3dReach, rawReach), { fallback: 0, min: PG_BIGINT_MIN }) : null;
  const deltaViews3d = baseline3d ? clampPgBigInt(sanitizeCeilingDelta(profileViews, base3dViews, rawViews), { fallback: 0, min: PG_BIGINT_MIN }) : null;
  const deltaPins24h = (prior24h && (isPulse || totalPins > 0)) ? clampPgInt4(totalPins - clampPgInt4(prior24h.total_pins, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN }) : 0;
  const deltaBoards24h = (prior24h && (isPulse || totalBoards > 0)) ? clampPgInt4(totalBoards - clampPgInt4(prior24h.total_boards, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN }) : 0;
  const reachDelta7d = baseline7d ? clampPgBigInt(sanitizeCeilingDelta(monthlyReach, baseReach, rawReach), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const viewsDelta7d = baseline7d ? clampPgBigInt(sanitizeCeilingDelta(profileViews, baseViews, rawViews), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const pinsDelta7d = (baseline7d && (isPulse || totalPins > 0)) ? clampPgInt4(totalPins - clampPgInt4(baseline7d.total_pins, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN }) : 0;
  const boardsDelta7d = (baseline7d && (isPulse || totalBoards > 0)) ? clampPgInt4(totalBoards - clampPgInt4(baseline7d.total_boards, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN }) : 0;

  const avatarUrl = isPulse
    ? (res.avatar_url || acc.avatar_url || null)
    : ((res.avatar_url ? sanitizeHttpUrl(String(res.avatar_url), { allowRelative: false }) : null)
      || (acc.avatar_url ? sanitizeHttpUrl(String(acc.avatar_url), { allowRelative: false }) : null) || null);
  const rawDisplayName = isPulse ? (res.display_name || acc.display_name || cleanUser) : (decodeHtmlEntities(res.display_name || acc.display_name || cleanUser) || cleanUser);
  const displayName = clampPgVarchar(rawDisplayName, 255, { trim: true }) || clampPgVarchar(cleanUser, 255, { trim: true });
  const hasBio = res.bio != null && String(res.bio).trim() !== '';
  const bio = hasBio ? (isPulse ? String(res.bio) : decodeHtmlEntities(String(res.bio))) : (acc.bio || null);
  const websiteUrl = (res.website_url ? (sanitizeDestinationUrl(String(res.website_url)) || null) : null)
    || (acc.website_url ? (sanitizeDestinationUrl(String(acc.website_url)) || null) : null) || null;

  const metaUpdate = {};
  for (const k of SYNC_META_KEYS) if (res[k] !== undefined && res[k] !== null && res[k] !== '') metaUpdate[k] = res[k];
  // 404 self-heal: `profile_status`/`deleted_at` columns are the SSOT; metadata keeps only HTTP provenance.
  if (String(acc?.profile_status || '').trim().toLowerCase() === 'removed_404') {
    Object.assign(metaUpdate, { http_status: 200, restored_at: new Date().toISOString() });
  }
  const snapMeta = {
    delta_reach_24h: deltaReach24h, delta_reach_3d: deltaReach3d, reach_delta_7d: reachDelta7d,
    delta_views_24h: deltaViews24h, delta_views_3d: deltaViews3d, views_delta_7d: viewsDelta7d,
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
