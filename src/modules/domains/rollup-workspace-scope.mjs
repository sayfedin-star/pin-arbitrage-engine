/**
 * src/modules/domains/rollup-workspace-scope.mjs
 *
 * Shared parameterized SQL fragment helpers (`sqlFrag`, `execComposedSql`) and
 * SSOT workspace-scoped domain pin-universe CTE builder (`buildWorkspaceScopedRawOccurrencesSql`).
 *
 * Enforces:
 * - Strict third-party repin exclusion (`COALESCE(ump.is_repin, FALSE) = FALSE`) & live-pin quarantine (`S2-3`)
 * - Canonical external FQDN + IDN punycode normalization (`S9-1`/`S9-2`) + hydrated linkless `'uploaded by user'`
 * - Paused-keyword fallback velocity anchor (`COALESCE(pa.anchor_date, scoped.anchor_date)`), Day-1 `NULL` rolling gains,
 *   and post-anchor `gains_5d..15d` recomputation with `>= 10,000,001` ceiling suppression (`S8-5`)
 * - Folder-scoped dismissed newborn exclusion (`buildNotDismissedInFolderFrag`, `S8-14`)
 * - Aligned paused/disabled watchlist guards (`S9-4`)
 */

import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import {
  sqlFrag,
  execComposedSql,
  fragSqlAdapter,
  buildNotDismissedInFolderFrag,
  normalizeDomainType,
  buildWorkspaceDeltaMetricExprSql,
  buildFastCanonicalDomainSqlExpr,
  buildEligibleRollupDomainSqlExpr,
  buildUrlNoSchemeSqlExpr,
  buildPureUrlSlugFromNoSchemeSqlExpr
} from './rollup-domain-norm-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

export {
  sqlFrag,
  execComposedSql,
  buildNotDismissedInFolderFrag,
  normalizeDomainType,
  buildWorkspaceDeltaMetricExprSql
};

const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump', { hasVelocityColumn: true })]);
const FAST_RAW_DOM_FRAG = sqlFrag([buildFastCanonicalDomainSqlExpr('d.raw_clean_domain')]);
const ELIGIBLE_ED_DOM_FRAG = sqlFrag([buildEligibleRollupDomainSqlExpr('ed.domain')]);
const URL_NO_SCHEME_FRAG = sqlFrag([buildUrlNoSchemeSqlExpr('ump.destination_url')]);
const PURE_URL_SLUG_FRAG = sqlFrag([buildPureUrlSlugFromNoSchemeSqlExpr('su.url_no_scheme')]);
const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);

/**
 * Emits a `sqlFrag`-tagged 6-surface workspace velocity admission anchors CTE
 * (strictly excluding campaign `full_sweep` creator boards from unscoped Domains).
 */
export function buildDomainWorkspaceVelocityAnchorsFrag({
  wid,
  pinIdsCteName = 'scoped_pins',
  pinIdColumn = 'pin_id',
  anchorCteName = 'ws_dom_anchors',
  pinIdsAlreadyDistinct = false
} = {}) {
  return buildWorkspacePinAdmissionAnchorsCteSql(fragSqlAdapter, {
    wid,
    pinIdsCteName,
    pinIdColumn,
    anchorCteName,
    pinIdsAlreadyDistinct,
    includeWatchlistFullSweepCreators: false
  });
}

/**
 * Emits a `sqlFrag`-tagged Wave-1 `LEFT JOIN LATERAL (...) ws_vel ON TRUE` fragment
 * compatible with both live `postgres.js` and `execComposedSql` mock harnesses.
 */
export function buildDomainWorkspaceVelocityLateralFrag({
  pinIdExpr = 'ump.pin_id',
  umpAlias = 'ump',
  anchorDateCol = 'scoped.anchor_date',
  lateralAlias = 'ws_vel',
  knownLive = false
} = {}) {
  const rawFrag = buildWorkspaceDailyVelocityLateralSql(null, {
    pinIdExpr,
    umpAlias,
    anchorDateCol,
    lateralAlias,
    knownLive
  });
  return sqlFrag([rawFrag.strings[0]]);
}

function buildProjectedPinSelectSql(scopedSubquery, { wid = null, keywordIdExpr, whereTailSql }) {
  const useAnchoredSsot = wid !== null && Number.isInteger(Number(wid)) && Number(wid) > 0;
  const velocityLateral = buildDomainWorkspaceVelocityLateralFrag({
    pinIdExpr: 'su.pin_id',
    umpAlias: 'su',
    anchorDateCol: useAnchoredSsot ? 'resolved_anchor.anchor_date' : 'su.anchor_date',
    lateralAlias: 'ws_vel',
    knownLive: true
  });
  const scopedUmpCteFrag = sqlFrag`
    scoped_pins AS MATERIALIZED (${scopedSubquery}),
    scoped_ump AS MATERIALIZED (
      SELECT scoped.pin_id, ${keywordIdExpr} AS keyword_id, scoped.active_rank, scoped.is_displaced,
             scoped.is_serp_ranked, scoped.is_tracked, scoped.ws_anchor_ts, scoped.anchor_date,
             ump.clean_domain AS raw_clean_domain, ump.is_linkless, ump.is_hydrated,
             ump.save_count, ump.repin_count, ump.delta_saves_24h, ump.delta_repins_24h,
             ump.daily_save_velocity, ump.daily_repin_velocity, ump.created_at_pinterest,
             ump.first_discovered_at, ump.last_scraped_at, ump.creator_username, ump.image_signature,
             ${URL_NO_SCHEME_FRAG} AS url_no_scheme
      FROM scoped_pins scoped
      JOIN universal_master_pins ump ON ump.pin_id = scoped.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${LIVE_UMP_FRAG} ${whereTailSql}
    ),
    distinct_domains AS MATERIALIZED (
      SELECT d.raw_clean_domain, ed.domain
      FROM (SELECT DISTINCT su.raw_clean_domain FROM scoped_ump su WHERE su.raw_clean_domain IS NOT NULL AND su.raw_clean_domain <> '') d
      CROSS JOIN LATERAL (SELECT (${FAST_RAW_DOM_FRAG}) AS domain OFFSET 0) ed
      WHERE ${ELIGIBLE_ED_DOM_FRAG}
    )`;

  const selectColumnsFrag = sqlFrag`
    SELECT
      CASE
        WHEN dd.domain IS NOT NULL THEN dd.domain
        WHEN su.raw_clean_domain IS NULL AND COALESCE(su.is_linkless, FALSE) = TRUE AND COALESCE(su.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
        ELSE NULL
      END AS clean_domain,
      su.pin_id,
      su.keyword_id,
      su.active_rank,
      su.is_displaced,
      su.save_count::bigint AS saves,
      su.repin_count::bigint AS repins,
      COALESCE(su.is_hydrated, FALSE) AS is_hydrated,
      CASE WHEN ws_vel.daily_save_velocity IS NOT NULL THEN ws_vel.daily_save_velocity::numeric ELSE NULL::numeric END AS velocity,
      LOWER(TRIM(REPLACE(COALESCE(su.creator_username, ''), '@', ''))) AS username,
      ${PURE_URL_SLUG_FRAG} AS url_slug,
      su.is_serp_ranked,
      su.is_tracked,
      COALESCE(NULLIF(TRIM(su.image_signature), ''), su.pin_id) AS creative_signature`;

  if (useAnchoredSsot) {
    // Pins scraped only on their global discovery day are `is_day1_blocked` (NULL velocity) for
    // ANY anchor and `resolved_anchor` is not projected, so their admission anchors are never needed.
    const anchorsCte = buildDomainWorkspaceVelocityAnchorsFrag({
      wid: Number(wid),
      pinIdsCteName: 'vel_eligible_ump',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_dom_anchors',
      pinIdsAlreadyDistinct: true
    });
    return sqlFrag`
      WITH ${scopedUmpCteFrag},
      vel_eligible_ump AS MATERIALIZED (
        SELECT su.pin_id FROM scoped_ump su
        WHERE NOT (su.first_discovered_at IS NOT NULL AND su.last_scraped_at IS NOT NULL
          AND (su.last_scraped_at AT TIME ZONE 'UTC')::date <= (su.first_discovered_at AT TIME ZONE 'UTC')::date)
      ),
      ${anchorsCte}
      ${selectColumnsFrag}
      FROM scoped_ump su
      LEFT JOIN distinct_domains dd ON dd.raw_clean_domain = su.raw_clean_domain
      LEFT JOIN ws_dom_anchors pa ON pa.pin_id = su.pin_id
      CROSS JOIN LATERAL (
        SELECT COALESCE(pa.anchor_date, su.anchor_date, (su.ws_anchor_ts AT TIME ZONE 'UTC')::date) AS anchor_date
      ) resolved_anchor
      ${velocityLateral}
    `;
  }
  return sqlFrag`
    WITH ${scopedUmpCteFrag}
    ${selectColumnsFrag}
    FROM scoped_ump su
    LEFT JOIN distinct_domains dd ON dd.raw_clean_domain = su.raw_clean_domain
    ${velocityLateral}
  `;
}

/**
 * Builds the `raw_occurrences` CTE body for workspace-isolated domain aggregation.
 */
export function buildWorkspaceScopedRawOccurrencesSql({ wid, fId = null, kId = null, pillar = 'all' }) {
  if (kId !== null) {
    const scopedSubquery = sqlFrag`
      SELECT
        ksp.pin_id,
        ksp.keyword_id,
        MIN(CASE
          WHEN ksp.is_displaced = FALSE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1
            THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
          ELSE NULL
        END) AS active_rank,
        (
          BOOL_OR(COALESCE(ksp.is_displaced, FALSE) AND COALESCE(ksp.rank_position, 0) < 1 AND COALESCE(ksp.guest_rank_position, 0) < 1)
          AND MIN(CASE
            WHEN ksp.is_displaced = FALSE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1
              THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
            ELSE NULL
          END) IS NULL
        ) AS is_displaced,
        TRUE AS is_serp_ranked,
        FALSE AS is_tracked,
        MIN(ksp.first_seen_at) AS ws_anchor_ts,
        (MIN(ksp.first_seen_at) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM keyword_serp_positions ksp
      WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
        AND ksp.keyword_id = ${kId}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
      GROUP BY ksp.pin_id, ksp.keyword_id
      ORDER BY ksp.pin_id
    `;
    return buildProjectedPinSelectSql(scopedSubquery, {
      wid,
      keywordIdExpr: sqlFrag`scoped.keyword_id`,
      whereTailSql: sqlFrag`
        AND (${pillar} IN ('all', 'serp', 'competitors', 'displaced'))
        AND (${pillar} <> 'serp' OR scoped.active_rank IS NOT NULL)
        AND (${pillar} <> 'displaced' OR scoped.is_displaced = TRUE)
      `
    });
  }

  if (fId !== null) {
    const notDismissedFrag = buildNotDismissedInFolderFrag(fId, 'wnp');
    const scopedSubquery = sqlFrag`
      SELECT
        combined.pin_id,
        MIN(combined.active_rank) AS active_rank,
        BOOL_OR(combined.is_displaced) AND MIN(combined.active_rank) IS NULL AS is_displaced,
        BOOL_OR(combined.is_serp_ranked) AS is_serp_ranked,
        BOOL_OR(combined.is_tracked) AS is_tracked,
        MIN(combined.entry_ts) AS ws_anchor_ts,
        (MIN(combined.entry_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM (
        SELECT
          ksp.pin_id,
          CASE
            WHEN ksp.is_displaced = FALSE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1
              THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
            ELSE NULL
          END AS active_rank,
          (COALESCE(ksp.is_displaced, FALSE) AND COALESCE(ksp.rank_position, 0) < 1 AND COALESCE(ksp.guest_rank_position, 0) < 1) AS is_displaced,
          TRUE AS is_serp_ranked,
          FALSE AS is_tracked,
          ksp.first_seen_at AS entry_ts
        FROM keyword_serp_positions ksp
        WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
          AND ksp.keyword_id IN (
            SELECT keyword_id FROM keyword_folder_items
            WHERE folder_id = ${fId}
              AND (${wid}::int IS NULL OR workspace_id = ${wid})
          )
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ksp.workspace_id
              AND kip.keyword_id = ksp.keyword_id
              AND kip.pin_id = ksp.pin_id
          )
        UNION ALL
        SELECT ctp.pin_id, NULL::int, FALSE, FALSE, TRUE, ctp.added_at
        FROM campaign_tracked_pins ctp
        WHERE ctp.folder_id = ${fId}
          AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
          AND ctp.is_active = TRUE
          AND ${pillar} NOT IN ('serp', 'displaced')
        UNION ALL
        SELECT wnp.pin_id, NULL::int, FALSE, FALSE, TRUE, wnp.first_seen_at
        FROM workspace_newborn_pins wnp
        WHERE (
            wnp.folder_id = ${fId}
            OR (
              wnp.folder_id IS NULL
              AND wnp.source_keyword_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM keyword_folder_items kfi_nb
                WHERE kfi_nb.folder_id = ${fId}
                  AND (${wid}::int IS NULL OR kfi_nb.workspace_id = ${wid})
                  AND kfi_nb.keyword_id = wnp.source_keyword_id
              )
            )
          )
          AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
          AND COALESCE(wnp.stage, '') <> 'discarded'
          AND ${notDismissedFrag}
          AND ${pillar} NOT IN ('serp', 'displaced')
      ) combined
      GROUP BY combined.pin_id
      ORDER BY combined.pin_id
    `;
    return buildProjectedPinSelectSql(scopedSubquery, {
      wid,
      keywordIdExpr: sqlFrag`NULL::int`,
      whereTailSql: sqlFrag`
        AND (${pillar} IN ('all', 'serp', 'archive', 'displaced'))
        AND (${pillar} <> 'serp' OR scoped.active_rank IS NOT NULL)
        AND (${pillar} <> 'displaced' OR scoped.is_displaced = TRUE)
      `
    });
  }

  const scopedSubquery = sqlFrag`
    SELECT
      combined.pin_id,
      MIN(combined.active_rank) AS active_rank,
      BOOL_OR(combined.is_displaced) AND MIN(combined.active_rank) IS NULL AS is_displaced,
      BOOL_OR(combined.is_serp_ranked) AS is_serp_ranked,
      BOOL_OR(combined.is_tracked) AS is_tracked,
      MIN(combined.entry_ts) AS ws_anchor_ts,
      (MIN(combined.entry_ts) AT TIME ZONE 'UTC')::date AS anchor_date
    FROM (
      SELECT
        ksp.pin_id,
        CASE
          WHEN ksp.is_displaced = FALSE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1
            THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
          ELSE NULL
        END AS active_rank,
        (COALESCE(ksp.is_displaced, FALSE) AND COALESCE(ksp.rank_position, 0) < 1 AND COALESCE(ksp.guest_rank_position, 0) < 1) AS is_displaced,
        TRUE AS is_serp_ranked,
        FALSE AS is_tracked,
        ksp.first_seen_at AS entry_ts
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND ksp.keyword_id IN (
          SELECT keyword_id FROM workspace_keywords WHERE workspace_id = ${wid}
          UNION
          SELECT kfi.keyword_id FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE kf.workspace_id = ${wid}
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid}
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.pin_id, NULL::int, FALSE, FALSE, TRUE, ctp.added_at
      FROM campaign_tracked_pins ctp
      WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
      UNION ALL
      SELECT wnp.pin_id, NULL::int, FALSE, FALSE, TRUE, wnp.first_seen_at
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded'
      UNION ALL
      SELECT wctp.pin_id, NULL::int, FALSE, FALSE, TRUE, wctp.enrolled_at
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND ${WCTP_WATCHLIST_GUARD_FRAG}
      UNION ALL
      SELECT ww.entity_key AS pin_id, NULL::int, FALSE, FALSE, TRUE, ww.created_at
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
        AND COALESCE(ww.is_paused, FALSE) = FALSE
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ) combined
    GROUP BY combined.pin_id
    ORDER BY combined.pin_id
  `;

  return buildProjectedPinSelectSql(scopedSubquery, {
    wid,
    keywordIdExpr: sqlFrag`NULL::int`,
    whereTailSql: sqlFrag`
      AND (${pillar} IN ('all', 'serp', 'archive', 'displaced'))
      AND (${pillar} <> 'serp' OR scoped.active_rank IS NOT NULL)
      AND (${pillar} <> 'displaced' OR scoped.is_displaced = TRUE)
    `
  });
}
