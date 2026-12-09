/**
 * src/modules/search/autocomplete-queries.mjs
 *
 * Workspace-scoped PostgreSQL query runners for `Cmd+K` Multi-Entity Autocomplete:
 * 1. Keywords (`tracked_keywords` + `workspace_keywords` + real `search_volume`)
 * 2. Creators (`competitor_profiles` excluding synced 0/0 & 1/1 dead accounts)
 * 3. Campaigns / Folders (`keyword_folders`)
 * 4. Domains (`domain_intelligence_rollup` + live SERP / Newborn / full_sweep / Tracked / Pinned parity with `/api/domains`)
 * 5. Pins (fast workspace-scoped server-side search by `pin_id`, `title`, or `clean_domain`)
 */

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';

export async function queryAutocompleteKeywords(sql, { wid, norm, lim }) {
  return await sql`
    WITH matched_kw AS (
      SELECT
        tk.id,
        tk.keyword,
        tk.canonical_keyword,
        tk.category,
        tk.search_volume,
        COALESCE(kfi_act.is_active, wk.is_active, TRUE) AS is_active
      FROM tracked_keywords tk
      LEFT JOIN workspace_keywords wk
        ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
      LEFT JOIN LATERAL (
        SELECT
          BOOL_OR(kfi_a.is_active) AS is_active,
          COUNT(*) > 0 AS in_folder
        FROM keyword_folder_items kfi_a
        JOIN keyword_folders kf ON kf.id = kfi_a.folder_id
        WHERE kfi_a.workspace_id = ${wid}
          AND kf.workspace_id = ${wid}
          AND kfi_a.keyword_id = tk.id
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
      mk.id,
      mk.keyword,
      mk.canonical_keyword,
      mk.category,
      mk.search_volume,
      mk.is_active,
      (
        SELECT COUNT(*)::int
        FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${wid}
          AND ksp.keyword_id = mk.id
          AND ksp.is_displaced = FALSE
          AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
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
    SELECT
      cp.id,
      cp.username,
      cp.display_name,
      cp.avatar_url,
      cp.monthly_reach,
      cp.follower_count,
      cp.total_pins
    FROM competitor_profiles cp
    WHERE (
        LOWER(cp.username) LIKE ${norm.creatorMatchPattern} ESCAPE '\\'
        OR LOWER(COALESCE(cp.display_name, '')) LIKE ${norm.creatorMatchPattern} ESCAPE '\\'
      )
      AND (
        cp.last_synced_at IS NULL
        OR (
          (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
          AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
        )
      )
      AND (
        EXISTS (
          SELECT 1
          FROM folder_competitor_items fci
          JOIN keyword_folders kf ON kf.id = fci.folder_id
          WHERE fci.competitor_id = cp.id AND kf.workspace_id = ${wid}
        )
        OR EXISTS (
          SELECT 1
          FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid}
            AND ww.entity_type = 'creator'
            AND LOWER(ww.entity_key) = LOWER(cp.username)
        )
        OR EXISTS (
          SELECT 1
          FROM workspace_creator_tracked_pins wctp
          WHERE wctp.workspace_id = ${wid}
            AND wctp.competitor_id = cp.id
        )
      )
    ORDER BY
      CASE
        WHEN LOWER(cp.username) = ${norm.creatorLower} THEN 0
        WHEN LOWER(cp.username) LIKE ${norm.creatorPrefixPattern} ESCAPE '\\' THEN 1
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
      kf.id,
      kf.name,
      kf.description,
      kf.color,
      kf.icon,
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
 * pinned/watchlisted domains (strictly excluding repins and Pinterest internal hosts).
 */
export async function queryAutocompleteDomains(sql, { wid, norm, lim }) {
  return await sql`
    WITH rollup_ready AS (
      SELECT EXISTS (
        SELECT 1 FROM domain_intelligence_rollup WHERE workspace_id = ${wid} LIMIT 1
      ) AS ready
    ),
    ws_owned_pins AS (
      SELECT DISTINCT ksp.pin_id, (ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) AS is_active_serp
      FROM keyword_serp_positions ksp
      WHERE NOT (SELECT ready FROM rollup_ready)
        AND ksp.workspace_id = ${wid}
        AND (
          EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id
          )
          OR EXISTS (
            SELECT 1 FROM workspace_keywords wk
            WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.pin_id, FALSE AS is_active_serp
      FROM campaign_tracked_pins ctp
      WHERE NOT (SELECT ready FROM rollup_ready) AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
      UNION ALL
      SELECT wnp.pin_id, FALSE AS is_active_serp
      FROM workspace_newborn_pins wnp
      WHERE NOT (SELECT ready FROM rollup_ready) AND wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
      UNION ALL
      SELECT ww.entity_key AS pin_id, FALSE AS is_active_serp
      FROM workspace_watchlist ww
      WHERE NOT (SELECT ready FROM rollup_ready) AND ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
      UNION ALL
      SELECT wctp.pin_id, FALSE AS is_active_serp
      FROM workspace_creator_tracked_pins wctp
      WHERE NOT (SELECT ready FROM rollup_ready) AND wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
    ),
    dedup_pins AS (
      SELECT pin_id, BOOL_OR(is_active_serp) AS is_active_serp
      FROM ws_owned_pins
      GROUP BY pin_id
    ),
    live_domains AS (
      SELECT
        resolved_domain AS domain,
        COUNT(*)::int AS total_pins,
        COUNT(*) FILTER (WHERE is_active_serp)::int AS active_serp_pins,
        COALESCE(SUM(COALESCE(save_count, 0)), 0)::bigint AS total_saves,
        ROUND(AVG(COALESCE(daily_save_velocity, 0))::numeric, 2) AS avg_velocity
      FROM (
        SELECT
          dp.pin_id,
          dp.is_active_serp,
          ump.save_count,
          ump.daily_save_velocity,
          CASE
            WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(BTRIM(ump.clean_domain))
            WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
            ELSE NULL
          END AS resolved_domain
        FROM dedup_pins dp
        JOIN universal_master_pins ump ON ump.pin_id = dp.pin_id
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE
      ) sub
      WHERE NOT (SELECT ready FROM rollup_ready)
        AND resolved_domain IS NOT NULL
        AND (resolved_domain = 'uploaded by user' OR resolved_domain !~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        AND resolved_domain LIKE ${norm.matchPattern} ESCAPE '\\'
      GROUP BY resolved_domain
    ),
    pinned_domains AS (
      SELECT DISTINCT REGEXP_REPLACE(LOWER(BTRIM(fpd.domain)), '^www\\.', '') AS domain
      FROM folder_pinned_domains fpd
      WHERE fpd.workspace_id = ${wid}
      UNION
      SELECT DISTINCT REGEXP_REPLACE(LOWER(BTRIM(ww.entity_key)), '^www\\.', '') AS domain
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain'
    ),
    rollup_domains AS (
      SELECT
        r.domain,
        r.total_pins,
        r.active_serp_pins,
        r.total_saves,
        r.avg_velocity
      FROM domain_intelligence_rollup r
      WHERE r.workspace_id = ${wid}
        AND r.total_pins > 0
        AND (r.domain = 'uploaded by user' OR r.domain !~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        AND LOWER(r.domain) LIKE ${norm.matchPattern} ESCAPE '\\'
    ),
    all_domain_keys AS (
      SELECT domain FROM rollup_domains
      UNION
      SELECT domain FROM live_domains
      UNION
      SELECT domain FROM pinned_domains
      WHERE domain <> ''
        AND domain !~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
        AND domain LIKE ${norm.matchPattern} ESCAPE '\\'
    )
    SELECT
      k.domain,
      COALESCE(rd.total_pins, ld.total_pins, 0)::int AS total_pins,
      COALESCE(rd.active_serp_pins, ld.active_serp_pins, 0)::int AS active_serp_pins,
      COALESCE(rd.total_saves, ld.total_saves, 0)::bigint AS total_saves,
      COALESCE(rd.avg_velocity, ld.avg_velocity) AS avg_velocity,
      df.ad_network,
      df.age_years
    FROM all_domain_keys k
    LEFT JOIN rollup_domains rd ON rd.domain = k.domain
    LEFT JOIN live_domains ld ON ld.domain = k.domain
    LEFT JOIN domain_facts df ON df.domain = k.domain
    ORDER BY
      CASE WHEN LOWER(k.domain) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 0 ELSE 1 END,
      COALESCE(rd.total_saves, ld.total_saves, 0) DESC NULLS LAST,
      COALESCE(rd.total_pins, ld.total_pins, 0) DESC,
      k.domain ASC
    LIMIT ${lim};
  `;
}

/**
 * Fast workspace-scoped server-side Pin search across `pin_id`, `title`, and `clean_domain`.
 * Probes `idx_ump_search_trgm` (plus numeric `pin_id` prefix branch) first, then checks
 * 6-table workspace visibility via indexed `EXISTS` semi-joins.
 */
export async function queryAutocompletePins(sql, { wid, norm, lim }) {
  const isNumericQuery = /^\d+$/.test(String(norm.raw || ''));
  return await sql`
    WITH candidate_pins AS (
      SELECT
        ump.pin_id,
        ump.title,
        ump.clean_domain,
        ump.is_linkless,
        ump.is_hydrated,
        ump.image_url,
        ump.creator_username,
        ump.save_count,
        ump.daily_save_velocity
      FROM universal_master_pins ump
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND (LOWER(COALESCE(ump.title, '')) || ' ' || LOWER(COALESCE(ump.clean_domain, ''))) LIKE ${norm.matchPattern} ESCAPE '\\'
        AND (
          LOWER(COALESCE(ump.title, '')) LIKE ${norm.matchPattern} ESCAPE '\\'
          OR LOWER(COALESCE(ump.clean_domain, '')) LIKE ${norm.matchPattern} ESCAPE '\\'
        )
      UNION
      SELECT
        ump.pin_id,
        ump.title,
        ump.clean_domain,
        ump.is_linkless,
        ump.is_hydrated,
        ump.image_url,
        ump.creator_username,
        ump.save_count,
        ump.daily_save_velocity
      FROM universal_master_pins ump
      WHERE ${isNumericQuery} = TRUE
        AND (
          ump.pin_id = ${norm.raw}
          OR (COALESCE(ump.is_repin, FALSE) = FALSE AND ump.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\')
        )
    )
    SELECT
      ump.pin_id,
      COALESCE(NULLIF(ump.title, ''), '') AS title,
      ump.clean_domain,
      COALESCE(ump.is_linkless, FALSE) AS is_linkless,
      COALESCE(ump.is_hydrated, FALSE) AS is_hydrated,
      COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
      COALESCE(NULLIF(ump.creator_username, ''), '') AS creator_username,
      COALESCE(ump.save_count, 0) AS save_count,
      COALESCE(ump.daily_save_velocity, 0) AS daily_save_velocity
    FROM candidate_pins ump
    WHERE (
      EXISTS (
        SELECT 1
        FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${wid}
          AND ksp.pin_id = ump.pin_id
          AND (
            EXISTS (
              SELECT 1 FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id
            )
            OR EXISTS (
              SELECT 1 FROM workspace_keywords wk
              WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
      )
      OR EXISTS (
        SELECT 1 FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.pin_id = ump.pin_id
      )
      OR EXISTS (
        SELECT 1 FROM workspace_newborn_pins wnp
        WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND wnp.pin_id = ump.pin_id
      )
      OR EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id
      )
      OR EXISTS (
        SELECT 1 FROM workspace_creator_tracked_pins wctp
        WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND wctp.pin_id = ump.pin_id
      )
      OR EXISTS (
        SELECT 1
        FROM competitor_board_pins cbp
        JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
        JOIN workspace_watchlist ww_fs
          ON ww_fs.workspace_id = ${wid}
         AND ww_fs.entity_type = 'creator'
         AND ww_fs.sweep_mode = 'full_sweep'
         AND ww_fs.is_paused = FALSE
         AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
        WHERE cbp.pin_id = ump.pin_id
      )
      OR (
        ${isNumericQuery} = TRUE AND ump.pin_id = ${norm.raw} AND (
          EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp WHERE kspp.workspace_id = ${wid} AND kspp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ump.pin_id AND cpgs.status = 'crawled')
          OR EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE csp.workspace_id = ${wid} AND csp.pin_id = ump.pin_id)
        )
      )
    )
    ORDER BY
      CASE
        WHEN ump.pin_id = ${norm.raw} THEN 0
        WHEN ump.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 1
        WHEN LOWER(COALESCE(ump.title, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 2
        WHEN LOWER(COALESCE(ump.clean_domain, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 3
        ELSE 4
      END,
      ump.daily_save_velocity DESC NULLS LAST,
      ump.save_count DESC NULLS LAST,
      ump.pin_id ASC
    LIMIT ${lim};
  `;
}
