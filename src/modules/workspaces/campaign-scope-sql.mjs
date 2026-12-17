/**
 * src/modules/workspaces/campaign-scope-sql.mjs
 *
 * Kernel 1 — Canonical 5-Surface Campaign Pin Membership SQL Builder,
 * `campaign_dismissed_pins` Non-Active-SERP Filtering (with Active Top-N SERP
 * Auto-Resurrection), Global Repin Liberation, and `promotedCreativeKeySql`
 * (`Layer 3`, `< 420 LOC`).
 */

import { assertSafeSqlColumn, assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import { buildSqlOrFrag } from './seed-ownership-sql.mjs';

const VALID_CAMPAIGN_SURFACES = new Set(['all', 'active_serp', 'displaced_vault', 'newborn', 'related', 'tracked']);

const NULL_RANK_COLS_SQL = (t) => t`NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position, NULL::int AS displaced_rank`;
const NULL_TRACK_META_SQL = (t) => t`NULL::text AS source_type, NULL::text AS source_ref, NULL::text AS seed_query`;

/**
 * Canonical Promoted Creative Key SQL expression (`kspp` alias) so Campaign header
 * `promoted_ads_count` and `/campaigns/:id/promoted-ads` deduplicate 1-to-1.
 */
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

/**
 * Excludes pins dismissed for `(workspaceId, folderIdExpr)` in `campaign_dismissed_pins`.
 * Used strictly on non-Active-SERP surfaces so Active Top-N SERP auto-resurrects pins.
 */
export function campaignNotDismissedPinSql(sql, workspaceId, folderIdExpr = 'kf.id', pinIdExpr = 'ump.pin_id') {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fidCol = assertSafeSqlColumn(folderIdExpr);
  const pidCol = assertSafeSqlColumn(pinIdExpr);
  return buildSqlOrFrag(sql, (t, raw) => {
    const fRef = raw(fidCol);
    const pRef = raw(pidCol);
    return t`NOT EXISTS (
      SELECT 1 FROM campaign_dismissed_pins cdp
      WHERE cdp.workspace_id = ${wid}
        AND cdp.folder_id = ${fRef}
        AND cdp.pin_id = ${pRef}
    )`;
  });
}

function buildNewbornRunProvSql(t, wid, lowerKwExpr, kwIdExpr) {
  return t`EXISTS (
    SELECT 1
    FROM newborn_run_candidates nrc_cs
    JOIN newborn_runs nr_cs ON nr_cs.id = nrc_cs.run_id AND nr_cs.workspace_id = nrc_cs.workspace_id
    LEFT JOIN newborn_keyword_clusters nkc_cs ON nkc_cs.id = nr_cs.cluster_id AND nkc_cs.workspace_id = nr_cs.workspace_id
    WHERE nrc_cs.workspace_id = ${wid}
      AND nrc_cs.pin_id = wnp.pin_id
      AND (
        LOWER(BTRIM(COALESCE(nrc_cs.seed_query, ''))) = ${lowerKwExpr}
        OR LOWER(BTRIM(COALESCE(nkc_cs.seed_keyword, ''))) = ${lowerKwExpr}
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(nrc_cs.matched_queries) = 'array' THEN nrc_cs.matched_queries ELSE '[]'::jsonb END) AS mq(val)
          WHERE LOWER(BTRIM(mq.val)) = ${lowerKwExpr}
        )
        OR (
          (wnp.source_keyword_id IS NULL OR wnp.source_keyword_id = ${kwIdExpr})
          AND (
            NOT (wnp.metadata ? 'root_seed_query')
            OR COALESCE(BTRIM(wnp.metadata->>'root_seed_query'), '') = ''
            OR LOWER(BTRIM(wnp.metadata->>'root_seed_query')) = ${lowerKwExpr}
          )
          AND (
            EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(nr_cs.seed_queries) = 'array' THEN nr_cs.seed_queries ELSE '[]'::jsonb END) AS sq(val) WHERE LOWER(BTRIM(sq.val)) = ${lowerKwExpr})
            OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(nr_cs.selected_keywords) = 'array' THEN nr_cs.selected_keywords ELSE '[]'::jsonb END) AS sk(val) WHERE LOWER(BTRIM(sk.val)) = ${lowerKwExpr})
          )
        )
      )
  )`;
}

function buildFolderNewbornMatchPred(t, raw, { wid, folderIdRef }) {
  const lowerKw = t`LOWER(BTRIM(tk.keyword))`;
  const provSql = buildNewbornRunProvSql(t, wid, lowerKw, t`kfi.keyword_id`);
  return t`(
    wnp.folder_id = ${folderIdRef}
    OR (
      wnp.folder_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM keyword_folder_items kfi
        JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
        WHERE kfi.folder_id = ${folderIdRef}
          AND kfi.workspace_id = ${wid}
          AND (
            (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi.keyword_id)
            OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = ${lowerKw})
            OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = ${lowerKw})
            OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = ${lowerKw})
            OR ${provSql}
          )
      )
    )
  )`;
}

function buildNotDismissedInline(t, wid, folderIdRef, pinColRef) {
  return t`NOT EXISTS (
    SELECT 1 FROM campaign_dismissed_pins cdp
    WHERE cdp.workspace_id = ${wid}
      AND cdp.folder_id = ${folderIdRef}
      AND cdp.pin_id = ${pinColRef}
  )`;
}

/**
 * Single reusable 5-surface Campaign Pin Membership SQL UNION builder:
 *   1. `active_serp` — Active Top-N Dual-SERP (auto-resurrects dismissed pins)
 *   2. `displaced_vault` — Displaced SERP Vault (excludes `campaign_dismissed_pins`)
 *   3. `newborn` — Folder/Keyword Newborn & `newborn`-tracked pins (excludes `campaign_dismissed_pins`)
 *   4. `related` — Crawled Pin Graph & `related`-tracked pins honoring `includeRelated` (excludes `campaign_dismissed_pins`)
 *   5. `tracked` — Manual/Search `campaign_tracked_pins` (excludes `campaign_dismissed_pins`)
 *
 * Competitor catalog-only board pins outside the 5 surfaces are strictly excluded, and
 * Global Repin Liberation is enforced (zero `is_repin` filtering).
 *
 * Emits 11 columns: `(folder_id, pin_id, surface_name, anchor_ts, kw_id,
 *   active_rank_position, active_guest_rank_position, displaced_rank,
 *   source_type, source_ref, seed_query)`.
 */
export function buildCampaignPinMembershipUnionSql(sql, {
  fid = null,
  wid,
  scopedFoldersCte = null,
  surface = 'all',
  includeRelated = true,
  includeTrackedSearch = true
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
    const kfiFolderCond = useScopedCte ? t`kfi.workspace_id = ${cleanWid}` : t`kfi.folder_id = ${cleanFid} AND kfi.workspace_id = ${cleanWid}`;
    const ctpFolderCond = useScopedCte ? t`ctp.workspace_id = ${cleanWid}` : t`ctp.folder_id = ${cleanFid} AND ctp.workspace_id = ${cleanWid}`;
    const cpgsFolderCond = useScopedCte ? t`cpgs.workspace_id = ${cleanWid}` : t`cpgs.folder_id = ${cleanFid} AND cpgs.workspace_id = ${cleanWid}`;
    const sfJoinKfi = useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = kfi.folder_id` : t``;
    const sfJoinCtp = useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = ctp.folder_id` : t``;
    const sfJoinCpgs = useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = cpgs.folder_id` : t``;
    const sfJoinFolder = useScopedCte ? t`CROSS JOIN ${raw(sfCte)} sf` : t``;
    const fidExpr = useScopedCte ? raw('sf.id') : t`${cleanFid}::int`;

    const kwByQuerySql = (expr, folderIdRef = fidExpr) => t`(
      SELECT kfi_q.keyword_id FROM keyword_folder_items kfi_q
      JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id
      WHERE kfi_q.folder_id = ${folderIdRef} AND kfi_q.workspace_id = ${cleanWid}
        AND ${expr} IS NOT NULL AND LOWER(BTRIM(tk_q.keyword)) = LOWER(BTRIM(${expr}))
      LIMIT 1
    )`;

    const parts = [];

    // 1. Active SERP (NEVER filtered by campaign_dismissed_pins -> auto-resurrects on Active Top-N SERP)
    if (eff === 'all' || eff === 'active_serp') {
      parts.push(t`
        SELECT kfi.folder_id, ksp.pin_id, 'active_serp'::text AS surface_name, ksp.first_seen_at AS anchor_ts,
               kfi.keyword_id AS kw_id,
               NULLIF(ksp.rank_position, 0) AS active_rank_position,
               NULLIF(ksp.guest_rank_position, 0) AS active_guest_rank_position,
               NULL::int AS displaced_rank,
               'search'::text AS source_type, NULL::text AS source_ref, NULL::text AS seed_query
        FROM keyword_folder_items kfi
        ${sfJoinKfi}
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${cleanWid} AND ksp.keyword_id = kfi.keyword_id
        WHERE ${kfiFolderCond}
          AND ksp.is_displaced = FALSE
          AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${cleanWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
      `);
    }

    // 2. Displaced Vault (excludes campaign_dismissed_pins)
    if (eff === 'all' || eff === 'displaced_vault') {
      parts.push(t`
        SELECT kfi.folder_id, ksp.pin_id, 'displaced_vault'::text AS surface_name, ksp.first_seen_at AS anchor_ts,
               kfi.keyword_id AS kw_id,
               NULL::int AS active_rank_position, NULL::int AS active_guest_rank_position,
               COALESCE(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0), NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)) AS displaced_rank,
               'vault'::text AS source_type, NULL::text AS source_ref, NULL::text AS seed_query
        FROM keyword_folder_items kfi
        ${sfJoinKfi}
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${cleanWid} AND ksp.keyword_id = kfi.keyword_id
        WHERE ${kfiFolderCond}
          AND ksp.is_displaced = TRUE
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${cleanWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
          AND ${buildNotDismissedInline(t, cleanWid, raw('kfi.folder_id'), raw('ksp.pin_id'))}
      `);
    }

    // 3. Newborn (workspace_newborn_pins + campaign_tracked_pins[source_type='newborn'], excludes campaign_dismissed_pins)
    if (eff === 'all' || eff === 'newborn') {
      const nbMatchPred = buildFolderNewbornMatchPred(t, raw, { wid: cleanWid, folderIdRef: fidExpr });
      parts.push(t`
        SELECT ${fidExpr} AS folder_id, wnp.pin_id, 'newborn'::text AS surface_name, wnp.first_seen_at AS anchor_ts,
               COALESCE(wnp.source_keyword_id, ${kwByQuerySql(raw('wnp.seed_query'))}) AS kw_id,
               ${NULL_RANK_COLS_SQL(t)},
               'newborn'::text AS source_type, NULL::text AS source_ref,
               COALESCE(NULLIF(BTRIM(wnp.seed_query), ''), NULLIF(BTRIM(wnp.metadata->>'root_seed_query'), ''), NULLIF(BTRIM(wnp.crossover_blueprint->>'primary_keyword'), '')) AS seed_query
        FROM workspace_newborn_pins wnp
        ${sfJoinFolder}
        WHERE wnp.workspace_id = ${cleanWid}
          AND COALESCE(wnp.stage, '') <> 'discarded'
          AND ${nbMatchPred}
          AND ${buildNotDismissedInline(t, cleanWid, fidExpr, raw('wnp.pin_id'))}
      `);
      parts.push(t`
        SELECT ctp.folder_id, ctp.pin_id, 'newborn'::text AS surface_name, ctp.added_at AS anchor_ts,
               ${kwByQuerySql(raw('ctp.seed_query'), useScopedCte ? raw('ctp.folder_id') : fidExpr)} AS kw_id,
               ${NULL_RANK_COLS_SQL(t)},
               ctp.source_type, NULLIF(BTRIM(ctp.source_ref), '') AS source_ref, NULLIF(BTRIM(ctp.seed_query), '') AS seed_query
        FROM campaign_tracked_pins ctp
        ${sfJoinCtp}
        WHERE ${ctpFolderCond}
          AND ctp.is_active = TRUE
          AND ctp.source_type = 'newborn'
          AND ${buildNotDismissedInline(t, cleanWid, raw('ctp.folder_id'), raw('ctp.pin_id'))}
      `);
    }

    // 4. Related Pins (honoring taxonomy_scope_include_related; zero 'seed:' wrappers; excludes campaign_dismissed_pins)
    if (allowRelated && (eff === 'all' || eff === 'related')) {
      const nbSeedPred = buildFolderNewbornMatchPred(t, raw, { wid: cleanWid, folderIdRef: fidExpr });
      parts.push(t`
        SELECT cpgs.folder_id, cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
               GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at), COALESCE(cgn.extracted_at, cpgs.created_at)) AS anchor_ts,
               seed_kw.kw_id,
               ${NULL_RANK_COLS_SQL(t)},
               'related'::text AS source_type, cpgs.seed_pin_id AS source_ref, NULL::text AS seed_query
        FROM campaign_pin_graph_seeds cpgs
        ${sfJoinCpgs}
        JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id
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
            AND COALESCE(wnp_sk.stage, '') <> 'discarded' AND wnp_sk.source_keyword_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM keyword_folder_items kfi_wk WHERE kfi_wk.folder_id = cpgs.folder_id AND kfi_wk.workspace_id = ${cleanWid} AND kfi_wk.keyword_id = wnp_sk.source_keyword_id)
          LIMIT 1
        ) seed_kw ON TRUE
        WHERE ${cpgsFolderCond}
          AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = cpgs.seed_pin_id AND cs_c.last_crawled_at IS NOT NULL))
          AND ${buildNotDismissedInline(t, cleanWid, raw('cpgs.folder_id'), raw('cgn.candidate_pin_id'))}
      `);
      parts.push(t`
        SELECT camp_seeds.folder_id, cgn.candidate_pin_id AS pin_id, 'related'::text AS surface_name,
               GREATEST(camp_seeds.seed_anchor_ts, COALESCE(cgn.extracted_at, camp_seeds.seed_anchor_ts)) AS anchor_ts,
               camp_seeds.kw_id,
               ${NULL_RANK_COLS_SQL(t)},
               'related'::text AS source_type, camp_seeds.seed_pin_id AS source_ref, NULL::text AS seed_query
        FROM (
          SELECT kfi_r.folder_id, ksp_r.pin_id AS seed_pin_id, kfi_r.keyword_id AS kw_id, MIN(ksp_r.first_seen_at) AS seed_anchor_ts
          FROM keyword_folder_items kfi_r
          ${useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = kfi_r.folder_id` : t``}
          JOIN keyword_serp_positions ksp_r ON ksp_r.workspace_id = ${cleanWid} AND ksp_r.keyword_id = kfi_r.keyword_id
          WHERE ${useScopedCte ? t`kfi_r.workspace_id = ${cleanWid}` : t`kfi_r.folder_id = ${cleanFid} AND kfi_r.workspace_id = ${cleanWid}`}
            AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_r WHERE kip_r.workspace_id = ${cleanWid} AND kip_r.keyword_id = ksp_r.keyword_id AND kip_r.pin_id = ksp_r.pin_id)
          GROUP BY kfi_r.folder_id, ksp_r.pin_id, kfi_r.keyword_id
          UNION
          SELECT ${fidExpr} AS folder_id, wnp.pin_id AS seed_pin_id, COALESCE(wnp.source_keyword_id, ${kwByQuerySql(raw('wnp.seed_query'))}) AS kw_id, MIN(wnp.first_seen_at) AS seed_anchor_ts
          FROM workspace_newborn_pins wnp
          ${sfJoinFolder}
          WHERE wnp.workspace_id = ${cleanWid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbSeedPred}
          GROUP BY ${fidExpr}, wnp.pin_id, wnp.source_keyword_id, wnp.seed_query
          UNION
          SELECT ctp_r.folder_id, ctp_r.pin_id AS seed_pin_id, ${kwByQuerySql(raw('ctp_r.seed_query'), useScopedCte ? raw('ctp_r.folder_id') : fidExpr)} AS kw_id, MIN(ctp_r.added_at) AS seed_anchor_ts
          FROM campaign_tracked_pins ctp_r
          ${useScopedCte ? t`JOIN ${raw(sfCte)} sf ON sf.id = ctp_r.folder_id` : t``}
          WHERE ${useScopedCte ? t`ctp_r.workspace_id = ${cleanWid}` : t`ctp_r.folder_id = ${cleanFid} AND ctp_r.workspace_id = ${cleanWid}`} AND ctp_r.is_active = TRUE
          GROUP BY ctp_r.folder_id, ctp_r.pin_id, ctp_r.seed_query
        ) camp_seeds
        JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = camp_seeds.seed_pin_id
        WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = cgn.seed_pin_id AND cs.last_crawled_at IS NOT NULL)
          AND ${buildNotDismissedInline(t, cleanWid, raw('camp_seeds.folder_id'), raw('cgn.candidate_pin_id'))}
      `);
      parts.push(t`
        SELECT ctp.folder_id, ctp.pin_id, 'related'::text AS surface_name, ctp.added_at AS anchor_ts,
               COALESCE(${kwByQuerySql(raw('ctp.seed_query'), useScopedCte ? raw('ctp.folder_id') : fidExpr)}, (
                 SELECT kfi_rs.keyword_id FROM keyword_folder_items kfi_rs
                 JOIN keyword_serp_positions ksp_rs ON ksp_rs.workspace_id = ${cleanWid} AND ksp_rs.keyword_id = kfi_rs.keyword_id AND ksp_rs.pin_id = ctp.source_ref
                 WHERE kfi_rs.folder_id = ctp.folder_id AND kfi_rs.workspace_id = ${cleanWid} AND ctp.source_ref <> '' LIMIT 1
               )) AS kw_id,
               ${NULL_RANK_COLS_SQL(t)},
               ctp.source_type, NULLIF(BTRIM(ctp.source_ref), '') AS source_ref, NULLIF(BTRIM(ctp.seed_query), '') AS seed_query
        FROM campaign_tracked_pins ctp
        ${sfJoinCtp}
        WHERE ${ctpFolderCond}
          AND ctp.is_active = TRUE
          AND ctp.source_type = 'related'
          AND ${buildNotDismissedInline(t, cleanWid, raw('ctp.folder_id'), raw('ctp.pin_id'))}
      `);
    }

    // 5. Manual / Search Tracked Pins (`campaign_tracked_pins`, excludes `campaign_dismissed_pins`)
    if (allowTracked && (eff === 'all' || eff === 'tracked')) {
      const sourcePred = eff === 'tracked' ? t`` : t` AND ctp.source_type = 'search'`;
      parts.push(t`
        SELECT ctp.folder_id, ctp.pin_id, 'tracked'::text AS surface_name, ctp.added_at AS anchor_ts,
               ${kwByQuerySql(raw('ctp.seed_query'), useScopedCte ? raw('ctp.folder_id') : fidExpr)} AS kw_id,
               ${NULL_RANK_COLS_SQL(t)},
               ctp.source_type, NULLIF(BTRIM(ctp.source_ref), '') AS source_ref, NULLIF(BTRIM(ctp.seed_query), '') AS seed_query
        FROM campaign_tracked_pins ctp
        ${sfJoinCtp}
        WHERE ${ctpFolderCond}
          AND ctp.is_active = TRUE${sourcePred}
          AND ${buildNotDismissedInline(t, cleanWid, raw('ctp.folder_id'), raw('ctp.pin_id'))}
      `);
    }

    if (parts.length === 0) {
      return t`SELECT NULL::int AS folder_id, NULL::varchar(64) AS pin_id, ${eff}::text AS surface_name, NULL::timestamptz AS anchor_ts, NULL::int AS kw_id, ${NULL_RANK_COLS_SQL(t)}, ${NULL_TRACK_META_SQL(t)} WHERE FALSE`;
    }
    return parts.reduce((acc, part) => (acc ? t`${acc} UNION ALL ${part}` : part), null);
  });
}
