/**
 * src/modules/domains/rollup-workspace-scope.mjs
 *
 * Parameterized SQL fragment composer (`sqlFrag`, `execComposedSql`), domain/URL SQL
 * normalizers, and SSOT workspace-scoped domain pin-universe CTE builder
 * (`buildWorkspaceScopedRawOccurrencesSql`).
 *
 * Enforces:
 * - Kernel 1 Global Repin Liberation (all live pins eligible) & live-pin quarantine (`pin_status = 'live'`) (`S2-3`)
 * - Canonical external FQDN + IDN punycode normalization (`S9-1`/`S9-2`) + hydrated linkless `'uploaded by user'`
 * - Protective `OFFSET 0` planner fence on `distinct_domains` lateral normalization
 * - Paused-keyword fallback velocity anchor (`COALESCE(pa.anchor_date, scoped.anchor_date)`)
 *   and Day-1 `NULL` workspace-anchored velocity/delta guards (`S8-5`)
 * - Folder-scoped pin dismissal exclusion (K1 `buildCampaignPinMembershipUnionSql`, `S8-14`)
 * - Aligned paused/disabled watchlist guards (`S9-4`)
 */

import { assertSafeSqlColumn, TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { sqlFrag, fragSqlAdapter } from '../../lib/sql-fragments.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import { canonicalExternalDomainSqlExpr, eligibleExternalDomainWhereSql } from '../../domain/pin-intelligence-domain.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql } from '../workspaces/entity-status-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

export function normalizeDomainType(rawValue) {
  const clean = String(rawValue || 'all').trim().toLowerCase();
  return (clean === 'external' || clean === 'linkless') ? clean : 'all';
}

const LINKLESS_SENTINEL_TARGET = 'uploaded by user';

export function sqlLikeMatchesLinkless(likePattern) {
  if (!likePattern || typeof likePattern !== 'string') return true;
  const target = LINKLESS_SENTINEL_TARGET;
  const targetLen = target.length;
  const dp = new Uint8Array(targetLen + 1);
  dp[0] = 1;
  let prevWasPercent = false;

  for (let i = 0; i < likePattern.length; i++) {
    const ch = likePattern[i];
    if (ch === '\\' && i + 1 < likePattern.length) {
      i += 1;
      const lit = likePattern[i].toLowerCase();
      prevWasPercent = false;
      for (let j = targetLen; j >= 1; j--) {
        dp[j] = (dp[j - 1] === 1 && target[j - 1] === lit) ? 1 : 0;
      }
      dp[0] = 0;
    } else if (ch === '%') {
      if (prevWasPercent) continue;
      prevWasPercent = true;
      for (let j = 1; j <= targetLen; j++) {
        if (dp[j - 1] === 1) dp[j] = 1;
      }
    } else if (ch === '_') {
      prevWasPercent = false;
      for (let j = targetLen; j >= 1; j--) {
        dp[j] = dp[j - 1];
      }
      dp[0] = 0;
    } else {
      const lit = ch.toLowerCase();
      prevWasPercent = false;
      for (let j = targetLen; j >= 1; j--) {
        dp[j] = (dp[j - 1] === 1 && target[j - 1] === lit) ? 1 : 0;
      }
      dp[0] = 0;
    }
  }

  return dp[targetLen] === 1;
}

function buildFastCanonicalDomainSqlExpr(colExpr = 'd.raw_clean_domain') {
  const col = assertSafeSqlColumn(colExpr);
  const fullCanon = canonicalExternalDomainSqlExpr(col);
  return `CASE WHEN ${col} IS NOT NULL AND ${col} <> '' AND LEFT(${col}, 4) <> 'www.' AND ${col} ~ '^[a-z0-9-]+(\\.[a-z0-9-]+)+$' THEN ${col}::text ELSE ${fullCanon} END`;
}

function buildUrlNoSchemeSqlExpr(colExpr = 'ump.destination_url') {
  const col = assertSafeSqlColumn(colExpr);
  const clean = `SPLIT_PART(SPLIT_PART(LOWER(BTRIM(COALESCE(${col}, ''))), '?', 1), '#', 1)`;
  return `CASE WHEN LEFT(${clean}, 8) = 'https://' THEN SUBSTRING(${clean} FROM 9) WHEN LEFT(${clean}, 7) = 'http://' THEN SUBSTRING(${clean} FROM 8) ELSE ${clean} END`;
}

function buildPureUrlSlugFromNoSchemeSqlExpr(colExpr = 'su.url_no_scheme') {
  const col = assertSafeSqlColumn(colExpr);
  return `COALESCE(NULLIF(RTRIM(CASE WHEN STRPOS(${col}, '/') > 0 THEN SUBSTRING(${col} FROM STRPOS(${col}, '/')) ELSE '' END, '/'), ''), '/')`;
}

const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const FAST_RAW_DOM_FRAG = sqlFrag([buildFastCanonicalDomainSqlExpr('d.raw_clean_domain')]);
const ELIGIBLE_ED_DOM_FRAG = sqlFrag([eligibleExternalDomainWhereSql('ed.domain')]);
const URL_NO_SCHEME_FRAG = sqlFrag([buildUrlNoSchemeSqlExpr('ump.destination_url')]);
const PURE_URL_SLUG_FRAG = sqlFrag([buildPureUrlSlugFromNoSchemeSqlExpr('su.url_no_scheme')]);
const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);

const KSP_ACTIVE_RANK_EXPR = sqlFrag`CASE
  WHEN ksp.is_displaced = FALSE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1
    THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
  ELSE NULL
END`;
const KSP_DISPLACED_EXPR = sqlFrag`(COALESCE(ksp.is_displaced, FALSE) AND COALESCE(ksp.rank_position, 0) < 1 AND COALESCE(ksp.guest_rank_position, 0) < 1)`;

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
 * `mode` defaults to `'both'` (Domain Dossier reads repin velocities); save-only callers pass `'saves_only'`.
 */
export function buildDomainWorkspaceVelocityLateralFrag({
  pinIdExpr = 'ump.pin_id',
  umpAlias = 'ump',
  anchorDateCol = 'scoped.anchor_date',
  lateralAlias = 'ws_vel',
  knownLive = false,
  mode = 'both'
} = {}) {
  const rawFrag = buildWorkspaceDailyVelocityLateralSql(null, {
    pinIdExpr, umpAlias, anchorDateCol, lateralAlias, knownLive, mode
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
    knownLive: true,
    mode: 'saves_only'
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
             ump.board_id, ump.board_name,
             ${URL_NO_SCHEME_FRAG} AS url_no_scheme
      FROM scoped_pins scoped
      JOIN universal_master_pins ump ON ump.pin_id = scoped.pin_id
      WHERE ${LIVE_UMP_FRAG} AND ump.deleted_at IS NULL ${whereTailSql}
    ),
    distinct_domains AS MATERIALIZED (
      SELECT d.raw_clean_domain, ed.domain
      FROM (SELECT DISTINCT su.raw_clean_domain FROM scoped_ump su WHERE su.raw_clean_domain IS NOT NULL AND su.raw_clean_domain <> '') d
      -- Protective OFFSET 0 fence: prevents PostgreSQL from pushing regex normalization below DISTINCT aggregation or duplicating scalar subqueries.
      CROSS JOIN LATERAL (SELECT (${FAST_RAW_DOM_FRAG}) AS domain OFFSET 0) ed
      WHERE ${ELIGIBLE_ED_DOM_FRAG}
    )`;

  const selectColumnsFrag = sqlFrag`
    SELECT
      dd.domain::text AS clean_domain,
      (dd.domain IS NULL AND NULLIF(su.raw_clean_domain, '') IS NULL AND COALESCE(su.is_linkless, FALSE) = TRUE AND COALESCE(su.is_hydrated, FALSE) = TRUE) AS is_linkless,
      COALESCE(NULLIF(LOWER(BTRIM(su.board_name)), ''), NULLIF(BTRIM(su.board_id), '')) AS board_key,
      su.pin_id, su.keyword_id, su.active_rank, su.is_displaced,
      su.save_count::bigint AS saves, su.repin_count::bigint AS repins,
      COALESCE(su.is_hydrated, FALSE) AS is_hydrated,
      CASE WHEN ws_vel.daily_save_velocity IS NOT NULL THEN ws_vel.daily_save_velocity::numeric ELSE NULL::numeric END AS velocity,
      LOWER(TRIM(REPLACE(COALESCE(su.creator_username, ''), '@', ''))) AS username,
      ${PURE_URL_SLUG_FRAG} AS url_slug,
      su.is_serp_ranked, su.is_tracked,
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

function wrapCombinedScopedUnion(unionBodySql) {
  return sqlFrag`
    SELECT
      combined.pin_id,
      MIN(combined.active_rank) AS active_rank,
      BOOL_OR(combined.is_displaced) AND MIN(combined.active_rank) IS NULL AS is_displaced,
      BOOL_OR(combined.is_serp_ranked) AS is_serp_ranked,
      BOOL_OR(combined.is_tracked) AS is_tracked,
      MIN(combined.entry_ts) AS ws_anchor_ts,
      (MIN(combined.entry_ts) AT TIME ZONE 'UTC')::date AS anchor_date
    FROM (${unionBodySql}) combined
    GROUP BY combined.pin_id
    ORDER BY combined.pin_id
  `;
}

function buildPillarTailSql(pillar, isKeywordScoped = false) {
  const allowedListSql = isKeywordScoped
    ? sqlFrag`('all', 'serp', 'competitors', 'displaced')`
    : sqlFrag`('all', 'serp', 'archive', 'displaced')`;
  return sqlFrag`
    AND (${pillar} IN ${allowedListSql})
    AND (${pillar} <> 'serp' OR scoped.active_rank IS NOT NULL)
    AND (${pillar} <> 'displaced' OR scoped.is_displaced = TRUE)
  `;
}

/**
 * Builds the `raw_occurrences` CTE body for workspace-isolated domain aggregation.
 */
export function buildWorkspaceScopedRawOccurrencesSql({ wid, fId = null, kId = null, pillar = 'all' }) {
  const kipFilter = (wsExpr) => sqlFrag`NOT EXISTS (
    SELECT 1 FROM keyword_ignored_pins kip
    WHERE kip.workspace_id = ${wsExpr} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
  )`;

  if (kId !== null) {
    const scopedSubquery = sqlFrag`
      SELECT
        ksp.pin_id, ksp.keyword_id,
        MIN(${KSP_ACTIVE_RANK_EXPR}) AS active_rank,
        (BOOL_OR(${KSP_DISPLACED_EXPR}) AND MIN(${KSP_ACTIVE_RANK_EXPR}) IS NULL) AS is_displaced,
        TRUE AS is_serp_ranked, FALSE AS is_tracked,
        MIN(ksp.first_seen_at) AS ws_anchor_ts,
        (MIN(ksp.first_seen_at) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM keyword_serp_positions ksp
      WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
        AND ksp.keyword_id = ${kId}
        AND ${kipFilter(sqlFrag`ksp.workspace_id`)}
      GROUP BY ksp.pin_id, ksp.keyword_id
      ORDER BY ksp.pin_id
    `;
    return buildProjectedPinSelectSql(scopedSubquery, {
      wid,
      keywordIdExpr: sqlFrag`scoped.keyword_id`,
      whereTailSql: buildPillarTailSql(pillar, true)
    });
  }

  if (fId !== null) {
    const k1Union = buildCampaignPinMembershipUnionSql(fragSqlAdapter, {
      fid: fId,
      wid,
      surface: 'all',
      includeRelated: true,
      includeTrackedSearch: true
    });
    const scopedSubquery = wrapCombinedScopedUnion(sqlFrag`
      SELECT
        m.pin_id,
        CASE
          WHEN m.surface_name = 'active_serp' THEN LEAST(NULLIF(m.active_rank_position, 0), NULLIF(m.active_guest_rank_position, 0))
          ELSE NULL::int
        END AS active_rank,
        (m.surface_name = 'displaced_vault') AS is_displaced,
        (m.surface_name IN ('active_serp', 'displaced_vault')) AS is_serp_ranked,
        (m.surface_name IN ('tracked', 'newborn', 'related')) AS is_tracked,
        m.anchor_ts AS entry_ts
      FROM (${k1Union}) m
      WHERE (${pillar} NOT IN ('serp', 'displaced') OR m.surface_name IN ('active_serp', 'displaced_vault'))
    `);
    return buildProjectedPinSelectSql(scopedSubquery, {
      wid,
      keywordIdExpr: sqlFrag`NULL::int`,
      whereTailSql: buildPillarTailSql(pillar, false)
    });
  }

  const scopedSubquery = wrapCombinedScopedUnion(sqlFrag`
    SELECT ksp.pin_id, ${KSP_ACTIVE_RANK_EXPR} AS active_rank, ${KSP_DISPLACED_EXPR} AS is_displaced,
      TRUE AS is_serp_ranked, FALSE AS is_tracked, ksp.first_seen_at AS entry_ts
    FROM keyword_serp_positions ksp
    WHERE ksp.workspace_id = ${wid}
      AND ksp.keyword_id IN (
        SELECT keyword_id FROM workspace_keywords WHERE workspace_id = ${wid}
        UNION
        SELECT kfi.keyword_id FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE kf.workspace_id = ${wid}
      )
      AND ${kipFilter(sqlFrag`${wid}`)}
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
    WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
      AND ${creatorNotPersonalStatusSql(fragSqlAdapter, 'cp')}
      AND ${creatorNotRemoved404StatusSql(fragSqlAdapter, 'cp')}
      AND cp.deleted_at IS NULL
      AND ${WCTP_WATCHLIST_GUARD_FRAG}
    UNION ALL
    SELECT ww.entity_key AS pin_id, NULL::int, FALSE, FALSE, TRUE, ww.created_at
    FROM workspace_watchlist ww
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
    WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
      AND COALESCE(ww.is_paused, FALSE) = FALSE
      AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
  `);
  return buildProjectedPinSelectSql(scopedSubquery, {
    wid,
    keywordIdExpr: sqlFrag`NULL::int`,
    whereTailSql: buildPillarTailSql(pillar, false)
  });
}
