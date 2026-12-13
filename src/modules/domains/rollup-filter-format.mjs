/**
 * src/modules/domains/rollup-filter-format.mjs
 *
 * Modular SQL filter/sort CTE builder and canonical leaderboard response formatter
 * shared by `listDomainsIntelligence` and `listDomainsIntelligenceFast`.
 */

import { toNullableNumber } from '../../lib/validators.mjs';
import { sqlFrag } from './rollup-sql-builders.mjs';
import {
  normalizeRollupVelocity,
  normalizeSavesAndVelocityFilters,
  sanitizeAuthenticAdSwitch
} from './domain-velocity-sentinel.mjs';
import { resolveCreatorStatusFlags } from './domain-creator-status.mjs';
import { parseJsonArraySafe } from './domain-official-owners-pure.mjs';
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
  sizeFilter = 'all',
  logicMode = 'and',
  sortBy = 'visibility',
  limit = 50,
  offset = 0
}) {
  const srcSql = sourceCteName === 'rollup_src' ? sqlFrag`rollup_src` : sqlFrag`enriched`;
  const {
    savesFilter: effSavesFilter,
    velocityFilter: effVelocityFilter
  } = normalizeSavesAndVelocityFilters(savesFilter, velocityFilter);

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
          WHEN ${effSavesFilter} = 'ge_500' THEN (s.total_saves >= 500)
          WHEN ${effSavesFilter} = 'ge_1k' THEN (s.total_saves >= 1000)
          WHEN ${effSavesFilter} = 'ge_5k' THEN (s.total_saves >= 5000)
          WHEN ${effSavesFilter} = 'ge_10k' THEN (s.total_saves >= 10000)
          WHEN ${effSavesFilter} = 'ge_50k' THEN (s.total_saves >= 50000)
          WHEN ${effSavesFilter} = 'ge_100k' THEN (s.total_saves >= 100000)
          WHEN ${effSavesFilter} = 'ge_500k' THEN (s.total_saves >= 500000)
          ELSE TRUE
        END AS saves_match,
        CASE
          WHEN ${effVelocityFilter} = 'vel_5' THEN (
            COALESCE(s.daily_saves_velocity, s.avg_velocity) IS NOT NULL
            AND COALESCE(s.daily_saves_velocity, s.avg_velocity) >= 5.0
          )
          WHEN ${effVelocityFilter} = 'vel_20' THEN (
            COALESCE(s.daily_saves_velocity, s.avg_velocity) IS NOT NULL
            AND COALESCE(s.daily_saves_velocity, s.avg_velocity) >= 20.0
          )
          WHEN ${effVelocityFilter} = 'vel_50' THEN (
            COALESCE(s.daily_saves_velocity, s.avg_velocity) IS NOT NULL
            AND COALESCE(s.daily_saves_velocity, s.avg_velocity) >= 50.0
          )
          WHEN ${effVelocityFilter} = 'vel_100' THEN (
            COALESCE(s.daily_saves_velocity, s.avg_velocity) IS NOT NULL
            AND COALESCE(s.daily_saves_velocity, s.avg_velocity) >= 100.0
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
          WHEN LOWER(domain) = 'uploaded by user' THEN NULL::bigint
          ELSE ROW_NUMBER() OVER (
            PARTITION BY (LOWER(domain) <> 'uploaded by user')
            ORDER BY visibility_score DESC, total_saves DESC, domain ASC
          )
        END AS top5_rn
      FROM modular_evaluated
      WHERE (
        CASE
          WHEN ${logicMode} = 'or' AND (
            ${ageFilter} <> 'all'
            OR ${rankFilter} <> 'all'
            OR ${effSavesFilter} <> 'all'
            OR ${effVelocityFilter} <> 'all'
            OR ${sizeFilter} <> 'all'
          ) THEN (
            (${ageFilter} <> 'all' AND age_match)
            OR (${rankFilter} <> 'all' AND rank_match)
            OR (${effSavesFilter} <> 'all' AND saves_match)
            OR (${effVelocityFilter} <> 'all' AND velocity_match)
            OR (${sizeFilter} <> 'all' AND size_match)
          )
          ELSE (age_match AND rank_match AND saves_match AND velocity_match AND size_match)
        END
      )
    ),
    modular_stats AS (
      SELECT
        COUNT(*)::int AS total_filtered_domains,
        COUNT(*) FILTER (WHERE LOWER(domain) <> 'uploaded by user')::int AS external_ranked_domains,
        COALESCE(SUM(top10_pins) FILTER (WHERE LOWER(domain) <> 'uploaded by user'), 0)::int AS global_top10_slots,
        COALESCE(SUM(CASE WHEN LOWER(domain) <> 'uploaded by user' AND top5_rn <= 5 THEN top10_pins ELSE 0 END), 0)::int AS top5_global_slots,
        COUNT(*) FILTER (WHERE LOWER(domain) <> 'uploaded by user' AND age_years IS NOT NULL AND age_years <= 2.0 AND (top10_pins >= 1 OR total_saves >= 1000))::int AS baby_giants_count,
        COUNT(*) FILTER (WHERE LOWER(domain) <> 'uploaded by user' AND accounts_count >= 2)::int AS multi_account_domains_count,
        ROUND(AVG(pins_per_url) FILTER (WHERE LOWER(domain) <> 'uploaded by user'), 2) AS global_avg_multiplier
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
        CASE WHEN ${sortBy} = 'arbitrage_score' THEN arbitrage_score END DESC NULLS LAST,
        CASE WHEN ${sortBy} = 'multiplier' THEN pins_per_url END DESC NULLS LAST,
        visibility_score DESC, total_saves DESC, domain ASC
      LIMIT ${limit} OFFSET ${offset}
    )
    SELECT
      p.*,
      s.total_filtered_domains,
      s.external_ranked_domains,
      s.global_top10_slots,
      s.top5_global_slots,
      s.baby_giants_count,
      s.multi_account_domains_count,
      s.global_avg_multiplier
    FROM modular_stats s
    LEFT JOIN modular_page p ON TRUE
    WHERE s.total_filtered_domains > 0;
  `;
}

export function formatDomainsLeaderboardResponse(rows, {
  page,
  limit,
  includeCatalogOnly = true,
  cached = undefined,
  creatorStatusMap = null
} = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const dataRows = safeRows.filter((r) => r && r.domain != null && String(r.domain).trim() !== '');
  const externalDataRows = dataRows.filter((r) => String(r.domain || '').trim().toLowerCase() !== 'uploaded by user');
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
  const passiveMultiAccountCount = Number(
    statsRow?.multi_account_domains_count ?? statsRow?.multi_account_count ?? statsRow?.multiAccountDomains ?? 0
  );

  const payload = {
    overview: {
      total_domains: externalRankedTotal,
      top5_monopoly_pct: top5MonopolyPct,
      baby_giants_count: Number(statsRow?.baby_giants_count || 0),
      multi_account_count: Number.isFinite(passiveMultiAccountCount) ? passiveMultiAccountCount : 0,
      avg_pins_per_url: globalAvgMultiplier != null && Number.isFinite(globalAvgMultiplier) ? globalAvgMultiplier : null
    },
    domains: dataRows.map((r) => {
      const isLinkless = String(r.domain || '').trim().toLowerCase() === 'uploaded by user';
      const rawVelocity = r.norm_velocity !== undefined
        ? r.norm_velocity
        : (r.daily_saves_velocity ?? r.avg_velocity);
      const velocityVal = normalizeRollupVelocity(rawVelocity);
      const ownerFields = resolveDomainOwnerFields(r.domain, {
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
        : { is_tracked_in_workspace: null, is_personal_account: null };
      const sampleAccountsMeta = sampleAccounts.map((handle) => {
        const st = resolveCreatorStatusFlags(handle, creatorStatusMap);
        return {
          username: handle,
          is_tracked_in_workspace: st.is_tracked_in_workspace,
          is_personal_account: st.is_personal_account,
          is_official_owner: Boolean(hasVerifiedOwner && ownerFields.official_owner_username === handle)
        };
      });
      const effectiveAdNetwork = isLinkless ? 'organic_unlinked' : (r.ad_network || 'unchecked');
      const adSwitch = isLinkless
        ? { previous_ad_network: null, ad_switched_at: null }
        : sanitizeAuthenticAdSwitch(effectiveAdNetwork, r.previous_ad_network, r.ad_switched_at);

      return {
        domain: r.domain,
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
        total_saves: Number(r.total_saves || 0),
        avg_saves: Number(r.avg_saves || 0),
        total_repins: Number(r.total_repins || 0),
        daily_saves_velocity: velocityVal,
        avg_velocity: velocityVal,
        accounts_count: Number(r.accounts_count || 0),
        sample_accounts: sampleAccounts,
        sample_accounts_meta: sampleAccountsMeta,
        official_owner_username: ownerFields.official_owner_username,
        official_owner_full_name: ownerFields.official_owner_full_name,
        official_owner_verified: ownerFields.official_owner_verified,
        official_owner_source: ownerFields.official_owner_source,
        official_owner_is_tracked: ownerStatus.is_tracked_in_workspace,
        official_owner_is_personal: ownerStatus.is_personal_account,
        is_shared_host: ownerFields.is_shared_host,
        domain_created_at: isLinkless ? null : (r.domain_created_at || null),
        domain_expires_at: isLinkless ? null : (r.domain_expires_at || null),
        age_days: isLinkless ? null : (r.age_days != null ? Number(r.age_days) : null),
        age_years: isLinkless ? null : (r.age_years != null ? Number(r.age_years) : null),
        age_status: isLinkless ? 'organic_unlinked' : (r.age_status || 'unchecked'),
        ad_network: effectiveAdNetwork,
        ad_manager_domain: isLinkless ? null : (r.ad_manager_domain || null),
        primary_pub_id: isLinkless ? null : (r.primary_pub_id || null),
        previous_ad_network: adSwitch.previous_ad_network,
        ad_switched_at: adSwitch.ad_switched_at,
        ad_network_history: isLinkless ? [] : (Array.isArray(r.ad_network_history) ? r.ad_network_history : []),
        ads_txt_status: isLinkless ? 'organic_unlinked' : (r.ads_txt_status || 'pending'),
        decay_rate_pct: Number(r.decay_rate_pct || 0),
        arbitrage_score: Number(r.arbitrage_score || 0)
      };
    }),
    missing_age_domains: dataRows
      .filter((r) => (!r.age_status || r.age_status === 'unchecked') && r.domain && String(r.domain).trim().toLowerCase() !== 'uploaded by user')
      .map((r) => r.domain)
      .slice(0, 8),
    missing_ad_domains: dataRows
      .filter((r) => (!r.ad_network || r.ad_network === 'unchecked') && r.domain && String(r.domain).trim().toLowerCase() !== 'uploaded by user')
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
