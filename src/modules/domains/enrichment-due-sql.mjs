/**
 * src/modules/domains/enrichment-due-sql.mjs
 *
 * Unified Stage 5 external-domain discovery SSOT (`buildScopedPinBackedExternalDomainsSql`,
 * `checkPinBackedRollupDue`, `buildRollupExternalDomainsCteSql`) and unrolled `domain_facts`
 * eligibility helpers (`<= 340 NL`, 0 SCCs) for `enrichment-scope-sql.mjs` & `domain-enrich-manifest.mjs`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { assertSafeTableAlias, TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL, liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  normalizeExternalDomain,
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainSql,
  eligibleExternalDomainWhereSql
} from '../../domain/pin-intelligence-domain.mjs';
import { buildNewbornNotDismissedPinSql } from '../workspaces/campaign-dismissals-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql } from '../workspaces/entity-status-sql.mjs';
import { sqlFrag, fragSqlAdapter, execComposedSql } from '../../lib/sql-fragments.mjs';

const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);
const WCTP_K2_CREATOR_FRAG = sqlFrag`(${creatorNotPersonalStatusSql(fragSqlAdapter, 'cp')} AND ${creatorNotRemoved404StatusSql(fragSqlAdapter, 'cp')} AND cp.deleted_at IS NULL)`;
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
const ELIGIBLE_ED_DOMAIN_FRAG = sqlFrag([eligibleExternalDomainWhereSql('ed.domain')]);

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

function buildScopedPinUniverseUnionSql({ wid = null, fid = null } = {}) {
  const wsCond = (col) => (wid !== null ? sqlFrag`AND ${sqlFrag([col])} = ${wid}` : sqlFrag``);
  const fidCond = (col) => (fid !== null ? sqlFrag`AND ${sqlFrag([col])} = ${fid}` : sqlFrag``);

  if (fid !== null && wid !== null) {
    const k1Union = buildCampaignPinMembershipUnionSql(fragSqlAdapter, {
      fid, wid, surface: 'all', includeRelated: true, includeTrackedSearch: true
    });
    return sqlFrag`
      SELECT
        ${wid}::int AS workspace_id,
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
      SELECT wctp.workspace_id, wctp.pin_id, 1::bigint AS vis
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.workspace_id = ${wid} AND wctp.source_folder_id = ${fid} AND wctp.is_active = TRUE
        AND ${WCTP_K2_CREATOR_FRAG} AND ${WCTP_WATCHLIST_GUARD_FRAG}
      UNION ALL
      SELECT ww.workspace_id, ww.entity_key AS pin_id, 1::bigint AS vis
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.workspace_id = ${wid} AND ww.added_from_folder_id = ${fid}
        AND ww.entity_type = 'pin' AND ww.is_paused = FALSE
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    `;
  }

  const serpOwnSql = fid !== null
    ? sqlFrag`EXISTS (
        SELECT 1 FROM keyword_folder_items kfi
        WHERE kfi.workspace_id = ksp.workspace_id AND kfi.folder_id = ${fid}
          AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE
      )`
    : sqlFrag`(
        EXISTS (
          SELECT 1 FROM workspace_keywords wk
          WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE
        )
        OR EXISTS (
          SELECT 1 FROM keyword_folder_items kfi
          WHERE kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE
        )
      )`;
  const ctpDismissGuard = fid !== null
    ? sqlFrag` AND NOT EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = ctp.workspace_id AND cdp.folder_id = ctp.folder_id AND cdp.pin_id = ctp.pin_id)`
    : sqlFrag``;
  const wnpDismissGuard = fid !== null
    ? sqlFrag` AND ${buildNewbornNotDismissedPinSql(fragSqlAdapter, { folderId: fid, wnpAlias: 'wnp' })}`
    : sqlFrag``;

  return sqlFrag`
    SELECT
      ksp.workspace_id,
      ksp.pin_id,
      GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50))::bigint AS vis
    FROM keyword_serp_positions ksp
    WHERE ${serpOwnSql} ${wsCond('ksp.workspace_id')}
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
      )
    UNION ALL
    SELECT ctp.workspace_id, ctp.pin_id, 1::bigint AS vis
    FROM campaign_tracked_pins ctp
    WHERE ctp.is_active = TRUE ${wsCond('ctp.workspace_id')} ${fidCond('ctp.folder_id')}${ctpDismissGuard}
    UNION ALL
    SELECT wnp.workspace_id, wnp.pin_id, 1::bigint AS vis
    FROM workspace_newborn_pins wnp
    WHERE wnp.stage <> 'discarded' ${wsCond('wnp.workspace_id')} ${fidCond('wnp.folder_id')}${wnpDismissGuard}
    UNION ALL
    SELECT cpgs.workspace_id, cgn.candidate_pin_id AS pin_id, 1::bigint AS vis
    FROM campaign_pin_graph_seeds cpgs
    JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id
    WHERE (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = cpgs.seed_pin_id AND cs_c.last_crawled_at IS NOT NULL))
      ${wsCond('cpgs.workspace_id')} ${fidCond('cpgs.folder_id')}
      AND NOT EXISTS (
        SELECT 1 FROM campaign_dismissed_pins cdp
        WHERE cdp.workspace_id = cpgs.workspace_id AND cdp.folder_id = cpgs.folder_id AND cdp.pin_id = cgn.candidate_pin_id
      )
    UNION ALL
    SELECT wctp.workspace_id, wctp.pin_id, 1::bigint AS vis
    FROM workspace_creator_tracked_pins wctp
    JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
    WHERE wctp.is_active = TRUE ${wsCond('wctp.workspace_id')} ${fidCond('wctp.source_folder_id')}
      AND ${WCTP_K2_CREATOR_FRAG} AND ${WCTP_WATCHLIST_GUARD_FRAG}
    UNION ALL
    SELECT ww.workspace_id, ww.entity_key AS pin_id, 1::bigint AS vis
    FROM workspace_watchlist ww
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
    WHERE ww.entity_type = 'pin' AND ww.is_paused = FALSE
      ${wsCond('ww.workspace_id')} ${fidCond('ww.added_from_folder_id')}
      AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
  `;
}

/**
 * Unified Stage 5 SQL SSOT discovering all active pin-backed (and optionally direct pinned/watchlisted)
 * external domains across global, workspace, and folder scopes (strictly preserving standalone
 * `workspace_keywords`, `workspace_watchlist` pin & domain, `workspace_creator_tracked_pins`,
 * `folder_pinned_domains`, `campaign_pin_graph_seeds`/`candidate_graph_nodes`, and excluding ONLY
 * `pinterest.*`, `pinimg.*`, `pin.it`).
 */
export function buildScopedPinBackedExternalDomainsSql({
  workspaceId = null,
  folderId = null,
  includeDirectDomains = true,
  includeWorkspaceId = false,
  pinCteName = null
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
  const defaultCteName = includeWorkspaceId
    ? 'surface_pins'
    : (fid !== null ? 'folder_pin_universe' : (wid !== null ? 'ws_pin_universe' : 'global_pin_universe'));
  const cteIdent = sqlFrag([assertSafeTableAlias(pinCteName || defaultCteName)]);
  const pinUnionSql = buildScopedPinUniverseUnionSql({ wid, fid });

  if (includeWorkspaceId) {
    return sqlFrag`
      WITH ${cteIdent} AS MATERIALIZED (
        SELECT DISTINCT sp_raw.workspace_id, sp_raw.pin_id
        FROM (${pinUnionSql}) sp_raw
      ),
      scoped_external_domains AS (
        SELECT sp.workspace_id, (${FAST_UMP_DOMAIN_FRAG}) AS domain, TRUE AS has_pin
        FROM ${cteIdent} sp
        JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
        WHERE ${LIVE_UMP_FRAG} AND ump.deleted_at IS NULL
          AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        GROUP BY 1, 2
      )`;
  }

  const wsCond = (col) => (wid !== null ? sqlFrag`AND ${sqlFrag([col])} = ${wid}` : sqlFrag``);
  const fidCond = (col) => (fid !== null ? sqlFrag`AND ${sqlFrag([col])} = ${fid}` : sqlFrag``);
  const directUnionSql = includeDirectDomains
    ? sqlFrag`
        UNION ALL
        SELECT (${FAST_FPD_DOMAIN_FRAG}) AS domain, 1::bigint AS visibility_score, 0::bigint AS total_saves
        FROM folder_pinned_domains fpd
        WHERE fpd.domain IS NOT NULL ${wsCond('fpd.workspace_id')} ${fidCond('fpd.folder_id')}
        UNION ALL
        SELECT (${FAST_WW_DOMAIN_FRAG}) AS domain, 1::bigint AS visibility_score, 0::bigint AS total_saves
        FROM workspace_watchlist ww
        LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL
          ${wsCond('ww.workspace_id')} ${fidCond('ww.added_from_folder_id')}
          AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE`
    : sqlFrag``;

  return sqlFrag`
    WITH ${cteIdent} AS MATERIALIZED (
      SELECT sp_raw.pin_id, MAX(sp_raw.vis)::bigint AS vis
      FROM (${pinUnionSql}) sp_raw
      GROUP BY sp_raw.pin_id
    ),
    scoped_pin_domains AS MATERIALIZED (
      SELECT
        (${FAST_UMP_DOMAIN_FRAG}) AS domain,
        SUM(pu.vis)::bigint AS visibility_score,
        SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM ${cteIdent} pu
      JOIN universal_master_pins ump ON ump.pin_id = pu.pin_id
      WHERE ${LIVE_UMP_FRAG} AND ump.deleted_at IS NULL
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
      GROUP BY 1
    ),
    scoped_all_domains AS (
      SELECT domain, visibility_score, total_saves FROM scoped_pin_domains${directUnionSql}
    ),
    scoped_external_domains AS MATERIALIZED (
      SELECT domain, MAX(visibility_score)::bigint AS visibility_score, MAX(total_saves)::bigint AS total_saves
      FROM scoped_all_domains
      WHERE ${ELIGIBLE_DOMAIN_FRAG}
      GROUP BY domain
    )`;
}

/**
 * Checks whether any active pin-backed external domain (`has_pin = TRUE`, strictly excluding
 * pin-less `folder_pinned_domains` and `workspace_watchlist(entity_type='domain')`) is missing
 * or older than 60 minutes in `domain_intelligence_rollup`.
 */
export async function checkPinBackedRollupDue(sql, { workspaceId = null, folderId = null } = {}) {
  const ctesFrag = buildScopedPinBackedExternalDomainsSql({
    workspaceId,
    folderId,
    includeDirectDomains: false,
    includeWorkspaceId: true,
    pinCteName: 'surface_pins'
  });
  const tailFrag = sqlFrag`
    SELECT EXISTS (
      SELECT 1 FROM scoped_external_domains ed
      LEFT JOIN domain_intelligence_rollup dir
        ON dir.workspace_id = ed.workspace_id AND dir.domain = ed.domain
      WHERE ed.has_pin = TRUE AND ${ELIGIBLE_ED_DOMAIN_FRAG}
        AND (dir.domain IS NULL OR dir.refreshed_at < NOW() - INTERVAL '60 minutes')
    ) AS needs_rollup;
  `;
  const [row] = await execComposedSql(sql, ['', ' ', ''], ctesFrag, tailFrag);
  return Boolean(row?.needs_rollup);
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
