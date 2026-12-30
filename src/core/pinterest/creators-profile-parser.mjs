/**
 * src/core/pinterest/creators-profile-parser.mjs
 *
 * Layer 2 Shared Creator Profile & SSR Board Payload Normalizers.
 * Unifies profile extraction across `UserResource/get` (`creators.mjs`) and
 * unauthenticated HTML SSR (`creators-ssr.mjs`), plus SSR board normalization
 * across profile initial boards and single-board SSR detail pages.
 */

import { decodeHtmlEntities, normalizeUtcTimestampIso } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { parseCleanMetric } from './pin-metrics.mjs';
import { normalizeBoardVase } from './creators-pidgets.mjs';

export function parseSsrIsoTimestamp(rawVal) {
  if (!rawVal) return null;
  const d = new Date(rawVal);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * Normalizes a raw Pinterest user profile object (`UserResource` or SSR Redux `users[id]`)
 * into the canonical PAE creator profile wire payload with 10M+ ceiling preservation.
 */
export function normalizePinterestCreatorProfilePayload(rawUser, cleanUser, { fallbackBoardCount = 0 } = {}) {
  const data = rawUser && typeof rawUser === 'object' ? rawUser : {};
  const monthlyViews = parseCleanMetric(data.profile_views ?? data.monthly_views ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const monthlyReach = parseCleanMetric(data.profile_reach ?? data.monthly_reach ?? data.reach ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const followerCount = parseCleanMetric(data.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const followingCount = parseCleanMetric(data.following_count ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const pinCount = parseCleanMetric(data.pin_count ?? data.total_pins ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const boardCount = parseCleanMetric(data.board_count ?? data.total_boards ?? fallbackBoardCount, 0, { preserveCeiling: true, cap: 0 });
  const lastPinSaveIso = normalizeUtcTimestampIso(data.last_pin_save_time);
  const isPartner = data.is_partner !== undefined ? Boolean(data.is_partner) : undefined;
  const rawAccountType = typeof data.account_type === 'string' && data.account_type.trim() ? data.account_type.trim().toLowerCase() : null;
  const accountType = rawAccountType || (isPartner === true ? 'business' : (isPartner === false ? 'personal' : undefined));
  const hasBusinessReach = Boolean(monthlyReach > 0 || monthlyViews > 0);

  return {
    ok: true,
    httpStatus: 200,
    username: cleanUser,
    display_name: decodeHtmlEntities(data.full_name || cleanUser),
    avatar_url: sanitizeHttpUrl(data.image_xlarge_url || data.image_large_url || data.image_medium_url || '') || null,
    bio: decodeHtmlEntities(data.about || ''),
    website_url: sanitizeDestinationUrl(data.website_url || data.domain_url || '') || null,
    monthly_views: monthlyViews,
    profile_views: monthlyViews,
    total_audience: monthlyReach,
    monthly_reach: monthlyReach,
    follower_count: followerCount,
    following_count: followingCount,
    pin_count: pinCount,
    total_pins: pinCount,
    board_count: boardCount,
    total_boards: boardCount,
    account_created_at: data.created_at || null,
    last_pin_save_time: lastPinSaveIso,
    pinterest_id: data.id ? String(data.id) : null,
    group_board_count: data.group_board_count !== undefined ? parseCleanMetric(data.group_board_count, 0) : undefined,
    domain_verified: data.domain_verified !== undefined ? Boolean(data.domain_verified) : undefined,
    is_verified_merchant: data.is_verified_merchant !== undefined ? Boolean(data.is_verified_merchant) : undefined,
    is_partner: isPartner,
    account_type: accountType,
    has_business_reach_metrics: hasBusinessReach,
    has_catalog: data.has_catalog !== undefined ? Boolean(data.has_catalog) : undefined,
    video_pin_count: data.video_pin_count !== undefined ? parseCleanMetric(data.video_pin_count, 0) : undefined,
    story_pin_count: data.story_pin_count !== undefined ? parseCleanMetric(data.story_pin_count, 0) : undefined
  };
}

/**
 * Normalizes a raw Pinterest SSR Redux board object into the canonical board payload.
 */
export function normalizeSsrBoardRecord(
  rawBoard,
  { cleanUser = '', cleanSlug = '', decodeText = true, includeSlug = false } = {}
) {
  const b = rawBoard && typeof rawBoard === 'object' ? rawBoard : {};
  const coverImg = sanitizeHttpUrl(
    b.image_cover_hd_url || b.image_cover_url || b.images?.['736x']?.url || b.images?.['236x']?.url || b.image_thumbnail_url || ''
  ) || null;
  const boardVase = normalizeBoardVase(b.board_vase || [], { decodeText });
  const desc = decodeText ? decodeHtmlEntities(b.description || '') : String(b.description || '');
  const boardCreatedAt = parseSsrIsoTimestamp(b.created_at);
  const sectionCount = parseCleanMetric(b.section_count || 0);
  const sanitizedUrl = sanitizeHttpUrl(b.url || '', { pinterestBase: true });
  const fallbackUrl = (cleanUser && cleanSlug)
    ? `https://www.pinterest.com/${encodeURIComponent(cleanUser)}/${encodeURIComponent(cleanSlug)}/`
    : sanitizedUrl;

  return {
    board_id: String(b.id || ''),
    name: decodeText ? decodeHtmlEntities(b.name || 'Untitled Board') : String(b.name || 'Untitled Board'),
    ...(includeSlug ? { slug: cleanSlug } : {}),
    url: sanitizedUrl || fallbackUrl,
    pin_count: parseCleanMetric(b.pin_count || 0, 0, { preserveCeiling: true, cap: 0 }),
    follower_count: parseCleanMetric(b.follower_count || 0, 0, { preserveCeiling: true, cap: 0 }),
    board_created_at: boardCreatedAt,
    created_at: boardCreatedAt,
    section_count: sectionCount,
    image_cover_url: coverImg,
    board_vase: boardVase,
    description: desc,
    metadata: {
      image_cover_url: coverImg,
      board_vase: boardVase,
      description: desc,
      section_count: sectionCount
    }
  };
}
