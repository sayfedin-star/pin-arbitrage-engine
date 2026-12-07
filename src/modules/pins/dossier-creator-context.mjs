/**
 * src/modules/pins/dossier-creator-context.mjs
 *
 * Extracted Pin Dossier SERP ranking keyword projector (Auth + Guest Dual-SERP parity)
 * and Pillar 1 creator / tracked-pin context payload builder (`< 200 LOC`).
 */

import { decodeHtmlEntities, normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { decodeWireTextOnce, isWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  repoSafeIsoDate,
  decodeSafeOptionalImageUrl,
  sanitizeWireUrlOrRelativePath,
  sanitizeDossierSnapMeta
} from './dossier-normalizers.mjs';

export function pickFirstPositiveRank(...candidates) {
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) return n;
  }
  return null;
}

/**
 * Projects `keyword_serp_positions` rows onto `pillar_2_keywords_context.ranking_keywords`
 * with full Auth + Guest Dual-SERP parity (active `guest_only` pins remain live, never
 * misclassified as Displaced Vault `#1`, and displaced Guest-only pins retain `last_known_guest_rank`).
 */
export function buildRankingKeywordsFromSerp(hubSerpRows = [], kwMap = new Map()) {
  return hubSerpRows
    .filter((sc) => sc.keyword_id && (sc.keyword_name || kwMap.get(Number(sc.keyword_id))))
    .map((sc) => {
      const isDisplaced = Boolean(sc.is_displaced);
      const authPos = pickFirstPositiveRank(sc.rank_position);
      const guestPos = pickFirstPositiveRank(sc.guest_rank_position);
      const activePos = authPos ?? guestPos;
      const effDisplaced = isDisplaced || activePos === null;
      const liveRank = effDisplaced ? null : activePos;
      const lastKnownAuth = pickFirstPositiveRank(sc.last_known_rank);
      const lastKnownGuest = pickFirstPositiveRank(sc.last_known_guest_rank);
      const vaultRank = effDisplaced ? (lastKnownAuth ?? lastKnownGuest ?? 1) : null;
      const sortRank = effDisplaced ? (vaultRank + 250) : (liveRank || 999);
      const serpPresence = sc.serp_presence || (
        effDisplaced
          ? 'displaced'
          : (authPos !== null && guestPos !== null ? 'dual' : (authPos !== null ? 'auth_only' : 'guest_only'))
      );

      return {
        keyword_id: Number(sc.keyword_id),
        keyword: sc.keyword_name ? decodeWireTextOnce(sc.keyword_name, isWireDecoded(sc)) : kwMap.get(Number(sc.keyword_id)),
        rank: effDisplaced ? vaultRank : liveRank,
        prev_rank: sc.prev_rank_position ?? sc.prev_guest_rank_position ?? null,
        rank_position: effDisplaced ? null : authPos,
        guest_rank_position: effDisplaced ? null : guestPos,
        serp_presence: serpPresence,
        last_known_rank: effDisplaced ? vaultRank : null,
        last_known_guest_rank: lastKnownGuest,
        is_displaced: effDisplaced,
        live_serp_rank: liveRank,
        vault_rank: vaultRank,
        effective_sort_rank: sortRank,
        catalog_rank: sortRank,
        velocity: sc.daily_save_velocity != null ? Number(sc.daily_save_velocity) : null,
        crawled_at: sc.crawled_at || null,
        updated_at: sc.updated_at || null
      };
    });
}

export function buildCreatorContextPayload({
  creatorProfile = null,
  creatorTrackedRows = [],
  creatorUsername = '',
  boardName = '',
  boardNameDecoded = false,
  boardSlug = '',
  snapMeta = {}
}) {
  const competitorInfo = creatorProfile
    ? (() => {
        const monthlyReach = creatorProfile.monthly_reach != null ? Number(creatorProfile.monthly_reach) : null;
        const profileViews = creatorProfile.profile_views != null ? Number(creatorProfile.profile_views) : null;
        const totalPins = creatorProfile.total_pins != null ? Number(creatorProfile.total_pins) : null;
        const totalBoards = creatorProfile.total_boards != null ? Number(creatorProfile.total_boards) : null;
        const followerCount = creatorProfile.follower_count != null ? Number(creatorProfile.follower_count) : null;
        const followingCount = creatorProfile.following_count != null ? Number(creatorProfile.following_count) : null;
        const lastSyncedAt = repoSafeIsoDate(creatorProfile.last_synced_at);
        const decodedDisplayName = creatorProfile.display_name ? decodeHtmlEntities(creatorProfile.display_name) : null;
        return {
          id: creatorProfile.id,
          competitor_id: creatorProfile.id,
          username: creatorProfile.username,
          competitor_username: creatorProfile.username,
          display_name: decodedDisplayName,
          avatar_url: decodeSafeOptionalImageUrl(creatorProfile.avatar_url),
          tracking_mode: creatorProfile.tracking_mode || 'pulse_only',
          is_active: creatorProfile.is_active !== false,
          competitor_active: creatorProfile.is_active !== false,
          monthly_reach: monthlyReach,
          total_audience: monthlyReach,
          profile_views: profileViews,
          impressions: profileViews,
          total_pins: totalPins,
          total_boards: totalBoards,
          follower_count: followerCount,
          followers: followerCount,
          following_count: followingCount,
          delta_reach_24h: creatorProfile.delta_reach_24h != null ? Number(creatorProfile.delta_reach_24h) : 0,
          reach_delta_7d: creatorProfile.reach_delta_7d != null ? Number(creatorProfile.reach_delta_7d) : 0,
          delta_views_24h: creatorProfile.delta_views_24h != null ? Number(creatorProfile.delta_views_24h) : 0,
          views_delta_7d: creatorProfile.views_delta_7d != null ? Number(creatorProfile.views_delta_7d) : 0,
          delta_pins_24h: creatorProfile.delta_pins_24h != null ? Number(creatorProfile.delta_pins_24h) : 0,
          pins_delta_7d: creatorProfile.pins_delta_7d != null ? Number(creatorProfile.pins_delta_7d) : 0,
          delta_boards_24h: creatorProfile.delta_boards_24h != null ? Number(creatorProfile.delta_boards_24h) : 0,
          boards_delta_7d: creatorProfile.boards_delta_7d != null ? Number(creatorProfile.boards_delta_7d) : 0,
          activity_status: creatorProfile.activity_status || null,
          last_synced_at: lastSyncedAt,
          is_synced: Boolean(lastSyncedAt),
          metadata: creatorProfile.metadata ? sanitizeDossierSnapMeta(creatorProfile.metadata) : null
        };
      })()
    : null;

  const creatorTrackedPins = (Array.isArray(creatorTrackedRows) ? creatorTrackedRows : []).map((row) => ({
    workspace_id: Number(row.workspace_id || 1),
    competitor_id: Number(row.competitor_id),
    pin_id: toSafePrimitiveString(row.pin_id),
    enrollment_source: toSafePrimitiveString(row.enrollment_source) || 'manual_filter',
    source_folder_id: row.source_folder_id != null ? Number(row.source_folder_id) : null,
    source_folder_name: row.source_folder_name ? decodeHtmlEntities(row.source_folder_name) : null,
    creator_username: row.creator_username || null,
    creator_display_name: row.creator_display_name ? decodeHtmlEntities(row.creator_display_name) : null,
    is_active: row.is_active !== false,
    enrolled_at: repoSafeIsoDate(row.enrolled_at),
    updated_at: repoSafeIsoDate(row.updated_at)
  }));

  const resolvedDisplayName = competitorInfo?.display_name
    || creatorTrackedPins[0]?.creator_display_name
    || (snapMeta.pinner?.full_name ? decodeWireTextOnce(snapMeta.pinner.full_name, isWireDecoded(snapMeta.pinner)) : null)
    || (snapMeta.origin_pinner?.full_name ? decodeWireTextOnce(snapMeta.origin_pinner.full_name, isWireDecoded(snapMeta.origin_pinner)) : null)
    || null;

  const safeCreatorUser = normalizePinterestUsername(creatorUsername);
  const safeBoardSlug = toSafePrimitiveString(boardSlug).trim();
  const pillar1CreatorContext = {
    creator_username: safeCreatorUser,
    creator_display_name: resolvedDisplayName,
    creator_url: safeCreatorUser ? `https://www.pinterest.com/${safeCreatorUser}/` : null,
    board_name: decodeWireTextOnce(boardName || '', boardNameDecoded),
    board_slug: safeBoardSlug,
    board_url: sanitizeWireUrlOrRelativePath(snapMeta.board_url) || ((safeCreatorUser && safeBoardSlug) ? `https://www.pinterest.com/${safeCreatorUser}/${safeBoardSlug}/` : null),
    is_tracked_competitor: Boolean(competitorInfo),
    competitor_tracked: Boolean(competitorInfo),
    is_creator_tracked_pin: creatorTrackedPins.length > 0,
    creator_tracked_entries: creatorTrackedPins,
    competitor_profile: competitorInfo
  };

  return { competitorInfo, creatorTrackedPins, pillar1CreatorContext };
}
