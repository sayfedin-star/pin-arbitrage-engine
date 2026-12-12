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

import { jsonbParam } from '../../db/client.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import {
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainWhereSql
} from './domain-constants.mjs';
import { buildNotDismissedInFolderSql } from '../newborn/provenance-sql-helpers.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

const SQL_FRAG_SYMBOL = Symbol('pae.sqlFrag');
const SQL_JSONB_WRAPPER_SYMBOL = Symbol('pae.sqlJsonbParam');
const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const UMP_CANON_DOM_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ump.clean_domain')]);
const ELIGIBLE_DOM_NORM_FRAG = sqlFrag([eligibleExternalDomainWhereSql('dom_norm.domain')]);
const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);

/**
 * Pure parameterized SQL fragment container tagged with `SQL_FRAG_SYMBOL` that flattens cleanly into
 * a single `TemplateStringsArray` + bound `values` call on both `postgres.js` and unit-test SQL mocks.
 */
export function sqlFrag(strings, ...values) {
  return Object.freeze({
    [SQL_FRAG_SYMBOL]: true,
    strings: Object.freeze(Array.from(strings)),
    values: Object.freeze(values)
  });
}

export function execComposedSql(sql, strings, ...values) {
  const outStrings = [''];
  const outValues = [];
  const appendPart = (strs, vals) => {
    outStrings[outStrings.length - 1] += strs[0];
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v && typeof v === 'object' && v[SQL_FRAG_SYMBOL] === true) {
        appendPart(v.strings, v.values);
        outStrings[outStrings.length - 1] += strs[i + 1];
      } else if (v && typeof v === 'object' && v[SQL_JSONB_WRAPPER_SYMBOL] === true) {
        outValues.push(jsonbParam(sql, v.value));
        outStrings.push(strs[i + 1]);
      } else {
        outValues.push(v);
        outStrings.push(strs[i + 1]);
      }
    }
  };
  appendPart(strings, values);
  const tpl = Object.freeze(Object.assign(outStrings, { raw: [...outStrings] }));
  return sql(tpl, ...outValues);
}

const fragSqlAdapter = Object.assign(
  (strings, ...values) => sqlFrag(strings, ...values),
  {
    unsafe: (text) => sqlFrag([String(text)]),
    json: (value) => Object.freeze({ [SQL_JSONB_WRAPPER_SYMBOL]: true, value })
  }
);

/**
 * Emits a `sqlFrag`-tagged folder-dismissed newborn exclusion predicate wrapping
 * `buildNotDismissedInFolderSql` with live `jsonbParam(sql, ...)` binding on execution.
 */
export function buildNotDismissedInFolderFrag(fid, wnpAlias = 'wnp') {
  return buildNotDismissedInFolderSql(fragSqlAdapter, fid, wnpAlias);
}

/**
 * Normalizes domain type filter (`'all' | 'external' | 'linkless'`).
 */
export function normalizeDomainType(rawValue) {
  const clean = String(rawValue || 'all').trim().toLowerCase();
  if (clean === 'external' || clean === 'linkless') return clean;
  return 'all';
}

/**
 * Builds a workspace-anchored rolling delta/gain SQL expression (`gains_5d..15d`):
 * - Emits `NULL::bigint` on Day 1 or when elapsed days `< minDays` (never fabricating `0::bigint`)
 * - Suppresses `>= 10,000,001` (`10M+`) ceiling spikes on BOTH latest & baseline endpoints (`0::bigint`)
 * - When `isSharedEarlier` holds (including fail-closed `ump.first_discovered_at IS NULL`), recomputes
 *   post-anchor window gains strictly from `pins_daily_metrics` (`recorded_date >= anchor_date`)
 *   with `>= 10,000,001` ceiling & hydration-jump suppression.
 */
export function buildWorkspaceDeltaMetricExprSql(anchorExpr, rawColFrag, minDays = 1) {
  const safeMinDays = Math.max(1, Math.round(Number(minDays) || 1));
  return sqlFrag`
    CASE
      WHEN ${anchorExpr} IS NOT NULL
        AND ((NOW() AT TIME ZONE 'UTC')::date - ((${anchorExpr}) AT TIME ZONE 'UTC')::date) < ${safeMinDays}::int THEN NULL::bigint
      WHEN COALESCE(ump.save_count, 0) >= 10000001
        OR (ump.save_count IS NOT NULL AND ${rawColFrag} IS NOT NULL AND (ump.save_count - COALESCE(${rawColFrag}, 0)) >= 10000001)
        THEN 0::bigint
      WHEN ${anchorExpr} IS NOT NULL
        AND (
          ump.first_discovered_at IS NULL
          OR ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (ump.first_discovered_at AT TIME ZONE 'UTC')::date
        ) THEN (
          SELECT CASE
            WHEN lat.cur_date IS NULL OR base.base_date IS NULL THEN NULL::bigint
            WHEN lat.cur_saves >= 10000001 OR base.base_saves >= 10000001 THEN 0::bigint
            WHEN (base.base_saves = 0 AND COALESCE(base.base_is_hydrated, FALSE) = FALSE)
              OR (base.base_saves = 0 AND lat.cur_saves >= 100)
              THEN 0::bigint
            ELSE GREATEST(0::bigint, (lat.cur_saves - base.base_saves)::bigint)
          END
          FROM (
            SELECT pdm_c.recorded_date AS cur_date, pdm_c.save_count AS cur_saves
            FROM pins_daily_metrics pdm_c
            WHERE pdm_c.pin_id = ump.pin_id
              AND pdm_c.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
              AND pdm_c.save_count IS NOT NULL
            ORDER BY pdm_c.recorded_date DESC
            LIMIT 1
          ) lat
          LEFT JOIN LATERAL (
            SELECT pdm_b.recorded_date AS base_date, pdm_b.save_count AS base_saves, pdm_b.is_hydrated AS base_is_hydrated
            FROM pins_daily_metrics pdm_b
            WHERE pdm_b.pin_id = ump.pin_id
              AND pdm_b.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
              AND pdm_b.recorded_date <= (lat.cur_date - ${safeMinDays}::int)
              AND pdm_b.save_count IS NOT NULL
            ORDER BY pdm_b.recorded_date DESC
            LIMIT 1
          ) base ON TRUE
        )
      ELSE ${rawColFrag}::bigint
    END
  `;
}

/**
 * Emits a `sqlFrag`-tagged 6-surface workspace velocity admission anchors CTE
 * (strictly excluding campaign `full_sweep` creator boards from unscoped Domains).
 */
export function buildDomainWorkspaceVelocityAnchorsFrag({
  wid,
  pinIdsCteName = 'scoped_pins',
  pinIdColumn = 'pin_id',
  anchorCteName = 'ws_dom_anchors'
} = {}) {
  return buildWorkspacePinAdmissionAnchorsCteSql(fragSqlAdapter, {
    wid,
    pinIdsCteName,
    pinIdColumn,
    anchorCteName,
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
  lateralAlias = 'ws_vel'
} = {}) {
  const rawFrag = buildWorkspaceDailyVelocityLateralSql(null, {
    pinIdExpr,
    umpAlias,
    anchorDateCol,
    lateralAlias
  });
  return sqlFrag([rawFrag.strings[0]]);
}

function buildProjectedPinSelectSql(scopedSubquery, { wid = null, keywordIdExpr, whereTailSql }) {
  const useAnchoredSsot = wid !== null && Number.isInteger(Number(wid)) && Number(wid) > 0;
  const velocityLateral = buildDomainWorkspaceVelocityLateralFrag({
    pinIdExpr: 'ump.pin_id',
    umpAlias: 'ump',
    anchorDateCol: useAnchoredSsot ? 'resolved_anchor.anchor_date' : 'scoped.anchor_date',
    lateralAlias: 'ws_vel'
  });
  const selectColumnsFrag = sqlFrag`
    SELECT
      CASE
        WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ${ELIGIBLE_DOM_NORM_FRAG} THEN dom_norm.domain
        WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
        ELSE NULL
      END AS clean_domain,
      scoped.pin_id,
      ${keywordIdExpr} AS keyword_id,
      scoped.active_rank,
      scoped.is_displaced,
      ump.save_count::bigint AS saves,
      ump.repin_count::bigint AS repins,
      COALESCE(ump.is_hydrated, FALSE) AS is_hydrated,
      CASE WHEN ws_vel.daily_save_velocity IS NOT NULL THEN ws_vel.daily_save_velocity::numeric ELSE NULL::numeric END AS velocity,
      LOWER(TRIM(REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username,
      COALESCE(NULLIF(REGEXP_REPLACE(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(ump.destination_url, '')), '^(https?://)?(www\\.)?[^/]+', ''), '[?#].*$', '')), '/+$', ''), ''), '/') AS url_slug,
      scoped.is_serp_ranked,
      scoped.is_tracked,
      COALESCE(NULLIF(TRIM(ump.image_signature), ''), scoped.pin_id) AS creative_signature`;

  if (useAnchoredSsot) {
    const anchorsCte = buildDomainWorkspaceVelocityAnchorsFrag({
      wid: Number(wid),
      pinIdsCteName: 'scoped_pins',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_dom_anchors'
    });
    return sqlFrag`
      WITH scoped_pins AS MATERIALIZED (
        ${scopedSubquery}
      ),
      ${anchorsCte}
      ${selectColumnsFrag}
      FROM scoped_pins scoped
      JOIN universal_master_pins ump ON ump.pin_id = scoped.pin_id
      CROSS JOIN LATERAL (SELECT ${UMP_CANON_DOM_FRAG} AS domain) dom_norm
      LEFT JOIN ws_dom_anchors pa ON pa.pin_id = scoped.pin_id
      CROSS JOIN LATERAL (
        SELECT COALESCE(pa.anchor_date, scoped.anchor_date, (scoped.ws_anchor_ts AT TIME ZONE 'UTC')::date) AS anchor_date
      ) resolved_anchor
      ${velocityLateral}
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND ${LIVE_UMP_FRAG}
        ${whereTailSql}
    `;
  }
  return sqlFrag`
    ${selectColumnsFrag}
    FROM (
      ${scopedSubquery}
    ) scoped
    JOIN universal_master_pins ump ON ump.pin_id = scoped.pin_id
    CROSS JOIN LATERAL (SELECT ${UMP_CANON_DOM_FRAG} AS domain) dom_norm
    ${velocityLateral}
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
      AND ${LIVE_UMP_FRAG}
      ${whereTailSql}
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
          WHEN ksp.is_displaced = FALSE THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
          ELSE NULL
        END) AS active_rank,
        (
          BOOL_OR(COALESCE(ksp.is_displaced, FALSE))
          AND MIN(CASE
            WHEN ksp.is_displaced = FALSE THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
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
            WHEN ksp.is_displaced = FALSE THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
            ELSE NULL
          END AS active_rank,
          COALESCE(ksp.is_displaced, FALSE) AS is_displaced,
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
          AND wnp.stage <> 'discarded'
          AND ${notDismissedFrag}
          AND ${pillar} NOT IN ('serp', 'displaced')
      ) combined
      GROUP BY combined.pin_id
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
          WHEN ksp.is_displaced = FALSE THEN LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0))
          ELSE NULL
        END AS active_rank,
        COALESCE(ksp.is_displaced, FALSE) AS is_displaced,
        TRUE AS is_serp_ranked,
        FALSE AS is_tracked,
        ksp.first_seen_at AS entry_ts
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND (
          EXISTS (
            SELECT 1 FROM workspace_keywords wk
            WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id
          )
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${wid}
          )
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
      WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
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
