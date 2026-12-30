/**
 * src/modules/workspaces/campaign-five-surface-sql.mjs
 *
 * Layer-3 Acyclic 5-Surface Promoted Campaign Pin Membership SQL Builder (`<= 140 NL`, 0 SCCs).
 * Extracted from `campaign-scope-sql.mjs` to keep both files strictly within Wave-4 line caps.
 * In `keywordIds` mode, replaces correlated `OR EXISTS` SubPlans on `wnp`/`ctp` with
 * materialized `_scoped_kw_terms` & `_scoped_kw_serp_pins` CTEs + SARGable `UNION ALL` branches.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { buildSqlOrFrag } from '../../lib/sql-fragments.mjs';
import { buildCampaignNotDismissedPinSql } from './campaign-dismissals-sql.mjs';

function normalizePositiveInt4Array(raw) {
  if (!Array.isArray(raw)) return null;
  return Array.from(new Set(
    raw.map((v) => parseStrictPositiveInt(v)).filter((n) => n !== null && n <= 2147483647)
  )).sort((a, b) => a - b);
}

/**
 * Forward index-driven 5-surface `(folder_id, workspace_id, pin_id)` promoted campaign pin
 * UNION ALL (0 `candidate_graph_nodes`) for multi-workspace `foldersCteAlias` CTEs with optional
 * SARGable `keywordIds` narrowing (0 correlated `SubPlan` nodes) and canonical L3
 * `campaign_dismissed_pins` exclusion.
 */
export function buildCampaignFiveSurfacePinsSql(sql, { foldersCteAlias = 'eligible_folders', keywordIds = null } = {}) {
  const ef = assertSafeTableAlias(foldersCteAlias);
  const cleanKwIds = normalizePositiveInt4Array(keywordIds);
  const hasKwNarrow = Boolean(cleanKwIds && cleanKwIds.length > 0);
  return buildSqlOrFrag(sql, (t, raw) => {
    const efRef = raw(ef);
    const notDism = (scopeAlias, pinIdExpr) => buildCampaignNotDismissedPinSql(t, {
      workspaceIdExpr: `${scopeAlias}.workspace_id`,
      folderIdExpr: `${scopeAlias}.folder_id`,
      pinIdExpr
    });

    if (hasKwNarrow) {
      const notIgnoredSkSql = t`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = skt.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
      const wnpTermLateralSql = t`CROSS JOIN LATERAL (VALUES
        (CASE WHEN wnp.seed_query IS NOT NULL THEN LOWER(BTRIM(wnp.seed_query)) ELSE NULL END),
        (CASE WHEN wnp.metadata ? 'root_seed_query' THEN LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) ELSE NULL END),
        (CASE WHEN wnp.crossover_blueprint ? 'primary_keyword' THEN LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) ELSE NULL END)
      ) AS wq(kw)`;
      return t`
        WITH _scoped_kw_terms AS MATERIALIZED (
          SELECT kfi_ctp.folder_id, kfi_ctp.workspace_id, kfi_ctp.keyword_id, LOWER(tk_ctp.keyword) AS kw_lower
          FROM ${efRef}
          JOIN keyword_folder_items kfi_ctp
            ON kfi_ctp.folder_id = ${efRef}.folder_id AND kfi_ctp.workspace_id = ${efRef}.workspace_id AND kfi_ctp.is_active = TRUE
          JOIN tracked_keywords tk_ctp ON tk_ctp.id = kfi_ctp.keyword_id
          WHERE kfi_ctp.keyword_id = ANY(${cleanKwIds}::int[])
        ),
        _scoped_kw_serp_pins AS MATERIALIZED (
          SELECT DISTINCT skt.folder_id, skt.workspace_id, ksp_ctp.pin_id
          FROM _scoped_kw_terms skt
          JOIN keyword_serp_positions ksp_ctp
            ON ksp_ctp.workspace_id = skt.workspace_id AND ksp_ctp.keyword_id = skt.keyword_id
          WHERE ksp_ctp.keyword_id = ANY(${cleanKwIds}::int[])
        )
        SELECT skt.folder_id, skt.workspace_id, ksp.pin_id FROM _scoped_kw_terms skt
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = skt.workspace_id AND ksp.keyword_id = skt.keyword_id AND ksp.is_displaced = FALSE
        WHERE ${notIgnoredSkSql}
        UNION ALL
        SELECT skt.folder_id, skt.workspace_id, ksp.pin_id FROM _scoped_kw_terms skt
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = skt.workspace_id AND ksp.keyword_id = skt.keyword_id AND ksp.is_displaced = TRUE
        WHERE ${notIgnoredSkSql} AND ${notDism('skt', 'ksp.pin_id')}
        UNION ALL
        SELECT ${efRef}.folder_id, ${efRef}.workspace_id, wnp.pin_id FROM ${efRef}
        JOIN workspace_newborn_pins wnp ON wnp.workspace_id = ${efRef}.workspace_id AND wnp.folder_id = ${efRef}.folder_id AND wnp.stage <> 'discarded'
        WHERE wnp.source_keyword_id = ANY(${cleanKwIds}::int[]) AND ${notDism(ef, 'wnp.pin_id')}
        UNION ALL
        SELECT skt.folder_id, skt.workspace_id, wnp.pin_id FROM _scoped_kw_terms skt
        JOIN workspace_newborn_pins wnp ON wnp.workspace_id = skt.workspace_id AND wnp.folder_id = skt.folder_id AND wnp.stage <> 'discarded' AND wnp.source_keyword_id IS NULL
        ${wnpTermLateralSql}
        WHERE wq.kw = skt.kw_lower AND ${notDism('skt', 'wnp.pin_id')}
        UNION ALL
        SELECT skt.folder_id, skt.workspace_id, wnp.pin_id FROM _scoped_kw_terms skt
        JOIN workspace_newborn_pins wnp ON wnp.workspace_id = skt.workspace_id AND wnp.folder_id IS NULL AND wnp.stage <> 'discarded' AND wnp.source_keyword_id = skt.keyword_id
        WHERE ${notDism('skt', 'wnp.pin_id')}
        UNION ALL
        SELECT skt.folder_id, skt.workspace_id, wnp.pin_id FROM _scoped_kw_terms skt
        JOIN workspace_newborn_pins wnp ON wnp.workspace_id = skt.workspace_id AND wnp.folder_id IS NULL AND wnp.stage <> 'discarded'
        ${wnpTermLateralSql}
        WHERE wq.kw = skt.kw_lower AND ${notDism('skt', 'wnp.pin_id')}
        UNION ALL
        SELECT skt.folder_id, skt.workspace_id, ctp.pin_id FROM _scoped_kw_terms skt
        JOIN campaign_tracked_pins ctp ON ctp.workspace_id = skt.workspace_id AND ctp.folder_id = skt.folder_id
         AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related')
        CROSS JOIN LATERAL (VALUES
          (CASE WHEN ctp.seed_query IS NOT NULL THEN LOWER(BTRIM(ctp.seed_query)) ELSE NULL END),
          (CASE WHEN NULLIF(BTRIM(ctp.source_ref), '') IS NOT NULL THEN LOWER(BTRIM(ctp.source_ref)) ELSE NULL END)
        ) AS cq(kw)
        WHERE cq.kw = skt.kw_lower AND ${notDism('skt', 'ctp.pin_id')}
        UNION ALL
        SELECT ssp.folder_id, ssp.workspace_id, ctp.pin_id FROM _scoped_kw_serp_pins ssp
        JOIN campaign_tracked_pins ctp ON ctp.workspace_id = ssp.workspace_id AND ctp.folder_id = ssp.folder_id
         AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related') AND ctp.pin_id = ssp.pin_id
        WHERE ${notDism('ssp', 'ctp.pin_id')}
        UNION ALL
        SELECT ssp.folder_id, ssp.workspace_id, ctp.pin_id FROM _scoped_kw_serp_pins ssp
        JOIN campaign_tracked_pins ctp ON ctp.workspace_id = ssp.workspace_id AND ctp.folder_id = ssp.folder_id
         AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related') AND NULLIF(BTRIM(ctp.source_ref), '') = ssp.pin_id
        WHERE ${notDism('ssp', 'ctp.pin_id')}`;
    }

    const notIgnoredKspSql = t`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
    const nbMatchSql = t`((wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi_nb.keyword_id)
      OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(tk_nb.keyword))
      OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(tk_nb.keyword))
      OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(tk_nb.keyword)))`;
    return t`
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ksp.pin_id FROM ${efRef}
      JOIN keyword_folder_items kfi ON kfi.folder_id = ${efRef}.folder_id AND kfi.workspace_id = ${efRef}.workspace_id AND kfi.is_active = TRUE
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id AND ksp.is_displaced = FALSE
      WHERE ${notIgnoredKspSql}
      UNION ALL
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ksp.pin_id FROM ${efRef}
      JOIN keyword_folder_items kfi ON kfi.folder_id = ${efRef}.folder_id AND kfi.workspace_id = ${efRef}.workspace_id AND kfi.is_active = TRUE
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id AND ksp.is_displaced = TRUE
      WHERE ${notIgnoredKspSql} AND ${notDism(ef, 'ksp.pin_id')}
      UNION ALL
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, wnp.pin_id FROM ${efRef}
      JOIN workspace_newborn_pins wnp ON wnp.workspace_id = ${efRef}.workspace_id AND wnp.folder_id = ${efRef}.folder_id AND wnp.stage <> 'discarded'
      WHERE ${notDism(ef, 'wnp.pin_id')}
      UNION ALL
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, wnp.pin_id FROM ${efRef}
      JOIN workspace_newborn_pins wnp ON wnp.workspace_id = ${efRef}.workspace_id AND wnp.folder_id IS NULL AND wnp.stage <> 'discarded'
      WHERE EXISTS (
        SELECT 1 FROM keyword_folder_items kfi_nb JOIN tracked_keywords tk_nb ON tk_nb.id = kfi_nb.keyword_id
        WHERE kfi_nb.folder_id = ${efRef}.folder_id AND kfi_nb.workspace_id = ${efRef}.workspace_id AND kfi_nb.is_active = TRUE
          AND ${nbMatchSql}
      ) AND ${notDism(ef, 'wnp.pin_id')}
      UNION ALL
      SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ctp.pin_id FROM ${efRef}
      JOIN campaign_tracked_pins ctp ON ctp.workspace_id = ${efRef}.workspace_id AND ctp.folder_id = ${efRef}.folder_id
       AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related')
      WHERE ${notDism(ef, 'ctp.pin_id')}`;
  });
}
