/**
 * src/modules/domains/enrichment-due-sql.mjs
 *
 * Extracted scoped external-domain CTE builders & unrolled domain-pin existence predicates
 * (`< 210 LOC`) for `src/modules/domains/enrichment-scope-sql.mjs`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL, liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  normalizeExternalDomain,
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainSql,
  eligibleExternalDomainWhereSql
} from '../../domain/pin-intelligence-domain.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql } from '../workspaces/entity-status-sql.mjs';
import { sqlFrag, fragSqlAdapter } from '../../lib/sql-fragments.mjs';

const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);
const UMP_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ump.clean_domain')]);
const FPD_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('fpd.domain')]);
const WW_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ww.entity_key')]);
const buildFastDomainFrag = (colExpr, canonFrag) => {
  const col = sqlFrag([colExpr]);
  return sqlFrag`CASE WHEN ${col} IS NOT NULL AND ${col} <> '' AND LEFT(${col}, 4) <> 'www.' AND POSITION('.' IN ${col}) > 1 AND ${col} ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' THEN ${col}::text ELSE ${canonFrag} END`;
};
const FAST_UMP_DOMAIN_FRAG = buildFastDomainFrag('ump.clean_domain', UMP_CANON_DOMAIN_FRAG);
const FAST_FPD_DOMAIN_FRAG = buildFastDomainFrag('fpd.domain', FPD_CANON_DOMAIN_FRAG);
const FAST_WW_DOMAIN_FRAG = buildFastDomainFrag('ww.entity_key', WW_CANON_DOMAIN_FRAG);
const ELIGIBLE_DOMAIN_FRAG = sqlFrag([eligibleExternalDomainWhereSql('domain')]);

function buildUnrolledDomainPinExistsSql(sql, wid, { includeDirectChecks = true } = {}) {
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const notPersonalSql = creatorNotPersonalStatusSql(sql, 'cp');
  const notRemovedSql = creatorNotRemoved404StatusSql(sql, 'cp');
  const pinExistsSql = sql`
    EXISTS (
      SELECT 1
      FROM universal_master_pins ump
      WHERE ump.clean_domain = u.domain
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND COALESCE(ump.is_linkless, FALSE) = FALSE
        AND ${livePinSql}
        AND ump.deleted_at IS NULL
        AND (
          EXISTS (SELECT 1 FROM workspace_watchlist ww_p WHERE ww_p.workspace_id = ${wid} AND ww_p.entity_type = 'pin' AND ww_p.entity_key = ump.pin_id)
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.pin_id = ump.pin_id AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ump.pin_id AND wnp.stage <> 'discarded')
          OR EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp
            WHERE ksp.pin_id = ump.pin_id AND ksp.workspace_id = ${wid}
              AND (
                EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
                OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id)
              )
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          )
          OR EXISTS (
            SELECT 1 FROM workspace_creator_tracked_pins wctp
            JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
            WHERE wctp.pin_id = ump.pin_id AND wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
              AND ${notPersonalSql} AND ${notRemovedSql} AND cp.deleted_at IS NULL
              AND (
                EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.workspace_id = ${wid} AND fci.competitor_id = wctp.competitor_id AND fci.is_active = TRUE)
                OR EXISTS (
                  SELECT 1 FROM workspace_watchlist ww_c
                  WHERE ww_c.workspace_id = ${wid} AND ww_c.entity_type = 'creator' AND ww_c.entity_key = cp.username
                )
              )
          )
        )
    )`;
  if (!includeDirectChecks) return pinExistsSql;
  return sql`
    EXISTS (
      SELECT 1 FROM folder_pinned_domains fpd
      WHERE fpd.workspace_id = ${wid} AND fpd.domain = u.domain
    )
    OR EXISTS (
      SELECT 1 FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.entity_key = u.domain
    )
    OR ${pinExistsSql}`;
}

/**
 * Index-driven batched `UNNEST` eligibility CTE (`eligible_domains(domain)`) guarding shared
 * `domain_facts` writes via PK/index probes on `domain_intelligence_rollup`, `folder_pinned_domains`,
 * `workspace_watchlist`, and `idx_ump_clean_domain` (`GT-SP-01` + `S-05`, zero full-workspace pin scan).
 */
export function domainFactsEligibleBatchCteSql(sql, domains = [], { workspaceId = null } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const rawList = Array.isArray(domains) ? domains : [domains];
  const normalizedCandidates = [...new Set(
    rawList
      .map((d) => normalizeExternalDomain(d) || String(d || '').trim().toLowerCase().replace(/^www\./, ''))
      .filter(Boolean)
  )];
  const eligibleCandSql = eligibleExternalDomainSql(sql, 'd');
  if (wid !== null) {
    const unrolledExistsSql = buildUnrolledDomainPinExistsSql(sql, wid, { includeDirectChecks: false });
    return sql`
      WITH candidates AS MATERIALIZED (
        SELECT DISTINCT d AS domain FROM UNNEST(${normalizedCandidates}::text[]) AS t(d) WHERE ${eligibleCandSql}
      ),
      rollup_and_direct AS MATERIALIZED (
        SELECT c.domain
        FROM candidates c
        WHERE EXISTS (
          SELECT 1 FROM domain_intelligence_rollup dir
          WHERE dir.workspace_id = ${wid} AND dir.domain = c.domain
        )
        OR EXISTS (
          SELECT 1 FROM folder_pinned_domains fpd
          WHERE fpd.workspace_id = ${wid} AND fpd.domain = c.domain
        )
        OR EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.entity_key = c.domain
        )
      ),
      unrolled AS MATERIALIZED (
        SELECT c.domain
        FROM candidates c
        WHERE NOT EXISTS (SELECT 1 FROM rollup_and_direct rd WHERE rd.domain = c.domain)
      ),
      eligible_domains AS (
        SELECT domain FROM rollup_and_direct
        UNION
        SELECT u.domain FROM unrolled u WHERE ${unrolledExistsSql}
      )`;
  }
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  return sql`
    WITH candidates AS MATERIALIZED (
      SELECT DISTINCT d AS domain FROM UNNEST(${normalizedCandidates}::text[]) AS t(d) WHERE ${eligibleCandSql}
    ),
    eligible_domains AS (
      SELECT c.domain
      FROM candidates c
      WHERE EXISTS (SELECT 1 FROM domain_facts df WHERE df.domain = c.domain)
        OR EXISTS (SELECT 1 FROM domain_intelligence_rollup dir WHERE dir.domain = c.domain)
        OR EXISTS (SELECT 1 FROM folder_pinned_domains fpd WHERE fpd.domain = c.domain)
        OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'domain' AND ww.entity_key = c.domain)
        OR EXISTS (
          SELECT 1 FROM universal_master_pins ump
          WHERE ump.clean_domain = c.domain AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
            AND COALESCE(ump.is_linkless, FALSE) = FALSE
            AND ${livePinSql} AND ump.deleted_at IS NULL
        )
    )`;
}

/**
 * Single batched `UNNEST` query returning the Set of normalized candidate domains eligible
 * for shared `domain_facts` upserts in `workspaceId` (or globally when `workspaceId` is null).
 */
export async function queryEligibleDomainFactsBatch(sql, domains = [], { workspaceId = null } = {}) {
  if (!sql || typeof sql !== 'function') return new Set();
  const rawList = Array.isArray(domains) ? domains : [domains];
  const normalized = [...new Set(rawList.map((d) => normalizeExternalDomain(d)).filter(Boolean))];
  if (normalized.length === 0) return new Set();
  const cte = domainFactsEligibleBatchCteSql(sql, normalized, { workspaceId });
  const rows = await sql`${cte} SELECT domain FROM eligible_domains;`;
  const out = new Set();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const dom = normalizeExternalDomain(r?.domain);
    if (dom) out.add(dom);
  }
  return out;
}

export function buildFolderExternalDomainsCteSql(fid, wid) {
  const k1Union = buildCampaignPinMembershipUnionSql(fragSqlAdapter, {
    fid,
    wid,
    surface: 'all',
    includeRelated: true,
    includeTrackedSearch: true
  });
  const notPersonalFrag = creatorNotPersonalStatusSql(fragSqlAdapter, 'cp');
  const notRemovedFrag = creatorNotRemoved404StatusSql(fragSqlAdapter, 'cp');
  return sqlFrag`
    WITH folder_pin_universe AS MATERIALIZED (
      SELECT
        m.pin_id,
        CASE
          WHEN m.surface_name = 'active_serp'
            THEN GREATEST(1, 51 - COALESCE(LEAST(NULLIF(m.active_rank_position, 0), NULLIF(m.active_guest_rank_position, 0)), 50))::bigint
          WHEN m.surface_name = 'displaced_vault'
            THEN GREATEST(1, 51 - COALESCE(m.displaced_rank, 50))::bigint
          ELSE 1::bigint
        END AS vis
      FROM (${k1Union}) m
      UNION ALL
      SELECT wctp.pin_id, 1::bigint AS vis
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.source_folder_id = ${fid} AND wctp.is_active = TRUE AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid})
        AND ${notPersonalFrag} AND ${notRemovedFrag} AND cp.deleted_at IS NULL AND ${WCTP_WATCHLIST_GUARD_FRAG}
      UNION ALL
      SELECT ww.entity_key AS pin_id, 1::bigint AS vis
      FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.added_from_folder_id = ${fid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE
        AND (${wid}::int IS NULL OR ww.workspace_id = ${wid}) AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ),
    folder_all_domains AS (
      SELECT (${FAST_UMP_DOMAIN_FRAG}) AS domain, SUM(fpu.vis)::bigint AS visibility_score, SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM folder_pin_universe fpu JOIN universal_master_pins ump ON ump.pin_id = fpu.pin_id
      WHERE ${LIVE_UMP_FRAG} AND ump.deleted_at IS NULL AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' GROUP BY 1
      UNION ALL SELECT (${FAST_FPD_DOMAIN_FRAG}) AS domain, 1::bigint, 0::bigint FROM folder_pinned_domains fpd
        WHERE fpd.folder_id = ${fid} AND (${wid}::int IS NULL OR fpd.workspace_id = ${wid}) AND fpd.domain IS NOT NULL
      UNION ALL SELECT (${FAST_WW_DOMAIN_FRAG}) AS domain, 1::bigint, 0::bigint FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.added_from_folder_id = ${fid} AND ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL AND (${wid}::int IS NULL OR ww.workspace_id = ${wid}) AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ),
    scoped_external_domains AS MATERIALIZED (
      SELECT domain, MAX(visibility_score)::bigint AS visibility_score, MAX(total_saves)::bigint AS total_saves
      FROM folder_all_domains WHERE ${ELIGIBLE_DOMAIN_FRAG} GROUP BY domain
    )`;
}

export function buildRollupExternalDomainsCteSql(wid = null) {
  if (wid !== null) {
    return sqlFrag`
      WITH scoped_external_domains AS MATERIALIZED (
        SELECT
          domain,
          COALESCE(visibility_score, 0)::bigint AS visibility_score,
          COALESCE(total_saves, 0)::bigint AS total_saves
        FROM public.domain_intelligence_rollup
        WHERE workspace_id = ${wid}
          AND ${ELIGIBLE_DOMAIN_FRAG}
      )`;
  }
  return sqlFrag`
    WITH scoped_external_domains AS MATERIALIZED (
      SELECT
        domain,
        COALESCE(SUM(visibility_score), 0)::bigint AS visibility_score,
        COALESCE(SUM(total_saves), 0)::bigint AS total_saves
      FROM public.domain_intelligence_rollup
      WHERE ${ELIGIBLE_DOMAIN_FRAG}
      GROUP BY domain
    )`;
}

export function buildWsExternalDomainsCteSql(wid) {
  const notPersonalFrag = creatorNotPersonalStatusSql(fragSqlAdapter, 'cp');
  const notRemovedFrag = creatorNotRemoved404StatusSql(fragSqlAdapter, 'cp');
  return sqlFrag`
    WITH ws_pin_universe AS MATERIALIZED (
      SELECT ksp.pin_id, GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50))::bigint AS vis
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${wid} AND kfi.is_active = TRUE))
        AND (NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip0 WHERE kip0.workspace_id = ${wid})
          OR NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id))
      UNION ALL SELECT ctp.pin_id, 1::bigint AS vis FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
      UNION ALL SELECT wnp.pin_id, 1::bigint AS vis FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
      UNION ALL SELECT wctp.pin_id, 1::bigint AS vis FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
        WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
          AND ${notPersonalFrag} AND ${notRemovedFrag} AND cp.deleted_at IS NULL AND ${WCTP_WATCHLIST_GUARD_FRAG}
      UNION ALL SELECT ww.entity_key AS pin_id, 1::bigint AS vis FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ),
    ws_pin_domains AS MATERIALIZED (
      SELECT (${FAST_UMP_DOMAIN_FRAG}) AS domain, SUM(wpu.vis)::bigint AS visibility_score, SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM ws_pin_universe wpu JOIN universal_master_pins ump ON ump.pin_id = wpu.pin_id
      WHERE ${LIVE_UMP_FRAG} AND ump.deleted_at IS NULL AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' GROUP BY 1
    ),
    ws_all_domains AS (
      SELECT domain, visibility_score, total_saves FROM ws_pin_domains
      UNION ALL SELECT (${FAST_FPD_DOMAIN_FRAG}) AS domain, 1::bigint, 0::bigint FROM folder_pinned_domains fpd WHERE fpd.workspace_id = ${wid} AND fpd.domain IS NOT NULL
      UNION ALL SELECT (${FAST_WW_DOMAIN_FRAG}) AS domain, 1::bigint, 0::bigint FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ),
    scoped_external_domains AS MATERIALIZED (
      SELECT domain, MAX(visibility_score)::bigint AS visibility_score, MAX(total_saves)::bigint AS total_saves
      FROM ws_all_domains WHERE ${ELIGIBLE_DOMAIN_FRAG} GROUP BY domain
    )`;
}

export function buildGlobalExternalDomainsCteSql() {
  const notPersonalFrag = creatorNotPersonalStatusSql(fragSqlAdapter, 'cp');
  const notRemovedFrag = creatorNotRemoved404StatusSql(fragSqlAdapter, 'cp');
  return sqlFrag`
    WITH global_pin_vis AS (
      SELECT ksp.pin_id,
             MAX(GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50)))::bigint AS pin_visibility
      FROM keyword_serp_positions ksp
      GROUP BY ksp.pin_id
    ),
    global_candidates AS (
      SELECT ${UMP_CANON_DOMAIN_FRAG} AS domain,
             SUM(COALESCE(gpv.pin_visibility, 1))::bigint AS visibility_score,
             SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM universal_master_pins ump
      LEFT JOIN global_pin_vis gpv ON gpv.pin_id = ump.pin_id
      WHERE ${LIVE_UMP_FRAG} AND ump.deleted_at IS NULL AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND (
          EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.pin_id = ump.pin_id AND ctp.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.pin_id = ump.pin_id AND wnp.stage <> 'discarded')
          OR EXISTS (
            SELECT 1 FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
            WHERE wctp.pin_id = ump.pin_id AND wctp.is_active = TRUE
              AND ${notPersonalFrag} AND ${notRemovedFrag} AND cp.deleted_at IS NULL AND ${WCTP_WATCHLIST_GUARD_FRAG}
          )
          OR EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
            WHERE ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id AND ww.is_paused = FALSE
              AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
          )
        )
      GROUP BY 1
      UNION ALL
      SELECT ${FPD_CANON_DOMAIN_FRAG} AS domain, 1::bigint, 0::bigint
      FROM folder_pinned_domains fpd WHERE fpd.domain IS NOT NULL
      UNION ALL
      SELECT ${WW_CANON_DOMAIN_FRAG} AS domain, 1::bigint, 0::bigint
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ),
    scoped_external_domains AS (
      SELECT domain, SUM(visibility_score)::bigint AS visibility_score, SUM(total_saves)::bigint AS total_saves
      FROM global_candidates
      WHERE ${ELIGIBLE_DOMAIN_FRAG}
      GROUP BY domain
    )`;
}
