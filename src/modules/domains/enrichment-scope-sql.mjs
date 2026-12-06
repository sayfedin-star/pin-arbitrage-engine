/**
 * src/modules/domains/enrichment-scope-sql.mjs
 *
 * Workspace-scoped external domain discovery CTE (`buildWorkspaceExternalDomainsCteSql`)
 * shared by WHOIS enrichment (`whois-age-service.mjs`), ads.txt enrichment (`ad-network-service.mjs`),
 * and the Domain Enrichment CLI (`scripts/domain-enrich.mjs`).
 *
 * Keeps 100% of external non-Pinterest websites visible and excludes ONLY Pinterest internal hosts
 * (`pinterest.*`, `pinimg.*`, `pin.it`) and `'uploaded by user'`.
 */

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import { sqlFrag, parseOptionalWorkspaceId } from './rollup-workspace-scope.mjs';

/**
 * Builds a CTE named `scoped_external_domains (domain, visibility_score, total_saves)`
 * strictly isolated to `workspaceId` when provided, or global across all workspaces when `null`.
 */
export function buildWorkspaceExternalDomainsCteSql(workspaceId = null) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  if (wid !== null) {
    return sqlFrag`
      WITH ws_pin_universe AS (
        SELECT ksp.pin_id, GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50))::bigint AS vis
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
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
        UNION ALL
        SELECT ctp.pin_id, 1::bigint AS vis
        FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
        UNION ALL
        SELECT wnp.pin_id, 1::bigint AS vis
        FROM workspace_newborn_pins wnp
        WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
        UNION ALL
        SELECT wctp.pin_id, 1::bigint AS vis
        FROM workspace_creator_tracked_pins wctp
        WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
        UNION ALL
        SELECT ww.entity_key AS pin_id, 1::bigint AS vis
        FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
        UNION ALL
        SELECT cbp.pin_id, 1::bigint AS vis
        FROM workspace_watchlist ww_fs
        JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww_fs.entity_key)
        JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
        WHERE ww_fs.workspace_id = ${wid}
          AND ww_fs.entity_type = 'creator'
          AND ww_fs.sweep_mode = 'full_sweep'
          AND ww_fs.is_paused = FALSE
      ),
      ws_pin_domains AS (
        SELECT
          REGEXP_REPLACE(LOWER(TRIM(ump.clean_domain)), '^www\\.', '') AS domain,
          SUM(wpu.vis)::bigint AS visibility_score,
          SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
        FROM ws_pin_universe wpu
        JOIN universal_master_pins ump ON ump.pin_id = wpu.pin_id
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE
          AND ump.clean_domain IS NOT NULL
          AND ump.clean_domain <> ''
        GROUP BY 1
      ),
      ws_all_domains AS (
        SELECT REGEXP_REPLACE(LOWER(TRIM(dir.domain)), '^www\\.', '') AS domain,
               COALESCE(dir.visibility_score, 0)::bigint AS visibility_score,
               COALESCE(dir.total_saves, 0)::bigint AS total_saves
        FROM domain_intelligence_rollup dir
        WHERE dir.workspace_id = ${wid}
        UNION ALL
        SELECT domain, visibility_score, total_saves FROM ws_pin_domains
        UNION ALL
        SELECT REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain, 1::bigint AS visibility_score, 0::bigint AS total_saves
        FROM folder_pinned_domains fpd
        WHERE fpd.workspace_id = ${wid} AND fpd.domain IS NOT NULL
        UNION ALL
        SELECT REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') AS domain, 1::bigint AS visibility_score, 0::bigint AS total_saves
        FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.entity_key IS NOT NULL
      ),
      scoped_external_domains AS (
        SELECT
          domain,
          MAX(visibility_score)::bigint AS visibility_score,
          MAX(total_saves)::bigint AS total_saves
        FROM ws_all_domains
        WHERE domain IS NOT NULL
          AND domain <> ''
          AND domain <> 'uploaded by user'
          AND domain LIKE '%.%'
          AND domain NOT LIKE '% %'
          AND LENGTH(domain) >= 4
          AND NOT (domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        GROUP BY domain
      )
    `;
  }

  return sqlFrag`
    WITH global_pin_vis AS (
      SELECT
        ksp.pin_id,
        MAX(GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50)))::bigint AS pin_visibility
      FROM keyword_serp_positions ksp
      GROUP BY ksp.pin_id
    ),
    global_candidates AS (
      SELECT
        REGEXP_REPLACE(LOWER(TRIM(ump.clean_domain)), '^www\\.', '') AS domain,
        SUM(COALESCE(gpv.pin_visibility, 1))::bigint AS visibility_score,
        SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM universal_master_pins ump
      LEFT JOIN global_pin_vis gpv ON gpv.pin_id = ump.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> ''
      GROUP BY 1
      UNION ALL
      SELECT
        REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain,
        1::bigint AS visibility_score,
        0::bigint AS total_saves
      FROM folder_pinned_domains fpd
      WHERE fpd.domain IS NOT NULL
      UNION ALL
      SELECT
        REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') AS domain,
        1::bigint AS visibility_score,
        0::bigint AS total_saves
      FROM workspace_watchlist ww
      WHERE ww.entity_type = 'domain' AND ww.entity_key IS NOT NULL
    ),
    scoped_external_domains AS (
      SELECT
        domain,
        SUM(visibility_score)::bigint AS visibility_score,
        SUM(total_saves)::bigint AS total_saves
      FROM global_candidates
      WHERE domain IS NOT NULL
        AND domain <> ''
        AND domain <> 'uploaded by user'
        AND domain LIKE '%.%'
        AND domain NOT LIKE '% %'
        AND LENGTH(domain) >= 4
        AND NOT (domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      GROUP BY domain
    )
  `;
}
