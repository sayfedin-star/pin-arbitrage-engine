/**
 * src/modules/newborn/provenance-sql-helpers.mjs
 *
 * Shared Newborn Run Provenance SQL Builders & Wire Item Formatter (`< 200 LOC`).
 * Pure helper leaf imported by campaign/keyword taxonomy, crossover, tracking & keyword newborn reads.
 */

import { assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeWireAnnotations, formatPinterestBoardUrl } from '../../domain/wire-sanitizer.mjs';
import {
  sanitizeNewbornOptionalUrl,
  sanitizeNewbornWireMetadata,
  sanitizePromotedDestinationsWire
} from './surface-normalizers-helpers.mjs';

export function buildNewbornRunProvenanceExistsSql(
  sql,
  wid,
  { lowerKeywordSql, keywordIdSql, useRunAliases = false } = {}
) {
  const nrc = useRunAliases ? sql`nrc` : sql`nrc_prov`;
  const nr = useRunAliases ? sql`nr` : sql`nr_prov`;
  const nkc = useRunAliases ? sql`nkc` : sql`nkc_prov`;
  const safeArr = (col) => sql`CASE WHEN jsonb_typeof(${col}) = 'array' THEN ${col} ELSE '[]'::jsonb END`;
  const mqArr = safeArr(sql`${nrc}.matched_queries`);
  const sqArr = safeArr(sql`${nr}.seed_queries`);
  const skArr = safeArr(sql`${nr}.selected_keywords`);

  return sql`EXISTS (
    SELECT 1
    FROM newborn_run_candidates ${nrc}
    JOIN newborn_runs ${nr} ON ${nr}.id = ${nrc}.run_id AND ${nr}.workspace_id = ${nrc}.workspace_id
    LEFT JOIN newborn_keyword_clusters ${nkc} ON ${nkc}.id = ${nr}.cluster_id AND ${nkc}.workspace_id = ${nr}.workspace_id
    WHERE ${nrc}.workspace_id = ${wid}
      AND ${nrc}.pin_id = wnp.pin_id
      AND (
        LOWER(BTRIM(COALESCE(${nrc}.seed_query, ''))) = ${lowerKeywordSql}
        OR LOWER(BTRIM(COALESCE(${nkc}.seed_keyword, ''))) = ${lowerKeywordSql}
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${mqArr}) AS mq(val)
          WHERE LOWER(BTRIM(mq.val)) = ${lowerKeywordSql}
        )
        OR (
          jsonb_typeof(${nr}.seed_queries) = 'array' AND jsonb_array_length(${nr}.seed_queries) = 1
          AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(${nr}.seed_queries) AS sq(val) WHERE LOWER(BTRIM(sq.val)) = ${lowerKeywordSql})
        )
        OR (
          jsonb_typeof(${nr}.selected_keywords) = 'array' AND jsonb_array_length(${nr}.selected_keywords) = 1
          AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(${nr}.selected_keywords) AS sk(val) WHERE LOWER(BTRIM(sk.val)) = ${lowerKeywordSql})
        )
        OR (
          (wnp.source_keyword_id IS NULL OR wnp.source_keyword_id = ${keywordIdSql})
          AND (
            NOT (wnp.metadata ? 'root_seed_query')
            OR COALESCE(BTRIM(wnp.metadata->>'root_seed_query'), '') = ''
            OR LOWER(BTRIM(wnp.metadata->>'root_seed_query')) = ${lowerKeywordSql}
          )
          AND (
            COALESCE(BTRIM(${nrc}.seed_query), '') = ''
            OR (
              POSITION(${lowerKeywordSql} IN LOWER(BTRIM(${nrc}.seed_query))) > 0
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(${sqArr}) AS sq_o(val)
                WHERE LOWER(BTRIM(sq_o.val)) = LOWER(BTRIM(${nrc}.seed_query)) AND LOWER(BTRIM(sq_o.val)) <> ${lowerKeywordSql}
              )
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(${skArr}) AS sk_o(val)
                WHERE LOWER(BTRIM(sk_o.val)) = LOWER(BTRIM(${nrc}.seed_query)) AND LOWER(BTRIM(sk_o.val)) <> ${lowerKeywordSql}
              )
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(${mqArr}) AS mq_o(val)
            WHERE LOWER(BTRIM(mq_o.val)) <> ${lowerKeywordSql}
              AND (
                EXISTS (
                  SELECT 1 FROM jsonb_array_elements_text(${sqArr}) AS sq_m(val)
                  WHERE LOWER(BTRIM(sq_m.val)) = LOWER(BTRIM(mq_o.val))
                )
                OR EXISTS (
                  SELECT 1 FROM jsonb_array_elements_text(${skArr}) AS sk_m(val)
                  WHERE LOWER(BTRIM(sk_m.val)) = LOWER(BTRIM(mq_o.val))
                )
              )
          )
          AND (
            EXISTS (SELECT 1 FROM jsonb_array_elements_text(${sqArr}) AS sq(val) WHERE LOWER(BTRIM(sq.val)) = ${lowerKeywordSql})
            OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${skArr}) AS sk(val) WHERE LOWER(BTRIM(sk.val)) = ${lowerKeywordSql})
          )
        )
      )
  )`;
}

export function buildNotDismissedInFolderSql(sql, fid, wnpAlias = 'wnp', wid = null) {
  const safeFid = Number(fid);
  const a = assertSafeTableAlias(wnpAlias);
  if (!Number.isInteger(safeFid) || safeFid <= 0) return sql`TRUE`;
  const safeWid = wid !== null && wid !== undefined ? Number(wid) : null;
  const pinCol = makeRawSqlFragment(sql, `${a}.pin_id`);
  if (Number.isInteger(safeWid) && safeWid > 0) {
    return sql`(NOT EXISTS (
      SELECT 1 FROM campaign_dismissed_pins cdp
      WHERE cdp.workspace_id = ${safeWid}
        AND cdp.folder_id = ${safeFid}
        AND cdp.pin_id = ${pinCol}
    ))`;
  }
  const wsCol = makeRawSqlFragment(sql, `${a}.workspace_id`);
  return sql`(NOT EXISTS (
    SELECT 1 FROM campaign_dismissed_pins cdp
    WHERE cdp.workspace_id = ${wsCol}
      AND cdp.folder_id = ${safeFid}
      AND cdp.pin_id = ${pinCol}
  ))`;
}

export function buildFolderNewbornOwnershipSql(sql, wid, fid, { includeDismissed = false } = {}) {
  const lowerKwSql = sql`LOWER(BTRIM(tk.keyword))`;
  const provSql = buildNewbornRunProvenanceExistsSql(sql, wid, {
    lowerKeywordSql: lowerKwSql,
    keywordIdSql: sql`kfi.keyword_id`,
    useRunAliases: false
  });
  const baseOwnershipSql = sql`(
    wnp.folder_id = ${fid}
    OR (
      wnp.folder_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM keyword_folder_items kfi
        JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid}
          AND kfi.workspace_id = ${wid}
          AND (
            (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi.keyword_id)
            OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = ${lowerKwSql})
            OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = ${lowerKwSql})
            OR ${provSql}
          )
      )
    )
  )`;
  if (includeDismissed) return baseOwnershipSql;
  return sql`(${baseOwnershipSql} AND ${buildNotDismissedInFolderSql(sql, fid, 'wnp', wid)})`;
}

export function formatNewbornWireItem(row) {
  const cleanMeta = sanitizeNewbornWireMetadata(row.metadata, { stripForbiddenPinKeys: true });
  const meta = cleanMeta && typeof cleanMeta === 'object' ? cleanMeta : {};
  return {
    ...row,
    title: row.title != null ? decodeHtmlEntities(row.title) : null,
    description: row.description != null ? decodeHtmlEntities(row.description) : null,
    ...(row.alt_text !== undefined ? { alt_text: row.alt_text != null ? decodeHtmlEntities(row.alt_text) : null } : {}),
    image_url: sanitizeNewbornOptionalUrl(row.image_url),
    destination_url: sanitizeNewbornOptionalUrl(row.destination_url),
    metadata: cleanMeta,
    ...(row.crossover_blueprint !== undefined ? { crossover_blueprint: row.crossover_blueprint != null ? sanitizeNewbornWireMetadata(row.crossover_blueprint) : null } : {}),
    ...(row.promoted_destinations !== undefined ? { promoted_destinations: sanitizePromotedDestinationsWire(row.promoted_destinations) } : {}),
    board_name: row.board_name != null ? decodeHtmlEntities(row.board_name) : null,
    discovery_board_name: row.discovery_board_name != null ? decodeHtmlEntities(row.discovery_board_name) : null,
    board_url: formatPinterestBoardUrl(row.board_url || '') || null,
    discovery_board_url: formatPinterestBoardUrl(row.discovery_board_url || '') || null,
    ...(row.pin_board_url !== undefined ? { pin_board_url: formatPinterestBoardUrl(row.pin_board_url || '') || null } : {}),
    visual_annotations: Array.isArray(row.visual_annotations) ? sanitizeWireAnnotations(row.visual_annotations) : [],
    effective_creator_followers: meta.effective_creator_followers ?? meta.pinner_followers ?? null,
    pinner_pin_count: meta.pinner_pin_count ?? meta.creator_pin_count ?? null
  };
}
