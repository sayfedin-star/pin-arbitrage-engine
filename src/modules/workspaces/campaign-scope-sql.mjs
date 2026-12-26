/**
 * src/modules/workspaces/campaign-scope-sql.mjs
 *
 * Kernel 1 — Canonical 5-Surface Campaign Pin Membership SQL Builder,
 * `campaign_dismissed_pins` Non-Active-SERP Filtering (with Active Top-N SERP
 * Auto-Resurrection), Global Repin Liberation, and `promotedCreativeKeySql`
 * (`Layer 3`, `< 340 NL`).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { buildSqlOrFrag } from '../../lib/sql-fragments.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import { buildCampaignNotDismissedPinSql } from './campaign-dismissals-sql.mjs';
import { buildPinCampaignMembershipsSql } from './campaign-pin-provenance-sql.mjs';
import { buildScopedNewbornPinsUnionSql } from './workspace-discovery-pins-sql.mjs';

export { buildPinCampaignMembershipsSql };

const VALID_CAMPAIGN_SURFACES = new Set(['all', 'active_serp', 'displaced_vault', 'newborn', 'related', 'tracked']);

const NULL_RANK_COLS_SQL = (t) => t`NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank, NULL::int AS displaced_guest_rank, NULL::timestamptz AS auth_last_seen_at, NULL::timestamptz AS guest_last_seen_at, NULL::text AS serp_presence`;
const NULL_TRACK_META_SQL = (t) => t`NULL::text AS source_type, NULL::text AS source_ref, NULL::text AS seed_query`;

const PROMOTED_CREATIVE_KEY_SQL =
  "COALESCE(NULLIF(BTRIM(kspp.pin_id), ''), CASE WHEN NULLIF(BTRIM(kspp.image_signature), '') IS NOT NULL THEN 'sig:' || LOWER(BTRIM(kspp.image_signature)) ELSE NULL END, kspp.ad_identity_key)";

/**
 * Alias-parameterized SQL fragment wrapper for the canonical promoted creative key.
 */
export function promotedCreativeKeySql(sql, alias = 'kspp') {
  const a = assertSafeTableAlias(alias);
  return makeRawSqlFragment(
    sql,
    a === 'kspp'
      ? PROMOTED_CREATIVE_KEY_SQL
      : `COALESCE(NULLIF(BTRIM(${a}.pin_id), ''), CASE WHEN NULLIF(BTRIM(${a}.image_signature), '') IS NOT NULL THEN 'sig:' || LOWER(BTRIM(${a}.image_signature)) ELSE NULL END, ${a}.ad_identity_key)`
  );
}

function normalizePositiveInt4Array(raw) {
  if (!Array.isArray(raw)) return null;
  return Array.from(new Set(
    raw.map((v) => parseStrictPositiveInt(v)).filter((n) => n !== null && n <= 2147483647)
  )).sort((a, b) => a - b);
}

/**
 * Forward index-driven 5-surface `(folder_id, workspace_id, pin_id)` promoted campaign pin
 * UNION ALL (0 `candidate_graph_nodes`) for multi-workspace `foldersCteAlias` CTEs with optional
 * `keywordIds` narrowing and canonical L3 `campaign_dismissed_pins` exclusion.
 */
export function buildCampaignFiveSurfacePinsSql(sql, { foldersCteAlias = 'eligible_folders', keywordIds = null } = {}) {
  const ef = assertSafeTableAlias(foldersCteAlias);
  const cleanKwIds = normalizePositiveInt4Array(keywordIds);
  const hasKwNarrow = Boolean(cleanKwIds && cleanKwIds.length > 0);
  return buildSqlOrFrag(sql, (t, raw) => {
    const efRef = raw(ef);
    const kwFilterSql = hasKwNarrow ? t`AND kfi.keyword_id = ANY(${cleanKwIds}::int[])` : t``;
    const nbKwFilterSql = hasKwNarrow ? t`AND kfi_nb.keyword_id = ANY(${cleanKwIds}::int[])` : t``;
    const notIgnoredKspSql = t`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
    const notDism = (pinIdExpr) => buildCampaignNotDismissedPinSql(t, {
      workspaceIdExpr: `${ef}.workspace_id`,
      folderIdExpr: `${ef}.folder_id`,
      pinIdExpr
    });
    const nbMatchSql = t`((wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi_nb.keyword_id)
      OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(tk_nb.keyword))
      OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(tk_nb.keyword))
      OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(tk_nb.keyword)))`;
    const directNbKwFilterSql = hasKwNarrow
      ? t`AND (wnp.source_keyword_id = ANY(${cleanKwIds}::int[]) OR (wnp.source_keyword_id IS NULL AND EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_nb3 JOIN tracked_keywords tk_nb3 ON tk_nb3.id = kfi_nb3.keyword_id
          WHERE kfi_nb3.folder_id = ${efRef}.folder_id AND kfi_nb3.workspace_id = ${efRef}.workspace_id
            AND kfi_nb3.is_active = TRUE AND kfi_nb3.keyword_id = ANY(${cleanKwIds}::int[])
            AND ((wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(tk_nb3.keyword))
              OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(tk_nb3.keyword))
              OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(tk_nb3.keyword))))))`
      : t``;
    const ctpKwFilterSql = hasKwNarrow
      ? t`AND (EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_ctp JOIN tracked_keywords tk_ctp ON tk_ctp.id = kfi_ctp.keyword_id
          WHERE kfi_ctp.folder_id = ${efRef}.folder_id AND kfi_ctp.workspace_id = ${efRef}.workspace_id
            AND kfi_ctp.is_active = TRUE AND kfi_ctp.keyword_id = ANY(${cleanKwIds}::int[])
            AND ((ctp.seed_query IS NOT NULL AND LOWER(BTRIM(ctp.seed_query)) = LOWER(tk_ctp.keyword))
              OR (NULLIF(BTRIM(ctp.source_ref), '') IS NOT NULL AND LOWER(BTRIM(ctp.source_ref)) = LOWER(tk_ctp.keyword))))
        OR EXISTS (
          SELECT 1 FROM keyword_serp_positions ksp_ctp
          WHERE ksp_ctp.workspace_id = ${efRef}.workspace_id AND ksp_ctp.keyword_id = ANY(${cleanKwIds}::int[])
            AND (ksp_ctp.pin_id = ctp.pin_id OR (NULLIF(BTRIM(ctp.source_ref), '') IS NOT NULL AND ksp_ctp.pin_id = ctp.source_ref))))`
      : t``;
    return t`
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ksp.pin_id FROM ${efRef}
      JOIN keyword_folder_items kfi ON kfi.folder_id = ${efRef}.folder_id AND kfi.workspace_id = ${efRef}.workspace_id AND kfi.is_active = TRUE
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id AND ksp.is_displaced IS FALSE
      WHERE ${notIgnoredKspSql} ${kwFilterSql}
      UNION ALL
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ksp.pin_id FROM ${efRef}
      JOIN keyword_folder_items kfi ON kfi.folder_id = ${efRef}.folder_id AND kfi.workspace_id = ${efRef}.workspace_id AND kfi.is_active = TRUE
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id AND ksp.is_displaced = TRUE
      WHERE ${notIgnoredKspSql} AND ${notDism('ksp.pin_id')} ${kwFilterSql}
      UNION ALL
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, wnp.pin_id FROM ${efRef}
      JOIN workspace_newborn_pins wnp ON wnp.workspace_id = ${efRef}.workspace_id AND wnp.folder_id = ${efRef}.folder_id AND wnp.stage <> 'discarded'
      WHERE ${notDism('wnp.pin_id')} ${directNbKwFilterSql}
      UNION ALL
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, wnp.pin_id FROM ${efRef}
      JOIN workspace_newborn_pins wnp ON wnp.workspace_id = ${efRef}.workspace_id AND wnp.folder_id IS NULL AND wnp.stage <> 'discarded'
      WHERE EXISTS (
        SELECT 1 FROM keyword_folder_items kfi_nb JOIN tracked_keywords tk_nb ON tk_nb.id = kfi_nb.keyword_id
        WHERE kfi_nb.folder_id = ${efRef}.folder_id AND kfi_nb.workspace_id = ${efRef}.workspace_id AND kfi_nb.is_active = TRUE
          ${nbKwFilterSql} AND ${nbMatchSql}
      ) AND ${notDism('wnp.pin_id')}
      UNION ALL
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ctp.pin_id FROM ${efRef}
      JOIN campaign_tracked_pins ctp ON ctp.workspace_id = ${efRef}.workspace_id AND ctp.folder_id = ${efRef}.folder_id
       AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related')
      WHERE ${notDism('ctp.pin_id')} ${ctpKwFilterSql}`;
  });
}

/**
 * Single reusable 5-surface Campaign Pin Membership SQL UNION builder:
 *   1. `active_serp` — Active Top-N Dual-SERP (auto-resurrects dismissed pins)
 *   2. `displaced_vault` — Displaced SERP Vault (excludes `campaign_dismissed_pins`)
 *   3. `newborn` — Folder/Keyword Newborn (2-branch `UNION ALL` backed by `idx_wnp_ws_folder_stage`
 *      & `idx_wnp_ws_unfoldered`, zero `CROSS JOIN`) & `newborn`-tracked pins
 *   4. `related` — Crawled Pin Graph (reuses `_base_scope` CTE on `surface='all'` to avoid
 *      re-scanning SERP/Newborn/Tracked) & `related`-tracked pins honoring `includeRelated`
 *   5. `tracked` — Manual/Search `campaign_tracked_pins` (excludes `campaign_dismissed_pins`)
 */
export function buildCampaignPinMembershipUnionSql(sql, {
  fid = null,
  wid,
  scopedFoldersCte = null,
  surface = 'all',
  includeRelated = true,
  includeTrackedSearch = true,
  skipIgnoredPins = false,
  skipNewborn = false,
  skipTracked = false,
  skipRelatedSeeds = false,
  skipDismissed = false,
  skipKwResolution = false
} = {}) {
  const cleanWid = parsePositiveWorkspaceId(wid) || DEFAULT_WORKSPACE_ID;
  const cleanFid = fid !== null && fid !== undefined ? Number(fid) : null;
  const useScopedCte = Boolean(scopedFoldersCte);
  const sfCte = useScopedCte ? assertSafeTableAlias(scopedFoldersCte) : null;
  if (!useScopedCte && (!Number.isInteger(cleanFid) || cleanFid <= 0)) {
    throw new TypeError(`Valid fid or scopedFoldersCte is required for campaign-scope-sql (got fid=${fid})`);
  }
  const cleanSurface = String(surface || 'all').trim().toLowerCase();
  const eff = VALID_CAMPAIGN_SURFACES.has(cleanSurface) ? cleanSurface : 'all';
  const allowRelated = includeRelated !== false;
  const allowTracked = includeTrackedSearch !== false;

  return buildSqlOrFrag(sql, (t, raw) => {
    const omitKw = skipKwResolution === true;
    const kfiFolderCond = useScopedCte ? t`kfi.workspace_id = ${cleanWid}` : t`kfi.folder_id = ${cleanFid} AND kfi.workspace_id = ${cleanWid}`;
    const ctpFolderCond = useScopedCte ? t`ctp.workspace_id = ${cleanWid}` : t`ctp.folder_id = ${cleanFid} AND ctp.workspace_id = ${cleanWid}`;
    const cpgsFolderCond = useScopedCte ? t`cpgs.workspace_id = ${cleanWid}` : t`cpgs.folder_id = ${cleanFid} AND cpgs.workspace_id = ${cleanWid}`;
    const sfJoinKfi = useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = kfi.folder_id` : t``;
    const sfJoinCtp = useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = ctp.folder_id` : t``;
    const sfJoinCpgs = useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = cpgs.folder_id` : t``;
    const fidExpr = useScopedCte ? raw('sf.id') : t`${cleanFid}::int`;

    const kwByQuerySql = (expr, folderIdRef = fidExpr) => t`(
      SELECT kfi_q.keyword_id FROM keyword_folder_items kfi_q
      JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id
      WHERE kfi_q.folder_id = ${folderIdRef} AND kfi_q.workspace_id = ${cleanWid}
        AND ${expr} IS NOT NULL AND LOWER(tk_q.keyword) = LOWER(BTRIM(${expr}))
      LIMIT 1
    )`;

    const notIgnoredInline = (kwRef, pinRef) => (skipIgnoredPins ? t`` : t`
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${cleanWid} AND kip.keyword_id = ${kwRef} AND kip.pin_id = ${pinRef}
          )`);
    const notDismissedCond = (folderIdExpr, pinIdExpr) => (skipDismissed
      ? t``
      : t`
          AND ${buildCampaignNotDismissedPinSql(t, { workspaceId: cleanWid, folderIdExpr, pinIdExpr })}`);

    const scopedNewbornUnion = () => buildScopedNewbornPinsUnionSql(t, {
      wid: cleanWid,
      fid: cleanFid,
      scopedFoldersCte: sfCte,
      skipDismissed
    });

    const baseParts = [];

    // 1. Active SERP (incl. `'grace'`, NEVER filtered by campaign_dismissed_pins -> auto-resurrects on Active Top-N SERP)
    if (eff === 'all' || eff === 'active_serp') {
      baseParts.push(t`
        SELECT kfi.folder_id, ksp.pin_id, 'active_serp'::text AS surface_name, ksp.first_seen_at AS anchor_ts,
               ${omitKw ? t`NULL::int` : t`kfi.keyword_id`} AS kw_id,
               NULLIF(ksp.rank_position, 0) AS active_rank_position,
               NULLIF(ksp.guest_rank_position, 0) AS active_guest_rank_position,
               NULLIF(ksp.last_known_rank, 0) AS displaced_rank,
               NULLIF(ksp.last_known_guest_rank, 0) AS displaced_guest_rank,
               ksp.auth_last_seen_at,
               ksp.guest_last_seen_at,
               ksp.serp_presence::text AS serp_presence,
               'search'::text AS source_type, NULL::text AS source_ref, NULL::text AS seed_query
        FROM keyword_folder_items kfi
        ${sfJoinKfi}
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${cleanWid} AND ksp.keyword_id = kfi.keyword_id
        WHERE ${kfiFolderCond}
          AND ksp.is_displaced = FALSE${notIgnoredInline(raw('ksp.keyword_id'), raw('ksp.pin_id'))}
      `);
    }

    // 2. Displaced Vault (excludes campaign_dismissed_pins)
    if (eff === 'all' || eff === 'displaced_vault') {
      baseParts.push(t`
        SELECT kfi.folder_id, ksp.pin_id, 'displaced_vault'::text AS surface_name, ksp.first_seen_at AS anchor_ts,
               ${omitKw ? t`NULL::int` : t`kfi.keyword_id`} AS kw_id,
               NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position,
               NULLIF(ksp.last_known_rank, 0) AS displaced_rank,
               NULLIF(ksp.last_known_guest_rank, 0) AS displaced_guest_rank,
               ksp.auth_last_seen_at,
               ksp.guest_last_seen_at,
               ksp.serp_presence::text AS serp_presence,
               'vault'::text AS source_type, NULL::text AS source_ref, NULL::text AS seed_query
        FROM keyword_folder_items kfi
        ${sfJoinKfi}
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${cleanWid} AND ksp.keyword_id = kfi.keyword_id
        WHERE ${kfiFolderCond}
          AND ksp.is_displaced = TRUE${notIgnoredInline(raw('ksp.keyword_id'), raw('ksp.pin_id'))}${notDismissedCond('kfi.folder_id', 'ksp.pin_id')}
      `);
    }

    // 3. Newborn (2-branch SARGable UNION ALL + campaign_tracked_pins[source_type='newborn'])
    if (eff === 'all' || eff === 'newborn') {
      if (!skipNewborn) {
        baseParts.push(t`
          SELECT nb.folder_id, nb.pin_id, 'newborn'::text AS surface_name, nb.first_seen_at AS anchor_ts,
                 ${omitKw ? t`NULL::int` : t`COALESCE(nb.source_keyword_id, ${kwByQuerySql(raw('nb.seed_query'), raw('nb.folder_id'))})`} AS kw_id,
                 ${NULL_RANK_COLS_SQL(t)},
                 'newborn'::text AS source_type, NULL::text AS source_ref,
                 COALESCE(NULLIF(BTRIM(nb.seed_query), ''), NULLIF(BTRIM(nb.metadata->>'root_seed_query'), ''), NULLIF(BTRIM(nb.crossover_blueprint->>'primary_keyword'), '')) AS seed_query
          FROM (${scopedNewbornUnion()}) nb
        `);
      }
      if (!skipTracked) {
        baseParts.push(t`
          SELECT ctp.folder_id, ctp.pin_id, 'newborn'::text AS surface_name, ctp.added_at AS anchor_ts,
                 ${omitKw ? t`NULL::int` : kwByQuerySql(raw('ctp.seed_query'), useScopedCte ? raw('ctp.folder_id') : fidExpr)} AS kw_id,
                 ${NULL_RANK_COLS_SQL(t)},
                 ctp.source_type, NULLIF(BTRIM(ctp.source_ref), '') AS source_ref, NULLIF(BTRIM(ctp.seed_query), '') AS seed_query
          FROM campaign_tracked_pins ctp
          ${sfJoinCtp}
          WHERE ${ctpFolderCond}
            AND ctp.is_active = TRUE
            AND ctp.source_type = 'newborn'${notDismissedCond('ctp.folder_id', 'ctp.pin_id')}
        `);
      }
    }

    // 5. Manual / Search Tracked Pins (`campaign_tracked_pins`, excludes `campaign_dismissed_pins`)
    if (!skipTracked && allowTracked && (eff === 'all' || eff === 'tracked')) {
      const sourcePred = eff === 'tracked' ? t`` : t` AND ctp.source_type = 'search'`;
      baseParts.push(t`
        SELECT ctp.folder_id, ctp.pin_id, 'tracked'::text AS surface_name, ctp.added_at AS anchor_ts,
               ${omitKw ? t`NULL::int` : kwByQuerySql(raw('ctp.seed_query'), useScopedCte ? raw('ctp.folder_id') : fidExpr)} AS kw_id,
               ${NULL_RANK_COLS_SQL(t)},
               ctp.source_type, NULLIF(BTRIM(ctp.source_ref), '') AS source_ref, NULLIF(BTRIM(ctp.seed_query), '') AS seed_query
        FROM campaign_tracked_pins ctp
        ${sfJoinCtp}
        WHERE ${ctpFolderCond}
          AND ctp.is_active = TRUE${sourcePred}${notDismissedCond('ctp.folder_id', 'ctp.pin_id')}
      `);
    }

    // Related-tracked pins (`ctp.source_type = 'related'`)
    const trackedRelatedPart = (!skipTracked && allowRelated && (eff === 'all' || eff === 'related'))
      ? t`
          SELECT ctp.folder_id, ctp.pin_id, 'related'::text AS surface_name, ctp.added_at AS anchor_ts,
                 ${omitKw ? t`NULL::int` : t`COALESCE(${kwByQuerySql(raw('ctp.seed_query'), useScopedCte ? raw('ctp.folder_id') : fidExpr)}, (
                   SELECT kfi_rs.keyword_id FROM keyword_folder_items kfi_rs
                   JOIN keyword_serp_positions ksp_rs ON ksp_rs.workspace_id = ${cleanWid} AND ksp_rs.keyword_id = kfi_rs.keyword_id AND ksp_rs.pin_id = ctp.source_ref
                   WHERE kfi_rs.folder_id = ctp.folder_id AND kfi_rs.workspace_id = ${cleanWid} AND ctp.source_ref <> '' LIMIT 1
                 ))`} AS kw_id,
                 ${NULL_RANK_COLS_SQL(t)},
                 ctp.source_type, NULLIF(BTRIM(ctp.source_ref), '') AS source_ref, NULLIF(BTRIM(ctp.seed_query), '') AS seed_query
          FROM campaign_tracked_pins ctp
          ${sfJoinCtp}
          WHERE ${ctpFolderCond}
            AND ctp.is_active = TRUE
            AND ctp.source_type = 'related'${notDismissedCond('ctp.folder_id', 'ctp.pin_id')}
        `
      : null;

    if (trackedRelatedPart) baseParts.push(trackedRelatedPart);

    // 4. Related Pins via crawled Pin Graph (`campaign_pin_graph_seeds` + campaign seeds)
    const relatedParts = [];
    const reuseBaseForCampSeeds = Boolean(eff === 'all' && allowRelated && !skipRelatedSeeds && allowTracked && baseParts.length > 0);

    if (allowRelated && !skipRelatedSeeds && (eff === 'all' || eff === 'related')) {
      const seedKwLateralSql = omitKw ? t`` : t`
        LEFT JOIN LATERAL (
          SELECT kfi_sk.keyword_id AS kw_id
          FROM keyword_folder_items kfi_sk
          JOIN keyword_serp_positions ksp_sk
            ON ksp_sk.workspace_id = ${cleanWid} AND ksp_sk.keyword_id = kfi_sk.keyword_id AND ksp_sk.pin_id = cpgs.seed_pin_id
          WHERE kfi_sk.folder_id = cpgs.folder_id AND kfi_sk.workspace_id = ${cleanWid}
          UNION
          SELECT wnp_sk.source_keyword_id AS kw_id
          FROM workspace_newborn_pins wnp_sk
          WHERE wnp_sk.workspace_id = ${cleanWid} AND wnp_sk.pin_id = cpgs.seed_pin_id
            AND wnp_sk.stage <> 'discarded' AND wnp_sk.source_keyword_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM keyword_folder_items kfi_wk WHERE kfi_wk.folder_id = cpgs.folder_id AND kfi_wk.workspace_id = ${cleanWid} AND kfi_wk.keyword_id = wnp_sk.source_keyword_id)
          LIMIT 1
        ) seed_kw ON TRUE`;
      relatedParts.push(t`
        SELECT cpgs.folder_id, cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
               GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at), COALESCE(cgn.extracted_at, cpgs.created_at)) AS anchor_ts,
               ${omitKw ? t`NULL::int AS kw_id` : t`seed_kw.kw_id`},
               ${NULL_RANK_COLS_SQL(t)},
               'related'::text AS source_type, cpgs.seed_pin_id AS source_ref, NULL::text AS seed_query
        FROM campaign_pin_graph_seeds cpgs
        ${sfJoinCpgs}
        JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id${seedKwLateralSql}
        WHERE ${cpgsFolderCond}
          AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = cpgs.seed_pin_id AND cs_c.last_crawled_at IS NOT NULL))${notDismissedCond('cpgs.folder_id', 'cgn.candidate_pin_id')}
      `);

      if (reuseBaseForCampSeeds) {
        const baseSeedsSubSql = omitKw
          ? t`SELECT b.folder_id, b.pin_id AS seed_pin_id, NULL::int AS kw_id, MIN(b.anchor_ts) AS seed_anchor_ts FROM _base_scope b GROUP BY b.folder_id, b.pin_id`
          : t`SELECT b.folder_id, b.pin_id AS seed_pin_id, b.kw_id, MIN(b.anchor_ts) AS seed_anchor_ts FROM _base_scope b GROUP BY b.folder_id, b.pin_id, b.kw_id`;
        relatedParts.push(t`
          SELECT camp_seeds.folder_id, cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
                 GREATEST(camp_seeds.seed_anchor_ts, COALESCE(cgn.extracted_at, camp_seeds.seed_anchor_ts)) AS anchor_ts,
                 camp_seeds.kw_id,
                 ${NULL_RANK_COLS_SQL(t)},
                 'related'::text AS source_type, camp_seeds.seed_pin_id AS source_ref, NULL::text AS seed_query
          FROM (${baseSeedsSubSql}) camp_seeds
          JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = camp_seeds.seed_pin_id
          WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = cgn.seed_pin_id AND cs.last_crawled_at IS NOT NULL)${notDismissedCond('camp_seeds.folder_id', 'cgn.candidate_pin_id')}
        `);
      } else {
        const campSeedBranches = [t`
          SELECT kfi_r.folder_id, ksp_r.pin_id AS seed_pin_id, ${omitKw ? t`NULL::int` : t`kfi_r.keyword_id`} AS kw_id, MIN(ksp_r.first_seen_at) AS seed_anchor_ts
          FROM keyword_folder_items kfi_r
          ${useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = kfi_r.folder_id` : t``}
          JOIN keyword_serp_positions ksp_r ON ksp_r.workspace_id = ${cleanWid} AND ksp_r.keyword_id = kfi_r.keyword_id
          WHERE ${useScopedCte ? t`kfi_r.workspace_id = ${cleanWid}` : t`kfi_r.folder_id = ${cleanFid} AND kfi_r.workspace_id = ${cleanWid}`}${skipIgnoredPins ? t`` : t`
            AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_r WHERE kip_r.workspace_id = ${cleanWid} AND kip_r.keyword_id = ksp_r.keyword_id AND kip_r.pin_id = ksp_r.pin_id)`}
          GROUP BY ${omitKw ? t`kfi_r.folder_id, ksp_r.pin_id` : t`kfi_r.folder_id, ksp_r.pin_id, kfi_r.keyword_id`}
        `];
        if (!skipNewborn) {
          campSeedBranches.push(t`
            SELECT nb.folder_id, nb.pin_id AS seed_pin_id, ${omitKw ? t`NULL::int` : t`COALESCE(nb.source_keyword_id, ${kwByQuerySql(raw('nb.seed_query'), raw('nb.folder_id'))})`} AS kw_id, MIN(nb.first_seen_at) AS seed_anchor_ts
            FROM (${scopedNewbornUnion()}) nb
            GROUP BY ${omitKw ? t`nb.folder_id, nb.pin_id` : t`nb.folder_id, nb.pin_id, nb.source_keyword_id, nb.seed_query`}
          `);
        }
        if (!skipTracked) {
          campSeedBranches.push(t`
            SELECT ctp_r.folder_id, ctp_r.pin_id AS seed_pin_id, ${omitKw ? t`NULL::int` : kwByQuerySql(raw('ctp_r.seed_query'), useScopedCte ? raw('ctp_r.folder_id') : fidExpr)} AS kw_id, MIN(ctp_r.added_at) AS seed_anchor_ts
            FROM campaign_tracked_pins ctp_r
            ${useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = ctp_r.folder_id` : t``}
            WHERE ${useScopedCte ? t`ctp_r.workspace_id = ${cleanWid}` : t`ctp_r.folder_id = ${cleanFid} AND ctp_r.workspace_id = ${cleanWid}`} AND ctp_r.is_active = TRUE
            GROUP BY ${omitKw ? t`ctp_r.folder_id, ctp_r.pin_id` : t`ctp_r.folder_id, ctp_r.pin_id, ctp_r.seed_query`}
          `);
        }
        const campSeedsUnion = campSeedBranches.reduce((acc, b) => (acc ? t`${acc} UNION ${b}` : b), null);
        relatedParts.push(t`
          SELECT camp_seeds.folder_id, cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
                 GREATEST(camp_seeds.seed_anchor_ts, COALESCE(cgn.extracted_at, camp_seeds.seed_anchor_ts)) AS anchor_ts,
                 camp_seeds.kw_id,
                 ${NULL_RANK_COLS_SQL(t)},
                 'related'::text AS source_type, camp_seeds.seed_pin_id AS source_ref, NULL::text AS seed_query
          FROM (${campSeedsUnion}) camp_seeds
          JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = camp_seeds.seed_pin_id
          WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = cgn.seed_pin_id AND cs.last_crawled_at IS NOT NULL)${notDismissedCond('camp_seeds.folder_id', 'cgn.candidate_pin_id')}
        `);
      }
    }

    if (reuseBaseForCampSeeds) {
      const baseUnion = baseParts.reduce((acc, part) => (acc ? t`${acc} UNION ALL ${part}` : part), null);
      const relUnion = relatedParts.reduce((acc, part) => (acc ? t`${acc} UNION ALL ${part}` : part), null);
      return t`
        WITH _base_scope AS MATERIALIZED (
          ${baseUnion}
        )
        SELECT * FROM _base_scope
        UNION ALL
        ${relUnion}
      `;
    }

    const allParts = [...baseParts, ...relatedParts];
    if (allParts.length === 0) {
      return t`SELECT NULL::int AS folder_id, NULL::varchar(64) AS pin_id, ${eff}::text AS surface_name, NULL::timestamptz AS anchor_ts, NULL::int AS kw_id, ${NULL_RANK_COLS_SQL(t)}, ${NULL_TRACK_META_SQL(t)} WHERE FALSE`;
    }
    return allParts.reduce((acc, part) => (acc ? t`${acc} UNION ALL ${part}` : part), null);
  });
}
