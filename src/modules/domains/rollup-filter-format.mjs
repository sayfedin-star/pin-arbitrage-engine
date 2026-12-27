/**
 * src/modules/domains/rollup-filter-format.mjs
 *
 * Modular SQL filter/sort CTE builder and canonical leaderboard response formatter
 * shared by `listDomainsIntelligence` and `listDomainsIntelligenceFast`.
 */

import { toNullableInt, toNullableNumber } from '../../lib/validators.mjs';
import { sqlFrag } from '../../lib/sql-fragments.mjs';
import {
  normalizeRollupVelocity,
  parseNumericThresholdFilters,
  sanitizeAuthenticAdSwitch
} from '../../domain/domain-velocity-sentinel.mjs';
import { resolveCreatorStatusFlags, parseJsonArraySafe } from './domain-official-owners-pure.mjs';
import {
  resolveDomainOwnerFields,
  prioritizeSampleAccounts
} from './domain-official-owners-cache.mjs';

export function buildModularFilterAndSortSql({
  sourceCteName,
  ageFilter = 'all',
  rankFilter = 'all',
  savesFilter = 'all',
  velocityFilter = 'all',
  minSaves = null,
  minVelocity = null,
  sizeFilter = 'all',
  logicMode = 'and',
  sortBy = 'visibility',
  limit = 10,
  offset = 0,
  attachWsOwnerCache = false
}) {
  const srcSql = sourceCteName === 'rollup_src' ? sqlFrag`rollup_src` : sqlFrag`enriched`;
  const {
    minSaves: effMinSaves,
    minVelocity: effMinVelocity
  } = parseNumericThresholdFilters({
    minSaves,
    minVelocity,
    savesFilter,
    velocityFilter,
    strict: false
  });

  return sqlFrag`
    modular_evaluated AS (
      SELECT
        s.*,
        CASE
          WHEN COALESCE(s.daily_saves_velocity, s.avg_velocity) IS NULL
            OR COALESCE(s.daily_saves_velocity, s.avg_velocity) < 0
            THEN NULL::numeric
          ELSE COALESCE(s.daily_saves_velocity, s.avg_velocity)::numeric
        END AS norm_velocity,
        CASE
          WHEN ${ageFilter} = 'le_0_5' THEN (s.age_years IS NOT NULL AND s.age_years <= 0.5)
          WHEN ${ageFilter} = 'le_1' THEN (s.age_years IS NOT NULL AND s.age_years <= 1.0)
          WHEN ${ageFilter} = 'le_2' THEN (s.age_years IS NOT NULL AND s.age_years <= 2.0)
          WHEN ${ageFilter} = 'le_3' THEN (s.age_years IS NOT NULL AND s.age_years <= 3.0)
          WHEN ${ageFilter} = 'le_5' THEN (s.age_years IS NOT NULL AND s.age_years <= 5.0)
          WHEN ${ageFilter} = 'gt_5' THEN (s.age_years IS NOT NULL AND s.age_years > 5.0)
          WHEN ${ageFilter} = 'verified' THEN (s.age_years IS NOT NULL)
          WHEN ${ageFilter} = 'unchecked' THEN (s.age_years IS NULL)
          ELSE TRUE
        END AS age_match,
        CASE
          WHEN ${rankFilter} = 'top3' THEN (s.top3_pins >= 1 OR (s.best_rank IS NOT NULL AND s.best_rank <= 3))
          WHEN ${rankFilter} = 'top5' THEN (s.best_rank IS NOT NULL AND s.best_rank <= 5)
          WHEN ${rankFilter} = 'top10' THEN (s.top10_pins >= 1 OR (s.best_rank IS NOT NULL AND s.best_rank <= 10))
          WHEN ${rankFilter} = 'top20' THEN (s.best_rank IS NOT NULL AND s.best_rank <= 20)
          WHEN ${rankFilter} = 'top50' THEN (s.active_serp_pins >= 1)
          WHEN ${rankFilter} = 'displaced' THEN (s.displaced_pins >= 1)
          WHEN ${rankFilter} = 'bleeding' THEN (s.displaced_pins >= 3 AND s.decay_rate_pct >= 30.0)
          ELSE TRUE
        END AS rank_match,
        CASE
          WHEN ${effMinSaves}::numeric IS NOT NULL THEN (s.total_saves IS NOT NULL AND s.total_saves::numeric >= ${effMinSaves}::numeric)
          ELSE TRUE
        END AS saves_match,
        CASE
          WHEN ${effMinVelocity}::numeric IS NOT NULL THEN (
            COALESCE(s.daily_saves_velocity, s.avg_velocity) IS NOT NULL
            AND COALESCE(s.daily_saves_velocity, s.avg_velocity) >= 0
            AND ROUND(COALESCE(s.daily_saves_velocity, s.avg_velocity)::numeric, 1) >= ${effMinVelocity}::numeric
          )
          ELSE TRUE
        END AS velocity_match,
        CASE
          WHEN ${sizeFilter} = 'pins_le_25' THEN (s.total_pins <= 25)
          WHEN ${sizeFilter} = 'pins_le_100' THEN (s.total_pins <= 100)
          WHEN ${sizeFilter} = 'pins_ge_100' THEN (s.total_pins >= 100)
          WHEN ${sizeFilter} = 'pins_ge_500' THEN (s.total_pins >= 500)
          WHEN ${sizeFilter} = 'mult_ge_2' THEN (s.pins_per_url IS NOT NULL AND s.pins_per_url >= 2.0)
          WHEN ${sizeFilter} = 'mult_ge_3' THEN (s.pins_per_url IS NOT NULL AND s.pins_per_url >= 3.0)
          WHEN ${sizeFilter} = 'mult_ge_5' THEN (s.pins_per_url IS NOT NULL AND s.pins_per_url >= 5.0)
          WHEN ${sizeFilter} = 'multi_acct' THEN (s.accounts_count >= 2)
          WHEN ${sizeFilter} = 'pbn_3' THEN (s.accounts_count >= 3)
          ELSE TRUE
        END AS size_match
      FROM ${srcSql} s
    ),
    modular_filtered AS (
      SELECT
        *,
        CASE
          WHEN COALESCE(is_linkless, FALSE) = TRUE THEN NULL::bigint
          ELSE ROW_NUMBER() OVER (
            PARTITION BY (COALESCE(is_linkless, FALSE) = FALSE)
            ORDER BY visibility_score DESC, total_saves DESC, domain ASC
          )
        END AS top5_rn
      FROM modular_evaluated
      WHERE (
        CASE
          WHEN ${logicMode} = 'or' AND (
            ${ageFilter} <> 'all'
            OR ${rankFilter} <> 'all'
            OR ${effMinSaves}::numeric IS NOT NULL
            OR ${effMinVelocity}::numeric IS NOT NULL
            OR ${sizeFilter} <> 'all'
          ) THEN (
            (${ageFilter} <> 'all' AND age_match)
            OR (${rankFilter} <> 'all' AND rank_match)
            OR (${effMinSaves}::numeric IS NOT NULL AND saves_match)
            OR (${effMinVelocity}::numeric IS NOT NULL AND velocity_match)
            OR (${sizeFilter} <> 'all' AND size_match)
          )
          ELSE (age_match AND rank_match AND saves_match AND velocity_match AND size_match)
        END
      )
    ),
    modular_stats AS (
      SELECT
        COUNT(*)::int AS total_filtered_domains,
        COUNT(*) FILTER (WHERE COALESCE(is_linkless, FALSE) = FALSE)::int AS external_ranked_domains,
        COALESCE(SUM(top10_pins) FILTER (WHERE COALESCE(is_linkless, FALSE) = FALSE), 0)::int AS global_top10_slots,
        COALESCE(SUM(CASE WHEN COALESCE(is_linkless, FALSE) = FALSE AND top5_rn <= 5 THEN top10_pins ELSE 0 END), 0)::int AS top5_global_slots,
        COUNT(*) FILTER (WHERE COALESCE(is_linkless, FALSE) = FALSE AND age_years IS NOT NULL AND age_years <= 2.0 AND (top10_pins >= 1 OR total_saves >= 1000))::int AS baby_giants_count,
        ROUND(AVG(pins_per_url) FILTER (WHERE COALESCE(is_linkless, FALSE) = FALSE), 2) AS global_avg_multiplier,
        BOOL_OR(COALESCE(is_linkless, FALSE) = TRUE) AS linkless_has_row,
        MAX(total_pins) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE)::int AS linkless_total_pins,
        MAX(active_serp_pins) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE)::int AS linkless_active_serp_pins,
        MAX(displaced_pins) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE)::int AS linkless_displaced_pins,
        MAX(total_saves) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE)::bigint AS linkless_total_saves,
        MAX(total_repins) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE)::bigint AS linkless_total_repins,
        MAX(daily_saves_velocity) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE) AS linkless_daily_saves_velocity,
        MAX(avg_velocity) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE) AS linkless_avg_velocity,
        MAX(top10_pins) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE)::int AS linkless_top10_slots,
        MAX(unique_keywords) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE)::int AS linkless_unique_keywords,
        MAX(unique_boards) FILTER (WHERE COALESCE(is_linkless, FALSE) = TRUE)::int AS linkless_unique_boards
      FROM modular_filtered
    ),
    modular_page AS (
      SELECT *
      FROM modular_filtered
      ORDER BY
        CASE WHEN ${sortBy} IN ('domain_asc', 'domain') THEN LOWER(domain) END ASC NULLS LAST,
        CASE WHEN ${sortBy} = 'domain_desc' THEN LOWER(domain) END DESC NULLS LAST,
        CASE WHEN ${sortBy} = 'visibility' THEN visibility_score END DESC NULLS LAST,
        CASE WHEN ${sortBy} = 'pins_count' THEN total_pins END DESC NULLS LAST,
        CASE WHEN ${sortBy} = 'avg_rank' THEN avg_rank END ASC NULLS LAST,
        CASE WHEN ${sortBy} = 'saves' THEN total_saves END DESC NULLS LAST,
        CASE WHEN ${sortBy} = 'velocity' THEN norm_velocity END DESC NULLS LAST,
        CASE WHEN ${sortBy} = 'age_asc' THEN age_days END ASC NULLS LAST,
        CASE WHEN ${sortBy} = 'age_desc' THEN age_days END DESC NULLS LAST,
        CASE WHEN ${sortBy} = 'multiplier' THEN pins_per_url END DESC NULLS LAST,
        visibility_score DESC, total_saves DESC NULLS LAST, domain ASC
      LIMIT ${limit} OFFSET ${offset}
    )
    SELECT
      p.*,
      ${attachWsOwnerCache
        ? sqlFrag`CASE WHEN p.is_linkless OR p.domain IS NULL THEN NULL::jsonb ELSE woc.by_domain -> p.domain END AS official_owner_entry,
      (woc.by_domain IS NOT NULL) AS owner_cache_warm,`
        : sqlFrag``}
      s.total_filtered_domains,
      s.external_ranked_domains,
      s.global_top10_slots,
      s.top5_global_slots,
      s.baby_giants_count,
      s.global_avg_multiplier,
      s.linkless_has_row,
      s.linkless_total_pins,
      s.linkless_active_serp_pins,
      s.linkless_displaced_pins,
      s.linkless_total_saves,
      s.linkless_total_repins,
      s.linkless_daily_saves_velocity,
      s.linkless_avg_velocity,
      s.linkless_top10_slots,
      s.linkless_unique_keywords,
      s.linkless_unique_boards
    FROM modular_stats s
    LEFT JOIN modular_page p ON TRUE
    ${attachWsOwnerCache ? sqlFrag`LEFT JOIN ws_owner_cache woc ON TRUE` : sqlFrag``}
    WHERE s.total_filtered_domains > 0;
  `;
}

function isLinklessRow(r) {
  return Boolean(r && (r.is_linkless === true || String(r.domain || '').trim().toLowerCase() === 'uploaded by user'));
}

export function formatDomainsLeaderboardResponse(rows, {
  page,
  limit,
  includeCatalogOnly = true,
  cached = undefined,
  creatorStatusMap = null
} = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const dataRows = safeRows.filter((r) => r && (r.is_linkless === true || (r.domain != null && String(r.domain).trim() !== '')));
  const externalDataRows = dataRows.filter((r) => !isLinklessRow(r));
  const statsRow = safeRows[0] || null;
  const total = Number(statsRow?.total_filtered_domains || 0);
  const externalRankedTotal = statsRow?.external_ranked_domains !== undefined
    ? Number(statsRow.external_ranked_domains || 0)
    : (total > 0 && dataRows.length > 0
      ? Math.max(0, total - (dataRows.length - externalDataRows.length))
      : externalDataRows.length);
  const globalTop10Raw = Number(statsRow?.global_top10_slots || 0);
  const top5Share = statsRow?.top5_global_slots !== undefined
    ? Number(statsRow.top5_global_slots)
    : externalDataRows.slice(0, 5).reduce((acc, r) => acc + Number(r.top10_pins || 0), 0);
  const top5MonopolyPct = globalTop10Raw > 0
    ? Number(Math.min(100, Math.max(0, (top5Share / globalTop10Raw) * 100)).toFixed(1))
    : 0;
  const globalAvgMultiplier = statsRow?.global_avg_multiplier != null
    ? Number(statsRow.global_avg_multiplier)
    : null;

  const linklessRow = dataRows.find(isLinklessRow) || null;
  const linklessSummary = statsRow?.linkless_has_row === true
    ? {
        total_pins: Number(statsRow.linkless_total_pins || 0),
        active_serp_pins: Number(statsRow.linkless_active_serp_pins || 0),
        displaced_pins: Number(statsRow.linkless_displaced_pins || 0),
        total_saves: toNullableInt(statsRow.linkless_total_saves),
        total_repins: toNullableInt(statsRow.linkless_total_repins),
        daily_saves_velocity: normalizeRollupVelocity(statsRow.linkless_daily_saves_velocity),
        avg_velocity: normalizeRollupVelocity(statsRow.linkless_avg_velocity),
        top10_slots: Number(statsRow.linkless_top10_slots || 0),
        unique_keywords: Number(statsRow.linkless_unique_keywords || 0),
        unique_boards: Number(statsRow.linkless_unique_boards || 0)
      }
    : (linklessRow
      ? {
          total_pins: Number(linklessRow.total_pins || 0),
          active_serp_pins: Number(linklessRow.active_serp_pins || 0),
          displaced_pins: Number(linklessRow.displaced_pins || 0),
          total_saves: toNullableInt(linklessRow.total_saves),
          total_repins: toNullableInt(linklessRow.total_repins),
          daily_saves_velocity: normalizeRollupVelocity(linklessRow.daily_saves_velocity),
          avg_velocity: normalizeRollupVelocity(linklessRow.avg_velocity ?? linklessRow.daily_saves_velocity),
          top10_slots: Number(linklessRow.top10_slots ?? linklessRow.top10_pins ?? 0),
          unique_keywords: Number(linklessRow.unique_keywords || 0),
          unique_boards: Number(linklessRow.unique_boards || 0)
        }
      : null);

  const payload = {
    overview: {
      total_domains: externalRankedTotal,
      top5_monopoly_pct: top5MonopolyPct,
      baby_giants_count: Number(statsRow?.baby_giants_count || 0),
      avg_pins_per_url: globalAvgMultiplier != null && Number.isFinite(globalAvgMultiplier) ? globalAvgMultiplier : null
    },
    linkless_summary: linklessSummary,
    domains: dataRows.map((r) => {
      const isLinkless = isLinklessRow(r);
      const displayDomain = isLinkless ? 'uploaded by user' : r.domain;
      const rawVelocity = r.norm_velocity !== undefined
        ? r.norm_velocity
        : (r.daily_saves_velocity ?? r.avg_velocity);
      const velocityVal = normalizeRollupVelocity(rawVelocity);
      const avgVelocityVal = r.avg_velocity !== undefined
        ? normalizeRollupVelocity(r.avg_velocity)
        : velocityVal;
      const ownerFields = resolveDomainOwnerFields(displayDomain, {
        cachedOwnerEntry: r.official_owner_entry ?? r.domain_official_user ?? null,
        pinOfficialUsers: parseJsonArraySafe(r.pin_official_users),
        profileVerifiedOwners: parseJsonArraySafe(r.profile_verified_owners)
      });
      const sampleAccounts = prioritizeSampleAccounts(r.sample_accounts, ownerFields);
      const hasVerifiedOwner = Boolean(
        !isLinkless &&
        !ownerFields.is_shared_host &&
        ownerFields.official_owner_verified &&
        ownerFields.official_owner_username
      );
      const ownerStatus = hasVerifiedOwner
        ? resolveCreatorStatusFlags(ownerFields.official_owner_username, creatorStatusMap, {
            explicitTracked: r.official_owner_is_tracked,
            explicitPersonal: r.official_owner_is_personal
          })
        : { is_tracked_in_workspace: null, is_personal_account: null, is_removed_404: false, profile_status: null };
      const effectiveAdNetwork = isLinkless ? 'organic_unlinked' : (r.ad_network || 'unchecked');
      const adSwitch = isLinkless
        ? { previous_ad_network: null, ad_switched_at: null }
        : sanitizeAuthenticAdSwitch(effectiveAdNetwork, r.previous_ad_network, r.ad_switched_at);

      return {
        domain: displayDomain,
        is_linkless: isLinkless,
        total_pins: Number(r.total_pins || 0),
        ...(includeCatalogOnly ? { catalog_only_pins: Number(r.catalog_only_pins || 0) } : {}),
        unique_urls: isLinkless ? 0 : Number(r.unique_urls || 0),
        pins_per_url: isLinkless ? null : toNullableNumber(r.pins_per_url),
        active_serp_pins: Number(r.active_serp_pins || 0),
        top3_pins: Number(r.top3_pins || 0),
        top10_pins: Number(r.top10_pins || 0),
        rank_11_50_pins: Number(r.rank_11_50_pins || 0),
        displaced_pins: Number(r.displaced_pins || 0),
        best_rank: r.best_rank != null ? Number(r.best_rank) : null,
        avg_rank: r.avg_rank != null ? Number(r.avg_rank) : null,
        visibility_score: Number(r.visibility_score || 0),
        total_saves: toNullableInt(r.total_saves),
        avg_saves: toNullableNumber(r.avg_saves),
        total_repins: toNullableInt(r.total_repins),
        daily_saves_velocity: velocityVal,
        avg_velocity: avgVelocityVal,
        accounts_count: Number(r.accounts_count || 0),
        sample_accounts: sampleAccounts,
        official_owner_username: ownerFields.official_owner_username,
        official_owner_full_name: ownerFields.official_owner_full_name,
        official_owner_verified: ownerFields.official_owner_verified,
        official_owner_source: ownerFields.official_owner_source,
        official_owner_is_tracked: ownerStatus.is_tracked_in_workspace,
        official_owner_is_personal: ownerStatus.is_personal_account,
        official_owner_is_removed_404: ownerStatus.is_removed_404,
        official_owner_profile_status: ownerStatus.profile_status,
        is_shared_host: ownerFields.is_shared_host,
        domain_created_at: isLinkless ? null : (r.domain_created_at || null),
        domain_expires_at: isLinkless ? null : (r.domain_expires_at || null),
        age_days: isLinkless ? null : (r.age_days != null ? Number(r.age_days) : null),
        age_years: isLinkless ? null : (r.age_years != null ? Number(r.age_years) : null),
        age_status: isLinkless ? 'organic_unlinked' : ((r.age_status && r.age_status !== 'pending') ? r.age_status : 'unchecked'),
        ad_network: effectiveAdNetwork,
        ad_manager_domain: isLinkless ? null : (r.ad_manager_domain || null),
        primary_pub_id: isLinkless ? null : (r.primary_pub_id || null),
        previous_ad_network: adSwitch.previous_ad_network,
        ad_switched_at: adSwitch.ad_switched_at,
        ad_network_history: isLinkless ? [] : (Array.isArray(r.ad_network_history) ? r.ad_network_history : []),
        ads_txt_status: isLinkless ? 'organic_unlinked' : (r.ads_txt_status || 'pending'),
        decay_rate_pct: Number(r.decay_rate_pct || 0)
      };
    }),
    missing_age_domains: dataRows
      .filter((r) => !isLinklessRow(r) && (!r.age_status || r.age_status === 'unchecked' || r.age_status === 'pending') && r.domain)
      .map((r) => r.domain)
      .slice(0, 8),
    missing_ad_domains: dataRows
      .filter((r) => !isLinklessRow(r) && (!r.ad_network || r.ad_network === 'unchecked') && r.domain)
      .map((r) => r.domain)
      .slice(0, 10),
    page,
    limit,
    total,
    total_domains: total,
    total_pages: Math.max(1, Math.ceil(total / limit))
  };

  if (cached !== undefined) {
    payload.cached = cached;
  }
  return payload;
}
