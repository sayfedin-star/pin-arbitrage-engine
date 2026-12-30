/**
 * src/modules/creators/creator-profile-metric-builder.mjs
 *
 * Layer 4 Unified Creator Profile Metric, 10M+ Ceiling Guard, 24h/3d/7d Delta,
 * 404 Self-Healing & CHECK Write-Boundary Builder SSOT (`0` third-party imports).
 * Shared across app-layer `competitors-profile-sync-helpers.mjs`, Stage 4
 * `creator-profile-metrics-queries.mjs`, and Phase 1A `creator-velocity-profile-flush.mjs`.
 */

import {
  normalizeCeilingMetric,
  sanitizeCeilingDelta
} from '../../core/pinterest/index.mjs';
import { isPinterestClampSentinel } from '../../core/pinterest/pin-metrics.mjs';
import {
  decodeHtmlEntities,
  isDeadZeroOrOneCreator,
  normalizePinterestUsername,
  normalizeUtcTimestampIso,
  toNonNegativeTelemetryMetric
} from '../../domain/normalizers.mjs';
import { clampPgBigInt, clampPgInt4, clampPgVarchar } from '../../domain/pg-payload-guards.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { decodeOptionalUrl } from './creator-detail-helpers.mjs';

// Zero-mirror (chk_cp_no_mirror_meta): `last_pin_save_time` lives ONLY in `competitor_profiles.last_pin_at`.
const SYNC_META_KEYS = [
  'account_created_at', 'pinterest_id', 'group_board_count',
  'domain_verified', 'is_verified_merchant', 'is_partner', 'has_catalog', 'video_pin_count', 'story_pin_count'
];

const VALID_CP_PROFILE_STATUSES = new Set(['active', 'personal', 'removed_404']);
const CP_MIRROR_META_KEYS = ['last_pin_save_time', 'profile_status', 'is_personal_account', 'removed_at'];
const PG_INT4_MIN = -2147483648;
const PG_BIGINT_MIN = -Number.MAX_SAFE_INTEGER;

function sanitizeOptionalImageUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  return sanitizeHttpUrl(raw, { allowRelative: false }) || null;
}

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

/**
 * Canonical creator profile metric, 10M+ ceiling guard, 24h/3d/7d delta,
 * metadata whitelist, and 404 self-healing computer shared across sync & fleet writers.
 */
export function computeCanonicalCreatorProfileMetrics({
  res = {},
  rawReach,
  rawViews,
  existingProfile = null,
  cleanUsername = '',
  prior24h = null,
  baseline3d = null,
  baseline7d = null,
  mode = 'sync'
} = {}) {
  const isPulse = mode === 'pulse';
  const isSync = mode === 'sync';
  const src = res && typeof res === 'object' ? res : {};
  const existing = existingProfile && typeof existingProfile === 'object' ? existingProfile : null;
  const resolvedRawReach = rawReach !== undefined
    ? rawReach
    : toNonNegativeTelemetryMetric(src.monthly_reach ?? src.total_audience ?? 0);
  const resolvedRawViews = rawViews !== undefined
    ? rawViews
    : toNonNegativeTelemetryMetric(src.profile_views ?? src.monthly_views ?? 0);

  const rawPins = (src.total_pins != null || src.pin_count != null)
    ? clampPgInt4(src.total_pins ?? src.pin_count, { fallback: null, min: 0 })
    : null;
  const rawBoards = (src.total_boards != null || src.board_count != null)
    ? clampPgInt4(src.total_boards ?? src.board_count, { fallback: null, min: 0 })
    : null;
  const rawFollowers = clampPgInt4(src.follower_count, { fallback: 0, min: 0 });
  const rawFollowing = clampPgInt4(src.following_count, { fallback: 0, min: 0 });

  const prevExistingReach = clampPgBigInt(existing?.monthly_reach, { fallback: 0, min: 0 });
  const prevExistingViews = clampPgBigInt(existing?.profile_views, { fallback: 0, min: 0 });
  const prevExistingPins = clampPgInt4(existing?.total_pins, { fallback: 0, min: 0 });
  const prevExistingBoards = clampPgInt4(existing?.total_boards, { fallback: 0, min: 0 });
  const prevExistingFollowers = clampPgInt4(existing?.follower_count, { fallback: 0, min: 0 });
  const prevExistingFollowing = clampPgInt4(existing?.following_count, { fallback: 0, min: 0 });

  const priorReach = clampPgBigInt(prior24h?.monthly_reach, { fallback: 0, min: 0 });
  const priorViews = clampPgBigInt(prior24h?.profile_views, { fallback: 0, min: 0 });
  const base3dReach = clampPgBigInt(baseline3d?.monthly_reach, { fallback: 0, min: 0 });
  const base3dViews = clampPgBigInt(baseline3d?.profile_views, { fallback: 0, min: 0 });
  const baselineReach = clampPgBigInt(baseline7d?.monthly_reach, { fallback: 0, min: 0 });
  const baselineViews = clampPgBigInt(baseline7d?.profile_views, { fallback: 0, min: 0 });

  const monthlyReach = clampPgBigInt(
    normalizeCeilingMetric(resolvedRawReach, prevExistingReach, priorReach, base3dReach, baselineReach),
    { fallback: 0, min: 0 }
  );
  const profileViews = clampPgBigInt(
    normalizeCeilingMetric(resolvedRawViews, prevExistingViews, priorViews, base3dViews, baselineViews),
    { fallback: 0, min: 0 }
  );

  const totalPins = rawPins !== null
    ? (isPulse ? Math.max(rawPins, prevExistingPins) : (rawPins > 0 ? rawPins : prevExistingPins))
    : prevExistingPins;
  const totalBoards = rawBoards !== null
    ? (isPulse ? Math.max(rawBoards, prevExistingBoards) : (rawBoards > 0 ? rawBoards : prevExistingBoards))
    : prevExistingBoards;
  const followers = rawFollowers > 0 ? rawFollowers : prevExistingFollowers;
  const following = rawFollowing > 0
    ? (isPulse ? Math.max(rawFollowing, prevExistingFollowing) : rawFollowing)
    : prevExistingFollowing;

  const deltaReach24h = prior24h ? clampPgBigInt(sanitizeCeilingDelta(monthlyReach, priorReach, resolvedRawReach), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const deltaViews24h = prior24h ? clampPgBigInt(sanitizeCeilingDelta(profileViews, priorViews, resolvedRawViews), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const deltaReach3d = baseline3d ? clampPgBigInt(sanitizeCeilingDelta(monthlyReach, base3dReach, resolvedRawReach), { fallback: 0, min: PG_BIGINT_MIN }) : null;
  const deltaViews3d = baseline3d ? clampPgBigInt(sanitizeCeilingDelta(profileViews, base3dViews, resolvedRawViews), { fallback: 0, min: PG_BIGINT_MIN }) : null;
  const deltaPins24h = (prior24h && (isPulse || totalPins > 0))
    ? clampPgInt4(totalPins - clampPgInt4(prior24h.total_pins, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN })
    : 0;
  const deltaBoards24h = (prior24h && (isPulse || totalBoards > 0))
    ? clampPgInt4(totalBoards - clampPgInt4(prior24h.total_boards, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN })
    : 0;
  const reachDelta7d = baseline7d ? clampPgBigInt(sanitizeCeilingDelta(monthlyReach, baselineReach, resolvedRawReach), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const viewsDelta7d = baseline7d ? clampPgBigInt(sanitizeCeilingDelta(profileViews, baselineViews, resolvedRawViews), { fallback: 0, min: PG_BIGINT_MIN }) : 0;
  const pinsDelta7d = (baseline7d && (isPulse || totalPins > 0))
    ? clampPgInt4(totalPins - clampPgInt4(baseline7d.total_pins, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN })
    : 0;
  const boardsDelta7d = (baseline7d && (isPulse || totalBoards > 0))
    ? clampPgInt4(totalBoards - clampPgInt4(baseline7d.total_boards, { fallback: 0, min: 0 }), { fallback: 0, min: PG_INT4_MIN })
    : 0;

  const avatarUrl = isPulse
    ? (src.avatar_url || existing?.avatar_url || null)
    : (sanitizeOptionalImageUrl(src.avatar_url) || sanitizeOptionalImageUrl(existing?.avatar_url));
  const rawDisplayName = isPulse
    ? (src.display_name || existing?.display_name || cleanUsername)
    : (decodeHtmlEntities(src.display_name || existing?.display_name || cleanUsername) || cleanUsername);
  const displayName = clampPgVarchar(rawDisplayName, 255, { trim: true }) || clampPgVarchar(cleanUsername, 255, { trim: true });
  const hasNonEmptyBio = src.bio != null && String(src.bio).trim() !== '';
  const decodedBio = isSync
    ? (src.bio != null ? decodeHtmlEntities(src.bio) : (existing?.bio ? decodeHtmlEntities(existing.bio) : null))
    : (hasNonEmptyBio ? (isPulse ? String(src.bio) : decodeHtmlEntities(String(src.bio))) : (existing?.bio || null));
  const decodedWebsite = decodeOptionalUrl(src.website_url) || decodeOptionalUrl(existing?.website_url);

  const metaUpdate = {};
  for (const k of SYNC_META_KEYS) {
    if (src[k] !== undefined && src[k] !== null && src[k] !== '') metaUpdate[k] = src[k];
  }
  // 404 self-heal: `profile_status`/`deleted_at` columns are the SSOT; metadata keeps only HTTP provenance.
  if (String(existing?.profile_status || '').trim().toLowerCase() === 'removed_404') {
    metaUpdate.http_status = 200;
    metaUpdate.restored_at = new Date().toISOString();
  }

  return {
    avatarUrl, displayName, decodedBio, decodedWebsite,
    monthlyReach, profileViews, totalPins, totalBoards, followers, following,
    deltaReach24h, deltaViews24h, deltaReach3d, deltaViews3d, deltaPins24h, deltaBoards24h,
    reachDelta7d, viewsDelta7d, pinsDelta7d, boardsDelta7d,
    lastPinAt: normalizeUtcTimestampIso(src.last_pin_save_time),
    metaUpdate
  };
}

/** Shared profile-metric, 10M+ ceiling guard, 24h/3d/7d delta, and 404 self-healing record builder. */
export function buildCreatorProfileMetricRecord(acc, res, hist = {}, { mode = 'metrics' } = {}) {
  const cleanUser = normalizePinterestUsername(acc?.username);
  const rawReach = toNonNegativeTelemetryMetric(res?.monthly_reach ?? res?.total_audience ?? 0);
  const rawViews = toNonNegativeTelemetryMetric(res?.profile_views ?? res?.monthly_views ?? 0);
  if (isDeadZeroOrOneCreator({ monthly_reach: rawReach, profile_views: rawViews, is_synced: true })) {
    return { dead: true, deadReason: 'inactive' };
  }

  const m = computeCanonicalCreatorProfileMetrics({
    res,
    rawReach,
    rawViews,
    existingProfile: acc,
    cleanUsername: cleanUser,
    prior24h: hist?.prior24h || null,
    baseline3d: hist?.baseline3d || null,
    baseline7d: hist?.baseline7d || null,
    mode: mode === 'pulse' ? 'pulse' : 'metrics'
  });
  if (isDeadZeroOrOneCreator({ monthly_reach: m.monthlyReach, profile_views: m.profileViews, is_synced: true })) {
    return { dead: true, deadReason: 'inactive' };
  }

  const snapMeta = {
    delta_reach_24h: m.deltaReach24h, delta_reach_3d: m.deltaReach3d, reach_delta_7d: m.reachDelta7d,
    delta_views_24h: m.deltaViews24h, delta_views_3d: m.deltaViews3d, views_delta_7d: m.viewsDelta7d,
    delta_pins_24h: m.deltaPins24h, pins_delta_7d: m.pinsDelta7d, delta_boards_24h: m.deltaBoards24h, boards_delta_7d: m.boardsDelta7d
  };
  return {
    dead: false,
    ceilingSuppressed: isPinterestClampSentinel(rawReach) || isPinterestClampSentinel(rawViews),
    record: {
      username: cleanUser,
      display_name: m.displayName,
      avatar_url: m.avatarUrl,
      bio: m.decodedBio,
      website_url: m.decodedWebsite,
      monthly_reach: m.monthlyReach,
      profile_views: m.profileViews,
      total_pins: m.totalPins,
      total_boards: m.totalBoards,
      follower_count: m.followers,
      following_count: m.following,
      profile_status: 'active',
      last_pin_at: m.lastPinAt,
      ...snapMeta,
      meta_update: m.metaUpdate,
      snap_meta: snapMeta
    }
  };
}
