/**
 * src/modules/creators/creator-detail-helpers.mjs
 *
 * Pure formatting, monotonic snapshot healing, age & velocity calculations,
 * board/profile wire sanitization, response assembly, and folder-scoping SQL
 * helpers for Creator Detail & Catalog services.
 */

import { toNullableInt } from '../../lib/validators.mjs';
import {
  PINTEREST_CEILING_VALUE,
  isPinterestClampSentinel,
  sanitizeStoredCeilingDelta,
  sanitizeDestinationUrl
} from '../../core/pinterest/pin-metrics.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { assertSafeSqlColumn } from '../../lib/sql-guards.mjs';
import {
  sanitizeCreatorUrl,
  sanitizeCreatorMetaObj,
  computeBoardAgeDays,
  healMonotonicSnapshots,
  computeCreatorDetailSummary,
  formatDetailBoards
} from './creator-detail-summary.mjs';

export { computeBoardAgeDays };

export function decodeOptionalUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  return sanitizeDestinationUrl(raw) || null;
}

export function sanitizeCreatorWebsiteUrl(raw) {
  const trimmed = toSafePrimitiveString(raw).trim();
  if (!trimmed || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) return null;
  return decodeOptionalUrl(trimmed);
}

export function normalizeWatchlistMode(rawMode, effectiveFullSweep, isWatchlisted = undefined) {
  const clean = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
  if (clean === 'full_sweep' || clean === 'metrics_only' || clean === 'not_watched') return clean;
  if (isWatchlisted === false) return 'not_watched';
  return effectiveFullSweep ? 'full_sweep' : 'not_watched';
}

export function buildCreatorDetailResponse({
  profile,
  effectiveFullSweep,
  effectiveCampaignFullSweep = false,
  effectiveIsWatchlisted = undefined,
  effectiveIsPaused,
  effectiveWatchlistMode,
  resolvedPrimaryDomain,
  verifiedInfo = null,
  campaigns = [],
  includeCurators = false,
  isOfficialDomainWatchlisted,
  hasOfficialDomainDossier,
  domains,
  linklessSummary,
  domainEcosystem,
  rawBoards,
  snapshots,
  aggStats
}) {
  const { runningMaxReach, runningMaxViews } = healMonotonicSnapshots(snapshots, profile);
  if (isPinterestClampSentinel(profile.monthly_reach)) {
    profile.monthly_reach = runningMaxReach > PINTEREST_CEILING_VALUE ? runningMaxReach : PINTEREST_CEILING_VALUE;
  }
  if (isPinterestClampSentinel(profile.profile_views)) {
    profile.profile_views = runningMaxViews > PINTEREST_CEILING_VALUE ? runningMaxViews : PINTEREST_CEILING_VALUE;
  }

  const boards = formatDetailBoards(rawBoards, effectiveFullSweep);

  let profileMeta = profile.metadata;
  if (typeof profileMeta === 'string') { try { profileMeta = JSON.parse(profileMeta); } catch (_) { profileMeta = {}; } }
  const safeProfileMeta = sanitizeCreatorMetaObj(profileMeta);
  const summary = computeCreatorDetailSummary({ profile, profileMeta: safeProfileMeta, boards, snapshots, aggStats });
  const decodedWebsiteUrl = sanitizeCreatorWebsiteUrl(profile.website_url);

  const resolvedIsWatchlisted = typeof effectiveIsWatchlisted === 'boolean'
    ? effectiveIsWatchlisted
    : (effectiveWatchlistMode !== 'not_watched');
  const verifiedDomains = Array.isArray(verifiedInfo?.verifiedDomains) ? verifiedInfo.verifiedDomains : [];
  const primaryVerifiedDomain = verifiedInfo?.primaryVerifiedDomain || null;
  const bioDomain = verifiedInfo?.bioDomain || (decodedWebsiteUrl ? decodedWebsiteUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase().replace(/^www\./, '') : null);
  const profStatusCol = String(profile.profile_status || '').trim().toLowerCase();
  const isRemoved404 = Boolean(
    profStatusCol === 'removed_404' ||
    profile.activity_status === 'removed_404'
  );
  const isPersonalAccount = Boolean(
    !isRemoved404 && (
      profStatusCol === 'personal' ||
      safeProfileMeta?.is_personal_account === true ||
      String(safeProfileMeta?.account_classification || '').toLowerCase() === 'personal'
    )
  );
  const resolvedProfileStatus = isRemoved404 ? 'removed_404' : (isPersonalAccount ? 'personal' : 'active');
  const activeCampaigns = Array.isArray(campaigns) ? campaigns : [];
  const totalPinsCount = Number(profile.total_pins || (effectiveFullSweep ? summary.totalCatalog : 0) || 0);
  const sharedMetaFlags = {
    is_watchlisted: resolvedIsWatchlisted,
    has_full_sweep: effectiveFullSweep,
    campaigns: activeCampaigns,
    verified_domain: verifiedDomains.length > 0,
    verified_domains: verifiedDomains,
    primary_verified_domain: primaryVerifiedDomain,
    bio_domain: bioDomain,
    is_bio_domain_verified: Boolean(verifiedInfo?.isBioDomainVerified),
    is_bio_shared_host: Boolean(verifiedInfo?.isBioSharedHost),
    is_verified_merchant: Boolean(verifiedInfo?.isVerifiedMerchant ?? safeProfileMeta?.is_verified_merchant),
    has_domain_dossier: Boolean(hasOfficialDomainDossier),
    profile_status: resolvedProfileStatus,
    is_personal_account: isPersonalAccount,
    is_removed_404: isRemoved404,
    removed_at: isRemoved404 ? (profile.deleted_at || safeProfileMeta?.removed_at || safeProfileMeta?.unavailable_since || null) : null,
    at_reach_cap: isPinterestClampSentinel(summary.resolvedMonthlyReach),
    at_views_cap: isPinterestClampSentinel(summary.resolvedProfileViews),
    total_pins: totalPinsCount,
    indexed_public_pins_count: Number(summary.totalCatalog || 0),
    curator_domain_pins_count: Number(domainEcosystem?.curator_pins || 0),
    last_pin_at: summary.lastPinAt,
    oldest_board_at: summary.oldestBoardAt,
    oldest_indexed_pin_at: summary.oldestIndexedPinAt
  };

  return {
    ...sharedMetaFlags,
    campaign_full_sweep: Boolean(effectiveCampaignFullSweep || (effectiveFullSweep && !resolvedIsWatchlisted)),
    is_paused: effectiveIsPaused,
    watchlist_mode: effectiveWatchlistMode,
    include_curators: Boolean(includeCurators),
    profile: {
      ...profile,
      ...sharedMetaFlags,
      id: toNullableInt(profile.id),
      metadata: safeProfileMeta,
      display_name: profile.display_name ? decodeHtmlEntities(profile.display_name) : profile.username,
      ...(profile.custom_label !== undefined ? { custom_label: profile.custom_label != null ? decodeHtmlEntities(profile.custom_label) : profile.custom_label } : {}),
      avatar_url: sanitizeCreatorUrl(profile.avatar_url),
      bio: profile.bio ? decodeHtmlEntities(profile.bio) : profile.bio,
      website_url: decodedWebsiteUrl || null,
      handle: `@${profile.username}`,
      monthly_reach: summary.resolvedMonthlyReach,
      delta_reach_24h: sanitizeStoredCeilingDelta(summary.resolvedMonthlyReach, profile.delta_reach_24h),
      reach_delta_7d: sanitizeStoredCeilingDelta(summary.resolvedMonthlyReach, profile.reach_delta_7d),
      profile_views: summary.resolvedProfileViews,
      delta_views_24h: sanitizeStoredCeilingDelta(summary.resolvedProfileViews, profile.delta_views_24h),
      views_delta_7d: sanitizeStoredCeilingDelta(summary.resolvedProfileViews, profile.views_delta_7d),
      follower_count: Number(profile.follower_count || 0),
      following_count: Number(profile.following_count || 0),
      total_boards: Math.max(Number(profile.total_boards || 0), boards.length),
      boards_baseline_indexed_at: profile.boards_baseline_indexed_at || null,
      boards_last_synced_at: profile.boards_last_synced_at || null,
      website_domain: primaryVerifiedDomain || bioDomain || resolvedPrimaryDomain || '',
      is_official_domain_watchlisted: isOfficialDomainWatchlisted,
      has_official_domain_dossier: hasOfficialDomainDossier,
      notes: profile.bio ? decodeHtmlEntities(profile.bio) : (safeProfileMeta?.notes || 'No internal notes set for this competitor.'),
      last_pin_date: summary.latestPinDateStr
    },
    domains,
    linkless_summary: linklessSummary,
    domain_ecosystem: domainEcosystem,
    top_urls_count: includeCurators
      ? Math.max(Number(domainEcosystem.ecosystem_unique_urls || 0), Number(domainEcosystem.official_urls || 0))
      : Number(domainEcosystem.official_urls || 0),
    account_age: { days: summary.accountAgeDays, created_at: summary.accountCreatedDateStr },
    strategy_age: {
      days: summary.strategyAgeDays,
      oldest_board_date: summary.oldestBoardDateStr,
      oldest_board_at: summary.oldestBoardAt,
      oldest_indexed_pin_at: summary.oldestIndexedPinAt
    },
    engagement: {
      total_saves: effectiveFullSweep ? Number(aggStats.total_saves || 0) : null,
      total_repins: effectiveFullSweep ? Number(aggStats.total_repins || 0) : null,
      total_catalog_saves: effectiveFullSweep ? Number(aggStats.total_saves || 0) : null,
      total_catalog_repins: effectiveFullSweep ? Number(aggStats.total_repins || 0) : null,
      total_shares: effectiveFullSweep ? Number(aggStats.total_shares || 0) : null,
      delta_saves_24h: effectiveFullSweep ? summary.deltaSaves24h : null,
      delta_repins_24h: effectiveFullSweep ? summary.deltaRepins24h : null
    },
    pinning_velocity: {
      pins_per_day: summary.pinningVelocity,
      pins_added: summary.pinsAdded,
      days_span: summary.daysSpan,
      pacing_estimate: summary.pacingEstimate,
      winning_pins_count: summary.winningPinsCount,
      winning_hit_rate_pct: summary.winningHitRatePct,
      pins_per_winner: summary.pinsPerWinner
    },
    deltas: summary.deltas,
    snapshots: (snapshots || []).map((s) => ({
      id: toNullableInt(s.id),
      competitor_id: toNullableInt(s.competitor_id),
      monthly_reach: Number(s.monthly_reach || 0),
      profile_views: Number(s.profile_views || 0),
      follower_count: Number(s.follower_count || 0),
      total_pins: Number(s.total_pins || 0),
      total_boards: Number(s.total_boards || 0),
      recorded_date: s.recorded_date,
      metadata: sanitizeCreatorMetaObj(s.metadata),
      created_at: s.created_at
    })),
    boards
  };
}

/**
 * Canonical folder-scoping SQL predicate for creator pin catalog & totals queries.
 */
export function buildCreatorFolderScopeFilterSql(sql, {
  folderId = null,
  wid,
  numericId,
  pinIdExpr,
  clause = 'AND',
  includeCreatorTracked = true
} = {}) {
  if (folderId === null || folderId === undefined) return sql``;
  const safePinCol = assertSafeSqlColumn(pinIdExpr);
  const keyword = String(clause || 'AND').trim().toUpperCase() === 'WHERE' ? 'WHERE' : 'AND';
  const creatorTrackedBranchSql = includeCreatorTracked
    ? sql`OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_f WHERE wctp_f.workspace_id = ${wid} AND wctp_f.source_folder_id = ${folderId} AND wctp_f.pin_id = ${sql.unsafe(safePinCol)} AND wctp_f.is_active = TRUE)`
    : sql``;
  return sql`
    ${sql.unsafe(keyword)} (
      EXISTS (SELECT 1 FROM folder_competitor_items fci_f WHERE fci_f.folder_id = ${folderId} AND fci_f.workspace_id = ${wid} AND fci_f.competitor_id = ${numericId} AND fci_f.is_active = TRUE)
      OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_f WHERE ctp_f.workspace_id = ${wid} AND ctp_f.folder_id = ${folderId} AND ctp_f.pin_id = ${sql.unsafe(safePinCol)} AND ctp_f.is_active = TRUE)
      OR EXISTS (
        SELECT 1 FROM keyword_serp_positions ksp_f
        JOIN keyword_folder_items kfi_f ON kfi_f.keyword_id = ksp_f.keyword_id AND kfi_f.workspace_id = ${wid}
        WHERE ksp_f.workspace_id = ${wid} AND kfi_f.folder_id = ${folderId} AND ksp_f.pin_id = ${sql.unsafe(safePinCol)}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_f WHERE kip_f.workspace_id = ${wid} AND kip_f.keyword_id = ksp_f.keyword_id AND kip_f.pin_id = ksp_f.pin_id)
      )
      OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_f WHERE wnp_f.workspace_id = ${wid} AND wnp_f.folder_id = ${folderId} AND wnp_f.pin_id = ${sql.unsafe(safePinCol)})
      ${creatorTrackedBranchSql}
    )
  `;
}
