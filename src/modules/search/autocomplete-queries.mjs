/**
 * src/modules/search/autocomplete-queries.mjs
 *
 * Workspace-scoped PostgreSQL query runners for `Cmd+K` Multi-Entity Autocomplete:
 * 1. Keywords (`tracked_keywords` + `workspace_keywords` + real `search_volume`)
 * 2. Creators (`competitor_profiles` excluding synced 0/0 & 1/1 dead accounts)
 * 3. Campaigns / Folders (`keyword_folders`)
 * 4. Domains (`domain_intelligence_rollup` + live SERP / Newborn / full_sweep / Tracked / Pinned parity with `/api/domains`)
 * 5. Pins (fast workspace-scoped server-side search by `pin_id`, `title`, or `clean_domain`,
 *    hydrating wide columns & workspace-anchored velocity strictly AFTER `LIMIT <= 10`)
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../../domain/pin-intelligence-domain.mjs';
import { sqlLikeMatchesLinkless } from '../domains/rollup-workspace-scope.mjs';
import { creatorIsPersonalSql, creatorNotRemoved404StatusSql } from '../workspaces/entity-status-sql.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

export const MIN_NUMERIC_PREFIX_DIGITS = 6;
export const AUTOCOMPLETE_CANDIDATE_PIN_LIMIT = 500;

function computeDigitPrefixUpperBound(digits) {
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const code = digits.charCodeAt(i);
    if (code >= 48 && code < 57) return digits.slice(0, i) + String.fromCharCode(code + 1);
  }
  return null;
}

export async function queryAutocompleteKeywords(sql, { wid, norm, lim }) {
  return await sql`
    WITH matched_kw AS (
      SELECT
        tk.id, tk.keyword, tk.canonical_keyword, tk.category, tk.search_volume,
        COALESCE(kfi_act.is_active, wk.is_active, TRUE) AS is_active
      FROM tracked_keywords tk
      LEFT JOIN workspace_keywords wk
        ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
      LEFT JOIN LATERAL (
        SELECT BOOL_OR(kfi_a.is_active) AS is_active, COUNT(*) > 0 AS in_folder
        FROM keyword_folder_items kfi_a
        WHERE kfi_a.workspace_id = ${wid} AND kfi_a.keyword_id = tk.id
      ) kfi_act ON TRUE
      WHERE LOWER(tk.keyword::text) LIKE ${norm.matchPattern} ESCAPE '\\'
        AND (wk.keyword_id IS NOT NULL OR kfi_act.in_folder = TRUE)
      ORDER BY
        CASE WHEN LOWER(tk.keyword::text) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 0 ELSE 1 END,
        COALESCE(kfi_act.is_active, wk.is_active, TRUE) DESC,
        tk.keyword ASC
      LIMIT ${lim}
    )
    SELECT
      mk.id, mk.keyword, mk.canonical_keyword, mk.category, mk.search_volume, mk.is_active,
      (
        SELECT COUNT(*)::int
        FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = mk.id
          AND ksp.is_displaced = FALSE
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
      ) AS active_pin_count
    FROM matched_kw mk
    ORDER BY
      CASE WHEN LOWER(mk.keyword::text) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 0 ELSE 1 END,
      mk.is_active DESC,
      mk.keyword ASC;
  `;
}

export async function queryAutocompleteCreators(sql, { wid, norm, lim }) {
  return await sql`
    SELECT cp.id, cp.username, cp.display_name, cp.avatar_url, cp.monthly_reach, cp.follower_count, cp.total_pins
    FROM competitor_profiles cp
    WHERE (
        cp.username::text LIKE ${norm.creatorMatchPattern} ESCAPE '\\'
        OR (cp.display_name IS NOT NULL AND cp.display_name <> '' AND LOWER(cp.display_name) LIKE ${norm.creatorMatchPattern} ESCAPE '\\')
      )
      AND ${creatorNotRemoved404StatusSql(sql, 'cp')}
      AND NOT (${creatorIsPersonalSql(sql, { cpAlias: 'cp', handleExpr: 'cp.username' })})
      AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
    ORDER BY
      CASE
        WHEN cp.username = ${norm.creatorLower} THEN 0
        WHEN cp.username LIKE ${norm.creatorPrefixPattern} ESCAPE '\\' THEN 1
        WHEN LOWER(COALESCE(cp.display_name, '')) LIKE ${norm.creatorPrefixPattern} ESCAPE '\\' THEN 2
        ELSE 3
      END,
      cp.monthly_reach DESC NULLS LAST,
      cp.follower_count DESC NULLS LAST,
      cp.username ASC
    LIMIT ${lim};
  `;
}

export async function queryAutocompleteFolders(sql, { wid, projectId, norm, lim }) {
  return await sql`
    SELECT
      kf.id, kf.name, kf.description, kf.color, kf.icon,
      (
        SELECT COUNT(*)::int
        FROM keyword_folder_items kfi
        WHERE kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id
      ) AS keyword_count
    FROM keyword_folders kf
    WHERE kf.project_id = ${projectId}
      AND kf.workspace_id = ${wid}
      AND LOWER(kf.name) LIKE ${norm.matchPattern} ESCAPE '\\'
    ORDER BY
      CASE WHEN LOWER(kf.name) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 0 ELSE 1 END,
      kf.updated_at DESC NULLS LAST,
      kf.name ASC
    LIMIT ${lim};
  `;
}

/**
 * Matches `/api/domains` workspace coverage:
 * `domain_intelligence_rollup` UNION live workspace SERP + active `campaign_tracked_pins` +
 * non-discarded `workspace_newborn_pins` + active `full_sweep` Creator catalog pins +
 * pinned/watchlisted domains (liberating repins while excluding Pinterest internal hosts).
 */
export async function queryAutocompleteDomains(sql, { wid, norm, lim }) {
  const includeLinkless = sqlLikeMatchesLinkless(norm.matchPattern);
  const prefixMatchesLinkless = sqlLikeMatchesLinkless(norm.prefixPattern);
  const domAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'live_domain_pins',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_dom_anchors',
    includeWatchlistFullSweepCreators: false,
    pinIdsAlreadyDistinct: true
  });
  const domVelLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ldp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel',
    knownLive: true,
    mode: 'saves_only'
  });
  return await sql`
    WITH rollup_ready AS (
      SELECT (
        EXISTS (SELECT 1 FROM domain_intelligence_rollup WHERE workspace_id = ${wid} LIMIT 1)
        OR EXISTS (SELECT 1 FROM workspace_linkless_rollup WHERE workspace_id = ${wid} LIMIT 1)
      ) AS ready
    ),
    ws_owned_pins AS (
      SELECT ksp.pin_id, (ksp.is_displaced = FALSE) AS is_active_serp, ksp.first_seen_at AS entry_ts
      FROM keyword_serp_positions ksp
      WHERE NOT (SELECT ready FROM rollup_ready) AND ksp.workspace_id = ${wid}
        AND (
          EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id)
          OR EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
        )
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      UNION ALL
      SELECT ctp.pin_id, FALSE AS is_active_serp, ctp.added_at AS entry_ts
      FROM campaign_tracked_pins ctp
      WHERE NOT (SELECT ready FROM rollup_ready) AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
      UNION ALL
      SELECT wnp.pin_id, FALSE AS is_active_serp, wnp.first_seen_at AS entry_ts
      FROM workspace_newborn_pins wnp
      WHERE NOT (SELECT ready FROM rollup_ready) AND wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
      UNION ALL
      SELECT ww.entity_key AS pin_id, FALSE AS is_active_serp, ww.created_at AS entry_ts
      FROM workspace_watchlist ww
      WHERE NOT (SELECT ready FROM rollup_ready) AND ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
      UNION ALL
      SELECT wctp.pin_id, FALSE AS is_active_serp, wctp.enrolled_at AS entry_ts
      FROM workspace_creator_tracked_pins wctp
      WHERE NOT (SELECT ready FROM rollup_ready) AND wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
    ),
    dedup_pins AS (
      SELECT pin_id, BOOL_OR(is_active_serp) AS is_active_serp, (MIN(entry_ts) AT TIME ZONE 'UTC')::date AS fallback_anchor_date
      FROM ws_owned_pins
      GROUP BY pin_id
    ),
    live_domain_pins AS MATERIALIZED (
      SELECT
        dp.pin_id, dp.is_active_serp, dp.fallback_anchor_date,
        ump.clean_domain AS resolved_domain,
        (ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE) AS is_linkless
      FROM dedup_pins dp
      JOIN universal_master_pins ump ON ump.pin_id = dp.pin_id
      WHERE NOT (SELECT ready FROM rollup_ready)
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
        AND (
          (ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain !~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX} AND ump.clean_domain LIKE ${norm.matchPattern} ESCAPE '\\')
          OR (${includeLinkless}::boolean AND ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE)
        )
    ),
    ${domAnchorsCteSql},
    live_domains AS (
      SELECT
        ldp.resolved_domain AS domain,
        ldp.is_linkless,
        COUNT(*)::int AS total_pins,
        COUNT(*) FILTER (WHERE ldp.is_active_serp)::int AS active_serp_pins,
        COALESCE(SUM(COALESCE(ump.save_count, 0)), 0)::bigint AS total_saves,
        CASE
          WHEN COUNT(*) FILTER (WHERE ws_vel.daily_save_velocity IS NOT NULL) = 0 THEN NULL::numeric
          ELSE ROUND(COALESCE(AVG(GREATEST(ws_vel.daily_save_velocity, 0)) FILTER (WHERE ws_vel.daily_save_velocity IS NOT NULL), 0)::numeric, 2)::double precision
        END AS avg_velocity
      FROM live_domain_pins ldp
      JOIN universal_master_pins ump ON ump.pin_id = ldp.pin_id
      LEFT JOIN ws_dom_anchors pa ON pa.pin_id = ldp.pin_id
      CROSS JOIN LATERAL (SELECT COALESCE(pa.anchor_date, ldp.fallback_anchor_date) AS anchor_date) resolved_anchor
      ${domVelLateralSql}
      GROUP BY ldp.resolved_domain, ldp.is_linkless
    ),
    pinned_domains AS (
      SELECT DISTINCT fpd.domain AS domain
      FROM folder_pinned_domains fpd
      WHERE fpd.workspace_id = ${wid}
        AND fpd.domain IS NOT NULL AND fpd.domain <> ''
        AND fpd.domain !~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
        AND fpd.domain LIKE ${norm.matchPattern} ESCAPE '\\'
      UNION
      SELECT DISTINCT ww.entity_key AS domain
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain'
        AND ww.entity_key IS NOT NULL AND ww.entity_key <> ''
        AND ww.entity_key !~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
        AND ww.entity_key LIKE ${norm.matchPattern} ESCAPE '\\'
    ),
    rollup_domains AS (
      SELECT
        r.domain, FALSE AS is_linkless, r.total_pins, r.active_serp_pins, r.total_saves,
        CASE WHEN r.avg_velocity < 0 THEN NULL::numeric ELSE r.avg_velocity END AS avg_velocity
      FROM domain_intelligence_rollup r
      WHERE r.workspace_id = ${wid}
        AND r.total_pins > 0
        AND r.domain !~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
        AND r.domain LIKE ${norm.matchPattern} ESCAPE '\\'
      UNION ALL
      SELECT
        NULL::text AS domain, TRUE AS is_linkless, wlr.total_pins, wlr.active_serp_pins, wlr.total_saves,
        CASE WHEN wlr.avg_velocity < 0 THEN NULL::numeric ELSE wlr.avg_velocity::numeric END AS avg_velocity
      FROM workspace_linkless_rollup wlr
      WHERE ${includeLinkless}::boolean
        AND wlr.workspace_id = ${wid}
        AND wlr.total_pins > 0
    ),
    all_domain_keys AS (
      SELECT domain, is_linkless FROM rollup_domains
      UNION
      SELECT domain, is_linkless FROM live_domains
      UNION
      SELECT domain, FALSE AS is_linkless FROM pinned_domains
    )
    SELECT
      k.domain,
      k.is_linkless,
      COALESCE(rd.total_pins, ld.total_pins, 0)::int AS total_pins,
      COALESCE(rd.active_serp_pins, ld.active_serp_pins, 0)::int AS active_serp_pins,
      COALESCE(rd.total_saves, ld.total_saves, 0)::bigint AS total_saves,
      COALESCE(rd.avg_velocity, ld.avg_velocity) AS avg_velocity,
      df.ad_network,
      df.age_years
    FROM all_domain_keys k
    LEFT JOIN rollup_domains rd ON rd.is_linkless = k.is_linkless AND (k.is_linkless OR rd.domain = k.domain)
    LEFT JOIN live_domains ld ON ld.is_linkless = k.is_linkless AND (k.is_linkless OR ld.domain = k.domain)
    LEFT JOIN domain_facts df ON k.is_linkless = FALSE AND df.domain = k.domain
    ORDER BY
      CASE WHEN k.domain LIKE ${norm.prefixPattern} ESCAPE '\\' OR (k.is_linkless AND ${prefixMatchesLinkless}::boolean) THEN 0 ELSE 1 END,
      COALESCE(rd.total_saves, ld.total_saves, 0) DESC NULLS LAST,
      COALESCE(rd.total_pins, ld.total_pins, 0) DESC,
      k.domain ASC NULLS LAST
    LIMIT ${lim};
  `;
}

export async function queryAutocompletePins(sql, { wid, norm, lim, candidateLimit = AUTOCOMPLETE_CANDIDATE_PIN_LIMIT }) {
  const rawStr = String(norm.raw || '');
  const isNumericQuery = /^\d+$/.test(rawStr);
  const allowNumericPrefix = isNumericQuery && rawStr.length >= MIN_NUMERIC_PREFIX_DIGITS;
  const numericUpper = allowNumericPrefix ? computeDigitPrefixUpperBound(rawStr) : null;
  const cap = Math.max(lim, Math.min(Number(candidateLimit) || AUTOCOMPLETE_CANDIDATE_PIN_LIMIT, AUTOCOMPLETE_CANDIDATE_PIN_LIMIT));
  const textLim = Math.min(cap, lim);
  const numericPinBoundsSql = allowNumericPrefix
    ? (numericUpper !== null ? sql`ump.pin_id >= ${rawStr} AND ump.pin_id < ${numericUpper}` : sql`ump.pin_id >= ${rawStr}`)
    : sql`FALSE`;
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid, pinIdsCteName: 'paged_pins', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors',
    pinIdsAlreadyDistinct: true, smallTargetSet: true
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'pp.pin_id', umpAlias: 'ump_v', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel'
  });
  const buildWsCorePinVisibilitySql = () => sql`
    EXISTS (
      SELECT 1 FROM keyword_serp_positions ksp
      WHERE ksp.pin_id = ump.pin_id AND ksp.workspace_id = ${wid} AND ksp.keyword_id IN (SELECT keyword_id FROM active_kw)
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    )
    OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ump.pin_id AND wnp.stage <> 'discarded')
    OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.pin_id = ump.pin_id AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE)
    OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id)
    OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.pin_id = ump.pin_id AND wctp.workspace_id = ${wid} AND wctp.is_active = TRUE)
    OR EXISTS (
      SELECT 1 FROM competitor_board_pins cbp
      JOIN competitor_profiles cpr ON cpr.id = cbp.competitor_id
      JOIN workspace_watchlist ww_fs
        ON ww_fs.workspace_id = ${wid} AND ww_fs.entity_type = 'creator'
       AND ww_fs.sweep_mode = 'full_sweep' AND ww_fs.is_paused = FALSE AND ww_fs.entity_key = cpr.username
      WHERE cbp.pin_id = ump.pin_id
    )
  `;
  const buildWsExactPinVisibilitySql = () => sql`
    EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE ${allowNumericPrefix} = TRUE AND cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ${rawStr} AND cpgs.seed_pin_id = ump.pin_id AND cpgs.status = 'crawled')
    OR EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE ${allowNumericPrefix} = TRUE AND csp.workspace_id = ${wid} AND csp.pin_id = ${rawStr} AND csp.pin_id = ump.pin_id)
  `;
  const buildPinRankOrderSql = () => sql`
    CASE
      WHEN cp.pin_id = ${rawStr} THEN 0
      WHEN cp.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 1
      WHEN LOWER(COALESCE(cp.title, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 2
      WHEN cp.clean_domain LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 3
      ELSE 4
    END,
    cp.save_count DESC NULLS LAST,
    cp.pin_id ASC
  `;

  return await sql`
    WITH active_kw AS MATERIALIZED (
      SELECT kfi.keyword_id FROM keyword_folder_items kfi
      WHERE kfi.workspace_id = ${wid}
      UNION
      SELECT wk.keyword_id FROM workspace_keywords wk
      WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE
    ),
    candidate_pins AS MATERIALIZED (
      (
        SELECT ump.pin_id, ump.title, ump.clean_domain, ump.save_count
        FROM universal_master_pins ump
        WHERE (LOWER(COALESCE(ump.title, '')) || ' ' || LOWER(COALESCE(ump.clean_domain, ''))) LIKE ${norm.matchPattern} ESCAPE '\\'
          AND (LOWER(COALESCE(ump.title, '')) LIKE ${norm.matchPattern} ESCAPE '\\' OR ump.clean_domain LIKE ${norm.matchPattern} ESCAPE '\\')
          AND (${buildWsCorePinVisibilitySql()})
        ORDER BY
          CASE
            WHEN ump.pin_id = ${rawStr} THEN 0
            WHEN ump.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 1
            WHEN LOWER(COALESCE(ump.title, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 2
            WHEN ump.clean_domain LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 3
            ELSE 4
          END,
          ump.save_count DESC NULLS LAST,
          ump.pin_id ASC
        LIMIT ${textLim}
      )
      UNION
      (
        SELECT ump.pin_id, ump.title, ump.clean_domain, ump.save_count
        FROM universal_master_pins ump
        WHERE ${isNumericQuery} = TRUE AND ump.pin_id = ${rawStr}
          AND (${buildWsCorePinVisibilitySql()} OR ${buildWsExactPinVisibilitySql()})
        LIMIT 1
      )
      UNION
      (
        SELECT ump.pin_id, ump.title, ump.clean_domain, ump.save_count
        FROM universal_master_pins ump
        WHERE ${allowNumericPrefix} = TRUE AND (${numericPinBoundsSql})
          AND (${buildWsCorePinVisibilitySql()})
        ORDER BY ump.pin_id ASC
        LIMIT ${cap}
      )
    ),
    paged_pins AS MATERIALIZED (
      SELECT cp.pin_id, ROW_NUMBER() OVER (ORDER BY ${buildPinRankOrderSql()})::int AS _ord
      FROM candidate_pins cp
      ORDER BY ${buildPinRankOrderSql()}
      LIMIT ${lim}
    ),
    ${anchorsCteSql}
    SELECT
      pp.pin_id,
      COALESCE(NULLIF(ump_v.title, ''), '') AS title,
      ump_v.clean_domain,
      COALESCE(ump_v.is_linkless, FALSE) AS is_linkless,
      COALESCE(ump_v.is_hydrated, FALSE) AS is_hydrated,
      COALESCE(NULLIF(ump_v.image_url, ''), '') AS image_url,
      COALESCE(NULLIF(ump_v.creator_username, ''), '') AS creator_username,
      ump_v.save_count AS save_count,
      ws_vel.daily_save_velocity AS daily_save_velocity,
      ws_vel.is_tombstoned AS is_deleted,
      CASE WHEN ws_vel.is_tombstoned AND jsonb_typeof(ump_v.metadata) = 'object' THEN ump_v.metadata->>'deleted_status' ELSE NULL END AS deleted_status
    FROM paged_pins pp
    JOIN universal_master_pins ump_v ON ump_v.pin_id = pp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = pp.pin_id
    ${velLateralSql}
    ORDER BY pp._ord ASC;
  `;
}
