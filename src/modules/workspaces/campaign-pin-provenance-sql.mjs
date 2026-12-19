/**
 * src/modules/workspaces/campaign-pin-provenance-sql.mjs
 *
 * Kernel 1 Reverse Single-Pin Campaign Membership SQL & Shared Newborn/Dismissal
 * Predicates (`Layer 3`, `< 380 LOC`), re-exported via `campaign-scope-sql.mjs`.
 */

import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import { buildSqlOrFrag } from './seed-ownership-sql.mjs';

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

export function buildFolderNewbornMatchPred(t, _raw, { wid, folderIdRef }) {
  const lowerKw = t`LOWER(tk.keyword)`;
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

export function buildNotDismissedInline(t, wid, folderIdRef, pinColRef) {
  return t`NOT EXISTS (
    SELECT 1 FROM campaign_dismissed_pins cdp
    WHERE cdp.workspace_id = ${wid}
      AND cdp.folder_id = ${folderIdRef}
      AND cdp.pin_id = ${pinColRef}
  )`;
}

/**
 * Contract 9 — Kernel 1 Reverse Single-Pin Campaign Membership SQL Builder.
 *
 * Selects all distinct campaign memberships for `(wid, pinId)` across all 5 K1 surfaces
 * (`active_serp`, `displaced_vault`, `newborn`, `related` with `cpgs.status = 'crawled'`
 * or crawled `cluster_seeds`, `tracked`) with `campaign_dismissed_pins` exclusion on
 * non-Active-SERP surfaces (Active Auth/Guest SERP auto-resurrects), zero non-K1 folder-name
 * fallback (`kf_fb.name = w.seed_query` permanently removed), returning:
 * `folder_id, folder_name, surface_type, source_type, source_ref, seed_pin_id,
 *  keyword_id, keyword, added_at, can_remove`.
 */
export function buildPinCampaignMembershipsSql(sql, { wid, pinId } = {}) {
  const cleanWid = parsePositiveWorkspaceId(wid) || DEFAULT_WORKSPACE_ID;
  const cleanPinId = String(pinId ?? '').trim();

  return buildSqlOrFrag(sql, (t, raw) => {
    if (!cleanPinId) {
      return t`SELECT
        NULL::int AS folder_id, NULL::text AS folder_name,
        NULL::text AS surface_type, NULL::text AS source_type, NULL::text AS source_ref,
        NULL::varchar(64) AS seed_pin_id, NULL::int AS keyword_id, NULL::text AS keyword,
        NULL::timestamptz AS added_at, FALSE AS can_remove
      WHERE FALSE`;
    }

    const kwByQuerySql = (exprRaw, folderIdRaw) => t`(
      SELECT kfi_q.keyword_id FROM keyword_folder_items kfi_q
      JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id
      WHERE kfi_q.folder_id = ${folderIdRaw} AND kfi_q.workspace_id = ${cleanWid}
        AND ${exprRaw} IS NOT NULL AND LOWER(tk_q.keyword) = LOWER(BTRIM(${exprRaw}))
      LIMIT 1
    )`;

    const pinRef = t`${cleanPinId}`;
    const nbFolderMatch = buildFolderNewbornMatchPred(t, raw, { wid: cleanWid, folderIdRef: raw('kf.id') });

    return t`
      SELECT DISTINCT ON (m.folder_id)
        m.folder_id, m.folder_name, m.surface_type, m.source_type, m.source_ref,
        m.seed_pin_id, m.keyword_id, m.keyword, m.added_at, m.can_remove
      FROM (
        -- 1. Tracked (campaign_tracked_pins, excludes campaign_dismissed_pins)
        SELECT
          ctp.folder_id, kf.name AS folder_name,
          (CASE WHEN ctp.source_type IN ('newborn', 'related') THEN ctp.source_type ELSE 'tracked' END)::text AS surface_type,
          ctp.source_type::text AS source_type,
          NULLIF(BTRIM(ctp.source_ref), '') AS source_ref,
          (CASE WHEN ctp.source_type = 'related' AND ctp.source_ref ~ '^[0-9]{10,30}$' THEN ctp.source_ref ELSE NULL END)::varchar(64) AS seed_pin_id,
          tk_t.id AS keyword_id,
          COALESCE(NULLIF(BTRIM(tk_t.keyword), ''), NULLIF(BTRIM(ctp.seed_query), '')) AS keyword,
          ctp.added_at AS added_at,
          TRUE AS can_remove,
          1 AS priority,
          NULL::int AS rank_sort
        FROM campaign_tracked_pins ctp
        JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ${cleanWid}
        LEFT JOIN tracked_keywords tk_t ON tk_t.id = ${kwByQuerySql(raw('ctp.seed_query'), raw('ctp.folder_id'))}
        WHERE ctp.workspace_id = ${cleanWid}
          AND ctp.pin_id = ${cleanPinId}
          AND ctp.is_active = TRUE
          AND ${buildNotDismissedInline(t, cleanWid, raw('ctp.folder_id'), pinRef)}

        UNION ALL

        -- 2. Newborn (workspace_newborn_pins, zero folder-name fallback, excludes campaign_dismissed_pins)
        SELECT
          kf.id AS folder_id, kf.name AS folder_name,
          'newborn'::text AS surface_type,
          'newborn'::text AS source_type,
          COALESCE(NULLIF(BTRIM(wnp.first_surface), ''), 'discover')::text AS source_ref,
          NULLIF(BTRIM(wnp.snowball_parent_pin_id), '')::varchar(64) AS seed_pin_id,
          tk_nb.id AS keyword_id,
          COALESCE(NULLIF(BTRIM(tk_nb.keyword), ''), NULLIF(BTRIM(wnp.seed_query), '')) AS keyword,
          COALESCE(wnp.promoted_at, wnp.updated_at, wnp.first_seen_at) AS added_at,
          TRUE AS can_remove,
          2 AS priority,
          NULL::int AS rank_sort
        FROM workspace_newborn_pins wnp
        JOIN keyword_folders kf ON kf.workspace_id = ${cleanWid} AND ${nbFolderMatch}
        LEFT JOIN tracked_keywords tk_nb ON tk_nb.id = COALESCE(wnp.source_keyword_id, ${kwByQuerySql(raw('wnp.seed_query'), raw('kf.id'))})
        WHERE wnp.workspace_id = ${cleanWid}
          AND wnp.pin_id = ${cleanPinId}
          AND COALESCE(wnp.stage, '') <> 'discarded'
          AND ${buildNotDismissedInline(t, cleanWid, raw('kf.id'), pinRef)}

        UNION ALL

        -- 3a. Related Graph Seeds (cpgs direct crawled seed, excludes campaign_dismissed_pins)
        SELECT
          kf.id AS folder_id, kf.name AS folder_name,
          'related'::text AS surface_type,
          'related'::text AS source_type,
          'pin_graph_seed'::text AS source_ref,
          NULL::varchar(64) AS seed_pin_id,
          NULL::int AS keyword_id,
          NULL::text AS keyword,
          COALESCE(cpgs.last_crawled_at, cpgs.created_at) AS added_at,
          FALSE AS can_remove,
          3 AS priority,
          NULL::int AS rank_sort
        FROM campaign_pin_graph_seeds cpgs
        JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = ${cleanWid}
        WHERE cpgs.workspace_id = ${cleanWid}
          AND cpgs.seed_pin_id = ${cleanPinId}
          AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = cpgs.seed_pin_id AND cs_c.last_crawled_at IS NOT NULL))
          AND ${buildNotDismissedInline(t, cleanWid, raw('kf.id'), pinRef)}

        UNION ALL

        -- 3b. Related Child via campaign_pin_graph_seeds (cpgs crawled or crawled cluster_seeds, excludes campaign_dismissed_pins)
        SELECT
          kf.id AS folder_id, kf.name AS folder_name,
          'related'::text AS surface_type,
          'related'::text AS source_type,
          cgn.seed_pin_id::text AS source_ref,
          cgn.seed_pin_id::varchar(64) AS seed_pin_id,
          NULL::int AS keyword_id,
          NULL::text AS keyword,
          GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at), COALESCE(cgn.extracted_at, cpgs.created_at)) AS added_at,
          FALSE AS can_remove,
          3 AS priority,
          NULL::int AS rank_sort
        FROM candidate_graph_nodes cgn
        JOIN campaign_pin_graph_seeds cpgs ON cpgs.workspace_id = ${cleanWid} AND cpgs.seed_pin_id = cgn.seed_pin_id
        JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = ${cleanWid}
        WHERE cgn.candidate_pin_id = ${cleanPinId}
          AND cgn.seed_pin_id <> ${cleanPinId}
          AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = cpgs.seed_pin_id AND cs_c.last_crawled_at IS NOT NULL))
          AND ${buildNotDismissedInline(t, cleanWid, raw('kf.id'), pinRef)}

        UNION ALL

        -- 3c. Related Child via crawled cluster_seeds from campaign SERP / Newborn / Tracked seeds
        SELECT
          kf.id AS folder_id, kf.name AS folder_name,
          'related'::text AS surface_type,
          'related'::text AS source_type,
          cgn.seed_pin_id::text AS source_ref,
          cgn.seed_pin_id::varchar(64) AS seed_pin_id,
          tk_rc.id AS keyword_id,
          tk_rc.keyword AS keyword,
          COALESCE(cgn.extracted_at, cs.last_crawled_at) AS added_at,
          FALSE AS can_remove,
          3 AS priority,
          NULL::int AS rank_sort
        FROM candidate_graph_nodes cgn
        JOIN cluster_seeds cs ON cs.pin_id = cgn.seed_pin_id AND cs.last_crawled_at IS NOT NULL
        JOIN (
          SELECT kfi_r.folder_id, ksp_r.pin_id AS seed_pin_id, kfi_r.keyword_id AS kw_id
          FROM keyword_folder_items kfi_r
          JOIN keyword_serp_positions ksp_r ON ksp_r.workspace_id = ${cleanWid} AND ksp_r.keyword_id = kfi_r.keyword_id
          WHERE kfi_r.workspace_id = ${cleanWid}
            AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_r WHERE kip_r.workspace_id = ${cleanWid} AND kip_r.keyword_id = ksp_r.keyword_id AND kip_r.pin_id = ksp_r.pin_id)
          UNION ALL
          SELECT ctp_r.folder_id, ctp_r.pin_id AS seed_pin_id, NULL::int AS kw_id
          FROM campaign_tracked_pins ctp_r
          WHERE ctp_r.workspace_id = ${cleanWid} AND ctp_r.is_active = TRUE
          UNION ALL
          SELECT kf_n.id AS folder_id, wnp_r.pin_id AS seed_pin_id, wnp_r.source_keyword_id AS kw_id
          FROM workspace_newborn_pins wnp_r
          JOIN keyword_folders kf_n ON kf_n.workspace_id = ${cleanWid}
            AND (wnp_r.folder_id = kf_n.id OR (wnp_r.folder_id IS NULL AND wnp_r.source_keyword_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_rn WHERE kfi_rn.workspace_id = ${cleanWid} AND kfi_rn.folder_id = kf_n.id AND kfi_rn.keyword_id = wnp_r.source_keyword_id
            )))
          WHERE wnp_r.workspace_id = ${cleanWid}
            AND COALESCE(wnp_r.stage, '') <> 'discarded'
            AND ${buildNotDismissedInline(t, cleanWid, raw('kf_n.id'), raw('wnp_r.pin_id'))}
        ) camp_seed ON camp_seed.seed_pin_id = cgn.seed_pin_id
        JOIN keyword_folders kf ON kf.id = camp_seed.folder_id AND kf.workspace_id = ${cleanWid}
        LEFT JOIN tracked_keywords tk_rc ON tk_rc.id = camp_seed.kw_id
        WHERE cgn.candidate_pin_id = ${cleanPinId}
          AND cgn.seed_pin_id <> ${cleanPinId}
          AND ${buildNotDismissedInline(t, cleanWid, raw('kf.id'), pinRef)}

        UNION ALL

        -- 4. Active SERP (NEVER filtered by campaign_dismissed_pins -> auto-resurrects)
        SELECT
          kf.id AS folder_id, kf.name AS folder_name,
          'active_serp'::text AS surface_type,
          'serp'::text AS source_type,
          NULL::text AS source_ref,
          NULL::varchar(64) AS seed_pin_id,
          ksp.keyword_id AS keyword_id,
          tk_s.keyword AS keyword,
          COALESCE(ksp.crawled_at, ksp.updated_at, ksp.first_seen_at) AS added_at,
          FALSE AS can_remove,
          4 AS priority,
          COALESCE(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0), 999999) AS rank_sort
        FROM keyword_serp_positions ksp
        JOIN keyword_folder_items kfi ON kfi.workspace_id = ${cleanWid} AND kfi.keyword_id = ksp.keyword_id
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = ${cleanWid}
        LEFT JOIN tracked_keywords tk_s ON tk_s.id = ksp.keyword_id
        WHERE ksp.workspace_id = ${cleanWid}
          AND ksp.pin_id = ${cleanPinId}
          AND ksp.is_displaced = FALSE
          AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${cleanWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ${cleanPinId}
          )

        UNION ALL

        -- 5. Displaced Vault (excludes campaign_dismissed_pins)
        SELECT
          kf.id AS folder_id, kf.name AS folder_name,
          'displaced_vault'::text AS surface_type,
          'vault'::text AS source_type,
          NULL::text AS source_ref,
          NULL::varchar(64) AS seed_pin_id,
          ksp.keyword_id AS keyword_id,
          tk_v.keyword AS keyword,
          COALESCE(ksp.crawled_at, ksp.updated_at, ksp.first_seen_at) AS added_at,
          FALSE AS can_remove,
          5 AS priority,
          COALESCE(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0), 999999) AS rank_sort
        FROM keyword_serp_positions ksp
        JOIN keyword_folder_items kfi ON kfi.workspace_id = ${cleanWid} AND kfi.keyword_id = ksp.keyword_id
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = ${cleanWid}
        LEFT JOIN tracked_keywords tk_v ON tk_v.id = ksp.keyword_id
        WHERE ksp.workspace_id = ${cleanWid}
          AND ksp.pin_id = ${cleanPinId}
          AND ksp.is_displaced = TRUE
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${cleanWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ${cleanPinId}
          )
          AND ${buildNotDismissedInline(t, cleanWid, raw('kf.id'), pinRef)}
      ) m
      ORDER BY m.folder_id ASC, m.priority ASC, m.rank_sort ASC NULLS LAST, m.added_at DESC NULLS LAST, m.keyword_id ASC NULLS LAST
    `;
  });
}
